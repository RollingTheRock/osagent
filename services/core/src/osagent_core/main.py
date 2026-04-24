import argparse
import copy
import hashlib
import logging
import os
import sys
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from typing import List, Optional, Dict, Any, AsyncGenerator
import uvicorn
import json
import asyncio

from osagent_core.registry import ToolRegistry
from osagent_core.uds_client import UDSClient
from osagent_core.orchestrator import Orchestrator
from osagent_core.agent_loop import AgentLoop
from osagent_core.llm_client import LLMClient
from osagent_core.node_registry import NodeRegistry
from osagent_core.connection_registry import ConnectionRegistry
from osagent_core.provider_registry import ProviderRegistry
from osagent_core.resource_session_store import ResourceSessionStore
from osagent_core.global_orchestrator import (
    GlobalOrchestrator,
    GlobalTaskError,
    WORKFLOW_NGINX_CHECK_RESTART,
)
from osagent_core.guardian_orchestrator import (
    GuardianOrchestrator,
    GuardianTaskError,
    DEFAULT_GUARDIAN_CHECK_INTERVAL_SECONDS,
    DEFAULT_GUARDIAN_PROCESS_NAME,
    DEFAULT_GUARDIAN_PROCESS_RUNTIME_SECONDS,
)

logging.basicConfig(
    level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s"
)
logger = logging.getLogger(__name__)

app = FastAPI(title="osagent-core", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:1420",
        "http://127.0.0.1:1420",
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    ],
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

orchestrator: Optional[Orchestrator] = None
agent_loop: Optional[AgentLoop] = None
node_registry: Optional[NodeRegistry] = None
connection_registry: Optional[ConnectionRegistry] = None
provider_registry: Optional[ProviderRegistry] = None
resource_session_store: Optional[ResourceSessionStore] = None
global_orchestrator: Optional[GlobalOrchestrator] = None
guardian_orchestrator: Optional[GuardianOrchestrator] = None


class _InflightIntentEntry:
    def __init__(self):
        self.event = threading.Event()
        self.result: Optional[Dict[str, Any]] = None
        self.error: Optional[Exception] = None


class IntentRequestDeduper:
    def __init__(self, wait_timeout_seconds: float = 90.0):
        self.wait_timeout_seconds = max(1.0, wait_timeout_seconds)
        self._lock = threading.Lock()
        self._inflight: Dict[str, _InflightIntentEntry] = {}

    def run(self, key: str, fn):
        with self._lock:
            entry = self._inflight.get(key)
            if entry is None:
                entry = _InflightIntentEntry()
                self._inflight[key] = entry
                is_leader = True
            else:
                is_leader = False

        if is_leader:
            try:
                result = fn()
                entry.result = result
            except Exception as error:  # pragma: no cover - passthrough
                entry.error = error
            finally:
                entry.event.set()
                with self._lock:
                    self._inflight.pop(key, None)

            if entry.error:
                raise entry.error
            return result, "leader"

        if not entry.event.wait(timeout=self.wait_timeout_seconds):
            logger.warning("Intent dedupe wait timeout key=%s", key[:12])
            return fn(), "timeout_bypass"

        if entry.error:
            raise entry.error
        return copy.deepcopy(entry.result), "follower"


intent_deduper = IntentRequestDeduper(
    wait_timeout_seconds=float(os.getenv("OSAGENT_INTENT_DEDUPE_WAIT_SECONDS", "90"))
)
intent_dedupe_enabled = (
    os.getenv("OSAGENT_INTENT_DEDUPE_ENABLED", "1").strip().lower()
    not in {"0", "false", "off"}
)


class IntentRequest(BaseModel):
    text: str
    session_id: Optional[str] = None
    target_hosts: List[str] = ["localhost"]
    dry_run: bool = False
    env_tag: str = "dev"
    user: str = "osagent"
    danger_acknowledged: bool = False


class ExecuteRequest(BaseModel):
    capability: str
    session_id: Optional[str] = None
    parameters: Dict[str, Any] = {}
    target_hosts: List[str] = ["localhost"]
    dry_run: bool = False
    env_tag: str = "dev"
    user: str = "osagent"
    danger_acknowledged: bool = False


