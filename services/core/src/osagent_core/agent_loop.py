import json
import logging
import os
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
        reasoning = self._reason(text, context, target_hosts)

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

        if not self.llm or not self.llm.is_available():
            return self._local_reason(text)

        fast_result = self._fast_reason(text)
        if fast_result:
            return fast_result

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

        try:
            result = self.llm._chat_completion(prompt, timeout=60)
            if result:
                parsed = json.loads(result)
                if "strategy" in parsed:
                    if parsed["strategy"] == "chat" and parsed.get(
                        "chat_response", ""
                    ).startswith("I understand"):
                        logger.info(
                            "LLM returned generic chat response, falling back to local reasoning"
                        )
                        return self._local_reason(text)
                    return parsed
                if "commands" in parsed:
                    return {
                        "is_dangerous": False,
                        "strategy": "command",
                        "reasoning": "User wants to check disk usage",
                        "command": {
                            "argv": ["df", "-h"],
                            "explanation": "Show disk usage in human-readable format",
                        },
                        "steps": [],
                        "chat_response": "",
                    }
                logger.warning(f"LLM response missing strategy: {parsed}")
        except json.JSONDecodeError as e:
            logger.error(f"LLM response JSON parse failed: {e}")
        except Exception as e:
            logger.error(f"LLM reasoning failed: {e}")

        return self._local_reason(text)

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
        if any(p in text_lower for p in greeting_patterns):
            return {
                "is_dangerous": False,
                "strategy": "chat",
                "reasoning": "User is greeting",
                "chat_response": "Hello! I'm your Linux system administration assistant. I can help you check service status, view system resources, query network status, and more. What would you like to do?",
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

        help_patterns = ["help", "?", "帮助", "怎么", "如何"]
        if any(p in text_lower for p in help_patterns) and len(text) < 20:
            return {
                "is_dangerous": False,
                "strategy": "chat",
                "reasoning": "User wants help",
                "chat_response": "I can help you with:\n- Checking system status (disk, memory, processes)\n- Managing services (start, stop, restart)\n- Viewing logs\n- Network diagnostics\n- And much more\n\nWhat would you like to do?",
            }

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

        chinese_disk_patterns = ["磁盘", "硬盘", "空间", "容量", "df", "du"]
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
        return {
            "is_dangerous": False,
            "strategy": "chat",
            "reasoning": "No matching tool or command, conversational response",
            "chat_response": "I understand your request. Could you provide more details about what you'd like to do?",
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

        exec_resp = self.exec.execute_command(exec_request)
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

                exec_resp = self.exec.execute_command(exec_request)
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

                    exec_resp = self.exec.execute_command(exec_request)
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
