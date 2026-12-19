'use strict';

require('../src/config/timezone');

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { FORBIDDEN_DB_NAMES } = require('../src/config/env');
const { loadPublicCaPemFromFile } = require('../src/config/mysqlTls');
const { createDatabasePool, acquirePoolConnection, closePoolGracefully } = require('../src/config/dbPool');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const ROLLBACKS_DIR = path.join(__dirname, 'rollbacks');
const SEEDS_DIR = path.join(__dirname, 'seeds');

// Strict disposable schema allowlist for automated RC qualification (NEVER targets Production or Academic Demo)
const ALLOWED_DISPOSABLE_SCHEMAS = new Set(['hds_rc_disposable_test']);

function listSqlFiles(dir) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => {
      const fullPath = path.join(dir, file);
      const sql = fs.readFileSync(fullPath, 'utf8');
      const checksum = crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
      return { file, fullPath, sql, checksum };
    });
}

/**
 * Splits a multi-statement SQL file into single executable statements (preserving multipleStatements: false),
 * correctly keeping compound `CREATE TRIGGER ... BEGIN ... END;` blocks intact.
 */
function splitSqlStatements(rawSql) {
  const statements = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;
  let beginDepth = 0;

  const isIdentChar = (ch) => /[A-Za-z0-9_$]/.test(ch || '');
  const matchKeywordAt = (str, idx, kw) => {
    const prev = idx > 0 ? str[idx - 1] : '';
    const next = idx + kw.length < str.length ? str[idx + kw.length] : '';
    if (isIdentChar(prev) || isIdentChar(next)) return false;
    return str.slice(idx, idx + kw.length).toUpperCase() === kw;
  };

  for (let i = 0; i < rawSql.length; i += 1) {
    const ch = rawSql[i];
    const next = rawSql[i + 1];

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        current += '\n';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '-' && next === '-' && (rawSql[i + 2] === ' ' || rawSql[i + 2] === '\t' || rawSql[i + 2] === '\r' || rawSql[i + 2] === '\n')) {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        current += ch;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        current += ch;
        continue;
      }
      if (ch === '`') {
        inBacktick = true;
        current += ch;
        continue;
      }

      if (matchKeywordAt(rawSql, i, 'BEGIN')) {
        beginDepth += 1;
      } else if (beginDepth > 0 && matchKeywordAt(rawSql, i, 'END')) {
        // Distinguish `END IF` / `END LOOP` / `END CASE` / `END WHILE` / `END REPEAT` from closing block `END;`
        const afterEnd = rawSql.slice(i + 3).match(/^\s+([A-Za-z]+)/);
        const follower = afterEnd ? afterEnd[1].toUpperCase() : '';
        if (!['IF', 'LOOP', 'CASE', 'WHILE', 'REPEAT'].includes(follower)) {
          beginDepth -= 1;
        }
      }

      if (ch === ';' && beginDepth === 0) {
        const trimmed = current.trim();
        if (trimmed.length > 0) {
          statements.push(trimmed);
        }
        current = '';
        continue;
      }
    } else if (inSingle) {
      if (ch === '\\' && next !== undefined) {
        current += ch + next;
        i += 1;
        continue;
      }
      if (ch === "'" && next === "'") {
        current += "''";
        i += 1;
        continue;
      }
      if (ch === "'") inSingle = false;
    } else if (inDouble) {
      if (ch === '\\' && next !== undefined) {
        current += ch + next;
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
    } else if (inBacktick) {
      if (ch === '`') inBacktick = false;
    }

    current += ch;
  }

  const tail = current.trim();
  if (tail.length > 0) {
    statements.push(tail);
  }
  return statements;
}

