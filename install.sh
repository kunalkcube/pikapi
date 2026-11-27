#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Pikapi Installer & Lifecycle Manager
# One-command setup for self-hosted Pikapi (Docker Compose + auto-migrations)
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/kunalkcube/pikapi/master/install.sh | bash
#   ./install.sh [OPTIONS]
#
# Options:
#   -y, --yes         Non-interactive mode (use defaults & auto-generate secrets)
#   --no-start        Bootstrap .env and build images without starting containers
#   --upgrade         Pull latest changes (if git checkout), rebuild, migrate, restart
#   --status          Show container status and run production health check
#   --stop            Stop running Pikapi containers (preserves data volumes)
#   --uninstall       Remove containers and images (preserves volumes unless --purge-data)
#   --purge-data      With --uninstall, also delete PostgreSQL, Redis, and delegate volumes
#   --dir <path>      Target directory when installing outside a checkout (default: ~/.pikapi)
#   -h, --help        Show this help message
# ==============================================================================

REPO_URL="${PIKAPI_REPO_URL:-https://github.com/kunalkcube/pikapi.git}"
INSTALL_DIR="${PIKAPI_HOME:-${HOME}/.pikapi}"
NON_INTERACTIVE=0
NO_START=0
ACTION="install"
PURGE_DATA=0

log()  { printf '[pikapi] %s\n' "$*"; }
ok()   { printf '[pikapi] [OK]   %s\n' "$*"; }
warn() { printf '[pikapi] [WARN] %s\n' "$*" >&2; }
die()  { printf '[pikapi] [FAIL] %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage:
  curl -fsSL https://raw.githubusercontent.com/kunalkcube/pikapi/master/install.sh | bash
  ./install.sh [OPTIONS]

Options:
  -y, --yes         Non-interactive mode (use defaults & auto-generate secrets)
  --no-start        Bootstrap .env and build images without starting containers
  --upgrade         Pull latest changes (if git checkout), rebuild, migrate, restart
  --status          Show container status and run production health check
  --stop            Stop running Pikapi containers (preserves data volumes)
  --uninstall       Remove containers and images (preserves volumes unless --purge-data)
  --purge-data      With --uninstall, also delete PostgreSQL, Redis, and delegate volumes
  --dir <path>      Target directory when installing outside a checkout (default: ~/.pikapi)
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--yes)
      NON_INTERACTIVE=1
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --upgrade)
      ACTION="upgrade"
      shift
      ;;
    --status)
      ACTION="status"
      shift
      ;;
    --stop)
      ACTION="stop"
      shift
      ;;
    --uninstall)
      ACTION="uninstall"
      shift
      ;;
    --purge-data)
      PURGE_DATA=1
      shift
      ;;
    --dir)
      [[ $# -ge 2 ]] || die "--dir requires a directory path"
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

# Detect whether we are already inside a Pikapi checkout
resolve_project_dir() {
  if [[ -f "./docker-compose.yml" && -f "./.env.example" && -d "./apps/web" ]]; then
    pwd
    return 0
  fi

  local script_dir=""
  if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    if [[ -f "${script_dir}/docker-compose.yml" && -f "${script_dir}/.env.example" ]]; then
      printf '%s\n' "${script_dir}"
      return 0
    fi
  fi

  printf '%s\n' "${INSTALL_DIR}"
}

require_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is required. Install Docker Engine: https://docs.docker.com/engine/install/"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 plugin is required (docker compose version failed)."
  docker info >/dev/null 2>&1 || die "Docker daemon is not reachable. Start Docker or check your user permissions (docker group)."
}

rand_hex() {
  local bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "${bytes}"
  elif command -v node >/dev/null 2>&1; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(${bytes}).toString('hex'))"
  else
    od -An -tx1 -N"${bytes}" /dev/urandom | tr -d ' \n'
  fi
}

rand_alnum() {
  local len="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 "$((len * 2))" | tr -dc 'A-Za-z0-9' | head -c "${len}"
  else
    tr -dc 'A-Za-z0-9' </dev/urandom | head -c "${len}"
  fi
}

upsert_env() {
  local file="$1"
  local key="$2"
  local value="$3"
  local tmp="${file}.tmp.$$"

  if grep -q "^${key}=" "${file}" 2>/dev/null; then
    awk -v k="${key}" -v v="${value}" '
      BEGIN { FS="=" }
      $1 == k { print k "=" v; next }
      { print }
    ' "${file}" > "${tmp}"
    mv "${tmp}" "${file}"
  else
    printf '%s=%s\n' "${key}" "${value}" >> "${file}"
  fi
}

