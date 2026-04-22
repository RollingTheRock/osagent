#!/bin/bash

set -euo pipefail

PROJECT_DIR="/home/rollingtherock/dev/ttyd"
LOG_DIR="/tmp/osagent-logs"
PID_DIR="/tmp/osagent-pids"
TEST_PORT="${OSAGENT_TEST_PORT:-18081}"
BASE_URL="http://127.0.0.1:${TEST_PORT}"
TEST_CORE_PID=""

green() { printf '\033[32m%s\033[0m\n' "$1"; }
yellow() { printf '\033[33m%s\033[0m\n' "$1"; }
red() { printf '\033[31m%s\033[0m\n' "$1"; }

cleanup() {
    if [[ -n "$TEST_CORE_PID" ]] && kill -0 "$TEST_CORE_PID" 2>/dev/null; then
        kill "$TEST_CORE_PID" 2>/dev/null || true
        wait "$TEST_CORE_PID" 2>/dev/null || true
    fi
}

trap cleanup EXIT

json_post() {
    local url="$1"
    local payload="$2"
    python3 - "$url" "$payload" <<'PY'
import json, sys, urllib.request

url = sys.argv[1]
payload = sys.argv[2].encode()
req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=20) as resp:
    print(resp.read().decode())
PY
}

check_contains() {
    local body="$1"
    local needle="$2"
    local label="$3"
    if [[ "$body" == *"$needle"* ]]; then
        green "PASS: $label"
    else
        red "FAIL: $label"
        printf 'Expected to find: %s\n' "$needle"
        printf 'Body was:\n%s\n' "$body"
        exit 1
    fi
}

ensure_base_services() {
    if [[ ! -S /tmp/osagent-policy.sock || ! -S /tmp/osagent-exec.sock ]]; then
        yellow "Policy/exec sockets missing. Starting dev environment..."
        bash "$PROJECT_DIR/scripts/dev-up.sh"
        sleep 2
    fi
}

start_fresh_core() {
    mkdir -p "$LOG_DIR" "$PID_DIR"
    yellow "Launching fresh latest-code core on port ${TEST_PORT}..."
    (
        cd "$PROJECT_DIR"
        PYTHONPATH=services/core/src python3 services/core/src/osagent_core/main.py --port "$TEST_PORT"
    ) > "$LOG_DIR/core-test-${TEST_PORT}.log" 2>&1 &
    TEST_CORE_PID="$!"
    echo "$TEST_CORE_PID" > "$PID_DIR/core-test-${TEST_PORT}.pid"

    for _ in {1..20}; do
        if curl -sf "$BASE_URL/health" >/dev/null 2>&1; then
            green "Fresh core is healthy on ${BASE_URL}"
            return 0
        fi
        sleep 1
    done

    red "Fresh core failed to become healthy"
    if [[ -f "$LOG_DIR/core-test-${TEST_PORT}.log" ]]; then
        cat "$LOG_DIR/core-test-${TEST_PORT}.log"
    fi
    exit 1
}

echo "=========================================="
echo "osagent Local First Test"
echo "=========================================="
echo

ensure_base_services

if ! curl -sf "$BASE_URL/health" >/dev/null 2>&1; then
    start_fresh_core
fi

green "Health check"
curl -sf "$BASE_URL/health"
echo
echo

green "Preview localhost command"
PREVIEW_BODY="$(json_post "$BASE_URL/command/preview" '{"argv":["pwd"],"target_hosts":["localhost"],"dry_run":false,"env_tag":"dev","user":"tester"}')"
printf '%s\n\n' "$PREVIEW_BODY"
check_contains "$PREVIEW_BODY" '"status":"preview"' "command preview returns preview status"
check_contains "$PREVIEW_BODY" '"resolved_capability":"custom_command"' "command preview resolves capability"

green "Execute localhost command"
EXEC_BODY="$(json_post "$BASE_URL/command/execute" '{"argv":["pwd"],"session_id":"local-first-test","target_hosts":["localhost"],"dry_run":false,"env_tag":"dev","user":"tester","danger_acknowledged":false}')"
printf '%s\n\n' "$EXEC_BODY"
check_contains "$EXEC_BODY" '"status":"success"' "command execute succeeds"
check_contains "$EXEC_BODY" '/home/rollingtherock/dev/ttyd' "command execute returns repo cwd"

green "Read runtime node snapshot"
NODES_BODY="$(curl -sf "$BASE_URL/nodes")"
printf '%s\n\n' "$NODES_BODY"
check_contains "$NODES_BODY" '"host":"localhost"' "nodes endpoint includes localhost"
check_contains "$NODES_BODY" '"resource_type":"terminal"' "nodes endpoint includes terminal resource"

green "Read provider snapshot"
PROVIDERS_BODY="$(curl -sf "$BASE_URL/providers")"
printf '%s\n\n' "$PROVIDERS_BODY"
check_contains "$PROVIDERS_BODY" '"provider":"service"' "providers endpoint includes service provider"
check_contains "$PROVIDERS_BODY" '"provider":"network"' "providers endpoint includes network provider"

green "Read resource sessions for local test session"
RESOURCE_BODY="$(curl -sf "$BASE_URL/resource-sessions?session_id=local-first-test")"
printf '%s\n\n' "$RESOURCE_BODY"
check_contains "$RESOURCE_BODY" '"session_id":"local-first-test"' "resource sessions are linked to test session"
check_contains "$RESOURCE_BODY" '"resource_type":"terminal"' "resource sessions include terminal"

echo "=========================================="
green "Local first test passed"
echo "=========================================="
echo
echo "Suggested next manual checks:"
echo "  1. /tmp/osagent-tui"
echo "  2. Run: pwd"
echo "  3. Run: > inspect local ports"
echo "  4. Run: :hosts"
echo
echo "Logs: ${LOG_DIR}/"
