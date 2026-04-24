# 4.4 设计说明文档

文档版本：v2.0  
更新日期：2026-04-24  
对应仓库：`ttyd-voice`

## 0. 文档目的

本版本不再把 ADR 当作唯一“现状描述”，而是采用以下规则：

1. 以当前代码实现为准，描述正在运行的架构。
2. ADR 作为决策审计链，解释为什么这样设计。
3. 重点回答三个核心问题：
   - 为什么我们坚持“后端独立 + CLI 优先”。
   - 为什么前端可以多形态编排而不破坏控制权。
   - TUI worker 架构的收益、代价与边界是什么。

---

## 1. 当前架构立场（核心结论）

### 1.1 后端独立是第一原则

我们维护一个共享 Agent 后端（`services/core` + `cmd/policy` + `cmd/exec`），前端只做编排与体验层，不持有最终执行权。

这意味着：

- 执行、安全、审计语义统一在后端。
- GUI、TUI、CLI 可以并行演进，不互相绑死。
- 任意新前端只要遵守同一 API/策略契约即可接入。

### 1.2 CLI/TUI 优先是控制权原则

系统不是“只有 GUI 才能操作”的产品形态。  
TUI 可独立运行，CLI 风格命令仍是第一入口，GUI 只是增强可视化管理和编排效率。

### 1.3 前端可自由编排但不越权

前端可以做：

- 流式展示、计划可视化、审批交互、节点批量选择。
- 全局任务（Global Task）和守护计划（Guardian Plan）编排。

但前端不做：

- 绕过后端策略直接执行高危操作。
- 自定义本地安全判定替代 OPA/Policy。

---

## 2. 分层与职责（按真实实现）

### 2.1 后端控制平面

- `services/core/src/osagent_core/main.py`
  - 暴露统一 API：`/intent*`、`/command/*`、`/global-agent/*`、`/guardian-agent/*`。
  - 启动时连接 policy/exec socket，并初始化 orchestrator/agent_loop。
- `services/core/src/osagent_core/agent_loop.py`
  - 真实意图处理主环：上下文、推理、危险拦截、policy 校验、执行回传。
  - 含并发限流（plan/exec semaphore）与降级策略（LLM 不可用时本地推理）。
- `services/core/src/osagent_core/orchestrator.py`
  - capability 路由、preview/execute、policy 前置检查、todo/running/stream_parts 结构化回传。

### 2.2 安全与执行平面

- `cmd/policy`（OPA）负责 `allow / deny / needs_approval`。
- `cmd/exec` 负责多主机命令下发与结果聚合。
- `services/core` 只下达受控执行请求，不直接放弃策略边界。

### 2.3 前端编排平面（Client）

- `apps/client/src/components/globalAgent/GlobalAgentPanel.tsx`
  - 节点选择、命令意图入口、全局任务/守护计划编排、事件轮询可视化。
  - `streamIntent` 失败时自动降级到 `executeIntent`，保证连续性。
- `apps/client/src/osagent/api.ts`
  - 封装统一调用契约，保持前端对后端协议一致访问。

---

## 3. “客户端编排 + 独立 TUI worker”设计

这是当前实现最关键的架构创新点。

### 3.1 Worker 启动模型

- Hub 中针对某 host 打开 `osagent_tui` tab：  
  `apps/client/src/components/hub/ConnectionHubList.tsx`
- `AppLayout` 为每个 `osagent_tui` tab 注入启动命令：  
  `go run ./cmd/tui -default-host <host>`  
  见 `apps/client/src/components/layout/AppLayout.tsx`
- `EmbeddedTuiTerminal` 创建本地 PTY，会话内写入 boot command 自动拉起 TUI：  
  `apps/client/src/osagent/EmbeddedTuiTerminal.tsx`

### 3.2 Worker 隔离语义

每个 TUI tab 对应一个独立 PTY session（本地 worker）：

- 生命周期独立：创建、写入、resize、关闭分离。
- 故障隔离：单个 worker 异常不影响其他 tab。
- host 上下文隔离：`appStore` 对 `osagent_tui` 按 `defaultHost` 去重。

相关实现：

- `apps/client/src/store/appStore.ts`
- `apps/client/src-tauri/src/commands/local.rs`
- `apps/client/src-tauri/src/local/registry.rs`
- `apps/client/src-tauri/src/local/session.rs`

### 3.3 Detached/Attach 能力（可恢复 worker）

Tauri local terminal registry 支持后台会话：

- detach 后 PTY 保活、滚动缓存保留、TTL 回收。
- attach 可回放最近输出并恢复事件转发。

