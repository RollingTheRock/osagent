import os
import json
import logging
from typing import Optional, Dict, Any
import urllib.request
import urllib.error

logger = logging.getLogger(__name__)


class LLMClient:
    def __init__(self, api_key: Optional[str] = None, base_url: Optional[str] = None):
        self._api_key = api_key or os.getenv("KIMI_API_KEY", "")
        self.base_url = base_url or os.getenv(
            "KIMI_BASE_URL", "https://api.moonshot.cn/v1"
        )
        self.model = os.getenv("KIMI_MODEL", "kimi-k2.5")

        if not self._api_key:
            logger.warning("KIMI_API_KEY not set, LLM features will be disabled")

    @property
    def api_key(self) -> str:
        return self._api_key

    @api_key.setter
    def api_key(self, value: str):
        self._api_key = value
        if not value:
            logger.warning("KIMI_API_KEY cleared, LLM features will be disabled")

    def is_available(self) -> bool:
        return bool(self._api_key)

    def parse_intent(
        self, text: str, available_tools: list
    ) -> Optional[Dict[str, Any]]:
        if not self.is_available():
            return None

        tools_desc = "\n".join(
            [self._tool_prompt_fragment(t) for t in available_tools[:30]]
        )

        prompt = f"""You are an intelligent system administrator assistant.
Decide whether the user needs a tool-driven action or a conversational answer.

Available tools:
{tools_desc}

User query: {text}

Respond in JSON format:
{{
    "mode": "tool",
    "capability": "tool_name",
    "confidence": 0.95,
    "parameters": {{}},
    "explanation": "why this tool was chosen"
}}

Rules:
- choose mode="chat" when the user mainly wants explanation, judgement, confirmation, analysis, or advice rather than immediate tool execution
- capability MUST be one of the listed tools exactly
- fill parameters only when the user explicitly or strongly implicitly provides them
- if a required parameter is missing, still choose the best capability but leave unknown fields empty
- prefer safe read-only tools when the request sounds observational
- do not invent parameters or capabilities

If the user only needs a conversational answer, respond with:
{{
    "mode": "chat",
    "response": "your helpful answer"
}}

If no tool matches and you cannot answer conversationally, respond with:
{{
    "mode": "tool",
    "capability": null,
    "confidence": 0.0,
    "explanation": "no matching tool"
}}"""

        try:
            result = self._chat_completion(prompt)
            if result:
                parsed = json.loads(result)
                mode = parsed.get("mode", "tool")
                if mode == "chat":
                    response = str(parsed.get("response", "")).strip()
                    if response:
                        return {"mode": "chat", "response": response}
                    return None
                capability = parsed.get("capability")
                available = {tool["capability"] for tool in available_tools}
                if capability not in available:
                    return None
                confidence = float(parsed.get("confidence", 0.0) or 0.0)
                if confidence < 0.45:
                    return None
                parsed["mode"] = "tool"
                return parsed
        except Exception as e:
            logger.error(f"LLM intent parsing failed: {e}")

        return None

    def propose_plan(
        self, text: str, available_tools: list
    ) -> Optional[Dict[str, Any]]:
        if not self.is_available():
            return None

        tools_desc = "\n".join(
            [self._tool_prompt_fragment(t) for t in available_tools[:40]]
        )

        prompt = f"""You are a Linux operations copilot planner.
Given the user's request, decide whether to:
1. answer conversationally (`mode=chat`),
2. ask a clarification question (`mode=question`),
3. execute a single deterministic tool (`mode=tool`), or
4. propose a small multi-step workflow (`mode=workflow`), or
5. propose a concrete shell command when the tool layer is too narrow (`mode=command`).

Available tools:
{tools_desc}

User query: {text}

Return JSON only.

For chat:
{{
  "mode": "chat",
  "response": "helpful assistant answer"
}}

For a clarification question:
{{
  "mode": "question",
  "header": "Need clarification",
  "question": "short clarification question",
  "options": ["option a", "option b"]
}}

For a single tool:
{{
  "mode": "tool",
  "capability": "exact_tool_name",
  "parameters": {{}},
  "explanation": "why this tool is enough",
  "confidence": 0.85
}}

For a workflow:
{{
  "mode": "workflow",
  "capability": "diagnose_orchestrated_task_name",
  "parameters": {{}},
  "explanation": "why this needs multiple steps",
  "confidence": 0.85,
  "steps": [
    {{"capability": "exact_tool_name", "parameters": {{}}, "description": "step description"}}
  ]
}}

For a shell command:
{{
  "mode": "command",
  "argv": ["exact", "argv", "tokens"],
  "explanation": "why this command is the best next action",
  "confidence": 0.8
}}

Rules:
- Only use capabilities from the available tools list.
- Prefer chat when the user wants explanation, standards, judgement, or advice.
- Prefer question when the user intent is ambiguous and the next step depends on user preference or scope.
- Prefer workflow when the request clearly combines multiple observational tasks.
- Prefer command when the user wants a concrete terminal action but no existing capability is a clean fit.
- Keep workflows short (2-4 steps).
- Do not invent capabilities or parameters.
- For command mode, return argv tokens only. No shell fences, no prose in argv.
- If confidence is below 0.55, return chat with a concise clarification-oriented answer.
"""

        try:
            result = self._chat_completion(prompt)
            if not result:
                return None
            parsed = json.loads(result)
            mode = parsed.get("mode")
            available = {tool["capability"] for tool in available_tools}

            if mode == "chat":
                response = str(parsed.get("response", "")).strip()
                if response:
                    return {"mode": "chat", "response": response}
                return None

            if mode == "question":
                question = str(parsed.get("question", "")).strip()
                if question:
                    return {
                        "mode": "question",
                        "header": str(
                            parsed.get("header", "Need clarification")
                        ).strip()
                        or "Need clarification",
                        "question": question,
                        "options": parsed.get("options", [])
                        if isinstance(parsed.get("options", []), list)
                        else [],
                    }
                return None

            confidence = float(parsed.get("confidence", 0.0) or 0.0)
            if confidence < 0.55:
                return None

            if mode == "tool":
                capability = parsed.get("capability")
                if capability in available:
                    return {
                        "mode": "tool",
                        "capability": capability,
                        "parameters": parsed.get("parameters", {}),
                        "explanation": parsed.get("explanation", ""),
                        "confidence": confidence,
                    }
                return None

            if mode == "workflow":
                steps = parsed.get("steps", [])
                if not isinstance(steps, list) or not steps:
                    return None
                normalized_steps = []
                for step in steps[:4]:
                    if not isinstance(step, dict):
                        continue
                    capability = step.get("capability")
                    if capability not in available:
                        return None
                    normalized_steps.append(
                        {
                            "capability": capability,
                            "parameters": step.get("parameters", {}),
                            "description": step.get("description", capability),
                        }
                    )
                if len(normalized_steps) < 2:
                    return None
                return {
                    "mode": "workflow",
                    "capability": parsed.get("capability", "planned_workflow"),
                    "parameters": parsed.get("parameters", {}),
                    "explanation": parsed.get("explanation", ""),
                    "confidence": confidence,
                    "steps": normalized_steps,
                }

            if mode == "command":
                argv = parsed.get("argv", [])
                if not isinstance(argv, list) or not argv:
                    return None
                normalized_argv = [
                    str(token).strip() for token in argv if str(token).strip()
                ]
                if not normalized_argv:
                    return None
                return {
                    "mode": "command",
                    "argv": normalized_argv,
                    "explanation": parsed.get("explanation", ""),
                    "confidence": confidence,
                }
        except Exception as e:
            logger.error(f"LLM planning failed: {e}")

        return None

    def chat_response(self, text: str) -> Optional[str]:
        if not self.is_available():
            return None

        prompt = f"""You are a Linux operations copilot.
Answer the user's question conversationally and concisely.
Do not invent tool execution.
If you are uncertain, say what you would check next.

User query: {text}
"""

        return self._chat_completion(prompt)

    def synthesize_tool_results(
        self, user_text: str, capability: str, results: list
    ) -> Optional[str]:
        if not self.is_available():
            return None

        prompt = f"""You are a Linux operations copilot.
The user asked: {user_text}
The tool/workflow capability used was: {capability}
The tool results are:
{json.dumps(results, ensure_ascii=False)}

Write a concise operator-facing summary that explains what was observed and what it means.
Do not invent results. If the output is inconclusive, say what should be checked next.
"""

        return self._chat_completion(prompt)

    def _chat_completion(self, prompt: str, timeout: int = 60) -> Optional[str]:
        url = f"{self.base_url}/chat/completions"

        data = {
            "model": self.model,
            "messages": [
                {
                    "role": "system",
                    "content": "You are a Linux system admin assistant. You MUST respond with valid JSON only. No markdown, no explanations outside JSON.",
                },
                {"role": "user", "content": prompt},
            ],
            "temperature": 1,
            "max_tokens": 500,
        }

        req = urllib.request.Request(
            url,
            data=json.dumps(data).encode(),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.api_key}",
            },
        )

        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                result = json.loads(resp.read().decode())
                if "choices" in result and len(result["choices"]) > 0:
                    content = result["choices"][0]["message"]["content"]
                    # Extract JSON from markdown code blocks if present
                    if "```json" in content:
                        content = content.split("```json")[1].split("```")[0].strip()
                    elif "```" in content:
                        content = content.split("```")[1].split("```")[0].strip()
                    return content
        except urllib.error.HTTPError as e:
            logger.error(f"LLM API error: {e.code} - {e.read().decode()}")
        except Exception as e:
            logger.error(f"LLM request failed: {e}")

        return None

    def _tool_prompt_fragment(self, tool: Dict[str, Any]) -> str:
        params = tool.get("parameters", {}).get("properties", {})
        required = tool.get("parameters", {}).get("required", [])
        param_bits = []
        for name, schema in params.items():
            desc = schema.get("description", "")
            enum = schema.get("enum")
            if enum:
                desc = f"{desc} enum={enum}"
            suffix = " required" if name in required else " optional"
            param_bits.append(f"{name}({desc}{suffix})")
        examples = tool.get("intent_examples", [])[:4]
        return (
            f"- {tool['capability']}: {tool.get('name', '')}\n"
            f"  description: {tool.get('description', '').strip()[:180]}\n"
            f"  examples: {examples}\n"
            f"  parameters: {param_bits}"
        )
