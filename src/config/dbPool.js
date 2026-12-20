'use strict';

const crypto = require('crypto');
const mysqlPromise = require('mysql2/promise');
const {
  MYSQL_SESSION_TIMEZONE,
  MYSQL_INIT_TIMEZONE_SQL,
} = require('./timezone');
const { buildMysqlSslOptions, verifyTlsSocketIdentity } = require('./mysqlTls');

// NFR-P-08 / EDR-102 / EDR-103 fixed pool & driver invariants
const FIXED_CONNECTION_LIMIT = 10;
// HDS-MASTER-02 SA Decision: TiDB Cloud Serverless pool budget per warm instance (2 repo + 1 readiness = 3)
const TIDB_DEFAULT_REPO_CONNECTION_LIMIT = 2;
const TIDB_MAX_REPO_CONNECTION_LIMIT = 5;
const FIXED_WAIT_FOR_CONNECTIONS = true;
const FIXED_QUEUE_LIMIT = 0;
const DEFAULT_MAX_PENDING_ACQUIRE_WAITERS = 50;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 2000;
const DEFAULT_DRAIN_TIMEOUT_MS = 5000;
const DEFAULT_DRIVER_END_TIMEOUT_MS = 3000;
const DEFAULT_SOCKET_CLOSE_OBSERVE_TIMEOUT_MS = 250;

const LOCK_NAMESPACE_MODES = Object.freeze({
  SECTION4_CANONICAL: 'SECTION4_CANONICAL',
  DB_HASH16_PREFIXED: 'DB_HASH16_PREFIXED',
});

const SOCKET_CLOSURE_STATES = Object.freeze({
  IN_FLIGHT: 'IN_FLIGHT',
  QUARANTINED: 'QUARANTINED',
  LOCAL_SOCKET_CLOSED: 'LOCAL_SOCKET_CLOSED',
});

const DRIVER_LIFECYCLE_STATES = Object.freeze({
  ACTIVE: 'ACTIVE',
  DRIVER_RELEASE_CALL_RETURNED: 'DRIVER_RELEASE_CALL_RETURNED',
  DRIVER_DESTROY_CALL_RETURNED: 'DRIVER_DESTROY_CALL_RETURNED',
  LOCAL_SOCKET_CLOSE_OBSERVED: 'LOCAL_SOCKET_CLOSE_OBSERVED',
  DRIVER_CLEANUP_FAILED_UNKNOWN: 'DRIVER_CLEANUP_FAILED_UNKNOWN',
});

const DRIVER_END_TIMEOUT_SENTINEL = Symbol('DRIVER_END_TIMEOUT_SENTINEL');
const POOL_STATE_MAP = new WeakMap();

function createPoolError(code, message, props = {}, causeErr = undefined) {
  const options = causeErr !== undefined ? { cause: causeErr } : undefined;
  const err = new Error(message, options);
  err.code = code;
  if (causeErr !== undefined && err.cause !== causeErr) {
    err.cause = causeErr;
  }
  for (const [key, val] of Object.entries(props)) {
    err[key] = val;
  }
  return err;
}

function validatePositiveFiniteInt(value, defaultValue, name) {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw createPoolError(
      'INVALID_POOL_TIMING_OPTION',
      `${name} must be a positive finite integer, got ${value}`
    );
  }
  return value;
}

function validateNonNegativeFiniteInt(value, defaultValue, name) {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw createPoolError(
      'INVALID_POOL_TIMING_OPTION',
      `${name} must be a non-negative finite integer, got ${value}`
    );
  }
  return value;
}

function assertPoolInvariant(condition, fieldName, expected, actual) {
  if (!condition) {
    throw createPoolError(
      'INVALID_POOL_CONFIGURATION_INVARIANT',
      `Pool option "${fieldName}" is fixed to ${JSON.stringify(expected)} by NFR/EDR, got ${JSON.stringify(actual)}`
    );
  }
}

/**
 * Builds and validates the immutable mysql2 pool configuration and pool-level
 * advisory lock namespace configuration.
 *
 * @param {object} [options={}]
 * @returns {{ mysqlPoolConfig: object, lockNamespaceConfig: object, runtimeDefaults: object }}
 */
function buildMysqlPoolConfig(options = {}) {
  if (options === null || typeof options !== 'object') {
    throw createPoolError('INVALID_POOL_OPTIONS', 'Pool options must be a plain object');
  }

  const dialect = options.dialect !== undefined ? String(options.dialect).trim().toLowerCase() : 'mysql';
  if (dialect !== 'mysql' && dialect !== 'tidb') {
    throw createPoolError(
      'INVALID_POOL_CONFIGURATION_INVARIANT',
      `Unsupported pool dialect: "${dialect}" (expected "mysql" or "tidb")`
    );
  }

  const connectionLimit =
    options.connectionLimit !== undefined
      ? options.connectionLimit
      : dialect === 'tidb'
        ? TIDB_DEFAULT_REPO_CONNECTION_LIMIT
        : FIXED_CONNECTION_LIMIT;
  const waitForConnections =
    options.waitForConnections !== undefined
      ? options.waitForConnections
      : FIXED_WAIT_FOR_CONNECTIONS;
  const queueLimit = options.queueLimit !== undefined ? options.queueLimit : FIXED_QUEUE_LIMIT;
  const timezone = options.timezone !== undefined ? options.timezone : MYSQL_SESSION_TIMEZONE;
  const supportBigNumbers =
    options.supportBigNumbers !== undefined ? options.supportBigNumbers : true;
  const bigNumberStrings =
    options.bigNumberStrings !== undefined ? options.bigNumberStrings : true;
  const namedPlaceholders =
    options.namedPlaceholders !== undefined ? options.namedPlaceholders : false;
  const decimalNumbers =
    options.decimalNumbers !== undefined ? options.decimalNumbers : false;
  const multipleStatements =
    options.multipleStatements !== undefined ? options.multipleStatements : false;

  if (dialect === 'tidb') {
    const validTidbLimit =
      typeof connectionLimit === 'number' &&
      Number.isInteger(connectionLimit) &&
      connectionLimit >= 1 &&
      connectionLimit <= TIDB_MAX_REPO_CONNECTION_LIMIT;
    assertPoolInvariant(
      validTidbLimit,
      'connectionLimit(tidb)',
      `integer 1..${TIDB_MAX_REPO_CONNECTION_LIMIT}`,
      connectionLimit
    );
  } else {
    assertPoolInvariant(
      connectionLimit === FIXED_CONNECTION_LIMIT,
      'connectionLimit',
      FIXED_CONNECTION_LIMIT,
      connectionLimit
    );
  }
  assertPoolInvariant(waitForConnections === FIXED_WAIT_FOR_CONNECTIONS, 'waitForConnections', FIXED_WAIT_FOR_CONNECTIONS, waitForConnections);
  assertPoolInvariant(queueLimit === FIXED_QUEUE_LIMIT, 'queueLimit', FIXED_QUEUE_LIMIT, queueLimit);
  assertPoolInvariant(timezone === MYSQL_SESSION_TIMEZONE, 'timezone', MYSQL_SESSION_TIMEZONE, timezone);
  assertPoolInvariant(supportBigNumbers === true, 'supportBigNumbers', true, supportBigNumbers);
  assertPoolInvariant(bigNumberStrings === true, 'bigNumberStrings', true, bigNumberStrings);
  assertPoolInvariant(namedPlaceholders === false, 'namedPlaceholders', false, namedPlaceholders);
  assertPoolInvariant(decimalNumbers === false, 'decimalNumbers', false, decimalNumbers);
  assertPoolInvariant(multipleStatements === false, 'multipleStatements', false, multipleStatements);

  const lockNamespaceMode =
    options.lockNamespaceMode !== undefined
      ? options.lockNamespaceMode
      : LOCK_NAMESPACE_MODES.SECTION4_CANONICAL;

  if (
    lockNamespaceMode !== LOCK_NAMESPACE_MODES.SECTION4_CANONICAL &&
    lockNamespaceMode !== LOCK_NAMESPACE_MODES.DB_HASH16_PREFIXED
  ) {
    throw createPoolError(
      'INVALID_LOCK_NAMESPACE_CONFIG',
      `Unsupported lockNamespaceMode: "${lockNamespaceMode}"`
    );
  }

  const rawDbName =
    options.dbName !== undefined ? options.dbName : options.database;
  let normalizedDbName = 'homedecor_default';
  if (rawDbName !== undefined && rawDbName !== null) {
    if (typeof rawDbName !== 'string' || rawDbName.trim().length === 0) {
      throw createPoolError(
        'INVALID_LOCK_NAMESPACE_CONFIG',
        'dbName / database must be a non-empty string when provided'
      );
    }
    normalizedDbName = rawDbName.trim().toLowerCase();
  } else if (lockNamespaceMode === LOCK_NAMESPACE_MODES.DB_HASH16_PREFIXED) {
    throw createPoolError(
      'INVALID_LOCK_NAMESPACE_CONFIG',
      'dbName or database is required when lockNamespaceMode is DB_HASH16_PREFIXED'
    );
  }

  const dbHash16 = crypto
    .createHash('sha256')
    .update(normalizedDbName, 'utf8')
    .digest('hex')
    .slice(0, 16);

  const lockNamespaceConfig = Object.freeze({
    lockNamespaceMode,
    dbName: normalizedDbName,
    dbHash16,
    fingerprint: `${lockNamespaceMode}::${normalizedDbName}::${dbHash16}`,
  });

  const mysqlPoolConfig = {
    host: options.host || '127.0.0.1',
    port: options.port || 3306,
    user: options.user || 'root',
    password: options.password !== undefined ? options.password : '',
    database: options.database,
    charset: options.charset || 'utf8mb4',
    connectionLimit,
    waitForConnections: FIXED_WAIT_FOR_CONNECTIONS,
    queueLimit: FIXED_QUEUE_LIMIT,
    timezone: MYSQL_SESSION_TIMEZONE,
    supportBigNumbers: true,
    bigNumberStrings: true,
    namedPlaceholders: false,
    decimalNumbers: false,
    multipleStatements: false,
  };
  if (options.connectTimeout !== undefined) {
    mysqlPoolConfig.connectTimeout = options.connectTimeout;
  }
  const hardenedSsl = buildMysqlSslOptions(options);
  if (hardenedSsl !== undefined) {
    mysqlPoolConfig.ssl = hardenedSsl;
  }

  const runtimeDefaults = Object.freeze({
    maxPendingAcquireWaiters: validatePositiveFiniteInt(
      options.maxPendingAcquireWaiters,
      DEFAULT_MAX_PENDING_ACQUIRE_WAITERS,
      'maxPendingAcquireWaiters'
    ),
    acquireTimeoutMs: validatePositiveFiniteInt(
      options.acquireTimeoutMs,
      DEFAULT_ACQUIRE_TIMEOUT_MS,
      'acquireTimeoutMs'
    ),
    drainTimeoutMs: validatePositiveFiniteInt(
      options.drainTimeoutMs,
      DEFAULT_DRAIN_TIMEOUT_MS,
      'drainTimeoutMs'
    ),
    driverEndTimeoutMs: validatePositiveFiniteInt(
      options.driverEndTimeoutMs,
      DEFAULT_DRIVER_END_TIMEOUT_MS,
      'driverEndTimeoutMs'
    ),
    socketCloseObserveTimeoutMs: validateNonNegativeFiniteInt(
      options.socketCloseObserveTimeoutMs,
      DEFAULT_SOCKET_CLOSE_OBSERVE_TIMEOUT_MS,
      'socketCloseObserveTimeoutMs'
    ),
  });

  return {
    mysqlPoolConfig: Object.freeze(mysqlPoolConfig),
    lockNamespaceConfig,
    runtimeDefaults,
  };
}