这让 worker 模型不仅能“开很多”，还能“临时收起再恢复”。

### 3.4 为什么这不是“GUI 替代 TUI”

我们的实现是：GUI 管理并编排 TUI worker，而不是吞掉 TUI。  
TUI 自身仍是一等控制面，只是被 GUI 以更可视化方式托管。

---

## 4. TUI/CLI 主权保证（独立运行能力）

### 4.1 TUI 可独立运行

`cmd/tui/main.go` 提供：

- `-default-host` 启动参数。
- `@host cmd` 与默认 host 命令执行。
- `> intent`、审批交互、dry-run、mode/auto 等本地控制语义。

即使不通过 client 内嵌，也可以直接从终端运行 TUI。

### 4.2 统一后端契约

TUI 直接请求 core API（`127.0.0.1:18080`）：

- `/command/preview`
- `/command/execute`
- `/intent`
- `/intent/preview/stream`

因此 GUI 与 TUI 并非两套后端，而是同一后端接口的两种操控界面。

---

## 5. 关键运行链路（当前实现）

### 5.1 意图执行链（GUI/TUI 通用）

```mermaid
sequenceDiagram
    participant UI as GUI or TUI
    participant Core as services/core
    participant Policy as cmd/policy
    participant Exec as cmd/exec
    participant Hosts as Target Hosts

    UI->>Core: /intent or /command/*
    Core->>Policy: evaluate_policy
    Policy-->>Core: allow/deny/needs_approval
    alt needs_approval
      Core-->>UI: approval_request + danger_tags
      UI->>Core: resubmit with acknowledgement
    end
    Core->>Exec: execute_command(request)
    Exec->>Hosts: fan-out
    Hosts-->>Exec: stdout/stderr/exit
    Exec-->>Core: per-host results
    Core-->>UI: stream_parts + summary + audit fields
```

### 5.2 Global Task 链（前端编排增强）

```mermaid
flowchart LR
    A[GlobalAgentPanel] --> B[/global-agent/plan]
    A --> C[/global-agent/tasks/{id}/run]
    C --> D[GlobalOrchestrator]
    D --> E[Orchestrator.execute_direct]
    E --> F[Policy + Exec]
    A --> G[/global-agent/tasks/{id}/events]
    G --> A
```

### 5.3 Guardian Plan 链（长期监控编排）

- 前端创建守护计划并自动轮询事件。
- 后端 `GuardianOrchestrator` 维护子 agent 状态、事件、incident 生命周期。
- 保持“编排在前端可见，执行在后端可审计”的边界。

---

## 6. 各项能力实现进度与深度说明

### 6.1 评估口径

为避免“已实现/未实现”过于粗糙，本节按两个维度评估：

- 进度等级（P）  
  - `P0`：设计中或样例实现  
  - `P1`：可运行但场景受限  
  - `P2`：生产可用，具备治理机制  
  - `P3`：生产稳定，含观测、降级与恢复能力
- 深度等级（D）  
  - `D1`：单路径功能  
  - `D2`：包含安全或状态语义  
  - `D3`：具备审计、降级或恢复能力  
  - `D4`：跨前端统一语义、可演进

### 6.2 能力矩阵（当前代码基线）

| 能力域 | 进度 | 深度 | 现状摘要 | 关键实现证据 |
|---|---|---|---|---|
| 共享后端控制中心 | P3 | D4 | GUI/TUI/CLI 复用同一后端契约，前端不持有执行权 | `services/core/src/osagent_core/main.py` |
| 意图处理主环（/intent） | P2 | D3 | `agent_loop` 负责上下文、推理、危险拦截、策略校验、执行回传 | `services/core/src/osagent_core/agent_loop.py` |
| 策略门禁与审批 | P3 | D3 | `allow/deny/needs_approval` 贯穿 preview 与 execute，危险标签可追踪 | `orchestrator.py` + `agent_loop.py` |
| 多主机执行编排 | P2 | D3 | 通过 `exec_request` 下发多主机命令，按 host 回传结果 | `orchestrator.py` + `cmd/exec` |
| 流式交互与降级 | P2 | D3 | 前端优先 stream，失败自动 fallback 普通执行 | `apps/client/src/osagent/api.ts` + `GlobalAgentPanel.tsx` |
| Global Task 工作流 | P2 | D3 | 计划、运行、审批、事件流与状态轮询完整闭环 | `global_orchestrator.py` |
| Guardian 长跑守护计划 | P2 | D3 | 子 agent 状态机 + incident 生命周期 + coordinator 汇总 | `guardian_orchestrator.py` |
| TUI 独立运行能力 | P3 | D4 | `-default-host`、`@host`、`> intent`、审批交互可独立使用 | `cmd/tui/main.go` |
| Client 嵌入 TUI worker | P2 | D3 | 每 tab 独立 PTY worker，按 host 隔离，支持后台 detach/attach | `EmbeddedTuiTerminal.tsx` + `src-tauri/local/*` |
| 会话后台恢复能力 | P2 | D3 | detached 会话 TTL、buffer replay、reattach 事件重建 | `local/registry.rs` + `local/session.rs` |
| 审计链可追踪性 | P2 | D2 | 任务/计划事件存在，含 event_id 与状态变化轨迹 | `global_orchestrator.py` + `guardian_orchestrator.py` |

