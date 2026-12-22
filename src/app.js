'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const { createCorrelationIdMiddleware } = require('./middlewares/correlationId');
const { createRequestLoggerMiddleware } = require('./middlewares/requestLogger');
const { createSessionMiddleware } = require('./middlewares/sessionMiddleware');
const { createCsrfMiddleware } = require('./middlewares/csrfMiddleware');
const { notFoundHandler, createErrorHandler } = require('./middlewares/errorHandler');
const { createHealthController } = require('./controllers/healthController');
const { createApiController } = require('./controllers/apiController');
const { createWebController } = require('./controllers/webController');
const { createRouter } = require('./routes');
const { getProductImage } = require('./config/productImages');

function createApp({
  config,
  logger,
  metrics,
  repository,
  mysqlReadinessService,
  services,
  runtimeState,
  onBeforeErrorHandlers,
}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.server.trustProxy);
  app.set('views', path.join(__dirname, 'views'));
  app.set('view engine', 'ejs');

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          fontSrc: ["'self'"],
          imgSrc: ["'self'", 'data:'],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  app.use(
    createCorrelationIdMiddleware(logger, {
      trustUpstreamRequestId: config.server.trustUpstreamRequestId,
    })
  );
  app.use(createRequestLoggerMiddleware());

  // Record HTTP latency & status metrics cleanly on response finish
  app.use((req, res, next) => {
    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      if (metrics) {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        metrics.recordHttpRequest({ statusCode: res.statusCode, durationMs });
      }
    });
    next();
  });

  const staticRoot = path.join(__dirname, 'public');
  const assetVersionHash = crypto.createHash('sha256');
  for (const rel of ['css/fonts.css', 'css/studio.css', 'js/app.js', 'js/fusion.js', 'js/studio.js', 'js/studio3d.js']) {
    const abs = path.join(staticRoot, rel);
    if (fs.existsSync(abs)) {
      assetVersionHash.update(rel);
      assetVersionHash.update(fs.readFileSync(abs));
    }
  }
  const assetVersion = assetVersionHash.digest('hex').slice(0, 10);

  const staticMiddleware = express.static(staticRoot, { etag: true, maxAge: '1h' });
  const resolvedStaticRoot = path.resolve(staticRoot) + path.sep;
  app.use((req, res, next) => {
    const origEnd = res.end;
    res.end = function markStaticEnd(...args) {
      if (!req.route && res.statusCode < 400) {
        res.locals.isStaticAsset = true;
      }
      return origEnd.apply(this, args);
    };
    if ((req.method === 'GET' || req.method === 'HEAD') && req.query && req.query.v === assetVersion) {
      try {
        const relPath = decodeURIComponent(req.path || '').replace(/^\/+/, '');
        const absCandidate = path.resolve(staticRoot, relPath);
        if (absCandidate.startsWith(resolvedStaticRoot) && fs.existsSync(absCandidate) && fs.statSync(absCandidate).isFile()) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      } catch (_) {}
    }
    staticMiddleware(req, res, (err) => {
      res.end = origEnd;
      next(err);
    });
  });

  app.get('/favicon.ico', (_req, res) => {
    res.locals.isStaticAsset = true;
    res.set('Cache-Control', 'public, max-age=86400');
    return res.status(204).end();
  });

  // ADR-01: Serve pinned Fabric.js 7.4.0 bundle strictly from 'self' (CSP-compliant, zero CDN)
  const fabricDistPath = path.join(__dirname, '..', 'node_modules', 'fabric', 'dist', 'index.min.js');
  app.get('/vendor/fabric.min.js', (_req, res) => {
    res.locals.isStaticAsset = true;
    res.set('Cache-Control', 'public, max-age=86400');
    return res.sendFile(fabricDistPath);
  });

  // Self-hosted Three.js 0.188.0 ESM modules (strictly allowlisted, zero CDN, CSP script-src 'self')
  const threeRoot = path.join(__dirname, '..', 'node_modules', 'three');
  const threeVendorAllowlist = new Map([
    ['three.core.js', { file: path.join(threeRoot, 'build', 'three.core.js'), rewrite: false }],
    ['three.module.js', { file: path.join(threeRoot, 'build', 'three.module.js'), rewrite: false }],
    ['OrbitControls.js', { file: path.join(threeRoot, 'examples', 'jsm', 'controls', 'OrbitControls.js'), rewrite: true }],
    ['GLTFExporter.js', { file: path.join(threeRoot, 'examples', 'jsm', 'exporters', 'GLTFExporter.js'), rewrite: true }],
  ]);
  const threeRewrittenCache = new Map();
  app.get('/vendor/three/:file', (req, res) => {
    const entry = threeVendorAllowlist.get(String(req.params.file || ''));
    if (!entry) {
      return res.status(404).type('text/plain').send('Not Found');
    }
    res.locals.isStaticAsset = true;
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    if (entry.rewrite) {
      if (!threeRewrittenCache.has(req.params.file)) {
        const fsMod = require('node:fs');
        const code = fsMod.readFileSync(entry.file, 'utf8').replace(/from\s+['"]three['"]/g, "from './three.module.js'");
        threeRewrittenCache.set(req.params.file, code);
      }
      return res.send(threeRewrittenCache.get(req.params.file));
    }
    return res.sendFile(entry.file);
  });

  // Route-scoped JSON body parser: 8MB strictly for room image upload validation/storage (decoded image still capped at 5,000,000B),
  // 256KB default for all other routes. Preserves exact raw JSON body for PayOS HMAC-SHA256 webhook verification.
  const uploadJsonParser = express.json({ limit: config.server.uploadRequestBodyLimit });
  const productImgJsonParser = express.json({ limit: '512kb' });
  const defaultJsonParser = express.json({
    limit: config.server.requestBodyLimit,
    verify: (req, _res, buf) => {
      if (req.originalUrl && req.originalUrl.startsWith('/api/v1/webhooks/')) {
        req.rawBody = buf.toString('utf8');
      }
    },
  });
  app.use((req, res, next) => {
    const p = req.path || '';
    if (p === '/api/v1/studio/upload-validate' || p === '/api/v1/studio/rooms/upload') {
      return uploadJsonParser(req, res, next);
    }
    if (/^\/api\/v1\/admin\/products\/[^/]+\/image$/.test(p)) {
      return productImgJsonParser(req, res, next);
    }
    return defaultJsonParser(req, res, next);
  });
  app.use(express.urlencoded({ extended: false, limit: config.server.requestBodyLimit }));

  app.use((_req, res, next) => {
    res.locals.isProduction = config.nodeEnv === 'production';
    res.locals.cartCount = 0;
    res.locals.assetVersion = assetVersion;
    res.locals.bankTransferQrEnabled = Boolean(config.features && config.features.bankTransferQr);
    res.locals.googleOauthEnabled = Boolean(
      services.googleOAuthClient && services.googleOAuthClient.enabled
    );
    res.locals.shippingProviderLabel =
      (services.shippingCarrierAdapter && services.shippingCarrierAdapter.providerLabel) || 'DEMO_ZONE';
    res.locals.getProductImage = getProductImage;
    next();
  });

  app.use(async (req, res, next) => {
    if (
      req.method === 'GET' &&
      !req.path.startsWith('/api/') &&
      services.adminService &&
      typeof services.adminService.getProductImageOverridesMap === 'function'
    ) {
      try {
        const overridesMap = await services.adminService.getProductImageOverridesMap();
        res.locals.productImageOverrides = overridesMap;
        res.locals.getProductImage = (productOrKey, opts = {}) =>
          getProductImage(productOrKey, { ...opts, overridesMap });
      } catch (_) {}
    }
    next();
  });

  const sessionMiddleware = createSessionMiddleware({
    repository,
    config,
    resolveEffectiveRole: async (user) => {
      if (user && user.role === 'CUSTOMER' && services.fulfillmentService) {
        if (typeof services.fulfillmentService.resolveOperationalRole === 'function') {
          const opRole = await services.fulfillmentService.resolveOperationalRole(user.id);
          if (opRole) return opRole;
        } else if (
          typeof services.fulfillmentService.isShipperUserId === 'function' &&
          (await services.fulfillmentService.isShipperUserId(user.id))
        ) {
          return 'SHIPPER';
        }
      }
      return user ? user.role : 'CUSTOMER';
    },
  });
  const STATELESS_UTILITY_PATHS = new Set(['/health/live', '/health/ready', '/robots.txt', '/sitemap.xml']);
  app.use((req, res, next) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && STATELESS_UTILITY_PATHS.has(req.path)) {
      return next();
    }
    if (!res.locals.isStaticAsset && !res.getHeader('Cache-Control')) {
      res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.setHeader('Vary', 'Cookie');
    }
    return sessionMiddleware(req, res, next);
  });
  app.use(createCsrfMiddleware({ metrics }));

  const healthController = createHealthController({
    config,
    mysqlReadinessService,
    runtimeState,
    metrics,
    repository,
  });

  const apiController = createApiController({
    ...services,
    config,
  });

  const webController = createWebController({
    ...services,
    config,
  });

  app.use('/', createRouter({ healthController, apiController, webController, config, metrics }));

  if (typeof onBeforeErrorHandlers === 'function') {
    onBeforeErrorHandlers(app);
  }

  app.use(notFoundHandler);
  app.use(createErrorHandler({ logger, appName: config.appName, cartService: services.cartService }));

  return app;
}

module.exports = Object.freeze({
  createApp,
});
