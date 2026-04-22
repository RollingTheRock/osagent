import threading
import time
import uuid
from typing import Any, Dict, List, Optional


RESOURCE_TYPES = [
    "terminal",
    "service",
    "logs",
    "files",
    "network",
    "packages",
    "copilot_session",
]


class NodeRegistry:
    def __init__(self):
        self._nodes: Dict[str, Dict[str, Any]] = {}
        self._host_index: Dict[str, str] = {}
        self._lock = threading.RLock()

    def ensure_node(
        self,
        host: str,
        *,
        env_tag: str = "dev",
        capabilities: Optional[List[Dict[str, Any]]] = None,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        normalized_host = (host or "localhost").strip() or "localhost"
        with self._lock:
            existing_id = self._host_index.get(normalized_host)
            if existing_id:
                node = self._nodes[existing_id]
                node["env_tag"] = env_tag
                node["dry_run"] = dry_run
                node["updated_at"] = time.time()
                if capabilities is not None:
                    node["capabilities"] = capabilities
                    node["resources"] = self._build_resources(existing_id, capabilities)
                return self._snapshot_required(node)

            node_id = f"node_{uuid.uuid4().hex[:12]}"
            node = {
                "node_id": node_id,
                "host": normalized_host,
                "label": normalized_host,
                "env_tag": env_tag,
                "dry_run": dry_run,
                "readiness": "ready",
                "status": "active",
                "capabilities": capabilities or [],
                "resources": [],
                "session_ids": [],
                "created_at": time.time(),
                "updated_at": time.time(),
            }
            node["resources"] = self._build_resources(node_id, node["capabilities"])
            self._nodes[node_id] = node
            self._host_index[normalized_host] = node_id
            return self._snapshot_required(node)

    def sync_hosts(
        self,
        hosts: List[str],
        *,
        env_tag: str = "dev",
        capabilities: Optional[List[Dict[str, Any]]] = None,
        dry_run: bool = False,
    ) -> List[Dict[str, Any]]:
        snapshots: List[Dict[str, Any]] = []
        for host in hosts or ["localhost"]:
            snapshots.append(
                self.ensure_node(
                    host,
                    env_tag=env_tag,
                    capabilities=capabilities,
                    dry_run=dry_run,
                )
            )
        return snapshots

    def attach_session(self, session_id: str, hosts: List[str]) -> List[str]:
        node_ids: List[str] = []
        with self._lock:
            for host in hosts or ["localhost"]:
                node = self.ensure_node(host)
                node_id = str(node["node_id"])
                internal = self._nodes[node_id]
                if session_id not in internal["session_ids"]:
                    internal["session_ids"].append(session_id)
                    internal["updated_at"] = time.time()
                    internal["resources"] = self._refresh_session_resources(internal)
                node_ids.append(node_id)
        return node_ids

    def list_nodes(self) -> List[Dict[str, Any]]:
        with self._lock:
            nodes = [self._snapshot_required(node) for node in self._nodes.values()]
        return sorted(nodes, key=lambda item: (item["host"], item["node_id"]))

    def get_node(self, node_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            node = self._nodes.get(node_id)
            return self._snapshot(node) if node else None

    def get_node_by_host(self, host: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            node_id = self._host_index.get((host or "localhost").strip() or "localhost")
            if not node_id:
                return None
            return self._snapshot_required(self._nodes[node_id])

    def bind_connection(
        self, node_id: str, connection: Dict[str, Any]
    ) -> Optional[Dict[str, Any]]:
        with self._lock:
            node = self._nodes.get(node_id)
            if not node:
                return None
            node["status"] = str(connection.get("status", node["status"]))
            node["readiness"] = str(connection.get("readiness", node["readiness"]))
            node["connection_id"] = str(connection.get("connection_id", ""))
            node["updated_at"] = time.time()
            node["resources"] = self._annotate_resources_with_connection(
                node["resources"], connection
            )
            return self._snapshot_required(node)

    def _build_resources(
        self, node_id: str, capabilities: List[Dict[str, Any]]
    ) -> List[Dict[str, Any]]:
        resources: List[Dict[str, Any]] = []
        for resource_type in RESOURCE_TYPES:
            resources.append(
                {
                    "resource_id": f"res_{resource_type}_{node_id.split('_', 1)[-1]}",
                    "resource_type": resource_type,
                    "node_id": node_id,
                    "status": "ready",
                    "capabilities": self._capabilities_for_resource(
                        capabilities, resource_type
                    ),
                }
            )
        return resources

    def _refresh_session_resources(self, node: Dict[str, Any]) -> List[Dict[str, Any]]:
        resources = self._build_resources(node["node_id"], node["capabilities"])
        for resource in resources:
            if resource["resource_type"] == "copilot_session":
                resource["session_ids"] = list(node["session_ids"])
                resource["status"] = "active" if node["session_ids"] else "idle"
        return resources

    def _annotate_resources_with_connection(
        self, resources: List[Dict[str, Any]], connection: Dict[str, Any]
    ) -> List[Dict[str, Any]]:
        annotated: List[Dict[str, Any]] = []
        connection_id = str(connection.get("connection_id", ""))
        connection_status = str(connection.get("status", "active"))
        for resource in resources:
            updated = dict(resource)
            if connection_id:
                updated["connection_id"] = connection_id
            if updated["resource_type"] != "copilot_session":
                updated["status"] = connection_status
            annotated.append(updated)
        return annotated

    def _capabilities_for_resource(
        self, capabilities: List[Dict[str, Any]], resource_type: str
    ) -> List[str]:
        matched: List[str] = []
        for capability in capabilities:
            name = str(capability.get("capability", ""))
            provider = str(capability.get("provider", "generic"))
            if resource_type == "terminal" and provider in {
                "command",
                "service",
                "generic",
            }:
                matched.append(name)
            elif resource_type == "service" and provider == "service":
                matched.append(name)
            elif resource_type == "logs" and provider == "logs":
                matched.append(name)
            elif resource_type == "files" and provider == "filesystem":
                matched.append(name)
            elif resource_type == "network" and provider == "network":
                matched.append(name)
            elif resource_type == "packages" and provider == "package":
                matched.append(name)
            elif resource_type == "copilot_session":
                matched.append(name)
        return matched

    def _snapshot(self, node: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if node is None:
            return None
        return {
            "node_id": node["node_id"],
            "host": node["host"],
            "label": node["label"],
            "connection_id": node.get("connection_id", ""),
            "env_tag": node["env_tag"],
            "dry_run": node["dry_run"],
            "readiness": node["readiness"],
            "status": node["status"],
            "capabilities": [dict(item) for item in node["capabilities"]],
            "resources": [dict(item) for item in node["resources"]],
            "session_ids": list(node["session_ids"]),
            "created_at": node["created_at"],
            "updated_at": node["updated_at"],
        }

    def _snapshot_required(self, node: Dict[str, Any]) -> Dict[str, Any]:
        snapshot = self._snapshot(node)
        if snapshot is None:
            raise RuntimeError("node snapshot unexpectedly missing")
        return snapshot
