'use strict';

const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9:_-]{1,46}[a-z0-9]$/;

function normalizeKeyNamespace(ns) {
  const value = String(ns || 'hds:rl').trim();
  if (!NAMESPACE_PATTERN.test(value)) {
    throw Object.assign(
      new Error('Invalid rate-limit keyNamespace (expected 3-48 lowercase chars [a-z0-9:_-])'),
      { code: 'INVALID_RATE_LIMIT_NAMESPACE' }
    );
  }
  return value;
}

function createMemoryRateLimitStore({ windowMs = 60_000, keyNamespace = 'hds:rl' } = {}) {
  const prefix = normalizeKeyNamespace(keyNamespace);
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

  return Object.freeze({
    name: 'memory',
    keyNamespace: prefix,
    async incrementAndCheck({ key, windowMs: reqWindowMs = windowMs, maxRequests, nowMs = Date.now() }) {
      const namespacedKey = `${prefix}:${key}`;
      const cutoff = nowMs - reqWindowMs;
      const timestamps = (buckets.get(namespacedKey) || []).filter((t) => t > cutoff);
      if (timestamps.length >= maxRequests) {
        const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + reqWindowMs - nowMs) / 1000));
        return { allowed: false, count: timestamps.length, retryAfterSec, unavailable: false };
      }
      timestamps.push(nowMs);
      buckets.set(namespacedKey, timestamps);
      return { allowed: true, count: timestamps.length, retryAfterSec: 0, unavailable: false };
    },
  });
}

/**
 * Shared multi-instance Rate Limit store backed by Upstash Redis REST pipeline.
 * Zero extra npm dependencies; fails closed by default if Redis is unreachable so
 * multi-instance auth/checkout routes cannot silently bypass rate limits.
 */
function createUpstashRedisRateLimitStore({
  restUrl,
  restToken,
  fetchImpl = global.fetch,
  timeoutMs = 2500,
  failClosed = true,
  keyNamespace = 'hds:rl',
}) {
  if (!restUrl || !restToken) {
    throw Object.assign(new Error('Upstash Redis REST URL and token are required (values redacted)'), {
      code: 'REDIS_RATE_LIMIT_CONFIG_MISSING',
    });
  }
  const safeNamespace = normalizeKeyNamespace(keyNamespace);
  const baseUrl = String(restUrl).replace(/\/+$/, '');

  async function incrementAndCheck({ key, windowMs, maxRequests }) {
    const redisKey = `${safeNamespace}:${key}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetchImpl(`${baseUrl}/pipeline`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${restToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify([
          ['INCR', redisKey],
          ['PEXPIRE', redisKey, String(windowMs), 'NX'],
          ['PTTL', redisKey],
        ]),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Redis REST HTTP ${res.status}`);
      }
      const results = await res.json();
      if (!Array.isArray(results) || results.length < 3 || results[0].error) {
        throw new Error('Redis REST pipeline returned unexpected payload');
      }
      const count = Number(results[0].result);
      const ttlMs = Number(results[2].result);
      if (!Number.isFinite(count) || count < 1) {
        throw new Error('Redis REST INCR returned invalid counter');
      }
      const retryAfterSec =
        ttlMs > 0 ? Math.max(1, Math.ceil(ttlMs / 1000)) : Math.max(1, Math.ceil(windowMs / 1000));
      return {
        allowed: count <= maxRequests,
        count,
        retryAfterSec: count <= maxRequests ? 0 : retryAfterSec,
        unavailable: false,
      };
    } catch (_) {
      if (failClosed) {
        return { allowed: false, count: -1, retryAfterSec: 15, unavailable: true };
      }
      return { allowed: true, count: -1, retryAfterSec: 0, unavailable: true };
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    name: 'upstash_redis',
    keyNamespace: safeNamespace,
    incrementAndCheck,
  });
}

module.exports = Object.freeze({
  normalizeKeyNamespace,
  createMemoryRateLimitStore,
  createUpstashRedisRateLimitStore,
});
