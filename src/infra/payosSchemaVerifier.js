'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { acquirePoolConnection } = require('../config/dbPool');

const MIGRATION_004_VERSION = '004_unified_payments_bank_qr_and_payos_live.sql';
const CANONICAL_TIDB_004_SHA256 = 'bf243fb2348c3ddc1a5cca99054d1608225c8c28f6063ce7783b7629faaa804e';
const MIGRATION_004_SQL_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  'database',
  'tidb',
  MIGRATION_004_VERSION
);

function getExpectedMigration004Checksum() {
  try {
    if (fs.existsSync(MIGRATION_004_SQL_PATH)) {
      const raw = fs.readFileSync(MIGRATION_004_SQL_PATH);
      return crypto.createHash('sha256').update(raw).digest('hex');
    }
  } catch (_) {
    // Fall back to canonical pinned SHA-256 constant when SQL file is absent at runtime
  }
  return CANONICAL_TIDB_004_SHA256;
}

function normalizeRowValue(row, upperKey) {
  if (!row || typeof row !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(row, upperKey)) return row[upperKey];
  const lower = upperKey.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(row, lower)) return row[lower];
  return undefined;
}

function enumContainsValue(columnType, expectedValue) {
  const raw = String(columnType || '');
  if (!/^enum\s*\(/i.test(raw)) return false;
  const escaped = expectedValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`'${escaped}'`, 'i').test(raw);
}

/**
 * Queries MySQL/TiDB `information_schema` and `schema_migrations` directly (strictly READ-ONLY)
 * to prove migration 004 PayOS Live schema readiness before any live operation is allowed.
 *
 * Checks:
 *  1. `payments.payment_link_id` VARCHAR(>=128) NULL
 *  2. `payments.payos_order_code` BIGINT UNSIGNED NULL
 *  3. `payments.checkout_url` VARCHAR(>=512) NULL
 *  4. `payments.provider_mode` ENUM includes 'PAYOS_LIVE'
 *  5. Unique index `uq_payments_payment_link_id` on exactly `['payment_link_id']` (NON_UNIQUE=0)
 *  6. Unique index `uq_payments_payos_order_code` on exactly `['payos_order_code']` (NON_UNIQUE=0)
 *  7. `schema_migrations` contains `004_unified_payments_bank_qr_and_payos_live.sql` with exact SHA-256
 *
 * Fails closed on any missing/incompatible column, index, enum value, migration row, or checksum drift.
 */