prompt_value() {
  local label="$1"
  local default_val="$2"
  local secret="${3:-0}"
  local reply=""

  if [[ "${NON_INTERACTIVE}" -eq 1 || ! -t 0 ]]; then
    printf '%s' "${default_val}"
    return 0
  fi

  if [[ "${secret}" -eq 1 ]]; then
    if [[ -n "${default_val}" ]]; then
      printf '  %s [Enter to auto-generate]: ' "${label}" >&2
    else
      printf '  %s [optional, Enter to skip]: ' "${label}" >&2
    fi
    IFS= read -r -s reply || true
    printf '\n' >&2
  else
    if [[ -n "${default_val}" ]]; then
      printf '  %s [%s]: ' "${label}" "${default_val}" >&2
    else
      printf '  %s [optional, Enter to skip]: ' "${label}" >&2
    fi
    IFS= read -r reply || true
  fi

  if [[ -z "${reply}" ]]; then
    printf '%s' "${default_val}"
  else
    printf '%s' "${reply}"
  fi
}

wait_for_http() {
  local url="$1"
  local label="$2"
  local timeout_sec="${3:-90}"
  local elapsed=0

  while [[ "${elapsed}" -lt "${timeout_sec}" ]]; do
    if curl -fsS --max-time 3 "${url}" >/dev/null 2>&1; then
      ok "${label} is ready (${url})"
      return 0
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done

  warn "${label} did not respond within ${timeout_sec}s (${url}). Inspect logs with: docker compose logs -f"
  return 1
}

PROJECT_DIR="$(resolve_project_dir)"

case "${ACTION}" in
  status)
    require_docker
    [[ -f "${PROJECT_DIR}/docker-compose.yml" ]] || die "Pikapi installation not found at ${PROJECT_DIR}"
    cd "${PROJECT_DIR}"
    docker compose ps
    if [[ -x "./scripts/ops-health.sh" ]]; then
      echo ""
      ./scripts/ops-health.sh || true
    fi
    exit 0
    ;;

  stop)
    require_docker
    [[ -f "${PROJECT_DIR}/docker-compose.yml" ]] || die "Pikapi installation not found at ${PROJECT_DIR}"
    cd "${PROJECT_DIR}"
    log "Stopping Pikapi containers..."
    docker compose down
    ok "Pikapi stopped (persistent data volumes preserved)."
    exit 0
    ;;

  uninstall)
    require_docker
    [[ -f "${PROJECT_DIR}/docker-compose.yml" ]] || die "Pikapi installation not found at ${PROJECT_DIR}"
    cd "${PROJECT_DIR}"
    if [[ "${PURGE_DATA}" -eq 1 ]]; then
      log "Removing Pikapi containers, local images, and ALL data volumes..."
      docker compose down -v --rmi local
      ok "Pikapi removed including persistent volumes."
    else
      log "Removing Pikapi containers and local images (preserving data volumes)..."
      docker compose down --rmi local
      ok "Pikapi containers removed. Re-run with --purge-data to also delete PostgreSQL/Redis/Delegate volumes."
    fi
    exit 0
    ;;
esac

# --- Install or Upgrade ---
require_docker

if [[ ! -f "${PROJECT_DIR}/docker-compose.yml" ]]; then
  command -v git >/dev/null 2>&1 || die "git is required to clone Pikapi into ${PROJECT_DIR}"
  log "Cloning Pikapi into ${PROJECT_DIR}..."
  git clone --depth 1 "${REPO_URL}" "${PROJECT_DIR}"
fi

cd "${PROJECT_DIR}"

if [[ "${ACTION}" == "upgrade" ]]; then
  if [[ -d ".git" ]]; then
    log "Pulling latest changes..."
    git pull --ff-only
  fi
  log "Rebuilding images, applying database migrations, and restarting stack..."
  docker compose up -d --build --remove-orphans
  set -a
  # shellcheck disable=SC1091
  [[ -f ".env" ]] && source ".env"
  set +a
  wait_for_http "http://127.0.0.1:${API_PORT:-4000}/health" "API" 90 || true
  wait_for_http "http://127.0.0.1:${WEB_PORT:-3000}/login" "Web Cockpit" 90 || true
  ok "Upgrade complete."
  exit 0
fi

GENERATED_OWNER_PASSWORD=""
GENERATED_NOVNC_PASSWORD=""

if [[ -f ".env" ]]; then
  ok "Using existing .env (will not overwrite secrets)"
  chmod 600 ".env"