class CommandRequest(BaseModel):
    argv: List[str]
    session_id: Optional[str] = None
    target_hosts: List[str] = ["localhost"]
    dry_run: bool = False
    env_tag: str = "dev"
    user: str = "osagent"
    danger_acknowledged: bool = False


class IntentParseResponse(BaseModel):
    capability: Optional[str] = None
    confidence: float = 0.0
    parameters: Dict[str, Any] = {}
    explanation: Optional[str] = None


class Response(BaseModel):
    status: str
    request_id: str
    session_id: Optional[str] = None
    message: Optional[str] = None
    results: Optional[List[dict]] = None
    total_duration_ms: Optional[int] = None
    policy_version: Optional[str] = None
    reasons: List[str] = []
    audit_tags: List[str] = []
    danger_tags: List[str] = []
    resolved_capability: Optional[str] = None
    risk_level: Optional[str] = None
    execution_mode: Optional[str] = None
    todo_items: List[Dict[str, Any]] = []
    running_state: Optional[Dict[str, Any]] = None
    stream_parts: List[Dict[str, Any]] = []
    messages: List[Dict[str, Any]] = []


class PreviewResponse(BaseModel):
    status: str
    request_id: str
    session_id: Optional[str] = None
    message: Optional[str] = None
    text: Optional[str] = None
    capability: Optional[str] = None
    confidence: float = 0.0
    parameters: Dict[str, Any] = {}
    explanation: Optional[str] = None
    risk_level: Optional[str] = None
    tags: List[str] = []
    rendered_command: List[str] = []
    workflow_steps: List[str] = []
    target_hosts: List[str] = []
    dry_run: bool = False
    policy_decision: str = "allow"
    policy_execution_mode: str = "concurrent"
    required_dry_run: bool = False
    policy_version: str = ""
    audit_tags: List[str] = []
    danger_tags: List[str] = []
    todo_items: List[Dict[str, Any]] = []
    running_state: Optional[Dict[str, Any]] = None
    stream_parts: List[Dict[str, Any]] = []
    messages: List[Dict[str, Any]] = []


class CommandPreviewResponse(BaseModel):
    status: str
    request_id: str
    session_id: Optional[str] = None
    argv: List[str] = []
    resolved_capability: str = "custom_command"
    parameters: Dict[str, Any] = {}
    risk_level: str = "L1"
    tags: List[str] = []
    target_hosts: List[str] = []
    dry_run: bool = False
    policy_decision: str = "allow"
    policy_execution_mode: str = "concurrent"
    required_dry_run: bool = False
    policy_version: str = ""
    audit_tags: List[str] = []
    danger_tags: List[str] = []
    todo_items: List[Dict[str, Any]] = []
    running_state: Optional[Dict[str, Any]] = None
    stream_parts: List[Dict[str, Any]] = []
    messages: List[Dict[str, Any]] = []


class SessionResponse(BaseModel):
    session: Dict[str, Any]


class MessagesResponse(BaseModel):
    session_id: str
    messages: List[Dict[str, Any]]


class NodeListResponse(BaseModel):
    nodes: List[Dict[str, Any]]


class NodeResponse(BaseModel):
    node: Dict[str, Any]


class ProviderListResponse(BaseModel):
    providers: List[Dict[str, Any]]


class ResourceSessionListResponse(BaseModel):
    resource_sessions: List[Dict[str, Any]]


class ResourceSessionActionRequest(BaseModel):
    resource_session_id: str
    action: str
    parameters: Optional[Dict[str, Any]] = None


class ResourceSessionActionResponse(BaseModel):
    result: Dict[str, Any]


class APIKeyRequest(BaseModel):
    api_key: str


class LlmConfigRequest(BaseModel):
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    model: Optional[str] = None


class GlobalPlanRequest(BaseModel):
    workflow: str = WORKFLOW_NGINX_CHECK_RESTART
    text: Optional[str] = None
    service_name: str = "nginx"
    target_hosts: List[str] = ["localhost"]
    dry_run: bool = False
    env_tag: str = "dev"
    user: str = "osagent"


class GlobalApprovalRequest(BaseModel):
    approved_by: str = "osagent"
    target_hosts: Optional[List[str]] = None
    note: Optional[str] = None
    dry_run: Optional[bool] = None


class GlobalTaskResponse(BaseModel):
    task: Dict[str, Any]


class GlobalTaskListResponse(BaseModel):
    tasks: List[Dict[str, Any]]


