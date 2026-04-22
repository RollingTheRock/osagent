import threading
import time
import uuid
from typing import Any, Dict, List, Optional


class SessionStore:
    def __init__(self):
        self._sessions: Dict[str, Dict[str, Any]] = {}
        self._lock = threading.RLock()

    def create_session(
        self,
        mode: str = "copilot",
        default_host: str = "localhost",
        target_hosts: Optional[List[str]] = None,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        with self._lock:
            session_id = f"sess_{uuid.uuid4().hex[:12]}"
            now = time.time()
            session = {
                "session_id": session_id,
                "mode": mode,
                "default_host": default_host,
                "target_hosts": target_hosts or [default_host],
                "node_ids": [],
                "dry_run": dry_run,
                "status": "idle",
                "summary_message_id": None,
                "pending_approval_id": None,
                "pending_question_id": None,
                "created_at": now,
                "updated_at": now,
            }
            self._sessions[session_id] = session
            return dict(session)

    def get_session(self, session_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            session = self._sessions.get(session_id)
            return dict(session) if session else None

    def ensure_session(
        self,
        session_id: Optional[str],
        default_host: str,
        target_hosts: List[str],
        dry_run: bool,
    ) -> Dict[str, Any]:
        if session_id:
            session = self.get_session(session_id)
            if session:
                self.update_session(
                    session_id,
                    target_hosts=target_hosts,
                    default_host=default_host,
                    dry_run=dry_run,
                )
                return self.get_session(session_id) or session
        return self.create_session(
            default_host=default_host,
            target_hosts=target_hosts,
            dry_run=dry_run,
        )

    def update_session(
        self, session_id: str, **updates: Any
    ) -> Optional[Dict[str, Any]]:
        with self._lock:
            session = self._sessions.get(session_id)
            if not session:
                return None
            session.update(updates)
            session["updated_at"] = time.time()
            return dict(session)

    def list_sessions(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [dict(session) for session in self._sessions.values()]

    def add_turn(
        self,
        session_id: str,
        turn_type: str,
        content: str,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> Optional[Dict[str, Any]]:
        with self._lock:
            session = self._sessions.get(session_id)
            if not session:
                return None
            turns = session.setdefault("turns", [])
            turn = {
                "turn_id": f"turn_{uuid.uuid4().hex[:8]}",
                "turn_type": turn_type,
                "content": content,
                "metadata": metadata or {},
                "created_at": time.time(),
            }
            turns.append(turn)
            session["updated_at"] = time.time()
            return dict(session)

    def get_turns(self, session_id: str) -> List[Dict[str, Any]]:
        with self._lock:
            session = self._sessions.get(session_id)
            if not session:
                return []
            return list(session.get("turns", []))