function getPoolState(pool) {
  const state = POOL_STATE_MAP.get(pool);
  if (!state) {
    throw createPoolError(
      'INVALID_DATABASE_POOL',
      'Expected a pool instance created by createDatabasePool()'
    );
  }
  return state;
}

function decrementCounterStrict(poolState, fieldName) {
  const current = poolState[fieldName];
  if (typeof current !== 'number' || !Number.isInteger(current) || current <= 0) {
    throw createPoolError(
      'POOL_COUNTER_UNDERFLOW_INVARIANT_VIOLATION',
      `Strict counter invariant violated: cannot decrement "${fieldName}" from ${current}`,
      { fieldName, current }
    );
  }
  poolState[fieldName] = current - 1;
}

function unwrapCoreConnection(connOrWrapper) {
  if (!connOrWrapper || typeof connOrWrapper !== 'object') {
    return null;
  }
  if (connOrWrapper.connection && typeof connOrWrapper.connection === 'object') {
    return connOrWrapper.connection;
  }
  return connOrWrapper;
}

function extractStream(rawConnOrCore) {
  if (!rawConnOrCore || typeof rawConnOrCore !== 'object') {
    return null;
  }
  if (rawConnOrCore.connection && rawConnOrCore.connection.stream) {
    return rawConnOrCore.connection.stream;
  }
  return rawConnOrCore.stream || null;
}

function isStreamLocallyClosed(stream) {
  // Per Node.js v20.20.2 stream semantics, `closed` indicates the 'close' event has been emitted;
  // `destroyed` alone does not guarantee 'close' has been observed.
  return Boolean(stream && stream.closed === true);
}

function validateSqlAndParams(sql, params) {
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    throw createPoolError('EMPTY_SQL_FORBIDDEN', 'SQL statement must be a non-empty string');
  }
  if (params === undefined) {
    return [];
  }
  if (!Array.isArray(params)) {
    throw createPoolError(
      'INVALID_SQL_PARAMS_MUST_BE_ARRAY',
      'SQL parameters must be an array for positional ? parameterization'
    );
  }
  return params;
}

function runRawSqlWithGuard(conn, methodName, sql, params, assertLeaseOpenForSql) {
  const normalizedParams = validateSqlAndParams(sql, params);
  assertLeaseOpenForSql();
  const fn = conn[methodName];
  if (typeof fn !== 'function') {
    throw createPoolError(
      'DRIVER_METHOD_UNAVAILABLE',
      `Underlying connection does not implement ${methodName}()`
    );
  }
  return fn.call(conn, sql, normalizedParams);
}

function executeConnectionDestroyPair(rawConn, coreConn, stream, onError) {
  let driverDestroyCallReturned = false;
  try {
    const destroyTarget =
      rawConn && typeof rawConn.destroy === 'function'
        ? rawConn
        : coreConn && typeof coreConn.destroy === 'function'
          ? coreConn
          : null;
    if (destroyTarget !== null) {
      destroyTarget.destroy();
      driverDestroyCallReturned = true;
    }
  } catch (connDestroyErr) {
    onError('CONN_DESTROY_THROW', connDestroyErr);
  }

  let streamDestroyErr = null;
  try {
    if (stream && typeof stream.destroy === 'function' && !isStreamLocallyClosed(stream)) {
      stream.destroy();
    }
  } catch (err2) {
    streamDestroyErr = err2;
    onError('STREAM_DESTROY_THROW', err2);
  }

  return { driverDestroyCallReturned, streamDestroyErr };
}

/**
 * Registers every physical connection in `poolState.openPhysicalSockets` at creation time
 * (before handshake finishes) and attaches a permanent 'close' listener.
 */
function ensurePhysicalConnectionTracked(poolState, connOrWrapper, { initialPhase = 'HANDSHAKING' } = {}) {
  const coreConn = unwrapCoreConnection(connOrWrapper);
  if (!coreConn) {
    return null;
  }

  let record = poolState.coreToPhysicalRecord.get(coreConn);
  if (record) {
    if (coreConn.threadId && !record.connectionId) {
      record.connectionId = coreConn.threadId;
    }
    return record;
  }

  const physicalId = `phys_${coreConn.threadId || 'hs'}_${++poolState.physicalSeq}`;
  const stream = extractStream(coreConn);
  const alreadyClosed = isStreamLocallyClosed(stream);

  record = {
    physicalId,
    connectionId: coreConn.threadId || null,
    coreConn,
    stream,
    socketPhase: alreadyClosed ? SOCKET_CLOSURE_STATES.LOCAL_SOCKET_CLOSED : initialPhase,
    closureTracker: null,
    localSocketCloseObserved: alreadyClosed,
    closeListenerAttached: false,
  };
  poolState.coreToPhysicalRecord.set(coreConn, record);

  if (!alreadyClosed) {
    poolState.openPhysicalSockets.set(physicalId, record);
    if (stream && typeof stream.once === 'function') {
      record.closeListenerAttached = true;
      stream.once('close', () => {
        record.localSocketCloseObserved = true;
        record.socketPhase = SOCKET_CLOSURE_STATES.LOCAL_SOCKET_CLOSED;
        poolState.openPhysicalSockets.delete(physicalId);
        if (record.closureTracker !== null) {
          record.closureTracker.finalizeAsLocalSocketClosed();
        } else {
          poolState.notifyCounterChanged();
        }
      });
    }
  }

  return record;
}

function createQuarantineEntry(poolState, closureId, rawConn, coreConn, stream, meta) {
  let attempts = 0;
  let lastError = meta.initialError || null;

  function attemptQuarantineForceClose() {
    if (meta.getClosureState() === SOCKET_CLOSURE_STATES.LOCAL_SOCKET_CLOSED) {
      return {
        quarantineId: closureId,
        resolved: true,
        localSocketCloseObserved: true,
        attempts,
        lastError: null,
      };
    }

    attempts += 1;
    let stepErr = null;
    executeConnectionDestroyPair(rawConn, coreConn, stream, (step, err) => {
      stepErr = err;
      meta.appendFailureRecord(step, err);
    });

    if (isStreamLocallyClosed(stream)) {
      meta.finalizeAsLocalSocketClosed();
      return {
        quarantineId: closureId,
        resolved: true,
        localSocketCloseObserved: true,
        attempts,
        lastError: null,
      };
    }

    lastError = stepErr || new Error('LOCAL_SOCKET_CLOSE_NOT_OBSERVED_AFTER_QUARANTINE_RETRY');
    return {
      quarantineId: closureId,
      resolved: false,
      localSocketCloseObserved: false,
      attempts,
      lastError,
    };
  }

  return Object.freeze({
    quarantineId: closureId,
    connectionId: meta.connectionId,
    sourcePhase: meta.sourcePhase,
    reason: meta.reason,
    driverLifecycleState: DRIVER_LIFECYCLE_STATES.DRIVER_CLEANUP_FAILED_UNKNOWN,
    quarantinedAt: Date.now(),
    getAttempts: () => attempts,
    getLastError: () => lastError,
    isResolved: () => meta.getClosureState() === SOCKET_CLOSURE_STATES.LOCAL_SOCKET_CLOSED,
    attemptQuarantineForceClose,
  });
}

/**
 * Initiates a proactive local socket destroy using the 3-state closure machine:
 * IN_FLIGHT -> QUARANTINED -> LOCAL_SOCKET_CLOSED.
 * Guarantees inFlightSocketClosures registration BEFORE releasing active tracking.
 */
