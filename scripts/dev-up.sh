#!/bin/bash

set -e

PROJECT_DIR="/home/rollingtherock/dev/ttyd"
LOG_DIR="/tmp/osagent-logs"
PID_DIR="/tmp/osagent-pids"

mkdir -p "$LOG_DIR" "$PID_DIR"

echo "=========================================="
echo "osagent Development Environment Launcher"
echo "=========================================="
echo ""

# Build binaries if needed
if [ ! -f "/tmp/osagent-policy" ] || [ ! -f "/tmp/osagent-exec" ] || [ ! -f "/tmp/osagent-tui" ]; then
    echo "Building Go binaries..."
    cd "$PROJECT_DIR"
    go build -o /tmp/osagent-policy ./cmd/policy
    go build -o /tmp/osagent-exec ./cmd/exec
    go build -o /tmp/osagent-tui ./cmd/tui
    echo "Build complete."
    echo ""
fi

# Check if services already running
if [ -f "$PID_DIR/policy.pid" ] && kill -0 $(cat "$PID_DIR/policy.pid") 2>/dev/null; then
    echo "WARNING: Services already running. Stopping first..."
    "$PROJECT_DIR/scripts/dev-down.sh" 2>/dev/null || true
    sleep 1
fi

echo "Starting services..."
echo ""

# Start policy service
echo "[1/3] Starting osagent-policy..."
/tmp/osagent-policy \
    --socket /tmp/osagent-policy.sock \
    --policy-dir "$PROJECT_DIR/policies" \
    > "$LOG_DIR/policy.log" 2>&1 &
echo $! > "$PID_DIR/policy.pid"
sleep 2

if [ ! -S "/tmp/osagent-policy.sock" ]; then
    echo "ERROR: Policy service failed to start"
    cat "$LOG_DIR/policy.log"
    exit 1
fi
echo "      PID: $(cat $PID_DIR/policy.pid)"
echo "      Socket: /tmp/osagent-policy.sock"
echo ""

# Start exec service
echo "[2/3] Starting osagent-exec..."
/tmp/osagent-exec \
    --socket /tmp/osagent-exec.sock \
    > "$LOG_DIR/exec.log" 2>&1 &
echo $! > "$PID_DIR/exec.pid"
sleep 2

if [ ! -S "/tmp/osagent-exec.sock" ]; then
    echo "ERROR: Exec service failed to start"
    cat "$LOG_DIR/exec.log"
    exit 1
fi
echo "      PID: $(cat $PID_DIR/exec.pid)"
echo "      Socket: /tmp/osagent-exec.sock"
echo ""

# Start core service
echo "[3/3] Starting osagent-core..."
cd "$PROJECT_DIR/services/core"

export KIMI_API_KEY="${KIMI_API_KEY:-}"
export KIMI_BASE_URL="${KIMI_BASE_URL:-https://api.moonshot.cn/v1}"
export KIMI_MODEL="${KIMI_MODEL:-kimi-k2.5}"

PYTHONPATH=src python3 -m osagent_core.main \
    --host 127.0.0.1 \
    --port 18080 \
    > "$LOG_DIR/core.log" 2>&1 &
echo $! > "$PID_DIR/core.pid"
sleep 3

if ! curl -s http://127.0.0.1:18080/health > /dev/null 2>&1; then
    echo "ERROR: Core service failed to start"
    cat "$LOG_DIR/core.log"
    exit 1
fi
echo "      PID: $(cat $PID_DIR/core.pid)"
echo "      URL: http://127.0.0.1:18080"
echo ""

echo "=========================================="
echo "All services started successfully!"
echo "=========================================="
echo ""
echo "Services:"
echo "  Policy:  UDS /tmp/osagent-policy.sock"
echo "  Exec:    UDS /tmp/osagent-exec.sock"
echo "  Core:    HTTP http://127.0.0.1:18080"
echo ""
echo "Logs: $LOG_DIR/"
echo ""
echo "Quick Test Commands:"
echo "  curl http://127.0.0.1:18080/health"
echo "  curl http://127.0.0.1:18080/tools"
echo ""
echo "To start TUI:"
echo "  /tmp/osagent-tui --core-socket /tmp/osagent-core.sock"
echo ""
echo "To stop all services:"
echo "  $PROJECT_DIR/scripts/dev-down.sh"
echo ""
