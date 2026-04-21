package osagent.risk.helpers
import rego.v1

is_under(path, prefix) if {
    startswith(path, prefix)
}

has_tag(t) if {
    input.tags[_] == t
}

is_prod if {
    input.environment_context.env_tag == "prod"
}

host_count := count(input.target_hosts)
