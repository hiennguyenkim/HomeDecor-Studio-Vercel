'use strict';

require('../../src/config/timezone');

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { FORBIDDEN_DB_NAMES, loadConfig } = require('../../src/config/env');
const { createDatabasePool, acquirePoolConnection, closePoolGracefully } = require('../../src/config/dbPool');
const { splitSqlStatements } = require('../../database/migrate');
const { validateTiDbMigrations } = require('./validate_tidb_migrations');

const ROOT = path.resolve(__dirname, '..', '..');
const TIDB_DIR = path.join(ROOT, 'database', 'tidb');
const SEED_FILE = path.join(ROOT, 'database', 'seeds', '001_canonical_catalog_seed.sql');

// Strictly excludes existing MySQL RC/academic schemas and draft migration 004.
const BLOCKED_TARGET_SCHEMAS = new Set([
  ...FORBIDDEN_DB_NAMES,
  'hds_rc_disposable_test',
  'homedecor_studio_prod',
]);

const CORE_TIDB_FILES = Object.freeze([
  '001_core_catalog_and_users.sql',
  '002_cart_orders_payments_inventory.sql',
  '003_preview_outbox_audit_assets.sql',
]);

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function loadCorePlan() {
  const staticCheck = validateTiDbMigrations();
  if (!staticCheck.ok) {
    throw Object.assign(
      new Error(`TiDB static validation failed: ${staticCheck.errors.join('; ')}`),
      { code: 'TIDB_STATIC_VALIDATION_FAILED' }
    );
  }
  const coreMigrations = CORE_TIDB_FILES.map((file) => {
    const fullPath = path.join(TIDB_DIR, file);
    const sql = fs.readFileSync(fullPath, 'utf8');
    return {
      file,
      checksum: sha256(sql),
      statementCount: splitSqlStatements(sql).length,
      sql,
    };
  });
  const seedSql = fs.readFileSync(SEED_FILE, 'utf8');
  const excluded = fs
    .readdirSync(TIDB_DIR)
    .filter((f) => f.endsWith('.sql') && !CORE_TIDB_FILES.includes(f))
    .sort();

  return {
    ok: true,
    mode: 'DRY_RUN_PLAN',
    coreMigrations: coreMigrations.map(({ file, checksum, statementCount }) => ({
      file,
      checksum,
      statementCount,
    })),
    excluded,
    seed: {
      file: 'database/seeds/001_canonical_catalog_seed.sql',
      checksum: sha256(seedSql),
      statementCount: splitSqlStatements(seedSql).length,
    },
    warnings: staticCheck.warnings,
    _internal: { coreMigrations, seedSql },
  };
}

function assertAuthorizedTiDbCoreTarget(env, allowApplyFlag) {
  if (!allowApplyFlag || env.ALLOW_TIDB_CORE_MIGRATIONS !== 'true') {
    throw Object.assign(
      new Error('REFUSED: applying TiDB core migrations (001..003) requires BOTH --allow-tidb-core-apply AND ALLOW_TIDB_CORE_MIGRATIONS=true.'),
      { code: 'TIDB_CORE_APPLY_NOT_ALLOWED' }
    );
  }
  const dbName = String(env.DB_NAME || '').trim();
  if (!dbName || BLOCKED_TARGET_SCHEMAS.has(dbName.toLowerCase())) {
    throw Object.assign(
      new Error(`REFUSED: target schema "${dbName}" is blocked (must be a newly created dedicated TiDB Cloud database).`),
      { code: 'TIDB_CORE_SCHEMA_FORBIDDEN' }
    );
  }
  if (env.DB_SSL !== 'true' || env.DB_SSL_VERIFY_IDENTITY === 'false') {
    throw Object.assign(
      new Error('REFUSED: DB_SSL=true and DB_SSL_VERIFY_IDENTITY=true are mandatory for TiDB Cloud migrations.'),
      { code: 'TIDB_CORE_TLS_REQUIRED' }
    );
  }
  const cfg = loadConfig({
    ...env,
    NODE_ENV: env.NODE_ENV || 'development',
    DB_ENABLED: 'true',
    DB_REQUIRE_SCHEMA: 'true',
    DB_DIALECT: 'tidb',
  });
  if (!cfg.db.sslCaPem) {
    throw Object.assign(
      new Error('REFUSED: Public CA PEM is required (DB_SSL_CA_PATH, DB_SSL_CA_PEM, or DB_SSL_CA_PEM_BASE64).'),
      { code: 'TIDB_CORE_CA_REQUIRED' }
    );
  }
  return cfg;
}

