import threading
import time
import uuid
from typing import Any, Dict, List, Optional


class ConnectionState:
    ACTIVE = "active"
    IDLE = "idle"
    RECONNECTING = "reconnecting"
    FAILED = "failed"
    CLOSED = "closed"


class ConnectionRegistry:
    IDLE_TIMEOUT_SECONDS = 300
    RECONNECT_MAX_ATTEMPTS = 3

    def __init__(self):
        self._connections: Dict[str, Dict[str, Any]] = {}
        self._host_index: Dict[str, str] = {}
        self._lock = threading.RLock()

    def acquire(
        self,
        host: str,
        node_id: str,
        *,
        session_id: Optional[str] = None,
        env_tag: str = "dev",
    ) -> Dict[str, Any]:
        normalized_host = (host or "localhost").strip() or "localhost"
        with self._lock:
            connection_id = self._host_index.get(normalized_host)
            if connection_id:
                conn = self._connections[connection_id]
                if conn["status"] == ConnectionState.FAILED:
                    self._transition(conn, ConnectionState.RECONNECTING)
                elif conn["status"] == ConnectionState.CLOSED:
                    connection_id = None
                else:
                    self._transition(conn, ConnectionState.ACTIVE)
                if connection_id:
                    conn["node_id"] = node_id
                    conn["env_tag"] = env_tag
                    if session_id and session_id not in conn["session_ids"]:
                        conn["session_ids"].append(session_id)
                        conn["ref_count"] += 1
                    conn["updated_at"] = time.time()
                    conn["last_used_at"] = time.time()
                    conn["reconnect_attempts"] = 0
                    return self._snapshot(conn)

            connection_id = f"conn_{uuid.uuid4().hex[:12]}"
            conn = {
                "connection_id": connection_id,
                "host": normalized_host,
                "node_id": node_id,
                "transport": "ssh_like",
                "env_tag": env_tag,
                "status": ConnectionState.ACTIVE,
                "readiness": "ready",
                "ref_count": 1,
                "session_ids": [session_id] if session_id else [],
                "created_at": time.time(),
                "updated_at": time.time(),
                "last_used_at": time.time(),
                "reconnect_attempts": 0,
                "state_history": [(ConnectionState.ACTIVE, time.time())],
            }
            self._connections[connection_id] = conn
            self._host_index[normalized_host] = connection_id
            return self._snapshot(conn)

    def release(
        self, host: str, session_id: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        normalized_host = (host or "localhost").strip() or "localhost"
        with self._lock:
            connection_id = self._host_index.get(normalized_host)
            if not connection_id:
                return None
            conn = self._connections[connection_id]
            if session_id and session_id in conn["session_ids"]:
                conn["session_ids"].remove(session_id)
                conn["ref_count"] = max(0, conn["ref_count"] - 1)
            if conn["ref_count"] <= 0 and conn["status"] == ConnectionState.ACTIVE:
                self._transition(conn, ConnectionState.IDLE)
            conn["updated_at"] = time.time()
            return self._snapshot(conn)

    def mark_reconnecting(
        self, host: str, reason: str = ""
    ) -> Optional[Dict[str, Any]]:
        normalized_host = (host or "localhost").strip() or "localhost"
        with self._lock:
            connection_id = self._host_index.get(normalized_host)
            if not connection_id:
                return None
            conn = self._connections[connection_id]
            conn["reconnect_attempts"] = conn.get("reconnect_attempts", 0) + 1
            if conn["reconnect_attempts"] > self.RECONNECT_MAX_ATTEMPTS:
                self._transition(conn, ConnectionState.FAILED)
                conn["failure_reason"] = reason or "max reconnect attempts exceeded"
            else:
                self._transition(conn, ConnectionState.RECONNECTING)
                conn["reconnect_reason"] = reason
            conn["updated_at"] = time.time()
            return self._snapshot(conn)

    def mark_failed(self, host: str, reason: str = "") -> Optional[Dict[str, Any]]:
        normalized_host = (host or "localhost").strip() or "localhost"
        with self._lock:
            connection_id = self._host_index.get(normalized_host)
            if not connection_id:
                return None
            conn = self._connections[connection_id]
            self._transition(conn, ConnectionState.FAILED)
            conn["failure_reason"] = reason
            conn["updated_at"] = time.time()
            return self._snapshot(conn)

    def close(self, host: str) -> bool:
        normalized_host = (host or "localhost").strip() or "localhost"
        with self._lock:
            connection_id = self._host_index.pop(normalized_host, None)
            if not connection_id:
                return False
            conn = self._connections.pop(connection_id, None)
            if conn:
                self._transition(conn, ConnectionState.CLOSED)
            return True

    def reap_idle(self) -> List[str]:
        now = time.time()
        closed_hosts = []
        with self._lock:
            for connection_id, conn in list(self._connections.items()):
                if conn["status"] != ConnectionState.IDLE:
                    continue
                last_used = conn.get("last_used_at", 0)
                if now - last_used > self.IDLE_TIMEOUT_SECONDS:
                    host = conn["host"]
                    self._host_index.pop(host, None)
                    self._connections.pop(connection_id, None)
                    closed_hosts.append(host)
        return closed_hosts

    def get_by_host(self, host: str) -> Optional[Dict[str, Any]]:
        normalized_host = (host or "localhost").strip() or "localhost"
        with self._lock:
            connection_id = self._host_index.get(normalized_host)
            if not connection_id:
                return None
            return self._snapshot(self._connections[connection_id])

    def list_connections(self) -> List[Dict[str, Any]]:
        with self._lock:
            snapshots = [self._snapshot(conn) for conn in self._connections.values()]
        return sorted(snapshots, key=lambda item: (item["host"], item["connection_id"]))

    def _transition(self, conn: Dict[str, Any], new_state: str) -> None:
        old_state = conn.get("status")
        if old_state == new_state:
            return
        conn["status"] = new_state
        conn["state_history"] = conn.get("state_history", []) + [
            (new_state, time.time())
        ]
        if new_state == ConnectionState.ACTIVE:
            conn["last_used_at"] = time.time()

    def _snapshot(self, conn: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "connection_id": conn["connection_id"],
            "host": conn["host"],
            "node_id": conn["node_id"],
            "transport": conn["transport"],
            "env_tag": conn["env_tag"],
            "status": conn["status"],
            "readiness": conn["readiness"],
            "ref_count": conn["ref_count"],
            "session_ids": list(conn["session_ids"]),
            "created_at": conn["created_at"],
            "updated_at": conn["updated_at"],
            "last_used_at": conn["last_used_at"],
            "reconnect_attempts": conn.get("reconnect_attempts", 0),
            "failure_reason": conn.get("failure_reason", ""),
            "reconnect_reason": conn.get("reconnect_reason", ""),
        }
