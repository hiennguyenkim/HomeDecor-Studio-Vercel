'use strict';

const crypto = require('node:crypto');

const CANONICAL_PAYOS_LIVE_ORIGIN = 'https://api-merchant.payos.vn';
const DEFAULT_PAYOS_TIMEOUT_MS = 8000;
const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/i;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Official PayOS key sorter: recursively sorts object keys alphabetically (a..z),
 * including plain objects nested inside arrays.
 */
function sortObjDataByKey(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sortObjDataByKey(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  return Object.keys(value)
    .sort()
    .reduce((acc, key) => {
      acc[key] = sortObjDataByKey(value[key]);
      return acc;
    }, {});
}

/**
 * Official PayOS payment webhook canonicalization (`convertObjToQueryStr`):
 * - Filters out top-level keys whose value is `undefined`.
 * - Converts arrays (with sorted element object keys) and nested objects to JSON strings.
 * - Normalizes `null`, `undefined`, `'null'`, and `'undefined'` to empty string `""`.
 * - Joins `key=value` entries with `&`.
 *
 * NOTE: Strictly for PayOS payment request / payment webhook `data` algorithm
 * (NOT PayOS payout signature algorithm).
 */
function convertObjToQueryStr(sortedObj) {
  if (!isPlainObject(sortedObj)) {
    const err = new Error('PayOS canonicalization requires a plain object');
    err.code = 'PAYOS_INVALID_CANONICAL_INPUT';
    throw err;
  }

  return Object.keys(sortedObj)
    .filter((key) => sortedObj[key] !== undefined)
    .map((key) => {
      let value = sortedObj[key];

      if (value && Array.isArray(value)) {
        value = JSON.stringify(value.map((item) => sortObjDataByKey(item)));
      } else if (isPlainObject(value)) {
        value = JSON.stringify(sortObjDataByKey(value));
      }

      if (value === null || value === undefined || value === 'null' || value === 'undefined') {
        value = '';
      }

      return `${key}=${value}`;
    })
    .join('&');
}

function buildCanonicalPayOsSignatureData(dataObj) {
  return convertObjToQueryStr(sortObjDataByKey(dataObj));
}

function constantTimeHexEqual(expectedHex, providedHex) {
  if (typeof expectedHex !== 'string' || typeof providedHex !== 'string') return false;
  if (!HEX_SHA256_REGEX.test(expectedHex) || !HEX_SHA256_REGEX.test(providedHex)) return false;
  const a = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const b = Buffer.from(providedHex.toLowerCase(), 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function computePayOsHmacHex(canonicalQueryString, checksumKey) {
  if (!checksumKey || typeof checksumKey !== 'string') {
    const err = new Error('PayOS checksumKey is required for HMAC-SHA256 signing');
    err.code = 'PAYOS_CHECKSUM_KEY_REQUIRED';
    throw err;
  }
  return crypto.createHmac('sha256', checksumKey).update(canonicalQueryString, 'utf8').digest('hex');
}

/**
 * Payment Request Creation signature (strictly the 5 canonical PayOS v2 create-payment-link fields).
 */
function signCreatePaymentRequest({ amount, cancelUrl, description, orderCode, returnUrl }, checksumKey) {
  const canonical = convertObjToQueryStr(
    sortObjDataByKey({
      amount,
      cancelUrl: String(cancelUrl),
      description: String(description),
      orderCode,
      returnUrl: String(returnUrl),
    })
  );
  return computePayOsHmacHex(canonical, checksumKey);
}

/**
 * Payment Webhook `data` signature builder (signs strictly `payload.data`, NEVER outer envelope).
 */
function signPayOsPaymentWebhookData(dataObj, checksumKey) {
  if (!isPlainObject(dataObj)) {
    const err = new Error('PayOS webhook data must be a plain object');
    err.code = 'PAYOS_WEBHOOK_DATA_REQUIRED';
    throw err;
  }
  const canonical = buildCanonicalPayOsSignatureData(dataObj);
  return computePayOsHmacHex(canonical, checksumKey);
}

function signPayOsData(dataObj, checksumKey) {
  return signPayOsPaymentWebhookData(dataObj, checksumKey);
}

function verifyPayOsWebhookDataSignature(dataObj, providedSignatureHex, checksumKey) {
  if (!isPlainObject(dataObj) || typeof providedSignatureHex !== 'string' || !checksumKey) {
    return false;
  }
  const trimmed = providedSignatureHex.trim();
  if (!HEX_SHA256_REGEX.test(trimmed)) {
    return false;
  }
  const expectedHex = signPayOsPaymentWebhookData(dataObj, checksumKey);
  return constantTimeHexEqual(expectedHex, trimmed);
}

/**
 * Verifies an official PayOS v2 payment webhook envelope (`{ code, desc, success, data, signature }`).
 * Strictly verifies `envelope.signature` against canonicalized `envelope.data` ONLY
 * (never the outer envelope, never payout algorithm, never leaks secrets).
 */
function verifyPayOsWebhookEnvelope(webhookEnvelope, checksumKey) {
  if (!isPlainObject(webhookEnvelope)) {
    return { valid: false, reason: 'ENVELOPE_NOT_OBJECT' };
  }
  if (!isPlainObject(webhookEnvelope.data)) {
    return { valid: false, reason: 'DATA_OBJECT_MISSING' };
  }
  if (typeof webhookEnvelope.signature !== 'string' || !HEX_SHA256_REGEX.test(webhookEnvelope.signature.trim())) {
    return { valid: false, reason: 'SIGNATURE_MISSING_OR_MALFORMED' };
  }
  if (typeof checksumKey !== 'string' || checksumKey.length === 0) {
    return { valid: false, reason: 'CHECKSUM_KEY_MISSING' };
  }
  const ok = verifyPayOsWebhookDataSignature(webhookEnvelope.data, webhookEnvelope.signature, checksumKey);
  return ok ? { valid: true, reason: null } : { valid: false, reason: 'SIGNATURE_MISMATCH' };
}

function assertAllowedPayOsBaseUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(String(baseUrl || CANONICAL_PAYOS_LIVE_ORIGIN));
  } catch (_) {
    const err = new Error('Invalid PayOS API base URL');
    err.code = 'PAYOS_INVALID_BASE_URL';
    throw err;
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== CANONICAL_PAYOS_LIVE_ORIGIN) {
    const err = new Error(`PayOS Live API origin strictly locked to ${CANONICAL_PAYOS_LIVE_ORIGIN}`);
    err.code = 'PAYOS_UNTRUSTED_ORIGIN_FORBIDDEN';
    throw err;
  }
  return parsed.origin;
}

/**
 * Production PayOS v2 Live Merchant Adapter (fail-closed until PO/Finance authorize live mode & credentials).
 * Supports injectable `fetchFn` for deterministic unit testing without live network calls.
 */
function createPayOsLiveAdapter({
  clientId,
  apiKey,
  checksumKey,
  baseUrl = CANONICAL_PAYOS_LIVE_ORIGIN,
  timeoutMs = DEFAULT_PAYOS_TIMEOUT_MS,
  financeSignoffRef = '',
  fetchFn = globalThis.fetch,
}) {
  const origin = assertAllowedPayOsBaseUrl(baseUrl);
  if (!clientId || !apiKey || !checksumKey || !financeSignoffRef) {
    const err = new Error(
      'PayOS Live Adapter requires clientId, apiKey, checksumKey, and financeSignoffRef'
    );
    err.code = 'PAYOS_LIVE_CREDENTIALS_REQUIRED';
    throw err;
  }

  async function createPaymentLink({
    orderCodeInt,
    amountVnd,
    description,
    returnUrl,
    cancelUrl,
    expiredAtUnixSec,
  }) {
    const numericOrderCode = Number(orderCodeInt);
    const numericAmount = Number(amountVnd);
    if (!Number.isSafeInteger(numericOrderCode) || numericOrderCode <= 0) {
      const err = new Error('PayOS orderCodeInt must be a positive safe integer');
      err.code = 'PAYOS_INVALID_ORDER_CODE';
      throw err;
    }
    if (!Number.isSafeInteger(numericAmount) || numericAmount <= 0) {
      const err = new Error('PayOS amountVnd must be a positive whole-VND integer');
      err.code = 'PAYOS_INVALID_AMOUNT';
      throw err;
    }

    const cleanDesc = String(description || `HDS ${numericOrderCode}`).slice(0, 25);
    const signaturePayload = {
      amount: numericAmount,
      cancelUrl: String(cancelUrl),
      description: cleanDesc,
      orderCode: numericOrderCode,
      returnUrl: String(returnUrl),
    };
    const signature = signCreatePaymentRequest(signaturePayload, checksumKey);

    const requestBody = {
      ...signaturePayload,
      expiredAt: expiredAtUnixSec ? Number(expiredAtUnixSec) : undefined,
      signature,
    };

    const res = await fetchFn(`${origin}/v2/payment-requests`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-id': clientId,
        'x-api-key': apiKey,
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const err = new Error(`PayOS Live API HTTP ${res.status}`);
      err.code = 'PAYOS_LIVE_HTTP_ERROR';
      err.statusCode = res.status;
      throw err;
    }

    const body = await res.json();
    if (!body || body.code !== '00' || !body.data || !body.data.checkoutUrl) {
      const err = new Error(`PayOS Live API business rejection (${body && body.code ? body.code : 'UNKNOWN'})`);
      err.code = 'PAYOS_LIVE_REJECTED';
      err.providerCode = body && body.code ? body.code : null;
      throw err;
    }

    return {
      providerMode: 'PAYOS_LIVE',
      paymentLinkId: body.data.paymentLinkId || null,
      checkoutUrl: body.data.checkoutUrl,
      qrCode: body.data.qrCode || null,
      status: body.data.status || 'PENDING',
    };
  }

  async function getPaymentStatus(orderCodeOrLinkId) {
    const safeId = encodeURIComponent(String(orderCodeOrLinkId));
    const res = await fetchFn(`${origin}/v2/payment-requests/${safeId}`, {
      method: 'GET',
      headers: {
        'x-client-id': clientId,
        'x-api-key': apiKey,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const err = new Error(`PayOS Live status query HTTP ${res.status}`);
      err.code = 'PAYOS_LIVE_HTTP_ERROR';
      err.statusCode = res.status;
      throw err;
    }
    return res.json();
  }

  return Object.freeze({
    origin,
    financeSignoffRef,
    signCreatePaymentRequest: (fields) => signCreatePaymentRequest(fields, checksumKey),
    signPayOsData: (data) => signPayOsPaymentWebhookData(data, checksumKey),
    verifyWebhookDataSignature: (data, sig) => verifyPayOsWebhookDataSignature(data, sig, checksumKey),
    verifyWebhookEnvelope: (envelope) => verifyPayOsWebhookEnvelope(envelope, checksumKey),
    createPaymentLink,
    getPaymentStatus,
  });
}

module.exports = Object.freeze({
  CANONICAL_PAYOS_LIVE_ORIGIN,
  sortObjDataByKey,
  convertObjToQueryStr,
  buildCanonicalPayOsSignatureData,
  signCreatePaymentRequest,
  signPayOsPaymentWebhookData,
  signPayOsData,
  verifyPayOsWebhookDataSignature,
  verifyPayOsWebhookEnvelope,
  assertAllowedPayOsBaseUrl,
  createPayOsLiveAdapter,
});