function initiateLocalSocketDestroy(poolState, connOrWrapper, opts = {}) {
  const {
    connectionId = null,
    sourcePhase = 'LEASE_DESTROY',
    reason = 'DESTROYED',
    onReleaseActiveTracking = null,
    initialFailure = null,
    customObserveTimeoutMs = undefined,
  } = opts;

  const coreConn = unwrapCoreConnection(connOrWrapper);
  const physRecord = ensurePhysicalConnectionTracked(poolState, connOrWrapper, {
    initialPhase: 'IN_FLIGHT_CLOSE',
  });

  if (physRecord && physRecord.closureTracker) {
    if (typeof onReleaseActiveTracking === 'function') {
      onReleaseActiveTracking();
    }
    return physRecord.closureTracker;
  }

  const closureId = physRecord ? physRecord.physicalId : `late_${++poolState.closureSeq}`;
  const resolvedConnId = (physRecord && physRecord.connectionId) || connectionId;
  const stream = (physRecord && physRecord.stream) || extractStream(connOrWrapper);

  let closeTimer = null;
  let primaryHistoryRecord = null;
  const observeTimeoutMs =
    customObserveTimeoutMs !== undefined
      ? customObserveTimeoutMs
      : poolState.runtimeDefaults.socketCloseObserveTimeoutMs;

  function appendFailureRecord(step, err) {
    const rec = {
      failureId: `fail_${closureId}_${poolState.cleanupFailureHistory.length + 1}`,
      closureId,
      connectionId: resolvedConnId,
      sourcePhase,
      reason,
      step,
      error: err,
      occurredAt: Date.now(),
      recoveredAt: null,
    };
    poolState.cleanupFailureHistory.push(rec);
    if (primaryHistoryRecord === null) {
      primaryHistoryRecord = rec;
    }
    return rec;
  }

  function finalizeAsLocalSocketClosed() {
    if (closureTracker.closureState === SOCKET_CLOSURE_STATES.LOCAL_SOCKET_CLOSED) {
      return;
    }
    closureTracker.closureState = SOCKET_CLOSURE_STATES.LOCAL_SOCKET_CLOSED;
    closureTracker.localSocketCloseObserved = true;
    closureTracker.driverLifecycleState = DRIVER_LIFECYCLE_STATES.LOCAL_SOCKET_CLOSE_OBSERVED;

    if (physRecord) {
      physRecord.localSocketCloseObserved = true;
      physRecord.socketPhase = SOCKET_CLOSURE_STATES.LOCAL_SOCKET_CLOSED;
      poolState.openPhysicalSockets.delete(physRecord.physicalId);
    }
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    const now = Date.now();
    for (const h of poolState.cleanupFailureHistory) {
      if (h.closureId === closureId && h.recoveredAt === null) {
        h.recoveredAt = now;
      }
    }
    poolState.inFlightSocketClosures.delete(closureId);
    poolState.cleanupQuarantine.delete(closureId);
    poolState.notifyCounterChanged();
  }

  function promoteToQuarantine(lastErr) {
    if (closureTracker.closureState !== SOCKET_CLOSURE_STATES.IN_FLIGHT) {
      return;
    }
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    closureTracker.closureState = SOCKET_CLOSURE_STATES.QUARANTINED;
    closureTracker.driverLifecycleState = DRIVER_LIFECYCLE_STATES.DRIVER_CLEANUP_FAILED_UNKNOWN;
    if (lastErr) {
      appendFailureRecord('SOCKET_CLOSE_NOT_OBSERVED', lastErr);
    }
    if (!poolState.cleanupQuarantine.has(closureId)) {
      poolState.cleanupQuarantine.set(
        closureId,
        createQuarantineEntry(poolState, closureId, connOrWrapper, coreConn, stream, {
          connectionId: resolvedConnId,
          sourcePhase,
          reason,
          initialError: lastErr || (primaryHistoryRecord && primaryHistoryRecord.error) || null,
          getClosureState: () => closureTracker.closureState,
          appendFailureRecord,
          finalizeAsLocalSocketClosed,
        })
      );
    }
    poolState.inFlightSocketClosures.delete(closureId);
    poolState.notifyCounterChanged();
  }

  function clampObserveDeadline(remainingMs) {
    if (closureTracker.closureState !== SOCKET_CLOSURE_STATES.IN_FLIGHT) {
      return;
    }
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (remainingMs <= 0) {
      if (isStreamLocallyClosed(stream)) {
        finalizeAsLocalSocketClosed();
      } else {
        promoteToQuarantine(new Error('SOCKET_CLOSE_NOT_OBSERVED_BY_PHASE3_DEADLINE'));
      }
      return;
    }
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (closureTracker.closureState === SOCKET_CLOSURE_STATES.IN_FLIGHT) {
        if (isStreamLocallyClosed(stream)) {
          finalizeAsLocalSocketClosed();
        } else {
          promoteToQuarantine(
            new Error(`SOCKET_CLOSE_OBSERVE_TIMEOUT_${observeTimeoutMs}MS`)
          );
        }
      }
    }, remainingMs);
  }

  const closureTracker = {
    closureId,
    connectionId: resolvedConnId,
    sourcePhase,
    reason,
    closureState: SOCKET_CLOSURE_STATES.IN_FLIGHT,
    driverLifecycleState: DRIVER_LIFECYCLE_STATES.ACTIVE,
    driverDestroyCallReturned: false,
    localSocketCloseObserved: false,
    getFirstError: () => (primaryHistoryRecord ? primaryHistoryRecord.error : null),
    finalizeAsLocalSocketClosed,
    promoteToQuarantine,
    clampObserveDeadline,
  };

  if (physRecord) {
    physRecord.closureTracker = closureTracker;
  }

  // 1. Register provisional inFlightSocketClosures BEFORE dropping active tracking
  poolState.inFlightSocketClosures.set(closureId, closureTracker);
  if (typeof onReleaseActiveTracking === 'function') {
    onReleaseActiveTracking();
  }

  if (initialFailure) {
    appendFailureRecord(initialFailure.step || 'PRIOR_CLEANUP_ERROR', initialFailure.error);
  }

  // 2. Attach 'close' listener BEFORE calling destroy (if not already attached at creation time)
  if (isStreamLocallyClosed(stream)) {
    closureTracker.localSocketCloseObserved = true;
  } else if (stream && typeof stream.once === 'function' && (!physRecord || !physRecord.closeListenerAttached)) {
    if (physRecord) {
      physRecord.closeListenerAttached = true;
    }
    stream.once('close', () => {
      finalizeAsLocalSocketClosed();
    });
  }

  // 3 & 4. Run conn.destroy() and stream.destroy() as two independent isolated steps
  const { driverDestroyCallReturned, streamDestroyErr } = executeConnectionDestroyPair(
    connOrWrapper,
    coreConn,
    stream,
    appendFailureRecord
  );
  closureTracker.driverDestroyCallReturned = driverDestroyCallReturned;
  if (driverDestroyCallReturned && !isStreamLocallyClosed(stream)) {
    closureTracker.driverLifecycleState = DRIVER_LIFECYCLE_STATES.DRIVER_DESTROY_CALL_RETURNED;
  }

  // 5. Transition according to observed local close vs observe timeout
  if (isStreamLocallyClosed(stream) || closureTracker.localSocketCloseObserved) {
    finalizeAsLocalSocketClosed();
  } else if (!stream || typeof stream.once !== 'function' || streamDestroyErr !== null || observeTimeoutMs <= 0) {
    promoteToQuarantine(
      streamDestroyErr ||
        (primaryHistoryRecord && primaryHistoryRecord.error) ||
        new Error('STREAM_CLOSE_NOT_OBSERVED')
    );
  } else {
    clampObserveDeadline(observeTimeoutMs);
  }

  return closureTracker;
}

/**
 * Creates a LeaseController inside dbPool.js. Never exposes rawConn outside dbPool.js.
 */
