import os
import json
import logging
from typing import Optional, Dict, Any
import urllib.request
import urllib.error

logger = logging.getLogger(__name__)


class LLMClient:
    def __init__(self, api_key: Optional[str] = None, base_url: Optional[str] = None):
        self.api_key = api_key or os.getenv("KIMI_API_KEY", "")
        self.base_url = base_url or os.getenv(
            "KIMI_BASE_URL", "https://api.moonshot.cn/v1"
        )
        self.model = os.getenv("KIMI_MODEL", "kimi-k2.5")

        if not self.api_key:
            logger.warning("KIMI_API_KEY not set, LLM features will be disabled")

    def is_available(self) -> bool:
        return bool(self.api_key)

    def parse_intent(
        self, text: str, available_tools: list
    ) -> Optional[Dict[str, Any]]:
        if not self.is_available():
            return None

        tools_desc = "\n".join(
            [
                f"- {t['capability']}: {t.get('name', '')} - {t.get('description', '')[:100]}"
                for t in available_tools[:20]
            ]
        )

        prompt = f"""You are an intelligent system administrator assistant. 
Parse the user's intent and map it to the most appropriate tool.

Available tools:
{tools_desc}

User query: {text}

Respond in JSON format:
{{
    "capability": "tool_name",
    "confidence": 0.95,
    "parameters": {{}},
    "explanation": "why this tool was chosen"
}}

If no tool matches, respond with:
{{
    "capability": null,
    "confidence": 0.0,
    "explanation": "no matching tool"
}}"""

        try:
            result = self._chat_completion(prompt)
            if result:
                parsed = json.loads(result)
                return parsed
        except Exception as e:
            logger.error(f"LLM intent parsing failed: {e}")

        return None

    def _chat_completion(self, prompt: str) -> Optional[str]:
        url = f"{self.base_url}/chat/completions"

        data = {
            "model": self.model,
            "messages": [
                {
                    "role": "system",
                    "content": "You are a helpful system admin assistant. Respond only in JSON format.",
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
            with urllib.request.urlopen(req, timeout=30) as resp:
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