function validateMigrationInvariants(migrations, rollbacks) {
  const errors = [];
  if (migrations.length !== rollbacks.length) {
    errors.push(`Migration count (${migrations.length}) !== rollback count (${rollbacks.length})`);
  }

  for (const m of migrations) {
    if (!/SET\s+SESSION\s+time_zone\s*=\s*'\+07:00'/i.test(m.sql)) {
      errors.push(`${m.file}: missing SET SESSION time_zone = '+07:00'`);
    }
    if (/ON\s+DELETE\s+CASCADE/i.test(m.sql)) {
      errors.push(`${m.file}: forbidden ON DELETE CASCADE found (violates ADR-LOCK-05)`);
    }
    if (/\bDECIMAL\s*\(/i.test(m.sql) || /_cents\b/i.test(m.sql)) {
      errors.push(`${m.file}: forbidden DECIMAL or *_cents column found (violates ADR-LOCK-01)`);
    }
    const createTableMatches = m.sql.match(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+\w+/gi) || [];
    const innodbMatches = m.sql.match(/ENGINE=InnoDB\s+DEFAULT\s+CHARSET=utf8mb4\s+COLLATE=utf8mb4_unicode_ci/gi) || [];
    if (createTableMatches.length !== innodbMatches.length) {
      errors.push(
        `${m.file}: ${createTableMatches.length} tables defined but ${innodbMatches.length} declare InnoDB utf8mb4_unicode_ci`
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    migrations: migrations.map((m) => ({ file: m.file, checksum: m.checksum })),
    rollbacks: rollbacks.map((r) => ({ file: r.file, checksum: r.checksum })),
  };
}

function runDryRun() {
  const migrations = listSqlFiles(MIGRATIONS_DIR);
  const rollbacks = listSqlFiles(ROLLBACKS_DIR);
  return validateMigrationInvariants(migrations, rollbacks);
}

function assertLiveDisposableEnv(env = process.env) {
  if (env.ALLOW_DISPOSABLE_DB_MIGRATIONS !== 'true') {
    const err = new Error('REFUSED: live DDL requires ALLOW_DISPOSABLE_DB_MIGRATIONS=true on an authorized disposable schema.');
    err.code = 'DISPOSABLE_MIGRATIONS_NOT_ALLOWED';
    throw err;
  }
  const dbName = String(env.DB_NAME || '').trim();
  if (!dbName || FORBIDDEN_DB_NAMES.has(dbName.toLowerCase()) || !ALLOWED_DISPOSABLE_SCHEMAS.has(dbName)) {
    const err = new Error(`REFUSED: Target schema "${dbName}" is outside the authorized disposable allowlist.`);
    err.code = 'DISPOSABLE_SCHEMA_ALLOWLIST_VIOLATION';
    throw err;
  }
  if (env.DB_SSL !== 'true') {
    const err = new Error('REFUSED: DB_SSL=true is mandatory for disposable MySQL 8.4 migration/rollback.');
    err.code = 'MIGRATION_TLS_REQUIRED';
    throw err;
  }
  if (env.DB_SSL_VERIFY_IDENTITY === 'false') {
    const err = new Error('REFUSED: DB_SSL_VERIFY_IDENTITY=true is mandatory.');
    err.code = 'MIGRATION_TLS_IDENTITY_REQUIRED';
    throw err;
  }
  const caPath = String(env.DB_SSL_CA_PATH || '').trim();
  if (!caPath) {
    const err = new Error('REFUSED: DB_SSL_CA_PATH is mandatory.');
    err.code = 'MIGRATION_CA_PATH_REQUIRED';
    throw err;
  }
  const sslCaPem = loadPublicCaPemFromFile(caPath);
  const user = String(env.DB_USER || '').trim();
  const password = String(env.DB_PASSWORD || '');
  if (!user || !password) {
    const err = new Error('REFUSED: DB_USER and DB_PASSWORD (via DPAPI) are required.');
    err.code = 'MIGRATION_CREDENTIALS_REQUIRED';
    throw err;
  }
  return {
    host: String(env.DB_HOST || '127.0.0.1').trim(),
    port: Number(env.DB_PORT || 3306),
    user,
    password,
    database: dbName,
    ssl: true,
    sslCaPath: caPath,
    sslCaPem,
    sslVerifyIdentity: true,
  };
}

async function withMigratorLease(env, fn) {
  const dbCfg = assertLiveDisposableEnv(env);
  const pool = createDatabasePool({
    host: dbCfg.host,
    port: dbCfg.port,
    user: dbCfg.user,
    password: dbCfg.password,
    database: dbCfg.database,
    ssl: true,
    sslCaPem: dbCfg.sslCaPem,
    sslCaPath: dbCfg.sslCaPath,
    sslVerifyIdentity: true,
  });
  try {
    const lease = await acquirePoolConnection(pool, { acquireTimeoutMs: 5000 });
    try {
      const [[meta]] = await lease.querySql('SELECT DATABASE() AS db, @@session.time_zone AS tz');
      if (!meta || meta.db !== dbCfg.database) {
        const err = new Error(`Database isolation mismatch: expected ${dbCfg.database}, got ${meta && meta.db}`);
        err.code = 'DB_ISOLATION_MISMATCH';
        throw err;
      }
      const out = await fn(lease, dbCfg);
      lease.releaseOnce();
      return out;
    } catch (err) {
      if (!lease.isClosed()) {
        try {
          lease.destroyOnce('MIGRATOR_EXECUTION_ERROR');
        } catch (_) {}
      }
      throw err;
    }
  } finally {
    await closePoolGracefully(pool);
  }
}

async function executeStatementsOnLease(lease, fileObj) {
  const statements = splitSqlStatements(fileObj.sql);
  let executedCount = 0;
  for (const stmt of statements) {
    try {
      await lease.querySql(stmt);
      executedCount += 1;
    } catch (err) {
      if (err && (err.errno === 1419 || err.code === 'ER_BINLOG_CREATE_ROUTINE_NEED_SUPER')) {
        const e1419 = new Error(
          `MySQL ERROR 1419 encountered in ${fileObj.file}: binary logging is enabled and log_bin_trust_function_creators=OFF while running CREATE TRIGGER as non-SUPER migrator. STOP and hand to DBA.`
        );
        e1419.code = 'MYSQL_ERROR_1419_DBA_REQUIRED';
        e1419.errno = 1419;
        e1419.file = fileObj.file;
        e1419.sqlMessage = err.sqlMessage || err.message;
        throw e1419;
      }
      err.migrationFile = fileObj.file;
      err.failedStatementPreview = stmt.slice(0, 140);
      throw err;
    }
  }
  return executedCount;
}

async function applyMigrationsLive(env = process.env) {
  const dry = runDryRun();
  if (!dry.ok) {
    const err = new Error(`Migration dry-run invariants failed: ${dry.errors.join('; ')}`);
    err.code = 'MIGRATION_INVARIANT_FAILED';
    throw err;
  }

  const migrations = listSqlFiles(MIGRATIONS_DIR);
  return withMigratorLease(env, async (lease, dbCfg) => {
    const appliedMap = new Map();
    const [smTable] = await lease.querySql(
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'schema_migrations'",
      [dbCfg.database]
    );
    if (Array.isArray(smTable) && smTable.length > 0) {
      const [existingRows] = await lease.querySql('SELECT version, checksum_sha256 FROM schema_migrations');
      for (const r of existingRows || []) {
        appliedMap.set(r.version, r.checksum_sha256);
      }
    }

    const applied = [];
    for (const m of migrations) {
      if (appliedMap.has(m.file)) {
        if (appliedMap.get(m.file) !== m.checksum) {
          const err = new Error(`Migration checksum mismatch for already-applied ${m.file}`);
          err.code = 'MIGRATION_CHECKSUM_MISMATCH';
          throw err;
        }
        applied.push({ file: m.file, checksum: m.checksum, statements: 0, alreadyApplied: true });
        continue;
      }
      const stmtCount = await executeStatementsOnLease(lease, m);
      await lease.querySql(
        'INSERT INTO schema_migrations (version, checksum_sha256) VALUES (?, ?) ON DUPLICATE KEY UPDATE checksum_sha256 = VALUES(checksum_sha256)',
        [m.file, m.checksum]
      );
      applied.push({ file: m.file, checksum: m.checksum, statements: stmtCount, alreadyApplied: false });
    }

    const [tables] = await lease.querySql(
      'SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME ASC',
      [dbCfg.database]
    );
    const [triggers] = await lease.querySql(
      'SELECT TRIGGER_NAME, EVENT_MANIPULATION, EVENT_OBJECT_TABLE, ACTION_TIMING FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME ASC',
      [dbCfg.database]
    );
    return {
      ok: true,
      action: 'apply',
      database: dbCfg.database,
      applied,
      tableCount: tables.length,
      tables: tables.map((t) => ({ name: t.TABLE_NAME, engine: t.ENGINE, collation: t.TABLE_COLLATION })),
      triggerCount: triggers.length,
      triggers: triggers.map((tr) => ({
        name: tr.TRIGGER_NAME,
        timing: tr.ACTION_TIMING,
        event: tr.EVENT_MANIPULATION,
        table: tr.EVENT_OBJECT_TABLE,
      })),
    };
  });
}

async function applySeedsLive(env = process.env) {
  const seeds = listSqlFiles(SEEDS_DIR);
  return withMigratorLease(env, async (lease, dbCfg) => {
    const applied = [];
    for (const s of seeds) {
      const stmtCount = await executeStatementsOnLease(lease, s);
      applied.push({ file: s.file, checksum: s.checksum, statements: stmtCount });
    }
    const [[counts]] = await lease.querySql(
      'SELECT (SELECT COUNT(*) FROM categories) AS categories, (SELECT COUNT(*) FROM products) AS products, (SELECT COUNT(*) FROM combos) AS combos, (SELECT COUNT(*) FROM combo_items) AS combo_items, (SELECT COUNT(*) FROM asset_readiness_registry) AS asset_slots'
    );
    return {
      ok: true,
      action: 'seed',
      database: dbCfg.database,
      applied,
      counts: {
        categories: Number(counts.categories),
        products: Number(counts.products),
        combos: Number(counts.combos),
        comboItems: Number(counts.combo_items),
        assetSlots: Number(counts.asset_slots),
      },
    };
  });
}

async function applyRollbacksLive(env = process.env) {
  const rollbacks = listSqlFiles(ROLLBACKS_DIR).reverse(); // 003_down -> 002_down -> 001_down
  return withMigratorLease(env, async (lease, dbCfg) => {
    const executed = [];
    for (const r of rollbacks) {
      const stmtCount = await executeStatementsOnLease(lease, r);
      executed.push({ file: r.file, checksum: r.checksum, statements: stmtCount });
    }
    const [tables] = await lease.querySql(
      'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME ASC',
      [dbCfg.database]
    );
    const [triggers] = await lease.querySql(
      'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME ASC',
      [dbCfg.database]
    );
    return {
      ok: tables.length === 0 && triggers.length === 0,
      action: 'rollback',
      database: dbCfg.database,
      executed,
      remainingTableCount: tables.length,
      remainingTriggerCount: triggers.length,
    };
  });
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  (async () => {
    if (args.has('--rollback')) {
      const res = await applyRollbacksLive(process.env);
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.ok ? 0 : 1);
    }
    if (args.has('--apply') || args.has('--seed')) {
      const out = {};
      if (args.has('--apply')) {
        out.apply = await applyMigrationsLive(process.env);
      }
      if (args.has('--seed')) {
        out.seed = await applySeedsLive(process.env);
      }
      console.log(JSON.stringify(out, null, 2));
      process.exit(0);
    }
    const report = runDryRun();
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  })().catch((err) => {
    console.error(
      JSON.stringify(
        {
          ok: false,
          code: err && err.code ? err.code : 'MIGRATION_FAILED',
          errno: err && err.errno ? err.errno : undefined,
          file: err && (err.file || err.migrationFile) ? err.file || err.migrationFile : undefined,
          message: err && err.message ? err.message : String(err),
          sqlMessage: err && err.sqlMessage ? err.sqlMessage : undefined,
        },
        null,
        2
      )
    );
    process.exit(err && err.code === 'MYSQL_ERROR_1419_DBA_REQUIRED' ? 19 : 2);
  });
}

module.exports = Object.freeze({
  ALLOWED_DISPOSABLE_SCHEMAS,
  listSqlFiles,
  splitSqlStatements,
  validateMigrationInvariants,
  runDryRun,
  applyMigrationsLive,
  applySeedsLive,
  applyRollbacksLive,
});
