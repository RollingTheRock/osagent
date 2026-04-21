import argparse
import logging
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from typing import List, Optional, Dict, Any
import uvicorn

from osagent_core.registry import ToolRegistry
from osagent_core.uds_client import UDSClient
from osagent_core.orchestrator import Orchestrator
from osagent_core.llm_client import LLMClient

logging.basicConfig(
    level=logging.INFO, format="%(asctime)s - %(name)s - %(levelname)s - %(message)s"
)
logger = logging.getLogger(__name__)

app = FastAPI(title="osagent-core", version="0.1.0")

orchestrator: Optional[Orchestrator] = None


class IntentRequest(BaseModel):
    text: str
    target_hosts: List[str] = ["localhost"]
    dry_run: bool = False


class ExecuteRequest(BaseModel):
    capability: str
    parameters: Dict[str, Any] = {}
    target_hosts: List[str] = ["localhost"]
    dry_run: bool = False


class IntentParseResponse(BaseModel):
    capability: Optional[str] = None
    confidence: float = 0.0
    parameters: Dict[str, Any] = {}
    explanation: Optional[str] = None


class Response(BaseModel):
    status: str
    request_id: str
    message: Optional[str] = None
    results: Optional[List[dict]] = None
    total_duration_ms: Optional[int] = None
    policy_version: Optional[str] = None


@app.on_event("startup")
async def startup():
    global orchestrator

    home_dir = Path.home()
    tools_dir = home_dir / "dev" / "ttyd" / "tools"
    policy_socket = "/tmp/osagent-policy.sock"
    exec_socket = "/tmp/osagent-exec.sock"

    registry = ToolRegistry(str(tools_dir))
    policy_client = UDSClient(policy_socket)
    exec_client = UDSClient(exec_socket)
    llm_client = LLMClient()

    orchestrator = Orchestrator(registry, policy_client, exec_client, llm_client)
    logger.info("osagent-core started")


@app.get("/health")
async def health():
    return {"status": "ok", "version": "0.1.0"}


@app.post("/intent", response_model=Response)
async def process_intent(request: IntentRequest):
    if not orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    result = orchestrator.process_intent(
        request.text, request.target_hosts, request.dry_run
    )

    return Response(**result)


@app.post("/execute", response_model=Response)
async def execute(request: ExecuteRequest):
    if not orchestrator:
        raise HTTPException(status_code=503, detail="Service not ready")

    result = orchestrator.execute_direct(
        request.capability, request.parameters, request.target_hosts, request.dry_run
    )

    return Response(**result)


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
