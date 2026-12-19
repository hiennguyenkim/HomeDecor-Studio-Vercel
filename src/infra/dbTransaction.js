'use strict';

const {
  acquirePoolConnection,
} = require('../config/dbPool');

const TX_STATES = Object.freeze({
  ACQUIRING: 'ACQUIRING',
  ACQUIRED: 'ACQUIRED',
  BEGINNING: 'BEGINNING',
  ACTIVE: 'ACTIVE',
  COMMITTING: 'COMMITTING',
  COMMITTED: 'COMMITTED',
  ROLLING_BACK: 'ROLLING_BACK',
  ROLLED_BACK: 'ROLLED_BACK',
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
  RELEASED: 'RELEASED',
  DESTROYED: 'DESTROYED',
});

const TX_OUTCOMES = Object.freeze({
  NONE: 'NONE',
  COMMITTED: 'COMMITTED',
  ROLLED_BACK: 'ROLLED_BACK',
  NOT_COMMITTED: 'NOT_COMMITTED',
  OUTCOME_UNKNOWN: 'OUTCOME_UNKNOWN',
});

const DEFAULT_TX_TIMEOUT_MS = 5000;
const MAX_TX_TIMEOUT_MS = 60000;
const DEFAULT_ROLLBACK_TIMEOUT_MS = 2000;
const SCOPE_REVOKED_SENTINEL = Symbol('SCOPE_REVOKED_SENTINEL');

// Strictly module-private WeakMap linking a LockScopeFacade to its internal scope handle.
const INTERNAL_PINNED_HANDLE_MAP = new WeakMap();

function createTxError(code, message, props = {}, causeErr = undefined) {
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

function validateTimeoutMs(value, defaultValue, maxValue, name) {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > maxValue) {
    throw createTxError(
      'INVALID_TRANSACTION_TIMEOUT',
      `${name} must be a positive integer between 1 and ${maxValue}, got ${value}`
    );
  }
  return value;
}

function forbidLifecycleCall(methodName) {
  throw createTxError(
    'FACADE_LIFECYCLE_METHOD_FORBIDDEN',
    `Callback cannot call ${methodName}(); connection lifecycle belongs exclusively to owner`
  );
}

function forbidDirectTxControl(methodName) {
  throw createTxError(
    'FACADE_DIRECT_TX_CONTROL_FORBIDDEN',
    `Callback cannot call ${methodName}() directly on facade`
  );
}

function forbidScopeSql(methodName) {
  throw createTxError(
    'SCOPE_FACADE_DIRECT_SQL_FORBIDDEN',
    `Cannot call ${methodName}() on LockScopeFacade outside withTransactionOnConnection()`
  );
}

/**
 * Creates a capability-isolated LockScopeFacade for the outer callback of
 * withPinnedAdvisoryLock(). Holds ZERO references to rawConn or LeaseController,
 * and forbids direct SQL execution.
 */
function createLockScopeFacade({ pinnedConnectionId, lockKey, getScopeState }) {
  return Object.freeze({
    getConnectionId: () => pinnedConnectionId,
    getLockKey: () => lockKey,
    isRevoked: () => getScopeState().revoked,
    hasTransactionRun: () => getScopeState().txCount >= 1,
    execute: () => forbidScopeSql('execute'),
    query: () => forbidScopeSql('query'),
    release: () => forbidLifecycleCall('release'),
    destroy: () => forbidLifecycleCall('destroy'),
    end: () => forbidLifecycleCall('end'),
    beginTransaction: () => forbidDirectTxControl('beginTransaction'),
    commit: () => forbidDirectTxControl('commit'),
    rollback: () => forbidDirectTxControl('rollback'),
  });
}

/**
 * Creates a capability-isolated TransactionFacade for transaction callbacks.
 * Holds only `activeSqlCap` inside closure and clears it on revoke so no
 * late continuation retains any driver SQL capability.
 */
function createTransactionFacade(initialSqlCap, { pinnedConnectionId }) {
  let activeSqlCap = initialSqlCap;
  initialSqlCap = null;
  let revoked = false;
  let revokeReason = null;

  function revokeFacade(reason = 'TX_SCOPE_ENDED') {
    revoked = true;
    if (revokeReason === null) {
      revokeReason = reason;
    }
    activeSqlCap = null;
  }

  function assertUsable() {
    const cap = activeSqlCap;
    if (revoked || cap === null) {
      throw createTxError(
        'TX_CONNECTION_REVOKED',
        `Transaction facade has been revoked (${revokeReason || 'REVOKED'})`
      );
    }
    return cap;
  }

  const facade = Object.freeze({
    async execute(sql, params) {
      const cap = assertUsable();
      return cap.execute(sql, params);
    },
    async query(sql, params) {
      const cap = assertUsable();
      return cap.query(sql, params);
    },
    getConnectionId: () => pinnedConnectionId,
    isRevoked: () => revoked || activeSqlCap === null,
    release: () => forbidLifecycleCall('release'),
    destroy: () => forbidLifecycleCall('destroy'),
    end: () => forbidLifecycleCall('end'),
    beginTransaction: () => forbidDirectTxControl('beginTransaction'),
    commit: () => forbidDirectTxControl('commit'),
    rollback: () => forbidDirectTxControl('rollback'),
  });

  return { facade, revokeFacade };
}