async function applyTiDbCoreMigrations({ env = process.env, allowApplyFlag = false, runSeed = false } = {}) {
  const cfg = assertAuthorizedTiDbCoreTarget(env, allowApplyFlag);
  const plan = loadCorePlan();

  const pool = createDatabasePool({
    host: cfg.db.host,
    port: cfg.db.port,
    user: cfg.db.user,
    password: cfg.db.password,
    database: cfg.db.database,
    connectTimeout: cfg.db.connectTimeoutMs,
    ssl: cfg.db.ssl,
    sslCaPem: cfg.db.sslCaPem,
    sslCaPath: cfg.db.sslCaPath,
    sslVerifyIdentity: cfg.db.sslVerifyIdentity,
  });

  try {
    const lease = await acquirePoolConnection(pool, { acquireTimeoutMs: 8000 });
    try {
      const [[meta]] = await lease.querySql(
        'SELECT VERSION() AS version, DATABASE() AS db, @@session.time_zone AS tz'
      );
      if (!meta || meta.db !== cfg.db.database) {
        throw Object.assign(new Error(`Schema mismatch: expected ${cfg.db.database}, got ${meta && meta.db}`), {
          code: 'TIDB_CORE_SCHEMA_MISMATCH',
        });
      }
      if (!/tidb/i.test(String(meta.version || ''))) {
        throw Object.assign(
          new Error(`Expected TiDB server version, got "${meta.version}". Refusing to apply triggerless TiDB migrations on non-TiDB DB.`),
          { code: 'TIDB_SERVER_EXPECTED' }
        );
      }

      const appliedMap = new Map();
      const [smTable] = await lease.querySql(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'schema_migrations'",
        [cfg.db.database]
      );
      if (Array.isArray(smTable) && smTable.length > 0) {
        const [rows] = await lease.querySql('SELECT version, checksum_sha256 FROM schema_migrations');
        for (const r of rows || []) appliedMap.set(r.version, r.checksum_sha256);
      }

      const applied = [];
      for (const m of plan._internal.coreMigrations) {
        if (appliedMap.has(m.file)) {
          if (appliedMap.get(m.file) !== m.checksum) {
            throw Object.assign(new Error(`Checksum mismatch for already-applied ${m.file}`), {
              code: 'MIGRATION_CHECKSUM_MISMATCH',
            });
          }
          applied.push({ file: m.file, checksum: m.checksum, statements: 0, alreadyApplied: true });
          continue;
        }
        const stmts = splitSqlStatements(m.sql);
        for (const stmt of stmts) {
          await lease.querySql(stmt);
        }
        await lease.querySql(
          'INSERT INTO schema_migrations (version, checksum_sha256) VALUES (?, ?) ON DUPLICATE KEY UPDATE checksum_sha256 = VALUES(checksum_sha256)',
          [m.file, m.checksum]
        );
        applied.push({ file: m.file, checksum: m.checksum, statements: stmts.length, alreadyApplied: false });
      }

      let seedResult = null;
      if (runSeed) {
        const seedStmts = splitSqlStatements(plan._internal.seedSql);
        for (const stmt of seedStmts) {
          await lease.querySql(stmt);
        }
        const [[counts]] = await lease.querySql(
          'SELECT (SELECT COUNT(*) FROM categories) AS categories, (SELECT COUNT(*) FROM products) AS products, (SELECT COUNT(*) FROM combos) AS combos, (SELECT COUNT(*) FROM combo_items) AS combo_items, (SELECT COUNT(*) FROM asset_readiness_registry) AS asset_slots'
        );
        seedResult = {
          file: plan.seed.file,
          statements: seedStmts.length,
          counts: {
            categories: Number(counts.categories),
            products: Number(counts.products),
            combos: Number(counts.combos),
            comboItems: Number(counts.combo_items),
            assetSlots: Number(counts.asset_slots),
          },
        };
      }

      const [tables] = await lease.querySql(
        'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME ASC',
        [cfg.db.database]
      );
      const [triggers] = await lease.querySql(
        'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?',
        [cfg.db.database]
      );

      lease.releaseOnce();
      return {
        ok: tables.length === 20 && triggers.length === 0,
        database: cfg.db.database,
        version: meta.version,
        sessionTimeZone: meta.tz,
        applied,
        excluded: plan.excluded,
        seed: seedResult,
        tableCount: tables.length,
        triggerCount: triggers.length,
        warnings: plan.warnings,
      };
    } catch (err) {
      if (!lease.isClosed()) {
        try {
          lease.destroyOnce('TIDB_CORE_MIGRATION_ERROR');
        } catch (_) {}
      }
      throw err;
    }
  } finally {
    await closePoolGracefully(pool);
  }
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const allowApply = args.has('--allow-tidb-core-apply');
  const runSeed = args.has('--seed');

  if (!allowApply) {
    const plan = loadCorePlan();
    delete plan._internal;
    console.log(JSON.stringify(plan, null, 2));
    process.exit(plan.ok ? 0 : 1);
  }

  applyTiDbCoreMigrations({ env: process.env, allowApplyFlag: allowApply, runSeed })
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(
        JSON.stringify(
          {
            ok: false,
            code: err && err.code ? err.code : 'TIDB_CORE_APPLY_FAILED',
            message: err && err.message ? err.message : String(err),
          },
          null,
          2
        )
      );
      process.exit(2);
    });
}

module.exports = Object.freeze({
  CORE_TIDB_FILES,
  BLOCKED_TARGET_SCHEMAS,
  loadCorePlan,
  assertAuthorizedTiDbCoreTarget,
  applyTiDbCoreMigrations,
});
