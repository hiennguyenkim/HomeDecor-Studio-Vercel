'use strict';

const crypto = require('node:crypto');
const { GMAIL_OAUTH_READONLY_SCOPE } = require('./gmailReconciliationAdapter');

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API_BASE_URL = 'https://gmail.googleapis.com/gmail/v1';
const ALLOWED_GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const DEFAULT_CLOCK_SKEW_SEC = 60;
const DEFAULT_JWKS_CACHE_MS = 5 * 60 * 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 8000;
const DEFAULT_MAX_MINIMAL_TEXT_CHARS = 8000;

function stripHtmlToMinimalText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|td|th|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n >= 32 && n <= 1114111 ? String.fromCodePoint(n) : ' ';
    })
    .replace(/[ \t]+/g, ' ')
    .replace(/\r?\n\s*\r?\n+/g, '\n')
    .trim();
}

function collectGmailMimeText(part, out = { plain: '', html: '' }) {
  if (!part || typeof part !== 'object') return out;
  if (part.mimeType === 'text/plain' && part.body && typeof part.body.data === 'string' && part.body.data) {
    out.plain += '\n' + Buffer.from(part.body.data, 'base64url').toString('utf8');
  } else if (part.mimeType === 'text/html' && part.body && typeof part.body.data === 'string' && part.body.data) {
    out.html += '\n' + Buffer.from(part.body.data, 'base64url').toString('utf8');
  }
  if (Array.isArray(part.parts)) {
    for (const sub of part.parts) {
      collectGmailMimeText(sub, out);
    }
  }
  return out;
}

/**
 * Extracts strictly bounded plain text from a Gmail API `format=full` payload.
 * Prefers `text/plain`; safely strips scripts/styles/tags from `text/html` when no plain part exists.
 * NEVER returns raw HTML so downstream reconciliation and DB storage remain data-minimized.
 */
function extractPlainTextFromGmailPayload(payload, maxLength = DEFAULT_MAX_MINIMAL_TEXT_CHARS) {
  const cap = Math.max(200, Math.min(20000, Number(maxLength) || DEFAULT_MAX_MINIMAL_TEXT_CHARS));
  const parts = collectGmailMimeText(payload);
  const plain = parts.plain.trim();
  const chosen = plain ? plain.replace(/\r?\n\s*\r?\n+/g, '\n').trim() : stripHtmlToMinimalText(parts.html);
  return chosen.slice(0, cap);
}

function decodeBase64UrlJson(segment) {
  if (typeof segment !== 'string' || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch (_) {
    return null;
  }
}

function parseBearerToken(authorizationHeader) {
  const raw = String(authorizationHeader || '').trim();
  const match = raw.match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1] : null;
}

