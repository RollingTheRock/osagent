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

    def match_intent(self, text: str) -> Optional[dict]:
        text_lower = text.lower().strip()

        best_match = None
        best_score = 0.0
        threshold = 0.3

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

    def get_tool_for_command(self, argv: List[str]) -> Optional[dict]:
        if not argv:
            return None

        cmd = argv[0]

        for capability, tool in self.tools.items():
            cli = tool.get("cli", {})
            requires = cli.get("requires", [])

            if cmd in requires:
                return tool

            argv_def = cli.get("argv", [])
            for item in argv_def:
                if isinstance(item, str) and item == cmd:
                    return tool

        return None

    def render_command(self, capability: str, parameters: dict) -> Optional[List[str]]:
        tool = self.get_tool(capability)
        if not tool:
            return None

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

    def _render_template(self, template: str, parameters: dict) -> Optional[str]:
        result = template
        for key, value in parameters.items():
            placeholder = f"${{{key}}}"
            if placeholder in result:
                result = result.replace(placeholder, str(value))

        if "${" in result:
            return None

        return result

    def _evaluate_condition(self, condition: str, parameters: dict) -> bool:
        if not condition:
            return True

        try:
            parts = condition.split("!=")
            if len(parts) == 2:
                key = parts[0].strip()
                expected = parts[1].strip().strip("'\"")
                actual = parameters.get(key, "")
                return str(actual) != expected

            parts = condition.split("==")
            if len(parts) == 2:
                key = parts[0].strip()
                expected = parts[1].strip().strip("'\"")
                actual = parameters.get(key, "")
                return str(actual) == expected

            return bool(condition)
        except:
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
