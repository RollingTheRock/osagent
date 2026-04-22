import os
import re
import yaml
import logging
from typing import Dict, List, Optional, Any, Set
from pathlib import Path
from difflib import SequenceMatcher

logger = logging.getLogger(__name__)

KEYWORD_SYNONYMS = {
    "磁盘": ["硬盘", "存储", "disk", "storage"],
    "空间": ["容量", "大小", "space", "size"],
    "查看": ["检查", "看看", "查询", "check", "query", "show"],
    "检查": ["查看", "看看", "查询", "check", "inspect"],
    "服务": ["应用", "程序", "service", "app", "application"],
    "部署": ["发布", "上线", "安装", "deploy", "install", "release"],
    "重启": ["重新启动", "reload", "restart", "reboot"],
    "健康": ["状态", "运行", "health", "status", "running"],
    "端口": ["port", "监听", "socket"],
    "监听": ["监控", "在听", "listen", "listening"],
    "监控": ["监听", "在听", "monitor", "watch"],
    "环境": ["系统", "配置", "environment", "system"],
    "回滚": ["撤销", "恢复", "rollback", "revert"],
    "nginx": ["web服务器", "web服务", "反向代理"],
}


class ToolRegistry:
    def __init__(self, tools_dir: str):
        self.tools_dir = Path(tools_dir)
        self.tools: Dict[str, dict] = {}
        self.index: Optional[dict] = None
        self.load_registry()

    def load_registry(self):
        index_path = self.tools_dir / "_index.yaml"
        if index_path.exists():
            with open(index_path) as f:
                self.index = yaml.safe_load(f)

        for tool_file in self.tools_dir.glob("*.yaml"):
            if tool_file.name == "_index.yaml":
                continue

            try:
                with open(tool_file) as f:
                    tool_def = yaml.safe_load(f)

                if tool_def and "capability" in tool_def:
                    self.tools[tool_def["capability"]] = tool_def
                    logger.info(f"Loaded tool: {tool_def['capability']}")
            except Exception as e:
                logger.error(f"Failed to load {tool_file}: {e}")

        logger.info(f"Loaded {len(self.tools)} tools from {self.tools_dir}")

    def get_tool(self, capability: str) -> Optional[dict]:
        return self.tools.get(capability)

    def list_tools(self) -> List[str]:
        return list(self.tools.keys())

    def list_capability_bindings(self) -> List[Dict[str, Any]]:
        bindings: List[Dict[str, Any]] = []
        for capability, tool in sorted(self.tools.items()):
            bindings.append(
                {
                    "capability": capability,
                    "provider": self._provider_for_tool(tool),
                    "risk_level": tool.get("risk_level", "L0"),
                    "needs_approval": bool(tool.get("needs_approval", False)),
                    "execution_mode": tool.get("execution_mode", "concurrent"),
                    "description": str(tool.get("description", "")).strip(),
                }
            )
        return bindings

    def match_intent(self, text: str) -> Optional[dict]:
        text_lower = text.lower().strip()

        best_match = None
        best_score = 0.0
        threshold = 0.45

        for capability, tool in self.tools.items():
            scores = []

            if "intent_examples" in tool:
                for example in tool["intent_examples"]:
                    score = self._calculate_similarity(text_lower, example.lower())
                    scores.append(score)

            name = tool.get("name", "")
            if name:
                scores.append(self._calculate_similarity(text_lower, name.lower()))

            scores.append(self._calculate_similarity(text_lower, capability.lower()))

            desc = tool.get("description", "")
            if desc:
                desc_lower = desc.lower()
                text_words = set(text_lower.split())
                desc_words = set(desc_lower.split())
                overlap = text_words & desc_words
                if overlap:
                    scores.append(len(overlap) / max(len(text_words), len(desc_words)))

            if scores:
                max_score = max(scores)
                if max_score > best_score and max_score >= threshold:
                    best_score = max_score
                    best_match = tool

        if best_match:
            logger.info(
                f"Matched intent '{text}' to {best_match['capability']} with score {best_score:.2f}"
            )
            return best_match

        return None

    def infer_parameters_from_text(self, capability: str, text: str) -> Dict[str, Any]:
        tool = self.get_tool(capability)
        if not tool:
            return {}

        params = tool.get("parameters", {}).get("properties", {})
        text_lower = text.lower()
        inferred: Dict[str, Any] = {}

        if "service_name" in params:
            service = self._extract_service_name(text_lower)
            if service:
                inferred["service_name"] = service

        if "port" in params:
            port_match = re.search(r"\b([1-9][0-9]{0,4})\b", text_lower)
            if port_match:
                port = int(port_match.group(1))
                if 1 <= port <= 65535:
                    inferred["port"] = port

        if "protocol" in params:
            if "udp" in text_lower:
                inferred["protocol"] = "udp"
            elif "tcp" in text_lower:
                inferred["protocol"] = "tcp"

        if "filter" in params:
            service = self._extract_service_name(text_lower)
            if service:
                inferred["filter"] = service

        if "domain" in params:
            match = re.search(r"\b([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b", text)
            if match:
                inferred["domain"] = match.group(1)

        if "package_name" in params:
            package = self._extract_package_name(text_lower)
            if package:
                inferred["package_name"] = package

        return inferred

    def _calculate_similarity(self, text1: str, text2: str) -> float:
        direct_score = SequenceMatcher(None, text1, text2).ratio()

        text1_keywords = self._extract_keywords(text1)
        text2_keywords = self._extract_keywords(text2)

        if text1_keywords and text2_keywords:
            expanded1 = self._expand_synonyms(text1_keywords)
            expanded2 = self._expand_synonyms(text2_keywords)

            intersection = expanded1 & expanded2
            union = expanded1 | expanded2

            if union:
                semantic_score = len(intersection) / len(union)
                boosted = min(semantic_score * 2.0, 1.0)
                return max(direct_score, boosted)

        return direct_score

    def _extract_keywords(self, text: str) -> Set[str]:
        words = set()
        text_lower = text.lower()
        for i in range(len(text_lower) - 1):
            words.add(text_lower[i : i + 2])
        for i in range(len(text_lower) - 2):
            words.add(text_lower[i : i + 3])
        for word in re.findall(r"[a-zA-Z]+", text_lower):
            if len(word) > 1:
                words.add(word)
        return words

    def _expand_synonyms(self, keywords: Set[str]) -> Set[str]:
        expanded = set(keywords)
        for keyword in keywords:
            if keyword in KEYWORD_SYNONYMS:
                expanded.update(KEYWORD_SYNONYMS[keyword])
        return expanded

    def _extract_service_name(self, text: str) -> Optional[str]:
        known_services = [
            "nginx",
            "sshd",
            "redis",
            "mysql",
            "postgresql",
            "postgres",
            "docker",
            "containerd",
            "kubelet",
            "httpd",
        ]
        for service in known_services:
            if service in text:
                return service

        match = re.search(
            r"(?:检查|查看|重启|状态|服务|service|restart|status)\s+([a-zA-Z0-9_.@-]+)",
            text,
        )
        if match:
            candidate = match.group(1)
            if candidate not in {"service", "status", "restart"}:
                return candidate

        return None

    def _extract_package_name(self, text: str) -> Optional[str]:
        known_packages = [
            "nginx",
            "openssl",
            "curl",
            "docker",
            "podman",
            "kubectl",
            "redis",
            "mysql",
            "postgresql",
        ]
        for package in known_packages:
            if re.search(rf"\b{re.escape(package)}\b", text):
                return package

        match = re.search(r"(?:包|软件包|package|安装)\s+([a-zA-Z0-9_.+-]+)", text)
        if match:
            return match.group(1)

        return None

    def _provider_for_tool(self, tool: Dict[str, Any]) -> str:
        capability = str(tool.get("capability", ""))
        if capability.startswith("query_service") or capability in {
            "check_service_status",
            "restart_service",
            "deploy_service",
            "rollback_service",
            "cleanup_service_cache",
            "health_check",
        }:
            return "service"
        if capability.startswith("query_port") or capability.startswith("query_route"):
            return "network"
        if capability in {"query_dns_lookup", "query_firewall_status"}:
            return "network"
        if capability in {"query_package_info"}:
            return "package"
        if capability in {"query_process_list", "query_environment_profile"}:
            return "command"
        if "log" in capability:
            return "logs"
        if "file" in capability or "disk" in capability:
            return "filesystem"
        return "generic"

    def get_tool_for_command(self, argv: List[str]) -> Optional[dict]:
        match = self.resolve_command(argv)
        return match["tool"] if match else None

    def resolve_command(self, argv: List[str]) -> Optional[dict]:
        if not argv:
            return None

        best_match = None
        best_score = -1

        for tool in self.tools.values():
            cli = tool.get("cli", {})
            candidates = [cli]
            fallback = cli.get("fallback")
            if isinstance(fallback, dict):
                candidates.append(fallback)

            for candidate in candidates:
                template = candidate.get("argv", [])
                match = self._match_command_template(template, argv)
                if match and match["score"] > best_score:
                    best_match = {
                        "tool": tool,
                        "capability": tool.get("capability"),
                        "parameters": match["parameters"],
                        "score": match["score"],
                        "matched_argv": list(argv),
                    }
                    best_score = match["score"]

        return best_match

    def render_command(self, capability: str, parameters: dict) -> Optional[List[str]]:
        tool = self.get_tool(capability)
        if not tool:
            return None

        parameters = self.with_parameter_defaults(capability, parameters)

        cli = tool.get("cli", {})
        argv_template = cli.get("argv", [])

        argv = []
        for item in argv_template:
            if isinstance(item, str):
                rendered = self._render_template(item, parameters)
                if rendered:
                    argv.append(rendered)
            elif isinstance(item, dict):
                condition = item.get("when", "")
                if self._evaluate_condition(condition, parameters):
                    value = item.get("value", "")
                    rendered = self._render_template(value, parameters)
                    if rendered:
                        argv.append(rendered)

        return argv if argv else None

    def with_parameter_defaults(
        self, capability: str, parameters: Optional[dict]
    ) -> Dict[str, Any]:
        tool = self.get_tool(capability)
        merged = dict(parameters or {})
        if not tool:
            return merged

        properties = tool.get("parameters", {}).get("properties", {})
        for name, schema in properties.items():
            if name not in merged and "default" in schema:
                merged[name] = schema["default"]
        return merged

    def _render_template(self, template: str, parameters: dict) -> Optional[str]:
        result = template
        for key, value in parameters.items():
            placeholder = f"${{{key}}}"
            if placeholder in result:
                result = result.replace(placeholder, str(value))

        if "${" in result:
            return None

        return result

    def _match_command_template(
        self, template: List[Any], argv: List[str]
    ) -> Optional[dict]:
        if not template or not argv:
            return None

        parameters: Dict[str, Any] = {}
        arg_index = 0
        score = 0

        for item in template:
            if isinstance(item, dict):
                continue

            if arg_index >= len(argv):
                return None

            token = argv[arg_index]
            if not isinstance(item, str):
                return None

            matched, extracted, token_score = self._match_template_token(item, token)
            if not matched:
                return None

            parameters.update(extracted)
            score += token_score
            arg_index += 1

        if arg_index != len(argv):
            return None

        return {"parameters": parameters, "score": score}

    def _match_template_token(
        self, template: str, token: str
    ) -> tuple[bool, Dict[str, Any], int]:
        placeholders = re.findall(r"\$\{([^}]+)\}", template)
        if not placeholders:
            return template == token, {}, 3 if template == token else 0

        escaped = re.escape(template)
        for name in placeholders:
            escaped = escaped.replace(re.escape(f"${{{name}}}"), rf"(?P<{name}>.+)")

        match = re.fullmatch(escaped, token)
        if not match:
            return False, {}, 0

        extracted: Dict[str, Any] = {}
        for name, value in match.groupdict().items():
            extracted[name] = self._coerce_scalar(value)

        return True, extracted, 2

    def _coerce_scalar(self, value: str) -> Any:
        lowered = value.lower()
        if lowered in {"true", "false"}:
            return lowered == "true"
        if re.fullmatch(r"-?\d+", value):
            try:
                return int(value)
            except ValueError:
                return value
        return value

    def _evaluate_condition(self, condition: str, parameters: dict) -> bool:
        if not condition:
            return True

        try:
            rendered_condition = condition
            for key, value in parameters.items():
                rendered_condition = rendered_condition.replace(
                    f"${{{key}}}", str(value)
                )

            parts = rendered_condition.split("!=")
            if len(parts) == 2:
                key = parts[0].strip()
                expected = parts[1].strip().strip("'\"")
                actual = key.strip("'\"")
                return str(actual) != expected

            parts = rendered_condition.split("==")
            if len(parts) == 2:
                key = parts[0].strip()
                expected = parts[1].strip().strip("'\"")
                actual = key.strip("'\"")
                return str(actual) == expected

            if rendered_condition.startswith("!"):
                return not self._coerce_bool(rendered_condition[1:].strip())

            return self._coerce_bool(rendered_condition)
        except Exception:
            return True

    def _coerce_bool(self, value: Any) -> bool:
        if isinstance(value, bool):
            return value
        lowered = str(value).strip().lower()
        if lowered in {"", "false", "0", "none", "null"}:
            return False
        return True

    def get_risk_level(self, capability: str) -> str:
        tool = self.get_tool(capability)
        if not tool:
            return "L0"

        governance = tool.get("governance", {})
        return governance.get("risk_level", "L0")

    def get_tags(self, capability: str) -> List[str]:
        tool = self.get_tool(capability)
        if not tool:
            return []

        governance = tool.get("governance", {})
        return governance.get("tags", [])

    def needs_approval(self, capability: str) -> bool:
        tool = self.get_tool(capability)
        if not tool:
            return False

        governance = tool.get("governance", {})
        return governance.get("needs_approval", False)