function createLeaseController(poolState, initialRawConn, pinnedConnectionId) {
  let activeRawConn = initialRawConn;
  initialRawConn = null;
  let coreConn = unwrapCoreConnection(activeRawConn);
  let leaseClosed = false;
  let closeReason = null;
  let driverLifecycleState = DRIVER_LIFECYCLE_STATES.ACTIVE;
  let lastCloseOutcome = null;
  let registeredForceRevokeHook = null;
  const activeAdvisoryLocks = new Set();

  function refreshConnectionId() {
    if (coreConn && coreConn.threadId) {
      return coreConn.threadId;
    }
    if (activeRawConn && activeRawConn.threadId) {
      return activeRawConn.threadId;
    }
    return pinnedConnectionId;
  }

  function assertLeaseOpenForSql() {
    const conn = activeRawConn;
    if (
      leaseClosed ||
      conn === null ||
      conn.__revokedByTxManager ||
      conn.__taintedMustDestroy ||
      (coreConn && (coreConn.__revokedByTxManager || coreConn.__taintedMustDestroy))
    ) {
      throw createPoolError(
        'LEASE_CLOSED_OR_REVOKED',
        `Cannot execute infra operation on closed/revoked lease (${closeReason || 'CLOSED'})`
      );
    }
    return conn;
  }

  function verifyActiveLeaseBeforeClose() {
    if (!poolState.activeLeases.has(leaseController)) {
      throw createPoolError(
        'POOL_LEASE_SET_DESYNC_VIOLATION',
        'Lease not found in activeLeases prior to close'
      );
    }
    if (poolState.activeBorrowedCount !== poolState.activeLeases.size) {
      throw createPoolError(
        'POOL_COUNTER_DESYNC_VIOLATION',
        `activeBorrowedCount (${poolState.activeBorrowedCount}) !== activeLeases.size (${poolState.activeLeases.size})`
      );
    }
  }

  function releaseOnce() {
    if (leaseClosed) {
      return lastCloseOutcome;
    }
    const conn = activeRawConn;
    if (
      poolState.isClosing ||
      conn === null ||
      conn.__taintedMustDestroy ||
      conn.__revokedByTxManager ||
      (coreConn && (coreConn.__taintedMustDestroy || coreConn.__revokedByTxManager)) ||
      activeAdvisoryLocks.size > 0
    ) {
      return destroyOnce('ESCALATED_FROM_RELEASE_DUE_TO_TAINT_OR_CLOSING');
    }

    verifyActiveLeaseBeforeClose();
    leaseClosed = true;
    closeReason = 'CLEAN_RELEASE';
    activeRawConn = null;
    poolState.activeLeases.delete(leaseController);
    decrementCounterStrict(poolState, 'activeBorrowedCount');

    try {
      conn.release();
      driverLifecycleState = DRIVER_LIFECYCLE_STATES.DRIVER_RELEASE_CALL_RETURNED;
      lastCloseOutcome = Object.freeze({
        leaseClosed: true,
        driverReleaseCallReturned: true,
        driverDestroyCallReturned: false,
        localSocketCloseObserved: false,
        driverCleanupOutcomeUnknown: false,
        serverSessionReleaseConfirmed: false,
        driverLifecycleState,
        quarantineId: null,
      });
      poolState.notifyCounterChanged();
      return lastCloseOutcome;
    } catch (releaseErr) {
      // Fall back to proactive socket destroy & quarantine tracking without dropping failure history
      const closureTracker = initiateLocalSocketDestroy(poolState, conn, {
        connectionId: refreshConnectionId(),
        sourcePhase: 'LEASE_RELEASE_FALLBACK_DESTROY',
        reason: 'RELEASE_FAILED_ESCALATED_TO_DESTROY',
        initialFailure: { step: 'CONN_RELEASE_THROW', error: releaseErr },
      });
      const localClosed = closureTracker.localSocketCloseObserved;
      driverLifecycleState = closureTracker.driverLifecycleState;
      lastCloseOutcome = Object.freeze({
        leaseClosed: true,
        driverReleaseCallReturned: false,
        driverDestroyCallReturned: closureTracker.driverDestroyCallReturned,
        localSocketCloseObserved: localClosed,
        driverCleanupOutcomeUnknown: !localClosed,
        serverSessionReleaseConfirmed: false,
        driverLifecycleState,
        quarantineId:
          closureTracker.closureState === SOCKET_CLOSURE_STATES.QUARANTINED
            ? closureTracker.closureId
            : null,
      });
      poolState.notifyCounterChanged();
      throw createPoolError(
        'DRIVER_CLEANUP_FAILED',
        `Pool connection release() failed: ${releaseErr && releaseErr.message}`,
        {
          ...lastCloseOutcome,
          cleanupError: releaseErr,
        },
        releaseErr
      );
    }
  }

  function destroyOnce(reason = 'DESTROYED') {
    if (leaseClosed) {
      return lastCloseOutcome;
    }
    verifyActiveLeaseBeforeClose();
    leaseClosed = true;
    closeReason = reason;
    if (activeAdvisoryLocks.size > 0) {
      poolState.unconfirmedAdvisoryLockReleases += activeAdvisoryLocks.size;
      activeAdvisoryLocks.clear();
    }
    const conn = activeRawConn;
    const targetCore = coreConn;
    activeRawConn = null;

    if (conn !== null) {
      conn.__taintedMustDestroy = true;
      conn.__revokedByTxManager = true;
    }
    if (targetCore !== null) {
      targetCore.__taintedMustDestroy = true;
      targetCore.__revokedByTxManager = true;
    }

    const closureTracker = initiateLocalSocketDestroy(poolState, conn || targetCore, {
      connectionId: refreshConnectionId(),
      sourcePhase: 'LEASE_DESTROY',
      reason,
      onReleaseActiveTracking: () => {
        poolState.activeLeases.delete(leaseController);
        decrementCounterStrict(poolState, 'activeBorrowedCount');
      },
    });

    const firstErr = closureTracker.getFirstError();
    const localClosed = closureTracker.localSocketCloseObserved;
    const quarantined = closureTracker.closureState === SOCKET_CLOSURE_STATES.QUARANTINED;
    driverLifecycleState = closureTracker.driverLifecycleState;

    lastCloseOutcome = Object.freeze({
      leaseClosed: true,
      driverDestroyCallReturned: closureTracker.driverDestroyCallReturned,
      localSocketCloseObserved: localClosed,
      driverCleanupOutcomeUnknown: !localClosed,
      serverSessionReleaseConfirmed: false,
      driverLifecycleState,
      quarantineId: quarantined ? closureTracker.closureId : null,
    });

    if (firstErr !== null) {
      throw createPoolError(
        'DRIVER_CLEANUP_FAILED',
        `Driver destroy() encountered error during lease destroy: ${firstErr && firstErr.message}`,
        {
          ...lastCloseOutcome,
          closeReason: reason,
        },
        firstErr
      );
    }

    return lastCloseOutcome;
  }

  function forceRevokeAndDestroy(reason = 'FORCED_REVOKE_AND_DESTROY') {
    if (typeof registeredForceRevokeHook === 'function') {
      const hook = registeredForceRevokeHook;
      registeredForceRevokeHook = null;
      return hook(reason);
    }
    return destroyOnce(reason);
  }

  function recordAdvisoryLockAcquiredInternal(lockKey) {
    if (activeAdvisoryLocks.has(lockKey)) {
      throw createPoolError(
        'REENTRANT_LOCK_ACQUISITION_FORBIDDEN',
        `Cannot re-acquire active advisory lock "${lockKey}" on the same lease`
      );
    }
    try {
      assertLeaseOpenForSql();
    } catch (closedErr) {
      // If GET_LOCK() returned 1 after lease closure/revocation, account it as acquired + unconfirmed release.
      poolState.totalAdvisoryLocksAcquired += 1;
      poolState.unconfirmedAdvisoryLockReleases += 1;
      poolState.notifyCounterChanged();
      throw closedErr;
    }
    activeAdvisoryLocks.add(lockKey);
    poolState.totalAdvisoryLocksAcquired += 1;
    poolState.notifyCounterChanged();
  }

  const leaseController = Object.freeze({
    getConnectionId: refreshConnectionId,
    isClosed: () => leaseClosed,
    isDestroyed: () =>
      driverLifecycleState === DRIVER_LIFECYCLE_STATES.DRIVER_DESTROY_CALL_RETURNED ||
      driverLifecycleState === DRIVER_LIFECYCLE_STATES.LOCAL_SOCKET_CLOSE_OBSERVED,
    getCloseReason: () => closeReason,
    getDriverLifecycleState: () => driverLifecycleState,
    getLastCloseOutcome: () => lastCloseOutcome,
    markTainted: (reason = 'TAINTED') => {
      closeReason = closeReason || reason;
      if (activeRawConn !== null) {
        activeRawConn.__taintedMustDestroy = true;
      }
      if (coreConn !== null) {
        coreConn.__taintedMustDestroy = true;
      }
    },
    isTainted: () =>
      Boolean(
        (activeRawConn && activeRawConn.__taintedMustDestroy) ||
          (coreConn && coreConn.__taintedMustDestroy)
      ),
    isSessionUtcPlus7Verified: () =>
      Boolean(coreConn && coreConn.__hdUtcPlus7Verified === true),
    markSessionUtcPlus7Verified: () => {
      if (coreConn) {
        coreConn.__hdUtcPlus7Verified = true;
      }
    },
    registerForceRevokeHook: (hookFn) => {
      registeredForceRevokeHook = hookFn;
    },
    releaseOnce,
    destroyOnce,
    forceRevokeAndDestroy,

    hasActiveAdvisoryLock: (lockKey) => activeAdvisoryLocks.has(lockKey),
    recordAdvisoryLockAcquired: recordAdvisoryLockAcquiredInternal,
    recordAdvisoryLockReleased: (lockKey) => {
      if (activeAdvisoryLocks.has(lockKey)) {
        activeAdvisoryLocks.delete(lockKey);
        poolState.confirmedAdvisoryLockReleases += 1;
        poolState.notifyCounterChanged();
      }
    },
    beginPendingAdvisoryLockAcquisition: (lockKey) => {
      let settled = false;
      poolState.pendingAdvisoryLockAcquisitions += 1;
      poolState.notifyCounterChanged();

      return Object.freeze({
        completeAsAcquired: () => {
          if (settled) {
            throw createPoolError(
              'PENDING_ADVISORY_LOCK_ALREADY_SETTLED',
              'Pending advisory lock acquisition token already settled'
            );
          }
          settled = true;
          decrementCounterStrict(poolState, 'pendingAdvisoryLockAcquisitions');
          recordAdvisoryLockAcquiredInternal(lockKey);
        },
        completeAsNotAcquired: () => {
          if (settled) {
            return;
          }
          settled = true;
          decrementCounterStrict(poolState, 'pendingAdvisoryLockAcquisitions');
          poolState.notifyCounterChanged();
        },
        completeAsUnknown: () => {
          if (settled) {
            return;
          }
          settled = true;
          decrementCounterStrict(poolState, 'pendingAdvisoryLockAcquisitions');
          poolState.unknownAdvisoryLockAcquisitions += 1;
          poolState.notifyCounterChanged();
        },
      });
    },
    getActiveAdvisoryLockCount: () => activeAdvisoryLocks.size,

    async executeSql(sql, params) {
      const conn = assertLeaseOpenForSql();
      return runRawSqlWithGuard(conn, 'execute', sql, params, assertLeaseOpenForSql);
    },
    async querySql(sql, params) {
      const conn = assertLeaseOpenForSql();
      return runRawSqlWithGuard(conn, 'query', sql, params, assertLeaseOpenForSql);
    },
    async beginTransaction() {
      const conn = assertLeaseOpenForSql();
      return conn.beginTransaction();
    },
    async commitTransaction() {
      const conn = assertLeaseOpenForSql();
      return conn.commit();
    },
    async rollbackTransaction() {
      const conn = assertLeaseOpenForSql();
      return conn.rollback();
    },
  });

  poolState.activeLeases.add(leaseController);
  return leaseController;
}

/**
 * Installs creation-time socket tracking BEFORE any handshake completes.
 * Wraps _allConnections.push (RingQueue) and rawPool.on('connection') in one fail-closed try/catch.
 */
function installCreationTimeSocketTracker(poolState, rawPool) {
  try {
    const corePool = (rawPool && rawPool.pool) || rawPool;
    const allConnectionsQueue = corePool && corePool._allConnections;

    if (
      !corePool ||
      !allConnectionsQueue ||
      typeof allConnectionsQueue !== 'object' ||
      typeof allConnectionsQueue.push !== 'function'
    ) {
      throw createPoolError(
        'POOL_PRE_HANDSHAKE_HOOK_INSTALL_FAILED',
        'Missing corePool._allConnections.push function'
      );
    }
    if (!rawPool || typeof rawPool.on !== 'function') {
      throw createPoolError(
        'POOL_PRE_HANDSHAKE_HOOK_INSTALL_FAILED',
        'Missing rawPool.on event emitter method'
      );
    }

    const originalPush = allConnectionsQueue.push;
    function patchedAllConnectionsPush(...connections) {
      for (const conn of connections) {
        ensurePhysicalConnectionTracked(poolState, conn, { initialPhase: 'HANDSHAKING' });
      }
      return originalPush.apply(this, connections);
    }

    Object.defineProperty(patchedAllConnectionsPush, '__hdPreHandshakeHook', {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });

    allConnectionsQueue.push = patchedAllConnectionsPush;

    if (
      allConnectionsQueue.push !== patchedAllConnectionsPush ||
      allConnectionsQueue.push.__hdPreHandshakeHook !== true
    ) {
      throw createPoolError(
        'POOL_PRE_HANDSHAKE_HOOK_INSTALL_FAILED',
        'Post-installation verification of _allConnections.push hook failed'
      );
    }

    rawPool.on('connection', (conn) => {
      const record = ensurePhysicalConnectionTracked(poolState, conn, {
        initialPhase: 'SOCKET_OPEN',
      });
      if (record && record.socketPhase === 'HANDSHAKING') {
        record.socketPhase = 'SOCKET_OPEN';
        record.connectionId = (conn && conn.threadId) || record.connectionId;
      }
    });

    poolState.preHandshakeHookVerified = true;
  } catch (rawErr) {
    poolState.preHandshakeHookVerified = false;
    if (rawErr && rawErr.code === 'POOL_PRE_HANDSHAKE_HOOK_INSTALL_FAILED') {
      throw rawErr;
    }
    throw createPoolError(
      'POOL_PRE_HANDSHAKE_HOOK_INSTALL_FAILED',
      `Unable to install pre-handshake hook (${
        rawErr && rawErr.message ? rawErr.message : String(rawErr)
      })`,
      {},
      rawErr
    );
  }
}

