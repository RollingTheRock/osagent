# osagent-core 配置说明

本文档给出 `osagent-core` 当前可用的关键环境变量、推荐值和启动示例，重点覆盖：
- LLM 选型与稳态参数
- 计划层/执行层并发控制
- `/intent` 并发去重

## 1) 必填配置

- `KIMI_API_KEY`：Kimi/Moonshot API Key（必填）

## 2) LLM 相关配置

- `KIMI_MODEL`（默认：`moonshot-v1-auto`）
  - 推荐：`moonshot-v1-auto`
- `KIMI_BASE_URL`（默认：`https://api.moonshot.cn/v1`）
- `KIMI_MAX_CONCURRENT`（默认：`4`）
  - 作用：限制 LLM 请求并发，避免高并发时输出质量退化
- `KIMI_ACQUIRE_TIMEOUT_SECONDS`（默认：`20`）
  - 作用：LLM 并发槽位等待超时
- `KIMI_JSON_RETRY_MAX`（默认：`1`）
  - 作用：JSON 解析失败后的严格重试次数
- `KIMI_HTTP_RETRY_MAX`（默认：`1`）
  - 作用：429/5xx 请求重试次数（带退避）

## 3) Agent 计划/执行并发配置

- `OSAGENT_PLAN_MAX_CONCURRENT`（默认：`12`）
  - 作用：意图规划层（reasoning）并发上限
- `OSAGENT_PLAN_ACQUIRE_TIMEOUT_SECONDS`（默认：`20`）
- `OSAGENT_EXEC_MAX_CONCURRENT`（默认：`6`）
  - 作用：实际命令执行层并发上限
- `OSAGENT_EXEC_ACQUIRE_TIMEOUT_SECONDS`（默认：`30`）
- `OSAGENT_EXEC_RETRY_MAX`（默认：`1`）
  - 作用：执行服务空响应时的重试次数

## 4) Intent 去重配置

- `OSAGENT_INTENT_DEDUPE_ENABLED`（默认：`1`）
  - `1/true/on` 开启，`0/false/off` 关闭
- `OSAGENT_INTENT_DEDUPE_WAIT_SECONDS`（默认：`90`）
  - 作用：同 key 并发请求跟随 leader 的等待时间

去重 key 维度：
- `session_id`
- `text`
- `target_hosts`（排序后）
- `dry_run`
- `env_tag`
- `user`
- `danger_acknowledged`

## 5) 远端执行路由（exec 侧）

以下变量在 `cmd/exec` 生效，用于 GUI 连接池与 SSH fallback 行为控制：

- `OSAGENT_DISABLE_GUI_POOL`（默认关闭）
- `OSAGENT_ALLOW_SSH_FALLBACK`（默认关闭）
- `OSAGENT_GUI_RPC_ATTEMPTS`（默认按程序内值）

## 6) 推荐参数模板

### A. 单人日常/小规模（2~5台主机）

- `KIMI_MODEL=moonshot-v1-auto`
- `KIMI_MAX_CONCURRENT=4`
- `KIMI_JSON_RETRY_MAX=1`
- `KIMI_HTTP_RETRY_MAX=1`
- `OSAGENT_PLAN_MAX_CONCURRENT=10`
- `OSAGENT_EXEC_MAX_CONCURRENT=4`
- `OSAGENT_EXEC_RETRY_MAX=1`
- `OSAGENT_INTENT_DEDUPE_ENABLED=1`
- `OSAGENT_INTENT_DEDUPE_WAIT_SECONDS=120`

### B. 中等并发（10+ 前端并发请求）

- `KIMI_MODEL=moonshot-v1-auto`
- `KIMI_MAX_CONCURRENT=6`
- `KIMI_JSON_RETRY_MAX=1`
- `KIMI_HTTP_RETRY_MAX=2`
- `OSAGENT_PLAN_MAX_CONCURRENT=16`
- `OSAGENT_EXEC_MAX_CONCURRENT=6`
- `OSAGENT_EXEC_RETRY_MAX=1`
- `OSAGENT_INTENT_DEDUPE_ENABLED=1`
- `OSAGENT_INTENT_DEDUPE_WAIT_SECONDS=120`

## 7) 启动示例

```bash
cd /home/rollingtherock/dev/ttyd-voice

env \
  KIMI_API_KEY=*** \
  KIMI_MODEL=moonshot-v1-auto \
  KIMI_MAX_CONCURRENT=4 \
  KIMI_JSON_RETRY_MAX=1 \
  KIMI_HTTP_RETRY_MAX=1 \
  OSAGENT_PLAN_MAX_CONCURRENT=10 \
  OSAGENT_EXEC_MAX_CONCURRENT=4 \
  OSAGENT_EXEC_RETRY_MAX=1 \
  OSAGENT_INTENT_DEDUPE_ENABLED=1 \
  OSAGENT_INTENT_DEDUPE_WAIT_SECONDS=120 \
  PYTHONPATH=services/core/src \
  python3 -m osagent_core.main --host 127.0.0.1 --port 18080
```
