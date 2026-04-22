from typing import Any, Callable, Dict, List, Optional

from .message_store import MessageStore
from .parts import (
    approval_part,
    finish_part,
    from_stream_part,
    plan_part,
    text_part,
    todo_part,
    tool_call_part,
    tool_result_part,
    running_part,
)
from .session_store import SessionStore


class AssistantLoop:
    def __init__(self, session_store: SessionStore, message_store: MessageStore):
        self.session_store = session_store
        self.message_store = message_store

    def run_legacy_turn(
        self,
        session_id: Optional[str],
        user_text: str,
        target_hosts: List[str],
        dry_run: bool,
        default_host: str,
        executor: Callable[[], Dict[str, Any]],
    ) -> Dict[str, Any]:
        session = self.session_store.ensure_session(
            session_id, default_host, target_hosts, dry_run
        )
        resolved_session_id = str(session["session_id"])

        user_msg = self.message_store.create_message(resolved_session_id, "user")
        self.message_store.append_part(
            resolved_session_id, user_msg["message_id"], text_part(user_text)
        )

        result = executor()
        status = result.get("status", "success")
        assistant_msg = self.message_store.create_message(
            resolved_session_id, "assistant"
        )

        for part in self._parts_from_result(result):
            self.message_store.append_part(
                resolved_session_id, assistant_msg["message_id"], part
            )

        finish_reason = (
            status if status not in {"preview", "success", "chat"} else "completed"
        )
        self.message_store.append_part(
            resolved_session_id,
            assistant_msg["message_id"],
            finish_part(finish_reason),
        )

        if status == "success" and result.get("results"):
            tool_msg = self.message_store.create_message(resolved_session_id, "tool")
            capability = (
                result.get("resolved_capability") or result.get("capability") or "tool"
            )
            for item in result.get("results", []):
                if isinstance(item, dict):
                    self.message_store.append_part(
                        resolved_session_id,
                        tool_msg["message_id"],
                        tool_result_part(item.get("capability", capability), item),
                    )

        result = dict(result)
        result["session_id"] = resolved_session_id
        result["messages"] = self.message_store.list_messages(resolved_session_id)
        return result

    def run_execution_turn(
        self,
        session_id: Optional[str],
        user_text: str,
        target_hosts: List[str],
        dry_run: bool,
        default_host: str,
        executor: Callable[[], Dict[str, Any]],
        synthesizer: Optional[Callable[[Dict[str, Any]], Optional[str]]] = None,
    ) -> Dict[str, Any]:
        session = self.session_store.ensure_session(
            session_id, default_host, target_hosts, dry_run
        )
        resolved_session_id = str(session["session_id"])

        user_msg = self.message_store.create_message(resolved_session_id, "user")
        self.message_store.append_part(
            resolved_session_id, user_msg["message_id"], text_part(user_text)
        )

        result = executor()
        status = result.get("status", "success")
        assistant_msg = self.message_store.create_message(
            resolved_session_id, "assistant"
        )

        for part in self._parts_from_result(result):
            self.message_store.append_part(
                resolved_session_id, assistant_msg["message_id"], part
            )
        self.message_store.append_part(
            resolved_session_id,
            assistant_msg["message_id"],
            finish_part(
                status if status not in {"preview", "success", "chat"} else "completed"
            ),
        )

        if status == "success" and result.get("results"):
            tool_msg = self.message_store.create_message(resolved_session_id, "tool")
            capability = (
                result.get("resolved_capability") or result.get("capability") or "tool"
            )
            for item in result.get("results", []):
                if isinstance(item, dict):
                    self.message_store.append_part(
                        resolved_session_id,
                        tool_msg["message_id"],
                        tool_result_part(item.get("capability", capability), item),
                    )

            summary_text = synthesizer(result) if synthesizer else None
            if summary_text:
                followup = self.message_store.create_message(
                    resolved_session_id, "assistant"
                )
                self.message_store.append_part(
                    resolved_session_id, followup["message_id"], text_part(summary_text)
                )
                self.message_store.append_part(
                    resolved_session_id,
                    followup["message_id"],
                    finish_part("completed"),
                )

        result = dict(result)
        result["session_id"] = resolved_session_id
        result["messages"] = self.message_store.list_messages(resolved_session_id)
        return result

    def _parts_from_result(self, result: Dict[str, Any]) -> List[Dict[str, Any]]:
        parts: List[Dict[str, Any]] = []
        status = result.get("status")

        if status == "chat" and result.get("message"):
            parts.append(text_part(str(result["message"])))

        explanation = result.get("explanation")
        if explanation:
            parts.append(text_part(str(explanation)))

        workflow_steps = result.get("workflow_steps") or []
        rendered_command = result.get("rendered_command") or []
        if workflow_steps or rendered_command:
            rendered = rendered_command if isinstance(rendered_command, list) else []
            steps = workflow_steps if isinstance(workflow_steps, list) else []
            parts.append(plan_part(steps, rendered))

        todo_items = result.get("todo_items") or []
        if todo_items:
            parts.append(todo_part(todo_items))

        running_state = result.get("running_state")
        if isinstance(running_state, dict) and running_state:
            parts.append(running_part(running_state))

        capability = result.get("resolved_capability") or result.get("capability")
        if capability and status == "preview":
            parts.append(
                tool_call_part(
                    str(capability), result.get("parameters", {}), status="preview"
                )
            )

        if status == "needs_approval":
            content = []
            if result.get("audit_tags"):
                content.extend([str(x) for x in result.get("audit_tags", [])])
            if result.get("danger_tags"):
                content.extend([str(x) for x in result.get("danger_tags", [])])
            if not content and result.get("message"):
                content.append(str(result["message"]))
            parts.append(
                approval_part(
                    "Approval Required", content, result.get("danger_tags", [])
                )
            )

        if status in {"error", "denied", "workflow_failed"}:
            msg = result.get("message") or "\n".join(result.get("reasons", []))
            if msg:
                parts.append(text_part(str(msg)))

        for stream in result.get("stream_parts", []):
            if isinstance(stream, dict):
                part = from_stream_part(stream)
                if part:
                    parts.append(part)

        return parts
