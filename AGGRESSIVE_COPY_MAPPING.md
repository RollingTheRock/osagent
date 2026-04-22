# Aggressive Copy Mapping: ttyd × OxideTerm × XPipe

This document is intentionally unapologetic. The goal is not to “take inspiration” from OxideTerm and XPipe. The goal is to assemble a stronger hybrid system for ttyd/osagent that preserves our ADR philosophy while aggressively copying mature substrate and modeling patterns.

## Product Target

Build **a policy-first operator cockpit** with:

- **OxideTerm's substrate rigor**: node-first routing, connection/session/resource lifecycle discipline, split control/data planes, explicit invariants.
- **XPipe's resource model**: provider-backed resources, reusable sessions, capability-typed stores instead of flat tool lists.
- **ttyd's philosophical advantage**: human-first approvals, capability-first execution, CLI-backed governance, TUI-first duty workflow.

## Non-Negotiable ttyd Principles

Source anchors:

- `adr--001.md`: semantic-first, boundary-first, state-first, CLI-first.
- `adr--004.md`: TUI console is the primary stage, not chat.
- `adr--005.md`: SSH reuse, host-pinned workers, structured environment awareness.
- `adr--006.md`: copilot runtime with approvals, todos, running state.
- `adr--007.md`: session/message/part runtime as the long-term execution backbone.

These cannot be diluted by copying:

1. **Human-first**: approval and veto remain first-class.
2. **Policy-first**: governance is not a UI feature; it is a hard runtime barrier.
3. **Capability-first**: tools remain constrained by explicit capability contracts.
4. **TUI-first**: the product is an operator console, not a generic smart terminal.

## What We Copy First

### Copy Tier 1 — OxideTerm substrate

| External pattern | Source file(s) | Why it matters | ttyd target |
|---|---|---|---|
| Node-first routing | `oxideterm/src-tauri/src/router/mod.rs` | Frontend stops guessing transport/session details and addresses stable node IDs | `services/core/src/osagent_core/node_registry.py`, `/nodes/*` API |
| Shared connection registry | `oxideterm/src-tauri/src/ssh/connection_registry.rs` | Terminal, file, forward, and service actions must share one underlying connection lifecycle | future `ConnectionRegistry` beneath node registry |
| Dual control/data plane | `oxideterm/src-tauri/src/bridge/protocol.rs` | Chat/session metadata and high-volume stream data should not share the same abstraction | `internal/protocol/uds.go` split toward control structs + stream frames |
| Hard runtime invariants | `oxideterm/docs/reference/SYSTEM_INVARIANTS.md` | Prevent drift and accidental architectural backsliding | future `RUNTIME_INVARIANTS.md` / ADR addendum |
| Lazy state + managed stores | `oxideterm/src-tauri/src/state/lazy_state.rs` | Avoid hand-maintained UI shadows of backend truth | TUI should consume runtime snapshots, not infer them |

### Copy Tier 2 — XPipe modeling

| External pattern | Source file(s) | Why it matters | ttyd target |
|---|---|---|---|
| Resource-centric store model | `xpipe/app/src/main/java/io/xpipe/app/ext/DataStore.java` | Stop treating the world as a pile of commands; model hosts, services, files, terminals as typed resources | node/resource snapshot model |
| Provider-backed behavior | `xpipe/app/src/main/java/io/xpipe/app/ext/DataStoreProvider.java` | Separate resource identity from behavior and UI affordances | capability/provider taxonomy layered on top of tools |
| Session-bearing resources | `xpipe/app/src/main/java/io/xpipe/app/ext/SingletonSessionStore.java`, `ShellStore.java`, `ShellSession.java` | Resource sessions and copilot sessions are different lifecycles and should stay distinct | future `ResourceSession` vs `ConversationSession` split |
| Extension/process seam | `xpipe/app/src/main/java/io/xpipe/app/ext/ProcessControlProvider.java`, `AppExtensionManager.java` | Enables provider replacement and ecosystem growth without collapsing the core | execution adapters behind capability specs |
| Localhost beacon API | `xpipe/app/src/main/java/io/xpipe/app/beacon/AppBeaconServer.java`, `beacon/.../BeaconInterface.java` | Clean external automation entrypoint on top of internal runtime | future localhost API / MCP facade |

