'use strict';

const { verifyRuntimeTimezoneUtcPlus7, formatUtcPlus7Iso } = require('../config/timezone');
const { toPublicReadinessStatus } = require('../services/mysqlReadinessService');
const { constantTimeStringEqual } = require('../infra/cryptoSecurity');

function createHealthController({ config, mysqlReadinessService, runtimeState, metrics, repository }) {
  function getLiveness(req, res) {
    const timestamp = formatUtcPlus7Iso(new Date());
    if (runtimeState.shuttingDown) {
      return res.status(503).json({
        status: 'SHUTTING_DOWN',
        alive: false,
        service: config.appName,
        correlationId: req.correlationId,
        timestamp,
      });
    }

    return res.status(200).json({
      status: 'ALIVE',
      alive: true,
      service: config.appName,
      uptimeSeconds: Number(process.uptime().toFixed(2)),
      correlationId: req.correlationId,
      timestamp,
    });
  }

  async function getReadiness(req, res, next) {
    try {
      const timestamp = formatUtcPlus7Iso(new Date());
      if (runtimeState.shuttingDown) {
        return res.status(503).json({
          status: 'NOT_READY',
          ready: false,
          reason: 'SERVER_SHUTTING_DOWN',
          service: config.appName,
          correlationId: req.correlationId,
          checks: {
            runtimeTimezone: { status: 'SKIPPED', ready: false },
          storage: {
            driver: config.storage.driver,
            dialect: config.db.enabled ? config.db.dialect : null,
            compatibility:
              config.db.enabled && config.db.dialect === 'tidb' ? 'MYSQL_8_COMPATIBLE' : null,
            status: 'SHUTTING_DOWN',
            ready: false,
          },
          mysql: {
            scope: 'connection',
            dialect: config.db.enabled ? config.db.dialect : null,
            status: 'SHUTTING_DOWN',
            ready: false,
            reason: 'SERVER_SHUTTING_DOWN',
          },
          },
          timestamp,
        });
      }

      let tzCheck;
      try {
        verifyRuntimeTimezoneUtcPlus7();
        tzCheck = { status: 'UP', ready: true };
      } catch (err) {
        tzCheck = { status: 'DOWN', ready: false, reason: err.code || 'TIMEZONE_DRIFT_DETECTED' };
      }

      let mysqlPublic;
      let storageReady;
      if (config.db.enabled) {
        const mysqlResult = await mysqlReadinessService.checkReadiness(req.correlationId);
        mysqlPublic = toPublicReadinessStatus(mysqlResult);
        storageReady = mysqlPublic.ready;
      } else {
        mysqlPublic = {
          scope: 'connection',
          status: 'DISABLED',
          ready: false,
          reason: 'MYSQL_DISABLED_BY_CONFIG',
        };
        // In isolated memory-adapter mode, readiness explicitly reports the memory adapter tag (never fakes MySQL UP)
        storageReady = config.storage.driver === 'memory';
      }

      const dialect = config.db.enabled ? config.db.dialect : null;
      const compatibility =
        config.db.enabled && config.db.dialect === 'tidb' ? 'MYSQL_8_COMPATIBLE' : null;
      const ready = Boolean(tzCheck.ready && storageReady);
      return res.status(ready ? 200 : 503).json({
        status: ready ? 'READY' : 'NOT_READY',
        ready,
        service: config.appName,
        correlationId: req.correlationId,
        checks: {
          runtimeTimezone: tzCheck,
          storage: {
            driver: config.storage.driver,
            dialect,
            compatibility,
            qualificationTag: repository.qualificationTag,
            ready: storageReady,
          },
          mysql: {
            ...mysqlPublic,
            dialect,
          },
        },
        timestamp,
      });
    } catch (err) {
      return next(err);
    }
  }

  async function readPersistentWorkerHeartbeatEpochSec() {
    if (!repository || typeof repository.listAuditLogsFiltered !== 'function') {
      return 0;
    }
    try {
      const rows = await repository.listAuditLogsFiltered({
        action: 'WORKER_CYCLE_HEARTBEAT',
        entityType: 'WORKER',
        entityId: 'HEARTBEAT',
        limit: 1,
      });
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      const latest = rows[0];
      const metaEpoch = latest && latest.metadata && Number(latest.metadata.epochSec);
      if (Number.isFinite(metaEpoch) && metaEpoch > 0) return Math.floor(metaEpoch);
      if (latest && latest.createdAt) {
        const parsedMs = Date.parse(latest.createdAt);
        if (Number.isFinite(parsedMs) && parsedMs > 0) return Math.floor(parsedMs / 1000);
      }
      return 0;
    } catch (_) {
      return 0;
    }
  }

  async function getMetrics(req, res) {
    const isAdmin = req.user && req.user.role === 'ADMIN';
    const tokenHeader = req.get('x-metrics-token') || '';
    const tokenOk =
      Boolean(config.server.metricsToken) &&
      constantTimeStringEqual(tokenHeader, config.server.metricsToken);

    if (!isAdmin && !tokenOk) {
      return res.status(403).json({
        error: 'FORBIDDEN_METRICS_ACCESS',
        message: 'Metrics endpoint requires ADMIN session or valid X-Metrics-Token',
        correlationId: req.correlationId,
      });
    }

    const snap = metrics.snapshot();
    const inMemoryHeartbeatEpochSec = (snap.gauges && Number(snap.gauges.workerLastHeartbeatEpochSec)) || 0;
    const persistentHeartbeatEpochSec = await readPersistentWorkerHeartbeatEpochSec();
    const effectiveHeartbeatEpochSec = Math.max(inMemoryHeartbeatEpochSec, persistentHeartbeatEpochSec);
    const nowEpochSec = Math.floor(Date.now() / 1000);
    const workerHeartbeatAgeSeconds =
      effectiveHeartbeatEpochSec > 0 ? Math.max(0, nowEpochSec - effectiveHeartbeatEpochSec) : null;
    const mergedSnap = {
      ...snap,
      gauges: {
        ...(snap.gauges || {}),
        workerLastHeartbeatEpochSec: effectiveHeartbeatEpochSec,
        workerLastHeartbeatPersistentEpochSec: persistentHeartbeatEpochSec,
      },
    };
    const readinessQuarantinedDestroyFailures =
      mysqlReadinessService && typeof mysqlReadinessService.getQuarantinedDestroyFailureCount === 'function'
        ? mysqlReadinessService.getQuarantinedDestroyFailureCount()
        : 0;
    const readinessActiveLifecycles =
      mysqlReadinessService && typeof mysqlReadinessService.getActiveLifecycleCount === 'function'
        ? mysqlReadinessService.getActiveLifecycleCount()
        : 0;

    const wantsPrometheus =
      String(req.query && req.query.format ? req.query.format : '').toLowerCase() === 'prometheus' ||
      String(req.get('accept') || '').includes('text/plain');

    if (wantsPrometheus) {
      const c = mergedSnap.counters;
      const lines = [
        '# HELP hds_http_requests_total Total HTTP requests processed',
        '# TYPE hds_http_requests_total counter',
        `hds_http_requests_total ${c.httpRequestsTotal}`,
        `hds_http_4xx_total ${c.http4xxTotal}`,
        `hds_http_5xx_total ${c.http5xxTotal}`,
        `hds_rate_limit_rejected_total ${c.rateLimitRejectedTotal}`,
        `hds_csrf_rejected_total ${c.csrfRejectedTotal}`,
        `hds_checkout_success_total ${c.checkoutSuccessTotal}`,
        `hds_checkout_idempotent_replay_total ${c.checkoutIdempotentReplayTotal}`,
        `hds_checkout_oversell_blocked_total ${c.checkoutOversellBlockedTotal}`,
        `hds_webhook_accepted_total ${c.webhookAcceptedTotal}`,
        `hds_webhook_duplicate_total ${c.webhookDuplicateTotal}`,
        `hds_webhook_signature_rejected_total ${c.webhookSignatureRejectedTotal}`,
        `hds_outbox_published_total ${c.outboxPublishedTotal}`,
        `hds_outbox_dead_letter_total ${c.outboxDeadLetterTotal}`,
        '# HELP hds_worker_job_runs_total Total background worker job executions succeeded',
        '# TYPE hds_worker_job_runs_total counter',
        `hds_worker_job_runs_total ${c.workerJobRunsTotal}`,
        '# HELP hds_worker_job_errors_total Total background worker job executions failed',
        '# TYPE hds_worker_job_errors_total counter',
        `hds_worker_job_errors_total ${c.workerJobErrorsTotal}`,
        '# HELP hds_bank_notif_untrusted_total Bank/Gmail notifications rejected for untrusted source',
        '# TYPE hds_bank_notif_untrusted_total counter',
        `hds_bank_notif_untrusted_total ${c.bankNotifUntrustedTotal || 0}`,
        '# HELP hds_bank_notif_amount_mismatch_total Bank/Gmail notifications flagged for amount mismatch',
        '# TYPE hds_bank_notif_amount_mismatch_total counter',
        `hds_bank_notif_amount_mismatch_total ${c.bankNotifAmountMismatchTotal || 0}`,
        '# HELP hds_bank_notif_duplicate_total Bank/Gmail duplicate source or transaction notifications',
        '# TYPE hds_bank_notif_duplicate_total counter',
        `hds_bank_notif_duplicate_total ${c.bankNotifDuplicateTotal || 0}`,
        '# HELP hds_db_pool_acquire_timeout_total Database pool acquire timeout events',
        '# TYPE hds_db_pool_acquire_timeout_total counter',
        `hds_db_pool_acquire_timeout_total ${c.dbPoolAcquireTimeoutTotal || 0}`,
        '# HELP hds_worker_last_heartbeat_epoch_sec Unix epoch seconds of last completed background worker cycle',
        '# TYPE hds_worker_last_heartbeat_epoch_sec gauge',
        `hds_worker_last_heartbeat_epoch_sec ${effectiveHeartbeatEpochSec}`,
        '# HELP hds_readiness_quarantined_destroy_failures_total SA Gate 0 operational monitor for forceDestroy failures',
        '# TYPE hds_readiness_quarantined_destroy_failures_total counter',
        `hds_readiness_quarantined_destroy_failures_total ${readinessQuarantinedDestroyFailures}`,
        `hds_readiness_active_lifecycles ${readinessActiveLifecycles}`,
        `hds_http_latency_p95_ms ${mergedSnap.httpLatencyMs.p95}`,
        `hds_uptime_seconds ${mergedSnap.uptimeSeconds}`,
      ];
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      return res.status(200).send(`${lines.join('\n')}\n`);
    }

    return res.status(200).json({
      service: config.appName,
      timestamp: formatUtcPlus7Iso(new Date()),
      storageDriver: config.storage.driver,
      storageQualification: repository.qualificationTag,
      payosMode: config.payments.payosMode,
      capabilities: {
        rateLimitStore: config.server.rateLimitStore,
        rateLimitKeyNamespace: config.server.rateLimitKeyNamespace,
        privateRoomUploadEnabled: Boolean(config.features && config.features.privateRoomUpload),
        privateUploadStorageDriver: config.server.privateUploadStorageDriver,
        bankTransferQrEnabled: Boolean(config.features && config.features.bankTransferQr),
        bankQrSimulationEnabled: Boolean(config.features && config.features.bankQrSimulationEnabled),
        payosLiveEnabled: Boolean(config.payments && config.payments.payosLiveEnabled),
        aiVisionEnabled: false,
      },
      operationalHealth: {
        readinessQuarantinedDestroyFailures,
        readinessActiveLifecycles,
        workerHeartbeatEpochSec: effectiveHeartbeatEpochSec,
        workerHeartbeatPersistentEpochSec: persistentHeartbeatEpochSec,
        workerHeartbeatAgeSeconds,
      },
      metrics: mergedSnap,
    });
  }

  return Object.freeze({
    getLiveness,
    getReadiness,
    getMetrics,
  });
}

module.exports = Object.freeze({
  createHealthController,
});
