#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Pikapi PostgreSQL Backup Script
# Creates a compressed custom-format pg_dump, verifies readability with
# pg_restore --list, writes a SHA-256 checksum, locks permissions (0600),
# and prunes backups older than RETENTION_DAYS.
#
# Usage:
#   DATABASE_URL=postgres://... ./scripts/backup-db.sh
#   BACKUP_DIR=/var/backups/pikapi RETENTION_DAYS=30 ./scripts/backup-db.sh
# ==============================================================================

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

# Auto-discover pg_dump/pg_restore if not already in PATH (supports local pikapi-runtime & Debian/Ubuntu PG installs)
if ! command -v pg_dump >/dev/null 2>&1; then
  for candidate in \
    "${PG_BIN_DIR:-}" \
    "${HOME}"/.local/pikapi-runtime/root/usr/lib/postgresql/*/bin \
    /usr/lib/postgresql/*/bin; do
    if [[ -n "${candidate}" && -x "${candidate}/pg_dump" ]]; then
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

for cmd in pg_dump pg_restore sha256sum; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "ERROR: Required command '${cmd}' not found in PATH (set PG_BIN_DIR if installed outside PATH)." >&2
    exit 1
  fi
done

BACKUP_DIR="${BACKUP_DIR:-${HOME}/.local/pikapi-runtime/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DUMP_FILE="${BACKUP_DIR}/pikapi-${TIMESTAMP}.dump"
TMP_FILE="${DUMP_FILE}.tmp"
CHECKSUM_FILE="${DUMP_FILE}.sha256"

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

cleanup() {
  rm -f "${TMP_FILE}"
}
trap cleanup EXIT

echo "[pikapi-backup] Starting PostgreSQL backup -> ${DUMP_FILE}"
pg_dump \
  --dbname="${DATABASE_URL}" \
  --format=custom \
  --compress=6 \
  --no-owner \
  --no-privileges \
  --file="${TMP_FILE}"

echo "[pikapi-backup] Verifying archive integrity with pg_restore --list"
TOC_LINES="$(pg_restore --list "${TMP_FILE}" | wc -l)"
if [[ "${TOC_LINES}" -lt 5 ]]; then
  echo "ERROR: Backup TOC looks empty (${TOC_LINES} lines); aborting." >&2
  exit 1
fi

mv "${TMP_FILE}" "${DUMP_FILE}"
chmod 600 "${DUMP_FILE}"

(cd "${BACKUP_DIR}" && sha256sum "$(basename "${DUMP_FILE}")" > "$(basename "${CHECKSUM_FILE}")")
chmod 600 "${CHECKSUM_FILE}"

SIZE_HUMAN="$(du -h "${DUMP_FILE}" | awk '{print $1}')"
echo "[pikapi-backup] Verified OK (${SIZE_HUMAN}, ${TOC_LINES} TOC entries): ${DUMP_FILE}"

if [[ "${RETENTION_DAYS}" =~ ^[0-9]+$ ]] && [[ "${RETENTION_DAYS}" -gt 0 ]]; then
  PRUNED="$(find "${BACKUP_DIR}" -maxdepth 1 -type f \( -name 'pikapi-*.dump' -o -name 'pikapi-*.dump.sha256' \) -mtime "+${RETENTION_DAYS}" -print -delete | wc -l)"
  if [[ "${PRUNED}" -gt 0 ]]; then
    echo "[pikapi-backup] Pruned ${PRUNED} expired backup file(s) older than ${RETENTION_DAYS} days"
  fi
fi
