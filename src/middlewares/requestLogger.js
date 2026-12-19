'use strict';

/**
 * S02: Never log raw URLs, raw query strings, or raw path parameter values.
 * Resolves only controlled Express route templates or fixed classifications.
 */
function resolveSafeRouteLabel(req, res) {
  if (req && req.route && typeof req.route.path === 'string') {
    const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
    const combined = `${base}${req.route.path}`.replace(/\/{2,}/g, '/');
    return combined || '/';
  }
  if (res && res.locals && res.locals.isStaticAsset === true) {
    return 'STATIC_ASSET';
  }
  return 'UNMATCHED_ROUTE';
}

function createRequestLoggerMiddleware() {
  return function requestLoggerMiddleware(req, res, next) {
    const startNs = process.hrtime.bigint();

    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      const log = req.log;
      if (!log) return;

      const statusCode = res.statusCode;
      const logLevel = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
      const rawUrl = req.originalUrl || req.url || '';

      log[logLevel]('http_request_completed', {
        method: req.method,
        route: resolveSafeRouteLabel(req, res),
        hasQuery: rawUrl.includes('?'),
        statusCode,
        durationMs: Number(durationMs.toFixed(2)),
      });
    });

    next();
  };
}

module.exports = Object.freeze({
  resolveSafeRouteLabel,
  createRequestLoggerMiddleware,
});
