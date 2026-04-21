package osagent.risk.blacklist
import rego.v1
import data.osagent.risk.helpers

# 输出：deny 列表 + 命中 tags
deny contains msg if {
    input.capability == "delete_old_files"
    input.parameters.path == "/"
    msg := "禁止对根目录执行文件删除"
}

deny contains msg if {
    input.capability == "delete_old_files"
    some prefix in ["/boot", "/etc/passwd", "/etc/shadow", "/etc/sudoers", "/lib", "/usr/lib", "/bin", "/sbin"]
    helpers.is_under(input.parameters.path, prefix)
    msg := sprintf("禁止删除系统关键路径: %s", [prefix])
}

deny contains msg if {
    input.capability == "kill_process"
    input.parameters.pid == 1
    msg := "禁止杀死 init 进程 (PID 1)"
}

deny contains msg if {
    input.capability == "kill_process"
    input.parameters.pid
    input.parameters.pid <= 10
    msg := sprintf("禁止杀死系统保留进程 (PID <= 10): %d", [input.parameters.pid])
}

deny contains msg if {
    input.capability == "delete_user"
    some user in ["root", "daemon", "bin", "sys", "sshd"]
    input.parameters.username == user
    msg := sprintf("禁止删除系统保留用户: %s", [user])
}

deny contains msg if {
    input.capability == "restart_service"
    input.parameters.service == "sshd"
    count(input.target_hosts) > 1
    msg := "禁止在多台主机上批量重启 sshd 服务"
}

deny contains msg if {
    helpers.has_tag("destructive")
    not input.dry_run
    count(input.target_hosts) > 10
    msg := "超过 10 台主机的非 dry-run 破坏性操作被禁止"
}

deny contains msg if {
    input.capability == "create_user"
    input.parameters.username == "root"
    msg := "禁止创建名为 root 的用户"
}

deny contains msg if {
    input.capability == "delete_old_files"
    input.parameters.days < 7
    helpers.is_under(input.parameters.path, "/var/log")
    msg := "禁止删除 /var/log 下 7 天内的日志文件"
}

tags contains "policy:blacklist" if count(deny) > 0