async function verifyPayOsLiveSchema004(pool, options = {}) {
  const expectedChecksum = String(options.expectedChecksum || getExpectedMigration004Checksum()).toLowerCase();
  const expectedVersion = String(options.expectedVersion || MIGRATION_004_VERSION);
  const reasons = [];

  if (!pool) {
    return {
      ok: false,
      code: 'PAYOS_LIVE_SCHEMA_POOL_MISSING',
      reasons: ['DATABASE_POOL_UNAVAILABLE'],
    };
  }

  const isManagedPool =
    typeof pool.getPoolConfigSnapshot === 'function' && typeof pool.getRuntimeMetrics === 'function';

  async function runQuery(sql, params = []) {
    if (isManagedPool) {
      const lease = await acquirePoolConnection(pool);
      try {
        const res = await lease.querySql(sql, params);
        lease.releaseOnce();
        return res;
      } catch (err) {
        if (typeof lease.destroyOnce === 'function') lease.destroyOnce();
        else if (typeof lease.releaseOnce === 'function') lease.releaseOnce();
        throw err;
      }
    }
    if (typeof pool.query !== 'function') {
      throw Object.assign(new Error('Pool query interface unavailable'), { code: 'POOL_QUERY_UNAVAILABLE' });
    }
    return pool.query(sql, params);
  }

  try {
    const [colRowsRaw] = await runQuery(
      `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'payments'
          AND COLUMN_NAME IN ('payment_link_id', 'payos_order_code', 'checkout_url', 'provider_mode')`
    );
    const colsByName = new Map();
    for (const r of Array.isArray(colRowsRaw) ? colRowsRaw : []) {
      const name = String(normalizeRowValue(r, 'COLUMN_NAME') || '').toLowerCase();
      if (name) colsByName.set(name, r);
    }

    const linkCol = colsByName.get('payment_link_id');
    if (!linkCol) {
      reasons.push('MISSING_COLUMN:payments.payment_link_id');
    } else {
      const dt = String(normalizeRowValue(linkCol, 'DATA_TYPE') || '').toLowerCase();
      const maxLen = Number(normalizeRowValue(linkCol, 'CHARACTER_MAXIMUM_LENGTH') || 0);
      const nullable = String(normalizeRowValue(linkCol, 'IS_NULLABLE') || '').toUpperCase();
      if (dt !== 'varchar' || maxLen < 128 || nullable !== 'YES') {
        reasons.push(`INCOMPATIBLE_COLUMN:payments.payment_link_id(${dt},${maxLen},nullable=${nullable})`);
      }
    }

    const codeCol = colsByName.get('payos_order_code');
    if (!codeCol) {
      reasons.push('MISSING_COLUMN:payments.payos_order_code');
    } else {
      const dt = String(normalizeRowValue(codeCol, 'DATA_TYPE') || '').toLowerCase();
      const ct = String(normalizeRowValue(codeCol, 'COLUMN_TYPE') || '').toLowerCase();
      const nullable = String(normalizeRowValue(codeCol, 'IS_NULLABLE') || '').toUpperCase();
      if (dt !== 'bigint' || !ct.includes('unsigned') || nullable !== 'YES') {
        reasons.push(`INCOMPATIBLE_COLUMN:payments.payos_order_code(${ct},nullable=${nullable})`);
      }
    }

    const urlCol = colsByName.get('checkout_url');
    if (!urlCol) {
      reasons.push('MISSING_COLUMN:payments.checkout_url');
    } else {
      const dt = String(normalizeRowValue(urlCol, 'DATA_TYPE') || '').toLowerCase();
      const maxLen = Number(normalizeRowValue(urlCol, 'CHARACTER_MAXIMUM_LENGTH') || 0);
      const nullable = String(normalizeRowValue(urlCol, 'IS_NULLABLE') || '').toUpperCase();
      if (dt !== 'varchar' || maxLen < 512 || nullable !== 'YES') {
        reasons.push(`INCOMPATIBLE_COLUMN:payments.checkout_url(${dt},${maxLen},nullable=${nullable})`);
      }
    }

    const modeCol = colsByName.get('provider_mode');
    if (!modeCol) {
      reasons.push('MISSING_COLUMN:payments.provider_mode');
    } else {
      const ct = String(normalizeRowValue(modeCol, 'COLUMN_TYPE') || '');
      if (!enumContainsValue(ct, 'PAYOS_LIVE')) {
        reasons.push('MISSING_ENUM_VALUE:payments.provider_mode:PAYOS_LIVE');
      }
    }

    // Verify exact UNIQUE index names, NON_UNIQUE=0, and exact ordered column list
    const [idxRowsRaw] = await runQuery(
      `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'payments'
          AND INDEX_NAME IN ('uq_payments_payment_link_id', 'uq_payments_payos_order_code')
        ORDER BY INDEX_NAME ASC, SEQ_IN_INDEX ASC`
    );
    const indexes = new Map();
    for (const r of Array.isArray(idxRowsRaw) ? idxRowsRaw : []) {
      const idxName = String(normalizeRowValue(r, 'INDEX_NAME') || '').toLowerCase();
      if (!idxName) continue;
      if (!indexes.has(idxName)) {
        indexes.set(idxName, { nonUnique: Number(normalizeRowValue(r, 'NON_UNIQUE')), columns: [] });
      }
      const entry = indexes.get(idxName);
      entry.nonUnique = Number(normalizeRowValue(r, 'NON_UNIQUE'));
      entry.columns.push(String(normalizeRowValue(r, 'COLUMN_NAME') || '').toLowerCase());
    }

    const requiredIndexes = [
      { name: 'uq_payments_payment_link_id', cols: ['payment_link_id'] },
      { name: 'uq_payments_payos_order_code', cols: ['payos_order_code'] },
    ];
    for (const reqIdx of requiredIndexes) {
      const found = indexes.get(reqIdx.name);
      if (!found) {
        reasons.push(`MISSING_UNIQUE_INDEX:payments.${reqIdx.name}`);
      } else if (found.nonUnique !== 0) {
        reasons.push(`INDEX_NOT_UNIQUE:payments.${reqIdx.name}`);
      } else if (
        found.columns.length !== reqIdx.cols.length ||
        reqIdx.cols.some((c, i) => found.columns[i] !== c)
      ) {
        reasons.push(`INDEX_COLUMN_MISMATCH:payments.${reqIdx.name}(${found.columns.join(',')})`);
      }
    }

    // Verify migration 004 record & exact SHA-256 checksum in schema_migrations
    const [smRowsRaw] = await runQuery(
      'SELECT version, checksum_sha256 FROM schema_migrations WHERE version = ? LIMIT 1',
      [expectedVersion]
    );
    const smRow = Array.isArray(smRowsRaw) && smRowsRaw[0] ? smRowsRaw[0] : null;
    if (!smRow) {
      reasons.push(`MISSING_SCHEMA_MIGRATION:${expectedVersion}`);
    } else {
      const actualSha = String(normalizeRowValue(smRow, 'CHECKSUM_SHA256') || '').toLowerCase();
      if (actualSha !== expectedChecksum) {
        reasons.push(`MIGRATION_CHECKSUM_MISMATCH:${expectedVersion}`);
      }
    }

    if (reasons.length > 0) {
      return {
        ok: false,
        code: 'PAYOS_LIVE_SCHEMA_MISMATCH',
        version: expectedVersion,
        expectedChecksumSha256: expectedChecksum,
        reasons,
      };
    }

    return {
      ok: true,
      code: 'PAYOS_LIVE_SCHEMA_VERIFIED',
      version: expectedVersion,
      checksumSha256: expectedChecksum,
      checkedColumns: ['payment_link_id', 'payos_order_code', 'checkout_url', 'provider_mode'],
      checkedUniqueIndexes: ['uq_payments_payment_link_id', 'uq_payments_payos_order_code'],
      providerModeHasPayOsLive: true,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'PAYOS_LIVE_SCHEMA_QUERY_FAILED',
      reasons: [String((err && err.code) || 'SCHEMA_QUERY_ERROR')],
    };
  }
}

module.exports = Object.freeze({
  MIGRATION_004_VERSION,
  CANONICAL_TIDB_004_SHA256,
  getExpectedMigration004Checksum,
  verifyPayOsLiveSchema004,
});
