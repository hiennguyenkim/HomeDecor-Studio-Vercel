'use strict';

const net = require('node:net');
const mysql = require('mysql2/promise');
const {
  MYSQL_SESSION_TIMEZONE,
  MYSQL_INIT_TIMEZONE_SQL,
  formatUtcPlus7Iso,
} = require('../config/timezone');
const { buildMysqlSslOptions, verifyTlsSocketIdentity } = require('../config/mysqlTls');

// S03-R4: Connection readiness verifies ONLY live query execution, session timezone (+07:00),
// and (when TLS is enabled) active session Ssl_cipher. Never fabricates storage engine assumptions.
const READINESS_PROBE_SQL =
  'SELECT 1 AS ok, @@session.time_zone AS session_tz, VERSION() AS server_version';
const READINESS_SSL_CIPHER_SQL = "SHOW SESSION STATUS LIKE 'Ssl_cipher'";

function createTaggedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function buildPoolOptions(dbConfig, { onSocketCreated = null } = {}) {
  const effectiveConnectionLimit =
    dbConfig.dialect === 'tidb'
      ? Math.min(2, Math.max(1, Number(dbConfig.readinessConnectionLimit || 1)))
      : dbConfig.connectionLimit;
  const opts = {
    host: dbConfig.host,
    port: dbConfig.port,
    user: dbConfig.user,
    password: dbConfig.password,
    connectionLimit: effectiveConnectionLimit,
    waitForConnections: true,
    // S03: Finite queue limit (never unbounded 0)
    queueLimit: dbConfig.queueLimit || 10,
    connectTimeout: dbConfig.connectTimeoutMs,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    timezone: MYSQL_SESSION_TIMEZONE,
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    multipleStatements: false,
    namedPlaceholders: false,
  };

  if (dbConfig.database) {
    opts.database = dbConfig.database;
  }
  const sslOpts = buildMysqlSslOptions(dbConfig);
  if (sslOpts) {
    opts.ssl = sslOpts;
  }

  // Real mysql2 socket factory enables deterministic cancellation of stalled TCP handshakes
  // and hung queries during readiness timeout or server shutdown without private driver hacks.
  if (typeof onSocketCreated === 'function') {
    opts.stream = (streamOpts) => {
      const cfg = (streamOpts && streamOpts.config) || opts;
      const sock = net.connect(cfg.port, cfg.host);
      if (cfg.enableKeepAlive) {
        sock.once('connect', () => {
          sock.setKeepAlive(true, cfg.keepAliveInitialDelay || 10000);
        });
      }
      sock.setNoDelay(true);
      onSocketCreated(sock);
      return sock;
    };
  }

  return opts;
}

function classifyMySqlError(err) {
  const code = err && err.code ? String(err.code) : 'UNKNOWN';
  if (
    code === 'READINESS_PROBE_TIMEOUT' ||
    code === 'ETIMEDOUT' ||
    code === 'PROTOCOL_SEQUENCE_TIMEOUT'
  ) {
    return 'MYSQL_TIMEOUT';
  }
  if (code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR') {
    return 'MYSQL_AUTH_FAILED';
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH') {
    return 'MYSQL_UNREACHABLE';
  }
  if (code === 'ER_BAD_DB_ERROR') {
    return 'MYSQL_SCHEMA_NOT_FOUND';
  }
  if (code === 'MYSQL_TLS_NOT_ACTIVE') {
    return 'MYSQL_TLS_NOT_ACTIVE';
  }
  if (code === 'MYSQL_TLS_IDENTITY_MISMATCH' || code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    return 'MYSQL_TLS_IDENTITY_MISMATCH';
  }
  if (
    code === 'HANDSHAKE_SSL_ERROR' ||
    code === 'MYSQL_TLS_UNAUTHORIZED' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'CERT_HAS_EXPIRED'
  ) {
    return 'MYSQL_TLS_HANDSHAKE_FAILED';
  }
  if (code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') {
    return 'MYSQL_TLS_REQUIRED';
  }
  if (code === 'MYSQL_POOL_CLOSED') {
    return 'MYSQL_POOL_CLOSED';
  }
  return 'MYSQL_UNAVAILABLE';
}

