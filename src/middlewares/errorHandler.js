'use strict';

const { resolveSafeRouteLabel } = require('./requestLogger');

class AppError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = options.statusCode || 500;
    this.code = options.code || 'INTERNAL_ERROR';
    // S06: Never expose custom internal details on 5xx responses
    this.publicMessage =
      this.statusCode >= 500 ? 'Internal server error' : options.publicMessage || message;
    this.isOperational =
      options.isOperational !== undefined ? Boolean(options.isOperational) : this.statusCode < 500;
  }
}

function prefersJson(req) {
  if (req.path.startsWith('/health') || req.path.startsWith('/api')) {
    return true;
  }
  const accept = req.get('accept') || '';
  if (accept.includes('application/json') && !accept.includes('text/html')) {
    return true;
  }
  return req.accepts(['html', 'json']) === 'json';
}

function notFoundHandler(req, res, next) {
  next(
    new AppError('Requested resource was not found', {
      statusCode: 404,
      code: 'NOT_FOUND',
      publicMessage: 'Resource not found',
      isOperational: true,
    })
  );
}

function createErrorHandler({ logger, appName, cartService = null }) {
  return async function errorHandler(err, req, res, next) {
    if (res.headersSent) {
      return next(err);
    }

    let statusCode = 500;
    let code = 'INTERNAL_ERROR';
    let publicMessage = 'Internal server error';

    if (err instanceof AppError) {
      statusCode = err.statusCode;
      code = err.code;
      // S06: Hard-enforce generic message for all 5xx errors regardless of caller input
      publicMessage = statusCode >= 500 ? 'Internal server error' : err.publicMessage;
    } else if (err && err.type === 'entity.parse.failed') {
      statusCode = 400;
      code = 'INVALID_JSON';
      publicMessage = 'Malformed JSON request body';
    } else if (err && err.type === 'entity.too.large') {
      statusCode = 413;
      code = 'PAYLOAD_TOO_LARGE';
      publicMessage = 'Request payload exceeds allowed limit';
    }

    const activeLogger = req.log || logger;
    if (activeLogger) {
      const logMethod = statusCode >= 500 ? 'error' : 'warn';
      // S02: Log only controlled route template / classifier, never raw URL or path params
      activeLogger[logMethod]('http_request_error', {
        correlationId: req.correlationId || null,
        method: req.method,
        route: resolveSafeRouteLabel(req, res),
        statusCode,
        code,
        error: err,
      });
    }

    const payload = {
      status: 'error',
      code,
      message: publicMessage,
      correlationId: req.correlationId || null,
    };

    if (prefersJson(req)) {
      return res.status(statusCode).json(payload);
    }

    let cartCount = typeof res.locals.cartCount === 'number' ? res.locals.cartCount : 0;
    if (req.user && cartService && typeof cartService.buildCartSummary === 'function') {
      try {
        const summary = await cartService.buildCartSummary(req.user.id);
        cartCount = summary.totalUnits || 0;
      } catch (_) {
        cartCount = 0;
      }
    }

    return res.status(statusCode).render('error', {
      appName,
      statusCode,
      code,
      message: publicMessage,
      correlationId: req.correlationId || 'N/A',
      cartCount,
    });
  };
}

module.exports = Object.freeze({
  AppError,
  notFoundHandler,
  createErrorHandler,
});