### 6.3 深度说明（重点）

1. 后端独立深度不只是“拆服务”，而是“统一控制语义”。  
同一请求不管来自 GUI 还是 TUI，都会经过同类策略门禁与执行平面，避免前端能力不一致。

2. TUI worker 深度不只是“嵌入终端”，而是“会话化 worker 管理”。  
当前实现具备 PTY 生命周期、后台保活、回放恢复、TTL 回收，这已经超出普通 terminal embed。

3. 全局/守护能力深度体现为“可持续编排”，不是一次性命令执行。  
`GlobalOrchestrator` 与 `GuardianOrchestrator` 都维护任务状态、事件流和可轮询读模型。

4. 仍有可提升空间。  
目前审计字段在不同路径上仍有差异，stream 与 fallback 的字段一致性需要专项契约测试。

---

## 7. 行为设计逻辑、意图解析算法及设计取舍

### 7.1 行为设计逻辑（统一状态机）

当前行为链可抽象为：

```text
Received
  -> ContextLoaded
  -> Reasoned (fast/local/llm)
  -> GuardrailChecked (dangerous pattern + policy)
  -> (Denied | NeedsApproval | Executable)
  -> Executing
  -> Streaming/Finalized
```

关键设计点：

- 危险模式先拦截：`agent_loop` 对高危 pattern 先行阻断，避免误执行。
- 策略判定再执行：不允许前端绕过 policy 直接落地命令。
- 结果强制结构化：通过 `stream_parts` 和 per-host 结果传回 UI，保证可解释性。

### 7.2 意图解析算法（当前实现）

`/intent` 主路径当前走 `agent_loop.process`，核心逻辑是“快速规则 -> LLM -> 本地兜底”。

```text
function process_intent(session, text, hosts):
  context = load_session_context(session)
  reasoning = fast_reason(text)
  if not reasoning:
    reasoning = llm_reason_with_schema(text, context, tools)
  if schema_invalid or llm_unavailable:
    reasoning = local_reason(text)

  if reasoning.is_dangerous:
    return blocked(guardrail)

  if reasoning.strategy == "chat":
    return chat_or_question_parts(reasoning)

  if reasoning.strategy == "command":
    decision = policy_check(custom_command, argv)
    if decision == deny: return denied
    if decision == needs_approval: return approval_request
    return execute_with_limiter(argv, hosts)

  if reasoning.strategy == "steps":
    for step in plan:
      step_result = execute_step(step)
    return aggregated_results
```

算法层面的工程约束：

- 规划并发/执行并发分离限流（plan semaphore 与 exec semaphore）。
- 执行路径支持重试与超时等待（避免执行面抖动放大）。
- 会话上下文最近窗口保留（避免 prompt 无界增长）。

### 7.3 取舍：为什么这样设计

| 设计问题 | 备选 A | 采用方案 | 取舍理由 |
|---|---|---|---|
| 意图入口 | 纯 LLM 决策 | fast/local/llm 混合 | 减少黑盒依赖，保障无模型场景可运行 |
| 安全边界 | 前端自行判断 | 后端 policy 统一判定 | 多前端一致性与可审计性更强 |
| 交互策略 | 单次返回 | stream + final_result | 保证长任务可见性和中间状态解释 |
| 多前端支持 | 各自实现后端 | 共享后端控制面 | 降低语义漂移和维护成本 |
| TUI 定位 | 被 GUI 替代 | 独立运行 + GUI 托管 | 既保留控制权又提升可视化效率 |

### 7.4 失败与降级设计

1. 流式失败降级  
`GlobalAgentPanel` 在 `streamIntent` 失败后，自动回退到 `executeIntent`，保证用户不被中断。

