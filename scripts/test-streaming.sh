#!/bin/bash
set -e

echo "=== OSAgent TUI Test Script ==="
echo ""

# Check if backend is running
if ! curl -s http://127.0.0.1:18080/health > /dev/null 2>&1; then
    echo "Starting backend..."
    cd services/core
    python -m uvicorn src.osagent_core.main:app --host 127.0.0.1 --port 18080 &
    BACKEND_PID=$!
    sleep 3
    cd ../..
else
    echo "Backend already running"
    BACKEND_PID=""
fi

# Build TUI
echo "Building TUI..."
go build -o /tmp/osagent-tui ./cmd/tui

echo ""
echo "=== Test 1: Basic chat intent ==="
echo "Testing 'hello' intent..."
curl -s -X POST http://127.0.0.1:18080/intent/preview/stream \
  -H "Content-Type: application/json" \
  -d '{
    "session_id": "test-session",
    "text": "hello",
    "target_hosts": ["localhost"],
    "dry_run": true,
    "env_tag": "dev",
    "user": "test"
  }' | while read line; do
    echo "SSE: $line"
done

echo ""
echo "=== Test 2: Command intent ==="
echo "Testing 'df -h' intent..."
curl -s -X POST http://127.0.0.1:18080/intent/preview/stream \
  -H "Content-Type: application/json" \
  -d '{
    "session_id": "test-session",
    "text": "df -h",
    "target_hosts": ["localhost"],
    "dry_run": true,
    "env_tag": "dev",
    "user": "test"
  }' | while read line; do
    echo "SSE: $line"
done

echo ""
echo "=== Test 3: Chinese intent ==="
echo "Testing '查看磁盘' intent..."
curl -s -X POST http://127.0.0.1:18080/intent/preview/stream \
  -H "Content-Type: application/json" \
  -d '{
    "session_id": "test-session",
    "text": "查看磁盘",
    "target_hosts": ["localhost"],
    "dry_run": true,
    "env_tag": "dev",
    "user": "test"
  }' | while read line; do
    echo "SSE: $line"
done

echo ""
echo "=== Test 4: API Key configuration ==="
echo "Setting API key..."
curl -s -X POST http://127.0.0.1:18080/config/apikey \
  -H "Content-Type: application/json" \
  -d '{
    "api_key": "sk-test-key"
  }'
echo ""

# Cleanup
if [ -n "$BACKEND_PID" ]; then
    echo ""
    echo "Stopping backend..."
    kill $BACKEND_PID 2>/dev/null || true
fi

echo ""
echo "=== All tests completed ==="
echo ""
echo "To run the TUI:"
echo "  /tmp/osagent-tui"
echo ""
echo "To set API key in TUI:"
echo "  :apikey sk-your-key-here"
