'use strict';

const { createMemoryRateLimitStore } = require('../infra/distributedRateLimitStore');

function createRateLimitMiddleware({
  enabled = true,
  windowMs = 60_000,
  maxRequests = 60,
  keyPrefix = 'global',
  metrics = null,
  store = null,
} = {}) {
  const activeStore = store || createMemoryRateLimitStore({ windowMs });

  return function rateLimitMiddleware(req, res, next) {
    if (!enabled) return next();

    const now = Date.now();
    const clientIp = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const key = `${keyPrefix}:${clientIp}`;

    Promise.resolve(activeStore.incrementAndCheck({ key, windowMs, maxRequests, nowMs: now }))
      .then((verdict) => {
        if (verdict && verdict.allowed) {
          return next();
        }
        const retryAfterSec = Math.max(1, Number(verdict && verdict.retryAfterSec) || 15);
        res.setHeader('Retry-After', String(retryAfterSec));
        if (verdict && verdict.unavailable) {
          if (metrics) metrics.increment('rateLimitRejectedTotal');
          return res.status(503).json({
            error: 'RATE_LIMIT_STORE_UNAVAILABLE',
            message: 'Hệ thống kiểm soát lưu lượng tạm thời gián đoạn. Vui lòng thử lại sau.',
            retryAfterSeconds: retryAfterSec,
            correlationId: req.correlationId || null,
          });
        }
        if (metrics) metrics.increment('rateLimitRejectedTotal');
        return res.status(429).json({
          error: 'RATE_LIMIT_EXCEEDED',
          message: 'Quá nhiều yêu cầu trong thời gian ngắn. Vui lòng thử lại sau.',
          retryAfterSeconds: retryAfterSec,
          correlationId: req.correlationId || null,
        });
      })
      .catch(next);
  };
}

module.exports = Object.freeze({
  createRateLimitMiddleware,
});
