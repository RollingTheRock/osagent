package osagent.risk.llm
import rego.v1

default needs_review := false

# 一期恒为 false
# 预埋：将来用于"OPA 规则无法判断语义"的场景