class GlobalTaskEventsResponse(BaseModel):
    task_id: str
    events: List[Dict[str, Any]]


class GuardianPlanCreateRequest(BaseModel):
    name: str = "guardian-dual-host-demo"
    target_hosts: List[str] = ["localhost"]
    process_name: str = DEFAULT_GUARDIAN_PROCESS_NAME
    process_runtime_seconds: int = DEFAULT_GUARDIAN_PROCESS_RUNTIME_SECONDS
    check_interval_seconds: int = DEFAULT_GUARDIAN_CHECK_INTERVAL_SECONDS
    env_tag: str = "dev"
    user: str = "osagent"
    dry_run: bool = False
    auto_start: bool = True
    bootstrap_demo_process: bool = True


class GuardianPlanActionRequest(BaseModel):
    requested_by: str = "osagent"
    note: Optional[str] = None


class GuardianPlanResponse(BaseModel):
    plan: Dict[str, Any]


class GuardianPlanListResponse(BaseModel):
    plans: List[Dict[str, Any]]


class GuardianPlanEventsResponse(BaseModel):
    plan_id: str
    events: List[Dict[str, Any]]


@app.post("/config/apikey")
async def set_api_key(request: APIKeyRequest):
    global agent_loop
    if not agent_loop:
        raise HTTPException(status_code=503, detail="Service not ready")

    agent_loop.llm.api_key = request.api_key
    os.environ["KIMI_API_KEY"] = request.api_key

    if agent_loop.llm.is_available():
        return {"status": "ok", "message": "API key configured"}
    else:
        raise HTTPException(status_code=400, detail="Invalid API key format")


@app.post("/config/llm")
async def set_llm_config(request: LlmConfigRequest):
    global agent_loop
    if not agent_loop:
        raise HTTPException(status_code=503, detail="Service not ready")

    if request.base_url is not None:
        agent_loop.llm.base_url = request.base_url
        os.environ["KIMI_BASE_URL"] = request.base_url
    if request.api_key is not None:
        agent_loop.llm.api_key = request.api_key
        os.environ["KIMI_API_KEY"] = request.api_key
    if request.model is not None:
        agent_loop.llm.model = request.model
        os.environ["KIMI_MODEL"] = request.model

    return {"status": "ok", "message": "LLM config updated"}


@app.on_event("startup")
async def startup():
    global \
        orchestrator, \
        agent_loop, \
        node_registry, \
        connection_registry, \
        provider_registry, \
        resource_session_store, \
        global_orchestrator, \
        guardian_orchestrator

    home_dir = Path.home()
    tools_dir = home_dir / "dev" / "ttyd" / "tools"
    policy_socket = "/tmp/osagent-policy.sock"
    exec_socket = "/tmp/osagent-exec.sock"

    registry = ToolRegistry(str(tools_dir))
    policy_client = UDSClient(policy_socket)
    exec_client = UDSClient(exec_socket)
    llm_client = LLMClient()
    capability_bindings = registry.list_capability_bindings()

    orchestrator = Orchestrator(registry, policy_client, exec_client, llm_client)
    agent_loop = AgentLoop(llm_client, registry, policy_client, exec_client)
    node_registry = NodeRegistry()
    connection_registry = ConnectionRegistry()
    provider_registry = ProviderRegistry(capability_bindings)
    resource_session_store = ResourceSessionStore()
    global_orchestrator = GlobalOrchestrator(
        registry, policy_client, exec_client, orchestrator
    )
    guardian_orchestrator = GuardianOrchestrator(orchestrator)
    logger.info("osagent-core started")


@app.on_event("shutdown")
async def shutdown():
    if guardian_orchestrator:
        await guardian_orchestrator.shutdown()