/**
 * Sentinel barrier that ONLY resolves (never rejects) when a scope is revoked,
 * preventing any UnhandledPromiseRejection when no Promise.race() is awaiting it.
 */
function createScopeRevocationBarrier() {
  let resolveBarrier = null;
  let triggered = false;
  let payload = null;

  const barrierPromise = new Promise((resolve) => {
    resolveBarrier = resolve;
  });

  function triggerBarrier(reason = 'SCOPE_REVOKED') {
    if (triggered) {
      return payload;
    }
    triggered = true;
    payload = Object.freeze({
      [SCOPE_REVOKED_SENTINEL]: true,
      reason,
    });
    resolveBarrier(payload);
    return payload;
  }

  return {
    barrierPromise,
    triggerBarrier,
    isBarrierTriggered: () => triggered,
  };
}

function lockTerminalOutcomeOnce(internalHandle, decision) {
  if (internalHandle.terminalOutcomeSnapshot !== null) {
    return { wonRace: false, snapshot: internalHandle.terminalOutcomeSnapshot };
  }

  const {
    txOutcome,
    transactionCommitted,
    outcomeUnknown,
    committedTxResult = undefined,
    decisionSource,
  } = decision;

  if (txOutcome === TX_OUTCOMES.OUTCOME_UNKNOWN && transactionCommitted !== null) {
    throw createTxError(
      'INVARIANT_VIOLATION',
      'OUTCOME_UNKNOWN snapshot must strictly preserve transactionCommitted === null'
    );
  }
  if (txOutcome === TX_OUTCOMES.COMMITTED && transactionCommitted !== true) {
    throw createTxError(
      'INVARIANT_VIOLATION',
      'COMMITTED snapshot must strictly have transactionCommitted === true'
    );
  }

  internalHandle.currentPhase = 'TERMINAL';
  internalHandle.terminalOutcomeSnapshot = Object.freeze({
    txOutcome,
    transactionCommitted,
    outcomeUnknown: Boolean(outcomeUnknown),
    committedTxResult: transactionCommitted === true ? committedTxResult : undefined,
    decisionSource,
    decidedAtNs: process.hrtime.bigint(),
  });

  return { wonRace: true, snapshot: internalHandle.terminalOutcomeSnapshot };
}

function createBarrierAbortError(internalHandle, currentPhase) {
  const snapshot = internalHandle.terminalOutcomeSnapshot;
  if (snapshot && snapshot.txOutcome === TX_OUTCOMES.OUTCOME_UNKNOWN) {
    return createTxError(
      'TRANSACTION_OUTCOME_UNKNOWN',
      `Transaction aborted during ${currentPhase} with ambiguous commit outcome`,
      {
        transactionCommitted: null,
        transactionOutcome: TX_OUTCOMES.OUTCOME_UNKNOWN,
        outcomeUnknown: true,
        automaticRetryForbidden: true,
        abortPhase: currentPhase,
      }
    );
  }

  return createTxError(
    'TX_ABORTED_BY_SCOPE_REVOCATION',
    `Transaction operation interrupted by scope revocation during ${currentPhase}`,
    {
      transactionCommitted: snapshot ? snapshot.transactionCommitted : false,
      transactionOutcome: snapshot ? snapshot.txOutcome : TX_OUTCOMES.NOT_COMMITTED,
      outcomeUnknown: snapshot ? snapshot.outcomeUnknown : false,
      abortPhase: currentPhase,
    }
  );
}

/**
 * Awaits an async driver or callback Promise behind the universal revocation sentinel
 * barrier AND applies a terminal-state guard immediately after resolution.
 */
async function awaitWithRevocationBarrier(internalHandle, opPromise, currentPhase) {
  const normalizedPromise = Promise.resolve(opPromise);
  normalizedPromise.catch(() => {});

  if (
    internalHandle.forceDestroyed ||
    internalHandle.revoked ||
    internalHandle.isBarrierTriggered()
  ) {
    throw createBarrierAbortError(internalHandle, currentPhase);
  }

  const raceWinner = await Promise.race([
    normalizedPromise,
    internalHandle.scopeRevokedBarrierPromise,
  ]);

  if (
    (raceWinner &&
      typeof raceWinner === 'object' &&
      raceWinner[SCOPE_REVOKED_SENTINEL] === true) ||
    internalHandle.forceDestroyed ||
    internalHandle.revoked ||
    internalHandle.terminalOutcomeSnapshot !== null
  ) {
    throw createBarrierAbortError(internalHandle, currentPhase);
  }

  return raceWinner;
}