function createGoogleJwksCache({
  jwksUrl = GOOGLE_JWKS_URL,
  fetchImpl = global.fetch,
  cacheTtlMs = DEFAULT_JWKS_CACHE_MS,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
} = {}) {
  let cachedKeys = [];
  let expiresAtMs = 0;

  async function refresh() {
    if (typeof fetchImpl !== 'function') {
      throw Object.assign(new Error('HTTP fetch implementation unavailable for JWKS'), {
        code: 'JWKS_FETCH_UNAVAILABLE',
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetchImpl(jwksUrl, { method: 'GET', signal: controller.signal });
      if (!res.ok) {
        throw Object.assign(new Error(`Google JWKS fetch failed with HTTP ${res.status}`), {
          code: 'JWKS_FETCH_FAILED',
        });
      }
      const json = await res.json();
      if (!json || !Array.isArray(json.keys)) {
        throw Object.assign(new Error('Invalid Google JWKS payload'), {
          code: 'JWKS_INVALID_PAYLOAD',
        });
      }
      cachedKeys = json.keys;
      expiresAtMs = Date.now() + cacheTtlMs;
      return cachedKeys;
    } finally {
      clearTimeout(timer);
    }
  }

  async function getKeyByKid(kid) {
    const now = Date.now();
    if (cachedKeys.length === 0 || now >= expiresAtMs) {
      await refresh();
    }
    let found = cachedKeys.find((k) => k && k.kid === kid && k.kty === 'RSA');
    if (!found) {
      await refresh();
      found = cachedKeys.find((k) => k && k.kid === kid && k.kty === 'RSA');
    }
    return found || null;
  }

  return Object.freeze({ getKeyByKid, refresh });
}

/**
 * Verifies a Google Cloud Pub/Sub push OIDC Bearer JWT strictly using RS256 and Google JWKS.
 * Zero external dependencies — uses built-in `node:crypto`.
 */
async function verifyGooglePubSubOidcJwt({
  authorizationHeader,
  expectedAudience,
  expectedServiceAccount,
  jwksCache = null,
  fetchJwks = null,
  nowSec = Math.floor(Date.now() / 1000),
  clockSkewSec = DEFAULT_CLOCK_SKEW_SEC,
}) {
  const token = parseBearerToken(authorizationHeader);
  if (!token) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_TOKEN_MISSING' };
  }
  const audExpected = String(expectedAudience || '').trim();
  const saExpected = String(expectedServiceAccount || '').trim().toLowerCase();
  if (!audExpected || !saExpected) {
    return { valid: false, statusCode: 503, reason: 'PUBSUB_OIDC_NOT_CONFIGURED' };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_MALFORMED' };
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_INVALID_ENCODING' };
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid.trim()) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_UNSUPPORTED_ALG' };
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
    return { valid: false, statusCode: 503, reason: 'PUBSUB_OIDC_JWKS_UNAVAILABLE' };
  }
  if (!jwk) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_UNKNOWN_KID' };
  }

  let sigValid = false;
  try {
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`, 'ascii');
    verifier.end();
    const signature = Buffer.from(sigB64, 'base64url');
    sigValid = verifier.verify(publicKey, signature);
  } catch (_) {
    sigValid = false;
  }
  if (!sigValid) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_INVALID_SIGNATURE' };
  }

  if (!ALLOWED_GOOGLE_ISSUERS.has(String(payload.iss || ''))) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_INVALID_ISSUER' };
  }
  if (typeof payload.aud !== 'string' || payload.aud !== audExpected) {
    return { valid: false, statusCode: 403, reason: 'PUBSUB_OIDC_AUDIENCE_MISMATCH' };
  }
  if (payload.email_verified !== true) {
    return { valid: false, statusCode: 403, reason: 'PUBSUB_OIDC_EMAIL_UNVERIFIED' };
  }
  if (String(payload.email || '').trim().toLowerCase() !== saExpected) {
    return { valid: false, statusCode: 403, reason: 'PUBSUB_OIDC_SERVICE_ACCOUNT_MISMATCH' };
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || nowSec > payload.exp + clockSkewSec) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_TOKEN_EXPIRED' };
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || nowSec + clockSkewSec < payload.nbf)) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_TOKEN_NOT_YET_VALID' };
  }
  if (payload.iat !== undefined && (typeof payload.iat !== 'number' || payload.iat > nowSec + clockSkewSec)) {
    return { valid: false, statusCode: 401, reason: 'PUBSUB_OIDC_TOKEN_IAT_FUTURE' };
  }

  return {
    valid: true,
    email: String(payload.email).toLowerCase(),
    issuer: payload.iss,
    audience: payload.aud,
    expiresAtSec: payload.exp,
  };
}

/**
 * Least-privilege Gmail API read-only OAuth2 client (`gmail.readonly`).
 * Data minimization: requests ONLY `format=metadata` + required headers (`From`, `Subject`, `Date`, `Authentication-Results`)
 * and Gmail snippet; NEVER downloads raw HTML message bodies or logs OAuth credentials.
 */
function createGmailReadonlyClient({
  clientId,
  clientSecret,
  refreshToken,
  fetchImpl = global.fetch,
  tokenEndpoint = GOOGLE_TOKEN_URL,
  apiBaseUrl = GMAIL_API_BASE_URL,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
}) {
  if (!clientId || !clientSecret || !refreshToken) {
    throw Object.assign(new Error('Gmail OAuth2 client credentials are required (values redacted)'), {
      code: 'GMAIL_OAUTH_CONFIG_MISSING',
    });
  }
  let cachedAccessToken = null;
  let tokenExpiresAtMs = 0;

  async function fetchWithTimeout(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function getAccessToken() {
    if (cachedAccessToken && Date.now() < tokenExpiresAtMs - 30_000) {
      return cachedAccessToken;
    }
    const form = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    const res = await fetchWithTimeout(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (!res.ok) {
      throw Object.assign(new Error(`Gmail OAuth token refresh failed with HTTP ${res.status}`), {
        code: 'GMAIL_OAUTH_REFRESH_FAILED',
      });
    }
    const json = await res.json();
    if (!json || typeof json.access_token !== 'string' || !json.access_token) {
      throw Object.assign(new Error('Gmail OAuth token response missing access_token'), {
        code: 'GMAIL_OAUTH_INVALID_RESPONSE',
      });
    }
    cachedAccessToken = json.access_token;
    tokenExpiresAtMs = Date.now() + Math.max(60, Number(json.expires_in) || 3600) * 1000;
    return cachedAccessToken;
  }

  async function listHistory({ startHistoryId, labelId = null, maxResults = 50 }) {
    if (!/^[0-9]+$/.test(String(startHistoryId || ''))) {
      throw Object.assign(new Error('Invalid Gmail startHistoryId'), { code: 'INVALID_HISTORY_ID' });
    }
    const accessToken = await getAccessToken();
    const qs = new URLSearchParams({
      startHistoryId: String(startHistoryId),
      historyTypes: 'messageAdded',
      maxResults: String(Math.min(100, Math.max(1, Number(maxResults) || 50))),
    });
    if (labelId) qs.set('labelId', String(labelId));
    const url = `${apiBaseUrl.replace(/\/+$/, '')}/users/me/history?${qs.toString()}`;
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw Object.assign(new Error(`Gmail history.list failed with HTTP ${res.status}`), {
        code: res.status === 404 ? 'GMAIL_HISTORY_EXPIRED' : 'GMAIL_HISTORY_FETCH_FAILED',
      });
    }
    const json = await res.json();
    const messageIds = new Set();
    for (const h of json.history || []) {
      for (const added of h.messagesAdded || []) {
        if (added && added.message && typeof added.message.id === 'string') {
          messageIds.add(added.message.id);
        }
      }
    }
    return {
      historyId: json.historyId ? String(json.historyId) : String(startHistoryId),
      messageIds: [...messageIds],
    };
  }

  async function getMessageMetadata({ messageId }) {
    if (!messageId || !/^[A-Za-z0-9_-]{1,128}$/.test(String(messageId))) {
      throw Object.assign(new Error('Invalid Gmail messageId'), { code: 'INVALID_GMAIL_MESSAGE_ID' });
    }
    const accessToken = await getAccessToken();
    const qs = new URLSearchParams({ format: 'metadata' });
    for (const headerName of ['From', 'Subject', 'Date', 'Authentication-Results']) {
      qs.append('metadataHeaders', headerName);
    }
    const url = `${apiBaseUrl.replace(/\/+$/, '')}/users/me/messages/${encodeURIComponent(messageId)}?${qs.toString()}`;
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw Object.assign(new Error(`Gmail messages.get failed with HTTP ${res.status}`), {
        code: 'GMAIL_MESSAGE_FETCH_FAILED',
      });
    }
    const json = await res.json();
    return {
      id: json.id,
      threadId: json.threadId || null,
      snippet: typeof json.snippet === 'string' ? json.snippet.slice(0, 1000) : '',
      payload: {
        headers: Array.isArray(json.payload && json.payload.headers) ? json.payload.headers : [],
      },
      scope: GMAIL_OAUTH_READONLY_SCOPE,
    };
  }

  async function getMessageBodyText({ messageId, maxLength = DEFAULT_MAX_MINIMAL_TEXT_CHARS }) {
    if (!messageId || !/^[A-Za-z0-9_-]{1,128}$/.test(String(messageId))) {
      throw Object.assign(new Error('Invalid Gmail messageId'), { code: 'INVALID_GMAIL_MESSAGE_ID' });
    }
    const accessToken = await getAccessToken();
    const url = `${apiBaseUrl.replace(/\/+$/, '')}/users/me/messages/${encodeURIComponent(messageId)}?format=full`;
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw Object.assign(new Error(`Gmail messages.get failed with HTTP ${res.status}`), {
        code: 'GMAIL_MESSAGE_FETCH_FAILED',
      });
    }
    const json = await res.json();
    const rawHeaders = Array.isArray(json.payload && json.payload.headers) ? json.payload.headers : [];
    const allowedHeaderNames = new Set(['from', 'subject', 'date', 'authentication-results']);
    const headers = rawHeaders.filter(
      (h) => h && typeof h.name === 'string' && allowedHeaderNames.has(h.name.toLowerCase())
    );
    const minimalText = extractPlainTextFromGmailPayload(json.payload, maxLength);
    return {
      id: json.id,
      threadId: json.threadId || null,
      snippet: typeof json.snippet === 'string' ? json.snippet.slice(0, 1000) : '',
      minimalText,
      payload: { headers },
      scope: GMAIL_OAUTH_READONLY_SCOPE,
    };
  }

  async function getProfile() {
    const accessToken = await getAccessToken();
    const url = `${apiBaseUrl.replace(/\/+$/, '')}/users/me/profile`;
    const res = await fetchWithTimeout(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw Object.assign(new Error(`Gmail profile fetch failed with HTTP ${res.status}`), {
        code: 'GMAIL_PROFILE_FETCH_FAILED',
      });
    }
    const json = await res.json();
    if (!json || typeof json.historyId !== 'string' || !/^[0-9]+$/.test(json.historyId)) {
      throw Object.assign(new Error('Gmail profile response missing valid historyId'), {
        code: 'GMAIL_PROFILE_INVALID_RESPONSE',
      });
    }
    return {
      emailAddress: typeof json.emailAddress === 'string' ? json.emailAddress.toLowerCase() : null,
      historyId: json.historyId,
    };
  }

  return Object.freeze({
    scope: GMAIL_OAUTH_READONLY_SCOPE,
    getAccessToken,
    getProfile,
    listHistory,
    getMessageMetadata,
    getMessageBodyText,
  });
}

module.exports = Object.freeze({
  GOOGLE_JWKS_URL,
  GOOGLE_TOKEN_URL,
  GMAIL_API_BASE_URL,
  parseBearerToken,
  createGoogleJwksCache,
  verifyGooglePubSubOidcJwt,
  extractPlainTextFromGmailPayload,
  createGmailReadonlyClient,
});