def _sync_runtime_hosts(
    target_hosts: List[str],
    env_tag: str,
    dry_run: bool,
    session_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    if not orchestrator or not node_registry or not connection_registry:
        return []
    capability_bindings = orchestrator.registry.list_capability_bindings()
    nodes = node_registry.sync_hosts(
        target_hosts,
        env_tag=env_tag,
        capabilities=capability_bindings,
        dry_run=dry_run,
    )
    bound_nodes: List[Dict[str, Any]] = []
    for node in nodes:
        connection = connection_registry.acquire(
            node["host"],
            node["node_id"],
            session_id=session_id,
            env_tag=env_tag,
        )
        bound = node_registry.bind_connection(node["node_id"], connection)
        bound_nodes.append(bound or node)
    if session_id and provider_registry and resource_session_store:
        for node in bound_nodes:
            resource_session_store.ensure_sessions(
                session_id, node, provider_registry.list_providers()
            )
    return bound_nodes


def _intent_dedupe_key(request: IntentRequest) -> str:
    normalized = {
        "session_id": request.session_id or "default",
        "text": request.text.strip(),
        "target_hosts": sorted(request.target_hosts or ["localhost"]),
        "dry_run": bool(request.dry_run),
        "env_tag": request.env_tag,
        "user": request.user,
        "danger_acknowledged": bool(request.danger_acknowledged),
    }
    payload = json.dumps(normalized, ensure_ascii=False, sort_keys=True)
    digest = hashlib.sha256(payload.encode()).hexdigest()
    return f"intent:{digest}"


def _process_intent_sync(request: IntentRequest) -> Dict[str, Any]:
    if not agent_loop:
        raise RuntimeError("agent loop unavailable")

    def run_once() -> Dict[str, Any]:
        _sync_runtime_hosts(
            request.target_hosts,
            request.env_tag,
            request.dry_run,
            request.session_id,
        )
        return agent_loop.process(
            request.session_id or "default",
            request.text,
            request.target_hosts,
            request.dry_run,
            request.env_tag,
            request.user,
        )

    if intent_dedupe_enabled:
        dedupe_key = _intent_dedupe_key(request)
        result, dedupe_mode = intent_deduper.run(dedupe_key, run_once)
        if dedupe_mode != "leader":
            logger.info(
                "Intent dedupe hit mode=%s key=%s", dedupe_mode, dedupe_key[:12]
            )
        running_state = dict(result.get("running_state") or {})
        running_state["dedupe"] = dedupe_mode
        result["running_state"] = running_state
        return result

    return run_once()


@app.get("/health")
async def health():
    return {"status": "ok", "version": "0.1.0"}


@app.post("/session/start", response_model=SessionResponse)
async def start_session(request: IntentRequest):
    if not orchestrator or not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")

    default_host = request.target_hosts[0] if request.target_hosts else "localhost"
    session = orchestrator.session_store.create_session(
        default_host=default_host,
        target_hosts=request.target_hosts,
        dry_run=request.dry_run,
    )
    _sync_runtime_hosts(
        request.target_hosts,
        request.env_tag,
        request.dry_run,
        session["session_id"],
    )
    node_ids = node_registry.attach_session(session["session_id"], request.target_hosts)
    session = (
        orchestrator.session_store.update_session(
            session["session_id"], node_ids=node_ids
        )
        or session
    )
    return SessionResponse(session=session)


@app.get("/session/{session_id}/messages", response_model=MessagesResponse)
async def get_session_messages(session_id: str):
    if not orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    session = orchestrator.session_store.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    return MessagesResponse(
        session_id=session_id,
        messages=orchestrator.message_store.list_messages(session_id),
    )


@app.get("/session/{session_id}", response_model=SessionResponse)
async def get_session(session_id: str):
    if not orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    session = orchestrator.session_store.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    return SessionResponse(session=session)


@app.get("/nodes", response_model=NodeListResponse)
async def list_nodes():
    if not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")
    return NodeListResponse(nodes=node_registry.list_nodes())


@app.get("/nodes/{node_id}", response_model=NodeResponse)
async def get_node(node_id: str):
    if not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")
    node = node_registry.get_node(node_id)
    if not node:
        raise HTTPException(status_code=404, detail="Node not found")
    return NodeResponse(node=node)


@app.get("/providers", response_model=ProviderListResponse)
async def list_providers():
    if not provider_registry:
        raise HTTPException(status_code=503, detail="Service not ready")
    return ProviderListResponse(providers=provider_registry.list_providers())


@app.get("/resource-sessions", response_model=ResourceSessionListResponse)
async def list_resource_sessions(session_id: Optional[str] = None):
    if not resource_session_store:
        raise HTTPException(status_code=503, detail="Service not ready")
    return ResourceSessionListResponse(
        resource_sessions=resource_session_store.list_sessions(session_id)
    )


@app.post("/resource-sessions/action", response_model=ResourceSessionActionResponse)
async def apply_resource_session_action(request: ResourceSessionActionRequest):
    if not resource_session_store:
        raise HTTPException(status_code=503, detail="Service not ready")
    result = resource_session_store.apply_action(
        request.resource_session_id, request.action, request.parameters
    )
    if result is None:
        raise HTTPException(status_code=404, detail="Resource session not found")
    if "error" in result:
        raise HTTPException(status_code=400, detail=result["error"])
    return ResourceSessionActionResponse(result=result)


def _raise_global_task_error(error: GlobalTaskError) -> None:
    if error.code == "not_found":
        raise HTTPException(status_code=404, detail=error.message)
    if error.code in {"invalid_state", "unsupported_workflow"}:
        raise HTTPException(status_code=409, detail=error.message)
    raise HTTPException(status_code=400, detail=error.message)


def _raise_guardian_task_error(error: GuardianTaskError) -> None:
    if error.code == "not_found":
        raise HTTPException(status_code=404, detail=error.message)
    if error.code in {"invalid_state"}:
        raise HTTPException(status_code=409, detail=error.message)
    raise HTTPException(status_code=400, detail=error.message)


@app.post("/global-agent/plan", response_model=GlobalTaskResponse)
async def global_agent_plan(request: GlobalPlanRequest):
    if not global_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    _sync_runtime_hosts(
        request.target_hosts,
        request.env_tag,
        request.dry_run,
        None,
    )

    try:
        task = global_orchestrator.create_task(
            workflow=request.workflow,
            service_name=request.service_name,
            target_hosts=request.target_hosts,
            dry_run=request.dry_run,
            env_tag=request.env_tag,
            user=request.user,
            text=request.text,
        )
        return GlobalTaskResponse(task=task)
    except GlobalTaskError as error:
        _raise_global_task_error(error)


@app.post("/guardian-agent/plans", response_model=GuardianPlanResponse)
async def guardian_agent_create_plan(request: GuardianPlanCreateRequest):
    if not guardian_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    _sync_runtime_hosts(
        request.target_hosts,
        request.env_tag,
        request.dry_run,
        None,
    )

    try:
        plan = await guardian_orchestrator.create_plan(
            name=request.name,
            target_hosts=request.target_hosts,
            process_name=request.process_name,
            process_runtime_seconds=request.process_runtime_seconds,
            check_interval_seconds=request.check_interval_seconds,
            env_tag=request.env_tag,
            user=request.user,
            dry_run=request.dry_run,
            auto_start=request.auto_start,
            bootstrap_demo_process=request.bootstrap_demo_process,
        )
        return GuardianPlanResponse(plan=plan)
    except GuardianTaskError as error:
        _raise_guardian_task_error(error)


@app.get("/guardian-agent/plans", response_model=GuardianPlanListResponse)
async def guardian_agent_list_plans():
    if not guardian_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")
    return GuardianPlanListResponse(plans=await guardian_orchestrator.list_plans())


@app.get("/guardian-agent/plans/{plan_id}", response_model=GuardianPlanResponse)
async def guardian_agent_get_plan(plan_id: str):
    if not guardian_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")
    try:
        plan = await guardian_orchestrator.get_plan(plan_id)
        return GuardianPlanResponse(plan=plan)
    except GuardianTaskError as error:
        _raise_guardian_task_error(error)


@app.get("/guardian-agent/plans/{plan_id}/events", response_model=GuardianPlanEventsResponse)
async def guardian_agent_get_plan_events(plan_id: str):
    if not guardian_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")
    try:
        events = await guardian_orchestrator.get_plan_events(plan_id)
        return GuardianPlanEventsResponse(plan_id=plan_id, events=events)
    except GuardianTaskError as error:
        _raise_guardian_task_error(error)


@app.post("/guardian-agent/plans/{plan_id}/start", response_model=GuardianPlanResponse)
async def guardian_agent_start_plan(plan_id: str, request: GuardianPlanActionRequest):
    if not guardian_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    try:
        plan = await guardian_orchestrator.get_plan(plan_id)
    except GuardianTaskError as error:
        _raise_guardian_task_error(error)

    plan_input = plan.get("input", {})
    _sync_runtime_hosts(
        plan_input.get("target_hosts", ["localhost"]),
        str(plan_input.get("env_tag", "dev")),
        bool(plan_input.get("dry_run", False)),
        None,
    )

    try:
        updated = await guardian_orchestrator.start_plan(
            plan_id,
            requested_by=request.requested_by,
            note=request.note,
        )
        return GuardianPlanResponse(plan=updated)
    except GuardianTaskError as error:
        _raise_guardian_task_error(error)


@app.post("/guardian-agent/plans/{plan_id}/stop", response_model=GuardianPlanResponse)
async def guardian_agent_stop_plan(plan_id: str, request: GuardianPlanActionRequest):
    if not guardian_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")
    try:
        updated = await guardian_orchestrator.stop_plan(
            plan_id,
            requested_by=request.requested_by,
            note=request.note,
        )
        return GuardianPlanResponse(plan=updated)
    except GuardianTaskError as error:
        _raise_guardian_task_error(error)


@app.get("/global-agent/tasks", response_model=GlobalTaskListResponse)
async def global_agent_list_tasks():
    if not global_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")
    return GlobalTaskListResponse(tasks=global_orchestrator.list_tasks())


@app.get("/global-agent/tasks/{task_id}", response_model=GlobalTaskResponse)
async def global_agent_get_task(task_id: str):
    if not global_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    task = global_orchestrator.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    return GlobalTaskResponse(task=task)


@app.get("/global-agent/tasks/{task_id}/events", response_model=GlobalTaskEventsResponse)
async def global_agent_get_task_events(task_id: str):
    if not global_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    events = global_orchestrator.get_task_events(task_id)
    if events is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return GlobalTaskEventsResponse(task_id=task_id, events=events)


@app.post("/global-agent/tasks/{task_id}/run", response_model=GlobalTaskResponse)
async def global_agent_run_task(task_id: str):
    if not global_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    task = global_orchestrator.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")

    task_input = task.get("input", {})
    _sync_runtime_hosts(
        task_input.get("target_hosts", ["localhost"]),
        str(task_input.get("env_tag", "dev")),
        bool(task_input.get("dry_run", False)),
        None,
    )

    try:
        updated = global_orchestrator.run_task(task_id)
        return GlobalTaskResponse(task=updated)
    except GlobalTaskError as error:
        _raise_global_task_error(error)


@app.post("/global-agent/tasks/{task_id}/approve", response_model=GlobalTaskResponse)
async def global_agent_approve_task(task_id: str, request: GlobalApprovalRequest):
    if not global_orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    task = global_orchestrator.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")

    task_input = task.get("input", {})
    sync_hosts = request.target_hosts or task_input.get("target_hosts", ["localhost"])
    _sync_runtime_hosts(
        sync_hosts,
        str(task_input.get("env_tag", "dev")),
        bool(task_input.get("dry_run", False)),
        None,
    )

    try:
        updated = global_orchestrator.approve_task(
            task_id=task_id,
            approved_by=request.approved_by,
            target_hosts=request.target_hosts,
            note=request.note,
            dry_run=request.dry_run,
        )
        return GlobalTaskResponse(task=updated)
    except GlobalTaskError as error:
        _raise_global_task_error(error)


@app.post("/intent", response_model=Response)
async def process_intent(request: IntentRequest):
    if not agent_loop or not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")

    result = await asyncio.to_thread(_process_intent_sync, request)

    return Response(**result)


@app.post("/intent/preview", response_model=PreviewResponse)
async def preview_intent(request: IntentRequest):
    if not agent_loop or not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")
    result = await asyncio.to_thread(_process_intent_sync, request)

    return PreviewResponse(**result)


@app.post("/intent/stream")
async def process_intent_stream(request: IntentRequest):
    if not agent_loop or not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")

    async def event_generator() -> AsyncGenerator[str, None]:
        request_id = f"req_{int(asyncio.get_event_loop().time() * 1000)}"

        yield f"data: {json.dumps({'part_type': 'thinking', 'payload': {'text': f'Analyzing: {request.text}', 'is_streaming': True}})}\n\n"
        await asyncio.sleep(0.1)

        result = await asyncio.to_thread(_process_intent_sync, request)

        stream_parts = result.get("stream_parts", [])
        for part in stream_parts:
            yield f"data: {json.dumps(part)}\n\n"
            await asyncio.sleep(0.05)

        yield f"data: {json.dumps({'part_type': 'final_result', 'payload': result})}\n\n"
        yield f"data: {json.dumps({'part_type': 'final_summary', 'payload': {'status': result.get('status', 'completed'), 'request_id': request_id}})}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/intent/preview/stream")
