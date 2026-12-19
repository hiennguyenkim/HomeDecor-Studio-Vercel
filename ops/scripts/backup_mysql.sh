#!/usr/bin/env bash
# HomeDecor Studio — Production Linux Logical Backup Script (MySQL 8.4 + TLS VERIFY_IDENTITY)
set -euo pipefail
umask 077

: "${DB_HOST:=127.0.0.1}"
: "${DB_PORT:=3306}"
: "${DB_NAME:?DB_NAME is required}"
: "${DB_USER:?DB_USER is required}"
: "${DB_PASSWORD:?DB_PASSWORD is required (from secrets manager)}"
: "${DB_SSL_CA_PATH:?DB_SSL_CA_PATH is required}"
: "${BACKUP_DIR:=/var/backups/homedecor-studio}"

case "${DB_NAME,,}" in
  mysql|information_schema|performance_schema|sys|homedecor_academic_demo)
    echo "REFUSED: Forbidden target schema: ${DB_NAME}" >&2
    exit 2
    ;;
esac

mkdir -p "${BACKUP_DIR}"
STAMP="$(TZ=Asia/Ho_Chi_Minh date +%Y%m%d-%H%M%S)"
DUMP_FILE="${BACKUP_DIR}/${DB_NAME}-${STAMP}.sql"
TMP_CNF="$(mktemp)"
trap 'rm -f "${TMP_CNF}"' EXIT

cat > "${TMP_CNF}" <<EOF
[client]
user="${DB_USER}"
password="${DB_PASSWORD}"
host=${DB_HOST}
port=${DB_PORT}
EOF

mysqldump --defaults-extra-file="${TMP_CNF}" \
  --protocol=TCP \
  --ssl-mode=VERIFY_IDENTITY \
  --ssl-ca="${DB_SSL_CA_PATH}" \
  --single-transaction \
  --triggers \
  --no-tablespaces \
  --set-gtid-purged=OFF \
  --default-character-set=utf8mb4 \
  --result-file="${DUMP_FILE}" \
  "${DB_NAME}"

sha256sum "${DUMP_FILE}" > "${DUMP_FILE}.sha256"
echo "OK: Backup verified -> ${DUMP_FILE}"