/**
 * S06: Public HTTP projection strips internal serverVersion and raw diagnostics.
 */
function toPublicReadinessStatus(result) {
  if (!result || typeof result !== 'object') {
    return {
      scope: 'connection',
      status: 'DOWN',
      ready: false,
      reason: 'MYSQL_UNAVAILABLE',
    };
  }

  return {
    scope: 'connection',
    status: result.status,
    ready: Boolean(result.ready),
    reason: result.reason,
  };
}

function destroySocketSet(socketSet, abortErr) {
  if (!socketSet || socketSet.size === 0) return 0;
  let abortedCount = 0;
  const snapshot = Array.from(socketSet);
  socketSet.clear();

  for (const sock of snapshot) {
    if (!sock || sock.destroyed) continue;
    abortedCount += 1;
    // Guard against unhandled socket 'error' event if driver already detached listeners
    if (typeof sock.listenerCount === 'function' && sock.listenerCount('error') === 0) {
      sock.once('error', () => {});
    }
    try {
      sock.destroy(abortErr);
    } catch (_) {
      // ignore socket destroy error on already-closing handle
    }
  }

  return abortedCount;
}

/**
 * Strictly read-only MySQL 8.x connection readiness service (ZERO writes, ZERO DDL).
 * S03-R1..R4 & Condition B guarantees:
 * - Lifecycle-bound single-flight: inFlightProbe stays active until lifecyclePromise settles.
 * - Timeout covers BOTH getConnection() wait AND SQL execution, aborting real mysql2 sockets immediately.
 * - Single-owner connection state machine guarantees release() or destroy() at most once (=== 1).
 * - Late-arriving connections after timeout/shutdown are destroyed once with zero SQL executed.
 * - close() is idempotent (pool.end() at most once), blocks new probes, completes connection/socket
 *   cleanup BEFORE pool.end(), terminates queued acquisitions via pool.end(), and awaits all lifecycles.
 * - Connection readiness verifies ONLY live query (ok=1) and session timezone (+07:00); never fabricates InnoDB.
 */