function reclaimLateRawConnectionOnce(poolState, lateRawConn, acquireRecord, reason) {
  if (acquireRecord.reclaimed) {
    return;
  }
  acquireRecord.reclaimed = true;

  // Pool open and session cleanly verified -> clean release back to pool without destroying healthy socket
  const coreConn = unwrapCoreConnection(lateRawConn);
  const canReleaseCleanly =
    !poolState.isClosing &&
    !poolState.isClosed &&
    coreConn &&
    coreConn.__hdUtcPlus7Verified === true &&
    !coreConn.__taintedMustDestroy &&
    typeof lateRawConn.release === 'function';

  if (canReleaseCleanly) {
    try {
      lateRawConn.release();
      decrementCounterStrict(poolState, 'inFlightLateReclamations');
      poolState.pendingRawAcquires.delete(acquireRecord);
      poolState.notifyCounterChanged();
      return;
    } catch (lateReleaseErr) {
      initiateLocalSocketDestroy(poolState, lateRawConn, {
        connectionId: coreConn.threadId || null,
        sourcePhase: 'LATE_RAW_RECLAMATION',
        reason: `${reason}_RELEASE_FAILED`,
        initialFailure: { step: 'LATE_CONN_RELEASE_THROW', error: lateReleaseErr },
        onReleaseActiveTracking: () => {
          decrementCounterStrict(poolState, 'inFlightLateReclamations');
          poolState.pendingRawAcquires.delete(acquireRecord);
        },
      });
      return;
    }
  }

  initiateLocalSocketDestroy(poolState, lateRawConn, {
    connectionId: (coreConn && coreConn.threadId) || null,
    sourcePhase: 'LATE_RAW_RECLAMATION',
    reason,
    onReleaseActiveTracking: () => {
      decrementCounterStrict(poolState, 'inFlightLateReclamations');
      poolState.pendingRawAcquires.delete(acquireRecord);
    },
  });
}

function abortFailedHandshakingSockets(poolState) {
  for (const record of Array.from(poolState.openPhysicalSockets.values())) {
    if (record.socketPhase !== 'HANDSHAKING' || record.closureTracker !== null) {
      continue;
    }
    const c = record.coreConn;
    if (
      c &&
      (c.__handshakeFailed || c._closing || c.state === 'disconnected' || poolState.isClosing)
    ) {
      initiateLocalSocketDestroy(poolState, c, {
        connectionId: record.connectionId,
        sourcePhase: 'HANDSHAKE_FAILURE_OR_ABORT',
        reason: 'RAW_ACQUIRE_REJECTED_WITH_HANDSHAKING_SOCKET',
      });
    }
  }
}

/**
 * Fail-closed per-connection UTC+7 initialization gate (`SET time_zone = '+07:00'`).
 * Runs via internal SQL capability of an already-registered LeaseController.
 */
async function ensureSessionUtcPlus7(lease) {
  if (lease.isSessionUtcPlus7Verified()) {
    return;
  }
  try {
    await lease.executeSql(MYSQL_INIT_TIMEZONE_SQL, []);
    lease.markSessionUtcPlus7Verified();
  } catch (tzErr) {
    throw createPoolError(
      'SESSION_TIMEZONE_INIT_FAILED',
      `Failed to initialize MySQL session timezone '+07:00': ${
        tzErr && tzErr.message ? tzErr.message : String(tzErr)
      }`,
      { connectionId: lease.getConnectionId() },
      tzErr
    );
  }
}

/**
 * Single acquisition gateway for the application and infra layer.
 * Enforces bounded waiter admission, creates LeaseController BEFORE session timezone init,
 * and reclaims late/abandoned raw connections deterministically.
 *
 * @param {object} pool
 * @param {{ acquireTimeoutMs?: number }} [options={}]
 * @returns {Promise<object>} LeaseController
 */
async function acquirePoolConnection(pool, options = {}) {
  const poolState = getPoolState(pool);
  if (poolState.isClosing || poolState.isClosed) {
    throw createPoolError('POOL_CLOSING', 'Pool is shutting down and rejects new acquisitions');
  }

  const acquireTimeoutMs = validatePositiveFiniteInt(
    options.acquireTimeoutMs,
    poolState.runtimeDefaults.acquireTimeoutMs,
    'acquireTimeoutMs'
  );

  const immediateCapacity = Math.max(0, FIXED_CONNECTION_LIMIT - poolState.activeBorrowedCount);
  const maxAllowedUnsettled = poolState.runtimeDefaults.maxPendingAcquireWaiters + immediateCapacity;
  if (poolState.unsettledRawAcquires >= maxAllowedUnsettled) {
    throw createPoolError(
      'POOL_WAITER_QUEUE_SATURATED',
      `Pending acquire queue limit (${poolState.runtimeDefaults.maxPendingAcquireWaiters}) reached`,
      {
        unsettledRawAcquires: poolState.unsettledRawAcquires,
        abandonedRawAcquires: poolState.abandonedRawAcquires,
        activeBorrowedCount: poolState.activeBorrowedCount,
      }
    );
  }

  poolState.unsettledRawAcquires += 1;

  return new Promise((resolveCaller, rejectCaller) => {
    let acquireDecision = 'PENDING';
    let acquireTimer = null;

    const acquireRecord = {
      id: `acq_${++poolState.acquireSeq}`,
      settled: false,
      reclaimed: false,
      abandonOnClose: () => {
        if (acquireDecision === 'PENDING') {
          acquireDecision = 'ABANDONED_ON_POOL_CLOSING';
          poolState.abandonedRawAcquires += 1;
          if (acquireTimer !== null) {
            clearTimeout(acquireTimer);
            acquireTimer = null;
          }
          rejectCaller(
            createPoolError('POOL_CLOSING', 'Pool began closing while acquire was pending')
          );
        }
      },
    };
    poolState.pendingRawAcquires.add(acquireRecord);

    acquireTimer = setTimeout(() => {
      acquireTimer = null;
      if (acquireDecision === 'PENDING') {
        acquireDecision = 'TIMED_OUT';
        poolState.abandonedRawAcquires += 1;
        rejectCaller(
          createPoolError(
            'POOL_ACQUIRE_TIMEOUT',
            `Timed out waiting ${acquireTimeoutMs}ms for MySQL pool connection`,
            {
              acquireTimeoutMs,
              unsettledRawAcquires: poolState.unsettledRawAcquires,
              abandonedRawAcquires: poolState.abandonedRawAcquires,
            }
          )
        );
      }
    }, acquireTimeoutMs);

    let rawPromise;
    try {
      rawPromise = Promise.resolve(poolState.rawPool.getConnection());
    } catch (syncAcquireErr) {
      if (acquireTimer !== null) {
        clearTimeout(acquireTimer);
        acquireTimer = null;
      }
      poolState.pendingRawAcquires.delete(acquireRecord);
      decrementCounterStrict(poolState, 'unsettledRawAcquires');
      poolState.notifyCounterChanged();
      rejectCaller(syncAcquireErr);
      return;
    }

    rawPromise.then(
      async (rawConn) => {
        acquireRecord.settled = true;
        if (acquireTimer !== null) {
          clearTimeout(acquireTimer);
          acquireTimer = null;
        }

        const physRecord = ensurePhysicalConnectionTracked(poolState, rawConn, {
          initialPhase: 'SOCKET_OPEN',
        });
        if (physRecord && physRecord.socketPhase === 'HANDSHAKING') {
          physRecord.socketPhase = 'SOCKET_OPEN';
        }

        // Case 1: Caller timed out, abandoned on pool close, or pool is closing -> reclaim immediately
        if (
          acquireDecision !== 'PENDING' ||
          poolState.isClosing ||
          poolState.isClosed
        ) {
          const wasAbandoned =
            acquireDecision === 'TIMED_OUT' || acquireDecision === 'ABANDONED_ON_POOL_CLOSING';
          if (acquireDecision === 'PENDING') {
            acquireDecision = 'ABANDONED_ON_POOL_CLOSING';
          }
          poolState.inFlightLateReclamations += 1;
          if (wasAbandoned) {
            decrementCounterStrict(poolState, 'abandonedRawAcquires');
          }
          decrementCounterStrict(poolState, 'unsettledRawAcquires');

          reclaimLateRawConnectionOnce(
            poolState,
            rawConn,
            acquireRecord,
            wasAbandoned ? 'LATE_RAW_AFTER_CALLER_TIMEOUT' : 'RAW_RESOLVED_DURING_POOL_CLOSING'
          );

          if (!wasAbandoned) {
            rejectCaller(
              createPoolError('POOL_CLOSING', 'Pool began closing as connection was acquired')
            );
          }
          return;
        }

        // Case 2: On-time acquisition -> Step 2 & 3 BEFORE ensureSessionUtcPlus7()!
        acquireDecision = 'RESOLVED_ON_TIME';
        poolState.pendingRawAcquires.delete(acquireRecord);
        decrementCounterStrict(poolState, 'unsettledRawAcquires');
        poolState.activeBorrowedCount += 1;

        const coreConn = unwrapCoreConnection(rawConn);
        const connId = (coreConn && coreConn.threadId) || (rawConn && rawConn.threadId) || null;
        const lease = createLeaseController(poolState, rawConn, connId);
        poolState.notifyCounterChanged();

        // Step 3.5 (TLS-R2): Centralized fail-closed TLS peer & SAN identity guard BEFORE ANY SQL executes
        if (poolState.mysqlPoolConfig.ssl) {
          try {
            const verifyIdentity = poolState.mysqlPoolConfig.ssl.verifyIdentity !== false;
            const hostStr = String(poolState.mysqlPoolConfig.host || '');
            const tlsInfo = verifyTlsSocketIdentity(rawConn, hostStr, {
              verifyIdentity,
              verifiedResumedIdentity: poolState.verifiedTlsIdentity || null,
            });
            if (!tlsInfo.sessionReused) {
              poolState.verifiedTlsIdentity = Object.freeze({
                ...tlsInfo,
                host: hostStr,
                verifyIdentity,
              });
            }
          } catch (tlsErr) {
            if (!lease.isClosed()) {
              try {
                lease.destroyOnce('TLS_PEER_IDENTITY_VERIFICATION_FAILED');
              } catch (_) {
                // Destroy failure already recorded in quarantine & cleanupFailureHistory
              }
            }
            rejectCaller(tlsErr);
            return;
          }
        }

        // Step 4: Run fail-closed SET time_zone = '+07:00' via lease's internal SQL capability
        try {
          await ensureSessionUtcPlus7(lease);
        } catch (tzErr) {
          if (!lease.isClosed()) {
            try {
              lease.destroyOnce('SESSION_TIMEZONE_INIT_FAILED');
            } catch (_) {
              // Destroy failure already recorded in quarantine & cleanupFailureHistory
            }
          }
          rejectCaller(tzErr);
          return;
        }

        // Pool might have closed or drain-timed-out while SET time_zone = '+07:00' was awaiting
        if (lease.isClosed() || poolState.isClosing || poolState.isClosed) {
          if (!lease.isClosed()) {
            try {
              lease.destroyOnce('POOL_CLOSING_DURING_SESSION_INIT');
            } catch (_) {
              // Recorded in quarantine
            }
          }
          rejectCaller(
            createPoolError('POOL_CLOSING', 'Pool closed during session timezone initialization')
          );
          return;
        }

        resolveCaller(lease);
      },
      (rawErr) => {
        acquireRecord.settled = true;
        if (acquireTimer !== null) {
          clearTimeout(acquireTimer);
          acquireTimer = null;
        }
        poolState.pendingRawAcquires.delete(acquireRecord);

        const wasAbandoned =
          acquireDecision === 'TIMED_OUT' || acquireDecision === 'ABANDONED_ON_POOL_CLOSING';
        if (acquireDecision === 'PENDING') {
          acquireDecision = 'REJECTED_ON_TIME';
        }
        if (wasAbandoned) {
          decrementCounterStrict(poolState, 'abandonedRawAcquires');
        }
        decrementCounterStrict(poolState, 'unsettledRawAcquires');

        // Rejection of pool.getConnection() never implies socket closure; track any failed handshaking sockets
        abortFailedHandshakingSockets(poolState);
        poolState.notifyCounterChanged();

        if (!wasAbandoned) {
          rejectCaller(rawErr);
        }
      }
    );
  });
}

