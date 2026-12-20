'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const TIDB_DIR = path.join(ROOT, 'database', 'tidb');
const ROLLBACK_004_PATH = path.join(ROOT, 'docs', 'proposed_migrations', '004_down.sql');
const ROLLBACK_005_PATH = path.join(ROOT, 'docs', 'proposed_migrations', '005_down.sql');

function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function stripSqlLineComments(sql) {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
}

/**
 * Strict read-only static validator for `database/tidb/001..004_*.sql` and rollback `004_down.sql`.
 * Never connects to any database and never executes DDL.
 */
function validateTiDbMigrations() {
  const files = fs
    .readdirSync(TIDB_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const errors = [];
  const warnings = [];
  const manifests = [];
  let totalCreateTablesCore = 0;
  let totalCreateTablesDraft004 = 0;
  let totalCreateTablesDraft005 = 0;

  for (const file of files) {
    const abs = path.join(TIDB_DIR, file);
    const raw = fs.readFileSync(abs, 'utf8');
    const codeOnly = stripSqlLineComments(raw);
    const isDraft004 = file.startsWith('004_');
    const isDraft005 = file.startsWith('005_');

    if (raw.includes('\\r\\n')) {
      errors.push(`${file}: contains literal escaped \\r\\n sequence`);
    }
    if (!/SET\s+SESSION\s+time_zone\s*=\s*'\+07:00'/i.test(codeOnly)) {
      errors.push(`${file}: missing SET SESSION time_zone = '+07:00'`);
    }
    if (/CREATE\s+TRIGGER/i.test(codeOnly)) {
      errors.push(`${file}: forbidden CREATE TRIGGER found (unsupported on TiDB)`);
    }
    if (/SKIP\s+LOCKED/i.test(codeOnly)) {
      errors.push(`${file}: forbidden SKIP LOCKED found (unsupported on TiDB)`);
    }
    if (/GET_LOCK\s*\([^,]+,\s*0\s*\)/i.test(codeOnly)) {
      errors.push(`${file}: forbidden GET_LOCK(..., 0) found (TiDB requires timeout 1..3600)`);
    }
    if (/ON\s+DELETE\s+CASCADE/i.test(codeOnly)) {
      errors.push(`${file}: forbidden ON DELETE CASCADE found (violates ADR-LOCK-05)`);
    }
    if (/\bDECIMAL\s*\(/i.test(codeOnly) || /_cents\b/i.test(codeOnly)) {
      errors.push(`${file}: forbidden DECIMAL or *_cents column found (violates ADR-LOCK-01)`);
    }

    const createTables = codeOnly.match(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+\w+/gi) || [];
    const innodbDecls =
      codeOnly.match(/ENGINE=InnoDB\s+DEFAULT\s+CHARSET=utf8mb4\s+COLLATE=utf8mb4_unicode_ci/gi) || [];
    if (createTables.length !== innodbDecls.length) {
      errors.push(
        `${file}: ${createTables.length} CREATE TABLE statements vs ${innodbDecls.length} InnoDB utf8mb4_unicode_ci declarations`
      );
    }

    if (isDraft004) {
      totalCreateTablesDraft004 += createTables.length;
    } else if (isDraft005) {
      totalCreateTablesDraft005 += createTables.length;
    } else {
      totalCreateTablesCore += createTables.length;
    }

    if (/chk_uploaded_rooms_xor/i.test(codeOnly)) {
      warnings.push(
        `${file}: contains candidate chk_uploaded_rooms_xor CHECK — TiDB defaults tidb_enable_check_constraint=OFF; verify live with ops/scripts/verify_tidb_compatibility.js and keep app-layer assertUploadedRoomXor() mandatory.`
      );
    }

    manifests.push({
      file,
      classification: isDraft004
        ? 'DRAFT_UNAPPROVED'
        : isDraft005
          ? 'DRAFT_005_PUBLIC_EVAL'
          : 'CORE_20_TABLE_CANDIDATE',
      tableCount: createTables.length,
      checksumSha256: sha256(raw),
    });
  }

  let rollback004 = null;
  if (fs.existsSync(ROLLBACK_004_PATH)) {
    const rbSql = fs.readFileSync(ROLLBACK_004_PATH, 'utf8');
    rollback004 = {
      file: 'docs/proposed_migrations/004_down.sql',
      checksumSha256: sha256(rbSql),
      dropsNotificationsTable: /DROP\s+TABLE\s+IF\s+EXISTS\s+bank_payment_notifications/i.test(rbSql),
    };
    if (!rollback004.dropsNotificationsTable) {
      errors.push('004_down.sql: missing DROP TABLE IF EXISTS bank_payment_notifications');
    }
  } else {
    errors.push('Missing docs/proposed_migrations/004_down.sql rollback script');
  }

  let rollback005 = null;
  if (fs.existsSync(ROLLBACK_005_PATH)) {
    const rb5Sql = fs.readFileSync(ROLLBACK_005_PATH, 'utf8');
    rollback005 = {
      file: 'docs/proposed_migrations/005_down.sql',
      checksumSha256: sha256(rb5Sql),
      dropsReviewsAndCoupons:
        /DROP\s+TABLE\s+IF\s+EXISTS\s+product_reviews/i.test(rb5Sql) &&
        /DROP\s+TABLE\s+IF\s+EXISTS\s+coupons/i.test(rb5Sql),
      hasDestructiveWarning: /DATA-DESTRUCTIVE/i.test(rb5Sql) && /backup\/export/i.test(rb5Sql),
    };
    if (!rollback005.dropsReviewsAndCoupons) {
      errors.push('005_down.sql: missing DROP TABLE IF EXISTS product_reviews/coupons');
    }
    if (!rollback005.hasDestructiveWarning) {
      errors.push('005_down.sql: missing explicit DATA-DESTRUCTIVE backup/export warning');
    }
  } else {
    errors.push('Missing docs/proposed_migrations/005_down.sql rollback script');
  }

  if (totalCreateTablesCore !== 20) {
    errors.push(`Expected exactly 20 core tables in TiDB 001..003, found ${totalCreateTablesCore}`);
  }
  if (totalCreateTablesDraft004 !== 1) {
    errors.push(`Expected 1 new table (bank_payment_notifications) in draft 004, found ${totalCreateTablesDraft004}`);
  }
  if (totalCreateTablesDraft005 !== 2) {
    errors.push(`Expected 2 new tables (coupons, product_reviews) in draft 005, found ${totalCreateTablesDraft005}`);
  }

  return {
    ok: errors.length === 0,
    totalCoreTables: totalCreateTablesCore,
    totalDraft004Tables: totalCreateTablesDraft004,
    totalDraft005Tables: totalCreateTablesDraft005,
    errors,
    warnings,
    migrations: manifests,
    rollback004,
    rollback005,
  };
}

if (require.main === module) {
  const result = validateTiDbMigrations();
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

module.exports = Object.freeze({
  validateTiDbMigrations,
});
