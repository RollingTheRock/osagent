import threading
import time
import uuid
from typing import Any, Dict, List, Optional


class MessageStore:
    def __init__(self):
        self._messages: Dict[str, List[Dict[str, Any]]] = {}
        self._lock = threading.RLock()

    def create_message(self, session_id: str, role: str) -> Dict[str, Any]:
        with self._lock:
            now = time.time()
            message = {
                "message_id": f"msg_{uuid.uuid4().hex[:12]}",
                "session_id": session_id,
                "role": role,
                "parts": [],
                "created_at": now,
                "updated_at": now,
            }
            self._messages.setdefault(session_id, []).append(message)
            return dict(message)

    def append_part(
        self, session_id: str, message_id: str, part: Dict[str, Any]
    ) -> Optional[Dict[str, Any]]:
        with self._lock:
            message = self._find_message(session_id, message_id)
            if not message:
                return None
            message["parts"].append(part)
            message["updated_at"] = time.time()
            return dict(message)

    def list_messages(self, session_id: str) -> List[Dict[str, Any]]:
        with self._lock:
            return [dict(message) for message in self._messages.get(session_id, [])]

    def _find_message(
        self, session_id: str, message_id: str
    ) -> Optional[Dict[str, Any]]:
        for message in self._messages.get(session_id, []):
            if message["message_id"] == message_id:
                return message
        return None
