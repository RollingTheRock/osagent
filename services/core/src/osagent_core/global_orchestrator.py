import copy
import time
import uuid
from typing import Any, Dict, List, Optional

from .orchestrator import Orchestrator
from .registry import ToolRegistry
from .uds_client import UDSClient


WORKFLOW_NGINX_CHECK_RESTART = "nginx_check_restart_if_stopped"


class GlobalTaskError(Exception):
    def __init__(self, message: str, *, code: str = "invalid_request"):
        super().__init__(message)
        self.code = code
        self.message = message


class GlobalOrchestrator:
    def __init__(
        self,
        registry: ToolRegistry,
        policy_client: UDSClient,
        exec_client: UDSClient,
        orchestrator: Orchestrator,
    ):
        self.registry = registry
        self.policy_client = policy_client
        self.exec_client = exec_client
        self.orchestrator = orchestrator
        self._tasks: Dict[str, Dict[str, Any]] = {}

    def create_task(
        self,
        workflow: str,
        service_name: str,
        target_hosts: List[str],
        dry_run: bool,
        env_tag: str,
        user: str,
        text: Optional[str] = None,
    ) -> Dict[str, Any]:
        normalized_workflow = (workflow or "").strip() or WORKFLOW_NGINX_CHECK_RESTART
        if normalized_workflow != WORKFLOW_NGINX_CHECK_RESTART:
            raise GlobalTaskError(
                f"Unsupported workflow: {normalized_workflow}",
                code="unsupported_workflow",
            )

        service = (service_name or "").strip() or "nginx"
        hosts = list(target_hosts or ["localhost"])
        task_id = f"gtask_{uuid.uuid4().hex[:12]}"
        now = time.time()

        task = {
            "task_id": task_id,
            "workflow": normalized_workflow,
            "status": "planned",
            "input": {
                "text": text or "",
                "service_name": service,
                "target_hosts": hosts,
                "dry_run": dry_run,
                "env_tag": env_tag,
                "user": user,
            },
            "plan": {
                "steps": [
                    {
                        "id": "check",
                        "capability": "check_service_status",
                        "description": f"Check {service} status on selected hosts",
                    },
                    {
                        "id": "restart_if_needed",
                        "capability": "restart_service",
                        "description": f"Restart {service} on hosts where it is stopped",
                        "condition": "host_state == stopped",
                        "approval_required": True,
                    },
                    {
                        "id": "verify",
                        "capability": "check_service_status",
                        "description": f"Verify {service} after restart",
                    },
                ]
            },
            "current_step": "check",
            "host_assessment": {
                "running": [],
                "stopped": [],
                "unreachable": [],
                "unknown": [],
            },
            "pending_approval": None,
            "step_results": {},
            "summary": "",
            "events": [],
            "created_at": now,
            "updated_at": now,
        }
        self._append_event(
            task,
            "task_planned",
            f"Task planned for {service} on {len(hosts)} host(s)",
            {"workflow": normalized_workflow, "hosts": hosts},
        )

        self._tasks[task_id] = task
        return copy.deepcopy(task)

    def list_tasks(self) -> List[Dict[str, Any]]:
        tasks = [copy.deepcopy(item) for item in self._tasks.values()]
        return sorted(tasks, key=lambda item: item.get("created_at", 0), reverse=True)

    def get_task(self, task_id: str) -> Optional[Dict[str, Any]]:
        task = self._tasks.get(task_id)
        return copy.deepcopy(task) if task else None

    def get_task_events(self, task_id: str) -> Optional[List[Dict[str, Any]]]:
        task = self._tasks.get(task_id)
        if not task:
            return None
        return [dict(item) for item in task.get("events", [])]

    def run_task(self, task_id: str) -> Dict[str, Any]:
        task = self._tasks.get(task_id)
        if not task:
            raise GlobalTaskError("Task not found", code="not_found")
        if task.get("status") not in {"planned", "running"}:
            raise GlobalTaskError(
                f"Task cannot run from status: {task.get('status')}",
                code="invalid_state",
            )

        task["status"] = "running"
        task["current_step"] = "check"
        self._append_event(task, "check_started", "Checking service status", {})

        service_name = task["input"]["service_name"]
        target_hosts = list(task["input"]["target_hosts"])
        dry_run = bool(task["input"]["dry_run"])
        env_tag = str(task["input"]["env_tag"])
        user = str(task["input"]["user"])

        check_result = self.orchestrator.execute_direct(
            "check_service_status",
            {"service_name": service_name},
            target_hosts,
            dry_run,
            env_tag,
            user,
            False,
        )
        task["step_results"]["check"] = check_result

        if check_result.get("status") != "success":
            task["status"] = "failed"
            task["summary"] = "Service status check failed before orchestration could continue."
            self._append_event(
                task,
                "check_failed",
                "Service status check failed",
                {
                    "status": check_result.get("status"),
                    "message": check_result.get("message", ""),
                },
            )
            task["updated_at"] = time.time()
            return copy.deepcopy(task)

        assessment = self._assess_host_states(check_result.get("results", []))
        task["host_assessment"] = assessment

        stopped_hosts = list(assessment.get("stopped", []))
        if not stopped_hosts:
            task["status"] = "completed"
            task["current_step"] = "verify"
            task["summary"] = (
                f"{service_name} is already running on all reachable hosts; no restart required."
            )
            self._append_event(
                task,
                "task_completed_no_restart",
                "No restart required",
                {"running_hosts": assessment.get("running", [])},
            )
            task["updated_at"] = time.time()
            return copy.deepcopy(task)

        task["status"] = "awaiting_approval"
        task["current_step"] = "restart_if_needed"
        task["pending_approval"] = {
            "approval_id": f"approval_{uuid.uuid4().hex[:10]}",
            "capability": "restart_service",
            "parameters": {"service_name": service_name},
            "hosts": stopped_hosts,
            "reason": "Service appears stopped on one or more hosts",
            "required": True,
            "created_at": time.time(),
        }
        task["summary"] = (
            f"{service_name} appears stopped on {len(stopped_hosts)} host(s); approval required to restart."
        )
        self._append_event(
            task,
            "approval_required",
            "Approval required before restart",
            {"hosts": stopped_hosts, "capability": "restart_service"},
        )
        task["updated_at"] = time.time()
        return copy.deepcopy(task)

    def approve_task(
        self,
        task_id: str,
        approved_by: str,
        target_hosts: Optional[List[str]] = None,
        note: Optional[str] = None,
        dry_run: Optional[bool] = None,
    ) -> Dict[str, Any]:
        task = self._tasks.get(task_id)
        if not task:
            raise GlobalTaskError("Task not found", code="not_found")
        if task.get("status") != "awaiting_approval":
            raise GlobalTaskError(
                f"Task is not awaiting approval: {task.get('status')}",
                code="invalid_state",
            )

        pending = task.get("pending_approval") or {}
        pending_hosts = list(pending.get("hosts", []))
        if not pending_hosts:
            raise GlobalTaskError(
                "Task has no pending approval hosts",
                code="invalid_state",
            )

        selected_hosts = list(target_hosts or pending_hosts)
        if not selected_hosts:
            raise GlobalTaskError("Approval target hosts cannot be empty")
        disallowed_hosts = [host for host in selected_hosts if host not in pending_hosts]
        if disallowed_hosts:
            raise GlobalTaskError(
                f"Approval hosts must be a subset of pending hosts: {disallowed_hosts}"
            )

        service_name = task["input"]["service_name"]
        env_tag = str(task["input"]["env_tag"])
        user = str(task["input"]["user"])
        effective_dry_run = bool(task["input"]["dry_run"] if dry_run is None else dry_run)

        task["status"] = "running"
        task["current_step"] = "restart_if_needed"
        self._append_event(
            task,
            "approval_granted",
            "Restart approved",
            {
                "approved_by": approved_by,
                "hosts": selected_hosts,
                "note": note or "",
                "dry_run": effective_dry_run,
            },
        )

        restart_result = self._execute_with_manual_approval(
            capability="restart_service",
            parameters={"service_name": service_name},
            target_hosts=selected_hosts,
            dry_run=effective_dry_run,
            env_tag=env_tag,
            user=user,
            approved_by=approved_by,
        )
        task["step_results"]["restart_if_needed"] = restart_result

        if restart_result.get("status") != "success":
            task["status"] = "failed"
            task["summary"] = "Restart step failed after approval."
            self._append_event(
                task,
                "restart_failed",
                "Restart failed",
                {
                    "status": restart_result.get("status"),
                    "message": restart_result.get("message", ""),
                },
            )
            task["updated_at"] = time.time()
            return copy.deepcopy(task)

        task["current_step"] = "verify"
        self._append_event(task, "verify_started", "Running post-restart verification", {})

        verify_result = self.orchestrator.execute_direct(
            "check_service_status",
            {"service_name": service_name},
            selected_hosts,
            effective_dry_run,
            env_tag,
            user,
            False,
        )
        task["step_results"]["verify"] = verify_result

        if verify_result.get("status") != "success":
            task["status"] = "failed"
            task["summary"] = "Verification failed after restart."
            self._append_event(
                task,
                "verify_failed",
                "Verification step failed",
                {
                    "status": verify_result.get("status"),
                    "message": verify_result.get("message", ""),
                },
            )
            task["updated_at"] = time.time()
            return copy.deepcopy(task)

        final_assessment = self._assess_host_states(verify_result.get("results", []))
        task["host_assessment"] = final_assessment
        still_stopped = list(final_assessment.get("stopped", []))
        unreachable = list(final_assessment.get("unreachable", []))

        if still_stopped or unreachable:
            task["status"] = "failed"
            task["summary"] = (
                f"Restart completed but verification is not clean. "
                f"stopped={len(still_stopped)}, unreachable={len(unreachable)}"
            )
            self._append_event(
                task,
                "task_failed_post_verify",
                "Verification found unresolved hosts",
                {"stopped": still_stopped, "unreachable": unreachable},
            )
        else:
            task["status"] = "completed"
            task["summary"] = f"{service_name} restart workflow completed successfully."
            self._append_event(
                task,
                "task_completed",
                "Restart workflow completed",
                {"running": final_assessment.get("running", [])},
            )

        task["pending_approval"] = None
        task["updated_at"] = time.time()
        return copy.deepcopy(task)

    def _execute_with_manual_approval(
        self,
        capability: str,
        parameters: Dict[str, Any],
        target_hosts: List[str],
        dry_run: bool,
        env_tag: str,
        user: str,
        approved_by: str,
    ) -> Dict[str, Any]:
        tool = self.registry.get_tool(capability)
        if not tool:
            return {
                "status": "error",
                "message": f"Tool not found: {capability}",
                "results": [],
            }

        merged_parameters = self.registry.with_parameter_defaults(capability, parameters)
        argv = self.registry.render_command(capability, merged_parameters)
        if not argv:
            return {
                "status": "error",
                "message": f"Unable to render command for {capability}",
                "results": [],
            }

        policy_request = {
            "request_id": f"manual-approval-{uuid.uuid4().hex[:8]}",
            "capability": capability,
            "risk_level": self.registry.get_risk_level(capability),
            "tags": self.registry.get_tags(capability),
            "dry_run": dry_run,
            "parameters": merged_parameters,
            "target_hosts": target_hosts,
            "user": user,
            "environment_context": {"env_tag": env_tag, "maintenance_window": False},
            "policy_hints": tool.get("governance", {}).get("policy_hints", {}),
        }
        policy_resp = self.policy_client.evaluate_policy(policy_request) or {}
        if policy_resp.get("decision") == "deny":
            return {
                "status": "denied",
                "message": "Policy denied even after manual approval",
                "policy": policy_resp,
                "results": [],
            }

        effective_dry_run = bool(dry_run or policy_resp.get("required_dry_run", False))
        timeout_ms = self._timeout_ms_from_tool(tool)
        exec_request = {
            "request_id": f"exec-{uuid.uuid4().hex[:8]}",
            "capability": capability,
            "execution_mode": policy_resp.get(
                "execution_mode",
                tool.get("governance", {}).get("execution_mode", "sequential"),
            ),
            "dry_run": effective_dry_run,
            "commands": [
                {
                    "host": host,
                    "argv": argv,
                    "timeout_ms": timeout_ms,
                    "sudo": bool(tool.get("cli", {}).get("sudo", False)),
                }
                for host in target_hosts
            ],
        }
        exec_resp = self.exec_client.execute_command(exec_request)
        if not exec_resp:
            return {
                "status": "error",
                "message": "Execution service returned no response",
                "policy": policy_resp,
                "results": [],
            }

        return {
            "status": "success",
            "message": "Executed with explicit global approval",
            "approved_by": approved_by,
            "manual_approval_bypass": bool(policy_resp.get("decision") == "needs_approval"),
            "policy": policy_resp,
            "results": exec_resp.get("results", []),
            "total_duration_ms": exec_resp.get("total_duration_ms", 0),
            "argv": argv,
        }

    def _assess_host_states(self, results: List[Dict[str, Any]]) -> Dict[str, List[str]]:
        running: List[str] = []
        stopped: List[str] = []
        unreachable: List[str] = []
        unknown: List[str] = []

        for item in results:
            host = str(item.get("host", "unknown"))
            status = str(item.get("status", ""))
            details = " ".join(
                [
                    str(item.get("stdout", "")),
                    str(item.get("stderr", "")),
                    str(item.get("summary", "")),
                ]
            ).lower()

            if status in {"connect_failed", "timeout"}:
                unreachable.append(host)
                continue

            if "active (running)" in details:
                running.append(host)
                continue

            stopped_markers = [
                "inactive",
                "failed",
                "dead",
                "not running",
                "could not be found",
            ]
            if status == "non_zero_exit" or any(marker in details for marker in stopped_markers):
                stopped.append(host)
                continue

            if status == "ok":
                unknown.append(host)
                continue

            unknown.append(host)

        return {
            "running": sorted(set(running)),
            "stopped": sorted(set(stopped)),
            "unreachable": sorted(set(unreachable)),
            "unknown": sorted(set(unknown)),
        }

    def _append_event(
        self,
        task: Dict[str, Any],
        event_type: str,
        message: str,
        data: Optional[Dict[str, Any]] = None,
    ) -> None:
        task.setdefault("events", []).append(
            {
                "event_id": f"gevt_{uuid.uuid4().hex[:10]}",
                "type": event_type,
                "message": message,
                "data": data or {},
                "created_at": time.time(),
            }
        )

    def _timeout_ms_from_tool(self, tool: Dict[str, Any]) -> int:
        timeout_value = str(tool.get("cli", {}).get("timeout", "30s")).strip().lower()
        if timeout_value.endswith("ms"):
            raw = timeout_value[:-2]
            return max(1000, int(raw))
        if timeout_value.endswith("s"):
            raw = timeout_value[:-1]
            return max(1000, int(float(raw) * 1000))
        if timeout_value.endswith("m"):
            raw = timeout_value[:-1]
            return max(1000, int(float(raw) * 60000))
        return 30000