2. LLM 失败降级  
`agent_loop` 中 LLM 解析失败时退回本地规则推理，保证核心操作可继续。

3. 审批阻塞可恢复  
`needs_approval` 以结构化事件返回，前端可继续提交批准动作恢复流程。

4. 会话级恢复  
本地 TUI worker 支持 detach/attach 与 replay，不因 UI 切换而丢失控制上下文。

---

## 8. ADR 决策链（保留与引用）

当前仓库 ADR 均保留在 `ADR/`，建议在完整架构文档中作为“设计审计链”引用，而不是“现状代码替代”。

### 8.1 建议引用关系

- `ADR/adr--001.md`：整体架构基线（为何分层、为何复用 CLI 能力）
- `ADR/adr--002.md`：工具注册与能力契约
- `ADR/adr--003.md`：策略与安全门禁
- `ADR/adr--004.md`：TUI 工作台定位与交互哲学
- `ADR/adr--005.md`：执行平面与并发模型
- `ADR/adr--006.md`：Copilot/runtime 交互增强
- `ADR/adr--007.md` + `ADR/ADR007_IMPLEMENTATION_BLUEPRINT.md`：运行时结构化输出与演进路径

### 8.2 ADR 在本版本文档中的角色

- ADR 负责回答：当时为什么做这个决策。
- 本文负责回答：现在代码如何实现、哪里发生偏移、下一步如何收敛。

---

## 9. 当前技术债与改进建议（基于现状）

1. `osagent_tui` 启动目录目前硬编码（`TUI_WORKDIR`），需要改为可配置，避免环境耦合。  
   位置：`apps/client/src/components/layout/AppLayout.tsx` 与 `apps/client/src/osagent/EmbeddedTuiTerminal.tsx`
2. `apps/client/src/store/globalAgentStore.ts` 当前看起来是历史/实验路径，未成为主编排通道，建议明确归档或整合，避免团队误判入口。
3. 为“stream + fallback”补充契约测试，保证两条路径输出字段一致性（`status`/`stream_parts`/`host results`）。

---

## 10. 可量化指标体系（补全）

### 10.1 指标设计原则

本项目指标体系遵循四条原则：

1. 指标必须能在现有代码路径采集，不依赖主观打分。
2. 指标同时覆盖“控制权、体验、安全、恢复”四类目标。
3. 每个指标必须有明确公式（分子/分母）与统计窗口。
4. 每个指标必须可映射到一个明确 owner（core/client/policy/exec）。

### 10.2 核心指标矩阵（SLO/SLA 候选）

统计窗口默认采用 7 天滚动窗口；如无特别说明，延迟指标取 `p95`。

| 指标ID | 指标名称 | 计算口径（公式） | 采集点 | 目标值 |
|---|---|---|---|---|
| UX-001 | 意图端到端延迟 | `intent_response_ts - intent_request_ts` | `services/core` `/intent*` | `p95 <= 2.5s` |
| UX-002 | 流式首包延迟 | `first_stream_part_ts - stream_request_ts` | `osagentApi.streamIntent` + core SSE | `p95 <= 800ms` |
| UX-003 | 流式降级连续率 | `fallback_success_count / stream_failure_count` | `GlobalAgentPanel` fallback 分支 | `>= 99.5%` |
| ALG-001 | 意图可执行率 | `(success + needs_approval + denied + chat + question) / total_intent_requests` | `agent_loop` 结果状态 | `>= 99.9%` |
| ALG-002 | 意图错误率 | `status=error 的请求数 / total_intent_requests` | `agent_loop`/core 响应 | `<= 0.5%` |
| ALG-003 | 澄清触发率 | `status=question 的请求数 / total_intent_requests` | `/intent` 输出状态 | `5%~20%`（过低/过高都预警） |
| SEC-001 | 策略阻断覆盖率 | `(deny + needs_approval) / high_risk_requests` | policy 评估结果 | `>= 99%` |
| SEC-002 | 越权执行事件数 | `绕过 policy 执行成功次数` | 审计日志对账 | `= 0` |
| SEC-003 | 审批周转时长 | `approval_resolved_ts - approval_created_ts` | `global task events` / `stream_parts` | `p95 <= 120s` |
| EXEC-001 | 主机级执行成功率 | `host_status=ok / total_host_commands` | exec 结果 `results[]` | `>= 98%` |
| EXEC-002 | 执行超时率 | `timeout_count / total_host_commands` | exec 回传状态 | `<= 1%` |
| EXEC-003 | 重试恢复率 | `retry_success / retry_attempts` | `agent_loop` execute retry | `>= 60%` |
| ORCH-001 | GlobalTask 完成率 | `status=completed / total_global_tasks` | `/global-agent/tasks` | `>= 95%` |
| ORCH-002 | Guardian 检测时延（MTTD） | `incident_opened_ts - fault_occurrence_ts` | guardian events | `p95 <= 10s` |
| ORCH-003 | Guardian 恢复时延（MTTR） | `incident_resolved_ts - incident_opened_ts` | guardian events | `p95 <= 5min` |
| TUI-001 | Worker 启动成功率 | `boot_success / boot_attempts` | `EmbeddedTuiTerminal` 状态机 | `>= 99%` |
| TUI-002 | Worker 启动就绪时延 | `running_ts - local_create_terminal_ts` | tauri local session + UI | `p95 <= 3s` |
| TUI-003 | Attach 恢复时延 | `attach_ready_ts - attach_request_ts` | `local_attach_terminal` + replay | `p95 <= 1.5s` |
| TUI-004 | Worker 异常退出率 | `unexpected_exit_count / running_worker_hours` | `local-terminal-closed` 事件 | `<= 0.2 / worker-hour` |

