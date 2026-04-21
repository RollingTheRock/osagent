package osagent.risk
import rego.v1

# ── 聚合 deny ──
deny_reasons := [msg | some msg in data.osagent.risk.blacklist.deny]

# ── 三态决策 ──
default decision := "allow"

decision := "deny" if {
    count(deny_reasons) > 0
}

decision := "needs_approval" if {
    count(deny_reasons) == 0
    data.osagent.risk.approval.required
}

# ── 有效风险级 ──
default effective_risk_level := "L0"

effective_risk_level := input.risk_level if {
    not data.osagent.risk.approval.escalate_to_l2
}

effective_risk_level := "L2" if {
    input.risk_level == "L1"
    data.osagent.risk.approval.escalate_to_l2
}

# ── execution_mode ──
default execution_mode := "concurrent"
execution_mode := data.osagent.risk.concurrency.mode

# ── required_dry_run ──
default required_dry_run := false
required_dry_run := true if {
    data.osagent.risk.dry_run.force
}

# ── audit_tags 聚合 ──
audit_tags := {tag |
    some tag in data.osagent.risk.blacklist.tags
} | {tag |
    some tag in data.osagent.risk.approval.tags
} | {tag |
    some tag in data.osagent.risk.concurrency.tags
} | {tag |
    some tag in data.osagent.risk.dry_run.tags
}
