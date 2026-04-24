# Demo 复现步骤

## 1. 启动后端与客户端

在仓库根目录执行：

```bash
./scripts/dev-down.sh
./scripts/dev-up.sh
cd apps/client && npm run tauri dev
```

若你使用 tmux 常驻方式：

```bash
tmux new-session -d -s osagent-policy 'cd /home/rollingtherock/dev/ttyd-voice && /tmp/osagent-policy --socket /tmp/osagent-policy.sock --policy-dir /home/rollingtherock/dev/ttyd-voice/policies > /tmp/osagent-logs/policy.log 2>&1'
tmux new-session -d -s osagent-exec 'cd /home/rollingtherock/dev/ttyd-voice && /tmp/osagent-exec --socket /tmp/osagent-exec.sock > /tmp/osagent-logs/exec.log 2>&1'
tmux new-session -d -s osagent-core 'cd /home/rollingtherock/dev/ttyd-voice/services/core && PYTHONPATH=src python3 -m osagent_core.main --host 127.0.0.1 --port 18080 > /tmp/osagent-logs/core.log 2>&1'
```

## 2. 准备 LLM 配置

参考 `docs/demo/config/osagent-demo.env.example`，至少确保：

- `KIMI_BASE_URL` 正确；
- `KIMI_MODEL` 正确；
- `KIMI_API_KEY` 已配置；
- `http://127.0.0.1:18080/health` 可达。

GUI 设置页可直接参考 `docs/demo/config/gui-llm-settings.example.json` 字段。

## 3. 运行冒烟并生成证据

```bash
./scripts/demo-smoke.sh
```

脚本会输出 `done`，并在 `docs/demo/evidence/<date>/<time>/` 生成证据文件。

如需额外跑自然语言意图链路（依赖可用 LLM），执行：

```bash
OSAGENT_SMOKE_INCLUDE_INTENT=1 ./scripts/demo-smoke.sh
```

## 4. 录制视频建议顺序

1. 展示 `health` 正常。
2. 在 GUI/TUI 执行 `ls`，展示返回结果。
3. 输入自然语言：检查 nginx 停止则重启。
4. 展示全局任务状态流转（planned/running/awaiting_approval/completed or failed）。
5. 展示日志尾部（`/tmp/osagent-logs/*.log`）与证据目录对应关系。

## 5. 常用诊断命令

```bash
curl -sS http://127.0.0.1:18080/health
curl -sS http://127.0.0.1:18080/nodes | jq .
curl -sS http://127.0.0.1:18080/resource-sessions | jq .
tail -n 120 /tmp/osagent-logs/core.log
tail -n 120 /tmp/osagent-logs/exec.log
tail -n 120 /tmp/osagent-logs/policy.log
```