/**
 * Executes a cleanup step independently WITHOUT mutating any caught error object
 * (safe against Object.freeze(new Error(...))).
 */
function runIsolatedCleanupStep(stepName, stepFn, cleanupFailureRecords) {
  try {
    stepFn();
  } catch (err) {
    cleanupFailureRecords.push(
      Object.freeze({
        stepName,
        error: err,
      })
    );
  }
}

/**
 * Internal infra bridge between dbPool.js, dbTransaction.js, and advisoryLock.js.
 * Creates the internalHandle, registers (lockScopeFacade -> internalHandle) in the
 * private WeakMap, and connects forceRevokeAndDestroyScope to LeaseController.
 */
function createPinnedScopeHandle(lease, { scopeType = 'ADVISORY_LOCK_SCOPE', lockKey = null, _testHooks = null } = {}) {
  if (!lease || typeof lease.destroyOnce !== 'function' || typeof lease.executeSql !== 'function') {
    throw createTxError(
      'INVALID_LEASE_CONTROLLER',
      'createPinnedScopeHandle requires a valid LeaseController from acquirePoolConnection()'
    );
  }

  const pinnedConnectionId = lease.getConnectionId();
  const barrier = createScopeRevocationBarrier();

  const internalHandle = {
    lease,
    pinnedConnectionId,
    scopeType,
    lockKey,
    revoked: false,
    forceDestroyed: false,
    txCount: 0,
    txActive: false,
    currentPhase: 'NONE',
    terminalOutcomeSnapshot: null,
    lateDriverTelemetry: [],
    activeChildRevokeFn: null,
    scopeRevokedBarrierPromise: barrier.barrierPromise,
    triggerBarrier: barrier.triggerBarrier,
    isBarrierTriggered: barrier.isBarrierTriggered,
    forceDestroyOutcome: null,
    txTimeoutError: null,
    _testHooks: _testHooks || {},
  };

  let revokeScopeFacadeFn = () => {};
  const lockScopeFacade = createLockScopeFacade({
    pinnedConnectionId,
    lockKey,
    getScopeState: () => ({
      revoked: internalHandle.revoked,
      txCount: internalHandle.txCount,
    }),
  });

  // Track scopeFacade revocation independently (LockScopeFacade holds no rawConn,
  // but explicit revoked tracking prevents stale reuse or opening a transaction).
  let scopeFacadeRevokedExplicitly = false;
  const wrappedLockScopeFacade = Object.freeze({
    ...lockScopeFacade,
    isRevoked: () => scopeFacadeRevokedExplicitly || internalHandle.revoked,
  });

  revokeScopeFacadeFn = () => {
    scopeFacadeRevokedExplicitly = true;
    internalHandle.revoked = true;
    if (
      internalHandle._testHooks &&
      typeof internalHandle._testHooks.onRevokeLockScopeFacade === 'function'
    ) {
      internalHandle._testHooks.onRevokeLockScopeFacade();
    }
  };

  function forceRevokeAndDestroyScope(reason = 'FORCE_REVOKE_AND_DESTROY') {
    if (internalHandle.forceDestroyed) {
      return internalHandle.forceDestroyOutcome;
    }
    internalHandle.forceDestroyed = true;
    internalHandle.revoked = true;
    internalHandle.txActive = false;

    // Lock terminal outcome before teardown if not already locked
    if (internalHandle.terminalOutcomeSnapshot === null) {
      if (internalHandle.currentPhase === 'COMMITTING') {
        lockTerminalOutcomeOnce(internalHandle, {
          txOutcome: TX_OUTCOMES.OUTCOME_UNKNOWN,
          transactionCommitted: null,
          outcomeUnknown: true,
          decisionSource: `FORCE_REVOKE:${reason}`,
        });
      } else {
        lockTerminalOutcomeOnce(internalHandle, {
          txOutcome: TX_OUTCOMES.NOT_COMMITTED,
          transactionCommitted: false,
          outcomeUnknown: false,
          decisionSource: `FORCE_REVOKE:${reason}`,
        });
      }
    }

    const cleanupFailureRecords = [];
    const leaseToDestroy = internalHandle.lease;
    const revokeChild = internalHandle.activeChildRevokeFn;
    internalHandle.activeChildRevokeFn = null;
    let destroyOutcome = null;

    // Step 1 (isolated): Call owner lease.destroyOnce(reason) while handle still retains capability
    runIsolatedCleanupStep(
      'STEP_1_LEASE_DESTROY_ONCE',
      () => {
        if (leaseToDestroy !== null) {
          destroyOutcome = leaseToDestroy.destroyOnce(reason);
        }
      },
      cleanupFailureRecords
    );

    // Step 2A (isolated): Revoke child TransactionFacade even if Step 1 threw
    runIsolatedCleanupStep(
      'STEP_2A_REVOKE_CHILD_TX_FACADE',
      () => {
        if (typeof revokeChild === 'function') {
          revokeChild(reason);
        }
        if (
          internalHandle._testHooks &&
          typeof internalHandle._testHooks.onRevokeChildTxFacade === 'function'
        ) {
          internalHandle._testHooks.onRevokeChildTxFacade();
        }
      },
      cleanupFailureRecords
    );

    // Step 2B (isolated): Revoke outer LockScopeFacade even if Step 1 or Step 2A threw
    runIsolatedCleanupStep(
      'STEP_2B_REVOKE_LOCK_SCOPE_FACADE',
      () => {
        revokeScopeFacadeFn(reason);
      },
      cleanupFailureRecords
    );

    // Step 3 & 4 (isolated): Delete WeakMap entry, clear lease reference, trigger sentinel barrier
    runIsolatedCleanupStep(
      'STEP_3_4_DELETE_WEAKMAP_AND_CLEAR_HANDLE',
      () => {
        INTERNAL_PINNED_HANDLE_MAP.delete(wrappedLockScopeFacade);
        internalHandle.revoked = true;
        internalHandle.lease = null;
        internalHandle.triggerBarrier(reason);
      },
      cleanupFailureRecords
    );

    const lastLeaseOutcome = leaseToDestroy ? leaseToDestroy.getLastCloseOutcome() : null;
    const driverDestroyCallReturned = Boolean(
      (destroyOutcome && destroyOutcome.driverDestroyCallReturned) ||
        (lastLeaseOutcome && lastLeaseOutcome.driverDestroyCallReturned)
    );
    const localSocketCloseObserved = Boolean(
      (destroyOutcome && destroyOutcome.localSocketCloseObserved) ||
        (lastLeaseOutcome && lastLeaseOutcome.localSocketCloseObserved)
    );

    internalHandle.forceDestroyOutcome = Object.freeze({
      revoked: true,
      driverDestroyCallReturned,
      localSocketCloseObserved,
      driverCleanupOutcomeUnknown: !localSocketCloseObserved && !driverDestroyCallReturned,
      serverSessionReleaseConfirmed: false,
      cleanupFailures: Object.freeze([...cleanupFailureRecords]),
    });

    if (cleanupFailureRecords.length > 0) {
      const aggregateErr = createTxError(
        'SCOPE_CLEANUP_FAILED',
        `Scope force-revoke/destroy encountered ${cleanupFailureRecords.length} cleanup failure(s)`,
        {
          cleanupFailures: Object.freeze([...cleanupFailureRecords]),
          primaryError: cleanupFailureRecords[0].error,
          driverDestroyCallReturned,
          localSocketCloseObserved,
          driverCleanupOutcomeUnknown: !localSocketCloseObserved && !driverDestroyCallReturned,
          serverSessionReleaseConfirmed: false,
        },
        cleanupFailureRecords[0].error
      );
      aggregateErr.name = 'ScopeCleanupAggregateError';
      throw aggregateErr;
    }

    return internalHandle.forceDestroyOutcome;
  }

  function closeScopeCleanly(reason = 'SCOPE_ENDED') {
    if (internalHandle.forceDestroyed) {
      return;
    }
    if (typeof internalHandle.activeChildRevokeFn === 'function') {
      const revokeChild = internalHandle.activeChildRevokeFn;
      internalHandle.activeChildRevokeFn = null;
      revokeChild(reason);
    }
    revokeScopeFacadeFn(reason);
    INTERNAL_PINNED_HANDLE_MAP.delete(wrappedLockScopeFacade);
    internalHandle.revoked = true;
    internalHandle.lease = null;
  }

  function getTransactionRecord() {
    if (internalHandle.terminalOutcomeSnapshot !== null) {
      return internalHandle.terminalOutcomeSnapshot;
    }
    // Single Source of Truth before terminal snapshot is locked: derive non-committed state safely
    return Object.freeze({
      txOutcome:
        internalHandle.currentPhase === 'COMMITTING'
          ? TX_OUTCOMES.OUTCOME_UNKNOWN
          : TX_OUTCOMES.NOT_COMMITTED,
      transactionCommitted: internalHandle.currentPhase === 'COMMITTING' ? null : false,
      outcomeUnknown: internalHandle.currentPhase === 'COMMITTING',
      committedTxResult: undefined,
      decisionSource: 'LIVE_PHASE_INSPECTION',
      decidedAtNs: null,
    });
  }

  INTERNAL_PINNED_HANDLE_MAP.set(wrappedLockScopeFacade, internalHandle);
  lease.registerForceRevokeHook((reason) => forceRevokeAndDestroyScope(reason));

  return Object.freeze({
    lockScopeFacade: wrappedLockScopeFacade,
    getTransactionRecord,
    getLateDriverTelemetry: () => Object.freeze([...internalHandle.lateDriverTelemetry]),
    isForceDestroyed: () => internalHandle.forceDestroyed,
    getForceDestroyOutcome: () => internalHandle.forceDestroyOutcome,
    getTxCount: () => internalHandle.txCount,
    getCurrentPhase: () => internalHandle.currentPhase,
    forceRevokeAndDestroyScope,
    closeScopeCleanly,
    markScopeTimeoutIfBeforeDeadline: (reason, decisionSource) => {
      if (internalHandle.terminalOutcomeSnapshot !== null) {
        return getTransactionRecord();
      }
      if (internalHandle.currentPhase === 'COMMITTING') {
        return lockTerminalOutcomeOnce(internalHandle, {
          txOutcome: TX_OUTCOMES.OUTCOME_UNKNOWN,
          transactionCommitted: null,
          outcomeUnknown: true,
          decisionSource,
        }).snapshot;
      }
      return lockTerminalOutcomeOnce(internalHandle, {
        txOutcome: TX_OUTCOMES.NOT_COMMITTED,
        transactionCommitted: false,
        outcomeUnknown: false,
        decisionSource,
      }).snapshot;
    },
  });
}