async def preview_intent_stream(request: IntentRequest):
    if not agent_loop or not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")

    async def event_generator() -> AsyncGenerator[str, None]:
        request_id = f"req_{int(asyncio.get_event_loop().time() * 1000)}"

        yield f"data: {json.dumps({'part_type': 'thinking', 'payload': {'text': f'Analyzing: {request.text}', 'is_streaming': True}})}\n\n"
        await asyncio.sleep(0.1)

        result = await asyncio.to_thread(_process_intent_sync, request)

        stream_parts = result.get("stream_parts", [])
        for part in stream_parts:
            yield f"data: {json.dumps(part)}\n\n"
            await asyncio.sleep(0.05)

        yield f"data: {json.dumps({'part_type': 'final_result', 'payload': result})}\n\n"
        yield f"data: {json.dumps({'part_type': 'final_summary', 'payload': {'status': result.get('status', 'completed'), 'request_id': request_id}})}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/execute", response_model=Response)
async def execute(request: ExecuteRequest):
    if not orchestrator or not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")

    _sync_runtime_hosts(
        request.target_hosts,
        request.env_tag,
        request.dry_run,
        request.session_id,
    )

    result = orchestrator.execute_direct(
        request.capability,
        request.parameters,
        request.target_hosts,
        request.dry_run,
        request.env_tag,
        request.user,
        request.danger_acknowledged,
    )
    if request.session_id:
        node_ids = node_registry.attach_session(
            request.session_id, request.target_hosts
        )
        orchestrator.session_store.update_session(request.session_id, node_ids=node_ids)

    return Response(**result)


