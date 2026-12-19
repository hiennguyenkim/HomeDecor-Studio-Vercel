'use strict';

function createRateLimitMiddleware({
  enabled = true,
  windowMs = 60_000,
  maxRequests = 60,
  keyPrefix = 'global',
  metrics = null,
} = {}) {
  const buckets = new Map();

  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) buckets.delete(key);
      else buckets.set(key, fresh);
    }
  }, Math.max(10_000, windowMs));
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  return function rateLimitMiddleware(req, res, next) {
    if (!enabled) return next();

    const now = Date.now();
    const cutoff = now - windowMs;
    const clientIp = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const key = `${keyPrefix}:${clientIp}`;

    const timestamps = (buckets.get(key) || []).filter((t) => t > cutoff);
    if (timestamps.length >= maxRequests) {
      if (metrics) metrics.increment('rateLimitRejectedTotal');
      const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: 'RATE_LIMIT_EXCEEDED',
        message: 'Quá nhiều yêu cầu trong thời gian ngắn. Vui lòng thử lại sau.',
        retryAfterSeconds: retryAfterSec,
        correlationId: req.correlationId || null,
      });
    }

    timestamps.push(now);
    buckets.set(key, timestamps);
    return next();
  };
}

module.exports = Object.freeze({
  createRateLimitMiddleware,
});
