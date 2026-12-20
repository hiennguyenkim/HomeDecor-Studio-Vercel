'use strict';

require('../../src/config/timezone');

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { FORBIDDEN_DB_NAMES, loadConfig } = require('../../src/config/env');
const { createDatabasePool, acquirePoolConnection, closePoolGracefully } = require('../../src/config/dbPool');
const { splitSqlStatements } = require('../../database/migrate');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATION_004_VERSION = '004_unified_payments_bank_qr_and_payos_live.sql';
const MIGRATION_004_PATH = path.join(ROOT, 'database', 'tidb', MIGRATION_004_VERSION);
const EXPECTED_MIGRATION_004_SHA256 = 'bf243fb2348c3ddc1a5cca99054d1608225c8c28f6063ce7783b7629faaa804e';
const ROLLBACK_004_PATH = path.join(ROOT, 'docs', 'proposed_migrations', '004_down.sql');

const BLOCKED_TARGET_SCHEMAS = new Set([
  ...FORBIDDEN_DB_NAMES,
  'hds_rc_disposable_test',
  'homedecor_studio_prod',
]);

function sha256(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function normType(t) {
  return String(t || '').trim().toLowerCase().replace(/\s+/g, '');
}

function normColInfo(row) {
  if (!row) return null;
  return {
    type: normType(row.COLUMN_TYPE),
    nullable: String(row.IS_NULLABLE || '').toUpperCase() === 'YES',
    defaultVal: row.COLUMN_DEFAULT === undefined || row.COLUMN_DEFAULT === null ? null : String(row.COLUMN_DEFAULT),
  };
}

function assertPathOutsideRepo(targetPath, label) {
  const abs = path.resolve(targetPath);
  const rel = path.relative(ROOT, abs);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw Object.assign(
      new Error(`REFUSED: ${label} must reside outside the repository tree (${abs}).`),
      { code: 'CHECKPOINT_INSIDE_REPO_FORBIDDEN' }
    );
  }
  return abs;
}

/**
 * Queries information_schema for exact column, index, table, and FK state of migration 004 targets.
 */
async function introspectTarget(queryFn, dbName) {
  const [cols] = await queryFn(
    `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('orders', 'payments', 'bank_payment_notifications')
     ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    [dbName]
  );
  const [idxs] = await queryFn(
    `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('payments', 'bank_payment_notifications')
     ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    [dbName]
  );
  const [tables] = await queryFn(
    `SELECT TABLE_NAME
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'bank_payment_notifications'`,
    [dbName]
  );
  const [fks] = await queryFn(
    `SELECT kcu.CONSTRAINT_NAME, kcu.COLUMN_NAME, kcu.REFERENCED_TABLE_NAME, rc.DELETE_RULE
     FROM information_schema.KEY_COLUMN_USAGE kcu
     JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
       ON rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
     WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME = 'bank_payment_notifications'`,
    [dbName]
  );

  const columns = new Map();
  for (const r of cols || []) {
    columns.set(`${r.TABLE_NAME}.${r.COLUMN_NAME}`, normColInfo(r));
  }
  const indexes = new Map();
  for (const r of idxs || []) {
    const key = `${r.TABLE_NAME}.${r.INDEX_NAME}`;
    if (!indexes.has(key)) {
      indexes.set(key, { unique: Number(r.NON_UNIQUE) === 0, cols: [] });
    }
    indexes.get(key).cols.push(r.COLUMN_NAME);
  }
  return {
    columns,
    indexes,
    hasBpnTable: Array.isArray(tables) && tables.length > 0,
    bpnFks: Array.isArray(fks) ? fks : [],
  };
}

function matchColumn(expected) {
  return (state) => {
    const actual = state.columns.get(`${expected.table}.${expected.column}`);
    if (!actual) return { status: 'ABSENT' };
    const typeOk = actual.type === normType(expected.type);
    const nullOk = actual.nullable === expected.nullable;
    const defOk =
      expected.defaultVal === undefined
        ? true
        : (actual.defaultVal === null ? null : actual.defaultVal.replace(/^'|'$/g, '')) === expected.defaultVal;
    if (typeOk && nullOk && defOk) {
      return { status: 'MATCH' };
    }
    return {
      status: 'DRIFT',
      detail: { expected, actual },
    };
  };
}

