# ADR-007 Implementation Blueprint

## Purpose

This blueprint translates `adr--007.md` into an executable migration plan.

Goal:

> Move osagent from a request-first intent router into a session-first, message-part, conversational copilot runtime, while preserving policy-first, capability-first, and TUI-first constraints.

---

## 1. Non-Negotiable Scope

This blueprint covers only the P0/P1 work required to make ADR-007 real.

It does **not** attempt to finish every future ADR.

### In Scope
- session/message/part runtime skeleton
- assistant turn loop
- tool result feedback
- task/sub-session primitive
- question/clarification primitive
- TUI transcript migration path

### Out of Scope (for now)
- full DB persistence
- full SSE/WebSocket transport
- complete audit redesign
- full provider swap / multi-backend rationalization

---

## 2. Migration Principles

1. **Do not break existing deterministic capability execution.**  
2. **New runtime wraps old tool paths before replacing them.**  
3. **TUI can temporarily render hybrid block + part model during transition.**  
4. **Approval/policy must remain enforceable at every step.**  
5. **Task/sub-session starts read-only and heavily constrained.**

---

## 3. Target Runtime Modules

## 3.1 New Modules to Introduce

### `session_store.py`
Responsibilities:
- create/get/update session
- track current status
- track pending approval/question IDs
- track summary message id

### `message_store.py`
Responsibilities:
- append message
- append part
- update last part during stream
- list session transcript

### `parts.py`
Responsibilities:
- define message part schema
- validate part types
- support serialization/deserialization

### `assistant_loop.py`
Responsibilities:
- run the assistant turn loop
- call provider/LLM
- stream parts
- collect tool calls
- resume after tool/question/approval

### `task_runner.py`
Responsibilities:
- spawn/read child sessions
- restrict task tools
- return summarized result back to parent session

### `question_manager.py`
Responsibilities:
- create clarification request
- resume session on answer

---

## 3.2 Existing Files to Refactor

### `services/core/src/osagent_core/orchestrator.py`
Current role:
- too many responsibilities

Future role:
- thin coordinator / compatibility adapter
- forward old `/intent` and `/preview` paths into assistant loop

### `services/core/src/osagent_core/llm_client.py`
Current role:
- single-shot classifier + simple chat fallback

Future role:
- provider wrapper for assistant loop
- structured tool-call / plan / chat part generation

### `services/core/src/osagent_core/main.py`
Current role:
- stateless HTTP request entrypoints

Future role:
- session-aware endpoints
- preview / execute / reply / approve / answer-question API surface

### `cmd/tui/main.go`
Current role:
- hybrid console + rail + output blocks

Future role:
- hybrid transcript renderer first
- then part-driven transcript renderer

---

## 4. Phase Plan

## Phase 0 — Compatibility Envelope

### Goal
Introduce the new abstractions without breaking existing routes.

### Deliverables
- `parts.py`
- `session_store.py` (in-memory first)
- `message_store.py` (in-memory first)
- `Session`, `Message`, `Part` data model
- compatibility wrappers inside `orchestrator.py`

### Acceptance
- existing `/intent` and `/intent/preview` still work
- new session/message objects are created internally

---

## Phase 1 — Assistant Turn Loop

### Goal
Stop treating tool execution as terminal behavior.

### Deliverables
- `assistant_loop.py`
- loop shape:
  - append user message
  - call LLM/provider
  - receive text/reasoning/tool_call parts
  - execute tool calls
  - append tool_result parts
  - continue until finish

### Acceptance
- tool execution results are fed back into the next assistant iteration
- conversational answers can finish without tool use
- no “No tool matched” hard error for ordinary analytical questions

---

## Phase 2 — Conversational Copilot Layer

### Goal
Establish chat mode as a first-class runtime behavior.

### Deliverables
- `chat` as a formal assistant turn outcome, not a side fallback
- assistant replies stored as `text` parts
- TUI renders `assistant` transcript blocks from message parts

### Acceptance
- fuzzy questions produce useful assistant replies
- execution-oriented asks still route to tools deterministically

---

## Phase 3 — Multi-Step Planning Foundation

### Goal
Replace ad-hoc hardcoded intent composition with reusable plan representation.

### Deliverables
- `PlanStep` / `Plan`
- fields:
  - `id`
  - `capability`
  - `parameters`
  - `depends_on`
  - `condition`
  - `approval_mode`
  - `expected_output`
- assistant loop can emit `plan` and `todo` parts
- old deterministic workflows adapted into the new `Plan` form