function buildTxOutcomeUnknownError(causeErr, forceOutcome, message) {
  return createTxError(
    'TRANSACTION_OUTCOME_UNKNOWN',
    message,
    {
      transactionCommitted: null,
      transactionOutcome: TX_OUTCOMES.OUTCOME_UNKNOWN,
      outcomeUnknown: true,
      automaticRetryForbidden: true,
      driverDestroyCallReturned: forceOutcome ? forceOutcome.driverDestroyCallReturned : false,
      localSocketCloseObserved: forceOutcome ? forceOutcome.localSocketCloseObserved : false,
      driverCleanupOutcomeUnknown: forceOutcome ? forceOutcome.driverCleanupOutcomeUnknown : true,
      serverSessionReleaseConfirmed: false,
    },
    causeErr
  );
}

/**
 * Executes an ACID bounded transaction on an already-pinned LockScopeFacade.
 * Strictly prohibits second/nested transactions in the same scope, enforces txTimeoutMs
 * across all 4 async phases, and locks terminalOutcomeSnapshot atomically.
 *
 * @param {object} lockScopeFacade
 * @param {(txFacade: object, ctx: { signal: AbortSignal }) => Promise<any>} txWorkFn
 * @param {{ txTimeoutMs?: number, rollbackTimeoutMs?: number, _testHooks?: object }} [options={}]
 * @returns {Promise<any>}
 */
