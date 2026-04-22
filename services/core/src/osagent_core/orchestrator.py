import logging
import re
from typing import Dict, List, Optional, Any

from .assistant_loop import AssistantLoop
from .message_store import MessageStore
from .registry import ToolRegistry
from .session_store import SessionStore
from .uds_client import UDSClient
from .llm_client import LLMClient

logger = logging.getLogger(__name__)


class WorkflowStep:
    def __init__(
        self,
        capability: str,
        parameters: dict,
        description: str,
        requires_approval: bool = False,
    ):
        self.capability = capability
        self.parameters = parameters
        self.description = description
        self.requires_approval = requires_approval
        self.result: Optional[dict] = None

    @classmethod
    def from_dict(cls, data: dict) -> "WorkflowStep":
        return cls(
            capability=data.get("capability", ""),
            parameters=data.get("parameters", {}) or {},
            description=data.get("description", data.get("capability", "step")),
        )


class Orchestrator:
    def __init__(
        self,
        registry: ToolRegistry,
        policy_client: UDSClient,
        exec_client: UDSClient,
        llm_client: Optional[LLMClient] = None,
    ):
        self.registry = registry
        self.policy_client = policy_client
        self.exec_client = exec_client
        self.llm_client = llm_client
        self.session_id = 0
        self.session_store = SessionStore()
        self.message_store = MessageStore()
        self.assistant_loop = AssistantLoop(self.session_store, self.message_store)
        self.deployment_workflows: Dict[str, List[WorkflowStep]] = {
            "deploy_service": [
                WorkflowStep(
                    "check_service_status",
                    {},
                    "Check current service status before deployment",
                ),
                WorkflowStep(
                    "deploy_service",
                    {},
                    "Deploy new service version",
                    requires_approval=True,
                ),
                WorkflowStep(
                    "health_check",
                    {},
                    "Verify service health after deployment",
                ),
            ],
            "restart_service": [
                WorkflowStep(
                    "check_service_status",
                    {},
                    "Check service status before restart",
                ),
                WorkflowStep(
                    "restart_service",
                    {},
                    "Restart service",
                    requires_approval=True,
                ),
                WorkflowStep(
                    "health_check",
                    {},
                    "Verify service health after restart",
                ),
            ],
            "rollback_service": [
                WorkflowStep(
                    "check_service_status",
                    {},
                    "Check current service status",
                ),
                WorkflowStep(
                    "rollback_service",
                    {},
                    "Rollback to previous version",
                    requires_approval=True,
                ),
                WorkflowStep(
                    "health_check",
                    {},
                    "Verify service health after rollback",
                ),
            ],
        }

    def preview_intent_turn(
        self,
        text: str,
        target_hosts: List[str],
        dry_run: bool = False,
        env_tag: str = "dev",
        user: str = "osagent",
        session_id: Optional[str] = None,
    ) -> dict:
        default_host = target_hosts[0] if target_hosts else "localhost"
        return self.assistant_loop.run_legacy_turn(
            session_id,
            text,
            target_hosts,
            dry_run,
            default_host,
            lambda: self.preview_intent(text, target_hosts, dry_run, env_tag, user),
        )

    def process_intent_turn(
        self,
        text: str,
        target_hosts: List[str],
        dry_run: bool = False,
        env_tag: str = "dev",
        user: str = "osagent",
        danger_acknowledged: bool = False,
        session_id: Optional[str] = None,
    ) -> dict:
        default_host = target_hosts[0] if target_hosts else "localhost"
        return self.assistant_loop.run_execution_turn(
            session_id,
            text,
            target_hosts,
            dry_run,
            default_host,
            lambda: self.process_intent(
                text,
                target_hosts,
                dry_run,
                env_tag,
                user,
                danger_acknowledged,
            ),
            lambda result: self._summarize_turn_result(text, result),
        )

    def _summarize_turn_result(self, user_text: str, result: dict) -> Optional[str]:
        status = result.get("status")
        if status != "success":
            return None

        capability = (
            result.get("resolved_capability") or result.get("capability") or "tool"
        )
        results = result.get("results", [])

        synthesize = getattr(self.llm_client, "synthesize_tool_results", None)
        if self.llm_client and self.llm_client.is_available() and callable(synthesize):
            summary = synthesize(user_text, capability, results)
            if summary:
                return str(summary).strip()

        if capability == "diagnose_service":
            return "The diagnostic workflow completed. Review service status, open ports, and recent logs together to judge whether the service is healthy or whether a specific step needs deeper inspection."
        if capability == "query_ports":
            return "Port inspection completed. Check whether the expected listening ports are present and whether any unexpected services are exposed."
        if capability == "check_service_status":
            return "Service status inspection completed. Verify the service is active and not repeatedly failing or restarting."
        return f"{capability} completed successfully. Review the tool results above for concrete details."

    def _plan_intent(self, text: str) -> Optional[dict]:
        text_lower = text.lower().strip()
        service_name = self.registry.infer_parameters_from_text(
            "check_service_status", text
        ).get("service_name")

        destructive_words = ["删除", "删掉", "清理", "清空", "remove", "delete"]
        cache_words = ["缓存", "临时文件", "cache", "tmp", "temp"]
        diagnostic_words = ["排查", "有问题", "原因", "异常", "诊断"]
        log_words = ["日志", "log", "journal"]
        port_words = ["端口", "port", "监听", "监控"]
        conversational_words = [
            "是什么",
            "为什么",
            "怎么",
            "如何",
            "几个",
            "标准",
            "通常",
            "一般",
            "建议",
            "是否应该",
            "想确认",
        ]
        explicit_action_words = [
            "排查",
            "检查",
            "看看",
            "查看",
            "顺便",
            "执行",
            "删除",
            "清理",
        ]

        if service_name and (
            ("确认" in text and "诊断" in text and "修复" in text)
            or ("只做诊断" in text and "修复" in text)
            or ("还是" in text and "修复" in text)
        ):
            return {
                "type": "question",
                "header": "Need clarification",
                "question": f"For {service_name}, do you want diagnosis only, or diagnosis plus remediation preparation?",
                "options": ["Diagnosis only", "Diagnosis + remediation"],
                "source": "deterministic",
            }

        llm_plan = self._llm_plan_intent(text)
        if llm_plan:
            return llm_plan

        if any(word in text for word in conversational_words) and not any(
            word in text
            for word in explicit_action_words
            if word not in {"看看", "查看"}
        ):
            return None

        if (
            service_name
            and any(word in text for word in destructive_words)
            and any(word in text_lower for word in cache_words)
        ):
            return {
                "type": "single",
                "capability": "cleanup_service_cache",
                "parameters": {"service_name": service_name},
                "explanation": f"This request is a destructive cache cleanup for {service_name} and must route through a dangerous capability.",
                "confidence": 0.9,
            }

        should_diagnose = service_name and (
            any(word in text for word in diagnostic_words)
            or (
                any(word in text_lower for word in log_words)
                and any(word in text_lower for word in port_words)
            )
            or (
                ("正常工作" in text or "是否正常" in text)
                and any(
                    word in text for word in ["排查", "检查", "看看", "查看", "顺便"]
                )
                and (
                    any(word in text_lower for word in log_words)
                    or any(word in text_lower for word in port_words)
                )
            )
        )

        if should_diagnose:
            steps = [
                WorkflowStep(
                    "check_service_status",
                    {"service_name": service_name},
                    f"Check whether {service_name} is running correctly",
                ),
                WorkflowStep(
                    "query_ports",
                    {},
                    "Inspect current listening ports and exposed services",
                ),
                WorkflowStep(
                    "query_service_logs",
                    {"service_name": service_name},
                    f"Inspect recent logs for {service_name}",
                ),
            ]
            return {
                "type": "workflow",
                "capability": "diagnose_service",
                "parameters": {"service_name": service_name},
                "steps": steps,
                "explanation": f"This request combines service status, open ports, and recent logs for {service_name}, so it should run as a diagnostic workflow instead of a single tool.",
                "confidence": 0.92,
            }

        return None

    def _llm_plan_intent(self, text: str) -> Optional[dict]:
        if not self.llm_client or not self.llm_client.is_available():
            return None

        proposed = self.llm_client.propose_plan(
            text, list(self.registry.tools.values())
        )
        if not proposed:
            return None

        mode = proposed.get("mode")
        if mode == "chat":
            response = str(proposed.get("response", "")).strip()
            if response:
                return {"type": "chat", "response": response, "source": "llm"}
            return None

        if mode == "question":
            question = str(proposed.get("question", "")).strip()
            if question:
                return {
                    "type": "question",
                    "header": str(proposed.get("header", "Need clarification")).strip()
                    or "Need clarification",
                    "question": question,
                    "options": proposed.get("options", [])
                    if isinstance(proposed.get("options", []), list)
                    else [],
                    "source": "llm",
                }
            return None

        if mode == "tool":
            capability = proposed.get("capability")
            if not capability or not self.registry.get_tool(capability):
                return None
            return {
                "type": "single",
                "capability": capability,
                "parameters": proposed.get("parameters", {}) or {},
                "explanation": proposed.get("explanation", ""),
                "confidence": proposed.get("confidence", 0.0),
                "source": "llm",
            }

        if mode == "workflow":
            raw_steps = proposed.get("steps", [])
            steps = [
                WorkflowStep.from_dict(step)
                for step in raw_steps
                if isinstance(step, dict)
            ]
            if len(steps) < 2:
                return None
            return {
                "type": "workflow",
                "capability": proposed.get("capability", "planned_workflow"),
                "parameters": proposed.get("parameters", {}) or {},
                "steps": steps,
                "explanation": proposed.get("explanation", ""),
                "confidence": proposed.get("confidence", 0.0),
                "source": "llm",
            }

        if mode == "command":
            argv = proposed.get("argv", [])
            if not isinstance(argv, list) or not argv:
                return None
            normalized_argv = [
                str(token).strip() for token in argv if str(token).strip()
            ]
            if not normalized_argv:
                return None
            return {
                "type": "command",
                "argv": normalized_argv,
                "explanation": proposed.get("explanation", ""),
                "confidence": proposed.get("confidence", 0.0),
                "source": "llm",
            }

        return None

    def _preview_plan(
        self,
        plan: dict,
        text: str,
        target_hosts: List[str],
        dry_run: bool,
        request_id: str,
    ) -> dict:
        if plan["type"] == "single":
            capability = plan["capability"]
            parameters = plan.get("parameters", {})
            tool = self.registry.get_tool(capability)
            rendered_command = (
                self.registry.render_command(capability, parameters) or []
            )
            return {
                "status": "preview",
                "request_id": request_id,
                "text": text,
                "capability": capability,
                "parameters": parameters,
                "confidence": plan.get("confidence", 0.9),
                "explanation": plan.get("explanation", ""),
                "risk_level": self.registry.get_risk_level(capability),
                "tags": self.registry.get_tags(capability),
                "rendered_command": rendered_command,
                "workflow_steps": [],
                "target_hosts": target_hosts,
                "dry_run": dry_run,
                "policy_decision": "needs_approval",
                "policy_execution_mode": tool.get("governance", {}).get(
                    "execution_mode", "sequential"
                )
                if tool
                else "sequential",
                "required_dry_run": False,
                "policy_version": "",
                "audit_tags": ["intent:destructive.cleanup"],
                "danger_tags": self.registry.get_tags(capability),
                "todo_items": [
                    {
                        "id": "parse-intent",
                        "label": "parse intent",
                        "state": "completed",
                        "capability": capability,
                        "hosts": target_hosts,
                    },
                    {
                        "id": "route-danger",
                        "label": "route dangerous cleanup",
                        "state": "completed",
                        "capability": capability,
                        "hosts": target_hosts,
                    },
                    {
                        "id": "await-approval",
                        "label": "await approval",
                        "state": "blocked",
                        "capability": capability,
                        "hosts": target_hosts,
                    },
                ],
                "running_state": {
                    "request_id": request_id,
                    "llm_status": "waiting_approval",
                    "capability": capability,
                    "hosts": target_hosts,
                    "duration_ms": 0,
                    "description": "dangerous cleanup requires confirmation",
                },
                "stream_parts": [
                    {
                        "request_id": request_id,
                        "part_type": "text_delta",
                        "payload": {"text": plan.get("explanation", text)},
                    },
                    {
                        "request_id": request_id,
                        "part_type": "approval_request",
                        "payload": {
                            "decision": "needs_approval",
                            "danger_tags": self.registry.get_tags(capability),
                        },
                    },
                ],
            }

        step_caps = [step.capability for step in plan.get("steps", [])]
        rendered = []
        for step in plan.get("steps", []):
            cmd = self.registry.render_command(step.capability, step.parameters) or []
            if cmd:
                rendered.append(" ".join(cmd))
        return {
            "status": "preview",
            "request_id": request_id,
            "text": text,
            "capability": plan["capability"],
            "parameters": plan.get("parameters", {}),
            "confidence": plan.get("confidence", 0.9),
            "explanation": plan.get("explanation", ""),
            "risk_level": "L0",
            "tags": ["diagnostic", "read_only"],
            "rendered_command": rendered,
            "workflow_steps": step_caps,
            "target_hosts": target_hosts,
            "dry_run": dry_run,
            "policy_decision": "allow",
            "policy_execution_mode": "sequential",
            "required_dry_run": False,
            "policy_version": "",
            "audit_tags": ["intent:diagnostic.workflow"],
            "danger_tags": [],
            "todo_items": [
                {
                    "id": "parse-intent",
                    "label": "parse intent",
                    "state": "completed",
                    "capability": plan["capability"],
                    "hosts": target_hosts,
                },
                {
                    "id": "build-workflow",
                    "label": "build diagnostic workflow",
                    "state": "completed",
                    "capability": plan["capability"],
                    "hosts": target_hosts,
                },
                {
                    "id": "confirm-workflow",
                    "label": "confirm execution",
                    "state": "in_progress",
                    "capability": plan["capability"],
                    "hosts": target_hosts,
                },
            ],
            "running_state": {
                "request_id": request_id,
                "llm_status": "preview_ready",
                "capability": plan["capability"],
                "hosts": target_hosts,
                "duration_ms": 0,
                "description": "diagnostic workflow ready",
            },
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "text_delta",
                    "payload": {"text": plan.get("explanation", text)},
                },
                {
                    "request_id": request_id,
                    "part_type": "plan_draft",
                    "payload": {"steps": step_caps},
                },
            ],
        }

    def _preview_command_plan(
        self,
        plan: dict,
        text: str,
        target_hosts: List[str],
        dry_run: bool,
        request_id: str,
    ) -> dict:
        argv = plan.get("argv", [])
        explanation = plan.get("explanation", "")
        confidence = plan.get("confidence", 0.0)

        policy_request = {
            "request_id": request_id,
            "capability": "custom_command",
            "risk_level": "L1",
            "tags": ["custom_command"],
            "dry_run": dry_run,
            "parameters": {"argv": argv},
            "target_hosts": target_hosts,
            "user": "osagent",
            "environment_context": {"env_tag": "dev", "maintenance_window": False},
            "policy_hints": {},
        }
        policy_resp = self.policy_client.evaluate_policy(policy_request) or {}

        return {
            "status": "preview",
            "request_id": request_id,
            "text": text,
            "capability": "custom_command",
            "parameters": {"argv": argv},
            "confidence": confidence,
            "explanation": explanation,
            "risk_level": "L1",
            "tags": ["custom_command"],
            "rendered_command": argv,
            "workflow_steps": [],
            "target_hosts": target_hosts,
            "dry_run": dry_run,
            "policy_decision": policy_resp.get("decision", "allow"),
            "policy_execution_mode": policy_resp.get("execution_mode", "concurrent"),
            "required_dry_run": bool(policy_resp.get("required_dry_run", False)),
            "policy_version": policy_resp.get("policy_version", ""),
            "audit_tags": policy_resp.get("audit_tags", []),
            "danger_tags": policy_resp.get("danger_tags", []),
            "todo_items": [
                {
                    "id": "parse-intent",
                    "label": "parse intent",
                    "state": "completed",
                    "capability": "custom_command",
                    "hosts": target_hosts,
                },
                {
                    "id": "build-command",
                    "label": "build command",
                    "state": "completed",
                    "capability": "custom_command",
                    "hosts": target_hosts,
                },
                {
                    "id": "confirm-command",
                    "label": "confirm execution",
                    "state": "in_progress",
                    "capability": "custom_command",
                    "hosts": target_hosts,
                },
            ],
            "running_state": {
                "request_id": request_id,
                "llm_status": "preview_ready",
                "capability": "custom_command",
                "hosts": target_hosts,
                "duration_ms": 0,
                "description": "command preview ready",
            },
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "text_delta",
                    "payload": {"text": explanation or text},
                },
                {
                    "request_id": request_id,
                    "part_type": "plan_draft",
                    "payload": {"capability": "custom_command", "argv": argv},
                },
            ],
        }

    def _execute_command_plan(
        self,
        plan: dict,
        target_hosts: List[str],
        dry_run: bool,
        request_id: str,
        env_tag: str,
        user: str,
        danger_acknowledged: bool,
    ) -> dict:
        argv = plan.get("argv", [])
        return self.execute_command_argv(
            argv,
            target_hosts,
            dry_run,
            env_tag,
            user,
            danger_acknowledged,
        )

    def _execute_dynamic_workflow(
        self,
        plan: dict,
        target_hosts: List[str],
        dry_run: bool,
        request_id: str,
        env_tag: str,
        user: str,
        danger_acknowledged: bool,
    ) -> dict:
        workflow_results = []
        flat_results = []
        for step in plan.get("steps", []):
            step_tool = self.registry.get_tool(step.capability)
            if not step_tool:
                return {
                    "status": "error",
                    "message": f"Tool not found for workflow step: {step.capability}",
                    "request_id": request_id,
                }
            result = self.execute_single_tool(
                step.capability,
                step_tool,
                target_hosts,
                dry_run,
                request_id,
                env_tag,
                user,
                danger_acknowledged,
                dict(step.parameters),
            )
            if result.get("status") != "success":
                return result
            workflow_results.append(f"{step.description}: {result.get('status')}")
            for item in result.get("results", []):
                if isinstance(item, dict):
                    enriched = dict(item)
                    enriched.setdefault("capability", step.capability)
                    flat_results.append(enriched)

        service_name = plan.get("parameters", {}).get("service_name", "service")
        return {
            "status": "success",
            "results": flat_results,
            "request_id": request_id,
            "workflow_summary": workflow_results,
            "resolved_capability": plan["capability"],
            "risk_level": "L0",
            "execution_mode": "sequential",
            "todo_items": [
                {
                    "id": "status",
                    "label": f"check {service_name} status",
                    "state": "completed",
                    "capability": "check_service_status",
                    "hosts": target_hosts,
                },
                {
                    "id": "ports",
                    "label": "inspect open ports",
                    "state": "completed",
                    "capability": "query_ports",
                    "hosts": target_hosts,
                },
                {
                    "id": "logs",
                    "label": f"inspect recent {service_name} logs",
                    "state": "completed",
                    "capability": "query_service_logs",
                    "hosts": target_hosts,
                },
            ],
            "running_state": {
                "request_id": request_id,
                "llm_status": "completed",
                "capability": plan["capability"],
                "hosts": target_hosts,
                "duration_ms": 0,
                "description": "diagnostic workflow completed",
            },
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "final_summary",
                    "payload": {"status": "success", "duration_ms": 0},
                },
            ],
        }

    def _chat_reply(
        self, text: str, request_id: str, response_override: Optional[str] = None
    ) -> dict:
        response = response_override
        if not response and self.llm_client and self.llm_client.is_available():
            response = self.llm_client.chat_response(text)

        if not response:
            response = self._fallback_chat_response(text)

        return {
            "status": "chat",
            "request_id": request_id,
            "message": response.strip(),
            "todo_items": [],
            "running_state": {
                "request_id": request_id,
                "llm_status": "completed",
                "capability": "chat",
                "hosts": [],
                "duration_ms": 0,
                "description": "conversational reply completed",
            },
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "text_delta",
                    "payload": {"text": response.strip()},
                }
            ],
        }

    def _question_reply(
        self,
        request_id: str,
        header: str,
        question: str,
        options: Optional[List[str]] = None,
    ) -> dict:
        return {
            "status": "question",
            "request_id": request_id,
            "message": question,
            "todo_items": [],
            "running_state": {
                "request_id": request_id,
                "llm_status": "waiting_question",
                "capability": "question",
                "hosts": [],
                "duration_ms": 0,
                "description": "waiting for user clarification",
            },
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "question",
                    "payload": {
                        "header": header,
                        "question": question,
                        "options": options or [],
                    },
                }
            ],
        }

    def _fallback_chat_response(self, text: str) -> str:
        text_lower = text.lower()
        service_name = self.registry.infer_parameters_from_text(
            "check_service_status", text
        ).get("service_name")

        if service_name and any(
            word in text for word in ["标准", "怎么", "如何", "是什么", "想确认"]
        ):
            return (
                f"For {service_name}, the common health checks are: "
                f"(1) the service is active in systemd, "
                f"(2) the expected listening ports are present, "
                f"(3) recent logs do not show repeated errors or restart loops, and "
                f"(4) any configured health endpoint responds normally. "
                f"If you want, I can turn that into a concrete diagnostic workflow and check status, ports, and recent logs for you."
            )

        if "端口" in text or "port" in text_lower:
            return (
                "To judge whether open ports are healthy, I would usually check which processes own them, "
                "whether the expected ports are listening, and whether unexpected ports are exposed. "
                "If you want, I can inspect the current listening ports for you."
            )

        return (
            "I don’t have a safe deterministic tool workflow for that request yet. "
            "If you want, rephrase it as a concrete inspection or execution task and I’ll route it through the tool layer."
        )

    def _resolve_command_context(self, argv: List[str]) -> dict:
        match = self.registry.resolve_command(argv)
        capability = "custom_command"
        parameters: Dict[str, Any] = {"argv": argv}
        tool = None
        risk_level = "L1"
        tags = ["custom_command"]
        execution_mode = "concurrent"

        if match:
            capability = match["capability"]
            parameters = match["parameters"]
            tool = match["tool"]
            risk_level = self.registry.get_risk_level(capability)
            tags = self.registry.get_tags(capability)
            governance = tool.get("governance", {}) if tool else {}
            execution_mode = governance.get("execution_mode", execution_mode)

        return {
            "match": match,
            "capability": capability,
            "parameters": parameters,
            "tool": tool,
            "risk_level": risk_level,
            "tags": tags,
            "execution_mode": execution_mode,
        }

    def preview_command_argv(
        self,
        argv: List[str],
        target_hosts: List[str],
        dry_run: bool = False,
        env_tag: str = "dev",
        user: str = "osagent",
    ) -> dict:
        self.session_id += 1
        request_id = f"req-{self.session_id}"

        resolved = self._resolve_command_context(argv)
        capability = resolved["capability"]
        parameters = resolved["parameters"]
        tool = resolved["tool"]
        risk_level = resolved["risk_level"]
        tags = resolved["tags"]
        execution_mode = resolved["execution_mode"]

        policy_request = {
            "request_id": request_id,
            "capability": capability,
            "risk_level": risk_level,
            "tags": tags,
            "dry_run": dry_run,
            "parameters": parameters if tool else {"argv": argv},
            "target_hosts": target_hosts,
            "user": user,
            "environment_context": {"env_tag": env_tag, "maintenance_window": False},
            "policy_hints": (tool or {}).get("governance", {}).get("policy_hints", {}),
        }
        policy_resp = self.policy_client.evaluate_policy(policy_request) or {}

        todo_items = [
            {
                "id": "resolve-command",
                "label": "resolve command",
                "state": "completed",
                "capability": capability,
                "hosts": target_hosts,
            },
            {
                "id": "check-policy",
                "label": "check policy",
                "state": "completed",
                "capability": capability,
                "hosts": target_hosts,
            },
            {
                "id": "confirm-command",
                "label": "confirm execution",
                "state": "in_progress",
                "capability": capability,
                "hosts": target_hosts,
            },
        ]
        running_state = {
            "request_id": request_id,
            "llm_status": "preview_ready",
            "capability": capability,
            "hosts": target_hosts,
            "duration_ms": 0,
            "description": "command preview ready",
        }
        stream_parts = [
            {
                "request_id": request_id,
                "part_type": "policy_precheck",
                "payload": {
                    "decision": policy_resp.get("decision", "allow"),
                    "danger_tags": policy_resp.get("danger_tags", []),
                },
            },
            {
                "request_id": request_id,
                "part_type": "plan_draft",
                "payload": {"capability": capability, "argv": argv},
            },
        ]

        return {
            "status": "preview",
            "request_id": request_id,
            "argv": argv,
            "resolved_capability": capability,
            "parameters": parameters,
            "risk_level": risk_level,
            "tags": tags,
            "target_hosts": target_hosts,
            "dry_run": dry_run,
            "policy_decision": policy_resp.get("decision", "allow"),
            "policy_execution_mode": policy_resp.get("execution_mode", execution_mode),
            "required_dry_run": bool(policy_resp.get("required_dry_run", False)),
            "policy_version": policy_resp.get("policy_version", ""),
            "audit_tags": policy_resp.get("audit_tags", []),
            "danger_tags": policy_resp.get("danger_tags", []),
            "todo_items": todo_items,
            "running_state": running_state,
            "stream_parts": stream_parts,
        }

    def execute_command_argv(
        self,
        argv: List[str],
        target_hosts: List[str],
        dry_run: bool = False,
        env_tag: str = "dev",
        user: str = "osagent",
        danger_acknowledged: bool = False,
    ) -> dict:
        self.session_id += 1
        request_id = f"req-{self.session_id}"

        resolved = self._resolve_command_context(argv)
        capability = resolved["capability"]
        parameters = resolved["parameters"]
        tool = resolved["tool"]
        risk_level = resolved["risk_level"]
        tags = resolved["tags"]
        execution_mode = resolved["execution_mode"]

        policy_request = {
            "request_id": request_id,
            "capability": capability,
            "risk_level": risk_level,
            "tags": tags,
            "dry_run": dry_run,
            "parameters": parameters if tool else {"argv": argv},
            "target_hosts": target_hosts,
            "user": user,
            "environment_context": {"env_tag": env_tag, "maintenance_window": False},
            "policy_hints": (tool or {}).get("governance", {}).get("policy_hints", {}),
        }

        policy_resp = self.policy_client.evaluate_policy(policy_request)
        if not policy_resp:
            return {
                "status": "error",
                "message": "Policy evaluation failed",
                "request_id": request_id,
            }

        if policy_resp.get("decision") == "deny":
            return {
                "status": "denied",
                "reasons": policy_resp.get("deny_reasons", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
                "resolved_capability": capability,
                "risk_level": risk_level,
            }

        if policy_resp.get("decision") == "needs_approval" or (
            policy_resp.get("danger_tags") and not danger_acknowledged
        ):
            return {
                "status": "needs_approval",
                "audit_tags": policy_resp.get("audit_tags", []),
                "danger_tags": policy_resp.get("danger_tags", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
                "resolved_capability": capability,
                "risk_level": risk_level,
                "execution_mode": policy_resp.get("execution_mode", execution_mode),
                "todo_items": [
                    {
                        "id": "resolve-command",
                        "label": "resolve command",
                        "state": "completed",
                        "capability": capability,
                        "hosts": target_hosts,
                    },
                    {
                        "id": "check-policy",
                        "label": "check policy",
                        "state": "completed",
                        "capability": capability,
                        "hosts": target_hosts,
                    },
                    {
                        "id": "await-approval",
                        "label": "await approval",
                        "state": "blocked",
                        "capability": capability,
                        "hosts": target_hosts,
                    },
                ],
                "running_state": {
                    "request_id": request_id,
                    "llm_status": "waiting_approval",
                    "capability": capability,
                    "hosts": target_hosts,
                    "duration_ms": 0,
                    "description": "waiting for approval",
                },
                "stream_parts": [
                    {
                        "request_id": request_id,
                        "part_type": "approval_request",
                        "payload": {
                            "decision": policy_resp.get("decision", "needs_approval"),
                            "danger_tags": policy_resp.get("danger_tags", []),
                        },
                    }
                ],
            }

        effective_dry_run = dry_run or policy_resp.get("required_dry_run", False)
        exec_request = {
            "request_id": request_id,
            "capability": capability,
            "execution_mode": policy_resp.get("execution_mode", execution_mode),
            "dry_run": effective_dry_run,
            "commands": [
                {
                    "host": host,
                    "argv": argv,
                    "timeout_ms": 30000,
                    "sudo": False,
                }
                for host in target_hosts
            ],
        }

        exec_resp = self.exec_client.execute_command(exec_request)
        if not exec_resp:
            return {
                "status": "error",
                "message": "Execution failed",
                "request_id": request_id,
            }

        return {
            "status": "success",
            "results": exec_resp.get("results", []),
            "total_duration_ms": exec_resp.get("total_duration_ms", 0),
            "request_id": request_id,
            "policy_version": policy_resp.get("policy_version", ""),
            "resolved_capability": capability,
            "risk_level": risk_level,
            "danger_tags": policy_resp.get("danger_tags", []),
            "todo_items": [
                {
                    "id": "resolve-command",
                    "label": "resolve command",
                    "state": "completed",
                    "capability": capability,
                    "hosts": target_hosts,
                },
                {
                    "id": "check-policy",
                    "label": "check policy",
                    "state": "completed",
                    "capability": capability,
                    "hosts": target_hosts,
                },
                {
                    "id": "execute-command",
                    "label": "execute command",
                    "state": "completed",
                    "capability": capability,
                    "hosts": target_hosts,
                },
            ],
            "running_state": {
                "request_id": request_id,
                "llm_status": "completed",
                "capability": capability,
                "hosts": target_hosts,
                "duration_ms": exec_resp.get("total_duration_ms", 0),
                "description": "command execution completed",
            },
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "tool_progress",
                    "payload": {"capability": capability, "hosts": target_hosts},
                },
                {
                    "request_id": request_id,
                    "part_type": "final_summary",
                    "payload": {
                        "status": "success",
                        "duration_ms": exec_resp.get("total_duration_ms", 0),
                    },
                },
            ],
        }

    def preview_intent(
        self,
        text: str,
        target_hosts: List[str],
        dry_run: bool = False,
        env_tag: str = "dev",
        user: str = "osagent",
    ) -> dict:
        self.session_id += 1
        request_id = f"req-{self.session_id}"

        plan = self._plan_intent(text)
        if plan:
            if plan["type"] == "chat":
                return self._chat_reply(text, request_id, plan.get("response"))
            if plan["type"] == "question":
                return self._question_reply(
                    request_id,
                    plan.get("header", "Need clarification"),
                    plan.get("question", text),
                    plan.get("options", []),
                )
            if plan["type"] == "command":
                return self._preview_command_plan(
                    plan, text, target_hosts, dry_run, request_id
                )
            return self._preview_plan(plan, text, target_hosts, dry_run, request_id)

        capability = None
        parameters = {}
        explanation = None
        confidence = 0.0

        if self.llm_client and self.llm_client.is_available():
            llm_result = self.llm_client.parse_intent(
                text, list(self.registry.tools.values())
            )
            if llm_result and llm_result.get("mode") == "chat":
                return self._chat_reply(text, request_id)
            if llm_result and llm_result.get("capability"):
                capability = llm_result["capability"]
                parameters = llm_result.get("parameters", {})
                explanation = llm_result.get("explanation")
                confidence = float(llm_result.get("confidence", 0.0) or 0.0)

        if not capability:
            tool = self.registry.match_intent(text)
            if not tool:
                return self._chat_reply(text, request_id)
            capability = tool["capability"]
            explanation = tool.get("description")
            confidence = 0.5
            parameters = self.registry.infer_parameters_from_text(capability, text)

        tool = self.registry.get_tool(capability)
        if not tool:
            return {
                "status": "error",
                "message": f"Tool not found for capability: {capability}",
                "request_id": request_id,
            }

        rendered_command = self.registry.render_command(capability, parameters) or []
        workflow_steps = []
        if capability in self.deployment_workflows:
            workflow_steps = [
                step.capability for step in self.deployment_workflows[capability]
            ]

        policy_request = {
            "request_id": request_id,
            "capability": capability,
            "risk_level": self.registry.get_risk_level(capability),
            "tags": self.registry.get_tags(capability),
            "dry_run": dry_run,
            "parameters": parameters,
            "target_hosts": target_hosts,
            "user": user,
            "environment_context": {"env_tag": env_tag, "maintenance_window": False},
            "policy_hints": tool.get("governance", {}).get("policy_hints", {}),
        }
        policy_resp = self.policy_client.evaluate_policy(policy_request) or {}

        todo_items = [
            {
                "id": "parse-intent",
                "label": "parse intent",
                "state": "completed",
                "capability": capability,
                "hosts": target_hosts,
            },
            {
                "id": "build-draft",
                "label": "build draft",
                "state": "completed",
                "capability": capability,
                "hosts": target_hosts,
            },
            {
                "id": "confirm-intent",
                "label": "confirm execution",
                "state": "in_progress",
                "capability": capability,
                "hosts": target_hosts,
            },
        ]
        running_state = {
            "request_id": request_id,
            "llm_status": "preview_ready",
            "capability": capability,
            "hosts": target_hosts,
            "duration_ms": 0,
            "description": "intent preview ready",
        }
        stream_parts = [
            {
                "request_id": request_id,
                "part_type": "text_delta",
                "payload": {"text": explanation or text},
            },
            {
                "request_id": request_id,
                "part_type": "policy_precheck",
                "payload": {
                    "decision": policy_resp.get("decision", "allow"),
                    "danger_tags": policy_resp.get("danger_tags", []),
                },
            },
        ]

        return {
            "status": "preview",
            "request_id": request_id,
            "text": text,
            "capability": capability,
            "parameters": parameters,
            "confidence": confidence,
            "explanation": explanation,
            "risk_level": self.registry.get_risk_level(capability),
            "tags": self.registry.get_tags(capability),
            "rendered_command": rendered_command,
            "workflow_steps": workflow_steps,
            "target_hosts": target_hosts,
            "dry_run": dry_run,
            "policy_decision": policy_resp.get("decision", "allow"),
            "policy_execution_mode": policy_resp.get("execution_mode", "concurrent"),
            "required_dry_run": bool(policy_resp.get("required_dry_run", False)),
            "policy_version": policy_resp.get("policy_version", ""),
            "audit_tags": policy_resp.get("audit_tags", []),
            "danger_tags": policy_resp.get("danger_tags", []),
            "todo_items": todo_items,
            "running_state": running_state,
            "stream_parts": stream_parts,
        }

    def process_intent(
        self,
        text: str,
        target_hosts: List[str],
        dry_run: bool = False,
        env_tag: str = "dev",
        user: str = "osagent",
        danger_acknowledged: bool = False,
    ) -> dict:
        self.session_id += 1
        request_id = f"req-{self.session_id}"

        plan = self._plan_intent(text)
        if plan:
            if plan["type"] == "chat":
                return self._chat_reply(text, request_id, plan.get("response"))
            if plan["type"] == "question":
                return self._question_reply(
                    request_id,
                    plan.get("header", "Need clarification"),
                    plan.get("question", text),
                    plan.get("options", []),
                )
            if plan["type"] == "command":
                return self._execute_command_plan(
                    plan,
                    target_hosts,
                    dry_run,
                    request_id,
                    env_tag,
                    user,
                    danger_acknowledged,
                )
            if plan["type"] == "single":
                capability = plan["capability"]
                tool = self.registry.get_tool(capability)
                if not tool:
                    return {
                        "status": "error",
                        "message": f"Tool not found for capability: {capability}",
                        "request_id": request_id,
                    }
                return self.execute_single_tool(
                    capability,
                    tool,
                    target_hosts,
                    dry_run,
                    request_id,
                    env_tag,
                    user,
                    danger_acknowledged,
                    plan.get("parameters", {}),
                )
            return self._execute_dynamic_workflow(
                plan,
                target_hosts,
                dry_run,
                request_id,
                env_tag,
                user,
                danger_acknowledged,
            )

        # Try LLM first if available
        if self.llm_client and self.llm_client.is_available():
            llm_result = self.llm_client.parse_intent(
                text, list(self.registry.tools.values())
            )
            if llm_result and llm_result.get("mode") == "chat":
                return self._chat_reply(text, request_id)
            if llm_result and llm_result.get("capability"):
                capability = llm_result["capability"]
                parameters = llm_result.get("parameters", {})
                logger.info(
                    f"LLM matched intent: {capability} with params: {parameters}"
                )
                return self.execute_direct(
                    capability,
                    parameters,
                    target_hosts,
                    dry_run,
                    env_tag,
                    user,
                    danger_acknowledged,
                )

        tool = self.registry.match_intent(text)
        if not tool:
            return self._chat_reply(text, request_id)

        capability = tool["capability"]
        inferred_parameters = self.registry.infer_parameters_from_text(capability, text)

        if capability in self.deployment_workflows:
            return self.execute_workflow(
                capability,
                tool,
                target_hosts,
                dry_run,
                request_id,
                env_tag,
                user,
                danger_acknowledged,
                inferred_parameters,
            )

        return self.execute_single_tool(
            capability,
            tool,
            target_hosts,
            dry_run,
            request_id,
            env_tag,
            user,
            danger_acknowledged,
            inferred_parameters,
        )

    def execute_workflow(
        self,
        capability: str,
        tool: dict,
        target_hosts: List[str],
        dry_run: bool,
        request_id: str,
        env_tag: str,
        user: str,
        danger_acknowledged: bool,
        inherited_parameters: Optional[dict] = None,
    ) -> dict:
        workflow = self.deployment_workflows[capability]
        workflow_results = []

        logger.info(f"Executing workflow for {capability} with {len(workflow)} steps")

        for step in workflow:
            step_capability = step.capability
            step_tool = self.registry.get_tool(step_capability)
            step_parameters = dict(step.parameters)
            if inherited_parameters:
                step_parameters.update(inherited_parameters)
            if not step_tool:
                logger.warning(f"Tool {step_capability} not found, skipping")
                continue

            # Check if step requires approval
            if step.requires_approval and not dry_run:
                policy_result = self._check_policy(
                    step_capability,
                    step_tool,
                    target_hosts,
                    dry_run,
                    request_id,
                    env_tag,
                    user,
                    danger_acknowledged,
                    step_parameters,
                )
                if policy_result:
                    return policy_result

            result = self.execute_single_tool(
                step_capability,
                step_tool,
                target_hosts,
                dry_run,
                request_id,
                env_tag,
                user,
                danger_acknowledged,
                step_parameters,
            )
            step.result = result
            workflow_results.append(
                {
                    "step": step.description,
                    "capability": step_capability,
                    "status": result.get("status"),
                    "results": result.get("results", []),
                }
            )

            if result.get("status") != "success":
                return {
                    "status": "workflow_failed",
                    "message": f"Workflow failed at step: {step.description}",
                    "request_id": request_id,
                    "workflow_results": workflow_results,
                }

        final_result = workflow_results[-1] if workflow_results else {}
        return {
            "status": "success",
            "results": final_result.get("results", []),
            "request_id": request_id,
            "workflow_summary": [
                f"{r['step']}: {r['status']}" for r in workflow_results
            ],
        }

    def _check_policy(
        self,
        capability: str,
        tool: dict,
        target_hosts: List[str],
        dry_run: bool,
        request_id: str,
        env_tag: str,
        user: str,
        danger_acknowledged: bool,
        parameters: Optional[dict] = None,
    ) -> Optional[dict]:
        parameters = parameters or {}
        risk_level = self.registry.get_risk_level(capability)
        tags = self.registry.get_tags(capability)

        policy_request = {
            "request_id": request_id,
            "capability": capability,
            "risk_level": risk_level,
            "tags": tags,
            "dry_run": dry_run,
            "parameters": parameters,
            "target_hosts": target_hosts,
            "user": user,
            "environment_context": {"env_tag": env_tag, "maintenance_window": False},
            "policy_hints": tool.get("governance", {}).get("policy_hints", {}),
        }

        policy_resp = self.policy_client.evaluate_policy(policy_request)
        if not policy_resp:
            return {
                "status": "error",
                "message": "Policy evaluation failed",
                "request_id": request_id,
            }

        if policy_resp.get("decision") == "deny":
            return {
                "status": "denied",
                "reasons": policy_resp.get("deny_reasons", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
            }

        if policy_resp.get("decision") == "needs_approval":
            return {
                "status": "needs_approval",
                "audit_tags": policy_resp.get("audit_tags", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
                "resolved_capability": capability,
                "risk_level": risk_level,
                "execution_mode": policy_resp.get("execution_mode", "concurrent"),
            }

        if policy_resp.get("danger_tags") and not danger_acknowledged:
            return {
                "status": "needs_approval",
                "audit_tags": policy_resp.get("audit_tags", []),
                "danger_tags": policy_resp.get("danger_tags", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
                "resolved_capability": capability,
                "risk_level": risk_level,
                "execution_mode": policy_resp.get("execution_mode", "concurrent"),
            }

        return None

    def execute_single_tool(
        self,
        capability: str,
        tool: dict,
        target_hosts: List[str],
        dry_run: bool,
        request_id: str,
        env_tag: str,
        user: str,
        danger_acknowledged: bool,
        parameters: Optional[dict] = None,
    ) -> dict:
        parameters = parameters or {}
        risk_level = self.registry.get_risk_level(capability)
        tags = self.registry.get_tags(capability)

        policy_request = {
            "request_id": request_id,
            "capability": capability,
            "risk_level": risk_level,
            "tags": tags,
            "dry_run": dry_run,
            "parameters": parameters,
            "target_hosts": target_hosts,
            "user": user,
            "environment_context": {"env_tag": env_tag, "maintenance_window": False},
            "policy_hints": tool.get("governance", {}).get("policy_hints", {}),
        }

        policy_resp = self.policy_client.evaluate_policy(policy_request)
        if not policy_resp:
            return {
                "status": "error",
                "message": "Policy evaluation failed",
                "request_id": request_id,
            }

        if policy_resp.get("decision") == "deny":
            return {
                "status": "denied",
                "reasons": policy_resp.get("deny_reasons", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
            }

        if policy_resp.get("decision") == "needs_approval":
            return {
                "status": "needs_approval",
                "audit_tags": policy_resp.get("audit_tags", []),
                "danger_tags": policy_resp.get("danger_tags", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
                "resolved_capability": capability,
                "risk_level": risk_level,
                "execution_mode": policy_resp.get("execution_mode", "concurrent"),
            }

        if policy_resp.get("danger_tags") and not danger_acknowledged:
            return {
                "status": "needs_approval",
                "audit_tags": policy_resp.get("audit_tags", []),
                "danger_tags": policy_resp.get("danger_tags", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
                "resolved_capability": capability,
                "risk_level": risk_level,
                "execution_mode": policy_resp.get("execution_mode", "concurrent"),
            }

        effective_dry_run = dry_run or policy_resp.get("required_dry_run", False)
        execution_mode = policy_resp.get("execution_mode", "concurrent")

        commands = []
        for host in target_hosts:
            argv = self.registry.render_command(capability, parameters)
            if not argv:
                argv = ["echo", f"Would execute {capability}"]

            commands.append(
                {"host": host, "argv": argv, "timeout_ms": 30000, "sudo": False}
            )

        exec_request = {
            "request_id": request_id,
            "capability": capability,
            "execution_mode": execution_mode,
            "dry_run": effective_dry_run,
            "commands": commands,
        }

        exec_resp = self.exec_client.execute_command(exec_request)
        if not exec_resp:
            return {
                "status": "error",
                "message": "Execution failed",
                "request_id": request_id,
            }

        results = exec_resp.get("results", [])
        total_duration_ms = exec_resp.get("total_duration_ms", 0)

        tool_result_parts = []
        for result in results:
            tool_result_parts.append(
                {
                    "request_id": request_id,
                    "part_type": "tool_result",
                    "payload": {
                        "tool_call_id": f"{request_id}-{capability}",
                        "tool_name": capability,
                        "success": result.get("status") == "ok"
                        and result.get("exit_code", 1) == 0,
                        "output": result.get("stdout", ""),
                        "error": result.get("stderr", ""),
                        "duration_ms": result.get("duration_ms", 0),
                        "host": result.get("host", ""),
                    },
                }
            )

        return {
            "status": "success",
            "results": results,
            "total_duration_ms": total_duration_ms,
            "request_id": request_id,
            "policy_version": policy_resp.get("policy_version", ""),
            "resolved_capability": capability,
            "risk_level": risk_level,
            "execution_mode": execution_mode,
            "todo_items": [
                {
                    "id": "policy-check",
                    "label": "check policy",
                    "state": "completed",
                    "capability": capability,
                    "hosts": target_hosts,
                },
                {
                    "id": "execute-tool",
                    "label": "execute tool",
                    "state": "completed",
                    "capability": capability,
                    "hosts": target_hosts,
                },
            ],
            "running_state": {
                "request_id": request_id,
                "llm_status": "completed",
                "capability": capability,
                "hosts": target_hosts,
                "duration_ms": total_duration_ms,
                "description": "tool execution completed",
            },
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "tool_call",
                    "payload": {
                        "tool_call_id": f"{request_id}-{capability}",
                        "name": capability,
                        "arguments": parameters,
                        "status": "completed",
                    },
                },
                *tool_result_parts,
                {
                    "request_id": request_id,
                    "part_type": "final_summary",
                    "payload": {
                        "status": "success",
                        "duration_ms": total_duration_ms,
                    },
                },
            ],
        }

    def execute_direct(
        self,
        capability: str,
        parameters: dict,
        target_hosts: List[str],
        dry_run: bool = False,
        env_tag: str = "dev",
        user: str = "osagent",
        danger_acknowledged: bool = False,
    ) -> dict:
        self.session_id += 1
        request_id = f"req-{self.session_id}"

        risk_level = self.registry.get_risk_level(capability)
        tags = self.registry.get_tags(capability)

        policy_request = {
            "request_id": request_id,
            "capability": capability,
            "risk_level": risk_level,
            "tags": tags,
            "dry_run": dry_run,
            "parameters": parameters,
            "target_hosts": target_hosts,
            "user": user,
            "environment_context": {"env_tag": env_tag, "maintenance_window": False},
        }

        policy_resp = self.policy_client.evaluate_policy(policy_request)
        if not policy_resp:
            return {
                "status": "error",
                "message": "Policy evaluation failed",
                "request_id": request_id,
            }

        if policy_resp.get("decision") == "deny":
            return {
                "status": "denied",
                "reasons": policy_resp.get("deny_reasons", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
                "resolved_capability": capability,
                "risk_level": risk_level,
            }

        if policy_resp.get("decision") == "needs_approval":
            return {
                "status": "needs_approval",
                "audit_tags": policy_resp.get("audit_tags", []),
                "danger_tags": policy_resp.get("danger_tags", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
                "resolved_capability": capability,
                "risk_level": risk_level,
                "execution_mode": policy_resp.get("execution_mode", "concurrent"),
            }

        if policy_resp.get("danger_tags") and not danger_acknowledged:
            return {
                "status": "needs_approval",
                "audit_tags": policy_resp.get("audit_tags", []),
                "danger_tags": policy_resp.get("danger_tags", []),
                "request_id": request_id,
                "policy_version": policy_resp.get("policy_version", ""),
                "resolved_capability": capability,
                "risk_level": risk_level,
                "execution_mode": policy_resp.get("execution_mode", "concurrent"),
            }

        effective_dry_run = dry_run or policy_resp.get("required_dry_run", False)
        execution_mode = policy_resp.get("execution_mode", "concurrent")

        commands = []
        for host in target_hosts:
            argv = self.registry.render_command(capability, parameters)
            if not argv:
                return {
                    "status": "error",
                    "message": f"Cannot render command for {capability}",
                    "request_id": request_id,
                }

            commands.append(
                {"host": host, "argv": argv, "timeout_ms": 30000, "sudo": False}
            )

        exec_request = {
            "request_id": request_id,
            "capability": capability,
            "execution_mode": execution_mode,
            "dry_run": effective_dry_run,
            "commands": commands,
        }

        exec_resp = self.exec_client.execute_command(exec_request)
        if not exec_resp:
            return {
                "status": "error",
                "message": "Execution failed",
                "request_id": request_id,
            }

        return {
            "status": "success",
            "results": exec_resp.get("results", []),
            "total_duration_ms": exec_resp.get("total_duration_ms", 0),
            "request_id": request_id,
            "policy_version": policy_resp.get("policy_version", ""),
            "resolved_capability": capability,
            "risk_level": risk_level,
            "execution_mode": execution_mode,
            "todo_items": [
                {
                    "id": "policy-check",
                    "label": "check policy",
                    "state": "completed",
                    "capability": capability,
                    "hosts": target_hosts,
                },
                {
                    "id": "execute-direct",
                    "label": "execute direct command",
                    "state": "completed",
                    "capability": capability,
                    "hosts": target_hosts,
                },
            ],
            "running_state": {
                "request_id": request_id,
                "llm_status": "completed",
                "capability": capability,
                "hosts": target_hosts,
                "duration_ms": exec_resp.get("total_duration_ms", 0),
                "description": "direct capability execution completed",
            },
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "tool_progress",
                    "payload": {"capability": capability, "hosts": target_hosts},
                },
                {
                    "request_id": request_id,
                    "part_type": "final_summary",
                    "payload": {
                        "status": "success",
                        "duration_ms": exec_resp.get("total_duration_ms", 0),
                    },
                },
            ],
        }
