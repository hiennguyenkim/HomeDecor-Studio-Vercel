'use strict';

const { formatUtcPlus7Iso } = require('../config/timezone');

/**
 * ADR-05: Dedicated Background Worker / Scheduler for HomeDecor Studio.
 * Runs outside the Express web process (or via standalone `node src/worker.js`) to avoid
 * duplicate uncoordinated timers across multiple web workers.
 *
 * Jobs:
 * 1. outbox_drain    — Processes pending Transactional Outbox events (FOR UPDATE SKIP LOCKED + CAS fencing)
 * 2. payos_expiry    — Checks overdue 15m PayOS orders (verifies provider status before cancel in live mode)
 * 3. upload_ttl      — Purges expired uploaded_rooms DB rows AND unlinks physical private files
 * 4. session_cleanup — Sweeps expired and revoked user_sessions rows
 * 5. gmail_sync      — Zero-DDL incremental Gmail API sync (`audit_logs` historyId checkpoint; OFF by default)
 *
 * Uses existing MySQL GET_LOCK/RELEASE_LOCK via repository.withWorkerAdvisoryLock (Zero-DDL, no new tables).
 */
function createBackgroundWorker({
  repository,
  outboxWorkerService,
  checkoutAndOrderService,
  previewStudioService,
  gmailSyncService = null,
  logger = null,
  metrics = null,
  intervalMs = 30000,
  maxRetriesPerJob = 2,
  persistHeartbeatIntervalMs = 60000,
}) {
  let timer = null;
  let running = false;
  let activeCyclePromise = null;
  let lastPersistedHeartbeatMs = 0;

  const jobStats = {
    outbox_drain: { runs: 0, errors: 0, skippedLocked: 0, lastRunAt: null, lastError: null },
    payos_expiry: { runs: 0, errors: 0, skippedLocked: 0, lastRunAt: null, lastError: null },
    upload_ttl: { runs: 0, errors: 0, skippedLocked: 0, lastRunAt: null, lastError: null },
    session_cleanup: { runs: 0, errors: 0, skippedLocked: 0, lastRunAt: null, lastError: null },
    gmail_sync: { runs: 0, errors: 0, skippedLocked: 0, lastRunAt: null, lastError: null },
  };

  async function executeLockedJob(jobName, jobFn) {
    const stat = jobStats[jobName];
    let attempt = 0;
    let lastErr = null;

    while (attempt <= maxRetriesPerJob) {
      attempt += 1;
      try {
        const lockRunner =
          typeof repository.withWorkerAdvisoryLock === 'function'
            ? (fn) => repository.withWorkerAdvisoryLock(jobName, fn)
            : async (fn) => ({ acquired: true, result: await fn() });

        const locked = await lockRunner(jobFn);
        stat.lastRunAt = formatUtcPlus7Iso(new Date());
        if (!locked.acquired) {
          stat.skippedLocked += 1;
          if (logger) logger.info('worker_job_skipped_lock_held', { jobName });
          return { jobName, ok: true, skippedLocked: true, result: null };
        }
        stat.runs += 1;
        stat.lastError = null;
        if (metrics && typeof metrics.increment === 'function') {
          metrics.increment('workerJobRunsTotal');
        }
        if (logger) {
          logger.info('worker_job_completed', { jobName, attempt, result: locked.result });
        }
        return { jobName, ok: true, skippedLocked: false, result: locked.result };
      } catch (err) {
        lastErr = err;
        if (logger) {
          logger.warn('worker_job_attempt_failed', {
            jobName,
            attempt,
            maxAttempts: maxRetriesPerJob + 1,
            errorCode: err && err.code ? err.code : 'WORKER_JOB_ERROR',
          });
        }
      }
    }

    stat.errors += 1;
    stat.lastRunAt = formatUtcPlus7Iso(new Date());
    stat.lastError = lastErr ? lastErr.code || lastErr.message || 'WORKER_JOB_ERROR' : 'WORKER_JOB_ERROR';
    if (metrics && typeof metrics.increment === 'function') {
      metrics.increment('workerJobErrorsTotal');
    }
    if (logger) {
      logger.error('worker_job_failed', { jobName, error: lastErr });
    }
    return { jobName, ok: false, skippedLocked: false, error: stat.lastError };
  }

  async function runCycle({ nowMs = Date.now(), correlationId = null, forcePersistHeartbeat = false } = {}) {
    const nowIso = formatUtcPlus7Iso(new Date(nowMs));
    const results = {};

    results.outbox_drain = await executeLockedJob('outbox_drain', async () => {
      const processed = await outboxWorkerService.drainPending({ maxEvents: 50 });
      return { processedCount: processed.length };
    });

    results.payos_expiry = await executeLockedJob('payos_expiry', async () => {
      return checkoutAndOrderService.expireOverduePayOsOrders({ nowMs, correlationId });
    });

    results.upload_ttl = await executeLockedJob('upload_ttl', async () => {
      return previewStudioService.purgeExpiredUploads({
        nowIso,
        actor: { id: null, role: 'SYSTEM_WORKER' },
        correlationId,
      });
    });

    results.session_cleanup = await executeLockedJob('session_cleanup', async () => {
      if (typeof repository.deleteExpiredSessions !== 'function') {
        return { deletedCount: 0 };
      }
      const res = await repository.deleteExpiredSessions(nowIso);
      if (res.deletedCount > 0) {
        await repository.appendAuditLog({
          actorUserId: null,
          actorRole: 'SYSTEM_WORKER',
          action: 'EXPIRED_SESSIONS_CLEANED',
          entityType: 'SESSION',
          entityId: 'TTL_SWEEP',
          correlationId,
          metadata: { deletedCount: res.deletedCount, cutoffIso: nowIso },
        });
      }
      return res;
    });

    if (!gmailSyncService || !gmailSyncService.enabled) {
      results.gmail_sync = {
        jobName: 'gmail_sync',
        ok: true,
        skippedLocked: false,
        result: { skippedDisabled: true, processedCount: 0, matchedCount: 0 },
      };
    } else {
      results.gmail_sync = await executeLockedJob('gmail_sync', async () => {
        return gmailSyncService.syncOnce({ correlationId, nowMs });
      });
    }

    const cycleDoneMs = Date.now();
    const epochSec = Math.floor(cycleDoneMs / 1000);
    if (metrics && typeof metrics.setGauge === 'function') {
      metrics.setGauge('workerLastHeartbeatEpochSec', epochSec);
    }

    // Zero-DDL persistent worker heartbeat via audit_logs so separate serverless Web instances
    // can report real CLI/daemon worker liveness without introducing a new table.
    const shouldPersist =
      forcePersistHeartbeat ||
      cycleDoneMs - lastPersistedHeartbeatMs >= Math.max(0, Number(persistHeartbeatIntervalMs) || 60000);
    if (shouldPersist && repository && typeof repository.appendAuditLog === 'function') {
      try {
        const allOk = Object.values(results).every((j) => j && j.ok === true);
        await repository.appendAuditLog({
          actorUserId: null,
          actorRole: 'SYSTEM_WORKER',
          action: 'WORKER_CYCLE_HEARTBEAT',
          entityType: 'WORKER',
          entityId: 'HEARTBEAT',
          correlationId,
          metadata: {
            epochSec,
            allOk,
            jobs: Object.fromEntries(
              Object.entries(results).map(([k, v]) => [k, Boolean(v && v.ok)])
            ),
          },
        });
        lastPersistedHeartbeatMs = cycleDoneMs;
      } catch (err) {
        if (logger) {
          logger.warn('worker_heartbeat_persist_failed', {
            correlationId,
            errorCode: (err && err.code) || 'HEARTBEAT_PERSIST_ERROR',
          });
        }
      }
    }

    return results;
  }

  function start() {
    if (running) return;
    running = true;
    const safeInterval = Math.max(1000, Number(intervalMs) || 30000);
    const tick = () => {
      if (!running || activeCyclePromise) return;
      activeCyclePromise = runCycle()
        .catch((err) => {
          if (logger) logger.error('worker_cycle_unexpected_error', { error: err });
        })
        .finally(() => {
          activeCyclePromise = null;
        });
    };
    timer = setInterval(tick, safeInterval);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    if (logger) logger.info('background_worker_started', { intervalMs: safeInterval });
  }

  async function stop() {
    running = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (activeCyclePromise) {
      await activeCyclePromise;
    }
    if (logger) logger.info('background_worker_stopped', {});
  }

  function getStats() {
    return Object.freeze({
      running,
      jobs: Object.freeze({
        outbox_drain: Object.freeze({ ...jobStats.outbox_drain }),
        payos_expiry: Object.freeze({ ...jobStats.payos_expiry }),
        upload_ttl: Object.freeze({ ...jobStats.upload_ttl }),
        session_cleanup: Object.freeze({ ...jobStats.session_cleanup }),
        gmail_sync: Object.freeze({ ...jobStats.gmail_sync }),
      }),
    });
  }

  return Object.freeze({
    runCycle,
    start,
    stop,
    getStats,
  });
}

module.exports = Object.freeze({
  createBackgroundWorker,
});
