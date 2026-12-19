'use strict';

const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const {
  LOCK_NAMESPACE_MODES,
  acquirePoolConnection,
} = require('../config/dbPool');
const {
  TX_OUTCOMES,
  createPinnedScopeHandle,
} = require('./dbTransaction');

const LOCK_SCOPES = Object.freeze({
  GUEST_CHECKOUT: 'GUEST_CHECKOUT',
  MEMBER_CHECKOUT: 'MEMBER_CHECKOUT',
  REFUND_TX: 'REFUND_TX',
});

const DEFAULT_LOCK_TIMEOUT_SECONDS = 0;
const MAX_ADVISORY_LOCK_TIMEOUT_SECONDS = 30;
const DEFAULT_LOCK_SCOPE_TIMEOUT_MS = 10000;
const MAX_LOCK_SCOPE_TIMEOUT_MS = 120000;
const MAX_MYSQL_LOCK_KEY_LENGTH = 64;

const SCOPE_TIMEOUT_SENTINEL = Symbol('LOCK_SCOPE_TIMEOUT_SENTINEL');

// Process-scoped AsyncLocalStorage holding frozen null-prototype dictionaries for nested call-chain detection.
const ACTIVE_LOCK_KEYS_STORAGE = new AsyncLocalStorage();

function createAdvisoryLockError(code, message, props = {}, causeErr = undefined) {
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

function createImmutableLockContextStore(parentStore, scopedLockId) {
  const dict = Object.create(null);
  if (parentStore && typeof parentStore === 'object') {
    for (const key of Object.keys(parentStore)) {
      dict[key] = true;
    }
  }
  dict[scopedLockId] = true;
  return Object.freeze(dict);
}

function isLockActiveInCurrentAsyncContext(scopedLockId) {
  const store = ACTIVE_LOCK_KEYS_STORAGE.getStore();
  return Boolean(store && store[scopedLockId] === true);
}

function md5Hex32(value) {
  return crypto.createHash('md5').update(value, 'utf8').digest('hex');
}

/**
 * Validates GET_LOCK timeout seconds: non-negative finite integer 0..30 (default 0).
 * Negative values are strictly rejected because MySQL interprets them as infinite waits.
 */
function validateLockTimeoutSeconds(timeoutSeconds) {
  if (timeoutSeconds === undefined) {
    return DEFAULT_LOCK_TIMEOUT_SECONDS;
  }
  if (
    typeof timeoutSeconds !== 'number' ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 0 ||
    timeoutSeconds > MAX_ADVISORY_LOCK_TIMEOUT_SECONDS
  ) {
    throw createAdvisoryLockError(
      'INVALID_LOCK_TIMEOUT',
      `lockTimeoutSeconds must be an integer between 0 and ${MAX_ADVISORY_LOCK_TIMEOUT_SECONDS}, got ${timeoutSeconds}`
    );
  }
  return timeoutSeconds;
}

function validateLockScopeTimeoutMs(lockScopeTimeoutMs) {
  if (lockScopeTimeoutMs === undefined) {
    return DEFAULT_LOCK_SCOPE_TIMEOUT_MS;
  }
  if (
    typeof lockScopeTimeoutMs !== 'number' ||
    !Number.isInteger(lockScopeTimeoutMs) ||
    lockScopeTimeoutMs <= 0 ||
    lockScopeTimeoutMs > MAX_LOCK_SCOPE_TIMEOUT_MS
  ) {
    throw createAdvisoryLockError(
      'INVALID_LOCK_SCOPE_TIMEOUT',
      `lockScopeTimeoutMs must be a positive integer between 1 and ${MAX_LOCK_SCOPE_TIMEOUT_MS}, got ${lockScopeTimeoutMs}`
    );
  }
  return lockScopeTimeoutMs;
}

/**
 * Builds the canonical Section 4 advisory lock key for GUEST_CHECKOUT, MEMBER_CHECKOUT, or REFUND_TX.
 */
function buildCanonicalSection4LockKey(scope, entityId) {
  if (scope === LOCK_SCOPES.GUEST_CHECKOUT) {
    if (typeof entityId !== 'string' || entityId.trim().length === 0) {
      throw createAdvisoryLockError(
        'INVALID_LOCK_ENTITY_ID',
        'GUEST_CHECKOUT entityId (guest_session_token) must be a non-empty string'
      );
    }
    return `chk:${md5Hex32(entityId.trim())}`;
  }

  if (scope === LOCK_SCOPES.MEMBER_CHECKOUT) {
    let normalizedId;
    if (typeof entityId === 'number') {
      if (!Number.isSafeInteger(entityId) || entityId <= 0) {
        throw createAdvisoryLockError(
          'INVALID_LOCK_ENTITY_ID',
          `MEMBER_CHECKOUT numeric entityId must be a positive safe integer, got ${entityId}`
        );
      }
      normalizedId = String(entityId);
    } else if (typeof entityId === 'bigint') {
      if (entityId <= 0n) {
        throw createAdvisoryLockError(
          'INVALID_LOCK_ENTITY_ID',
          `MEMBER_CHECKOUT bigint entityId must be positive, got ${entityId}`
        );
      }
      normalizedId = entityId.toString();
    } else if (typeof entityId === 'string') {
      const trimmed = entityId.trim();
      if (!/^[1-9]\d{0,19}$/.test(trimmed)) {
        throw createAdvisoryLockError(
          'INVALID_LOCK_ENTITY_ID',
          `MEMBER_CHECKOUT string entityId must match canonical positive integer format (1..20 digits), got "${entityId}"`
        );
      }
      normalizedId = trimmed;
    } else {
      throw createAdvisoryLockError(
        'INVALID_LOCK_ENTITY_ID',
        'MEMBER_CHECKOUT entityId must be a positive integer or numeric string'
      );
    }
    return `order_lock_${normalizedId}`;
  }

  if (scope === LOCK_SCOPES.REFUND_TX) {
    const raw =
      typeof entityId === 'string'
        ? entityId.trim()
        : typeof entityId === 'number' && Number.isFinite(entityId)
          ? String(entityId)
          : '';
    if (raw.length === 0) {
      throw createAdvisoryLockError(
        'INVALID_LOCK_ENTITY_ID',
        'REFUND_TX entityId (refund_transaction_id) must be a non-empty identifier'
      );
    }
    return `ref_lock_${md5Hex32(raw)}`;
  }

  throw createAdvisoryLockError(
    'INVALID_ADVISORY_LOCK_SCOPE',
    `Unsupported advisory lock scope: "${scope}"`
  );
}

/**
 * Resolves the single deterministic advisory lock key using the pool-frozen namespace config.
 * Prohibits per-call namespace overrides.
 */
function resolveAdvisoryLockKeyForPool(pool, lockSpec, options = {}) {
  if (!pool || typeof pool.getLockNamespaceConfig !== 'function') {
    throw createAdvisoryLockError(
      'INVALID_DATABASE_POOL',
      'pool must provide getLockNamespaceConfig()'
    );
  }
  if (!lockSpec || typeof lockSpec !== 'object') {
    throw createAdvisoryLockError('INVALID_LOCK_SPEC', 'lockSpec must be an object');
  }

  const forbiddenOverrideFields = ['lockNamespaceMode', 'dbName', 'dbHash16'];
  for (const field of forbiddenOverrideFields) {
    if (lockSpec[field] !== undefined || (options && options[field] !== undefined)) {
      throw createAdvisoryLockError(
        'LOCK_NAMESPACE_OVERRIDE_FORBIDDEN',
        `Per-call namespace override "${field}" is forbidden; namespace mode is frozen at pool startup`
      );
    }
  }

  const nsConfig = pool.getLockNamespaceConfig();
  const canonicalKey = buildCanonicalSection4LockKey(lockSpec.scope, lockSpec.entityId);

  const resolvedKey =
    nsConfig.lockNamespaceMode === LOCK_NAMESPACE_MODES.DB_HASH16_PREFIXED
      ? `${nsConfig.dbHash16}:${canonicalKey}`
      : canonicalKey;

  if (
    Buffer.byteLength(resolvedKey, 'utf8') > MAX_MYSQL_LOCK_KEY_LENGTH ||
    resolvedKey.length > MAX_MYSQL_LOCK_KEY_LENGTH
  ) {
    throw createAdvisoryLockError(
      'LOCK_KEY_LENGTH_EXCEEDED',
      `Resolved advisory lock key exceeds MySQL ${MAX_MYSQL_LOCK_KEY_LENGTH}-char limit (${resolvedKey.length} chars)`
    );
  }

  return resolvedKey;
}

function isMysqlScalarOne(val) {
  return val === 1 || val === '1' || val === 1n;
}

function isMysqlScalarZero(val) {
  return val === 0 || val === '0' || val === 0n;
}

function buildLockScopeTimeoutError(
  snapshot,
  lockKey,
  {
    outerCallbackSettled,
    advisoryLockReleaseConfirmed,
    serverSessionReleaseConfirmed,
    driverDestroyCallReturned = false,
    localSocketCloseObserved = false,
    driverCleanupOutcomeUnknown = false,
    cleanupError = null,
    lockReleaseError = null,
  }
) {
  if (snapshot.txOutcome === TX_OUTCOMES.OUTCOME_UNKNOWN || snapshot.outcomeUnknown === true) {
    const err = createAdvisoryLockError(
      'LOCK_SCOPE_TIMEOUT_OUTCOME_UNKNOWN',
      `Advisory lock scope "${lockKey}" timed out while COMMIT outcome was unknown; automatic retry is forbidden`,
      {
        lockKey,
        lockScopeTimedOut: true,
        outerCallbackSettled,
        transactionCommitted: null,
        transactionOutcome: TX_OUTCOMES.OUTCOME_UNKNOWN,
        outcomeUnknown: true,
        automaticRetryForbidden: true,
        advisoryLockReleaseConfirmed,
        serverSessionReleaseConfirmed,
        driverDestroyCallReturned,
        localSocketCloseObserved,
        driverCleanupOutcomeUnknown,
        cleanupError,
        lockReleaseError,
      }
    );
    err.name = 'LockScopeTimeoutOutcomeUnknownError';
    return err;
  }

  if (snapshot.transactionCommitted === true) {
    const err = createAdvisoryLockError(
      'LOCK_SCOPE_TIMEOUT_AFTER_COMMIT',
      `Advisory lock scope "${lockKey}" timed out after MySQL acknowledged COMMIT`,
      {
        lockKey,
        lockScopeTimedOut: true,
        outerCallbackSettled,
        transactionCommitted: true,
        transactionOutcome: TX_OUTCOMES.COMMITTED,
        committedResult: snapshot.committedTxResult,
        outcomeUnknown: false,
        automaticRetryForbidden: true,
        advisoryLockReleaseConfirmed,
        serverSessionReleaseConfirmed,
        driverDestroyCallReturned,
        localSocketCloseObserved,
        driverCleanupOutcomeUnknown,
        cleanupError,
        lockReleaseError,
      }
    );
    err.name = 'PostCommitLockScopeTimeoutError';
    return err;
  }

  const code = outerCallbackSettled
    ? 'LOCK_SCOPE_TIMEOUT_POST_SETTLE_NOT_COMMITTED'
    : 'LOCK_SCOPE_TIMEOUT_BEFORE_COMMIT';

  const err = createAdvisoryLockError(
    code,
    `Advisory lock scope "${lockKey}" exceeded deadline (outerCallbackSettled=${outerCallbackSettled}, txOutcome=${snapshot.txOutcome})`,
    {
      lockKey,
      lockScopeTimedOut: true,
      outerCallbackSettled,
      transactionCommitted: false,
      transactionOutcome: snapshot.txOutcome,
      outcomeUnknown: false,
      advisoryLockReleaseConfirmed,
      serverSessionReleaseConfirmed,
      driverDestroyCallReturned,
      localSocketCloseObserved,
      driverCleanupOutcomeUnknown,
      cleanupError,
      lockReleaseError,
    }
  );
  err.name = 'LockScopeTimeoutError';
  return err;
}

/**
 * Executes a session-pinned MySQL advisory lock guard (concurrent serialization only).
 * Pins ONE physical connection via LeaseController across GET_LOCK -> workFn(LockScopeFacade) -> RELEASE_LOCK,
 * enforces non-reentrancy, enforces lockScopeTimeoutMs with monotonic settlement race control,
 * and preserves server-acknowledged COMMIT outcomes even across post-commit failures.
 *
 * @param {object} pool
 * @param {{ scope: string, entityId: string|number|bigint }} lockSpec
 * @param {(lockScopeFacade: object, ctx: { lockKey: string, connectionId: number|string|null, signal: AbortSignal }) => Promise<any>} workFn
 * @param {{ acquireTimeoutMs?: number, lockTimeoutSeconds?: number, lockScopeTimeoutMs?: number, _testHooks?: object }} [options={}]
 * @returns {Promise<any>}
 */
async function withPinnedAdvisoryLock(pool, lockSpec, workFn, options = {}) {
  if (typeof workFn !== 'function') {
    throw createAdvisoryLockError('INVALID_LOCK_CALLBACK', 'workFn must be a function');
  }

  const lockKey = resolveAdvisoryLockKeyForPool(pool, lockSpec, options);
  const lockTimeoutSeconds = validateLockTimeoutSeconds(options.lockTimeoutSeconds);
  const lockScopeTimeoutMs = validateLockScopeTimeoutMs(options.lockScopeTimeoutMs);

  const scopedLockId = `${pool.getLockConfigFingerprint()}::${lockKey}`;

  // Layer 1 Non-Reentrant Check BEFORE borrowing a connection or emitting SQL
  if (isLockActiveInCurrentAsyncContext(scopedLockId)) {
    throw createAdvisoryLockError(
      'REENTRANT_LOCK_ACQUISITION_FORBIDDEN',
      `Reentrant acquisition of advisory lock "${lockKey}" is forbidden in the current async call chain`,
      { lockKey }
    );
  }

  const lease = await acquirePoolConnection(pool, {
    acquireTimeoutMs: options.acquireTimeoutMs,
  });

  // Layer 2 Non-Reentrant Check on the leased physical session BEFORE sending SELECT GET_LOCK
  if (lease.hasActiveAdvisoryLock(lockKey)) {
    try {
      lease.releaseOnce();
    } catch (_) {
      // Tracked in quarantine/history
    }
    throw createAdvisoryLockError(
      'REENTRANT_LOCK_ACQUISITION_FORBIDDEN',
      `Lease already holds advisory lock "${lockKey}"; reentrant GET_LOCK() is forbidden`,
      { lockKey }
    );
  }

  let lockAcquired = false;
  const pendingAcquisition = lease.beginPendingAdvisoryLockAcquisition(lockKey);
  let lockRows;
  try {
    [lockRows] = await lease.executeSql(
      'SELECT GET_LOCK(?, ?) AS lock_acquired',
      [lockKey, lockTimeoutSeconds]
    );
  } catch (getLockErr) {
    // Request may already have reached MySQL before connection drop/error; acquisition is strictly unknown.
    pendingAcquisition.completeAsUnknown();
    if (!lease.isClosed()) {
      try {
        lease.destroyOnce('GET_LOCK_QUERY_ERROR');
      } catch (_) {
        // Tracked in quarantine/history
      }
    }
    throw createAdvisoryLockError(
      'LOCK_ACQUISITION_UNKNOWN',
      `Failed executing SELECT GET_LOCK() for "${lockKey}": ${
        getLockErr && getLockErr.message ? getLockErr.message : String(getLockErr)
      }`,
      {
        lockKey,
        unknownAdvisoryLockAcquisition: true,
        advisoryLockReleaseConfirmed: false,
        serverSessionReleaseConfirmed: false,
      },
      getLockErr
    );
  }

  const lockStatus = Array.isArray(lockRows) && lockRows[0] ? lockRows[0].lock_acquired : undefined;

  if (isMysqlScalarOne(lockStatus)) {
    try {
      pendingAcquisition.completeAsAcquired();
    } catch (recErr) {
      if (!lease.isClosed()) {
        try {
          lease.destroyOnce('GET_LOCK_POST_ACQUIRE_LEASE_REVOKED');
        } catch (_) {
          // Tracked in quarantine/history
        }
      }
      throw recErr;
    }
    lockAcquired = true;
  } else if (isMysqlScalarZero(lockStatus)) {
    pendingAcquisition.completeAsNotAcquired();
    let releaseCleanupErr = null;
    try {
      lease.releaseOnce();
    } catch (relErr) {
      // Connection release failure does not convert explicit GET_LOCK() === 0 into an unknown acquisition.
      releaseCleanupErr = relErr;
    }
    throw createAdvisoryLockError(
      'LOCK_NOT_ACQUIRED',
      `Advisory lock "${lockKey}" is currently held by another session`,
      {
        lockKey,
        lockStatus: 0,
        ...(releaseCleanupErr !== null ? { cleanupError: releaseCleanupErr } : {}),
        unknownAdvisoryLockAcquisition: false,
        advisoryLockReleaseConfirmed: false,
        serverSessionReleaseConfirmed: false,
      }
    );
  } else {
    pendingAcquisition.completeAsUnknown();
    if (!lease.isClosed()) {
      try {
        lease.destroyOnce('GET_LOCK_RETURNED_NULL_OR_UNEXPECTED');
      } catch (_) {
        // Tracked in quarantine/history
      }
    }
    throw createAdvisoryLockError(
      'LOCK_ACQUISITION_UNKNOWN',
      `SELECT GET_LOCK() returned unexpected status (${String(lockStatus)}) for "${lockKey}"`,
      {
        lockKey,
        lockStatus,
        unknownAdvisoryLockAcquisition: true,
        advisoryLockReleaseConfirmed: false,
        serverSessionReleaseConfirmed: false,
      }
    );
  }

  // Lock is acquired on `lease` (`lockAcquired === true`)
  const scopeController = createPinnedScopeHandle(lease, {
    scopeType: 'ADVISORY_LOCK_SCOPE',
    lockKey,
    _testHooks: options._testHooks,
  });

  const abortController = new AbortController();
  const nextContextStore = createImmutableLockContextStore(
    ACTIVE_LOCK_KEYS_STORAGE.getStore(),
    scopedLockId
  );

  const scopeStartNs = process.hrtime.bigint();
  const scopeDeadlineNs = scopeStartNs + BigInt(lockScopeTimeoutMs) * 1_000_000n;
  let outerScopeDecision = 'RUNNING'; // 'RUNNING' | 'SETTLED_BEFORE_DEADLINE' | 'SETTLED_AT_OR_AFTER_DEADLINE' | 'TIMED_OUT_WHILE_UNSETTLED'
  let lockScopeTimer = null;
  let resolveTimeoutBarrier = null;
  const scopeTimeoutBarrierPromise = new Promise((resolve) => {
    resolveTimeoutBarrier = resolve;
  });
  let unsettledTimeoutError = null;

  lockScopeTimer = setTimeout(() => {
    lockScopeTimer = null;
    if (outerScopeDecision !== 'RUNNING') {
      return;
    }
    outerScopeDecision = 'TIMED_OUT_WHILE_UNSETTLED';

    const snapshot = scopeController.markScopeTimeoutIfBeforeDeadline(
      'LOCK_SCOPE_TIMEOUT_UNSETTLED',
      'LOCK_SCOPE_TIMEOUT_TIMER'
    );

    let forceCleanupErr = null;
    try {
      lease.forceRevokeAndDestroy('LOCK_SCOPE_TIMEOUT_UNSETTLED');
    } catch (aggErr) {
      forceCleanupErr = aggErr;
    }

    const forceOutcome = scopeController.getForceDestroyOutcome();

    unsettledTimeoutError = buildLockScopeTimeoutError(snapshot, lockKey, {
      outerCallbackSettled: false,
      advisoryLockReleaseConfirmed: false,
      serverSessionReleaseConfirmed: false,
      driverDestroyCallReturned: forceOutcome ? forceOutcome.driverDestroyCallReturned : false,
      localSocketCloseObserved: forceOutcome ? forceOutcome.localSocketCloseObserved : false,
      driverCleanupOutcomeUnknown: forceOutcome ? forceOutcome.driverCleanupOutcomeUnknown : true,
      cleanupError: forceCleanupErr,
    });

    abortController.abort(unsettledTimeoutError);
    resolveTimeoutBarrier({ [SCOPE_TIMEOUT_SENTINEL]: true });
  }, lockScopeTimeoutMs);

  let workOutcome;
  try {
    const rawWorkPromise = ACTIVE_LOCK_KEYS_STORAGE.run(nextContextStore, () =>
      Promise.resolve().then(() =>
        workFn(scopeController.lockScopeFacade, {
          lockKey,
          connectionId: lease.getConnectionId(),
          signal: abortController.signal,
        })
      )
    );
    // Always absorb late rejections if scopeTimeoutBarrierPromise wins first
    rawWorkPromise.catch(() => {});

    const markedWorkPromise = rawWorkPromise.then(
      (value) => ({ [SCOPE_TIMEOUT_SENTINEL]: false, ok: true, value }),
      (error) => ({ [SCOPE_TIMEOUT_SENTINEL]: false, ok: false, error })
    );

    const winner = await Promise.race([markedWorkPromise, scopeTimeoutBarrierPromise]);

    if (lockScopeTimer !== null) {
      clearTimeout(lockScopeTimer);
      lockScopeTimer = null;
    }

    if (winner[SCOPE_TIMEOUT_SENTINEL] === true || outerScopeDecision === 'TIMED_OUT_WHILE_UNSETTLED') {
      throw unsettledTimeoutError;
    }

    const settledAtNs = process.hrtime.bigint();
    outerScopeDecision =
      settledAtNs < scopeDeadlineNs
        ? 'SETTLED_BEFORE_DEADLINE'
        : 'SETTLED_AT_OR_AFTER_DEADLINE';
    workOutcome = winner;
  } finally {
    if (lockScopeTimer !== null) {
      clearTimeout(lockScopeTimer);
      lockScopeTimer = null;
    }
  }

  // Outer callback has settled cleanly here (either BEFORE or AT/AFTER deadline).
  scopeController.closeScopeCleanly('ADVISORY_LOCK_SCOPE_COMPLETED');
  const txSnapshot = scopeController.getTransactionRecord();
  const txIsCommitted = txSnapshot.transactionCommitted === true;
  const txIsOutcomeUnknown =
    txSnapshot.txOutcome === TX_OUTCOMES.OUTCOME_UNKNOWN || txSnapshot.outcomeUnknown === true;

  let lockReleased = false;
  let attemptedCleanLockRelease = false;
  let lockReleaseErr = null;
  let leaseCloseErr = null;
  let closeOutcome = null;

  if (
    lockAcquired &&
    !scopeController.isForceDestroyed() &&
    !lease.isClosed() &&
    !lease.isTainted() &&
    !txIsOutcomeUnknown
  ) {
    attemptedCleanLockRelease = true;
    try {
      const [relRows] = await lease.executeSql('SELECT RELEASE_LOCK(?) AS lock_released', [lockKey]);
      const relStatus =
        Array.isArray(relRows) && relRows[0] ? relRows[0].lock_released : undefined;

      if (isMysqlScalarOne(relStatus)) {
        lease.recordAdvisoryLockReleased(lockKey);
        lockReleased = true;
      } else {
        lockReleaseErr = createAdvisoryLockError(
          'ADVISORY_LOCK_RELEASE_NON_ONE',
          `SELECT RELEASE_LOCK() returned ${String(relStatus)} for "${lockKey}"`,
          { lockKey, releaseStatus: relStatus }
        );
      }
    } catch (relQueryErr) {
      lockReleaseErr = relQueryErr;
    }

    if (lockReleased) {
      try {
        closeOutcome = lease.releaseOnce();
      } catch (relLeaseErr) {
        leaseCloseErr = relLeaseErr;
        closeOutcome = lease.getLastCloseOutcome();
      }
    } else {
      try {
        closeOutcome = lease.destroyOnce('ADVISORY_LOCK_RELEASE_FAILED');
      } catch (destroyErr) {
        leaseCloseErr = destroyErr;
        closeOutcome = lease.getLastCloseOutcome();
      }
    }
  } else {
    if (!lease.isClosed()) {
      try {
        closeOutcome = lease.destroyOnce('ADVISORY_LOCK_SCOPE_FORCE_CLEANUP');
      } catch (destroyErr) {
        leaseCloseErr = destroyErr;
        closeOutcome = lease.getLastCloseOutcome();
      }
    } else {
      closeOutcome = lease.getLastCloseOutcome() || scopeController.getForceDestroyOutcome();
    }
  }

  // Evaluate return / error semantics strictly from Single Source of Truth `txSnapshot`
  if (outerScopeDecision === 'SETTLED_AT_OR_AFTER_DEADLINE') {
    throw buildLockScopeTimeoutError(txSnapshot, lockKey, {
      outerCallbackSettled: true,
      advisoryLockReleaseConfirmed: lockReleased,
      serverSessionReleaseConfirmed: false,
      driverDestroyCallReturned: closeOutcome ? closeOutcome.driverDestroyCallReturned : false,
      localSocketCloseObserved: closeOutcome ? closeOutcome.localSocketCloseObserved : false,
      driverCleanupOutcomeUnknown: closeOutcome ? closeOutcome.driverCleanupOutcomeUnknown : false,
      cleanupError: leaseCloseErr,
      lockReleaseError: lockReleaseErr,
    });
  }

  if (!workOutcome.ok) {
    if (txIsCommitted) {
      const code =
        attemptedCleanLockRelease && !lockReleased
          ? 'POST_COMMIT_CALLBACK_AND_LOCK_RELEASE_FAILED'
          : 'POST_COMMIT_CALLBACK_ERROR';
      const err = createAdvisoryLockError(
        code,
        `Outer lock-scope callback threw after transaction COMMIT succeeded: ${
          workOutcome.error && workOutcome.error.message
            ? workOutcome.error.message
            : String(workOutcome.error)
        }`,
        {
          lockKey,
          transactionCommitted: true,
          transactionOutcome: TX_OUTCOMES.COMMITTED,
          committedResult: txSnapshot.committedTxResult,
          automaticRetryForbidden: true,
          lockReleased,
          advisoryLockReleaseConfirmed: lockReleased,
          serverSessionReleaseConfirmed: false,
          lockReleaseError: lockReleaseErr,
          cleanupError: leaseCloseErr,
        },
        workOutcome.error
      );
      err.name = 'PostCommitCallbackError';
      throw err;
    }

    // If inner scope was already intentionally force-destroyed (e.g. txTimeout or BEGIN/COMMIT failure),
    // preserve the inner transaction error directly without masking it.
    if (scopeController.isForceDestroyed() || txIsOutcomeUnknown) {
      throw workOutcome.error;
    }

    if (attemptedCleanLockRelease && !lockReleased) {
      throw createAdvisoryLockError(
        'POST_ROLLBACK_LOCK_RELEASE_FAILED',
        `Callback failed and subsequent RELEASE_LOCK() failed for "${lockKey}"`,
        {
          lockKey,
          transactionCommitted: false,
          transactionOutcome: txSnapshot.txOutcome,
          outcomeUnknown: false,
          advisoryLockReleaseConfirmed: false,
          serverSessionReleaseConfirmed: false,
          lockReleaseError: lockReleaseErr,
          cleanupError: leaseCloseErr,
        },
        workOutcome.error
      );
    }

    throw workOutcome.error;
  }

  // Outer callback succeeded (`workOutcome.ok === true`)
  if (!lockReleased) {
    if (txIsCommitted) {
      const err = createAdvisoryLockError(
        'TRANSACTION_COMMITTED_LOCK_RELEASE_FAILED',
        `Transaction COMMIT succeeded for "${lockKey}", but RELEASE_LOCK() failed`,
        {
          lockKey,
          transactionCommitted: true,
          transactionOutcome: TX_OUTCOMES.COMMITTED,
          committedResult: txSnapshot.committedTxResult,
          workResult: workOutcome.value,
          cleanupFailed: true,
          automaticRetryForbidden: true,
          advisoryLockReleaseConfirmed: false,
          serverSessionReleaseConfirmed: false,
          driverDestroyCallReturned: closeOutcome ? closeOutcome.driverDestroyCallReturned : false,
          localSocketCloseObserved: closeOutcome ? closeOutcome.localSocketCloseObserved : false,
          driverCleanupOutcomeUnknown: closeOutcome ? closeOutcome.driverCleanupOutcomeUnknown : true,
          cleanupError: leaseCloseErr,
          lockReleaseError: lockReleaseErr,
        },
        lockReleaseErr
      );
      err.name = 'TransactionCommittedLockReleaseError';
      throw err;
    }

    if (txIsOutcomeUnknown) {
      throw createAdvisoryLockError(
        'TRANSACTION_OUTCOME_UNKNOWN',
        `Transaction COMMIT outcome is unknown for "${lockKey}"; automatic retry is forbidden`,
        {
          lockKey,
          transactionCommitted: null,
          transactionOutcome: TX_OUTCOMES.OUTCOME_UNKNOWN,
          outcomeUnknown: true,
          automaticRetryForbidden: true,
          advisoryLockReleaseConfirmed: false,
          serverSessionReleaseConfirmed: false,
          driverDestroyCallReturned: closeOutcome ? closeOutcome.driverDestroyCallReturned : false,
          localSocketCloseObserved: closeOutcome ? closeOutcome.localSocketCloseObserved : false,
          driverCleanupOutcomeUnknown: closeOutcome ? closeOutcome.driverCleanupOutcomeUnknown : true,
          cleanupError: leaseCloseErr,
        }
      );
    }

    throw createAdvisoryLockError(
      'ADVISORY_LOCK_RELEASE_FAILED',
      `Failed to release advisory lock "${lockKey}"`,
      {
        lockKey,
        transactionCommitted: txSnapshot.transactionCommitted,
        transactionOutcome: txSnapshot.txOutcome,
        outcomeUnknown: txSnapshot.outcomeUnknown,
        cleanupFailed: true,
        advisoryLockReleaseConfirmed: false,
        serverSessionReleaseConfirmed: false,
        cleanupError: leaseCloseErr,
      },
      lockReleaseErr
    );
  }

  if (leaseCloseErr !== null) {
    throw leaseCloseErr;
  }

  return workOutcome.value;
}

module.exports = {
  LOCK_SCOPES,
  DEFAULT_LOCK_TIMEOUT_SECONDS,
  MAX_ADVISORY_LOCK_TIMEOUT_SECONDS,
  DEFAULT_LOCK_SCOPE_TIMEOUT_MS,
  validateLockTimeoutSeconds,
  validateLockScopeTimeoutMs,
  buildCanonicalSection4LockKey,
  resolveAdvisoryLockKeyForPool,
  withPinnedAdvisoryLock,
};
