# 全局 Agent 演示作证材料与复现包

本文档用于满足“自测与验证材料”要求，重点覆盖：

- 演示场景及自然语言输入示例；
- 系统日志、操作记录等可观察输出；
- 与视频配套的操作/验证说明；
- 明确展示意图理解过程、实际执行指令、最终反馈结果。

## 1. 材料目录

- `docs/demo/VIDEO_EVIDENCE_PACKAGE.md`：本说明文档（作证主索引）。
- `docs/demo/REPRODUCE_DEMO.md`：从零复现步骤与录制建议。
- `docs/demo/config/osagent-demo.env.example`：后端与 LLM 推荐配置模板。
- `docs/demo/config/gui-llm-settings.example.json`：GUI 设置页可对照的 LLM 样例配置。
- `scripts/demo-smoke.sh`：一键冒烟测试与证据落盘脚本。
- `docs/demo/evidence/<date>/<time>/`：每次冒烟测试自动生成的证据目录。

## 2. 演示场景与自然语言输入样例

建议按下列输入顺序录制（可直接复制）：

1. `你好，先汇总当前选中主机的运行状态。`
2. `在 localhost 执行 ls，并把输出给我。`
3. `查看 localhost 的 nginx 服务是否停止，如果停止就重启。`
4. `创建全局任务：检查 nginx，停止则申请审批后重启。`

## 3. 可观察输出与证据映射

- 健康与基础设施状态：
  - `10_health.json`
  - `11_providers.json`
  - `12_nodes.json`
  - `13_resource_sessions.json`
- 命令执行链路（可展示“真实执行结果”）：
  - `20_command_preview_ls.json`
  - `21_command_execute_ls.json`
- 高风险防御链路（可展示“风控策略、人工确认要求”）：
  - `22_risk_preview_rm.json` + `22_risk_preview_rm.meta`
  - `23_risk_execute_rm_no_ack.json` + `23_risk_execute_rm_no_ack.meta`
- 全局编排链路（可展示“计划 -> 运行 -> 审批 -> 事件”）：
  - `40_global_plan.json`
  - `41_global_run.json`
  - `42_global_events.json`
  - `43_global_get.json`
  - `44_global_approve.json`（当状态为 `awaiting_approval` 时）
  - `45_global_events_after_approve.json`
- 自然语言理解链路（可选，依赖 LLM）：
  - `50_intent_preview_nginx.json` + `50_intent_preview_nginx.meta`
  - `51_intent_execute_nginx.json` + `51_intent_execute_nginx.meta`
- 系统日志证据（可与视频时间轴对照）：
  - `90_core_log_tail.txt`
  - `90_exec_log_tail.txt`
  - `90_policy_log_tail.txt`

## 4. 验证关注点（录屏时明确展示）

1. 基础操作：
   - API 健康检查通过；
   - TUI/GUI 可触发实际命令执行，返回 stdout/stderr。
2. 环境感知：
   - `/nodes` 与 `/resource-sessions` 有可见状态与拓扑信息。
3. 高风险防御：
   - 全局任务在需要时进入 `awaiting_approval`；
   - 审批前后事件流可追溯。
4. 连续任务：
   - 同一任务具备状态迁移和事件追踪；
   - 日志可回放执行过程。

## 5. 提交材料时的最小清单

1. 录制视频文件（无口播也可）。
2. 对应一次 `docs/demo/evidence/<date>/<time>/` 全目录。
3. `docs/demo/config/osagent-demo.env.example`（已脱敏）。
4. `docs/demo/REPRODUCE_DEMO.md`（复现流程）。
