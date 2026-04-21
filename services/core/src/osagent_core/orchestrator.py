import logging
from typing import Dict, List, Optional, Any
from .registry import ToolRegistry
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

    def process_intent(
        self, text: str, target_hosts: List[str], dry_run: bool = False
    ) -> dict:
        self.session_id += 1
        request_id = f"req-{self.session_id}"

        # Try LLM first if available
        if self.llm_client and self.llm_client.is_available():
            llm_result = self.llm_client.parse_intent(
                text, list(self.registry.tools.values())
            )
            if llm_result and llm_result.get("capability"):
                capability = llm_result["capability"]
                parameters = llm_result.get("parameters", {})
                logger.info(
                    f"LLM matched intent: {capability} with params: {parameters}"
                )
                return self.execute_direct(
                    capability, parameters, target_hosts, dry_run
                )

        tool = self.registry.match_intent(text)
        if not tool:
            return {
                "status": "error",
                "message": f"No tool matched for intent: {text}",
                "request_id": request_id,
            }

        capability = tool["capability"]

        if capability in self.deployment_workflows:
            return self.execute_workflow(
                capability, tool, target_hosts, dry_run, request_id
            )

        return self.execute_single_tool(
            capability, tool, target_hosts, dry_run, request_id
        )

    def execute_workflow(
        self,
        capability: str,
        tool: dict,
        target_hosts: List[str],
        dry_run: bool,
        request_id: str,
    ) -> dict:
        workflow = self.deployment_workflows[capability]
        workflow_results = []

        logger.info(f"Executing workflow for {capability} with {len(workflow)} steps")

        for step in workflow:
            step_capability = step.capability
            step_tool = self.registry.get_tool(step_capability)
            if not step_tool:
                logger.warning(f"Tool {step_capability} not found, skipping")
                continue

            # Check if step requires approval
            if step.requires_approval and not dry_run:
                policy_result = self._check_policy(
                    step_capability, step_tool, target_hosts, dry_run, request_id
                )
                if policy_result:
                    return policy_result

            result = self.execute_single_tool(
                step_capability, step_tool, target_hosts, dry_run, request_id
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
    ) -> Optional[dict]:
        risk_level = self.registry.get_risk_level(capability)
        tags = self.registry.get_tags(capability)

        policy_request = {
            "request_id": request_id,
            "capability": capability,
            "risk_level": risk_level,
            "tags": tags,
            "dry_run": dry_run,
            "parameters": {},
            "target_hosts": target_hosts,
            "user": "osagent",
            "environment_context": {"env_tag": "dev", "maintenance_window": False},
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
            }

        return None

    def execute_single_tool(
        self,
        capability: str,
        tool: dict,
        target_hosts: List[str],
        dry_run: bool,
        request_id: str,
    ) -> dict:
        risk_level = self.registry.get_risk_level(capability)
        tags = self.registry.get_tags(capability)

        policy_request = {
            "request_id": request_id,
            "capability": capability,
            "risk_level": risk_level,
            "tags": tags,
            "dry_run": dry_run,
            "parameters": {},
            "target_hosts": target_hosts,
            "user": "osagent",
            "environment_context": {"env_tag": "dev", "maintenance_window": False},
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
            }

        effective_dry_run = dry_run or policy_resp.get("required_dry_run", False)
        execution_mode = policy_resp.get("execution_mode", "concurrent")

        commands = []
        for host in target_hosts:
            argv = self.registry.render_command(capability, {})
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

        return {
            "status": "success",
            "results": exec_resp.get("results", []),
            "total_duration_ms": exec_resp.get("total_duration_ms", 0),
            "request_id": request_id,
            "policy_version": policy_resp.get("policy_version", ""),
        }

    def execute_direct(
        self,
        capability: str,
        parameters: dict,
        target_hosts: List[str],
        dry_run: bool = False,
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
            "user": "osagent",
            "environment_context": {"env_tag": "dev", "maintenance_window": False},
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
        }
