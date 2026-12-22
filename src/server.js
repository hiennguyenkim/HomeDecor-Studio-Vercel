'use strict';

const { verifyRuntimeTimezoneUtcPlus7 } = require('./config/timezone');

const http = require('node:http');
const { loadConfig, sanitizeConfigForLog } = require('./config/env');
const { createLogger } = require('./services/logger');
const { createMetricsRegistry } = require('./infra/metricsRegistry');
const { createMySqlReadinessService } = require('./services/mysqlReadinessService');
const { createRepository } = require('./repositories');
const { createAuthService } = require('./services/authService');
const { createCatalogService } = require('./services/catalogService');
const { createCartService } = require('./services/cartService');
const { createPaymentGatewayService } = require('./services/paymentGatewayService');
const { createCheckoutAndOrderService } = require('./services/checkoutAndOrderService');
const { createOutboxWorkerService } = require('./services/outboxWorkerService');
const { createPreviewStudioService } = require('./services/previewStudioService');
const { createReconciliationService } = require('./services/reconciliationService');
const { createAdminService } = require('./services/adminService');
const { createFulfillmentService } = require('./services/fulfillmentService');
const { createCommerceExtrasService } = require('./services/commerceExtrasService');
const { createEmailDeliveryAdapter } = require('./infra/emailDeliveryAdapter');
const { createGoogleOAuthClient } = require('./infra/googleOAuthClient');
const { createShippingCarrierAdapter } = require('./infra/shippingCarrierAdapter');
const { createStreetSuggestAdapter } = require('./infra/streetSuggestAdapter');
const { createGmailSyncService } = require('./services/gmailSyncService');
const { createBackgroundWorker } = require('./workers/backgroundWorker');
const { createApp } = require('./app');