function waitForConditionOrTimeout(poolState, predicateFn, timeoutMs) {
  if (predicateFn()) {
    return Promise.resolve({ timedOut: false });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const check = () => {
      if (!settled && predicateFn()) {
        settled = true;
        poolState.drainListeners.delete(check);
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve({ timedOut: false });
      }
    };

    poolState.drainListeners.add(check);
    timer = setTimeout(() => {
      timer = null;
      if (!settled) {
        settled = true;
        poolState.drainListeners.delete(check);
        resolve({ timedOut: true });
      }
    }, timeoutMs);
  });
}

async function invokeRawPoolEndWithTimeout(poolState, rawPool, driverEndTimeoutMs) {
  if (poolState.rawPoolEndInvoked) {
    return poolState.lastDriverEndResult;
  }
  poolState.rawPoolEndInvoked = true;

  let endPromise;
  try {
    endPromise = Promise.resolve(rawPool.end());
  } catch (syncErr) {
    poolState.lastDriverEndResult = { status: 'REJECTED', error: syncErr };
    return poolState.lastDriverEndResult;
  }
  // Prevent unhandled rejection if endPromise settles after driverEndTimeoutMs
  endPromise.catch(() => {});

  let endTimer = null;
  const timeoutPromise = new Promise((resolve) => {
    endTimer = setTimeout(() => {
      endTimer = null;
      resolve(DRIVER_END_TIMEOUT_SENTINEL);
    }, driverEndTimeoutMs);
  });

  try {
    const raceResult = await Promise.race([
      endPromise.then(
        () => ({ status: 'RESOLVED', error: null }),
        (err) => ({ status: 'REJECTED', error: err })
      ),
      timeoutPromise,
    ]);

    if (raceResult === DRIVER_END_TIMEOUT_SENTINEL) {
      const timeoutErr = createPoolError(
        'POOL_DRIVER_END_TIMEOUT',
        `Driver rawPool.end() did not complete within ${driverEndTimeoutMs}ms`,
        { driverEndTimeoutMs }
      );
      poolState.lastDriverEndResult = { status: 'TIMED_OUT', error: timeoutErr };
      return poolState.lastDriverEndResult;
    }

    if (endTimer !== null) {
      clearTimeout(endTimer);
      endTimer = null;
    }
    poolState.lastDriverEndResult = raceResult;
    return raceResult;
  } finally {
    if (endTimer !== null) {
      clearTimeout(endTimer);
      endTimer = null;
    }
  }
}

async function runPhase3PhysicalSocketVerification(poolState, socketCloseObserveTimeoutMs) {
  if (typeof poolState._injectedPhase3Hook === 'function') {
    await poolState._injectedPhase3Hook();
  }

  const phase3StartNs = process.hrtime.bigint();
  const phase3DeadlineNs = phase3StartNs + BigInt(socketCloseObserveTimeoutMs) * 1_000_000n;

  function getRemainingPhase3Ms() {
    const nowNs = process.hrtime.bigint();
    if (nowNs >= phase3DeadlineNs) {
      return 0;
    }
    return Number((phase3DeadlineNs - nowNs + 999_999n) / 1_000_000n);
  }

  // Step 1: Process existing sockets according to their exact phase/state
  const retriedQuarantineIds = new Set();
  for (const record of Array.from(poolState.openPhysicalSockets.values())) {
    if (record.localSocketCloseObserved || isStreamLocallyClosed(record.stream)) {
      if (record.closureTracker) {
        record.closureTracker.finalizeAsLocalSocketClosed();
      } else {
        record.localSocketCloseObserved = true;
        record.socketPhase = SOCKET_CLOSURE_STATES.LOCAL_SOCKET_CLOSED;
        poolState.openPhysicalSockets.delete(record.physicalId);
      }
      continue;
    }

    if (record.closureTracker !== null) {
      const tracker = record.closureTracker;
      if (tracker.closureState === SOCKET_CLOSURE_STATES.QUARANTINED) {
        const qEntry = poolState.cleanupQuarantine.get(tracker.closureId);
        if (qEntry && typeof qEntry.attemptQuarantineForceClose === 'function') {
          retriedQuarantineIds.add(tracker.closureId);
          qEntry.attemptQuarantineForceClose();
        }
      } else if (tracker.closureState === SOCKET_CLOSURE_STATES.IN_FLIGHT) {
        tracker.clampObserveDeadline(getRemainingPhase3Ms());
      }
    } else if (record.socketPhase === 'HANDSHAKING') {
      initiateLocalSocketDestroy(poolState, record.coreConn, {
        connectionId: record.connectionId,
        sourcePhase: 'PHASE3_HANDSHAKING_SOCKET',
        reason: 'POOL_SHUTDOWN_HANDSHAKE_ABORT',
        customObserveTimeoutMs: getRemainingPhase3Ms(),
      });
    }
  }

  // Sweep any remaining quarantine entries that were not already retried via openPhysicalSockets
  for (const [qId, qEntry] of Array.from(poolState.cleanupQuarantine.entries())) {
    if (retriedQuarantineIds.has(qId)) {
      continue;
    }
    if (typeof qEntry.attemptQuarantineForceClose === 'function') {
      qEntry.attemptQuarantineForceClose();
    }
  }

  // Step 2: Await local socket close events until the single monotonic phase3DeadlineNs
  const isPhase3Drained = () =>
    poolState.openPhysicalSockets.size === 0 &&
    poolState.inFlightSocketClosures.size === 0 &&
    poolState.cleanupQuarantine.size === 0;

  if (!isPhase3Drained() && getRemainingPhase3Ms() > 0) {
    await waitForConditionOrTimeout(poolState, isPhase3Drained, getRemainingPhase3Ms());
  }

  // Step 3: At phase3DeadlineNs, force-destroy and immediately quarantine any still-open sockets (no second 250ms wait)
  for (const record of Array.from(poolState.openPhysicalSockets.values())) {
    if (isStreamLocallyClosed(record.stream)) {
      if (record.closureTracker) {
        record.closureTracker.finalizeAsLocalSocketClosed();
      } else {
        record.localSocketCloseObserved = true;
        record.socketPhase = SOCKET_CLOSURE_STATES.LOCAL_SOCKET_CLOSED;
        poolState.openPhysicalSockets.delete(record.physicalId);
      }
      continue;
    }

    if (record.closureTracker === null) {
      initiateLocalSocketDestroy(poolState, record.coreConn, {
        connectionId: record.connectionId,
        sourcePhase: 'PHASE3_IDLE_SOCKET_TIMEOUT',
        reason: 'IDLE_SOCKET_CLOSE_NOT_OBSERVED_BY_PHASE3_DEADLINE',
        customObserveTimeoutMs: 0,
      });
    } else if (record.closureTracker.closureState === SOCKET_CLOSURE_STATES.IN_FLIGHT) {
      record.closureTracker.promoteToQuarantine(
        new Error('SOCKET_CLOSE_NOT_OBSERVED_BY_PHASE3_DEADLINE')
      );
    }
  }

  const phase3ElapsedMs = Number((process.hrtime.bigint() - phase3StartNs) / 1_000_000n);
  const reclaimed =
    poolState.openPhysicalSockets.size === 0 &&
    poolState.inFlightSocketClosures.size === 0 &&
    poolState.cleanupQuarantine.size === 0 &&
    poolState.activeBorrowedCount === 0 &&
    poolState.unsettledRawAcquires === 0 &&
    poolState.inFlightLateReclamations === 0;

  return Object.freeze({
    remainingOpenSocketsCount: poolState.openPhysicalSockets.size,
    inFlightClosuresCount: poolState.inFlightSocketClosures.size,
    quarantineCount: poolState.cleanupQuarantine.size,
    allLocalResourcesReclaimed: reclaimed,
    phase3ElapsedMs,
  });
}

