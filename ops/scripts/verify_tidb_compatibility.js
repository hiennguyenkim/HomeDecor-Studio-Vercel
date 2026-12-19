'use strict';

require('../../src/config/timezone');

const crypto = require('node:crypto');
const { loadConfig } = require('../../src/config/env');
const { createDatabasePool, acquirePoolConnection, closePoolGracefully } = require('../../src/config/dbPool');

/**
 * TiDB Cloud Starter Compatibility Probe (`HDS-VERCEL-FREE-02` Phase D).
 *
 * Safety Guarantees:
 * - Default mode is STRICT READ-ONLY (version, timezone, @@tidb_enable_check_constraint, FK metadata).
 * - Disposable-table DDL/DML checks run ONLY when `--allow-disposable-probe` (or
 *   `ALLOW_TIDB_DISPOSABLE_PROBE=true`) is explicitly passed, creating uniquely-named temporary
 *   tables (`_hds_probe_<hex>_parent` / `_child`) that are always dropped in `finally`.
 * - NEVER touches existing business tables, NEVER runs migrations, NEVER modifies global variables.
 * - NEVER prints DB passwords, TLS PEM bodies, or secrets.
 */
async function probeTiDbCompatibility({ env = process.env, allowDisposableProbe = false } = {}) {
  const config = loadConfig({
    ...env,
    DB_ENABLED: 'true',
    DB_REQUIRE_SCHEMA: 'true',
  });

  if (!config.db.database) {
    throw Object.assign(new Error('DB_NAME is required for TiDB compatibility probe'), {
      code: 'PROBE_DB_NAME_REQUIRED',
    });
  }

  const pool = createDatabasePool({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    connectTimeout: config.db.connectTimeoutMs,
    ssl: config.db.ssl,
    sslCaPem: config.db.sslCaPem,
    sslCaPath: config.db.sslCaPath,
    sslVerifyIdentity: config.db.sslVerifyIdentity,
  });
  const report = {
    ok: false,
    mode: allowDisposableProbe ? 'READ_PLUS_DISPOSABLE_PROBE' : 'READ_ONLY',
    dialectConfigured: config.db.dialect,
    database: config.db.database,
    tlsEnabled: Boolean(config.db.ssl),
    version: null,
    isTiDb: false,
    sessionTimeZone: null,
    tidbEnableCheckConstraint: null,
    transactionIsolation: null,
    tidbTxnMode: null,
    existingUploadedRoomsFk: [],
    disposableChecks: null,
    warnings: [],
  };

  const suffix = crypto.randomBytes(4).toString('hex');
  const parentTable = `_hds_probe_${suffix}_parent`;
  const childTable = `_hds_probe_${suffix}_child`;
  const lockName = `hds_probe_${suffix}`.slice(0, 64);

  try {
    const lease = await acquirePoolConnection(pool, { acquireTimeoutMs: 8000 });
    try {
      // 1. Version, database isolation, timezone
      const [[meta]] = await lease.querySql(
        'SELECT VERSION() AS version, DATABASE() AS db, @@session.time_zone AS tz'
      );
      report.version = meta.version;
      report.isTiDb = /tidb/i.test(String(meta.version || ''));
      report.sessionTimeZone = meta.tz;
      if (meta.db !== config.db.database) {
        throw Object.assign(new Error(`Schema isolation mismatch: expected ${config.db.database}, got ${meta.db}`), {
          code: 'PROBE_SCHEMA_MISMATCH',
        });
      }

      // 2. Check actual @@tidb_enable_check_constraint, @@transaction_isolation, @@tidb_txn_mode (never modify globals!)
      try {
        const [[chkVar]] = await lease.querySql('SELECT @@tidb_enable_check_constraint AS val');
        report.tidbEnableCheckConstraint = String(chkVar.val);
      } catch (err) {
        report.tidbEnableCheckConstraint = report.isTiDb
          ? `ERROR:${err.code || err.message}`
          : 'NOT_APPLICABLE_NON_TIDB';
      }
      try {
        const [[isoVar]] = await lease.querySql('SELECT @@transaction_isolation AS iso');
        report.transactionIsolation = String(isoVar.iso);
      } catch (err) {
        report.transactionIsolation = `ERROR:${err.code || err.message}`;
      }
      try {
        const [[txnModeVar]] = await lease.querySql('SELECT @@tidb_txn_mode AS mode');
        report.tidbTxnMode = String(txnModeVar.mode || '');
      } catch (err) {
        report.tidbTxnMode = report.isTiDb
          ? `ERROR:${err.code || err.message}`
          : 'NOT_APPLICABLE_NON_TIDB';
      }

      // 3. Read-only inspection of existing uploaded_rooms FK referential actions (if table exists)
      const [fkRows] = await lease.querySql(
        `SELECT kcu.CONSTRAINT_NAME, kcu.COLUMN_NAME, kcu.REFERENCED_TABLE_NAME, rc.UPDATE_RULE, rc.DELETE_RULE
         FROM information_schema.KEY_COLUMN_USAGE kcu
         JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
           ON rc.CONSTRAINT_SCHEMA = kcu.TABLE_SCHEMA AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
         WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME = 'uploaded_rooms'`,
        [config.db.database]
      );
      report.existingUploadedRoomsFk = (fkRows || []).map((r) => ({
        constraintName: r.CONSTRAINT_NAME,
        columnName: r.COLUMN_NAME,
        referencedTable: r.REFERENCED_TABLE_NAME,
        updateRule: r.UPDATE_RULE,
        deleteRule: r.DELETE_RULE,
      }));

      // 4. Optional isolated disposable-table probe (never modifies existing tables or global vars)
      if (allowDisposableProbe) {
        const dc = {
          createCheckWithFkOk: false,
          createCheckWithFkError: null,
          invalidInsertBothNullRejected: null,
          invalidInsertBothSetRejected: null,
          invalidUpdateBothNullRejected: null,
          invalidUpdateBothSetRejected: null,
          validInsertUserOk: false,
          validInsertGuestOk: false,
          getLockTimeout1Acquired: false,
          getLockContentionBlockedSecondSession: false,
          getLockReleaseOk: false,
          getLockReacquiredAfterReleaseOk: false,
          selectForUpdateOk: false,
          txIsolationHidesUncommittedWrite: false,
          transactionRollbackOk: false,
          bigIntExactRoundTripOk: false,
          jsonRoundTripOk: false,
          uniqueViolationRejected: false,
          fkDeleteRestrictRejected: false,
          cleanedUp: false,
        };
        report.disposableChecks = dc;

        try {
          await lease.querySql(
            `CREATE TABLE ${parentTable} (
              id VARCHAR(36) NOT NULL,
              code VARCHAR(64) NOT NULL,
              amount_vnd BIGINT NOT NULL DEFAULT 0,
              created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
              PRIMARY KEY (id),
              UNIQUE KEY uq_probe_parent_code (code)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
          );

          try {
            await lease.querySql(
              `CREATE TABLE ${childTable} (
                id VARCHAR(36) NOT NULL,
                user_id VARCHAR(36) NULL,
                guest_token VARCHAR(128) NULL,
                draft_json JSON NOT NULL,
                PRIMARY KEY (id),
                CONSTRAINT chk_probe_xor CHECK ((user_id IS NULL) <> (guest_token IS NULL)),
                CONSTRAINT fk_probe_user FOREIGN KEY (user_id) REFERENCES ${parentTable} (id) ON DELETE RESTRICT
              ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
            );
            dc.createCheckWithFkOk = true;
          } catch (err) {
            dc.createCheckWithFkError = `${err.code || err.errno}: ${err.sqlMessage || err.message}`;
            // Fallback table without CHECK so remaining compatibility tests still run
            await lease.querySql(
              `CREATE TABLE ${childTable} (
                id VARCHAR(36) NOT NULL,
                user_id VARCHAR(36) NULL,
                guest_token VARCHAR(128) NULL,
                draft_json JSON NOT NULL,
                PRIMARY KEY (id),
                CONSTRAINT fk_probe_user FOREIGN KEY (user_id) REFERENCES ${parentTable} (id) ON DELETE RESTRICT
              ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
            );
          }

          const parentId = crypto.randomUUID();
          const bigVndSample = '9007199254740993'; // Exceeds JS Number.MAX_SAFE_INTEGER
          await lease.querySql(
            `INSERT INTO ${parentTable} (id, code, amount_vnd) VALUES (?, ?, ?)`,
            [parentId, 'PROBE-01', bigVndSample]
          );
          const [[bigRow]] = await lease.querySql(
            `SELECT amount_vnd FROM ${parentTable} WHERE id = ?`,
            [parentId]
          );
          dc.bigIntExactRoundTripOk = String(bigRow && bigRow.amount_vnd) === bigVndSample;

          // UNIQUE test
          try {
            await lease.querySql(`INSERT INTO ${parentTable} (id, code) VALUES (?, ?)`, [
              crypto.randomUUID(),
              'PROBE-01',
            ]);
          } catch (err) {
            dc.uniqueViolationRejected = err.errno === 1062 || err.code === 'ER_DUP_ENTRY';
          }

          // Valid JSON + XOR inserts
          const sampleDraft = { schemaVersion: 2, label: 'Phòng khách tối giản', rotationDeg: 15.25 };
          const childUserRow = crypto.randomUUID();
          await lease.querySql(
            `INSERT INTO ${childTable} (id, user_id, guest_token, draft_json) VALUES (?, ?, NULL, ?)`,
            [childUserRow, parentId, JSON.stringify(sampleDraft)]
          );
          dc.validInsertUserOk = true;

          const childGuestRow = crypto.randomUUID();
          await lease.querySql(
            `INSERT INTO ${childTable} (id, user_id, guest_token, draft_json) VALUES (?, NULL, ?, ?)`,
            [childGuestRow, 'guest-tok-01', JSON.stringify({ ok: true })]
          );
          dc.validInsertGuestOk = true;

          // JSON round-trip check
          const [[jsonRow]] = await lease.querySql(`SELECT draft_json FROM ${childTable} WHERE id = ?`, [
            childUserRow,
          ]);
          const parsedDraft =
            typeof jsonRow.draft_json === 'string' ? JSON.parse(jsonRow.draft_json) : jsonRow.draft_json;
          dc.jsonRoundTripOk =
            parsedDraft.schemaVersion === 2 &&
            parsedDraft.label === 'Phòng khách tối giản' &&
            parsedDraft.rotationDeg === 15.25;

          // CHECK XOR negative tests (only meaningful if CREATE TABLE with CHECK succeeded)
          if (dc.createCheckWithFkOk) {
            const tryExpectReject = async (sql, params) => {
              try {
                await lease.querySql(sql, params);
                return false;
              } catch (_) {
                return true;
              }
            };
            dc.invalidInsertBothNullRejected = await tryExpectReject(
              `INSERT INTO ${childTable} (id, user_id, guest_token, draft_json) VALUES (?, NULL, NULL, ?)`,
              [crypto.randomUUID(), '{}']
            );
            dc.invalidInsertBothSetRejected = await tryExpectReject(
              `INSERT INTO ${childTable} (id, user_id, guest_token, draft_json) VALUES (?, ?, ?, ?)`,
              [crypto.randomUUID(), parentId, 'guest-both', '{}']
            );
            dc.invalidUpdateBothNullRejected = await tryExpectReject(
              `UPDATE ${childTable} SET user_id = NULL, guest_token = NULL WHERE id = ?`,
              [childUserRow]
            );
            dc.invalidUpdateBothSetRejected = await tryExpectReject(
              `UPDATE ${childTable} SET user_id = ?, guest_token = ? WHERE id = ?`,
              [parentId, 'guest-both', childUserRow]
            );
            if (
              !dc.invalidInsertBothNullRejected ||
              !dc.invalidInsertBothSetRejected ||
              !dc.invalidUpdateBothNullRejected ||
              !dc.invalidUpdateBothSetRejected
            ) {
              report.warnings.push(
                'DB CHECK constraint was NOT enforced on invalid INSERT/UPDATE (likely tidb_enable_check_constraint=OFF); keep app-layer assertUploadedRoomXor() mandatory.'
              );
            }
          }

          // FK ON DELETE RESTRICT test
          try {
            await lease.querySql(`DELETE FROM ${parentTable} WHERE id = ?`, [parentId]);
          } catch (err) {
            dc.fkDeleteRestrictRejected =
              err.errno === 1451 || err.code === 'ER_ROW_IS_REFERENCED_2' || err.code === 'ER_ROW_IS_REFERENCED';
          }

          // Advisory lock test across TWO physical connections (`GET_LOCK(?, 1)` per TiDB timeout range 1..3600)
          const [[lk]] = await lease.querySql('SELECT GET_LOCK(?, 1) AS locked', [lockName]);
          dc.getLockTimeout1Acquired = Number(lk && lk.locked) === 1;
          let lease2 = null;
          try {
            lease2 = await acquirePoolConnection(pool, { acquireTimeoutMs: 8000 });
            if (dc.getLockTimeout1Acquired) {
              const [[lk2Blocked]] = await lease2.querySql('SELECT GET_LOCK(?, 1) AS locked', [lockName]);
              dc.getLockContentionBlockedSecondSession = Number(lk2Blocked && lk2Blocked.locked) === 0;
              const [[rl]] = await lease.querySql('SELECT RELEASE_LOCK(?) AS released', [lockName]);
              dc.getLockReleaseOk = Number(rl && rl.released) === 1;
              const [[lk2Reacq]] = await lease2.querySql('SELECT GET_LOCK(?, 1) AS locked', [lockName]);
              dc.getLockReacquiredAfterReleaseOk = Number(lk2Reacq && lk2Reacq.locked) === 1;
              if (dc.getLockReacquiredAfterReleaseOk) {
                await lease2.querySql('SELECT RELEASE_LOCK(?) AS released', [lockName]);
              }
            }

            // SELECT ... FOR UPDATE + uncommitted isolation visibility + ROLLBACK test across 2 connections
            await lease.querySql('START TRANSACTION');
            try {
              const [lockedRows] = await lease.querySql(
                `SELECT id FROM ${parentTable} WHERE id = ? FOR UPDATE`,
                [parentId]
              );
              dc.selectForUpdateOk = Array.isArray(lockedRows) && lockedRows.length === 1;
              await lease.querySql(`UPDATE ${parentTable} SET code = 'ROLLED-BACK' WHERE id = ?`, [parentId]);
              const [[peerRead]] = await lease2.querySql(
                `SELECT code FROM ${parentTable} WHERE id = ?`,
                [parentId]
              );
              dc.txIsolationHidesUncommittedWrite = Boolean(peerRead && peerRead.code === 'PROBE-01');
              await lease.querySql('ROLLBACK');
            } catch (txErr) {
              await lease.querySql('ROLLBACK').catch(() => {});
              throw txErr;
            }
            const [[afterRb]] = await lease.querySql(`SELECT code FROM ${parentTable} WHERE id = ?`, [parentId]);
            dc.transactionRollbackOk = Boolean(afterRb && afterRb.code === 'PROBE-01');
          } finally {
            if (lease2 && !lease2.isClosed()) {
              lease2.releaseOnce();
            }
          }
        } finally {
          await lease.querySql(`DROP TABLE IF EXISTS ${childTable}`).catch(() => {});
          await lease.querySql(`DROP TABLE IF EXISTS ${parentTable}`).catch(() => {});
          dc.cleanedUp = true;
        }
      }

      report.ok = true;
      lease.releaseOnce();
      return report;
    } catch (err) {
      if (!lease.isClosed()) {
        try {
          lease.destroyOnce('TIDB_PROBE_ERROR');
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
  const allowDisposableProbe =
    args.has('--allow-disposable-probe') || process.env.ALLOW_TIDB_DISPOSABLE_PROBE === 'true';
  probeTiDbCompatibility({ env: process.env, allowDisposableProbe })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(
        JSON.stringify(
          {
            ok: false,
            code: err && err.code ? err.code : 'TIDB_PROBE_FAILED',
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
  probeTiDbCompatibility,
});