async function withTransactionOnConnection(lockScopeFacade, txWorkFn, options = {}) {
  if (typeof txWorkFn !== 'function') {
    throw createTxError('INVALID_TRANSACTION_CALLBACK', 'txWorkFn must be a function');
  }

  const internalHandle = INTERNAL_PINNED_HANDLE_MAP.get(lockScopeFacade);
  if (
    !internalHandle ||
    internalHandle.revoked ||
    internalHandle.forceDestroyed ||
    !internalHandle.lease ||
    lockScopeFacade.isRevoked()
  ) {
    throw createTxError(
      'INVALID_OR_REVOKED_PINNED_FACADE',
      'Cannot start transaction: LockScopeFacade is invalid or has already been revoked'
    );
  }

  if (internalHandle.txCount >= 1 || internalHandle.txActive) {
    throw createTxError(
      'MULTIPLE_TRANSACTIONS_IN_LOCK_SCOPE_FORBIDDEN',
      'Only one transaction per advisory lock scope is permitted in FND-02'
    );
  }

  const txTimeoutMs = validateTimeoutMs(
    options.txTimeoutMs,
    DEFAULT_TX_TIMEOUT_MS,
    MAX_TX_TIMEOUT_MS,
    'txTimeoutMs'
  );
  const rollbackTimeoutMs = validateTimeoutMs(
    options.rollbackTimeoutMs,
    DEFAULT_ROLLBACK_TIMEOUT_MS,
    MAX_TX_TIMEOUT_MS,
    'rollbackTimeoutMs'
  );

  if (options._testHooks && typeof options._testHooks === 'object') {
    Object.assign(internalHandle._testHooks, options._testHooks);
  }

  internalHandle.txCount = 1;
  internalHandle.txActive = true;
  const lease = internalHandle.lease;
  const pinnedConnectionId = internalHandle.pinnedConnectionId;
  const abortController = new AbortController();

  const txStartNs = process.hrtime.bigint();
  const txDeadlineNs = txStartNs + BigInt(txTimeoutMs) * 1_000_000n;
  let txDecision = 'RUNNING';
  let workFnSettled = false;
  let txTimer = null;
  let revokeTxFacadeFn = () => {};

  function triggerForceDestroyOnTimeout(reason, baseErrProps, message) {
    internalHandle.txTimeoutError = createTxError(baseErrProps.code, message, {
      ...baseErrProps,
      serverSessionReleaseConfirmed: false,
    });

    let cleanupErr = null;
    let forceOutcome = internalHandle.forceDestroyOutcome;
    try {
      forceOutcome = lease.forceRevokeAndDestroy(reason);
    } catch (aggErr) {
      cleanupErr = aggErr;
      forceOutcome = internalHandle.forceDestroyOutcome;
    }

    const timeoutErr = createTxError(baseErrProps.code, message, {
      ...baseErrProps,
      driverDestroyCallReturned: forceOutcome ? forceOutcome.driverDestroyCallReturned : false,
      localSocketCloseObserved: forceOutcome ? forceOutcome.localSocketCloseObserved : false,
      driverCleanupOutcomeUnknown: forceOutcome ? forceOutcome.driverCleanupOutcomeUnknown : true,
      serverSessionReleaseConfirmed: false,
      cleanupError: cleanupErr,
    });
    internalHandle.txTimeoutError = timeoutErr;
    abortController.abort(timeoutErr);
  }

  txTimer = setTimeout(() => {
    txTimer = null;
    if (txDecision !== 'RUNNING' || internalHandle.forceDestroyed) {
      return;
    }
    txDecision = 'TIMED_OUT';

    if (internalHandle.currentPhase === 'COMMITTING') {
      lockTerminalOutcomeOnce(internalHandle, {
        txOutcome: TX_OUTCOMES.OUTCOME_UNKNOWN,
        transactionCommitted: null,
        outcomeUnknown: true,
        decisionSource: 'TX_TIMEOUT_DURING_COMMIT',
      });
      triggerForceDestroyOnTimeout(
        'TX_TIMEOUT_DURING_COMMIT',
        {
          code: 'TRANSACTION_OUTCOME_UNKNOWN',
          transactionCommitted: null,
          transactionOutcome: TX_OUTCOMES.OUTCOME_UNKNOWN,
          outcomeUnknown: true,
          automaticRetryForbidden: true,
          txTimedOut: true,
        },
        `Transaction deadline (${txTimeoutMs}ms) expired while COMMIT was in-flight; outcome unknown`
      );
      return;
    }

    const unsettledCode =
      internalHandle.currentPhase === 'ACTIVE' && !workFnSettled
        ? 'TX_DEADLINE_EXCEEDED_WORKFN_UNSETTLED'
        : `TX_DEADLINE_EXCEEDED_IN_${internalHandle.currentPhase}`;

    lockTerminalOutcomeOnce(internalHandle, {
      txOutcome: TX_OUTCOMES.NOT_COMMITTED,
      transactionCommitted: false,
      outcomeUnknown: false,
      decisionSource: 'TX_TIMEOUT_UNSETTLED',
    });
    triggerForceDestroyOnTimeout(
      unsettledCode,
      {
        code: unsettledCode,
        transactionCommitted: false,
        transactionOutcome: TX_OUTCOMES.NOT_COMMITTED,
        outcomeUnknown: false,
        txTimedOut: true,
        workFnSettled,
      },
      `Transaction deadline (${txTimeoutMs}ms) expired in phase ${internalHandle.currentPhase}`
    );
  }, txTimeoutMs);

  try {
    // --- PHASE: BEGINNING ---
    internalHandle.currentPhase = 'BEGINNING';
    await awaitWithRevocationBarrier(internalHandle, lease.beginTransaction(), 'BEGINNING');

    // --- PHASE: ACTIVE ---
    internalHandle.currentPhase = 'ACTIVE';
    const sqlCap = Object.freeze({
      execute: (sql, params) =>
        awaitWithRevocationBarrier(internalHandle, lease.executeSql(sql, params), 'ACTIVE_SQL'),
      query: (sql, params) =>
        awaitWithRevocationBarrier(internalHandle, lease.querySql(sql, params), 'ACTIVE_SQL'),
    });
    const { facade: txFacade, revokeFacade } = createTransactionFacade(sqlCap, {
      pinnedConnectionId,
    });
    revokeTxFacadeFn = revokeFacade;
    internalHandle.activeChildRevokeFn = revokeFacade;

    const workPromise = Promise.resolve().then(() =>
      txWorkFn(txFacade, { signal: abortController.signal })
    );
    workPromise.catch(() => {});

    const settledOutcomePromise = workPromise.then(
      (value) => {
        workFnSettled = true;
        return { ok: true, value };
      },
      (err) => {
        workFnSettled = true;
        return { ok: false, error: err };
      }
    );

    const workOutcome = await awaitWithRevocationBarrier(
      internalHandle,
      settledOutcomePromise,
      'ACTIVE_WORKFN'
    );

    if (!workOutcome.ok) {
      throw workOutcome.error;
    }

    // Check monotonic deadline at the post-settle boundary before entering COMMITTING
    if (process.hrtime.bigint() >= txDeadlineNs) {
      throw createTxError(
        'TX_DEADLINE_EXCEEDED_BEFORE_COMMIT',
        `Transaction deadline (${txTimeoutMs}ms) elapsed as workFn finished before COMMIT`
      );
    }

    const txResult = workOutcome.value;

    // --- PHASE: COMMITTING ---
    internalHandle.currentPhase = 'COMMITTING';
    const commitPromise = Promise.resolve(lease.commitTransaction());

    // Telemetry handler observes late commit resolution/rejection if OUTCOME_UNKNOWN already locked
    commitPromise.then(
      () => {
        const snap = internalHandle.terminalOutcomeSnapshot;
        if (snap !== null && snap.txOutcome === TX_OUTCOMES.OUTCOME_UNKNOWN) {
          internalHandle.lateDriverTelemetry.push(
            Object.freeze({
              phase: 'COMMITTING',
              lateSettlement: 'RESOLVED',
              error: null,
              timestampNs: process.hrtime.bigint(),
            })
          );
        }
      },
      (lateCommitErr) => {
        const snap = internalHandle.terminalOutcomeSnapshot;
        if (snap !== null && snap.txOutcome === TX_OUTCOMES.OUTCOME_UNKNOWN) {
          internalHandle.lateDriverTelemetry.push(
            Object.freeze({
              phase: 'COMMITTING',
              lateSettlement: 'REJECTED',
              error: lateCommitErr,
              timestampNs: process.hrtime.bigint(),
            })
          );
        }
      }
    );

    await awaitWithRevocationBarrier(internalHandle, commitPromise, 'COMMITTING');

    const lockResult = lockTerminalOutcomeOnce(internalHandle, {
      txOutcome: TX_OUTCOMES.COMMITTED,
      transactionCommitted: true,
      outcomeUnknown: false,
      committedTxResult: txResult,
      decisionSource: 'TX_COMMIT_RESOLVED',
    });
    if (!lockResult.wonRace) {
      throw createBarrierAbortError(internalHandle, 'COMMITTING');
    }

    txDecision = 'COMPLETED';
    if (txTimer !== null) {
      clearTimeout(txTimer);
      txTimer = null;
    }
    revokeTxFacadeFn('TX_COMMITTED');
    internalHandle.activeChildRevokeFn = null;
    return txResult;
  } catch (err) {
    if (txTimer !== null) {
      clearTimeout(txTimer);
      txTimer = null;
    }

    // Single cleanup owner check: if timer or outer lock scope already force-destroyed scope, do NOT rollback or destroy twice
    if (internalHandle.forceDestroyed) {
      if (internalHandle.txTimeoutError !== null) {
        throw internalHandle.txTimeoutError;
      }
      throw err;
    }

    txDecision = 'COMPLETED';

    if (internalHandle.currentPhase === 'COMMITTING') {
      lockTerminalOutcomeOnce(internalHandle, {
        txOutcome: TX_OUTCOMES.OUTCOME_UNKNOWN,
        transactionCommitted: null,
        outcomeUnknown: true,
        decisionSource: 'TX_COMMIT_REJECTED',
      });
      let forceOutcome = null;
      let cleanupErr = null;
      try {
        forceOutcome = lease.forceRevokeAndDestroy('TRANSACTION_COMMIT_OUTCOME_UNKNOWN');
      } catch (aggErr) {
        cleanupErr = aggErr;
        forceOutcome = internalHandle.forceDestroyOutcome;
      }
      const unknownErr = buildTxOutcomeUnknownError(
        err,
        forceOutcome,
        `Transaction COMMIT failed with unknown outcome: ${err && err.message ? err.message : String(err)}`
      );
      if (cleanupErr !== null) {
        unknownErr.cleanupError = cleanupErr;
      }
      throw unknownErr;
    }

    if (internalHandle.currentPhase === 'BEGINNING') {
      lockTerminalOutcomeOnce(internalHandle, {
        txOutcome: TX_OUTCOMES.NOT_COMMITTED,
        transactionCommitted: false,
        outcomeUnknown: false,
        decisionSource: 'TX_BEGIN_FAILED',
      });
      try {
        lease.forceRevokeAndDestroy('BEGIN_TRANSACTION_FAILED');
      } catch (_aggErr) {
        // Recorded in forceDestroyOutcome & quarantine
      }
      throw err;
    }

    // ACTIVE + workFnSettled === true -> Safe to ROLLBACK (bounded by rollbackTimeoutMs + revocation barrier)
    internalHandle.currentPhase = 'ROLLING_BACK';
    let rbTimer = null;
    const rollbackTimeoutSentinel = Symbol('ROLLBACK_TIMEOUT');
    const rbTimeoutPromise = new Promise((resolve) => {
      rbTimer = setTimeout(() => {
        rbTimer = null;
        resolve(rollbackTimeoutSentinel);
      }, rollbackTimeoutMs);
    });

    let rollbackClean = false;
    try {
      const rbPromise = Promise.resolve(lease.rollbackTransaction());
      rbPromise.catch(() => {});

      const rbOutcome = await Promise.race([
        awaitWithRevocationBarrier(internalHandle, rbPromise, 'ROLLING_BACK'),
        rbTimeoutPromise,
      ]);

      if (rbOutcome === rollbackTimeoutSentinel) {
        throw createTxError(
          'ROLLBACK_TIMEOUT',
          `ROLLBACK timed out after ${rollbackTimeoutMs}ms`
        );
      }

      lockTerminalOutcomeOnce(internalHandle, {
        txOutcome: TX_OUTCOMES.ROLLED_BACK,
        transactionCommitted: false,
        outcomeUnknown: false,
        decisionSource: 'TX_ROLLBACK_RESOLVED',
      });
      revokeTxFacadeFn('TX_ROLLED_BACK');
      internalHandle.activeChildRevokeFn = null;
      rollbackClean = true;
    } catch (rbErr) {
      if (internalHandle.forceDestroyed) {
        if (internalHandle.txTimeoutError !== null) {
          throw internalHandle.txTimeoutError;
        }
        throw rbErr;
      }
      lockTerminalOutcomeOnce(internalHandle, {
        txOutcome: TX_OUTCOMES.NOT_COMMITTED,
        transactionCommitted: false,
        outcomeUnknown: false,
        decisionSource: 'TX_ROLLBACK_FAILED',
      });
      let cleanupErr = null;
      try {
        lease.forceRevokeAndDestroy('ROLLBACK_FAILED_OR_TIMED_OUT');
      } catch (aggErr) {
        cleanupErr = aggErr;
      }
      throw createTxError(
        'TRANSACTION_ROLLBACK_FAILED',
        `Transaction rollback failed: ${rbErr && rbErr.message ? rbErr.message : String(rbErr)}`,
        {
          transactionCommitted: false,
          transactionOutcome: TX_OUTCOMES.NOT_COMMITTED,
          outcomeUnknown: false,
          originalError: err,
          cleanupError: cleanupErr,
        },
        rbErr
      );
    } finally {
      if (rbTimer !== null) {
        clearTimeout(rbTimer);
        rbTimer = null;
      }
    }
    if (rollbackClean) {
      throw err;
    }
  } finally {
    if (txTimer !== null) {
      clearTimeout(txTimer);
      txTimer = null;
    }
    revokeTxFacadeFn('TX_SCOPE_FINALLY');
    internalHandle.activeChildRevokeFn = null;
    internalHandle.txActive = false;
  }
}

