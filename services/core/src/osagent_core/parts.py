import time
import uuid
from typing import Any, Dict, List, Optional


def make_part(part_type: str, data: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "part_id": f"part_{uuid.uuid4().hex[:12]}",
        "type": part_type,
        "data": data,
        "created_at": time.time(),
    }


def text_part(text: str) -> Dict[str, Any]:
    return make_part("text", {"text": text})


def reasoning_part(text: str) -> Dict[str, Any]:
    return make_part("reasoning", {"text": text})


def plan_part(
    steps: List[str], rendered_command: Optional[List[str]] = None
) -> Dict[str, Any]:
    return make_part(
        "plan",
        {
            "steps": steps,
            "rendered_command": rendered_command or [],
        },
    )


def todo_part(items: List[Dict[str, Any]]) -> Dict[str, Any]:
    return make_part("todo", {"items": items})


def tool_call_part(
    capability: str, parameters: Dict[str, Any], status: str = "pending"
) -> Dict[str, Any]:
    return make_part(
        "tool_call",
        {
            "capability": capability,
            "parameters": parameters,
            "status": status,
        },
    )


def tool_result_part(capability: str, result: Dict[str, Any]) -> Dict[str, Any]:
    return make_part(
        "tool_result",
        {
            "capability": capability,
            "result": result,
        },
    )


def question_part(
    header: str, question: str, options: Optional[List[str]] = None
) -> Dict[str, Any]:
    return make_part(
        "question",
        {
            "header": header,
            "question": question,
            "options": options or [],
        },
    )


def approval_part(
    title: str, content: List[str], danger_tags: Optional[List[str]] = None
) -> Dict[str, Any]:
    return make_part(
        "approval",
        {
            "title": title,
            "content": content,
            "danger_tags": danger_tags or [],
        },
    )


def finish_part(reason: str) -> Dict[str, Any]:
    return make_part("finish", {"reason": reason})


def running_part(state: Dict[str, Any]) -> Dict[str, Any]:
    return make_part("running", state)


def from_stream_part(stream_part: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    part_type = stream_part.get("part_type")
    payload = stream_part.get("payload", {})

    if part_type in {"text_delta", "final_summary"}:
        text = payload.get("text") or payload.get("status")
        if text:
            return text_part(str(text))
        return None

    if part_type in {"reasoning_delta", "thinking"}:
        text = payload.get("text", "")
        return reasoning_part(str(text)) if text else None

    if part_type == "tool_call":
        capability = str(payload.get("name") or payload.get("capability") or "tool")
        arguments = payload.get("arguments", {})
        if isinstance(arguments, list):
            arguments = {"argv": arguments}
        return tool_call_part(
            capability,
            arguments if isinstance(arguments, dict) else {},
            status=str(payload.get("status", "completed")),
        )

    if part_type == "tool_result":
        capability = str(payload.get("tool_name") or payload.get("capability") or "tool")
        return tool_result_part(capability, payload)

    if part_type == "plan_draft":
        steps = payload.get("steps", [])
        rendered = payload.get("rendered_command", []) or payload.get("argv", [])
        if (
            isinstance(rendered, list)
            and rendered
            and all(isinstance(x, str) for x in rendered)
        ):
            rendered_cmd = rendered
        else:
            rendered_cmd = []
        return plan_part(steps, rendered_cmd)

    if part_type == "todo_snapshot":
        return todo_part(payload.get("items", []))

    if part_type == "tool_progress":
        capability = payload.get("capability", "tool")
        return tool_call_part(capability, payload, status="running")

    if part_type == "approval_request":
        return approval_part(
            "Approval Required",
            [str(payload.get("decision", "needs_approval"))],
            payload.get("danger_tags", []),
        )

    if part_type == "question":
        return question_part(
            str(payload.get("header", "Need clarification")),
            str(payload.get("question", "")),
            payload.get("options", [])
            if isinstance(payload.get("options", []), list)
            else [],
        )

    if part_type == "policy_precheck":
        decision = payload.get("decision")
        if decision:
            return text_part(f"Policy precheck: {decision}")

    if part_type == "guardrail":
        message = payload.get("message")
        if message:
            return text_part(str(message))

    return None