## What We Explicitly Do Not Copy

### Do not copy OxideTerm's product identity

- Do **not** turn ttyd into a terminal replacement.
- Do **not** optimize first for plugin breadth or desktop niceties.
- Do **not** allow streaming IO design to erase approval and policy semantics.

### Do not copy XPipe's product identity

- Do **not** turn ttyd into a connection hub first.
- Do **not** make GUI-oriented resource browsing the center of the experience.
- Do **not** let the provider model obscure the operator workflow.

## Direct Module Mapping

### A. Runtime substrate

| New/changed ttyd module | Role | Copy source |
|---|---|---|
| `services/core/src/osagent_core/node_registry.py` | Stable node, resource, and capability snapshots | OxideTerm NodeRouter + XPipe DataStore worldview |
| `services/core/src/osagent_core/session_store.py` | Conversation session metadata must reference node IDs | ADR-007 + XPipe session lifecycle discipline |
| `services/core/src/osagent_core/main.py` `/nodes` endpoints | Runtime truth surface for TUI/API clients | OxideTerm backend snapshot pattern |
| `internal/protocol/uds.go` node/resource structs | Shared transport model for node/resource snapshots | OxideTerm protocol split, adapted to ttyd |

### B. Next implementation waves

| Wave | ttyd target | External pattern to copy |
|---|---|---|
| Wave 2 | `ConnectionRegistry` under node registry | OxideTerm shared SSH/session handle pooling |
| Wave 2 | provider-backed capability taxonomy | XPipe DataStoreProvider / ProcessControlProvider |
| Wave 3 | resource sessions: terminal/file/service watch/forward | XPipe `SingletonSessionStore` + OxideTerm lifecycle invariants |
| Wave 3 | split control plane vs stream plane | OxideTerm bridge protocol |
| Wave 4 | TUI rails backed by runtime snapshots | OxideTerm snapshot-driven UI with ttyd operator UX |

## Copy Strategy by Layer

### 1. Host/Node layer

Current ttyd state:

- hosts exist as request parameters only.
- sessions track `target_hosts` but not stable runtime node IDs.

Target:

- Every host becomes a stable **node**.
- Nodes expose typed **resources** (`terminal`, `service`, `logs`, `files`, `network`, `packages`, `copilot_session`).
- Capability bindings are attached to nodes instead of inferred ad hoc per turn.

### 2. Capability layer

Current ttyd state:

- YAML tools are primary units.

Target:

- YAML tools remain execution adapters.
- Above them, define **providers** and **resource families**.
- Example:
  - `ServiceProvider` → `check_service_status`, `restart_service`, `deploy_service`, `rollback_service`
  - `NetworkProvider` → `query_ports`, `query_routes`, `query_dns_lookup`, `query_firewall_status`

### 3. Session layer

Current ttyd state:

- `SessionStore` and `MessageStore` exist, but session state is mostly in-memory turn bookkeeping.

Target:

- `ConversationSession` remains the ADR-007 agent thread.
- Add resource-facing session semantics for terminal/file/service watch flows.
- Node IDs become the join key between conversation state and resource state.

### 4. TUI layer

Current ttyd state:

- TUI already has rails, overlays, todo, running state, and draft concepts.

Target:

- TUI should stop pretending and start consuming `/nodes`, `/sessions/{id}`, and resource snapshots.
- The right-side rail becomes runtime truth, not a UI-local summary.

## Honest Assessment

If we only add features, ttyd becomes a weaker OxideTerm plus a smaller XPipe.

If we copy this way instead:

1. OxideTerm for lifecycle rigor,
2. XPipe for world modeling,
3. ttyd for governance and operator workflow,

then ttyd can become a genuinely distinct product: **an agent-native operations console with stronger control semantics than either upstream inspiration**.

## Immediate Implementation Commitments

This repo change starts that transition with:

1. a first-class node/resource registry,
2. session-to-node linkage,
3. `/nodes` API exposure,
4. protocol structs for node/resource snapshots.

That is not the whole rewrite. It is the correct first vertebra.