### Acceptance
- current diagnostic workflow uses `Plan`, not ad-hoc step list
- planner can represent at least one conditional or optional branch

---

## Phase 4 — Task / Sub-session Primitive

### Goal
Handle fuzzy/complex asks without bloating the parent session.

### Deliverables
- `task_runner.py`
- child session creation
- read-only task toolset
- task summary returned as tool_result/text back to parent

### Acceptance
- at least one complex ask can spawn a child task session
- child task cannot execute destructive tools

---

## Phase 5 — Question / Clarification Primitive

### Goal
Make ambiguity a first-class interaction, not an error path.

### Deliverables
- `question` part
- pending question state in session
- `/session/{id}/answer` style endpoint
- TUI inline question renderer

### Acceptance
- ambiguous request can produce question instead of wrong execution
- session resumes correctly after answer

---

## Phase 6 — TUI Transcript Migration

### Goal
Move UI from block-driven output toward transcript-driven rendering.

### Deliverables
- transcript renderer for:
  - `text`
  - `reasoning`
  - `tool_call`
  - `tool_result`
  - `question`
  - `approval`
  - `finish`
- rail becomes session-state subscriber
- output panel remains for legacy exec blocks during migration

### Acceptance
- one full assistant turn renders as a transcript of parts
- reasoning is collapsible
- approval/question remain inline above prompt

---

## 5. API Evolution Plan

## Phase 0/1 Transitional Endpoints

Keep:
- `/intent`
- `/intent/preview`
- `/execute`
- `/command/preview`
- `/command/execute`

Add:
- `/session/start`
- `/session/{id}/turn`
- `/session/{id}/approve`
- `/session/{id}/answer`
- `/session/{id}/messages`

Compatibility rule:

> legacy endpoints internally create/use a short-lived session until the TUI is migrated.

---

## 6. Data Model Sketch

## 6.1 Part Schema

```json
{
  "type": "text|reasoning|plan|todo|tool_call|tool_result|question|approval|finish",
  "data": {}
}
```

## 6.2 Tool Call Part

```json
{
  "type": "tool_call",
  "data": {
    "capability": "query_ports",
    "parameters": {},
    "status": "pending|running|completed|error"
  }
}
```

## 6.3 Question Part

```json
{
  "type": "question",
  "data": {
    "header": "Need clarification",
    "question": "Diagnosis only or diagnosis + remediation?",
    "options": ["Diagnosis only", "Diagnosis + remediation"]
  }
}
```

---

## 7. Migration Order (Concrete)

1. Add `parts.py`, `session_store.py`, `message_store.py`  
2. Refactor orchestrator to create session/message even for old routes  
3. Add `assistant_loop.py` and feed tool results back into the loop  
4. Add transcript-aware `chat` response handling in TUI  
5. Refactor deterministic workflows into `Plan`  
6. Add `task_runner.py` for read-only sub-session search  
7. Add `question` primitive  
8. Migrate TUI main console from block-driven to part-driven transcript  

This order minimizes breakage while progressively moving authority from ad-hoc request handlers into the runtime.

---

## 8. Validation Matrix

### Must Pass
- fuzzy analytical question → `chat` reply
- multi-step diagnostic question → `plan` + workflow execution
- destructive request → `approval` / `danger` part, no silent execution
- long-running tool output → bounded transcript rendering
- clarification-required request → `question` part + successful resume

### Regression Guards
- old direct commands still work
- existing dangerous command path still requires approval
- TUI main console remains usable as REPL

---

## 9. Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Runtime rewrite breaks existing endpoints | High | keep compatibility adapter in orchestrator |
| Session model balloons scope | High | start with in-memory session store |
| TUI transcript migration destabilizes console UX | Medium | keep hybrid block + transcript path during transition |
| LLM overuse weakens determinism | High | preserve capability registry + policy gate as hard boundary |
| Task/sub-session causes uncontrolled autonomy | High | restrict task toolset to read-only tools |

---

## 10. Completion Definition

ADR-007 is considered materially implemented only when all of the following are true:

1. session/message/part objects exist and are used in the main copilot path  
2. assistant loop can continue after tool results  
3. conversational questions no longer error or force tool routing  
4. at least one multi-step task uses formal `Plan` representation  
5. one clarification flow uses `question` part and resumes cleanly  
6. TUI can render a mixed transcript of text/tool/approval/question parts  

Until then, the system should be considered **hybrid transitional architecture**, not final ADR-007 completion.