### 10.3 当前基线状态（2026-04-24）

当前仓库的能力是“语义字段已具备、统一聚合尚未完成”：

- 已具备：大部分状态字段在响应体或事件流中存在（`status`、`stream_parts`、`results[]`、`events`）。
- 尚缺失：统一指标落库与看板尚未在仓库内固化。
- 结论：指标定义已可执行，下一步是将采集点接入单一观测管道。

### 10.4 指标采集映射（按模块）

1. Core 层（意图、策略、执行）
   - 数据源：`/intent*`、`/command/*` 响应体中的 `status`、`running_state`、`results`。
   - 归属：`services/core`。
2. Global/Guardian 编排层
   - 数据源：`/global-agent/tasks/{id}/events`、`/guardian-agent/plans/{id}/events`。
   - 归属：`global_orchestrator.py`、`guardian_orchestrator.py`。
3. Client/TUI worker 层
   - 数据源：`EmbeddedTuiTerminal` 的 `booting/running/closed/error` 状态迁移与 tauri local event。
   - 归属：`apps/client` + `apps/client/src-tauri`。

### 10.5 落地计划（建议）

1. M1（1 周）：统一埋点字段规范，保证 request_id 与 task_id/plan_id 全链路可关联。
2. M2（2 周）：输出每日聚合报表（CSV/JSON 均可），先打通 UX-001、SEC-001、EXEC-001、TUI-001。
3. M3（3-4 周）：将关键指标接入发布门禁（低于阈值阻断发布或触发人工审批）。

---

## 附录 A：关键证据路径

- 前端编排入口：
  - `apps/client/src/components/globalAgent/GlobalAgentPanel.tsx`
  - `apps/client/src/osagent/api.ts`
- 嵌入式 TUI worker：
  - `apps/client/src/components/hub/ConnectionHubList.tsx`
  - `apps/client/src/components/layout/AppLayout.tsx`
  - `apps/client/src/osagent/EmbeddedTuiTerminal.tsx`
  - `apps/client/src/store/appStore.ts`
- 本地 PTY 会话与后台机制：
  - `apps/client/src-tauri/src/commands/local.rs`
  - `apps/client/src-tauri/src/local/registry.rs`
  - `apps/client/src-tauri/src/local/session.rs`
- 独立 TUI：
  - `cmd/tui/main.go`
- 共享后端与编排：
  - `services/core/src/osagent_core/main.py`
  - `services/core/src/osagent_core/agent_loop.py`
  - `services/core/src/osagent_core/orchestrator.py`
  - `services/core/src/osagent_core/global_orchestrator.py`
  - `services/core/src/osagent_core/guardian_orchestrator.py`

---

## 附录 B：评审建议复核命令

```bash
# 1) 看 TUI worker 如何被 client 拉起
rg -n "osagent_tui|buildTuiBootCommand|EmbeddedTuiTerminal|defaultHost" apps/client/src

# 2) 看 Tauri 本地 PTY 的生命周期与后台能力
rg -n "local_create_terminal|local_detach_terminal|local_attach_terminal|TTL|ScrollBuffer" apps/client/src-tauri/src

# 3) 看 TUI 是否可独立运行以及命令入口
rg -n "default-host|@host|/command/execute|/intent" cmd/tui/main.go

# 4) 看后端统一 API 与编排入口
rg -n "/intent|/command|/global-agent|/guardian-agent|startup" services/core/src/osagent_core/main.py
```
