#!/usr/bin/env bash
# HomeDecor Studio — Production Linux Restore Script (SHA-256 Verified + TLS VERIFY_IDENTITY)
set -euo pipefail
umask 077

DUMP_FILE="${1:?Usage: restore_mysql.sh <dump.sql>}"
SHA_FILE="${DUMP_FILE}.sha256"

: "${DB_HOST:=127.0.0.1}"
: "${DB_PORT:=3306}"
: "${DB_NAME:?DB_NAME is required}"
: "${DB_USER:?DB_USER is required}"
: "${DB_PASSWORD:?DB_PASSWORD is required}"
: "${DB_SSL_CA_PATH:?DB_SSL_CA_PATH is required}"
: "${CONFIRM_RESTORE_SCHEMA:?Set CONFIRM_RESTORE_SCHEMA=${DB_NAME} to confirm destructive restore}"

if [[ "${CONFIRM_RESTORE_SCHEMA}" != "${DB_NAME}" ]]; then
  echo "REFUSED: CONFIRM_RESTORE_SCHEMA does not match DB_NAME (${DB_NAME})." >&2
  exit 2
fi

sha256sum -c "${SHA_FILE}"

TMP_CNF="$(mktemp)"
trap 'rm -f "${TMP_CNF}"' EXIT

cat > "${TMP_CNF}" <<EOF
[client]
user="${DB_USER}"
password="${DB_PASSWORD}"
host=${DB_HOST}
port=${DB_PORT}
EOF

mysql --defaults-extra-file="${TMP_CNF}" \
  --protocol=TCP \
  --ssl-mode=VERIFY_IDENTITY \
  --ssl-ca="${DB_SSL_CA_PATH}" \
  --default-character-set=utf8mb4 \
  "${DB_NAME}" < "${DUMP_FILE}"

echo "OK: Restored ${DB_NAME} from ${DUMP_FILE}"
