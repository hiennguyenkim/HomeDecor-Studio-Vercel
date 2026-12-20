'use strict';

require('../../src/config/timezone');

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../../src/config/env');
const { createDatabasePool, acquirePoolConnection, closePoolGracefully } = require('../../src/config/dbPool');

const ROOT = path.resolve(__dirname, '..', '..');

// FK-safe topological order for the 20 core tables (optional bank_payment_notifications included if present)
const CORE_TOPO_ORDER = Object.freeze([
  'schema_migrations',
  'users',
  'categories',
  'products',
  'combos',
  'combo_items',
  'asset_readiness_registry',
  'audit_logs',
  'consent_audit_logs',
  'user_sessions',
  'cart_items',
  'orders',
  'order_items',
  'payments',
  'payment_webhook_events',
  'idempotency_keys',
  'inventory_logs',
  'room_drafts',
  'uploaded_rooms',
  'core_outbox_events',
]);

function sha256(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function assertOutsideRepo(targetPath) {
  const abs = path.resolve(targetPath);
  const rel = path.relative(ROOT, abs);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw Object.assign(
      new Error(`REFUSED: backup file must NEVER be written inside the repository tree (${abs}).`),
      { code: 'BACKUP_INSIDE_REPO_FORBIDDEN' }
    );
  }
  return abs;
}

function normalizeRowValueForHash(val) {
  if (val === undefined || val === null) return null;
  if (val instanceof Date) return val.toISOString();
  if (Buffer.isBuffer(val)) return `buf:${val.toString('hex')}`;
  if (typeof val === 'bigint') return val.toString(10);
  if (typeof val === 'object') {
    const sorted = {};
    for (const k of Object.keys(val).sort()) {
      sorted[k] = normalizeRowValueForHash(val[k]);
    }
    return sorted;
  }
  return val;
}

function normalizeRowValueForInsert(val) {
  if (val === undefined || val === null) return null;
  if (val instanceof Date) {
    const shifted = new Date(val.getTime() + 7 * 3600 * 1000);
    return shifted.toISOString().replace('T', ' ').slice(0, 23);
  }
  if (typeof val === 'object' && !Buffer.isBuffer(val)) {
    return JSON.stringify(val);
  }
  return val;
}

function computeCanonicalTableHash(rows, pkColumns) {
  const normalized = rows.map((row) => {
    const sorted = {};
    for (const k of Object.keys(row).sort()) {
      sorted[k] = normalizeRowValueForHash(row[k]);
    }
    return sorted;
  });
  // Sort deterministically by PK column values (handles strings, numbers, composite PKs)
  normalized.sort((a, b) => {
    for (const pk of pkColumns) {
      const av = a[pk] === null || a[pk] === undefined ? '' : String(a[pk]);
      const bv = b[pk] === null || b[pk] === undefined ? '' : String(b[pk]);
      if (av !== bv) return av < bv ? -1 : 1;
    }
    return 0;
  });
  return sha256(JSON.stringify(normalized));
}

async function getPrimaryKeyColumns(queryFn, dbName, tableName) {
  const [rows] = await queryFn(
    `SELECT COLUMN_NAME
     FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY'
     ORDER BY ORDINAL_POSITION ASC`,
    [dbName, tableName]
  );
  if (!Array.isArray(rows) || rows.length === 0) {
    throw Object.assign(
      new Error(`Table ${dbName}.${tableName} lacks a PRIMARY KEY for deterministic export hashing`),
      { code: 'MISSING_PRIMARY_KEY' }
    );
  }
  return rows.map((r) => r.COLUMN_NAME);
}