function matchUniqueIndex(table, indexName, columnName) {
  return (state) => {
    const actual = state.indexes.get(`${table}.${indexName}`);
    if (!actual) return { status: 'ABSENT' };
    if (actual.unique && actual.cols.length === 1 && actual.cols[0] === columnName) {
      return { status: 'MATCH' };
    }
    return {
      status: 'DRIFT',
      detail: { expected: { unique: true, cols: [columnName] }, actual },
    };
  };
}

const EXPECTED_BPN_COLUMNS = Object.freeze([
  ['source_event_id', 'varchar(160)', false],
  ['source', "enum('BANK_WEBHOOK','GMAIL_API')", false],
  ['bank_transaction_id', 'varchar(128)', true],
  ['direction', "enum('INCOMING','OUTGOING','UNKNOWN')", false],
  ['amount_vnd', 'bigint', true],
  ['payment_reference', 'varchar(64)', true],
  ['recipient_account_hash', 'char(64)', true],
  ['sender_trusted', 'tinyint(1)', false],
  ['payload_hash', 'char(64)', false],
  [
    'outcome',
    "enum('APPLIED','DUPLICATE_SOURCE_EVENT','DUPLICATE_BANK_TX','UNTRUSTED_SOURCE','IGNORED_OUTGOING','WRONG_BENEFICIARY','UNMATCHED_REFERENCE','AMOUNT_MISMATCH','PAYMENT_EXPIRED','ORDER_NOT_ELIGIBLE','MANUAL_REVIEW')",
    false,
  ],
  ['order_id', 'varchar(36)', true],
  ['occurred_at', 'datetime(3)', true],
  ['received_at', 'datetime(3)', false],
]);

function checkBpnTable(state) {
  if (!state.hasBpnTable) return { status: 'ABSENT' };
  const missing = [];
  const drifted = [];
  for (const [col, type, nullable] of EXPECTED_BPN_COLUMNS) {
    const actual = state.columns.get(`bank_payment_notifications.${col}`);
    if (!actual) {
      missing.push(col);
      continue;
    }
    // TiDB may render BIGINT as bigint or bigint(20) depending on version
    const normActualType = actual.type.replace(/^bigint\(\d+\)$/, 'bigint').replace(/^tinyint\(1\)$/, 'tinyint(1)');
    if (normActualType !== normType(type) || actual.nullable !== nullable) {
      drifted.push({ col, expectedType: type, actualType: actual.type, expectedNullable: nullable, actualNullable: actual.nullable });
    }
  }
  const hasFk = state.bpnFks.some(
    (fk) =>
      fk.CONSTRAINT_NAME === 'fk_bpn_order' &&
      fk.COLUMN_NAME === 'order_id' &&
      fk.REFERENCED_TABLE_NAME === 'orders' &&
      String(fk.DELETE_RULE || '').toUpperCase() === 'RESTRICT'
  );
  const pk = state.indexes.get('bank_payment_notifications.PRIMARY');
  const pkOk = Boolean(pk && pk.unique && pk.cols.length === 1 && pk.cols[0] === 'source_event_id');
  if (missing.length || drifted.length || !hasFk || !pkOk) {
    return { status: 'DRIFT', detail: { missing, drifted, hasFk, pkOk } };
  }
  return { status: 'MATCH' };
}

/**
 * Loads the official 18-statement canonical TiDB migration 004 and pairs each of its 16 DDL
 * statements with strict pre/post information_schema introspection checks.
 */
