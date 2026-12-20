'use strict';

require('../../src/config/timezone');

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { FORBIDDEN_DB_NAMES, loadConfig } = require('../../src/config/env');
const { createDatabasePool, acquirePoolConnection, closePoolGracefully } = require('../../src/config/dbPool');
const { splitSqlStatements } = require('../../database/migrate');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATION_005_VERSION = '005_coupons_and_product_reviews.sql';
const MIGRATION_005_PATH = path.join(ROOT, 'database', 'tidb', MIGRATION_005_VERSION);
const EXPECTED_MIGRATION_005_SHA256 = 'cb9bf38792b8b62027efe93d3abf5838737116e6bf1705efad603717f8814fbe';
const ROLLBACK_005_PATH = path.join(ROOT, 'docs', 'proposed_migrations', '005_down.sql');
const SEED_002_PATH = path.join(ROOT, 'database', 'seeds', '002_public_eval_extras_seed.sql');

const BLOCKED_TARGET_SCHEMAS = new Set([
  ...FORBIDDEN_DB_NAMES,
  'hds_rc_disposable_test',
  'homedecor_studio_prod',
  'hds_vercel_preview',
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

const EXPECTED_COUPONS_COLUMNS = Object.freeze([
  ['code', 'varchar(32)', false],
  ['title', 'varchar(140)', false],
  ['discount_type', "enum('FIXED_VND','PERCENT','FREE_SHIPPING')", false],
  ['discount_value', 'bigint', false],
  ['max_discount_vnd', 'bigint', true],
  ['min_order_vnd', 'bigint', false],
  ['usage_limit', 'intunsigned', false],
  ['used_count', 'intunsigned', false],
  ['expires_at', 'datetime(3)', true],
  ['is_active', 'tinyint(1)', false],
  ['created_at', 'datetime(3)', false],
  ['updated_at', 'datetime(3)', false],
]);

const EXPECTED_REVIEWS_COLUMNS = Object.freeze([
  ['id', 'varchar(36)', false],
  ['product_id', 'varchar(32)', false],
  ['user_id', 'varchar(36)', true],
  ['author_name', 'varchar(120)', false],
  ['rating', 'tinyintunsigned', false],
  ['comment', 'varchar(500)', false],
  ['verified_purchase', 'tinyint(1)', false],
  ['created_at', 'datetime(3)', false],
]);

function normWidthType(t) {
  return normType(t)
    .replace(/^bigint\((\d+)\)unsigned$/, 'bigintunsigned')
    .replace(/^bigint\((\d+)\)$/, 'bigint')
    .replace(/^int\((\d+)\)unsigned$/, 'intunsigned')
    .replace(/^tinyint\((\d+)\)unsigned$/, 'tinyintunsigned');
}

async function introspectTarget(queryFn, dbName) {
  const [cols] = await queryFn(
    `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('coupons', 'product_reviews', 'orders')
     ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    [dbName]
  );
  const [idxs] = await queryFn(
    `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('coupons', 'product_reviews', 'orders')
     ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
    [dbName]
  );
  const [tables] = await queryFn(
    `SELECT TABLE_NAME
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('coupons', 'product_reviews')`,
    [dbName]
  );
  const [fks] = await queryFn(
    `SELECT kcu.TABLE_NAME, kcu.CONSTRAINT_NAME, kcu.COLUMN_NAME, kcu.REFERENCED_TABLE_NAME, rc.DELETE_RULE
     FROM information_schema.KEY_COLUMN_USAGE kcu
     JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
       ON rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
     WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME IN ('product_reviews', 'orders') AND kcu.REFERENCED_TABLE_NAME IS NOT NULL`,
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
  const tableSet = new Set((tables || []).map((t) => t.TABLE_NAME));
  return {
    columns,
    indexes,
    hasCouponsTable: tableSet.has('coupons'),
    hasReviewsTable: tableSet.has('product_reviews'),
    fks: Array.isArray(fks) ? fks : [],
  };
}

function matchColumn(expected) {
  return (state) => {
    const actual = state.columns.get(`${expected.table}.${expected.column}`);
    if (!actual) return { status: 'ABSENT' };
    const typeOk = normWidthType(actual.type) === normWidthType(expected.type);
    const nullOk = actual.nullable === expected.nullable;
    const defOk =
      expected.defaultVal === undefined
        ? true
        : (actual.defaultVal === null ? null : actual.defaultVal.replace(/^'|'$/g, '')) === expected.defaultVal;
    if (typeOk && nullOk && defOk) return { status: 'MATCH' };
    return { status: 'DRIFT', detail: { expected, actual } };
  };
}

function matchIndex(table, indexName, cols, unique) {
  return (state) => {
    const actual = state.indexes.get(`${table}.${indexName}`);
    if (!actual) return { status: 'ABSENT' };
    const colsMatch =
      actual.cols.length === cols.length && actual.cols.every((c, i) => c === cols[i]);
    if (colsMatch && actual.unique === unique) return { status: 'MATCH' };
    return { status: 'DRIFT', detail: { expected: { unique, cols }, actual } };
  };
}

function checkTableColumns(state, tableName, expectedCols) {
  const missing = [];
  const drifted = [];
  for (const [col, type, nullable] of expectedCols) {
    const actual = state.columns.get(`${tableName}.${col}`);
    if (!actual) {
      missing.push(col);
      continue;
    }
    if (normWidthType(actual.type) !== normWidthType(type) || actual.nullable !== nullable) {
      drifted.push({ col, expectedType: type, actualType: actual.type, expectedNullable: nullable, actualNullable: actual.nullable });
    }
  }
  return { missing, drifted };
}

function checkCouponsTable(state) {
  if (!state.hasCouponsTable) return { status: 'ABSENT' };
  const { missing, drifted } = checkTableColumns(state, 'coupons', EXPECTED_COUPONS_COLUMNS);
  const pk = state.indexes.get('coupons.PRIMARY');
  const pkOk = Boolean(pk && pk.unique && pk.cols.length === 1 && pk.cols[0] === 'code');
  const idx = state.indexes.get('coupons.idx_coupons_active_expires');
  const idxOk = Boolean(idx && idx.cols.length === 2 && idx.cols[0] === 'is_active' && idx.cols[1] === 'expires_at');
  if (missing.length || drifted.length || !pkOk || !idxOk) {
    return { status: 'DRIFT', detail: { missing, drifted, pkOk, idxOk } };
  }
  return { status: 'MATCH' };
}

function checkReviewsTable(state) {
  if (!state.hasReviewsTable) return { status: 'ABSENT' };
  const { missing, drifted } = checkTableColumns(state, 'product_reviews', EXPECTED_REVIEWS_COLUMNS);
  const pk = state.indexes.get('product_reviews.PRIMARY');
  const pkOk = Boolean(pk && pk.unique && pk.cols.length === 1 && pk.cols[0] === 'id');
  const uq = state.indexes.get('product_reviews.uq_reviews_product_user');
  const uqOk = Boolean(uq && uq.unique && uq.cols.length === 2 && uq.cols[0] === 'product_id' && uq.cols[1] === 'user_id');
  const fkProd = state.fks.some(
    (fk) =>
      fk.TABLE_NAME === 'product_reviews' &&
      fk.CONSTRAINT_NAME === 'fk_reviews_product' &&
      fk.COLUMN_NAME === 'product_id' &&
      fk.REFERENCED_TABLE_NAME === 'products' &&
      String(fk.DELETE_RULE || '').toUpperCase() === 'RESTRICT'
  );
  const fkUser = state.fks.some(
    (fk) =>
      fk.TABLE_NAME === 'product_reviews' &&
      fk.CONSTRAINT_NAME === 'fk_reviews_user' &&
      fk.COLUMN_NAME === 'user_id' &&
      fk.REFERENCED_TABLE_NAME === 'users' &&
      String(fk.DELETE_RULE || '').toUpperCase() === 'SET NULL'
  );
  if (missing.length || drifted.length || !pkOk || !uqOk || !fkProd || !fkUser) {
    return { status: 'DRIFT', detail: { missing, drifted, pkOk, uqOk, fkProd, fkUser } };
  }
  return { status: 'MATCH' };
}

function checkOrdersCouponFk(state) {
  const fk = state.fks.find(
    (row) => row.TABLE_NAME === 'orders' && row.CONSTRAINT_NAME === 'fk_orders_coupon'
  );
  if (!fk) return { status: 'ABSENT' };
  if (
    fk.COLUMN_NAME === 'coupon_code' &&
    fk.REFERENCED_TABLE_NAME === 'coupons' &&
    String(fk.DELETE_RULE || '').toUpperCase() === 'RESTRICT'
  ) {
    return { status: 'MATCH' };
  }
  return { status: 'DRIFT', detail: { actual: fk } };
}

function buildMigration005Steps({ sqlText = null, expectedSha256 = EXPECTED_MIGRATION_005_SHA256 } = {}) {
  const raw = sqlText !== null ? sqlText : fs.readFileSync(MIGRATION_005_PATH, 'utf8');
  const actualSha = sha256(raw);
  if (expectedSha256 && actualSha !== expectedSha256) {
    throw Object.assign(
      new Error(`Migration 005 SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`),
      { code: 'MIGRATION_005_CHECKSUM_MISMATCH' }
    );
  }
  const stmts = splitSqlStatements(raw);
  if (stmts.length !== 10) {
    throw Object.assign(
      new Error(`Expected exactly 10 statements in canonical TiDB migration 005, got ${stmts.length}`),
      { code: 'MIGRATION_005_STATEMENT_COUNT_INVALID' }
    );
  }
  const specs = [
    { id: '01_create_coupons', stmtIdx: 2, check: checkCouponsTable },
    { id: '02_create_product_reviews', stmtIdx: 3, check: checkReviewsTable },
    { id: '03_orders_add_coupon_code', stmtIdx: 4, check: matchColumn({ table: 'orders', column: 'coupon_code', type: 'varchar(32)', nullable: true }) },
    { id: '04_orders_add_coupon_discount_vnd', stmtIdx: 5, check: matchColumn({ table: 'orders', column: 'coupon_discount_vnd', type: 'bigint', nullable: false, defaultVal: '0' }) },
    { id: '05_orders_add_shipping_fee_vnd', stmtIdx: 6, check: matchColumn({ table: 'orders', column: 'shipping_fee_vnd', type: 'bigint', nullable: false, defaultVal: '0' }) },
    { id: '06_orders_add_shipping_zone', stmtIdx: 7, check: matchColumn({ table: 'orders', column: 'shipping_zone', type: 'varchar(32)', nullable: true }) },
    { id: '07_orders_idx_coupon_code', stmtIdx: 8, check: matchIndex('orders', 'idx_orders_coupon_code', ['coupon_code'], false) },
    { id: '08_orders_fk_coupon', stmtIdx: 9, check: checkOrdersCouponFk },
  ];

  return {
    version: MIGRATION_005_VERSION,
    checksumSha256: actualSha,
    statementCount: stmts.length,
    preambleSql: [stmts[0], stmts[1]],
    ddlSteps: specs.map((sp) => ({
      id: sp.id,
      sql: stmts[sp.stmtIdx],
      check: sp.check,
    })),
  };
}

function writeCheckpoint(checkpointFile, data) {
  if (!checkpointFile) return;
  fs.mkdirSync(path.dirname(checkpointFile), { recursive: true });
  fs.writeFileSync(checkpointFile, JSON.stringify(data, null, 2), 'utf8');
}

async function executeMigration005Plan({
  plan,
  queryFn,
  introspectFn,
  dbName,
  checkpointFile = null,
  recordMarker = true,
  log = () => {},
}) {
  const report = {
    version: plan.version,
    dbName,
    checksumSha256: plan.checksumSha256,
    startedAt: new Date().toISOString(),
    steps: [],
    markerRecorded: false,
    ok: false,
  };

  for (const pre of plan.preambleSql) {
    await queryFn(pre);
  }

  for (const step of plan.ddlSteps) {
    const beforeState = await introspectFn();
    const preCheck = step.check(beforeState);
    if (preCheck.status === 'MATCH') {
      const rec = { id: step.id, action: 'SKIP_ALREADY_APPLIED', status: 'MATCH' };
      report.steps.push(rec);
      writeCheckpoint(checkpointFile, report);
      log(rec);
      continue;
    }
    if (preCheck.status === 'DRIFT') {
      const rec = { id: step.id, action: 'FAIL_CLOSED_DRIFT', status: 'DRIFT', detail: preCheck.detail };
      report.steps.push(rec);
      writeCheckpoint(checkpointFile, report);
      throw Object.assign(
        new Error(`Schema drift detected BEFORE step ${step.id}: ${JSON.stringify(preCheck.detail)}`),
        { code: 'MIGRATION_005_SCHEMA_DRIFT', step: step.id }
      );
    }

    await queryFn(step.sql);
    const afterState = await introspectFn();
    const postCheck = step.check(afterState);
    if (postCheck.status !== 'MATCH') {
      const rec = { id: step.id, action: 'EXECUTED_VERIFY_FAILED', status: postCheck.status, detail: postCheck.detail };
      report.steps.push(rec);
      writeCheckpoint(checkpointFile, report);
      throw Object.assign(
        new Error(`Post-DDL verification failed on step ${step.id}: ${JSON.stringify(postCheck.detail)}`),
        { code: 'MIGRATION_005_POST_VERIFY_FAILED', step: step.id }
      );
    }

    const rec = { id: step.id, action: 'APPLIED', status: 'MATCH' };
    report.steps.push(rec);
    writeCheckpoint(checkpointFile, report);
    log(rec);
  }

  if (recordMarker) {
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
      report.markerRecorded = true;
    } else {
      await queryFn(
        'INSERT INTO schema_migrations (version, checksum_sha256) VALUES (?, ?)',
        [plan.version, plan.checksumSha256]
      );
      report.markerRecorded = true;
    }
  }

  report.completedAt = new Date().toISOString();
  report.ok = true;
  writeCheckpoint(checkpointFile, report);
  return report;
}

function parseCliArgs(argv) {
  const args = {
    dryRun: argv.includes('--dry-run'),
    confirmTarget: false,
    expectedDb: '',
    checkpointFile: '',
    applySeed002: argv.includes('--seed-002'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--confirm-mig005') args.confirmTarget = true;
    if (argv[i] === '--expected-db' && argv[i + 1]) args.expectedDb = String(argv[i + 1]).trim();
    if (argv[i] === '--checkpoint-file' && argv[i + 1]) args.checkpointFile = String(argv[i + 1]).trim();
  }
  return args;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  const plan = buildMigration005Steps();

  if (args.dryRun) {
    console.log(
      JSON.stringify(
        {
          mode: 'DRY_RUN',
          version: plan.version,
          checksumSha256: plan.checksumSha256,
          statementCount: plan.statementCount,
          ddlStepIds: plan.ddlSteps.map((s) => s.id),
          rollbackScript: path.relative(ROOT, ROLLBACK_005_PATH).replace(/\\/g, '/'),
          rollbackDestructiveWarning: true,
          seed002Script: path.relative(ROOT, SEED_002_PATH).replace(/\\/g, '/'),
        },
        null,
        2
      )
    );
    return;
  }

  if (!args.confirmTarget || !args.expectedDb) {
    throw new Error(
      'Refused: live execution requires --confirm-mig005 --expected-db <db_name> (or use --dry-run).'
    );
  }
  if (BLOCKED_TARGET_SCHEMAS.has(args.expectedDb.toLowerCase())) {
    throw new Error(`Refused: target schema ${args.expectedDb} is protected/blocked for migration 005 runner.`);
  }
  const checkpointAbs = args.checkpointFile
    ? assertPathOutsideRepo(args.checkpointFile, 'checkpoint file')
    : null;

  const config = loadConfig(process.env);
  if (config.db.name !== args.expectedDb) {
    throw new Error(`Refused: DB_NAME (${config.db.name}) does not match --expected-db (${args.expectedDb}).`);
  }

  const pool = createDatabasePool(config.db);
  let conn;
  try {
    conn = await acquirePoolConnection(pool, { timeoutMs: 10000 });
    const report = await executeMigration005Plan({
      plan,
      queryFn: (sql, params) => conn.query(sql, params),
      introspectFn: () => introspectTarget((s, p) => conn.query(s, p), args.expectedDb),
      dbName: args.expectedDb,
      checkpointFile: checkpointAbs,
      recordMarker: true,
      log: (rec) => console.log(`[mig005] ${rec.id}: ${rec.action} (${rec.status})`),
    });

    if (args.applySeed002) {
      const seedStmts = splitSqlStatements(fs.readFileSync(SEED_002_PATH, 'utf8'));
      for (const s of seedStmts) {
        await conn.query(s);
      }
      report.seed002Applied = true;
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (conn && typeof conn.release === 'function') conn.release();
    await closePoolGracefully(pool);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[apply_tidb_mig005] FAILED:', err.message);
    process.exit(1);
  });
}

module.exports = Object.freeze({
  MIGRATION_005_VERSION,
  EXPECTED_MIGRATION_005_SHA256,
  BLOCKED_TARGET_SCHEMAS,
  introspectTarget,
  buildMigration005Steps,
  executeMigration005Plan,
  checkCouponsTable,
  checkReviewsTable,
  checkOrdersCouponFk,
});
