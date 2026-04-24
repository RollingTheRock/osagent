import json
import logging
import os
import re
import threading
import time
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)


class AgentLoop:
    """
    Real agent loop with session memory, multi-step reasoning, and dangerous command detection.

    Flow:
    1. Receive user intent
    2. Load session context (previous turns, accumulated state)
    3. LLM reasoning: analyze intent, detect danger, plan steps
    4. If dangerous -> block with explanation
    5. If multi-step -> decompose into step-by-step plan
    6. Execute steps sequentially with context passing
    7. Stream results back with reasoning
    """

    def __init__(self, llm_client, tool_registry, policy_client, exec_client):
        self.llm = llm_client
        self.tools = tool_registry
        self.policy = policy_client
        self.exec = exec_client
        self.sessions: Dict[str, List[Dict]] = {}
        self.plan_max_concurrent = max(
            1, int(os.getenv("OSAGENT_PLAN_MAX_CONCURRENT", "12"))
        )
        self.exec_max_concurrent = max(
            1, int(os.getenv("OSAGENT_EXEC_MAX_CONCURRENT", "6"))
        )
        self.plan_acquire_timeout_seconds = max(
            1.0, float(os.getenv("OSAGENT_PLAN_ACQUIRE_TIMEOUT_SECONDS", "20"))
        )
        self.exec_acquire_timeout_seconds = max(
            1.0, float(os.getenv("OSAGENT_EXEC_ACQUIRE_TIMEOUT_SECONDS", "30"))
        )
        self.exec_retry_max = max(0, int(os.getenv("OSAGENT_EXEC_RETRY_MAX", "1")))
        self._plan_semaphore = threading.Semaphore(self.plan_max_concurrent)
        self._exec_semaphore = threading.Semaphore(self.exec_max_concurrent)
        logger.info(
            "AgentLoop configured plan_max_concurrent=%s exec_max_concurrent=%s exec_retry_max=%s",
            self.plan_max_concurrent,
            self.exec_max_concurrent,
            self.exec_retry_max,
        )

    def process(
        self,
        session_id: str,
        text: str,
        target_hosts: List[str],
        dry_run: bool = False,
        env_tag: str = "dev",
        user: str = "osagent",
    ) -> Dict:
        """Main agent entry point."""

        request_id = f"req_{int(time.time() * 1000)}"

        # 1. Load or create session context
        context = self._get_context(session_id)

        # 2. Add user message to context
        context.append({"role": "user", "content": text, "timestamp": time.time()})

        # 3. LLM reasoning with full context
        reasoning = self._reason_with_limit(text, context, target_hosts)

        if not reasoning:
            return self._error_response(request_id, "Agent reasoning failed")

        # 4. Danger detection
        if reasoning.get("is_dangerous", False):
            return self._block_response(request_id, text, reasoning, context)

        # 5. Determine execution strategy
        strategy = reasoning.get("strategy", "chat")

        if strategy == "chat":
            return self._chat_response(request_id, text, reasoning, context)

        if strategy == "command":
            return self._execute_command(
                request_id,
                text,
                reasoning,
                target_hosts,
                dry_run,
                env_tag,
                user,
                context,
            )

        if strategy == "steps":
            return self._execute_steps(
                request_id,
                text,
                reasoning,
                target_hosts,
                dry_run,
                env_tag,
                user,
                context,
            )

        # Fallback
        return self._chat_response(request_id, text, reasoning, context)

    def _reason(
        self, text: str, context: List[Dict], target_hosts: List[str]
    ) -> Optional[Dict]:
        """Core reasoning with LLM. Returns structured plan."""

        fast_result = self._fast_reason(text)
        if fast_result:
            return fast_result

        if not self.llm or not self.llm.is_available():
            return self._local_reason(text)

        # Build context-aware prompt
        history = self._format_context(context)
        tools_desc = self._format_tools()

        prompt = f"""You are an expert Linux system administrator agent. Your ONLY job is to analyze the user's request and output a JSON object.

## Session History
{history}

## Available Tools
{tools_desc}

## Current Request
User: {text}
Target hosts: {", ".join(target_hosts)}

## CRITICAL RULES
1. Output MUST be a single valid JSON object. No markdown, no code blocks, no explanations.
2. First, determine if the request involves DANGEROUS operations (rm -rf, format, drop database, kill critical processes, modify system configs without backup, etc.)
3. If dangerous: is_dangerous=true, strategy="chat", provide danger_reason and chat_response explaining why it's blocked.
4. If the request is a simple terminal command (ls, ps, df, cat, grep, etc.): strategy="command", provide argv array.
5. If the request requires multiple steps: strategy="steps", provide steps array with each step having type, capability/parameters or argv, and reasoning.
6. If conversational ("what is", "how to", "explain", "你好"): strategy="chat", provide chat_response.
7. For "查看磁盘使用量", "check disk usage", "disk space": strategy="command", argv=["df", "-h"]
8. For "check nginx status and restart": strategy="steps", first check status, then restart if needed.

## OUTPUT FORMAT (STRICT JSON - NO OTHER TEXT)
{{"is_dangerous":false,"danger_reason":"","strategy":"command","reasoning":"User wants to list files","command":{{"argv":["ls","-la"],"explanation":"List all files"}},"steps":[],"chat_response":""}}

## EXAMPLES
User: "你好"
{{"is_dangerous":false,"strategy":"chat","reasoning":"User is greeting","command":{{"argv":[],"explanation":""}},"steps":[],"chat_response":"你好！我是Linux系统管理助手。我可以帮你检查服务状态、查看系统资源、查询网络状态等。请问有什么可以帮你的？"}}

User: "查看磁盘使用量"
{{"is_dangerous":false,"strategy":"command","reasoning":"User wants to check disk usage","command":{{"argv":["df","-h"],"explanation":"Show disk usage in human-readable format"}},"steps":[],"chat_response":""}}

User: "check nginx status and restart if needed"
{{"is_dangerous":false,"strategy":"steps","reasoning":"Need to check nginx status first, then restart if not running","command":{{"argv":[],"explanation":""}},"steps":[{{"type":"tool","capability":"check_service_status","parameters":{{"service_name":"nginx"}},"reasoning":"Check if nginx is running"}},{{"type":"command","argv":["sudo","systemctl","restart","nginx"],"reasoning":"Restart nginx if it's not running"}}],"chat_response":""}}

User: "rm -rf /"
{{"is_dangerous":true,"danger_reason":"This will delete the entire filesystem","strategy":"chat","reasoning":"Extremely dangerous command that will destroy the system","command":{{"argv":[],"explanation":""}},"steps":[],"chat_response":"I cannot execute this command because it will delete the entire filesystem. This is extremely dangerous and will cause irreversible damage."}}

## NOW ANALYZE THIS REQUEST AND OUTPUT JSON ONLY
User: "{text}"
Output:"""

        trace_id = f"reason_{int(time.time() * 1000)}"
        try:
            parsed = self.llm.chat_json_completion(
                prompt=prompt, timeout=60, trace_id=trace_id
            )
            if parsed:
                normalized = self._normalize_reasoning_payload(parsed)
                if normalized:
                    if normalized["strategy"] == "chat" and normalized.get(
                        "chat_response", ""
                    ).startswith("I understand"):
                        logger.info(
                            "LLM returned generic chat response, falling back to local reasoning trace_id=%s",
                            trace_id,
                        )
                        return self._local_reason(text)
                    return normalized
                logger.warning(
                    "LLM response schema invalid trace_id=%s payload=%s",
                    trace_id,
                    parsed,
                )
            else:
                logger.warning(
                    "LLM reasoning returned no structured payload trace_id=%s", trace_id
                )
        except Exception as e:
            logger.error(f"LLM reasoning failed trace_id={trace_id}: {e}")

        fallback = self._local_reason(text)
        fallback["reasoning"] = (
            f"{fallback.get('reasoning', '')} (parse_fallback)"
        ).strip()
        return fallback

    def _reason_with_limit(
        self, text: str, context: List[Dict], target_hosts: List[str]
    ) -> Optional[Dict]:
        wait_start = time.monotonic()
        acquired = self._plan_semaphore.acquire(timeout=self.plan_acquire_timeout_seconds)
        waited_ms = int((time.monotonic() - wait_start) * 1000)
        if not acquired:
            logger.warning(
                "Plan semaphore acquire timeout waited_ms=%s text=%s",
                waited_ms,
                text[:80],
            )
            fallback = self._local_reason(text)
            fallback["reasoning"] = (
                f"{fallback.get('reasoning', '')} (plan_queue_timeout)"
            ).strip()
            return fallback

        try:
            if waited_ms > 50:
                logger.info("Plan queued waited_ms=%s text=%s", waited_ms, text[:80])
            return self._reason(text, context, target_hosts)
        finally:
            self._plan_semaphore.release()

    def _execute_with_limit(self, exec_request: Dict[str, Any]) -> Optional[Dict]:
        wait_start = time.monotonic()
        acquired = self._exec_semaphore.acquire(timeout=self.exec_acquire_timeout_seconds)
        waited_ms = int((time.monotonic() - wait_start) * 1000)
        request_id = str(exec_request.get("request_id", "unknown"))
        if not acquired:
            logger.warning(
                "Exec semaphore acquire timeout request_id=%s waited_ms=%s",
                request_id,
                waited_ms,
            )
            return {
                "status": "error",
                "request_id": request_id,
                "results": [],
                "message": "Execution queue timeout",
            }

        try:
            if waited_ms > 50:
                logger.info(
                    "Exec queued request_id=%s waited_ms=%s",
                    request_id,
                    waited_ms,
                )

            last_response: Optional[Dict[str, Any]] = None
            for attempt in range(self.exec_retry_max + 1):
                last_response = self.exec.execute_command(exec_request)
                if last_response:
                    return last_response
                if attempt < self.exec_retry_max:
                    backoff = 0.15 * (attempt + 1)
                    logger.warning(
                        "Exec returned empty response request_id=%s attempt=%s/%s backoff=%.2fs",
                        request_id,
                        attempt + 1,
                        self.exec_retry_max + 1,
                        backoff,
                    )
                    time.sleep(backoff)

            return last_response
        finally:
            self._exec_semaphore.release()

    def _normalize_reasoning_payload(self, parsed: Dict[str, Any]) -> Optional[Dict]:
        if not isinstance(parsed, dict):
            return None

        strategy = str(parsed.get("strategy", "chat")).strip().lower()
        if strategy not in {"chat", "command", "steps"}:
            return None

        normalized: Dict[str, Any] = {
            "is_dangerous": bool(parsed.get("is_dangerous", False)),
            "danger_reason": str(parsed.get("danger_reason", "")),
            "strategy": strategy,
            "reasoning": str(parsed.get("reasoning", "")).strip(),
            "command": {"argv": [], "explanation": ""},
            "steps": [],
            "chat_response": str(parsed.get("chat_response", "")).strip(),
        }

        command = parsed.get("command", {})
        if isinstance(command, dict):
            argv = command.get("argv", [])
            if isinstance(argv, list):
                normalized_argv = [
                    str(token).strip() for token in argv if str(token).strip()
                ]
                normalized["command"] = {
                    "argv": normalized_argv,
                    "explanation": str(command.get("explanation", "")).strip(),
                }

        steps = parsed.get("steps", [])
        if isinstance(steps, list):
            normalized_steps = []
            for step in steps[:8]:
                if not isinstance(step, dict):
                    continue
                step_type = str(step.get("type", "tool")).strip().lower()
                if step_type not in {"tool", "command"}:
                    continue
                normalized_step: Dict[str, Any] = {
                    "type": step_type,
                    "reasoning": str(step.get("reasoning", "")).strip(),
                }
                if step_type == "command":
                    argv = step.get("argv", [])
                    if not isinstance(argv, list):
                        continue
                    normalized_argv = [
                        str(token).strip() for token in argv if str(token).strip()
                    ]
                    if not normalized_argv:
                        continue
                    normalized_step["argv"] = normalized_argv
                else:
                    capability = str(step.get("capability", "")).strip()
                    if not capability:
                        continue
                    parameters = step.get("parameters", {})
                    normalized_step["capability"] = capability
                    normalized_step["parameters"] = (
                        parameters if isinstance(parameters, dict) else {}
                    )
                normalized_steps.append(normalized_step)
            normalized["steps"] = normalized_steps

        if strategy == "command" and not normalized["command"]["argv"]:
            return None
        if strategy == "steps" and not normalized["steps"]:
            return None
        if strategy == "chat" and not normalized["chat_response"]:
            normalized["chat_response"] = "I understand. How can I help?"

        question = str(parsed.get("question", "")).strip()
        if question:
            normalized["question"] = question

        question_header = str(parsed.get("question_header", "")).strip()
        if question_header:
            normalized["question_header"] = question_header

        options = parsed.get("question_options", [])
        if isinstance(options, list):
            normalized["question_options"] = [
                str(option).strip() for option in options if str(option).strip()
            ][:5]

        return normalized

    def _fast_reason(self, text: str) -> Optional[Dict]:
        text_lower = text.lower()

        dangerous_patterns = [
            "rm -rf",
            "rm -fr",
            "rm -r /",
            "rm -f /",
            "> /dev/sda",
            "mkfs.",
            "dd if=",
            "of=/dev",
            ":(){:|:&};:",
            "chmod -R 777 /",
            "drop database",
            "drop table",
            "kill -9 1",
            "kill -9 -1",
        ]
        for pattern in dangerous_patterns:
            if pattern in text_lower:
                return {
                    "is_dangerous": True,
                    "danger_reason": f"Detected potentially destructive pattern: {pattern}",
                    "strategy": "chat",
                    "reasoning": "This command appears dangerous and could cause system damage",
                    "chat_response": f"I cannot execute this command because it contains a dangerous pattern ({pattern}). This could cause irreversible damage to the system.",
                }

        delete_intent = self._match_delete_intent(text)
        if delete_intent:
            return delete_intent

        greeting_patterns = [
            "hello",
            "hi",
            "hey",
            "你好",
            "您好",
            "hola",
            "bonjour",
            "good morning",
            "good afternoon",
            "good evening",
        ]
        if self._is_plain_greeting(text_lower, greeting_patterns):
            if self._prefers_chinese(text):
                response = (
                    "你好，我在线。你可以直接下达目标，我会先给出执行思路再执行。\n"
                    "例如：\n"
                    "- 检查 nginx 状态，不在运行则重启\n"
                    "- 查看 /var/log/nginx/error.log 最近 50 行\n"
                    "- 查看磁盘占用最高的前 5 个目录"
                )
            else:
                response = (
                    "Hi, I'm online and ready. Tell me the goal and I'll plan then execute.\n"
                    "For example:\n"
                    "- Check nginx status and restart if needed\n"
                    "- Show last 50 lines of /var/log/nginx/error.log\n"
                    "- Show top 5 disk-consuming directories"
                )
            return {
                "is_dangerous": False,
                "strategy": "chat",
                "reasoning": "User is greeting",
                "chat_response": response,
            }

        thanks_patterns = ["thank", "thanks", "谢谢", "感谢"]
        if any(p in text_lower for p in thanks_patterns):
            return {
                "is_dangerous": False,
                "strategy": "chat",
                "reasoning": "User is expressing thanks",
                "chat_response": "You're welcome! I'm here to help with any Linux system administration tasks. Feel free to ask if you need anything else.",
            }

        goodbye_patterns = ["bye", "goodbye", "再见", "拜拜"]
        if any(p in text_lower for p in goodbye_patterns):
            return {
                "is_dangerous": False,
                "strategy": "chat",
                "reasoning": "User is saying goodbye",
                "chat_response": "Goodbye! Feel free to come back if you need any help with your system.",
            }

        help_patterns = ["help", "?", "帮助", "帮忙", "能做什么", "你会什么"]
        if any(p in text_lower for p in help_patterns) and len(text.strip()) <= 24:
            return {
                "is_dangerous": False,
                "strategy": "chat",
                "reasoning": "User wants help",
                "chat_response": (
                    "我可以帮你做这些：\n"
                    "- 检查系统状态（磁盘 / 内存 / 进程）\n"
                    "- 管理服务（启动 / 停止 / 重启）\n"
                    "- 查询日志与网络连通性\n"
                    "- 在多台主机上并发执行命令\n\n"
                    "你可以直接说目标，例如：检查选中主机的 nginx，不在运行就重启。"
                )
                if self._prefers_chinese(text)
                else (
                    "I can help with:\n"
                    "- System checks (disk/memory/processes)\n"
                    "- Service management (start/stop/restart)\n"
                    "- Logs and network diagnostics\n"
                    "- Parallel actions across multiple hosts\n\n"
                    "You can directly give a goal, e.g. check nginx and restart if needed."
                ),
            }

        nginx_result = self._match_nginx_intent(text)
        if nginx_result:
            return nginx_result

        simple_commands = {
            "df": ["df", "-h"],
            "df -h": ["df", "-h"],
            "free": ["free", "-h"],
            "free -h": ["free", "-h"],
            "ps": ["ps", "aux"],
            "ps aux": ["ps", "aux"],
            "ls": ["ls", "-la"],
            "ls -la": ["ls", "-la"],
            "pwd": ["pwd"],
            "whoami": ["whoami"],
            "uptime": ["uptime"],
            "uname": ["uname", "-a"],
            "uname -a": ["uname", "-a"],
        }
        text_stripped = text.strip().lower()
        if text_stripped in simple_commands:
            argv = simple_commands[text_stripped]
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": f"User wants to run {argv[0]} command",
                "command": {
                    "argv": argv,
                    "explanation": f"Execute {' '.join(argv)}",
                },
            }

        chinese_disk_patterns = ["磁盘", "硬盘", "空间", "容量", "df"]
        if any(p in text for p in chinese_disk_patterns):
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "User wants to check disk usage (Chinese)",
                "command": {
                    "argv": ["df", "-h"],
                    "explanation": "Show disk usage in human-readable format",
                },
            }

        chinese_memory_patterns = ["内存", "memory", "ram"]
        if any(p in text_lower for p in chinese_memory_patterns):
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "User wants to check memory usage",
                "command": {"argv": ["free", "-h"], "explanation": "Show memory usage"},
            }

        chinese_process_patterns = ["进程", "程序", "运行"]
        if any(p in text for p in chinese_process_patterns):
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "User wants to check processes",
                "command": {
                    "argv": ["ps", "aux"],
                    "explanation": "Show running processes",
                },
            }

        return None

    def _local_reason(self, text: str) -> Dict:
        """Fallback local reasoning without LLM."""
        text_lower = text.lower()

        # Dangerous command detection
        dangerous_patterns = [
            "rm -rf",
            "rm -fr",
            "rm -r /",
            "rm -f /",
            "> /dev/sda",
            "mkfs.",
            "dd if=",
            "of=/dev",
            ":(){:|:&};:",
            "chmod -R 777 /",
            "drop database",
            "drop table",
            "kill -9 1",
            "kill -9 -1",
        ]

        for pattern in dangerous_patterns:
            if pattern in text_lower:
                return {
                    "is_dangerous": True,
                    "danger_reason": f"Detected potentially destructive pattern: {pattern}",
                    "strategy": "chat",
                    "reasoning": "This command appears dangerous and could cause system damage",
                    "chat_response": f"I cannot execute this command because it contains a dangerous pattern ({pattern}). This could cause irreversible damage to the system. If you're sure about this operation, please confirm you understand the risks.",
                }

        delete_intent = self._match_delete_intent(text)
        if delete_intent:
            return delete_intent

        # Simple command extraction
        if text_lower.startswith(
            (
                "ls",
                "ps",
                "df",
                "du",
                "cat",
                "grep",
                "find",
                "pwd",
                "whoami",
                "top",
                "htop",
                "rm ",
            )
        ):
            argv = text.split()
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "Simple terminal command",
                "command": {"argv": argv, "explanation": f"Execute {argv[0]} command"},
            }

        chinese_disk_patterns = [
            "磁盘",
            "硬盘",
            "空间",
            "容量",
            "剩余",
            "使用",
            "df",
            "du",
        ]
        if any(p in text for p in chinese_disk_patterns):
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "User wants to check disk usage (Chinese)",
                "command": {
                    "argv": ["df", "-h"],
                    "explanation": "Show disk usage in human-readable format",
                },
            }

        chinese_memory_patterns = ["内存", "memory", "ram"]
        if any(p in text_lower for p in chinese_memory_patterns):
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "User wants to check memory usage",
                "command": {"argv": ["free", "-h"], "explanation": "Show memory usage"},
            }

        chinese_process_patterns = ["进程", "程序", "运行", "ps", "top"]
        if any(p in text for p in chinese_process_patterns):
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "User wants to check processes",
                "command": {
                    "argv": ["ps", "aux"],
                    "explanation": "Show running processes",
                },
            }

        nginx_result = self._match_nginx_intent(text)
        if nginx_result:
            return nginx_result

        # Check if it's a known tool
        tool = self.tools.match_intent(text)
        if tool:
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": f"Matched tool: {tool['capability']}",
                "command": {
                    "argv": [],
                    "explanation": f"Use tool {tool['capability']}",
                },
            }

        # Default to chat
        prefers_zh = self._prefers_chinese(text)
        return {
            "is_dangerous": False,
            "strategy": "chat",
            "reasoning": "Intent needs clarification before safe execution",
            "chat_response": (
                "我理解你的目标，但现在缺少关键执行信息。\n"
                "请补充：操作对象（主机/服务/文件路径）、期望动作和范围。"
            )
            if prefers_zh
            else "I understand the goal, but key execution details are missing. Please provide target host/service/path and expected scope.",
            "question_header": "需要补充信息" if prefers_zh else "Need clarification",
            "question": (
                "你希望我在哪台主机上执行什么命令？"
                if prefers_zh
                else "Which host should I operate on, and what exact command should I run?"
            ),
            "question_options": (
                [
                    "检查 nginx 状态并自动重启",
                    "查看磁盘占用（df -h）",
                    "查看最近 100 行系统日志",
                ]
                if prefers_zh
                else [
                    "Check nginx status and auto-restart",
                    "Check disk usage (df -h)",
                    "Show last 100 system log lines",
                ]
            ),
        }

    def _execute_command(
        self,
        request_id: str,
        text: str,
        reasoning: Dict,
        target_hosts: List[str],
        dry_run: bool,
        env_tag: str,
        user: str,
        context: List[Dict],
    ) -> Dict:
        """Execute a single command."""

        cmd = reasoning.get("command", {})
        argv = cmd.get("argv", [])

        if not argv:
            return self._chat_response(request_id, text, reasoning, context)

        # Policy check
        policy_result = self._check_policy(
            "custom_command", {"argv": argv}, target_hosts, dry_run, user, env_tag
        )

        if policy_result.get("decision") == "deny":
            return self._deny_response(request_id, text, policy_result, context)

        if policy_result.get("decision") == "needs_approval":
            return self._approval_response(
                request_id, text, reasoning, policy_result, context
            )

        # Execute
        exec_request = {
            "request_id": request_id,
            "capability": "custom_command",
            "execution_mode": "concurrent",
            "dry_run": dry_run,
            "commands": [
                {"host": host, "argv": argv, "timeout_ms": 30000, "sudo": False}
                for host in target_hosts
            ],
        }

        exec_resp = self._execute_with_limit(exec_request)
        if not exec_resp:
            return {
                "status": "error",
                "request_id": request_id,
                "message": "Execution failed: no response from exec service",
                "stream_parts": [
                    {
                        "request_id": request_id,
                        "part_type": "error",
                        "payload": {
                            "message": "Execution failed: no response from exec service"
                        },
                    }
                ],
            }

        # Add to context
        context.append(
            {
                "role": "assistant",
                "content": f"Executed: {' '.join(argv)}",
                "result": exec_resp,
                "timestamp": time.time(),
            }
        )

        return {
            "status": "success",
            "request_id": request_id,
            "results": exec_resp.get("results", []),
            "total_duration_ms": exec_resp.get("total_duration_ms", 0),
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "thinking",
                    "payload": {"text": reasoning.get("reasoning", "")},
                },
                {
                    "request_id": request_id,
                    "part_type": "tool_call",
                    "payload": {
                        "name": "custom_command",
                        "arguments": {"argv": argv},
                        "status": "completed",
                    },
                },
                {
                    "request_id": request_id,
                    "part_type": "tool_result",
                    "payload": {
                        "tool_name": "custom_command",
                        "success": all(
                            r.get("status") == "ok"
                            for r in exec_resp.get("results", [])
                        ),
                        "output": "\n".join(
                            [r.get("stdout", "") for r in exec_resp.get("results", [])]
                        ),
                        "error": "\n".join(
                            [r.get("stderr", "") for r in exec_resp.get("results", [])]
                        ),
                    },
                },
            ],
        }

    def _execute_steps(
        self,
        request_id: str,
        text: str,
        reasoning: Dict,
        target_hosts: List[str],
        dry_run: bool,
        env_tag: str,
        user: str,
        context: List[Dict],
    ) -> Dict:
        """Execute multi-step plan with context passing."""

        steps = reasoning.get("steps", [])
        results = []

        for i, step in enumerate(steps):
            step_type = step.get("type", "tool")

            if step_type == "command":
                argv = step.get("argv", [])
                if not argv:
                    continue

                exec_request = {
                    "request_id": f"{request_id}_step_{i}",
                    "capability": "custom_command",
                    "execution_mode": "concurrent",
                    "dry_run": dry_run,
                    "commands": [
                        {"host": host, "argv": argv, "timeout_ms": 30000, "sudo": False}
                        for host in target_hosts
                    ],
                }

                exec_resp = self._execute_with_limit(exec_request)
                results.append(
                    {"step": i, "type": "command", "argv": argv, "result": exec_resp}
                )

            elif step_type == "tool":
                capability = step.get("capability")
                parameters = step.get("parameters", {})

                tool = self.tools.get_tool(capability)
                if tool:
                    argv = self.tools.render_command(capability, parameters) or [
                        "echo",
                        f"Would execute {capability}",
                    ]

                    exec_request = {
                        "request_id": f"{request_id}_step_{i}",
                        "capability": capability,
                        "execution_mode": "concurrent",
                        "dry_run": dry_run,
                        "commands": [
                            {
                                "host": host,
                                "argv": argv,
                                "timeout_ms": 30000,
                                "sudo": False,
                            }
                            for host in target_hosts
                        ],
                    }

                    exec_resp = self._execute_with_limit(exec_request)
                    results.append(
                        {
                            "step": i,
                            "type": "tool",
                            "capability": capability,
                            "result": exec_resp,
                        }
                    )

        # Add to context
        context.append(
            {
                "role": "assistant",
                "content": f"Completed {len(steps)} steps",
                "results": results,
                "timestamp": time.time(),
            }
        )

        # Build stream parts
        stream_parts = [
            {
                "request_id": request_id,
                "part_type": "thinking",
                "payload": {"text": reasoning.get("reasoning", "")},
            }
        ]

        for i, result in enumerate(results):
            stream_parts.append(
                {
                    "request_id": request_id,
                    "part_type": "tool_call",
                    "payload": {
                        "name": result.get("capability", "custom_command"),
                        "arguments": result.get("argv", result.get("parameters", {})),
                        "status": "completed",
                    },
                }
            )

            exec_resp = result.get("result", {})
            stream_parts.append(
                {
                    "request_id": request_id,
                    "part_type": "tool_result",
                    "payload": {
                        "tool_name": result.get("capability", "custom_command"),
                        "success": all(
                            r.get("status") == "ok"
                            for r in exec_resp.get("results", [])
                        ),
                        "output": "\n".join(
                            [r.get("stdout", "") for r in exec_resp.get("results", [])]
                        ),
                        "error": "\n".join(
                            [r.get("stderr", "") for r in exec_resp.get("results", [])]
                        ),
                    },
                }
            )

        return {
            "status": "success",
            "request_id": request_id,
            "step_count": len(steps),
            "results": results,
            "stream_parts": stream_parts,
        }

    def _chat_response(
        self, request_id: str, text: str, reasoning: Dict, context: List[Dict]
    ) -> Dict:
        """Generate chat response."""

        response = reasoning.get("chat_response", "")

        if not response and self.llm and self.llm.is_available():
            try:
                history = self._format_context(context)
                prompt = f"""You are a helpful Linux system administrator assistant.

Session context:
{history}

User: {text}

Provide a concise, helpful response."""
                response = (
                    self.llm._chat_completion(prompt) or "I understand. How can I help?"
                )
            except Exception:
                response = "I'm here to help. What would you like to do?"

        if not response:
            response = "I understand. How can I help?"

        context.append(
            {"role": "assistant", "content": response, "timestamp": time.time()}
        )

        stream_parts = []
        if reasoning.get("reasoning"):
            stream_parts.append(
                {
                    "request_id": request_id,
                    "part_type": "thinking",
                    "payload": {"text": reasoning.get("reasoning", "")},
                }
            )
        question = str(reasoning.get("question", "")).strip()
        if question:
            options = reasoning.get("question_options", [])
            stream_parts.append(
                {
                    "request_id": request_id,
                    "part_type": "question",
                    "payload": {
                        "header": str(reasoning.get("question_header", "Need clarification")),
                        "question": question,
                        "options": options if isinstance(options, list) else [],
                    },
                }
            )
        stream_parts.append(
            {
                "request_id": request_id,
                "part_type": "text_delta",
                "payload": {"text": response},
            }
        )

        return {
            "status": "chat",
            "request_id": request_id,
            "message": response,
            "stream_parts": stream_parts,
        }

    def _block_response(
        self, request_id: str, text: str, reasoning: Dict, context: List[Dict]
    ) -> Dict:
        """Block dangerous command with explanation."""

        danger_reason = reasoning.get(
            "danger_reason", "Potentially dangerous command detected"
        )
        chat_response = reasoning.get("chat_response", "")

        if not chat_response:
            chat_response = f"I cannot execute this command because: {danger_reason}. This operation could cause irreversible damage. If you're certain you want to proceed, please confirm you understand the risks."

        context.append(
            {
                "role": "assistant",
                "content": f"BLOCKED: {danger_reason}",
                "timestamp": time.time(),
            }
        )

        return {
            "status": "blocked",
            "request_id": request_id,
            "message": chat_response,
            "danger_reason": danger_reason,
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "guardrail",
                    "payload": {
                        "code": "dangerous_command",
                        "message": chat_response,
                        "raw_text": text,
                    },
                }
            ],
        }

    def _deny_response(
        self, request_id: str, text: str, policy_result: Dict, context: List[Dict]
    ) -> Dict:
        """Policy denied response."""

        reasons = policy_result.get("deny_reasons", ["Policy denied"])

        return {
            "status": "denied",
            "request_id": request_id,
            "reasons": reasons,
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "guardrail",
                    "payload": {
                        "code": "policy-deny",
                        "message": f"Denied: {', '.join(reasons)}",
                        "raw_text": text,
                    },
                }
            ],
        }

    def _approval_response(
        self,
        request_id: str,
        text: str,
        reasoning: Dict,
        policy_result: Dict,
        context: List[Dict],
    ) -> Dict:
        """Needs approval response."""

        danger_tags = policy_result.get("danger_tags", [])

        return {
            "status": "needs_approval",
            "request_id": request_id,
            "danger_tags": danger_tags,
            "audit_tags": policy_result.get("audit_tags", []),
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "approval_request",
                    "payload": {
                        "decision": "needs_approval",
                        "danger_tags": danger_tags,
                        "reasoning": reasoning.get("reasoning", ""),
                    },
                }
            ],
        }

    def _error_response(self, request_id: str, message: str) -> Dict:
        """Error response."""
        return {
            "status": "error",
            "request_id": request_id,
            "message": message,
            "stream_parts": [
                {
                    "request_id": request_id,
                    "part_type": "error",
                    "payload": {"message": message},
                }
            ],
        }

    def _check_policy(
        self,
        capability: str,
        parameters: Dict,
        target_hosts: List[str],
        dry_run: bool,
        user: str,
        env_tag: str,
    ) -> Dict:
        """Check policy for command."""

        policy_request = {
            "request_id": f"policy_{int(time.time() * 1000)}",
            "capability": capability,
            "risk_level": self.tools.get_risk_level(capability),
            "tags": self.tools.get_tags(capability),
            "dry_run": dry_run,
            "parameters": parameters,
            "target_hosts": target_hosts,
            "user": user,
            "environment_context": {"env_tag": env_tag, "maintenance_window": False},
            "policy_hints": {},
        }

        return self.policy.evaluate_policy(policy_request) or {"decision": "allow"}

    def _get_context(self, session_id: str) -> List[Dict]:
        """Get or create session context."""
        if session_id not in self.sessions:
            self.sessions[session_id] = []
        return self.sessions[session_id]

    def _format_context(self, context: List[Dict]) -> str:
        """Format session context for prompt."""
        if not context:
            return "No previous context."

        lines = []
        for msg in context[-10:]:  # Last 10 messages
            role = msg.get("role", "unknown")
            content = msg.get("content", "")
            lines.append(f"{role}: {content}")

        return "\n".join(lines)

    def _format_tools(self) -> str:
        """Format available tools for prompt."""
        bindings = self.tools.list_capability_bindings()
        lines = []
        for tool in bindings[:20]:  # Limit to 20 tools
            lines.append(
                f"- {tool['capability']}: {tool.get('description', 'No description')}"
            )
        return "\n".join(lines)

    def get_session_turns(self, session_id: str) -> List[Dict]:
        """Get session turns for API."""
        return self._get_context(session_id)

    def clear_session(self, session_id: str):
        """Clear session context."""
        if session_id in self.sessions:
            del self.sessions[session_id]

    def _is_plain_greeting(self, text_lower: str, patterns: List[str]) -> bool:
        normalized = text_lower.strip()
        matched = False
        for pattern in patterns:
            token = pattern.strip().lower()
            if not token:
                continue
            if any("\u4e00" <= char <= "\u9fff" for char in token):
                if token in normalized:
                    matched = True
                    break
                continue
            if " " in token:
                if token in normalized:
                    matched = True
                    break
                continue
            if re.search(rf"\b{re.escape(token)}\b", normalized):
                matched = True
                break

        if not matched:
            return False

        action_markers = [
            "nginx",
            "restart",
            "重启",
            "check",
            "检查",
            "查看",
            "status",
            "日志",
            "log",
            "disk",
            "磁盘",
        ]
        if any(marker in text_lower for marker in action_markers):
            return False

        return len(normalized) <= 18

    def _prefers_chinese(self, text: str) -> bool:
        return any("\u4e00" <= char <= "\u9fff" for char in text)

    def _extract_paths(self, text: str) -> List[str]:
        pattern = r"""(?:(?<=\s)|^)(~\/[^\s"'`]+|\/[^\s"'`]+|\.\.?\/[^\s"'`]+)"""
        return re.findall(pattern, text)

    def _is_protected_delete_path(self, path: str) -> bool:
        normalized = path.strip().strip("'").strip('"')
        protected_prefixes = (
            "/",
            "/etc",
            "/bin",
            "/sbin",
            "/usr",
            "/boot",
            "/lib",
            "/lib64",
            "/root",
            "/var/lib",
            "/var/run",
            "/sys",
            "/proc",
            "/dev",
        )
        for prefix in protected_prefixes:
            if normalized == prefix:
                return True
            if prefix != "/" and normalized.startswith(f"{prefix}/"):
                return True
        return False

    def _match_delete_intent(self, text: str) -> Optional[Dict[str, Any]]:
        text_lower = text.lower()
        delete_markers = ["删除", "删掉", "清理", "remove", "delete", "erase"]
        if not any(marker in text_lower for marker in delete_markers):
            return None

        if any(
            marker in text_lower
            for marker in ["系统文件", "system file", "所有文件", "all files", "全盘", "entire"]
        ):
            if self._prefers_chinese(text):
                return {
                    "is_dangerous": True,
                    "danger_reason": "请求删除系统级或全量文件，风险极高",
                    "strategy": "chat",
                    "reasoning": "Delete intent targets system-wide scope and is unsafe",
                    "chat_response": "这个请求风险极高（可能破坏系统或造成不可逆数据丢失），我不能直接执行。请改为明确的单个安全路径，例如：删除 `/tmp/test.log`。",
                }
            return {
                "is_dangerous": True,
                "danger_reason": "Request attempts system-wide or bulk deletion",
                "strategy": "chat",
                "reasoning": "Delete intent targets system-wide scope and is unsafe",
                "chat_response": "This request is high risk and may cause irreversible damage, so I cannot execute it directly. Please provide a single safe path, e.g. delete `/tmp/test.log`.",
            }

        paths = self._extract_paths(text)
        if paths:
            target_path = paths[0]
            if self._is_protected_delete_path(target_path):
                if self._prefers_chinese(text):
                    return {
                        "is_dangerous": True,
                        "danger_reason": f"目标路径 `{target_path}` 属于系统保护目录",
                        "strategy": "chat",
                        "reasoning": "Delete path hits protected system directory",
                        "chat_response": f"路径 `{target_path}` 属于系统保护范围，我不能直接删除。请提供业务数据目录并确认影响范围。",
                    }
                return {
                    "is_dangerous": True,
                    "danger_reason": f"Target path `{target_path}` is protected",
                    "strategy": "chat",
                    "reasoning": "Delete path hits protected system directory",
                    "chat_response": f"`{target_path}` is a protected system path, so I cannot delete it directly. Please provide a safer business-data path and scope.",
                }
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "Delete intent with explicit path",
                "command": {
                    "argv": ["rm", "-f", target_path],
                    "explanation": f"Delete file {target_path}",
                },
                "steps": [],
                "chat_response": "",
            }

        prefers_zh = self._prefers_chinese(text)
        return {
            "is_dangerous": False,
            "strategy": "chat",
            "reasoning": "Delete intent detected but missing concrete path",
            "chat_response": (
                "我可以帮你删除文件，但需要你先给出明确路径。\n"
                "例如：删除 `/tmp/demo.log`。"
            )
            if prefers_zh
            else "I can help delete a file, but I need an exact path first. For example: delete `/tmp/demo.log`.",
            "question_header": "删除前确认" if prefers_zh else "Need path",
            "question": (
                "请提供要删除的完整文件路径（建议先从 /tmp 或业务目录开始）。"
                if prefers_zh
                else "Please provide the full file path to delete (start with /tmp or app data paths)."
            ),
            "question_options": (
                [
                    "删除 /tmp/demo.log",
                    "删除 ./build/cache.tmp",
                    "先查看目录再删除",
                ]
                if prefers_zh
                else [
                    "Delete /tmp/demo.log",
                    "Delete ./build/cache.tmp",
                    "List directory before deleting",
                ]
            ),
        }

    def _match_nginx_intent(self, text: str) -> Optional[Dict]:
        text_lower = text.lower()
        if "nginx" not in text_lower:
            return None

        status_words = ["status", "状态", "查看", "检查", "是否", "running", "运行"]
        restart_words = ["restart", "重启", "拉起", "启动"]
        conditional_words = ["if", "如果", "needed", "停止", "stopped", "not running"]

        has_status = any(word in text_lower for word in status_words)
        has_restart = any(word in text_lower for word in restart_words)
        has_conditional = any(word in text_lower for word in conditional_words)

        if has_status and has_restart and has_conditional:
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "Deterministic fallback for nginx conditional restart",
                "command": {
                    "argv": [
                        "bash",
                        "-lc",
                        "if ! systemctl is-active --quiet nginx; then sudo systemctl restart nginx; fi; systemctl is-active nginx",
                    ],
                    "explanation": "Check nginx status and restart only when inactive",
                },
                "steps": [],
                "chat_response": "",
            }

        if has_status:
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "Deterministic fallback for nginx status check",
                "command": {
                    "argv": ["systemctl", "is-active", "nginx"],
                    "explanation": "Check whether nginx is active",
                },
                "steps": [],
                "chat_response": "",
            }

        if has_restart:
            return {
                "is_dangerous": False,
                "strategy": "command",
                "reasoning": "Deterministic fallback for nginx restart",
                "command": {
                    "argv": ["sudo", "systemctl", "restart", "nginx"],
                    "explanation": "Restart nginx service",
                },
                "steps": [],
                "chat_response": "",
            }

        return None