function buildMigration004Steps({ sqlText = null, expectedSha256 = EXPECTED_MIGRATION_004_SHA256 } = {}) {
  const raw = sqlText !== null ? sqlText : fs.readFileSync(MIGRATION_004_PATH, 'utf8');
  const actualSha = sha256(raw);
  if (expectedSha256 && actualSha !== expectedSha256) {
    throw Object.assign(
      new Error(`Migration 004 SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`),
      { code: 'MIGRATION_004_CHECKSUM_MISMATCH' }
    );
  }
  const stmts = splitSqlStatements(raw);
  if (stmts.length !== 18) {
    throw Object.assign(
      new Error(`Expected exactly 18 statements in canonical TiDB migration 004, got ${stmts.length}`),
      { code: 'MIGRATION_004_STATEMENT_COUNT_INVALID' }
    );
  }
  const specs = [
    { id: '01_orders_payment_method_enum', stmtIdx: 2, check: matchColumn({ table: 'orders', column: 'payment_method', type: "enum('COD','PAYOS','BANK_TRANSFER_QR')", nullable: false }) },
    { id: '02_payments_method_enum', stmtIdx: 3, check: matchColumn({ table: 'payments', column: 'method', type: "enum('COD','PAYOS','BANK_TRANSFER_QR')", nullable: false }) },
    { id: '03_payments_provider_mode_enum', stmtIdx: 4, check: matchColumn({ table: 'payments', column: 'provider_mode', type: "enum('COD_LOCAL','SIMULATED_SANDBOX','PAYOS_LIVE','BANK_QR_AUTO')", nullable: false }) },
    { id: '04_payments_add_payment_reference', stmtIdx: 5, check: matchColumn({ table: 'payments', column: 'payment_reference', type: 'varchar(64)', nullable: true }) },
    { id: '05_payments_add_payment_link_id', stmtIdx: 6, check: matchColumn({ table: 'payments', column: 'payment_link_id', type: 'varchar(128)', nullable: true }) },
    { id: '06_payments_add_payos_order_code', stmtIdx: 7, check: (st) => {
      const actual = st.columns.get('payments.payos_order_code');
      if (!actual) return { status: 'ABSENT' };
      const t = actual.type.replace(/^bigint\(\d+\)unsigned$/, 'bigintunsigned');
      return t === 'bigintunsigned' && actual.nullable
        ? { status: 'MATCH' }
        : { status: 'DRIFT', detail: { expected: 'bigint unsigned NULL', actual } };
    } },
    { id: '07_payments_add_checkout_url', stmtIdx: 8, check: matchColumn({ table: 'payments', column: 'checkout_url', type: 'varchar(512)', nullable: true }) },
    { id: '08_payments_add_qr_code', stmtIdx: 9, check: matchColumn({ table: 'payments', column: 'qr_code', type: 'text', nullable: true }) },
    { id: '09_payments_add_bank_bin', stmtIdx: 10, check: matchColumn({ table: 'payments', column: 'bank_bin', type: 'varchar(16)', nullable: true }) },
    { id: '10_payments_add_beneficiary_account_masked', stmtIdx: 11, check: matchColumn({ table: 'payments', column: 'beneficiary_account_masked', type: 'varchar(32)', nullable: true }) },
    { id: '11_payments_add_reconciliation_source', stmtIdx: 12, check: matchColumn({ table: 'payments', column: 'reconciliation_source', type: "enum('NONE','PAYOS_WEBHOOK','BANK_WEBHOOK','GMAIL_API','ADMIN_MANUAL')", nullable: false, defaultVal: 'NONE' }) },
    { id: '12_payments_add_expires_at', stmtIdx: 13, check: matchColumn({ table: 'payments', column: 'expires_at', type: 'datetime(3)', nullable: true }) },
    { id: '13_payments_uq_payment_reference', stmtIdx: 14, check: matchUniqueIndex('payments', 'uq_payments_payment_reference', 'payment_reference') },
    { id: '14_payments_uq_payment_link_id', stmtIdx: 15, check: matchUniqueIndex('payments', 'uq_payments_payment_link_id', 'payment_link_id') },
    { id: '15_payments_uq_payos_order_code', stmtIdx: 16, check: matchUniqueIndex('payments', 'uq_payments_payos_order_code', 'payos_order_code') },
    { id: '16_create_bank_payment_notifications', stmtIdx: 17, check: checkBpnTable },
  ];

  return {
    version: MIGRATION_004_VERSION,
    checksumSha256: actualSha,
    statementCount: stmts.length,
    preambleSql: [stmts[0], stmts[1]],
    ddlSteps: specs.map((sp) => ({
      id: sp.id,
      sql: stmts[sp.stmtIdx],
      check: sp.check,
      isModifyEnum: sp.id.endsWith('_enum'),
    })),
  };
}

function writeCheckpoint(checkpointFile, data) {
  if (!checkpointFile) return;
  fs.mkdirSync(path.dirname(checkpointFile), { recursive: true });
  fs.writeFileSync(checkpointFile, JSON.stringify(data, null, 2), 'utf8');
}

/**
 * Pure resume-safe migration executor (unit-testable with mocked queryFn & introspectFn).
 * Never writes `schema_migrations` until ALL 16 DDL steps are verified MATCH.
 */
