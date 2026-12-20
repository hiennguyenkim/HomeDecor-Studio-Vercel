'use strict';

const { verifyRuntimeTimezoneUtcPlus7 } = require('./config/timezone');
const { loadConfig, sanitizeConfigForLog } = require('./config/env');
const { createLogger } = require('./services/logger');
const { createMetricsRegistry } = require('./infra/metricsRegistry');
const { createRepository } = require('./repositories');
const { createCartService } = require('./services/cartService');
const { createPaymentGatewayService } = require('./services/paymentGatewayService');
const { createCheckoutAndOrderService } = require('./services/checkoutAndOrderService');
const { createOutboxWorkerService } = require('./services/outboxWorkerService');
const { createPreviewStudioService } = require('./services/previewStudioService');
const { createBackgroundWorker } = require('./workers/backgroundWorker');

function createWorkerRuntime(options = {}) {
  const { env = process.env, intervalMs = 30000 } = options;
  verifyRuntimeTimezoneUtcPlus7();
  const config = loadConfig(env);
  const logger = createLogger({
    service: `${config.appName}-worker`,
    level: config.logging.level,
    nodeEnv: config.nodeEnv,
  });
  const metrics = createMetricsRegistry();
  const repository = createRepository({ config, seedDefaultAccounts: false });
  const cartService = createCartService({ repository, config });
  const paymentGatewayService = createPaymentGatewayService({ repository, config, logger, metrics });
  const checkoutAndOrderService = createCheckoutAndOrderService({
    repository,
    cartService,
    paymentGatewayService,
    config,
    logger,
    metrics,
  });
  const outboxWorkerService = createOutboxWorkerService({ repository, logger, metrics });
  const previewStudioService = createPreviewStudioService({ repository, cartService, config, logger });
  const worker = createBackgroundWorker({
    repository,
    outboxWorkerService,
    checkoutAndOrderService,
    previewStudioService,
    logger,
    metrics,
    intervalMs,
  });

  async function shutdown(signal = 'SIGTERM') {
    logger.info('worker_shutdown_initiated', { signal });
    await worker.stop();
    if (repository && typeof repository.close === 'function') {
      await repository.close();
    }
    logger.info('worker_shutdown_completed', { signal });
  }

  return Object.freeze({ config, logger, metrics, repository, worker, shutdown });
}

if (require.main === module) {
  const runOnce = process.argv.includes('--once');
  const rt = createWorkerRuntime();
  rt.logger.info('worker_bootstrapped', { config: sanitizeConfigForLog(rt.config), runOnce });

  if (runOnce) {
    rt.worker
      .runCycle({ forcePersistHeartbeat: true })
      .then(async (res) => {
        const allOk = Object.values(res || {}).every((j) => j && j.ok === true);
        rt.logger.info('worker_once_completed', { summary: res, allOk });
        await rt.shutdown('ONCE_DONE');
        // DEF-07: Non-zero exit code when any scheduled job fails in --once mode
        process.exit(allOk ? 0 : 1);
      })
      .catch(async (err) => {
        rt.logger.error('worker_once_failed', { error: err });
        await rt.shutdown('ONCE_ERROR');
        process.exit(1);
      });
  } else {
    rt.worker.start();
    let shuttingDown = false;
    const onSignal = (sig) => {
      if (shuttingDown) return;
      shuttingDown = true;
      rt.shutdown(sig)
        .then(() => process.exit(0))
        .catch(() => process.exit(1));
    };
    process.on('SIGINT', () => onSignal('SIGINT'));
    process.on('SIGTERM', () => onSignal('SIGTERM'));
  }
}

module.exports = Object.freeze({ createWorkerRuntime });
