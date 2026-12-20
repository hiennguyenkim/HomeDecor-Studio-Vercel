'use strict';

const crypto = require('node:crypto');
const { createGoogleJwksCache } = require('./gmailOidcAndApiClient');

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ALLOWED_GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const DEFAULT_CLOCK_SKEW_SEC = 60;
const DEFAULT_HTTP_TIMEOUT_MS = 8000;

function decodeBase64UrlJson(segment) {
  if (typeof segment !== 'string' || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch (_) {
    return null;
  }
}

function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const state = crypto.randomBytes(24).toString('base64url');
  const nonce = crypto.randomBytes(24).toString('base64url');
  return { codeVerifier, codeChallenge, state, nonce };
}

function constantTimeTokenEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies a Google OpenID Connect `id_token` strictly using RS256 + Google JWKS + nonce + email_verified.
 * Zero external dependencies — built strictly on `node:crypto`.
 */
async function verifyGoogleIdTokenJwt({
  idToken,
  expectedClientId,
  expectedNonce,
  jwksCache = null,
  fetchJwks = null,
  nowSec = Math.floor(Date.now() / 1000),
  clockSkewSec = DEFAULT_CLOCK_SKEW_SEC,
}) {
  if (!idToken || typeof idToken !== 'string') {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_MISSING' };
  }
  const audExpected = String(expectedClientId || '').trim();
  if (!audExpected) {
    return { valid: false, reason: 'GOOGLE_OAUTH_CLIENT_ID_MISSING' };
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_MALFORMED' };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_INVALID_ENCODING' };
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim()) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_UNSUPPORTED_ALG' };
  }

  let jwk = null;
  try {
    if (typeof fetchJwks === 'function') {
      const keys = await fetchJwks();
      jwk = Array.isArray(keys) ? keys.find((k) => k && k.kid === header.kid && k.kty === 'RSA') : null;
    } else if (jwksCache && typeof jwksCache.getKeyByKid === 'function') {
      jwk = await jwksCache.getKeyByKid(header.kid);
    } else {
      const defaultCache = createGoogleJwksCache();
      jwk = await defaultCache.getKeyByKid(header.kid);
    }
  } catch (_) {
    return { valid: false, reason: 'GOOGLE_JWKS_UNAVAILABLE' };
  }
  if (!jwk) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_UNKNOWN_KID' };
  }

  let sigValid = false;
  try {
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`, 'ascii');
    verifier.end();
    sigValid = verifier.verify(publicKey, Buffer.from(sigB64, 'base64url'));
  } catch (_) {
    sigValid = false;
  }
  if (!sigValid) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_INVALID_SIGNATURE' };
  }

  if (!ALLOWED_GOOGLE_ISSUERS.has(String(payload.iss || ''))) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_INVALID_ISSUER' };
  }
  if (typeof payload.aud !== 'string' || payload.aud !== audExpected) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_AUDIENCE_MISMATCH' };
  }
  if (payload.email_verified !== true || typeof payload.email !== 'string' || !payload.email.includes('@')) {
    return { valid: false, reason: 'GOOGLE_EMAIL_NOT_VERIFIED' };
  }
  if (expectedNonce && !constantTimeTokenEqual(payload.nonce || '', expectedNonce)) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_NONCE_MISMATCH' };
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || nowSec > payload.exp + clockSkewSec) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_EXPIRED' };
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || nowSec + clockSkewSec < payload.nbf)) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_NOT_YET_VALID' };
  }
  if (payload.iat !== undefined && (typeof payload.iat !== 'number' || payload.iat > nowSec + clockSkewSec)) {
    return { valid: false, reason: 'GOOGLE_ID_TOKEN_IAT_FUTURE' };
  }

  return {
    valid: true,
    sub: String(payload.sub || ''),
    email: payload.email.trim().toLowerCase(),
    emailVerified: true,
    fullName: typeof payload.name === 'string' && payload.name.trim()
      ? payload.name.trim().slice(0, 120)
      : payload.email.split('@')[0].slice(0, 120),
  };
}

/**
 * Zero-dependency Google OAuth 2.0 Sign-In Client (Authorization Code + PKCE S256 + state + nonce + RS256 JWKS).
 */
function createGoogleOAuthClient({
  enabled = false,
  clientId = '',
  clientSecret = '',
  redirectUri = '',
  tokenEndpoint = GOOGLE_TOKEN_URL,
  fetchImpl = global.fetch,
  jwksCache = null,
  fetchJwks = null,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
} = {}) {
  const isReady = Boolean(enabled && clientId && clientSecret && redirectUri);
  const sharedJwks = jwksCache || createGoogleJwksCache({ fetchImpl });

  function buildAuthorizationUrl({ codeChallenge, state, nonce }) {
    if (!isReady) {
      throw Object.assign(new Error('Google OAuth Sign-In is not configured'), {
        statusCode: 503,
        code: 'GOOGLE_OAUTH_DISABLED',
      });
    }
    const qs = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return `${GOOGLE_AUTH_URL}?${qs.toString()}`;
  }

  async function exchangeCodeAndVerify({ code, codeVerifier, expectedNonce }) {
    if (!isReady) {
      throw Object.assign(new Error('Google OAuth Sign-In is not configured'), {
        statusCode: 503,
        code: 'GOOGLE_OAUTH_DISABLED',
      });
    }
    if (!code || !codeVerifier) {
      throw Object.assign(new Error('Missing authorization code or PKCE verifier'), {
        statusCode: 400,
        code: 'GOOGLE_OAUTH_MISSING_CODE',
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    let tokenJson;
    try {
      const form = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code: String(code),
        code_verifier: String(codeVerifier),
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      });
      const res = await fetchImpl(tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw Object.assign(new Error(`Google OAuth token exchange failed with HTTP ${res.status}`), {
          statusCode: 401,
          code: 'GOOGLE_OAUTH_EXCHANGE_FAILED',
        });
      }
      tokenJson = await res.json();
    } finally {
      clearTimeout(timer);
    }

    const verified = await verifyGoogleIdTokenJwt({
      idToken: tokenJson && tokenJson.id_token,
      expectedClientId: clientId,
      expectedNonce,
      jwksCache: sharedJwks,
      fetchJwks,
    });
    if (!verified.valid) {
      throw Object.assign(new Error(`Google ID token rejected (${verified.reason})`), {
        statusCode: 401,
        code: verified.reason,
      });
    }
    return verified;
  }

  return Object.freeze({
    enabled: isReady,
    redirectUri,
    generatePkcePair,
    constantTimeTokenEqual,
    buildAuthorizationUrl,
    exchangeCodeAndVerify,
  });
}

module.exports = Object.freeze({
  GOOGLE_AUTH_URL,
  GOOGLE_TOKEN_URL,
  generatePkcePair,
  constantTimeTokenEqual,
  verifyGoogleIdTokenJwt,
  createGoogleOAuthClient,
});