function createRuntime(options = {}) {
  const {
    env = process.env,
    logger: injectedLogger = null,
    repository: injectedRepository = null,
    createPoolFn,
    payosFetchFn = null,
    onBeforeErrorHandlers,
    stdout,
    stderr,
  } = options;

  const timezoneInfo = verifyRuntimeTimezoneUtcPlus7();
  const config = loadConfig(env);

  const logger =
    injectedLogger ||
    createLogger({
      service: config.appName,
      level: config.logging.level,
      nodeEnv: config.nodeEnv,
      stdout,
      stderr,
    });

  const metrics = createMetricsRegistry();

  const mysqlReadinessService = createMySqlReadinessService({
    dbConfig: config.db,
    logger,
    createPoolFn,
  });

  // DEF-06: Never seed default RC test accounts when NODE_ENV=production
  const repository =
    injectedRepository ||
    createRepository({
      config,
      seedDefaultAccounts: config.nodeEnv !== 'production',
    });

  const emailAdapter = createEmailDeliveryAdapter({
    provider: config.email ? config.email.provider : 'disabled',
    fromAddress: config.email ? config.email.fromAddress : '',
    resendApiKey: config.email ? config.email.resendApiKey : '',
    webhookUrl: config.email ? config.email.webhookUrl : '',
    webhookToken: config.email ? config.email.webhookToken : '',
    nodeEnv: config.nodeEnv,
    logger,
  });

  const googleOAuthClient = createGoogleOAuthClient({
    enabled: Boolean(config.oauth && config.oauth.googleEnabled),
    clientId: (config.oauth && config.oauth.googleClientId) || '',
    clientSecret: (config.oauth && config.oauth.googleClientSecret) || '',
    redirectUri: (config.oauth && config.oauth.googleRedirectUri) || '',
  });

  const shippingCarrierAdapter = createShippingCarrierAdapter({
    mode: (config.shipping && config.shipping.providerMode) || 'demo_zone',
    ghnApiToken: (config.shipping && config.shipping.ghnApiToken) || '',
    ghnShopId: (config.shipping && config.shipping.ghnShopId) || '',
    ghnFromDistrictId: (config.shipping && config.shipping.ghnFromDistrictId) || 1442,
    ghtkApiToken: (config.shipping && config.shipping.ghtkApiToken) || '',
    ghtkPickProvince: (config.shipping && config.shipping.ghtkPickProvince) || 'TP. Hồ Chí Minh',
    ghtkPickDistrict: (config.shipping && config.shipping.ghtkPickDistrict) || 'Quận 1',
    logger,
  });

  const streetSuggestAdapter = createStreetSuggestAdapter();

  const authService = createAuthService({ repository, logger, emailAdapter, config });
  const catalogService = createCatalogService({ repository });
  const cartService = createCartService({ repository, config });
  const paymentGatewayService = createPaymentGatewayService({
    repository,
    config,
    logger,
    metrics,
    payosFetchFn,
  });
  const commerceExtrasService = createCommerceExtrasService({
    repository,
    config,
    shippingCarrierAdapter,
  });
  const gmailSyncService = createGmailSyncService({
    repository,
    paymentGatewayService,
    config,
    logger,
  });
  const checkoutAndOrderService = createCheckoutAndOrderService({
    repository,
    cartService,
    paymentGatewayService,
    commerceExtrasService,
    config,
    logger,
    metrics,
  });
  const outboxWorkerService = createOutboxWorkerService({ repository, logger, metrics });
  const previewStudioService = createPreviewStudioService({ repository, cartService, config, logger });
  const reconciliationService = createReconciliationService({
    repository,
    config,
    paymentGatewayService,
  });
  const fulfillmentService = createFulfillmentService({
    repository,
    checkoutAndOrderService,
    logger,
  });
  const adminService = createAdminService({
    repository,
    catalogService,
    checkoutAndOrderService,
    outboxWorkerService,
    fulfillmentService,
  });
  const backgroundWorker = createBackgroundWorker({
    repository,
    outboxWorkerService,
    checkoutAndOrderService,
    previewStudioService,
    gmailSyncService,
    logger,
    metrics,
  });

  const services = Object.freeze({
    repository,
    authService,
    catalogService,
    cartService,
    paymentGatewayService,
    checkoutAndOrderService,
    outboxWorkerService,
    previewStudioService,
    reconciliationService,
    adminService,
    fulfillmentService,
    commerceExtrasService,
    emailAdapter,
    googleOAuthClient,
    shippingCarrierAdapter,
    streetSuggestAdapter,
    gmailSyncService,
    backgroundWorker,
  });

  const runtimeState = {
    started: false,
    shuttingDown: false,
  };

  const app = createApp({
    config,
    logger,
    metrics,
    repository,
    mysqlReadinessService,
    services,
    runtimeState,
    onBeforeErrorHandlers,
  });

  const server = http.createServer(app);
  let shutdownPromise = null;

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.server.port, config.server.host, () => {
        server.removeListener('error', reject);
        runtimeState.started = true;
        const address = server.address();
        const boundPort = address && typeof address === 'object' ? address.port : config.server.port;

        logger.info('server_started', {
          host: config.server.host,
          port: boundPort,
          timezone: timezoneInfo.tz,
          config: sanitizeConfigForLog(config),
        });

        resolve({
          host: config.server.host,
          port: boundPort,
          baseUrl: `http://${config.server.host}:${boundPort}`,
        });
      });
    });
  }

  function shutdown(signal = 'MANUAL') {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    runtimeState.shuttingDown = true;
    const startedAt = Date.now();
    logger.info('server_shutdown_initiated', { signal });

    shutdownPromise = new Promise((resolve, reject) => {
      const forceTimer = setTimeout(() => {
        const timeoutErr = new Error(`Graceful shutdown timed out after ${config.server.shutdownTimeoutMs}ms`);
        timeoutErr.code = 'SHUTDOWN_TIMEOUT';
        logger.error('server_shutdown_timeout', {
          signal,
          timeoutMs: config.server.shutdownTimeoutMs,
        });
        reject(timeoutErr);
      }, config.server.shutdownTimeoutMs);

      if (typeof forceTimer.unref === 'function') {
        forceTimer.unref();
      }

      const closeHttp = () =>
        new Promise((resClose, rejClose) => {
          if (!server.listening) return resClose();
          if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
          server.close((err) => (err ? rejClose(err) : resClose()));
        });

      Promise.resolve()
        .then(() => closeHttp())
        .then(() => mysqlReadinessService.close())
        .then(() => repository.close())
        .then(() => {
          clearTimeout(forceTimer);
          const durationMs = Date.now() - startedAt;
          logger.info('server_shutdown_completed', { signal, durationMs });
          resolve({ signal, durationMs });
        })
        .catch((err) => {
          clearTimeout(forceTimer);
          logger.error('server_shutdown_failed', { signal, error: err });
          reject(err);
        });
    });

    return shutdownPromise;
  }

  return Object.freeze({
    config,
    logger,
    metrics,
    repository,
    services,
    app,
    server,
    runtimeState,
    mysqlReadinessService,
    start,
    shutdown,
  });
}

function attachProcessSignalHandlers(runtime, { exitFn = process.exit } = {}) {
  const handleSignal = (signal) => {
    runtime
      .shutdown(signal)
      .then(() => exitFn(0))
      .catch(() => exitFn(1));
  };

  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));
}

if (require.main === module) {
  let runtime;
  try {
    runtime = createRuntime();
  } catch (err) {
    const bootstrapLogger = createLogger({
      service: process.env.APP_NAME || 'homedecor-studio-prod-rc',
      level: 'error',
      nodeEnv: process.env.NODE_ENV || 'development',
    });
    bootstrapLogger.error('bootstrap_failed', { error: err });
    process.exit(1);
  }

  attachProcessSignalHandlers(runtime);

  runtime.start().catch((err) => {
    runtime.logger.error('server_start_failed', { error: err });
    runtime
      .shutdown('START_FAILED')
      .finally(() => process.exit(1));
  });
}

module.exports = Object.freeze({
  createRuntime,
  attachProcessSignalHandlers,
});
