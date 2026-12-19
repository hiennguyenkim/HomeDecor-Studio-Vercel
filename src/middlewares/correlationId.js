'use strict';

const crypto = require('node:crypto');

const CORRELATION_ID_HEADER = 'x-request-id';
const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuidV4(value) {
  return typeof value === 'string' && UUID_V4_REGEX.test(value.trim());
}

/**
 * Verifies the direct socket peer belongs to an explicitly configured proxy allowlist
 * (rejecting false, boolean true, and blind numeric hop counts).
 */
function isPeerTrustedProxy(req) {
  if (!req || !req.app || typeof req.app.get !== 'function') {
    return false;
  }

  const trustProxySetting = req.app.get('trust proxy');
  const hasExplicitAllowlist =
    typeof trustProxySetting === 'string' ||
    (Array.isArray(trustProxySetting) && trustProxySetting.length > 0);
  if (!hasExplicitAllowlist) {
    return false;
  }

  const trustProxyFn = req.app.get('trust proxy fn');
  const remoteAddress = req.socket && typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : '';
  if (typeof trustProxyFn !== 'function' || !remoteAddress) {
    return false;
  }

  try {
    return Boolean(trustProxyFn(remoteAddress, 0));
  } catch (_) {
    return false;
  }
}

/**
 * S02-R1 / Condition A:
 * Generates an internal UUIDv4 by default and ignores untrusted client X-Request-Id headers.
 * Upstream X-Request-Id is accepted ONLY when:
 * 1) Dedicated opt-in trustUpstreamRequestId === true (default false),
 * 2) Peer connection comes through an explicitly allowlisted non-bypassable reverse proxy
 *    that strips/overwrites client headers (isTrustedProxyPeer === true), AND
 * 3) Header value matches strict opaque UUIDv4 format.
 */
function resolveCorrelationId(rawHeader, options = {}) {
  const { trustUpstreamRequestId = false, isTrustedProxyPeer = false } = options;

  if (trustUpstreamRequestId === true && isTrustedProxyPeer === true && isUuidV4(rawHeader)) {
    return rawHeader.trim().toLowerCase();
  }

  return crypto.randomUUID();
}

function createCorrelationIdMiddleware(logger, options = {}) {
  const trustUpstreamRequestId = options && options.trustUpstreamRequestId === true;

  return function correlationIdMiddleware(req, res, next) {
    const isTrustedProxyPeer = trustUpstreamRequestId ? isPeerTrustedProxy(req) : false;
    const correlationId = resolveCorrelationId(req.get(CORRELATION_ID_HEADER), {
      trustUpstreamRequestId,
      isTrustedProxyPeer,
    });
    req.correlationId = correlationId;
    res.locals.correlationId = correlationId;
    res.setHeader('X-Request-Id', correlationId);
    req.log = logger.child({ correlationId });
    next();
  };
}

module.exports = Object.freeze({
  CORRELATION_ID_HEADER,
  UUID_V4_REGEX,
  isUuidV4,
  isPeerTrustedProxy,
  resolveCorrelationId,
  createCorrelationIdMiddleware,
});
