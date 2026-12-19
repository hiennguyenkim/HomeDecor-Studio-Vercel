'use strict';

/**
 * RC-03 Option B Transactional Outbox Worker:
 * - Atomic CAS claim bumping monotonic `fencingToken`.
 * - Delivers downstream `idempotencyKey` + `fencingToken` so external handlers remain idempotent.
 * - Commits PUBLISHED / retry / DEAD_LETTER strictly via fenced CAS (`expectedFencingToken`).
 */
function createOutboxWorkerService({ repository, dispatcher = null, logger = null, metrics = null }) {
  const deliveredKeys = new Set();

  const defaultDispatcher = async (event) => {
    // Downstream idempotency guard (RC-03: CAS on MySQL alone does not prevent duplicate external side effects)
    if (deliveredKeys.has(event.idempotencyKey)) {
      return { deduplicated: true };
    }
    deliveredKeys.add(event.idempotencyKey);
    return { deduplicated: false };
  };

  async function processOne({ workerId = 'worker-local-1', customDispatcher = null } = {}) {
    const claimed = await repository.claimNextPendingOutboxEvent(workerId);
    if (!claimed) return null;

    const dispatchFn = customDispatcher || dispatcher || defaultDispatcher;
    try {
      await dispatchFn(claimed);
      const res = await repository.markOutboxPublishedWithFence(claimed.id, claimed.fencingToken);
      if (res.affectedRows === 1 && metrics) {
        metrics.increment('outboxPublishedTotal');
      }
      return {
        processed: true,
        id: claimed.id,
        eventType: claimed.eventType,
        fencingToken: claimed.fencingToken,
        status: res.affectedRows === 1 ? 'PUBLISHED' : 'STALE_FENCE_IGNORED',
      };
    } catch (err) {
      const failRes = await repository.markOutboxFailureWithFence(
        claimed.id,
        claimed.fencingToken,
        err && err.message ? err.message : 'Outbox dispatch failure'
      );
      const nextStatus = failRes.event ? failRes.event.status : 'FAILED';
      if (nextStatus === 'DEAD_LETTER' && metrics) {
        metrics.increment('outboxDeadLetterTotal');
      }
      if (logger) {
        logger.warn('outbox_event_dispatch_failed', {
          outboxId: claimed.id,
          eventType: claimed.eventType,
          fencingToken: claimed.fencingToken,
          nextStatus,
        });
      }
      return {
        processed: true,
        id: claimed.id,
        eventType: claimed.eventType,
        fencingToken: claimed.fencingToken,
        status: nextStatus,
      };
    }
  }

  async function drainPending({ maxEvents = 50, workerId = 'worker-local-1', customDispatcher = null } = {}) {
    const results = [];
    for (let i = 0; i < maxEvents; i += 1) {
      const r = await processOne({ workerId, customDispatcher });
      if (!r) break;
      results.push(r);
    }
    return results;
  }

  async function replayDeadLetter(outboxId, { actor = { id: null, role: 'ADMIN' }, correlationId = null } = {}) {
    const replayed = await repository.replayDeadLetterOutboxEvent(Number(outboxId));
    if (!replayed) return null;
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: actor.role,
      action: 'OUTBOX_DLQ_REPLAYED',
      entityType: 'OUTBOX_EVENT',
      entityId: String(outboxId),
      correlationId,
      metadata: { eventType: replayed.eventType },
    });
    return replayed;
  }

  return Object.freeze({
    processOne,
    drainPending,
    replayDeadLetter,
  });
}

module.exports = Object.freeze({
  createOutboxWorkerService,
});
