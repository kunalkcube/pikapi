#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Pikapi PostgreSQL Restore Script
# Verifies SHA-256 checksum (if present) and archive TOC before restoring into
# DATABASE_URL inside a single transaction.
#
# Usage:
#   DATABASE_URL=postgres://... ./scripts/restore-db.sh /path/to/pikapi-*.dump --confirm
# ==============================================================================

usage() {
  echo "Usage: $0 <backup.dump> --confirm" >&2
  exit 1
}

if [[ $# -lt 1 ]]; then
  usage
fi

DUMP_FILE="$1"
CONFIRM="${2:-}"

if [[ ! -f "${DUMP_FILE}" ]]; then
  echo "ERROR: Backup file not found: ${DUMP_FILE}" >&2
  exit 1
fi

if [[ "${CONFIRM}" != "--confirm" ]]; then
  echo "Refusing to overwrite target database without explicit --confirm flag." >&2
  echo "Run: $0 \"${DUMP_FILE}\" --confirm" >&2
  exit 1
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  if [[ -f "${HOME}/.local/pikapi-runtime/env.sh" ]]; then
    # shellcheck disable=SC1091
    source "${HOME}/.local/pikapi-runtime/env.sh"
  elif [[ -f ".env" ]]; then
    set -a
    # shellcheck disable=SC1091
    source ".env"
    set +a
  fi
fi

# Auto-discover pg_restore if not already in PATH
if ! command -v pg_restore >/dev/null 2>&1; then
  for candidate in \
    "${PG_BIN_DIR:-}" \
    "${HOME}"/.local/pikapi-runtime/root/usr/lib/postgresql/*/bin \
    /usr/lib/postgresql/*/bin; do
    if [[ -n "${candidate}" && -x "${candidate}/pg_restore" ]]; then
      export PATH="${candidate}:${PATH}"
      if [[ "${candidate}" == *"/.local/pikapi-runtime/root/"* ]]; then
        RUNTIME_LIB="${HOME}/.local/pikapi-runtime/root/usr/lib/x86_64-linux-gnu"
        if [[ -d "${RUNTIME_LIB}" ]]; then
          export LD_LIBRARY_PATH="${RUNTIME_LIB}${LD_LIBRARY_PATH:+:${LD_LIBRARY_PATH}}"
        fi
      fi
      break
    fi
  done
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is not set." >&2
  exit 1
fi

for cmd in pg_restore sha256sum; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: Required command '${cmd}' not found in PATH (set PG_BIN_DIR if installed outside PATH)." >&2
    exit 1
  fi
done

CHECKSUM_FILE="${DUMP_FILE}.sha256"
if [[ -f "${CHECKSUM_FILE}" ]]; then
  echo "[pikapi-restore] Verifying SHA-256 checksum..."
  (cd "$(dirname "${DUMP_FILE}")" && sha256sum -c "$(basename "${CHECKSUM_FILE}")")
else
  echo "[pikapi-restore] WARN: No .sha256 sidecar found; proceeding with TOC verification only." >&2
fi

echo "[pikapi-restore] Validating backup archive TOC..."
pg_restore --list "${DUMP_FILE}" >/dev/null

echo "[pikapi-restore] Restoring database inside a single transaction..."
pg_restore \
  --dbname="${DATABASE_URL}" \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges \
  --single-transaction \
  --exit-on-error \
  "${DUMP_FILE}"

echo "[pikapi-restore] Restore completed cleanly."
