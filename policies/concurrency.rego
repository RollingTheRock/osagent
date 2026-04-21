package osagent.risk.concurrency
import rego.v1

default mode := "concurrent"
mode := "sequential" if { input.risk_level == "L2" }
mode := "sequential" if {
    input.risk_level == "L1"
    input.tags[_] == "destructive"
}

tags contains "policy:concurrency.l2_sequential" if { mode == "sequential" }
