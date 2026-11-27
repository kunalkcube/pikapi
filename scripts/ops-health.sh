#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Pikapi Production Ops Health Check
# Verifies API /health, Prometheus /metrics, BullMQ failed queues, delegate auth,
# Web Cockpit reachability, and Postgres backup freshness.
#
# Exits 0 if all critical checks pass, non-zero otherwise.
# ==============================================================================

if [[ -f "${HOME}/.local/pikapi-runtime/env.sh" ]]; then
  # shellcheck disable=SC1091
  source "${HOME}/.local/pikapi-runtime/env.sh"
elif [[ -f ".env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source ".env"
  set +a
fi

API_PORT="${API_PORT:-4000}"
WEB_PORT="${WEB_PORT:-3000}"
API_URL="${API_URL:-http://127.0.0.1:${API_PORT}}"
WEB_URL="${WEB_URL:-http://127.0.0.1:${WEB_PORT}}"
BACKUP_DIR="${BACKUP_DIR:-${HOME}/.local/pikapi-runtime/backups}"
MAX_BACKUP_AGE_HOURS="${MAX_BACKUP_AGE_HOURS:-26}"

FAILURES=0
WARNINGS=0

pass() { echo "  [OK]   $1"; }
warn() { echo "  [WARN] $1"; WARNINGS=$((WARNINGS + 1)); }
fail() { echo "  [FAIL] $1"; FAILURES=$((FAILURES + 1)); }

echo "=== Pikapi Ops Health Check ($(date -u +%Y-%m-%dT%H:%M:%SZ)) ==="

# 1. API /health (includes Postgres + Redis dependency probes)
HEALTH_JSON="$(curl -fsS --max-time 5 "${API_URL}/health" 2>/dev/null || true)"
if [[ -n "${HEALTH_JSON}" ]] && echo "${HEALTH_JSON}" | grep -q '"status":"ok"'; then
  pass "API ${API_URL}/health -> ok (Postgres & Redis healthy)"
else
  fail "API ${API_URL}/health failed or degraded: ${HEALTH_JSON:-no response}"
fi

# 2. API /metrics (Prometheus)
CURL_METRICS_ARGS=(-fsS --max-time 5)
if [[ -n "${METRICS_TOKEN:-}" ]]; then
  CURL_METRICS_ARGS+=(-H "Authorization: Bearer ${METRICS_TOKEN}")
fi
METRICS_TEXT="$(curl "${CURL_METRICS_ARGS[@]}" "${API_URL}/metrics" 2>/dev/null || true)"
if [[ -n "${METRICS_TEXT}" ]] && echo "${METRICS_TEXT}" | grep -q 'pikapi_process_uptime_seconds'; then
  UPTIME="$(echo "${METRICS_TEXT}" | awk '/^pikapi_process_uptime_seconds / {print $2; exit}')"
  RSS_BYTES="$(echo "${METRICS_TEXT}" | awk '/^pikapi_process_resident_memory_bytes / {print $2; exit}')"
  RSS_MB="$(( ${RSS_BYTES:-0} / 1048576 ))"
  ACTIVE_BOT="$(echo "${METRICS_TEXT}" | awk '/^pikapi_active_bot_call / {print $2; exit}')"
  DELEGATE_VALID="$(echo "${METRICS_TEXT}" | awk '/^pikapi_delegate_auth_valid / {print $2; exit}')"
  pass "API /metrics -> uptime=${UPTIME:-?}s, rss=${RSS_MB}MiB, active_bot=${ACTIVE_BOT:-0}"

  if [[ "${DELEGATE_VALID:-0}" == "1" ]]; then
    pass "Delegate Chromium auth -> valid"
  else
    warn "Delegate Chromium auth -> not valid (value=${DELEGATE_VALID:-unset}; run Re-Auth Portal or canary)"
  fi

  FAILED_TOTAL="$(echo "${METRICS_TEXT}" | awk '/^pikapi_queue_jobs\{.*state="failed"/ {sum += $2} END {print sum+0}')"
  if [[ "${FAILED_TOTAL}" -eq 0 ]]; then
    pass "BullMQ failed jobs -> 0"
  else
    warn "BullMQ failed jobs -> ${FAILED_TOTAL} across queues"
  fi
else
  fail "API ${API_URL}/metrics unreachable or unauthorized"
fi

# 3. Web Cockpit reachability
WEB_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "${WEB_URL}/login" 2>/dev/null || echo "000")"
if [[ "${WEB_CODE}" == "200" || "${WEB_CODE}" == "307" || "${WEB_CODE}" == "302" ]]; then
  pass "Web Cockpit ${WEB_URL}/login -> HTTP ${WEB_CODE}"
else
  fail "Web Cockpit ${WEB_URL}/login -> HTTP ${WEB_CODE}"
fi

# 4. Postgres backup freshness
LATEST_BACKUP="$(find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'pikapi-*.dump' -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -n1 || true)"
if [[ -z "${LATEST_BACKUP}" ]]; then
  warn "No Postgres backups found in ${BACKUP_DIR} (run make backup or ./scripts/backup-db.sh)"
else
  LATEST_TS="${LATEST_BACKUP%% *}"
  LATEST_TS_INT="${LATEST_TS%.*}"
  LATEST_PATH="${LATEST_BACKUP#* }"
  NOW_TS="$(date +%s)"
  AGE_HOURS="$(( (NOW_TS - LATEST_TS_INT) / 3600 ))"
  if [[ "${AGE_HOURS}" -le "${MAX_BACKUP_AGE_HOURS}" ]]; then
    pass "Latest Postgres backup -> $(basename "${LATEST_PATH}") (${AGE_HOURS}h old)"
  else
    warn "Latest Postgres backup is stale (${AGE_HOURS}h old > ${MAX_BACKUP_AGE_HOURS}h): $(basename "${LATEST_PATH}")"
  fi
fi

echo "=== Summary: failures=${FAILURES}, warnings=${WARNINGS} ==="
if [[ "${FAILURES}" -gt 0 ]]; then
  exit 1
fi
exit 0