function createMySqlReadinessService({ dbConfig, logger, createPoolFn = mysql.createPool }) {
  let pool = null;
  let closing = false;
  let closed = false;
  let closePromise = null;
  let inFlightProbe = null;
  let activeAcquiringSockets = null;
  let quarantinedDestroyFailures = 0;
  const activePoolSockets = new Set();
  const activeLifecycles = new Set();

  function trackPoolSocket(sock) {
    activePoolSockets.add(sock);
    const acquiringSet = activeAcquiringSockets;
    if (acquiringSet) {
      acquiringSet.add(sock);
    }
    sock.once('close', () => {
      activePoolSockets.delete(sock);
      if (acquiringSet) {
        acquiringSet.delete(sock);
      }
    });
  }

  function ensurePool() {
    if (!dbConfig.enabled) return null;
    if (closing || closed) {
      throw createTaggedError('MYSQL_POOL_CLOSED', 'MySQL readiness pool is closing or closed');
    }
    if (!pool) {
      pool = createPoolFn(buildPoolOptions(dbConfig, { onSocketCreated: trackPoolSocket }));
    }
    return pool;
  }

  function buildFailureResult(err, startedAt, checkedAt, correlationId) {
    const reason = classifyMySqlError(err);
    const latencyMs = Date.now() - startedAt;
    if (logger) {
      logger.error('MySQL readiness probe failed', {
        correlationId,
        scope: 'connection',
        reason,
        errorCode: err && err.code ? err.code : 'UNKNOWN',
        latencyMs,
        error: err,
      });
    }
    return {
      scope: 'connection',
      status: 'DOWN',
      ready: false,
      reason,
      diagnostics: {
        verifiedMysqlSessionTimezone: null,
        latencyMs,
        checkedAt,
      },
    };
  }

  function evaluateProbeRow(row, startedAt, checkedAt, correlationId, tlsCheck = {}) {
    const latencyMs = Date.now() - startedAt;
    const okVal = row ? Number(row.ok) : 0;
    const verifiedSessionTz = row && row.session_tz ? String(row.session_tz) : null;
    const serverVersion = row && row.server_version ? String(row.server_version) : null;
    const sslRequired = Boolean(tlsCheck.sslRequired);
    const verifiedSslCipher = tlsCheck.sslCipher ? String(tlsCheck.sslCipher).trim() : null;

    if (okVal !== 1) {
      return {
        scope: 'connection',
        status: 'DEGRADED',
        ready: false,
        reason: 'MYSQL_PROBE_INVALID_RESULT',
        diagnostics: {
          verifiedMysqlSessionTimezone: verifiedSessionTz,
          verifiedSslCipher,
          latencyMs,
          checkedAt,
        },
      };
    }

    if (verifiedSessionTz !== MYSQL_SESSION_TIMEZONE) {
      if (logger) {
        logger.warn('MySQL readiness failed due to timezone mismatch', {
          correlationId,
          scope: 'connection',
          configuredMysqlSessionTimezone: MYSQL_SESSION_TIMEZONE,
          verifiedMysqlSessionTimezone: verifiedSessionTz,
          latencyMs,
        });
      }
      return {
        scope: 'connection',
        status: 'DEGRADED',
        ready: false,
        reason: 'MYSQL_TIMEZONE_MISMATCH',
        diagnostics: {
          verifiedMysqlSessionTimezone: verifiedSessionTz,
          verifiedSslCipher,
          latencyMs,
          checkedAt,
        },
      };
    }

    if (sslRequired && !verifiedSslCipher) {
      if (logger) {
        logger.error('MySQL readiness failed because TLS session cipher is empty', {
          correlationId,
          scope: 'connection',
          sslRequired: true,
          verifiedSslCipher: null,
          latencyMs,
        });
      }
      return {
        scope: 'connection',
        status: 'DEGRADED',
        ready: false,
        reason: 'MYSQL_TLS_NOT_ACTIVE',
        diagnostics: {
          verifiedMysqlSessionTimezone: verifiedSessionTz,
          verifiedSslCipher: null,
          latencyMs,
          checkedAt,
        },
      };
    }

    // S01, S06, S03-R4 & TLS-01: Verified connection, session TZ, and active TLS Ssl_cipher recorded internally;
    // never fabricates storage engine assumptions.
    if (logger) {
      logger.info('MySQL connection readiness verified', {
        correlationId,
        scope: 'connection',
        verifiedMysqlSessionTimezone: verifiedSessionTz,
        verifiedSslCipher,
        tlsVerifyIdentity: sslRequired ? dbConfig.sslVerifyIdentity !== false : false,
        tlsPeerChecked: Boolean(tlsCheck.tlsIdentityInfo && tlsCheck.tlsIdentityInfo.checked),
        serverVersion,
        latencyMs,
      });
    }

    return {
      scope: 'connection',
      status: 'UP',
      ready: true,
      reason: 'OK',
      diagnostics: {
        verifiedMysqlSessionTimezone: verifiedSessionTz,
        verifiedSslCipher,
        tlsVerifyIdentity: sslRequired ? dbConfig.sslVerifyIdentity !== false : false,
        tlsIdentityInfo: tlsCheck.tlsIdentityInfo || null,
        serverVersion,
        latencyMs,
        checkedAt,
      },
    };
  }

  function startSingleFlightProbe(activePool, correlationId) {
    const startedAt = Date.now();
    const checkedAt = formatUtcPlus7Iso(new Date());

    let resultSettled = false;
    let timedOut = false;
    let cancelledForShutdown = false;
    let timer = null;
    let resolveResult;
    let rejectActiveQuery = null;

    // Single-owner connection state machine (S03-R3): guarantees release() or destroy() <= 1 time
    let ownedConn = null;
    let hadAcquiredConnection = false;
    let connCleanedUp = false;
    let abortedPendingSockets = 0;

    const acquiringSockets = new Set();
    const probeSockets = new Set();

    const resultPromise = new Promise((resolve) => {
      resolveResult = resolve;
    });

    const clearProbeTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const finishResult = (result) => {
      if (resultSettled) return;
      resultSettled = true;
      clearProbeTimer();
      // S03-R1: NEVER clear inFlightProbe here — single-flight remains bound to lifecyclePromise!
      resolveResult(result);
    };

    const bindOwnedConnection = (conn) => {
      if (!conn || hadAcquiredConnection) return;
      ownedConn = conn;
      hadAcquiredConnection = true;
      for (const sock of acquiringSockets) {
        probeSockets.add(sock);
      }
      acquiringSockets.clear();
      if (activeAcquiringSockets === acquiringSockets) {
        activeAcquiringSockets = null;
      }
    };

    const runAbortableQuery = (conn, queryOpts) => {
      const rawQueryPromise = Promise.resolve().then(() => conn.query(queryOpts));
      // Prevent unhandled rejection if driver rejects after abort cleanup already fired
      rawQueryPromise.catch(() => {});

      return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = (abortErr) => {
          if (settled) return;
          settled = true;
          rejectActiveQuery = null;
          reject(abortErr);
        };
        rejectActiveQuery = onAbort;

        rawQueryPromise.then(
          (value) => {
            if (settled) return;
            settled = true;
            if (rejectActiveQuery === onAbort) rejectActiveQuery = null;
            resolve(value);
          },
          (err) => {
            if (settled) return;
            settled = true;
            if (rejectActiveQuery === onAbort) rejectActiveQuery = null;
            reject(err);
          }
        );
      });
    };

    const cleanupOwnedConnectionOnce = ({ forceDestroy = false, abortErr = null } = {}) => {
      if (!ownedConn || connCleanedUp) {
        return false;
      }
      connCleanedUp = true;
      const conn = ownedConn;
      ownedConn = null;

      if (forceDestroy) {
        const socketsToAbort = probeSockets.size > 0 ? probeSockets : activePoolSockets;
        if (socketsToAbort.size > 0) {
          destroySocketSet(
            socketsToAbort,
            abortErr || createTaggedError('READINESS_PROBE_TIMEOUT', 'MySQL readiness probe aborted')
          );
        }
        if (typeof conn.destroy === 'function') {
          try {
            conn.destroy();
          } catch (destroyErr) {
            quarantinedDestroyFailures += 1;
            if (logger) {
              logger.error('MySQL connection forceDestroy threw; connection quarantined and not released', {
                correlationId,
                error: destroyErr,
              });
            }
          }
        } else {
          // Strict force-destroy contract: NEVER fall back to conn.release() when destroy() is unavailable.
          quarantinedDestroyFailures += 1;
          if (logger) {
            logger.error('MySQL connection forceDestroy unavailable; connection quarantined and not released', {
              correlationId,
              reason: abortErr && abortErr.code ? abortErr.code : 'FORCE_DESTROY_UNAVAILABLE',
            });
          }
        }
        if (rejectActiveQuery) {
          rejectActiveQuery(
            abortErr || createTaggedError('READINESS_PROBE_TIMEOUT', 'MySQL readiness probe aborted')
          );
        }
        return true;
      }

      if (typeof conn.release === 'function') {
        try {
          conn.release();
        } catch (_) {
          // ignore release error on closed connection
        }
      }
      return true;
    };

    const abortPendingAcquisitionSockets = (abortErr) => {
      if (acquiringSockets.size === 0) return 0;
      const count = destroySocketSet(acquiringSockets, abortErr);
      abortedPendingSockets += count;
      return count;
    };

    const cancelForTimeout = () => {
      timedOut = true;
      const timeoutErr = createTaggedError(
        'READINESS_PROBE_TIMEOUT',
        `MySQL readiness probe exceeded ${dbConfig.readinessTimeoutMs}ms`
      );
      if (ownedConn) {
        cleanupOwnedConnectionOnce({ forceDestroy: true, abortErr: timeoutErr });
      } else {
        abortPendingAcquisitionSockets(timeoutErr);
      }
      finishResult(buildFailureResult(timeoutErr, startedAt, checkedAt, correlationId));
    };

    const cancelForShutdown = () => {
      cancelledForShutdown = true;
      clearProbeTimer();
      const shutdownErr = createTaggedError(
        'MYSQL_POOL_CLOSED',
        'MySQL readiness probe aborted due to server shutdown'
      );
      if (ownedConn) {
        cleanupOwnedConnectionOnce({ forceDestroy: true, abortErr: shutdownErr });
      } else {
        abortPendingAcquisitionSockets(shutdownErr);
      }
      finishResult(buildFailureResult(shutdownErr, startedAt, checkedAt, correlationId));
    };

    // Timeout starts BEFORE getConnection() so stalled connection acquisition is bounded too
    timer = setTimeout(cancelForTimeout, dbConfig.readinessTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    const lifecyclePromise = (async () => {
      activeAcquiringSockets = acquiringSockets;
      try {
        const conn = await activePool.getConnection();
        bindOwnedConnection(conn);

        // Late-connection guard: destroy immediately if timeout or shutdown occurred during getConnection()
        if (timedOut || cancelledForShutdown || closing || closed) {
          const abortErr = timedOut
            ? createTaggedError('READINESS_PROBE_TIMEOUT', 'MySQL readiness probe timed out during connection acquisition')
            : createTaggedError('MYSQL_POOL_CLOSED', 'MySQL pool is closing');
          cleanupOwnedConnectionOnce({ forceDestroy: true, abortErr });
          if (!resultSettled) {
            finishResult(buildFailureResult(abortErr, startedAt, checkedAt, correlationId));
          }
          return;
        }

        let tlsIdentityInfo = null;
        if (dbConfig.ssl) {
          tlsIdentityInfo = verifyTlsSocketIdentity(conn, dbConfig.host, {
            verifyIdentity: dbConfig.sslVerifyIdentity !== false,
          });
        }

        const remainingInitMs = Math.max(50, dbConfig.readinessTimeoutMs - (Date.now() - startedAt));
        await runAbortableQuery(conn, { sql: MYSQL_INIT_TIMEZONE_SQL, timeout: remainingInitMs });

        if (timedOut || cancelledForShutdown || closing || closed) {
          cleanupOwnedConnectionOnce({ forceDestroy: true });
          return;
        }

        const remainingProbeMs = Math.max(50, dbConfig.readinessTimeoutMs - (Date.now() - startedAt));
        const [rows] = await runAbortableQuery(conn, { sql: READINESS_PROBE_SQL, timeout: remainingProbeMs });

        if (timedOut || cancelledForShutdown || closing || closed) {
          cleanupOwnedConnectionOnce({ forceDestroy: true });
          return;
        }

        let sslCipher = null;
        if (dbConfig.ssl) {
          const remainingSslMs = Math.max(50, dbConfig.readinessTimeoutMs - (Date.now() - startedAt));
          const [sslRows] = await runAbortableQuery(conn, {
            sql: READINESS_SSL_CIPHER_SQL,
            timeout: remainingSslMs,
          });
          if (timedOut || cancelledForShutdown || closing || closed) {
            cleanupOwnedConnectionOnce({ forceDestroy: true });
            return;
          }
          const cipherRow = Array.isArray(sslRows) && sslRows.length > 0 ? sslRows[0] : null;
          sslCipher = cipherRow && (cipherRow.Value || cipherRow.value)
            ? String(cipherRow.Value || cipherRow.value).trim()
            : '';
        }

        const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
        cleanupOwnedConnectionOnce({ forceDestroy: false });
        finishResult(
          evaluateProbeRow(row, startedAt, checkedAt, correlationId, {
            sslRequired: Boolean(dbConfig.ssl),
            sslCipher,
            tlsIdentityInfo,
          })
        );
      } catch (err) {
        cleanupOwnedConnectionOnce({ forceDestroy: true, abortErr: err });
        if (!resultSettled) {
          finishResult(buildFailureResult(err, startedAt, checkedAt, correlationId));
        }
      } finally {
        clearProbeTimer();
        rejectActiveQuery = null;
        if (activeAcquiringSockets === acquiringSockets) {
          activeAcquiringSockets = null;
        }
        acquiringSockets.clear();
        probeSockets.clear();
      }
    })();

    const lifecycleEntry = {
      lifecyclePromise,
      requiresPreEndCleanup: () => hadAcquiredConnection || abortedPendingSockets > 0,
    };

    const probeHandle = {
      resultPromise,
      lifecyclePromise,
      cancelForShutdown,
    };

    activeLifecycles.add(lifecycleEntry);
    lifecyclePromise.finally(() => {
      activeLifecycles.delete(lifecycleEntry);
      if (inFlightProbe === probeHandle) {
        inFlightProbe = null;
      }
    });

    return probeHandle;
  }

  async function checkReadiness(correlationId = null) {
    const startedAt = Date.now();
    const checkedAt = formatUtcPlus7Iso(new Date());

    if (!dbConfig.enabled) {
      return {
        scope: 'connection',
        status: 'DISABLED',
        ready: false,
        reason: 'MYSQL_DISABLED_BY_CONFIG',
        diagnostics: {
          verifiedMysqlSessionTimezone: null,
          latencyMs: Date.now() - startedAt,
          checkedAt,
        },
      };
    }

    if (closing || closed) {
      return {
        scope: 'connection',
        status: 'DOWN',
        ready: false,
        reason: 'MYSQL_POOL_CLOSED',
        diagnostics: {
          verifiedMysqlSessionTimezone: null,
          latencyMs: Date.now() - startedAt,
          checkedAt,
        },
      };
    }

    // S03-R1: Lifecycle-bound single-flight deduplication — no new probe starts while prior lifecycle is alive
    if (inFlightProbe) {
      return inFlightProbe.resultPromise;
    }

    try {
      const activePool = ensurePool();
      const probe = startSingleFlightProbe(activePool, correlationId);
      inFlightProbe = probe;
      return probe.resultPromise;
    } catch (err) {
      return buildFailureResult(err, startedAt, checkedAt, correlationId);
    }
  }

  function close() {
    if (closePromise) {
      return closePromise;
    }

    closing = true;
    closePromise = (async () => {
      // 1. Cancel any active probe (destroys acquired connection or pending handshake sockets immediately)
      if (inFlightProbe) {
        inFlightProbe.cancelForShutdown();
      }

      // 2. For lifecycles that already acquired a connection or aborted pending handshake sockets,
      //    await full cleanup & lifecycle settlement STRICTLY BEFORE pool.end().
      const preEndLifecycles = [];
      for (const entry of activeLifecycles) {
        if (entry.requiresPreEndCleanup()) {
          preEndLifecycles.push(entry.lifecyclePromise);
        }
      }
      if (preEndLifecycles.length > 0) {
        await Promise.allSettled(preEndLifecycles);
      }

      // 3. Close the pool exactly once (in mysql2, pool.end() also immediately rejects queued getConnection() waiters)
      if (pool && typeof pool.end === 'function') {
        const closingPool = pool;
        pool = null;
        await closingPool.end();
      }

      // 4. Await ALL remaining lifecycles (e.g., queued getConnection() terminated by pool.end()
      //    or late-arriving connections destroyed by the late-connection guard). Zero fake timers.
      if (activeLifecycles.size > 0) {
        await Promise.allSettled(Array.from(activeLifecycles, (entry) => entry.lifecyclePromise));
      }

      // 5. Final safety cleanup for any remaining open sockets tracked by this pool
      destroySocketSet(
        activePoolSockets,
        createTaggedError('MYSQL_POOL_CLOSED', 'MySQL readiness pool closed')
      );

      inFlightProbe = null;
      closed = true;
    })();

    return closePromise;
  }

  return Object.freeze({
    checkReadiness,
    close,
    isClosed: () => closed,
    isClosing: () => closing,
    getActiveLifecycleCount: () => activeLifecycles.size,
    getTrackedSocketCount: () => activePoolSockets.size,
    getQuarantinedDestroyFailureCount: () => quarantinedDestroyFailures,
  });
}

module.exports = Object.freeze({
  READINESS_PROBE_SQL,
  READINESS_SSL_CIPHER_SQL,
  buildPoolOptions,
  classifyMySqlError,
  toPublicReadinessStatus,
  createMySqlReadinessService,
});
