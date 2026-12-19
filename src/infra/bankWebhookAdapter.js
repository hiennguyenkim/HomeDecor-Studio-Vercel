'use strict';

const crypto = require('node:crypto');
const { verifyHmacSha256Hex } = require('./cryptoSecurity');
const { hashRecipientAccount } = require('../domain/vietQrAndBankRef');

const PAYMENT_REF_EXTRACT_RE = /\b(HDS[0-9]{6}[A-Z2-9]{8})\b/i;

/**
 * Bank Transaction Webhook Adapter (compatible with HMAC-signed JSON feeds such as SePay/VietQR).
 *
 * NOTE: Not every bank account or static NAPAS QR supports real-time webhooks (e.g. SePay documents
 * limitations on static NAPAS QR and certain VA terminals). Verify account eligibility before enabling.
 */
function parseAndVerifyBankWebhook({
  rawBody,
  signatureHeader,
  webhookSecret,
  expectedBankBin = '',
}) {
  if (!webhookSecret || typeof webhookSecret !== 'string' || webhookSecret.length < 16) {
    throw Object.assign(new Error('Bank webhook secret is not configured (fail-closed)'), {
      code: 'BANK_WEBHOOK_SECRET_MISSING',
      statusCode: 503,
    });
  }

  const canonicalRaw = typeof rawBody === 'string' ? rawBody : '';
  if (!canonicalRaw || !verifyHmacSha256Hex(canonicalRaw, signatureHeader || '', webhookSecret)) {
    throw Object.assign(new Error('Invalid bank webhook HMAC signature'), {
      code: 'BANK_WEBHOOK_SIGNATURE_INVALID',
      statusCode: 401,
    });
  }

  let body;
  try {
    body = JSON.parse(canonicalRaw);
  } catch (_) {
    throw Object.assign(new Error('Invalid bank webhook JSON payload'), {
      code: 'BANK_WEBHOOK_PAYLOAD_INVALID',
      statusCode: 400,
    });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('Bank webhook payload must be an object'), {
      code: 'BANK_WEBHOOK_PAYLOAD_INVALID',
      statusCode: 400,
    });
  }

  const eventId = body.eventId || body.id;
  if (eventId === undefined || eventId === null || String(eventId).trim() === '') {
    throw Object.assign(new Error('Bank webhook eventId/id is required'), {
      code: 'BANK_WEBHOOK_EVENT_ID_REQUIRED',
      statusCode: 400,
    });
  }

  const rawTxId = body.bankTransactionId || body.referenceCode || body.transactionId || null;
  const bankTransactionId = rawTxId ? String(rawTxId).trim().toUpperCase() : null;

  const rawType = String(body.transferType || body.direction || '').trim().toLowerCase();
  const direction =
    rawType === 'in' || rawType === 'incoming' || rawType === 'credit'
      ? 'INCOMING'
      : rawType === 'out' || rawType === 'outgoing' || rawType === 'debit'
        ? 'OUTGOING'
        : 'UNKNOWN';

  const rawAmt = body.transferAmount !== undefined ? body.transferAmount : body.amountVnd;
  let amountVnd = null;
  if (typeof rawAmt === 'number' && Number.isSafeInteger(rawAmt) && rawAmt > 0) {
    amountVnd = String(rawAmt);
  } else if (typeof rawAmt === 'string' && /^[1-9][0-9]{0,14}$/.test(rawAmt.trim())) {
    amountVnd = rawAmt.trim();
  }

  const content = String(body.content || body.description || body.paymentReference || '');
  const refMatch = content.match(PAYMENT_REF_EXTRACT_RE);
  const paymentReference = refMatch ? refMatch[1].toUpperCase() : null;

  const accountNumber = String(body.accountNumber || body.beneficiaryAccount || '').trim();
  const bankBin = String(body.bankBin || expectedBankBin || '').trim();
  const recipientAccountHash = accountNumber && bankBin ? hashRecipientAccount(bankBin, accountNumber) : null;

  const payloadHash = crypto.createHash('sha256').update(canonicalRaw, 'utf8').digest('hex');
  const rawDate = body.transactionDate || body.occurredAt || '';
  const occurredAtIso = rawDate && !Number.isNaN(Date.parse(rawDate))
    ? new Date(Date.parse(rawDate)).toISOString()
    : new Date().toISOString();

  return Object.freeze({
    source: 'BANK_WEBHOOK',
    sourceEventId: `webhook:${String(eventId).trim()}`,
    bankTransactionId,
    direction,
    amountVnd,
    paymentReference,
    recipientAccountHash,
    senderTrusted: true,
    occurredAtIso,
    payloadHash,
  });
}

module.exports = Object.freeze({
  parseAndVerifyBankWebhook,
});