else
  log "Initializing .env with freshly generated cryptographic secrets..."
  cp ".env.example" ".env"
  chmod 600 ".env"

  MASTER_KEY="$(rand_hex 32)"
  SESSION_SEC="$(rand_hex 32)"
  PG_PASS="$(rand_hex 16)"
  NOVNC_PASS="$(rand_alnum 16)"
  GENERATED_NOVNC_PASSWORD="${NOVNC_PASS}"

  DEFAULT_OWNER_PASS="$(rand_alnum 20)"

  echo ""
  log "Quick configuration (press Enter to accept defaults or edit .env later):"
  OWNER_EMAIL_VAL="$(prompt_value "Owner email" "you@company.com" 0)"
  DELEGATE_EMAIL_VAL="$(prompt_value "Delegate Google account email" "delegate@company.com" 0)"
  OWNER_PASS_VAL="$(prompt_value "Dashboard password" "${DEFAULT_OWNER_PASS}" 1)"
  if [[ "${OWNER_PASS_VAL}" == "${DEFAULT_OWNER_PASS}" ]]; then
    GENERATED_OWNER_PASSWORD="${OWNER_PASS_VAL}"
  fi
  VERLOC_URL_VAL="$(prompt_value "AI gateway base URL (verloc / OpenAI-compatible)" "http://host.docker.internal:8787/v1" 0)"
  VERLOC_KEY_VAL="$(prompt_value "AI gateway API key" "" 1)"
  DEEPGRAM_KEY_VAL="$(prompt_value "Deepgram API key (STT + fallback TTS)" "" 1)"
  FISH_KEY_VAL="$(prompt_value "Fish Audio API key (primary TTS)" "" 1)"

  upsert_env ".env" "NODE_ENV" "production"
  upsert_env ".env" "POSTGRES_PASSWORD" "${PG_PASS}"
  upsert_env ".env" "DATABASE_URL" "postgres://pikapi:${PG_PASS}@postgres:5432/pikapi"
  upsert_env ".env" "MASTER_ENCRYPTION_KEY" "${MASTER_KEY}"
  upsert_env ".env" "SESSION_SECRET" "${SESSION_SEC}"
  upsert_env ".env" "NOVNC_PASSWORD" "${NOVNC_PASS}"
  upsert_env ".env" "OWNER_EMAIL" "${OWNER_EMAIL_VAL}"
  upsert_env ".env" "DELEGATE_EMAIL" "${DELEGATE_EMAIL_VAL}"
  upsert_env ".env" "OWNER_PASSWORD" "${OWNER_PASS_VAL}"
  upsert_env ".env" "VERLOC_BASE_URL" "${VERLOC_URL_VAL}"
  upsert_env ".env" "VERLOC_API_KEY" "${VERLOC_KEY_VAL}"
  upsert_env ".env" "DEEPGRAM_API_KEY" "${DEEPGRAM_KEY_VAL}"
  upsert_env ".env" "FISH_AUDIO_API_KEY" "${FISH_KEY_VAL}"

  ok "Created .env (mode 0600)"
fi

set -a
# shellcheck disable=SC1091
source ".env"
set +a

if [[ "${NO_START}" -eq 1 ]]; then
  log "Building Docker images (--no-start enabled)..."
  docker compose build
  ok "Build complete. Start anytime with: make up (or docker compose up -d)"
  exit 0
fi

log "Building and starting Pikapi stack (migrations run automatically on boot)..."
docker compose up -d --build

log "Waiting for services to pass health checks..."
wait_for_http "http://127.0.0.1:${API_PORT:-4000}/health" "API" 120 || true
wait_for_http "http://127.0.0.1:${WEB_PORT:-3000}/login" "Web Cockpit" 120 || true

echo ""
echo "=============================================================================="
echo "  Pikapi is running"
echo "=============================================================================="
echo "  Web Cockpit : http://localhost:${WEB_PORT:-3000}"
echo "  API Health  : http://127.0.0.1:${API_PORT:-4000}/health"
echo "  Owner Email : ${OWNER_EMAIL:-you@company.com}"
if [[ -n "${GENERATED_OWNER_PASSWORD}" ]]; then
  echo "  Password    : ${GENERATED_OWNER_PASSWORD}   (saved in ${PROJECT_DIR}/.env)"
fi
if [[ -n "${GENERATED_NOVNC_PASSWORD}" ]]; then
  echo "  noVNC Pass  : ${GENERATED_NOVNC_PASSWORD}   (for Delegate Re-Auth Portal)"
fi
echo ""
echo "  Next steps:"
echo "    1. Open http://localhost:${WEB_PORT:-3000} and sign in."
echo "    2. Add GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in .env to connect Calendar."
echo "    3. Open System Status -> Re-Auth Portal to sign in your delegate account."
echo ""
echo "  Useful commands:"
echo "    make status | make logs | make health | make backup | make down"
echo "=============================================================================="
