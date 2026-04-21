package osagent.risk.dry_run
import rego.v1
import data.osagent.risk.helpers

default force := false

# 破坏性 + 多机，自动强制 dry-run
force if {
    helpers.has_tag("destructive")
    helpers.host_count > 1
    not input.dry_run
}

# prod 环境所有 destructive 操作强制
force if {
    helpers.is_prod
    helpers.has_tag("destructive")
    not input.dry_run
}

# 工具注册表 policy_hints 声明
force if {
    input.policy_hints.force_dry_run_in_prod == true
    helpers.is_prod
    not input.dry_run
}

tags contains "policy:dry_run.destructive_multi_host" if {
    helpers.has_tag("destructive")
    helpers.host_count > 1
}
tags contains "policy:dry_run.prod_destructive" if {
    helpers.is_prod
    helpers.has_tag("destructive")
}