/**
 * Executes a standalone bounded ACID transaction, acquiring a pooled lease,
 * enforcing UTC+7 initialization, passing only a TransactionFacade to workFn,
 * and releasing/destroying via LeaseController.
 *
 * @param {object} pool
 * @param {(txFacade: object, ctx: { signal: AbortSignal }) => Promise<any>} workFn
 * @param {{ acquireTimeoutMs?: number, txTimeoutMs?: number, rollbackTimeoutMs?: number, _testHooks?: object }} [options={}]
 * @returns {Promise<any>}
 */
async function withTransaction(pool, workFn, options = {}) {
  if (typeof workFn !== 'function') {
    throw createTxError('INVALID_TRANSACTION_CALLBACK', 'workFn must be a function');
  }

  const lease = await acquirePoolConnection(pool, {
    acquireTimeoutMs: options.acquireTimeoutMs,
  });
  const scopeController = createPinnedScopeHandle(lease, {
    scopeType: 'STANDALONE_TX_SCOPE',
    lockKey: null,
    _testHooks: options._testHooks,
  });

  let workSucceeded = false;
  try {
    const result = await withTransactionOnConnection(
      scopeController.lockScopeFacade,
      workFn,
      options
    );
    workSucceeded = true;
    return result;
  } finally {
    scopeController.closeScopeCleanly('STANDALONE_TX_SCOPE_ENDED');
    if (!lease.isClosed()) {
      try {
        if (lease.isTainted()) {
          lease.destroyOnce('STANDALONE_TX_TAINTED');
        } else {
          lease.releaseOnce();
        }
      } catch (releaseErr) {
        if (workSucceeded) {
          throw releaseErr;
        }
        // Preserve the original transaction error if transaction already failed
      }
    }
  }
}

module.exports = {
  TX_STATES,
  TX_OUTCOMES,
  SCOPE_REVOKED_SENTINEL,
  createPinnedScopeHandle,
  withTransactionOnConnection,
  withTransaction,
};
