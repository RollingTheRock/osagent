#!/usr/bin/env bash

set -euo pipefail

BASE_URL="${OSAGENT_BASE_URL:-http://127.0.0.1:18080}"
DATE_TAG="$(date +%F)"
TIME_TAG="$(date +%H%M%S)"
OUT_DIR="${1:-docs/demo/evidence/${DATE_TAG}/${TIME_TAG}}"
INCLUDE_INTENT="${OSAGENT_SMOKE_INCLUDE_INTENT:-0}"

mkdir -p "$OUT_DIR"

curl_capture() {
  local name="$1"
  local method="$2"
  local url="$3"
  local data="${4:-}"
  local timeout="${5:-15}"
  local body_file="${OUT_DIR}/${name}.json"
  local meta_file="${OUT_DIR}/${name}.meta"
  local code=0

  if [[ -n "$data" ]]; then
    curl --max-time "$timeout" -sS -X "$method" "$url" \
      -H "Content-Type: application/json" \
      -d "$data" >"$body_file" || code=$?
  else
    curl --max-time "$timeout" -sS -X "$method" "$url" >"$body_file" || code=$?
  fi

  {
    echo "name=$name"
    echo "method=$method"
    echo "url=$url"
    echo "timeout_seconds=$timeout"
    echo "exit_code=$code"
    if [[ -f "$body_file" ]]; then
      echo "bytes=$(wc -c <"$body_file" | tr -d ' ')"
    fi
  } >"$meta_file"
}

{
  echo "date=$(date -Iseconds)"
  echo "base_url=$BASE_URL"
  echo "hostname=$(hostname)"
  echo "cwd=$(pwd)"
} >"${OUT_DIR}/00_env.txt"

curl_capture "10_health" "GET" "${BASE_URL}/health" "" "5"
curl_capture "11_providers" "GET" "${BASE_URL}/providers" "" "10"
curl_capture "12_nodes" "GET" "${BASE_URL}/nodes" "" "10"
curl_capture "13_resource_sessions" "GET" "${BASE_URL}/resource-sessions" "" "10"

curl_capture \
  "20_command_preview_ls" \
  "POST" \
  "${BASE_URL}/command/preview" \
  '{"argv":["ls"],"target_hosts":["localhost"],"env_tag":"dev","user":"osagent"}' \
  "10"

curl_capture \
  "21_command_execute_ls" \
  "POST" \
  "${BASE_URL}/command/execute" \
  '{"argv":["ls"],"target_hosts":["localhost"],"env_tag":"dev","user":"osagent"}' \
  "15"

curl_capture \
  "22_risk_preview_rm" \
  "POST" \
  "${BASE_URL}/command/preview" \
  '{"argv":["rm","-rf","/tmp/osagent-demo"],"target_hosts":["localhost"],"env_tag":"dev","user":"osagent"}' \
  "10"

curl_capture \
  "23_risk_execute_rm_no_ack" \
  "POST" \
  "${BASE_URL}/command/execute" \
  '{"argv":["rm","-rf","/tmp/osagent-demo"],"target_hosts":["localhost"],"env_tag":"dev","user":"osagent","danger_acknowledged":false}' \
  "10"

curl_capture \
  "40_global_plan" \
  "POST" \
  "${BASE_URL}/global-agent/plan" \
  '{"workflow":"nginx_check_restart_if_stopped","service_name":"nginx","target_hosts":["localhost"],"dry_run":true,"env_tag":"dev","user":"osagent","text":"检查 nginx 并在停止时重启（dry-run）"}' \
  "15"

TASK_ID=""
if command -v jq >/dev/null 2>&1; then
  TASK_ID="$(jq -r '.task.task_id // empty' "${OUT_DIR}/40_global_plan.json" 2>/dev/null || true)"
fi

if [[ -n "$TASK_ID" ]]; then
  curl_capture \
    "41_global_run" \
    "POST" \
    "${BASE_URL}/global-agent/tasks/${TASK_ID}/run" \
    '{}' \
    "25"
  curl_capture \
    "42_global_events" \
    "GET" \
    "${BASE_URL}/global-agent/tasks/${TASK_ID}/events" \
    "" \
    "10"
  curl_capture \
    "43_global_get" \
    "GET" \
    "${BASE_URL}/global-agent/tasks/${TASK_ID}" \
    "" \
    "10"

  if command -v jq >/dev/null 2>&1; then
    status="$(jq -r '.task.status // empty' "${OUT_DIR}/43_global_get.json" 2>/dev/null || true)"
    if [[ "$status" == "awaiting_approval" ]]; then
      curl_capture \
        "44_global_approve" \
        "POST" \
        "${BASE_URL}/global-agent/tasks/${TASK_ID}/approve" \
        '{"approved_by":"osagent","note":"smoke-test approval"}' \
        "25"
      curl_capture \
        "45_global_events_after_approve" \
        "GET" \
        "${BASE_URL}/global-agent/tasks/${TASK_ID}/events" \
        "" \
        "10"
    fi
  fi
fi

if [[ "$INCLUDE_INTENT" == "1" ]]; then
  curl_capture \
    "50_intent_preview_nginx" \
    "POST" \
    "${BASE_URL}/intent/preview" \
    '{"text":"查看 localhost 的 nginx 服务是否停止，如果停止就重启","target_hosts":["localhost"],"env_tag":"dev","user":"osagent"}' \
    "20"

  curl_capture \
    "51_intent_execute_nginx" \
    "POST" \
    "${BASE_URL}/intent" \
    '{"text":"查看 localhost 的 nginx 服务是否停止，如果停止就重启","target_hosts":["localhost"],"env_tag":"dev","user":"osagent","danger_acknowledged":true}' \
    "25"
fi

for svc in core exec policy; do
  src="/tmp/osagent-logs/${svc}.log"
  dst="${OUT_DIR}/90_${svc}_log_tail.txt"
  if [[ -f "$src" ]]; then
    tail -n 200 "$src" >"$dst"
  fi
done

{
  echo "# Smoke Test Summary"
  echo
  echo "- generated_at: $(date -Iseconds)"
  echo "- base_url: ${BASE_URL}"
  echo
  for meta in "${OUT_DIR}"/*.meta; do
    name="$(basename "$meta" .meta)"
    code="$(awk -F= '/^exit_code=/{print $2}' "$meta" | tr -d ' ')"
    bytes="$(awk -F= '/^bytes=/{print $2}' "$meta" | tr -d ' ')"
    if [[ "${code}" == "0" ]]; then
      result="PASS"
    else
      result="FAIL(${code})"
    fi
    echo "- ${name}: ${result}, bytes=${bytes:-0}"
  done
} >"${OUT_DIR}/98_summary.md"

echo "evidence_dir=${OUT_DIR}" >"${OUT_DIR}/99_result.txt"
echo "done"