function sweepPoolQuarantine(pool) {
  const poolState = getPoolState(pool);
  const initialCount = poolState.cleanupQuarantine.size;
  let resolvedCount = 0;
  for (const entry of Array.from(poolState.cleanupQuarantine.values())) {
    const res = entry.attemptQuarantineForceClose();
    if (res.resolved) {
      resolvedCount += 1;
    }
  }
  return Object.freeze({
    sweptCount: initialCount,
    resolvedCount,
    remainingCount: poolState.cleanupQuarantine.size,
  });
}

/**
 * 3-Phase bounded pool shutdown:
 * Phase 1: Drain active leases & raw acquires (bounded by drainTimeoutMs)
 * Phase 2: Close driver pool (bounded by driverEndTimeoutMs)
 * Phase 3: Unconditionally verify/destroy all physical sockets under single phase3DeadlineNs
 *
 * @param {object} pool
 * @param {{ drainTimeoutMs?: number, driverEndTimeoutMs?: number, socketCloseObserveTimeoutMs?: number }} [options={}]
 * @returns {Promise<object>}
 */
async function closePoolGracefully(pool, options = {}) {
  const poolState = getPoolState(pool);
  if (poolState.closingPromise !== null) {
    return poolState.closingPromise;
  }

  const drainTimeoutMs = validatePositiveFiniteInt(
    options.drainTimeoutMs,
    poolState.runtimeDefaults.drainTimeoutMs,
    'drainTimeoutMs'
  );
  const driverEndTimeoutMs = validatePositiveFiniteInt(
    options.driverEndTimeoutMs,
    poolState.runtimeDefaults.driverEndTimeoutMs,
    'driverEndTimeoutMs'
  );
  const socketCloseObserveTimeoutMs = validateNonNegativeFiniteInt(
    options.socketCloseObserveTimeoutMs,
    poolState.runtimeDefaults.socketCloseObserveTimeoutMs,
    'socketCloseObserveTimeoutMs'
  );

  poolState.isClosing = true;

  // Transition pending acquires still waiting in caller state to ABANDONED_ON_POOL_CLOSING
  for (const acquireRecord of Array.from(poolState.pendingRawAcquires)) {
    acquireRecord.abandonOnClose();
  }

  poolState.closingPromise = (async () => {
    const isPhase1Drained = () =>
      poolState.unsettledRawAcquires === 0 &&
      poolState.inFlightLateReclamations === 0 &&
      poolState.activeBorrowedCount === 0 &&
      poolState.inFlightSocketClosures.size === 0 &&
      poolState.pendingAdvisoryLockAcquisitions === 0;

    // --- PHASE 1: Application Drain ---
    let drainTimedOut = false;
    const phase1Wait = await waitForConditionOrTimeout(poolState, isPhase1Drained, drainTimeoutMs);
    if (phase1Wait.timedOut && !isPhase1Drained()) {
      drainTimedOut = true;
      for (const activeLease of Array.from(poolState.activeLeases)) {
        try {
          activeLease.forceRevokeAndDestroy('POOL_SHUTDOWN_DRAIN_TIMEOUT');
        } catch (_leaseErr) {
          // Recorded in cleanupFailureHistory / cleanupQuarantine; continue processing remaining leases
        }
      }
    }

    // --- PHASE 2: Driver Pool End ---
    const phase2Result = await invokeRawPoolEndWithTimeout(
      poolState,
      poolState.rawPool,
      driverEndTimeoutMs
    );
    const poolEnded = phase2Result.status === 'RESOLVED';
    poolState.poolEnded = poolEnded;
    poolState.isClosed = true;

    // --- PHASE 3: Unconditional Physical Socket Verification (runs on RESOLVED, REJECTED, and TIMED_OUT) ---
    let phase3Outcome = null;
    let phase3Error = null;
    try {
      phase3Outcome = await runPhase3PhysicalSocketVerification(
        poolState,
        socketCloseObserveTimeoutMs
      );
    } catch (unexpectedPhase3Err) {
      phase3Error = unexpectedPhase3Err;
    }

    const allLocalResourcesReclaimed =
      phase3Error === null &&
      poolState.openPhysicalSockets.size === 0 &&
      poolState.activeBorrowedCount === 0 &&
      poolState.unsettledRawAcquires === 0 &&
      poolState.inFlightLateReclamations === 0 &&
      poolState.inFlightSocketClosures.size === 0 &&
      poolState.cleanupQuarantine.size === 0;

    const advisoryLockReleaseConfirmed = computeAdvisoryLockReleaseConfirmed(poolState);

    const commonMeta = {
      poolEnded,
      drainTimedOut,
      driverEndTimedOut: phase2Result.status === 'TIMED_OUT',
      allLocalResourcesReclaimed,
      serverSessionReleaseConfirmed: false,
      advisoryLockReleaseConfirmed,
      pendingAdvisoryLockAcquisitions: poolState.pendingAdvisoryLockAcquisitions,
      unknownAdvisoryLockAcquisitions: poolState.unknownAdvisoryLockAcquisitions,
      totalAdvisoryLocksAcquired: poolState.totalAdvisoryLocksAcquired,
      confirmedAdvisoryLockReleases: poolState.confirmedAdvisoryLockReleases,
      unconfirmedAdvisoryLockReleases: poolState.unconfirmedAdvisoryLockReleases,
      unresolvedCleanupFailuresCount: poolState.cleanupQuarantine.size,
      historicalCleanupFailuresCount: poolState.cleanupFailureHistory.length,
      phase3Outcome,
      phase3Error,
    };

    // Priority 1: Phase 2 REJECTED -> Preserve original driver error as cause!
    if (phase2Result.status === 'REJECTED') {
      poolState.shutdownState = 'DRIVER_END_FAILED';
      throw createPoolError(
        'POOL_DRIVER_END_FAILED',
        `Driver rawPool.end() rejected: ${
          phase2Result.error && phase2Result.error.message
            ? phase2Result.error.message
            : String(phase2Result.error)
        }`,
        { closed: false, ...commonMeta },
        phase2Result.error
      );
    }

    // Priority 2: Phase 2 TIMED_OUT (identified strictly by sentinel status)
    if (phase2Result.status === 'TIMED_OUT') {
      poolState.shutdownState = 'DRIVER_END_TIMEOUT';
      throw createPoolError(
        'POOL_DRIVER_END_TIMEOUT',
        `Driver rawPool.end() timed out after ${driverEndTimeoutMs}ms`,
        { closed: false, ...commonMeta },
        phase2Result.error
      );
    }

    // Priority 3: Phase 2 RESOLVED, but Phase 3 threw unexpected internal error
    if (phase3Error !== null) {
      poolState.shutdownState = 'PHASE3_VERIFICATION_FAILED';
      throw createPoolError(
        'POOL_PHASE3_VERIFICATION_FAILED',
        `Phase 3 socket verification failed unexpectedly: ${
          phase3Error && phase3Error.message ? phase3Error.message : String(phase3Error)
        }`,
        { closed: false, ...commonMeta },
        phase3Error
      );
    }

    // Priority 4: Phase 2 RESOLVED and Phase 3 succeeded cleanly
    if (drainTimedOut) {
      poolState.shutdownState = 'DRAIN_TIMED_OUT';
      throw createPoolError(
        'POOL_SHUTDOWN_DRAIN_TIMEOUT',
        `Pool drain timed out after ${drainTimeoutMs}ms; active leases were force-revoked`,
        { closed: true, drainedCleanly: false, ...commonMeta }
      );
    }

    if (poolState.cleanupQuarantine.size > 0 || !allLocalResourcesReclaimed) {
      poolState.shutdownState = 'UNRESOLVED_CLEANUP_FAILURES';
      throw createPoolError(
        'POOL_UNRESOLVED_CLEANUP_FAILURES',
        `${poolState.cleanupQuarantine.size} socket(s) did not confirm local close during shutdown`,
        {
          closed: false,
          drainedCleanly: false,
          ...commonMeta,
          cleanupFailureHistory: Object.freeze([...poolState.cleanupFailureHistory]),
        }
      );
    }

    if (poolState.cleanupFailureHistory.length > 0) {
      poolState.shutdownState = 'CLOSED_DEGRADED_RECOVERED';
      return Object.freeze({
        closed: true,
        ...commonMeta,
        drainedCleanly: false,
        shutdownState: 'CLOSED_DEGRADED_RECOVERED',
        cleanupFailureHistory: Object.freeze([...poolState.cleanupFailureHistory]),
      });
    }

    poolState.shutdownState = 'CLEAN';
    return Object.freeze({
      closed: true,
      ...commonMeta,
      drainedCleanly: true,
      shutdownState: 'CLEAN',
      cleanupFailureHistory: Object.freeze([]),
    });
  })();

  return poolState.closingPromise;
}

/**
 * Single-connection liveness & session timezone probe (NFR-O-02).
 * Goes strictly through acquirePoolConnection() + LeaseController.
 */