async function runResumeSafeMigration004({
  dbName,
  queryFn,
  plan = buildMigration004Steps(),
  introspectFn = introspectTarget,
  checkpointFile = null,
}) {
  const safeCheckpoint = checkpointFile ? assertPathOutsideRepo(checkpointFile, 'checkpointFile') : null;
  const startedAt = new Date().toISOString();
  const stepLog = [];

  const checkpoint = {
    version: plan.version,
    checksumSha256: plan.checksumSha256,
    database: dbName,
    startedAt,
    completedAllSteps: false,
    schemaMigrationsRecorded: false,
    steps: stepLog,
  };

  for (const preamble of plan.preambleSql) {
    await queryFn(preamble);
  }

  for (const step of plan.ddlSteps) {
    const beforeState = await introspectFn(queryFn, dbName);
    const beforeEval = step.check(beforeState);

    if (beforeEval.status === 'MATCH') {
      const entry = { id: step.id, action: 'SKIP_ALREADY_APPLIED', ok: true, durationMs: 0 };
      stepLog.push(entry);
      writeCheckpoint(safeCheckpoint, checkpoint);
      continue;
    }

    if (beforeEval.status === 'DRIFT') {
      // Enum MODIFY steps legitimately show the pre-004 smaller ENUM before expansion;
      // allow ONLY the exact known pre-004 ENUM definition to proceed.
      const preEnumAllowed =
        step.isModifyEnum && isExactPre004EnumState(step.id, beforeEval.detail && beforeEval.detail.actual);
      if (!preEnumAllowed) {
        const entry = { id: step.id, action: 'ABORT_DEFINITION_DRIFT', ok: false, detail: beforeEval.detail };
        stepLog.push(entry);
        writeCheckpoint(safeCheckpoint, checkpoint);
        throw Object.assign(
          new Error(`Migration 004 aborted on ${step.id}: existing definition drifted from expected schema`),
          { code: 'MIGRATION_DEFINITION_DRIFT', stepId: step.id, detail: beforeEval.detail }
        );
      }
    }

    const t0 = Date.now();
    await queryFn(step.sql);
    const durationMs = Date.now() - t0;

    const afterState = await introspectFn(queryFn, dbName);
    const afterEval = step.check(afterState);
    if (afterEval.status !== 'MATCH') {
      const entry = { id: step.id, action: 'ABORT_POST_VERIFY_FAILED', ok: false, durationMs, detail: afterEval.detail || afterEval.status };
      stepLog.push(entry);
      writeCheckpoint(safeCheckpoint, checkpoint);
      throw Object.assign(
        new Error(`Migration 004 post-verification failed on ${step.id} (${afterEval.status})`),
        { code: 'MIGRATION_POST_VERIFY_FAILED', stepId: step.id }
      );
    }

    const entry = { id: step.id, action: 'APPLIED_AND_VERIFIED', ok: true, durationMs };
    stepLog.push(entry);
    writeCheckpoint(safeCheckpoint, checkpoint);
  }

  checkpoint.completedAllSteps = true;

  // Record 004 in schema_migrations ONLY after ALL 16 DDL steps verified MATCH
  const [smRows] = await queryFn(
    'SELECT version, checksum_sha256 FROM schema_migrations WHERE version = ? LIMIT 1',
    [plan.version]
  );
  if (Array.isArray(smRows) && smRows.length > 0) {
    if (smRows[0].checksum_sha256 !== plan.checksumSha256) {
      throw Object.assign(
        new Error(`schema_migrations checksum drift for ${plan.version}`),
        { code: 'SCHEMA_MIGRATIONS_CHECKSUM_DRIFT' }
      );
    }
    checkpoint.schemaMigrationsRecorded = true;
    checkpoint.schemaMigrationsAction = 'ALREADY_RECORDED_MATCH';
  } else {
    await queryFn(
      'INSERT INTO schema_migrations (version, checksum_sha256) VALUES (?, ?)',
      [plan.version, plan.checksumSha256]
    );
    checkpoint.schemaMigrationsRecorded = true;
    checkpoint.schemaMigrationsAction = 'INSERTED';
  }

  checkpoint.finishedAt = new Date().toISOString();
  writeCheckpoint(safeCheckpoint, checkpoint);

  return {
    ok: true,
    ...checkpoint,
    appliedCount: stepLog.filter((s) => s.action === 'APPLIED_AND_VERIFIED').length,
    skippedCount: stepLog.filter((s) => s.action === 'SKIP_ALREADY_APPLIED').length,
  };
}