async function exportDatabaseBackup({ queryFn, dbName, outputDir }) {
  const safeDir = assertOutsideRepo(outputDir);
  const [tblRows] = await queryFn(
    'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME ASC',
    [dbName]
  );
  const existing = new Set((tblRows || []).map((r) => r.TABLE_NAME));
  const orderedTables = CORE_TOPO_ORDER.filter((t) => existing.has(t));
  if (existing.has('bank_payment_notifications')) {
    orderedTables.push('bank_payment_notifications');
  }
  for (const t of existing) {
    if (!orderedTables.includes(t)) orderedTables.push(t);
  }

  const [[meta]] = await queryFn('SELECT VERSION() AS version');
  const ddl = {};
  const primaryKeys = {};
  const rowCounts = {};
  const rowHashes = {};
  const rows = {};

  for (const t of orderedTables) {
    const pkCols = await getPrimaryKeyColumns(queryFn, dbName, t);
    primaryKeys[t] = pkCols;
    const [[showRow]] = await queryFn(`SHOW CREATE TABLE \`${dbName}\`.\`${t}\``);
    ddl[t] = showRow['Create Table'];
    const orderBy = pkCols.map((c) => `\`${c}\` ASC`).join(', ');
    const [dataRows] = await queryFn(`SELECT * FROM \`${dbName}\`.\`${t}\` ORDER BY ${orderBy}`);
    rows[t] = dataRows;
    rowCounts[t] = dataRows.length;
    rowHashes[t] = computeCanonicalTableHash(dataRows, pkCols);
  }

  fs.mkdirSync(safeDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(safeDir, `${dbName}_backup_${stamp}.json`);
  const payload = JSON.stringify(
    {
      formatVersion: 2,
      exportedAt: new Date().toISOString(),
      sourceDatabase: dbName,
      sourceVersion: meta ? meta.version : null,
      tableOrder: orderedTables,
      primaryKeys,
      rowCounts,
      rowHashes,
      ddl,
      rows,
    },
    null,
    2
  );
  fs.writeFileSync(backupFile, payload, { encoding: 'utf8', mode: 0o600 });
  const fileSha = sha256(fs.readFileSync(backupFile));
  const shaFile = `${backupFile}.sha256`;
  fs.writeFileSync(shaFile, `${fileSha}  ${path.basename(backupFile)}\n`, { encoding: 'utf8', mode: 0o600 });

  return {
    backupFile,
    shaFile,
    bytes: Buffer.byteLength(payload, 'utf8'),
    fileSha256: fileSha,
    tableCount: orderedTables.length,
    rowCounts,
    rowHashes,
  };
}

async function restoreAndVerifyCanary({ queryFn, backupFile, canaryDb }) {
  if (!String(canaryDb || '').startsWith('hds_canary_')) {
    throw Object.assign(
      new Error(`REFUSED: restore rehearsal target must start with "hds_canary_", got "${canaryDb}".`),
      { code: 'RESTORE_TARGET_NOT_CANARY' }
    );
  }
  assertOutsideRepo(backupFile);
  const shaFile = `${backupFile}.sha256`;
  const expectedFileSha = fs.readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0];
  const actualFileSha = sha256(fs.readFileSync(backupFile));
  if (actualFileSha !== expectedFileSha) {
    throw Object.assign(new Error('Backup file SHA-256 mismatch'), { code: 'BACKUP_CHECKSUM_MISMATCH' });
  }
  const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));

  await queryFn(`USE \`${canaryDb}\``);
  await queryFn("SET SESSION time_zone = '+07:00'");
  for (const t of backup.tableOrder) {
    await queryFn(backup.ddl[t]);
  }
  const mismatchedTables = [];
  const verifiedRowHashes = {};
  for (const t of backup.tableOrder) {
    const pkCols = backup.primaryKeys[t];
    for (const row of backup.rows[t]) {
      const cols = Object.keys(row);
      await queryFn(
        `INSERT INTO \`${canaryDb}\`.\`${t}\` (${cols.map((c) => `\`${c}\``).join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
        cols.map((c) => normalizeRowValueForInsert(row[c]))
      );
    }
    const orderBy = pkCols.map((c) => `\`${c}\` ASC`).join(', ');
    const [restoredRows] = await queryFn(`SELECT * FROM \`${canaryDb}\`.\`${t}\` ORDER BY ${orderBy}`);
    const hash = computeCanonicalTableHash(restoredRows, pkCols);
    verifiedRowHashes[t] = hash;
    if (restoredRows.length !== backup.rowCounts[t] || hash !== backup.rowHashes[t]) {
      mismatchedTables.push({
        table: t,
        expectedCount: backup.rowCounts[t],
        actualCount: restoredRows.length,
        expectedHash: backup.rowHashes[t],
        actualHash: hash,
      });
    }
  }
  if (mismatchedTables.length > 0) {
    throw Object.assign(
      new Error(`Restore hash mismatch on ${mismatchedTables.length} table(s)`),
      { code: 'RESTORE_HASH_MISMATCH', mismatchedTables }
    );
  }
  return {
    ok: true,
    canaryDb,
    tableCount: backup.tableOrder.length,
    allCountsAndHashesMatch: true,
    rowHashes: verifiedRowHashes,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const outArg = args.find((a) => a.startsWith('--output-dir='));
  const outputDir = outArg
    ? outArg.slice('--output-dir='.length).trim()
    : path.join(process.env.LOCALAPPDATA || process.env.TMPDIR || '/tmp', 'hds-tidb-backups');
  const restoreArg = args.find((a) => a.startsWith('--verify-restore-db='));
  const restoreDb = restoreArg ? restoreArg.slice('--verify-restore-db='.length).trim() : null;
  const backupArg = args.find((a) => a.startsWith('--backup-file='));
  const backupFileIn = backupArg ? backupArg.slice('--backup-file='.length).trim() : null;

  const cfg = loadConfig({
    ...process.env,
    NODE_ENV: process.env.NODE_ENV || 'development',
    DB_ENABLED: 'true',
    DB_REQUIRE_SCHEMA: 'true',
    DB_DIALECT: 'tidb',
  });
  const pool = createDatabasePool({
    host: cfg.db.host,
    port: cfg.db.port,
    user: cfg.db.user,
    password: cfg.db.password,
    database: cfg.db.database,
    dialect: 'tidb',
    connectionLimit: 1,
    connectTimeout: cfg.db.connectTimeoutMs,
    ssl: cfg.db.ssl,
    sslCaPem: cfg.db.sslCaPem,
    sslCaPath: cfg.db.sslCaPath,
    sslVerifyIdentity: cfg.db.sslVerifyIdentity,
  });

  try {
    const lease = await acquirePoolConnection(pool, { acquireTimeoutMs: 8000 });
    try {
      if (restoreDb && backupFileIn) {
        const res = await restoreAndVerifyCanary({
          queryFn: (sql, params) => lease.querySql(sql, params),
          backupFile: backupFileIn,
          canaryDb: restoreDb,
        });
        console.log(JSON.stringify(res, null, 2));
      } else {
        const exported = await exportDatabaseBackup({
          queryFn: (sql, params) => lease.querySql(sql, params),
          dbName: cfg.db.database,
          outputDir,
        });
        console.log(JSON.stringify({ ok: true, mode: 'EXPORT_READ_ONLY', ...exported }, null, 2));
      }
      lease.releaseOnce();
    } finally {
      if (!lease.isClosed()) {
        try { lease.destroyOnce('CLEANUP'); } catch (_) {}
      }
    }
  } finally {
    await closePoolGracefully(pool);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(JSON.stringify({ ok: false, code: err.code || 'ERROR', message: err.message }));
    process.exit(1);
  });
}

module.exports = Object.freeze({
  CORE_TOPO_ORDER,
  assertOutsideRepo,
  computeCanonicalTableHash,
  exportDatabaseBackup,
  restoreAndVerifyCanary,
});