async function checkDatabaseHealth(pool, options = {}) {
  const lease = await acquirePoolConnection(pool, options);
  let shouldDestroy = false;
  try {
    const [rows] = await lease.executeSql(
      'SELECT 1 AS alive, CONNECTION_ID() AS connection_id, @@session.time_zone AS session_tz',
      []
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    const aliveOk = Boolean(row && (row.alive === 1 || row.alive === '1'));
    const sessionTz = row ? row.session_tz : null;
    if (!aliveOk || sessionTz !== MYSQL_SESSION_TIMEZONE) {
      shouldDestroy = true;
      lease.markTainted('HEALTH_PROBE_TIMEZONE_OR_LIVENESS_FAILED');
      throw createPoolError(
        'HEALTH_CHECK_TIMEZONE_MISMATCH',
        `Expected alive=1 and session_tz='${MYSQL_SESSION_TIMEZONE}', got alive=${row && row.alive}, session_tz='${sessionTz}'`
      );
    }

    return Object.freeze({
      healthy: true,
      probeScope: 'SINGLE_CONNECTION_LIVENESS_PROBE',
      connectionId:
        row.connection_id !== undefined && row.connection_id !== null
          ? Number(row.connection_id)
          : lease.getConnectionId(),
      sessionTimezone: sessionTz,
      alive: true,
    });
  } finally {
    if (!lease.isClosed()) {
      if (shouldDestroy || lease.isTainted()) {
        lease.destroyOnce('HEALTH_CHECK_FAILED');
      } else {
        lease.releaseOnce();
      }
    }
  }
}

/**
 * Multi-connection concurrent audit verifying distinct CONNECTION_ID() sessions
 * all enforce @@session.time_zone = '+07:00'.
 */
async function verifyPoolConnectionsTimezone(pool, sampleSize = FIXED_CONNECTION_LIMIT, options = {}) {
  if (
    typeof sampleSize !== 'number' ||
    !Number.isInteger(sampleSize) ||
    sampleSize <= 0 ||
    sampleSize > FIXED_CONNECTION_LIMIT
  ) {
    throw createPoolError(
      'INVALID_AUDIT_SAMPLE_SIZE',
      `sampleSize must be an integer between 1 and ${FIXED_CONNECTION_LIMIT}, got ${sampleSize}`
    );
  }

  const leases = [];
  let shouldDestroyAll = false;
  try {
    const settled = await Promise.allSettled(
      Array.from({ length: sampleSize }, () => acquirePoolConnection(pool, options))
    );
    let firstError = null;
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        leases.push(outcome.value);
      } else if (firstError === null) {
        firstError = outcome.reason;
      }
    }
    if (firstError !== null) {
      throw firstError;
    }

    const queryResults = await Promise.all(
      leases.map((lease) =>
        lease.executeSql(
          'SELECT CONNECTION_ID() AS connection_id, @@session.time_zone AS session_tz',
          []
        )
      )
    );

    const distinctIds = new Set();
    for (let i = 0; i < queryResults.length; i += 1) {
      const [rows] = queryResults[i];
      const row = Array.isArray(rows) ? rows[0] : null;
      const cid =
        row && row.connection_id !== undefined && row.connection_id !== null
          ? String(row.connection_id)
          : String(leases[i].getConnectionId());
      const tz = row ? row.session_tz : null;
      if (tz !== MYSQL_SESSION_TIMEZONE) {
        shouldDestroyAll = true;
        leases[i].markTainted('MULTI_CONNECTION_TIMEZONE_DRIFT');
        throw createPoolError(
          'MULTI_CONNECTION_TIMEZONE_AUDIT_FAILED',
          `Connection ${cid} had session timezone '${tz}' instead of '${MYSQL_SESSION_TIMEZONE}'`
        );
      }
      distinctIds.add(cid);
    }

    if (distinctIds.size !== sampleSize) {
      throw createPoolError(
        'MULTI_CONNECTION_DISTINCT_ID_FAILED',
        `Expected ${sampleSize} distinct CONNECTION_ID() values, got ${distinctIds.size}`
      );
    }

    return Object.freeze({
      verified: true,
      auditScope: 'MULTI_CONNECTION_CONCURRENT_AUDIT',
      sampleSize,
      distinctConnectionIds: Array.from(distinctIds),
      allUtcPlus7: true,
    });
  } finally {
    for (const lease of leases) {
      if (!lease.isClosed()) {
        try {
          if (shouldDestroyAll || lease.isTainted()) {
            lease.destroyOnce('AUDIT_FAILED');
          } else {
            lease.releaseOnce();
          }
        } catch (_) {
          // Recorded in cleanupFailureHistory / quarantine
        }
      }
    }
  }
}

/**
 * Computes whether ALL advisory locks acquired on this pool have been explicitly
 * confirmed released via SELECT RELEASE_LOCK() === 1, with ZERO pending or unknown acquisitions.
 * Never returns true while GET_LOCK() is in flight, when zero locks were acquired/released,
 * when any GET_LOCK() returned NULL / failed with unknown outcome, or when any lock release failed/was unconfirmed.
 */
function computeAdvisoryLockReleaseConfirmed(poolState) {
  if (poolState.pendingAdvisoryLockAcquisitions !== 0) {
    return false;
  }
  if (poolState.unknownAdvisoryLockAcquisitions !== 0) {
    return false;
  }
  if (poolState.totalAdvisoryLocksAcquired <= 0) {
    return false;
  }
  if (poolState.confirmedAdvisoryLockReleases !== poolState.totalAdvisoryLocksAcquired) {
    return false;
  }
  if (poolState.unconfirmedAdvisoryLockReleases !== 0) {
    return false;
  }
  for (const activeLease of poolState.activeLeases) {
    if (activeLease.getActiveAdvisoryLockCount() > 0) {
      return false;
    }
  }
  return true;
}

/**
 * Creates a bounded MySQL pool wrapper with fail-closed pre-handshake socket tracking,
 * LeaseController ownership, UTC+7 session initialization, and 3-phase graceful shutdown.
 *
 * @param {object} [options={}]
 * @returns {object}
 */
function createDatabasePool(options = {}) {
  const { mysqlPoolConfig, lockNamespaceConfig, runtimeDefaults } = buildMysqlPoolConfig(options);
  const rawPoolFactory =
    typeof options.rawPoolFactory === 'function'
      ? options.rawPoolFactory
      : (cfg) => mysqlPromise.createPool(cfg);

  const rawPool = rawPoolFactory(mysqlPoolConfig);

  const poolState = {
    rawPool,
    mysqlPoolConfig,
    lockNamespaceConfig,
    runtimeDefaults,
    connectionLimit: FIXED_CONNECTION_LIMIT,
    preHandshakeHookVerified: false,
    activeBorrowedCount: 0,
    unsettledRawAcquires: 0,
    abandonedRawAcquires: 0,
    inFlightLateReclamations: 0,
    totalAdvisoryLocksAcquired: 0,
    confirmedAdvisoryLockReleases: 0,
    unconfirmedAdvisoryLockReleases: 0,
    unknownAdvisoryLockAcquisitions: 0,
    pendingAdvisoryLockAcquisitions: 0,
    isClosing: false,
    isClosed: false,
    poolEnded: false,
    rawPoolEndInvoked: false,
    lastDriverEndResult: null,
    shutdownState: 'OPEN',
    closingPromise: null,
    acquireSeq: 0,
    physicalSeq: 0,
    closureSeq: 0,
    quarantineSeq: 0,
    activeLeases: new Set(),
    pendingRawAcquires: new Set(),
    coreToPhysicalRecord: new WeakMap(),
    openPhysicalSockets: new Map(),
    inFlightSocketClosures: new Map(),
    cleanupQuarantine: new Map(),
    cleanupFailureHistory: [],
    drainListeners: new Set(),
    _injectedPhase3Hook:
      typeof options._testInjectPhase3Hook === 'function' ? options._testInjectPhase3Hook : null,
    notifyCounterChanged() {
      for (const listener of Array.from(poolState.drainListeners)) {
        listener();
      }
    },
  };

  try {
    installCreationTimeSocketTracker(poolState, rawPool);
  } catch (hookErr) {
    try {
      if (rawPool && typeof rawPool.end === 'function') {
        Promise.resolve(rawPool.end()).catch(() => {});
      }
    } catch (_) {
      // Preserve hookErr as primary error
    }
    throw hookErr;
  }

  const redactedConfig = Object.freeze({
    ...mysqlPoolConfig,
    password: mysqlPoolConfig.password ? '[REDACTED]' : '',
  });

  const poolFacade = Object.freeze({
    getLockNamespaceConfig: () => lockNamespaceConfig,
    getLockConfigFingerprint: () => lockNamespaceConfig.fingerprint,
    getPoolConfigSnapshot: () => redactedConfig,
    isPreHandshakeHookVerified: () => poolState.preHandshakeHookVerified,
    sweepQuarantine: () => sweepPoolQuarantine(poolFacade),
    getRuntimeMetrics: () =>
      Object.freeze({
        connectionLimit: FIXED_CONNECTION_LIMIT,
        preHandshakeHookVerified: poolState.preHandshakeHookVerified,
        activeBorrowedCount: poolState.activeBorrowedCount,
        activeLeasesCount: poolState.activeLeases.size,
        unsettledRawAcquires: poolState.unsettledRawAcquires,
        abandonedRawAcquires: poolState.abandonedRawAcquires,
        waitingCallersCount: poolState.unsettledRawAcquires - poolState.abandonedRawAcquires,
        inFlightLateReclamations: poolState.inFlightLateReclamations,
        inFlightSocketClosuresCount: poolState.inFlightSocketClosures.size,
        openPhysicalSocketsCount: poolState.openPhysicalSockets.size,
        cleanupQuarantineCount: poolState.cleanupQuarantine.size,
        unresolvedCleanupFailuresCount: poolState.cleanupQuarantine.size,
        historicalCleanupFailuresCount: poolState.cleanupFailureHistory.length,
        cleanupFailureHistory: Object.freeze(
          poolState.cleanupFailureHistory.map((item) => Object.freeze({ ...item }))
        ),
        totalAdvisoryLocksAcquired: poolState.totalAdvisoryLocksAcquired,
        confirmedAdvisoryLockReleases: poolState.confirmedAdvisoryLockReleases,
        unconfirmedAdvisoryLockReleases: poolState.unconfirmedAdvisoryLockReleases,
        unknownAdvisoryLockAcquisitions: poolState.unknownAdvisoryLockAcquisitions,
        pendingAdvisoryLockAcquisitions: poolState.pendingAdvisoryLockAcquisitions,
        advisoryLockReleaseConfirmed: computeAdvisoryLockReleaseConfirmed(poolState),
        isClosing: poolState.isClosing,
        isClosed: poolState.isClosed,
        poolEnded: poolState.poolEnded,
        shutdownState: poolState.shutdownState,
      }),
  });

  POOL_STATE_MAP.set(poolFacade, poolState);
  return poolFacade;
}

module.exports = {
  FIXED_CONNECTION_LIMIT,
  TIDB_DEFAULT_REPO_CONNECTION_LIMIT,
  TIDB_MAX_REPO_CONNECTION_LIMIT,
  FIXED_WAIT_FOR_CONNECTIONS,
  FIXED_QUEUE_LIMIT,
  LOCK_NAMESPACE_MODES,
  SOCKET_CLOSURE_STATES,
  DRIVER_LIFECYCLE_STATES,
  buildMysqlPoolConfig,
  createDatabasePool,
  acquirePoolConnection,
  checkDatabaseHealth,
  verifyPoolConnectionsTimezone,
  closePoolGracefully,
  sweepPoolQuarantine,
};