function isExactPre004EnumState(stepId, actual) {
  if (!actual || actual.nullable !== false) return false;
  if (stepId === '01_orders_payment_method_enum') {
    return actual.type === "enum('cod','payos')";
  }
  if (stepId === '02_payments_method_enum') {
    return actual.type === "enum('cod','payos')";
  }
  if (stepId === '03_payments_provider_mode_enum') {
    return actual.type === "enum('cod_local','simulated_sandbox')";
  }
  return false;
}

function assertAuthorizedTarget(env, args) {
  const allowApply = args.includes('--allow-tidb-004-apply');
  const confirmArg = args.find((a) => a.startsWith('--confirm-db='));
  const confirmedDb = confirmArg ? confirmArg.slice('--confirm-db='.length).trim() : '';
  const dbName = String(env.DB_NAME || '').trim();

  if (!allowApply || env.ALLOW_TIDB_004_MIGRATION !== 'true') {
    throw Object.assign(
      new Error('REFUSED: applying TiDB migration 004 requires --allow-tidb-004-apply AND ALLOW_TIDB_004_MIGRATION=true.'),
      { code: 'TIDB_004_APPLY_NOT_ALLOWED' }
    );
  }
  if (!dbName || BLOCKED_TARGET_SCHEMAS.has(dbName.toLowerCase())) {
    throw Object.assign(
      new Error(`REFUSED: target schema "${dbName}" is blocked.`),
      { code: 'TIDB_004_SCHEMA_FORBIDDEN' }
    );
  }
  if (!confirmedDb || confirmedDb !== dbName) {
    throw Object.assign(
      new Error(`REFUSED: --confirm-db=${dbName} must match DB_NAME exactly.`),
      { code: 'TIDB_004_CONFIRM_DB_MISMATCH' }
    );
  }
  if (env.DB_SSL !== 'true' || env.DB_SSL_VERIFY_IDENTITY === 'false') {
    throw Object.assign(
      new Error('REFUSED: DB_SSL=true and DB_SSL_VERIFY_IDENTITY=true are mandatory.'),
      { code: 'TIDB_004_TLS_REQUIRED' }
    );
  }
  return loadConfig({
    ...env,
    NODE_ENV: env.NODE_ENV || 'development',
    DB_ENABLED: 'true',
    DB_REQUIRE_SCHEMA: 'true',
    DB_DIALECT: 'tidb',
  });
}

async function main() {
  const args = process.argv.slice(2);
  const plan = buildMigration004Steps();
  if (args.includes('--dry-run') || args.length === 0) {
    console.log(JSON.stringify({
      ok: true,
      mode: 'DRY_RUN',
      version: plan.version,
      checksumSha256: plan.checksumSha256,
      totalSqlStatements: plan.statementCount,
      ddlStepCount: plan.ddlSteps.length,
      steps: plan.ddlSteps.map((s) => s.id),
      rollbackFile: path.relative(ROOT, ROLLBACK_004_PATH).replace(/\\/g, '/'),
      rollbackSha256: fs.existsSync(ROLLBACK_004_PATH) ? sha256(fs.readFileSync(ROLLBACK_004_PATH)) : null,
    }, null, 2));
    return;
  }

  const cfg = assertAuthorizedTarget(process.env, args);
  const cpArg = args.find((a) => a.startsWith('--checkpoint-file='));
  const checkpointFile = cpArg
    ? cpArg.slice('--checkpoint-file='.length).trim()
    : path.join(process.env.LOCALAPPDATA || process.env.TMPDIR || '/tmp', 'hds-tidb-backups', `mig004_${cfg.db.database}_checkpoint.json`);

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
      const result = await runResumeSafeMigration004({
        dbName: cfg.db.database,
        queryFn: (sql, params) => lease.querySql(sql, params),
        plan,
        checkpointFile,
      });
      console.log(JSON.stringify(result, null, 2));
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
    console.error(JSON.stringify({ ok: false, code: err.code || 'ERROR', message: err.message, stepId: err.stepId || null }));
    process.exit(1);
  });
}

module.exports = Object.freeze({
  MIGRATION_004_VERSION,
  EXPECTED_MIGRATION_004_SHA256,
  assertPathOutsideRepo,
  buildMigration004Steps,
  introspectTarget,
  runResumeSafeMigration004,
  isExactPre004EnumState,
});
