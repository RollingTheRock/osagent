import asyncio
import contextlib
import copy
import re
import time
import uuid
from typing import Any, Dict, List, Optional

from .orchestrator import Orchestrator


DEFAULT_GUARDIAN_PROCESS_NAME = "guardian-demo-bin"
DEFAULT_GUARDIAN_PROCESS_RUNTIME_SECONDS = 45
DEFAULT_GUARDIAN_CHECK_INTERVAL_SECONDS = 5
MAX_EVENT_HISTORY = 500


class GuardianTaskError(Exception):
    def __init__(self, message: str, *, code: str = "invalid_request"):
        super().__init__(message)
        self.code = code
        self.message = message


class GuardianOrchestrator:
    def __init__(self, orchestrator: Orchestrator):
        self.orchestrator = orchestrator
        self._plans: Dict[str, Dict[str, Any]] = {}
        self._loop_tasks: Dict[str, asyncio.Task] = {}
        self._lock = asyncio.Lock()

    async def shutdown(self) -> None:
        async with self._lock:
            plan_ids = list(self._loop_tasks.keys())
        for plan_id in plan_ids:
            try:
                await self.stop_plan(
                    plan_id,
                    requested_by="system",
                    note="guardian orchestrator shutdown",
                )
            except GuardianTaskError:
                continue

    async def create_plan(
        self,
        name: str,
        target_hosts: List[str],
        process_name: str,
        process_runtime_seconds: int,
        check_interval_seconds: int,
        env_tag: str,
        user: str,
        dry_run: bool,
        auto_start: bool,
        bootstrap_demo_process: bool,
    ) -> Dict[str, Any]:
        hosts = self._normalize_hosts(target_hosts)
        safe_process_name = self._validate_process_name(process_name)
        runtime_seconds = self._validate_runtime_seconds(process_runtime_seconds)
        interval_seconds = self._validate_interval_seconds(check_interval_seconds)
        plan_name = (name or "").strip() or "guardian-dual-host-demo"
        process_path = f"/tmp/{safe_process_name}"
        now = time.time()
        plan_id = f"gplan_{uuid.uuid4().hex[:12]}"

        sub_agents = [
            {
                "agent_id": f"subagent_{idx + 1}",
                "host": host,
                "status": "unknown",
                "consecutive_failures": 0,
                "last_checked_at": None,
                "last_heartbeat_at": None,
                "last_transition_at": now,
                "last_result": None,
            }
            for idx, host in enumerate(hosts)
        ]

        plan = {
            "plan_id": plan_id,
            "name": plan_name,
            "status": "planned",
            "input": {
                "target_hosts": hosts,
                "env_tag": env_tag,
                "user": user,
                "dry_run": bool(dry_run),
                "process_name": safe_process_name,
                "process_path": process_path,
                "process_runtime_seconds": runtime_seconds,
                "check_interval_seconds": interval_seconds,
                "bootstrap_demo_process": bool(bootstrap_demo_process),
                "auto_start": bool(auto_start),
            },
            "sub_agents": sub_agents,
            "coordinator": {
                "status": "idle",
                "healthy_hosts": 0,
                "alert_hosts": 0,
                "unreachable_hosts": 0,
                "last_report": None,
            },
            "incidents": {"open": {}, "history": []},
            "events": [],
            "cycle_count": 0,
            "summary": "",
            "bootstrap_result": None,
            "created_at": now,
            "updated_at": now,
            "started_at": None,
            "stopped_at": None,
        }
        self._append_event(
            plan,
            "plan_created",
            f"Guardian plan created for {len(hosts)} host(s)",
            {
                "name": plan_name,
                "hosts": hosts,
                "process_path": process_path,
                "runtime_seconds": runtime_seconds,
                "interval_seconds": interval_seconds,
            },
        )

        async with self._lock:
            self._plans[plan_id] = plan

        if auto_start:
            return await self.start_plan(
                plan_id,
                requested_by=user,
                note="auto start enabled",
            )
        return await self.get_plan(plan_id)

    async def list_plans(self) -> List[Dict[str, Any]]:
        async with self._lock:
            plans = [copy.deepcopy(item) for item in self._plans.values()]
        return sorted(plans, key=lambda item: item.get("created_at", 0), reverse=True)

    async def get_plan(self, plan_id: str) -> Dict[str, Any]:
        async with self._lock:
            plan = self._plans.get(plan_id)
            if not plan:
                raise GuardianTaskError("Plan not found", code="not_found")
            return copy.deepcopy(plan)

    async def get_plan_events(self, plan_id: str) -> List[Dict[str, Any]]:
        async with self._lock:
            plan = self._plans.get(plan_id)
            if not plan:
                raise GuardianTaskError("Plan not found", code="not_found")
            return [dict(event) for event in plan.get("events", [])]

    async def start_plan(
        self,
        plan_id: str,
        requested_by: str,
        note: Optional[str] = None,
    ) -> Dict[str, Any]:
        plan_snapshot: Dict[str, Any]
        async with self._lock:
            plan = self._plans.get(plan_id)
            if not plan:
                raise GuardianTaskError("Plan not found", code="not_found")

            existing = self._loop_tasks.get(plan_id)
            if plan.get("status") == "running" and existing and not existing.done():
                return copy.deepcopy(plan)

            plan["status"] = "running"
            plan["started_at"] = plan.get("started_at") or time.time()
            plan["updated_at"] = time.time()
            plan["stopped_at"] = None
            plan["coordinator"]["status"] = "monitoring"
            self._append_event(
                plan,
                "plan_started",
                "Guardian monitoring started",
                {"requested_by": requested_by, "note": note or ""},
            )
            plan_snapshot = copy.deepcopy(plan)

        if plan_snapshot["input"].get("bootstrap_demo_process", True):
            bootstrap_result = await self._bootstrap_demo_process(plan_snapshot)
            async with self._lock:
                latest = self._plans.get(plan_id)
                if latest:
                    latest["bootstrap_result"] = bootstrap_result
                    latest["updated_at"] = time.time()
                    self._append_event(
                        latest,
                        "bootstrap_completed",
                        "Demo guardian processes bootstrap finished",
                        bootstrap_result,
                    )

        async with self._lock:
            latest = self._plans.get(plan_id)
            if not latest:
                raise GuardianTaskError("Plan not found", code="not_found")
            existing = self._loop_tasks.get(plan_id)
            if not existing or existing.done():
                self._loop_tasks[plan_id] = asyncio.create_task(
                    self._run_guardian_loop(plan_id)
                )
            return copy.deepcopy(latest)

    async def stop_plan(
        self,
        plan_id: str,
        requested_by: str,
        note: Optional[str] = None,
    ) -> Dict[str, Any]:
        loop_task: Optional[asyncio.Task] = None
        async with self._lock:
            plan = self._plans.get(plan_id)
            if not plan:
                raise GuardianTaskError("Plan not found", code="not_found")

            plan["status"] = "stopped"
            plan["stopped_at"] = time.time()
            plan["updated_at"] = time.time()
            plan["coordinator"]["status"] = "stopped"
            self._append_event(
                plan,
                "plan_stopped",
                "Guardian monitoring stopped",
                {"requested_by": requested_by, "note": note or ""},
            )
            loop_task = self._loop_tasks.pop(plan_id, None)
            snapshot = copy.deepcopy(plan)

        if loop_task and not loop_task.done():
            loop_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await loop_task
        return snapshot

    async def _run_guardian_loop(self, plan_id: str) -> None:
        try:
            while True:
                async with self._lock:
                    plan = self._plans.get(plan_id)
                    if not plan or plan.get("status") != "running":
                        return
                    plan_snapshot = copy.deepcopy(plan)

                await self._run_single_cycle(plan_snapshot)
                await asyncio.sleep(plan_snapshot["input"]["check_interval_seconds"])
        except asyncio.CancelledError:
            raise
        except Exception as error:
            async with self._lock:
                plan = self._plans.get(plan_id)
                if not plan:
                    return
                plan["status"] = "failed"
                plan["updated_at"] = time.time()
                plan["coordinator"]["status"] = "failed"
                self._append_event(
                    plan,
                    "plan_failed",
                    "Guardian loop failed unexpectedly",
                    {"error": str(error)},
                )
        finally:
            async with self._lock:
                current = self._loop_tasks.get(plan_id)
                if current and (
                    current is asyncio.current_task() or current.done()
                ):
                    self._loop_tasks.pop(plan_id, None)

    async def _run_single_cycle(self, plan_snapshot: Dict[str, Any]) -> None:
        check_tasks = [
            self._check_host(plan_snapshot, host)
            for host in plan_snapshot["input"]["target_hosts"]
        ]
        check_results = await asyncio.gather(*check_tasks, return_exceptions=True)
        new_incidents: List[Dict[str, Any]] = []
        now = time.time()

        async with self._lock:
            plan = self._plans.get(plan_snapshot["plan_id"])
            if not plan or plan.get("status") != "running":
                return

            plan["cycle_count"] = int(plan.get("cycle_count", 0)) + 1
            plan["updated_at"] = now

            healthy_hosts = 0
            alert_hosts = 0
            unreachable_hosts = 0

            sub_agents = {item["host"]: item for item in plan.get("sub_agents", [])}
            open_incidents = plan.setdefault("incidents", {}).setdefault("open", {})

            for item in check_results:
                if isinstance(item, Exception):
                    continue
                host = item["host"]
                sub_agent = sub_agents.get(host)
                if not sub_agent:
                    continue

                previous = sub_agent.get("status", "unknown")
                current = item["state"]
                sub_agent["status"] = current
                sub_agent["last_checked_at"] = item["checked_at"]
                sub_agent["last_result"] = item["result"]
                if current == "healthy":
                    sub_agent["consecutive_failures"] = 0
                    sub_agent["last_heartbeat_at"] = item["checked_at"]
                    healthy_hosts += 1
                elif current == "unreachable":
                    sub_agent["consecutive_failures"] = int(
                        sub_agent.get("consecutive_failures", 0)
                    ) + 1
                    unreachable_hosts += 1
                else:
                    sub_agent["consecutive_failures"] = int(
                        sub_agent.get("consecutive_failures", 0)
                    ) + 1
                    alert_hosts += 1

                if previous != current:
                    sub_agent["last_transition_at"] = item["checked_at"]
                    self._append_event(
                        plan,
                        "subagent_state_changed",
                        f"{host} transitioned from {previous} to {current}",
                        {"host": host, "previous": previous, "current": current},
                    )

                if current == "healthy":
                    if host in open_incidents:
                        incident = open_incidents.pop(host)
                        incident["resolved_at"] = item["checked_at"]
                        incident["resolution"] = "process restored"
                        plan["incidents"].setdefault("history", []).append(incident)
                        self._append_event(
                            plan,
                            "incident_resolved",
                            f"Incident resolved on {host}",
                            {"host": host, "incident_id": incident["incident_id"]},
                        )
                else:
                    if host not in open_incidents:
                        incident = {
                            "incident_id": f"ginc_{uuid.uuid4().hex[:10]}",
                            "host": host,
                            "status": current,
                            "opened_at": item["checked_at"],
                            "last_seen_at": item["checked_at"],
                            "check_result": item["result"],
                            "report": None,
                        }
                        open_incidents[host] = incident
                        self._append_event(
                            plan,
                            "incident_opened",
                            f"Incident opened on {host}",
                            {
                                "host": host,
                                "incident_id": incident["incident_id"],
                                "status": current,
                            },
                        )
                        new_incidents.append(copy.deepcopy(incident))
                    else:
                        open_incidents[host]["last_seen_at"] = item["checked_at"]
                        open_incidents[host]["status"] = current
                        open_incidents[host]["check_result"] = item["result"]

            plan["coordinator"] = {
                **plan.get("coordinator", {}),
                "status": "monitoring",
                "healthy_hosts": healthy_hosts,
                "alert_hosts": alert_hosts,
                "unreachable_hosts": unreachable_hosts,
                "last_report": plan.get("coordinator", {}).get("last_report"),
            }
            plan["summary"] = (
                f"healthy={healthy_hosts}, alert={alert_hosts}, "
                f"unreachable={unreachable_hosts}, cycle={plan['cycle_count']}"
            )

        for incident in new_incidents:
            report = self._build_recommendation_report(plan_snapshot, incident)
            async with self._lock:
                plan = self._plans.get(plan_snapshot["plan_id"])
                if not plan:
                    continue
                open_incidents = plan.setdefault("incidents", {}).setdefault("open", {})
                current_incident = open_incidents.get(incident["host"])
                if not current_incident:
                    continue
                current_incident["report"] = report
                plan["coordinator"]["last_report"] = report
                self._append_event(
                    plan,
                    "coordinator_report_ready",
                    f"Coordinator report generated for {incident['host']}",
                    {"host": incident["host"], "report_id": report["report_id"]},
                )

    async def _check_host(self, plan_snapshot: Dict[str, Any], host: str) -> Dict[str, Any]:
        result = await asyncio.to_thread(
            self.orchestrator.execute_command_argv,
            ["pgrep", "-f", plan_snapshot["input"]["process_path"]],
            [host],
            False,
            plan_snapshot["input"]["env_tag"],
            plan_snapshot["input"]["user"],
            False,
        )
        host_result = self._first_host_result(result)
        host_status = str(host_result.get("status", "connect_failed"))
        if result.get("status") == "success" and host_status == "ok":
            state = "healthy"
        elif host_status in {"connect_failed", "timeout"}:
            state = "unreachable"
        else:
            state = "alert"
        return {
            "host": host,
            "checked_at": time.time(),
            "state": state,
            "result": {
                "status": result.get("status", "error"),
                "host_status": host_status,
                "stdout": str(host_result.get("stdout", ""))[:500],
                "stderr": str(host_result.get("stderr", ""))[:500],
                "summary": str(host_result.get("summary", ""))[:200],
            },
        }

    async def _bootstrap_demo_process(self, plan_snapshot: Dict[str, Any]) -> Dict[str, Any]:
        hosts = list(plan_snapshot["input"]["target_hosts"])
        process_path = plan_snapshot["input"]["process_path"]
        runtime_seconds = plan_snapshot["input"]["process_runtime_seconds"]
        env_tag = plan_snapshot["input"]["env_tag"]
        user = plan_snapshot["input"]["user"]

        link_result = await asyncio.to_thread(
            self.orchestrator.execute_command_argv,
            ["ln", "-sf", "/bin/sleep", process_path],
            hosts,
            False,
            env_tag,
            user,
            False,
        )
        launch_result = await asyncio.to_thread(
            self.orchestrator.execute_command_argv,
            ["setsid", "-f", process_path, str(runtime_seconds)],
            hosts,
            False,
            env_tag,
            user,
            False,
        )
        await asyncio.sleep(0.2)
        probe_result = await asyncio.to_thread(
            self.orchestrator.execute_command_argv,
            ["pgrep", "-f", process_path],
            hosts,
            False,
            env_tag,
            user,
            False,
        )

        return {
            "process_path": process_path,
            "runtime_seconds": runtime_seconds,
            "link_status": link_result.get("status"),
            "launch_status": launch_result.get("status"),
            "probe_status": probe_result.get("status"),
            "probe_results": probe_result.get("results", []),
        }

    def _build_recommendation_report(
        self, plan_snapshot: Dict[str, Any], incident: Dict[str, Any]
    ) -> Dict[str, Any]:
        now = time.time()
        runtime_seconds = int(plan_snapshot["input"]["process_runtime_seconds"])
        started_at = float(plan_snapshot.get("started_at") or plan_snapshot["created_at"])
        elapsed = max(0, int(now - started_at))
        status = incident.get("status", "alert")

        if status == "unreachable":
            diagnosis = "Host connectivity appears degraded; guardian cannot confirm process status."
            impact = "Monitoring coverage is reduced until host connectivity recovers."
            recommendations = [
                "Verify SSH reachability and network path.",
                "Check host load and connection cooldown state.",
                "Run guardian restart after connectivity is restored.",
            ]
        elif elapsed >= runtime_seconds:
            diagnosis = (
                "Monitored process likely exited naturally after the demo runtime window."
            )
            impact = "Guardian correctly detected process absence after expected lifetime."
            recommendations = [
                "Convert this process to a persistent systemd service for production.",
                "Add restart policy (Restart=always) for critical workloads.",
                "Keep guardian checks to validate service liveness continuously.",
            ]
        else:
            diagnosis = "Monitored process terminated earlier than expected."
            impact = "Service continuity risk detected on guarded host."
            recommendations = [
                "Inspect recent process logs and host resource pressure.",
                "Enable supervised restart with systemd or process manager.",
                "Set alert escalation for repeated early exits.",
            ]

        return {
            "report_id": f"grep_{uuid.uuid4().hex[:10]}",
            "generated_at": now,
            "host": incident["host"],
            "diagnosis": diagnosis,
            "impact": impact,
            "recommendations": recommendations,
            "evidence": {
                "incident_id": incident["incident_id"],
                "status": status,
                "elapsed_seconds_since_start": elapsed,
                "process_path": plan_snapshot["input"]["process_path"],
            },
        }

    def _first_host_result(self, result: Dict[str, Any]) -> Dict[str, Any]:
        results = result.get("results", [])
        if results and isinstance(results[0], dict):
            return results[0]
        return {}

    def _append_event(
        self,
        plan: Dict[str, Any],
        event_type: str,
        message: str,
        data: Optional[Dict[str, Any]] = None,
    ) -> None:
        plan.setdefault("events", []).append(
            {
                "event_id": f"gevt_{uuid.uuid4().hex[:10]}",
                "type": event_type,
                "message": message,
                "data": data or {},
                "created_at": time.time(),
            }
        )
        if len(plan["events"]) > MAX_EVENT_HISTORY:
            plan["events"] = plan["events"][-MAX_EVENT_HISTORY:]

    def _normalize_hosts(self, hosts: List[str]) -> List[str]:
        normalized = [str(host).strip() for host in hosts if str(host).strip()]
        unique_hosts = list(dict.fromkeys(normalized))
        if not unique_hosts:
            raise GuardianTaskError("target_hosts cannot be empty")
        return unique_hosts

    def _validate_process_name(self, process_name: str) -> str:
        candidate = (process_name or "").strip() or DEFAULT_GUARDIAN_PROCESS_NAME
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{1,63}", candidate):
            raise GuardianTaskError(
                "process_name must match [A-Za-z0-9][A-Za-z0-9._-]{1,63}",
                code="invalid_process_name",
            )
        return candidate

    def _validate_runtime_seconds(self, runtime_seconds: int) -> int:
        value = int(runtime_seconds)
        if value < 20 or value > 600:
            raise GuardianTaskError(
                "process_runtime_seconds must be between 20 and 600",
                code="invalid_runtime",
            )
        return value

    def _validate_interval_seconds(self, interval_seconds: int) -> int:
        value = int(interval_seconds)
        if value < 3 or value > 60:
            raise GuardianTaskError(
                "check_interval_seconds must be between 3 and 60",
                code="invalid_interval",
            )
        return value
