package osagent.risk.approval
import rego.v1
import data.osagent.risk.helpers

default required := false
default escalate_to_l2 := false

# L2 全部需要审批
required if { input.risk_level == "L2" }

# L1 碰敏感路径升级到需要审批
required if {
    input.risk_level == "L1"
    input.parameters.path
    some prefix in ["/etc", "/var/lib", "/home"]
    helpers.is_under(input.parameters.path, prefix)
}

escalate_to_l2 if {
    input.risk_level == "L1"
    input.parameters.path
    some prefix in ["/etc", "/var/lib"]
    helpers.is_under(input.parameters.path, prefix)
}

# 破坏性 tag + 多机 + 非 dry-run
required if {
    helpers.has_tag("destructive")
    not input.dry_run
    helpers.host_count > 1
}

# 生产环境的任何 L1+ 操作
required if {
    helpers.is_prod
    input.risk_level != "L0"
}

tags contains "policy:approval.l2_auto" if { input.risk_level == "L2" }
tags contains "policy:approval.sensitive_path" if {
    input.parameters.path
    some prefix in ["/etc", "/var/lib", "/home"]
    helpers.is_under(input.parameters.path, prefix)
}
tags contains "policy:approval.prod_l1_plus" if {
    helpers.is_prod
    input.risk_level != "L0"
}
