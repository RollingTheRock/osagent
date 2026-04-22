import threading
import time
import uuid
from typing import Any, Dict, List, Optional


class ResourceSessionStore:
    def __init__(self):
        self._resource_sessions: Dict[str, Dict[str, Any]] = {}
        self._index: Dict[str, str] = {}
        self._lock = threading.RLock()

    def ensure_sessions(
        self,
        session_id: str,
        node: Dict[str, Any],
        provider_bindings: List[Dict[str, Any]],
    ) -> List[Dict[str, Any]]:
        snapshots: List[Dict[str, Any]] = []
        with self._lock:
            for resource in node.get("resources", []):
                resource_id = str(resource.get("resource_id", ""))
                if not resource_id:
                    continue
                key = f"{session_id}:{resource_id}"
                existing_id = self._index.get(key)
                provider_names = self._providers_for_resource(
                    str(resource.get("resource_type", "")), provider_bindings
                )
                if existing_id:
                    item = self._resource_sessions[existing_id]
                    item["status"] = str(resource.get("status", item["status"]))
                    item["provider_names"] = provider_names
                    item["updated_at"] = time.time()
                    snapshots.append(self._snapshot(item))
                    continue

                resource_session_id = f"rsess_{uuid.uuid4().hex[:12]}"
                item = {
                    "resource_session_id": resource_session_id,
                    "session_id": session_id,
                    "node_id": str(node.get("node_id", "")),
                    "host": str(node.get("host", "localhost")),
                    "resource_id": resource_id,
                    "resource_type": str(resource.get("resource_type", "unknown")),
                    "connection_id": str(resource.get("connection_id", "")),
                    "provider_names": provider_names,
                    "status": str(resource.get("status", "ready")),
                    "created_at": time.time(),
                    "updated_at": time.time(),
                }
                self._resource_sessions[resource_session_id] = item
                self._index[key] = resource_session_id
                snapshots.append(self._snapshot(item))
        return snapshots

    def list_sessions(self, session_id: Optional[str] = None) -> List[Dict[str, Any]]:
        with self._lock:
            items = list(self._resource_sessions.values())
            if session_id:
                items = [item for item in items if item["session_id"] == session_id]
            snapshots = [self._snapshot(item) for item in items]
        return sorted(
            snapshots,
            key=lambda item: (item["session_id"], item["host"], item["resource_type"]),
        )

    def _providers_for_resource(
        self, resource_type: str, provider_bindings: List[Dict[str, Any]]
    ) -> List[str]:
        providers: List[str] = []
        for provider in provider_bindings:
            resource_types = provider.get("resource_types", [])
            if resource_type in resource_types:
                providers.append(str(provider.get("provider", "generic")))
        return providers

    def apply_action(
        self,
        resource_session_id: str,
        action: str,
        parameters: Optional[Dict[str, Any]] = None,
    ) -> Optional[Dict[str, Any]]:
        parameters = parameters or {}
        with self._lock:
            item = self._resource_sessions.get(resource_session_id)
            if not item:
                return None

            valid_actions = self._actions_for_type(item["resource_type"])
            if action not in valid_actions:
                return {
                    "error": f"Action '{action}' not valid for resource type '{item['resource_type']}'",
                    "valid_actions": valid_actions,
                }

            action_result = {
                "action": action,
                "parameters": parameters,
                "applied_at": time.time(),
                "status": "applied",
            }
            item["last_action"] = action_result
            item["updated_at"] = time.time()
            return self._snapshot(item)

    def _actions_for_type(self, resource_type: str) -> List[str]:
        actions = {
            "terminal": ["attach", "resize", "send_input", "disconnect"],
            "service": ["start", "stop", "restart", "status", "logs"],
            "logs": ["tail", "download", "clear", "grep"],
            "files": ["read", "write", "delete", "list", "watch"],
            "network": ["ping", "traceroute", "port_scan", "bandwidth"],
            "packages": ["install", "remove", "update", "list"],
            "copilot_session": ["pause", "resume", "archive", "status"],
        }
        return actions.get(resource_type, ["status"])

    def _snapshot(self, item: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "resource_session_id": item["resource_session_id"],
            "session_id": item["session_id"],
            "node_id": item["node_id"],
            "host": item["host"],
            "resource_id": item["resource_id"],
            "resource_type": item["resource_type"],
            "connection_id": item["connection_id"],
            "provider_names": list(item["provider_names"]),
            "status": item["status"],
            "created_at": item["created_at"],
            "updated_at": item["updated_at"],
            "last_action": item.get("last_action"),
            "available_actions": self._actions_for_type(item["resource_type"]),
        }