@app.post("/command/execute", response_model=Response)
async def execute_command(request: CommandRequest):
    if not orchestrator or not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")

    _sync_runtime_hosts(
        request.target_hosts,
        request.env_tag,
        request.dry_run,
        request.session_id,
    )

    result = orchestrator.execute_command_argv(
        request.argv,
        request.target_hosts,
        request.dry_run,
        request.env_tag,
        request.user,
        request.danger_acknowledged,
    )
    if request.session_id:
        node_ids = node_registry.attach_session(
            request.session_id, request.target_hosts
        )
        orchestrator.session_store.update_session(request.session_id, node_ids=node_ids)

    return Response(**result)


@app.post("/command/preview", response_model=CommandPreviewResponse)
async def preview_command(request: CommandRequest):
    if not orchestrator or not node_registry:
        raise HTTPException(status_code=503, detail="Service not ready")

    _sync_runtime_hosts(
        request.target_hosts,
        request.env_tag,
        request.dry_run,
        request.session_id,
    )

    result = orchestrator.preview_command_argv(
        request.argv,
        request.target_hosts,
        request.dry_run,
        request.env_tag,
        request.user,
    )

    return CommandPreviewResponse(**result)


@app.get("/tools")
async def list_tools():
    if not orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    return {
        "tools": orchestrator.registry.list_tools(),
        "count": len(orchestrator.registry.tools),
    }


@app.get("/tools/{capability}")
async def get_tool(capability: str):
    if not orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    tool = orchestrator.registry.get_tool(capability)
    if not tool:
        raise HTTPException(status_code=404, detail="Tool not found")

    return tool


@app.get("/sessions")
async def list_sessions():
    if not orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")
    return {"sessions": orchestrator.session_store.list_sessions()}


@app.get("/sessions/{session_id}/turns")
async def get_session_turns(session_id: str):
    if not agent_loop:
        raise HTTPException(status_code=503, detail="Service not ready")
    turns = agent_loop.get_session_turns(session_id)
    return {"session_id": session_id, "turns": turns}


def main():
    parser = argparse.ArgumentParser(description="osagent-core")
    parser.add_argument("--host", default="127.0.0.1", help="Host to bind")
    parser.add_argument("--port", type=int, default=8080, help="Port to bind")
    parser.add_argument("--tools-dir", help="Tools directory")
    parser.add_argument("--policy-socket", default="/tmp/osagent-policy.sock")
    parser.add_argument("--exec-socket", default="/tmp/osagent-exec.sock")
    args = parser.parse_args()

    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
