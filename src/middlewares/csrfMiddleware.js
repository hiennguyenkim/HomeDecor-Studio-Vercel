'use strict';

const { constantTimeStringEqual } = require('../infra/cryptoSecurity');
const { AppError } = require('./errorHandler');

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CSRF_EXEMPT_PREFIXES = ['/api/v1/webhooks/'];

function createCsrfMiddleware({ metrics = null } = {}) {
  return function csrfMiddleware(req, res, next) {
    if (SAFE_HTTP_METHODS.has(req.method)) {
      return next();
    }

    const reqPath = req.path || '';
    if (CSRF_EXEMPT_PREFIXES.some((prefix) => reqPath.startsWith(prefix))) {
      return next();
    }

    const expectedToken = req.session && req.session.csrfToken;
    const providedToken =
      req.get('x-csrf-token') ||
      (req.body && typeof req.body._csrf === 'string' ? req.body._csrf : '');

    if (!expectedToken || !providedToken || !constantTimeStringEqual(String(providedToken), String(expectedToken))) {
      if (metrics) metrics.increment('csrfRejectedTotal');
      return next(
        new AppError('Invalid or missing CSRF token', {
          statusCode: 403,
          code: 'CSRF_TOKEN_INVALID',
          publicMessage: 'Phiên bảo mật CSRF không hợp lệ hoặc đã hết hạn. Vui lòng tải lại trang.',
        })
      );
    }

    return next();
  };
}

module.exports = Object.freeze({
  createCsrfMiddleware,
});
