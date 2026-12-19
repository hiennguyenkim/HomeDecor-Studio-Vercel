'use strict';

const crypto = require('node:crypto');

// Unambiguous uppercase alphabet (excludes 0, O, 1, I)
const REF_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const PAYMENT_REF_RE = /^HDS[0-9]{6}[A-Z2-9]{8}$/;
const BANK_BIN_RE = /^[0-9]{6}$/;
const ACCOUNT_NUMBER_RE = /^[A-Za-z0-9]{6,24}$/;

/**
 * Generates an unpredictable, unique order payment reference for Bank Transfer QR.
 * Format: HDS + YYMMDD (UTC+7) + 8 cryptographically random chars (e.g. HDS261220K7M4P9XR).
 */
function generatePaymentReference({ nowMs = Date.now() } = {}) {
  const vnDate = new Date(nowMs + 7 * 60 * 60 * 1000);
  const yy = String(vnDate.getUTCFullYear()).slice(-2);
  const mm = String(vnDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(vnDate.getUTCDate()).padStart(2, '0');

  const bytes = crypto.randomBytes(8);
  let suffix = '';
  for (let i = 0; i < 8; i += 1) {
    suffix += REF_ALPHABET[bytes[i] % REF_ALPHABET.length];
  }
  return `HDS${yy}${mm}${dd}${suffix}`;
}

function tlv(tag, value) {
  const str = String(value);
  const len = String(str.length).padStart(2, '0');
  if (str.length > 99) {
    throw Object.assign(new Error(`EMVCo TLV field ${tag} exceeds 99 bytes`), { code: 'VIETQR_FIELD_TOO_LONG' });
  }
  return `${tag}${len}${str}`;
}

/**
 * ISO/IEC 13239 CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) required by EMVCo/VietQR Tag 63.
 */
function computeCrc16Ccitt(asciiPayload) {
  let crc = 0xffff;
  for (let i = 0; i < asciiPayload.length; i += 1) {
    crc ^= asciiPayload.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function verifyEmvVietQrCrc(qrPayload) {
  if (typeof qrPayload !== 'string' || qrPayload.length < 12 || !qrPayload.slice(-8, -4).startsWith('6304')) {
    return false;
  }
  const body = qrPayload.slice(0, -4);
  const expected = computeCrc16Ccitt(body);
  return qrPayload.slice(-4).toUpperCase() === expected;
}

/**
 * Builds a standards-compliant dynamic VietQR (NAPAS 247 / EMVCo) transfer string.
 * IMPORTANT: A QR payload is strictly payment instructions — NEVER proof of payment!
 */
function buildEmvVietQrPayload({ bankBin, accountNumber, amountVnd, paymentReference }) {
  const cleanBin = String(bankBin || '').trim();
  const cleanAcct = String(accountNumber || '').trim();
  const cleanRef = String(paymentReference || '').trim().toUpperCase();
  const cleanAmount = String(amountVnd || '').trim();

  if (!BANK_BIN_RE.test(cleanBin)) {
    throw Object.assign(new Error('bankBin must be a 6-digit NAPAS BIN'), { code: 'INVALID_BANK_BIN' });
  }
  if (!ACCOUNT_NUMBER_RE.test(cleanAcct)) {
    throw Object.assign(new Error('accountNumber must be 6..24 alphanumeric chars'), { code: 'INVALID_ACCOUNT_NUMBER' });
  }
  if (!/^[1-9][0-9]{0,11}$/.test(cleanAmount)) {
    throw Object.assign(new Error('amountVnd must be a positive whole-VND integer string'), { code: 'INVALID_QR_AMOUNT' });
  }
  if (!PAYMENT_REF_RE.test(cleanRef)) {
    throw Object.assign(new Error('paymentReference does not match canonical HDS format'), { code: 'INVALID_PAYMENT_REFERENCE' });
  }

  // Tag 38: Merchant Account Information (NAPAS VietQR GUID A000000727 + QRIBFTTA)
  const beneficiary = tlv('00', cleanBin) + tlv('01', cleanAcct);
  const merchantAcct =
    tlv('00', 'A000000727') +
    tlv('01', beneficiary) +
    tlv('02', 'QRIBFTTA');

  // Tag 62: Additional Data Field Template (Subtag 08 = Purpose of Transaction / payment reference)
  const additionalData = tlv('08', cleanRef);

  const unsigned =
    tlv('00', '01') + // Payload Format Indicator
    tlv('01', '12') + // Point of Initiation Method: 12 = Dynamic QR
    tlv('38', merchantAcct) +
    tlv('53', '704') + // Currency: VND (ISO 4217 numeric 704)
    tlv('54', cleanAmount) +
    tlv('58', 'VN') +
    tlv('62', additionalData) +
    '6304';

  return unsigned + computeCrc16Ccitt(unsigned);
}

function hashRecipientAccount(bankBin, accountNumber) {
  const canonical = `${String(bankBin || '').trim()}:${String(accountNumber || '').trim().toUpperCase()}`;
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function maskAccountNumber(accountNumber) {
  const clean = String(accountNumber || '').trim();
  if (clean.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, clean.length - 4))}${clean.slice(-4)}`;
}

/**
 * Creates a strictly PENDING Bank Transfer QR payment intent.
 * Never sets status to PAID — only UnifiedPaymentVerificationEngine may settle payment.
 */
function createBankTransferPaymentIntent({
  orderId,
  amountVnd,
  bankBin,
  accountNumber,
  ttlMs = 15 * 60 * 1000,
  nowMs = Date.now(),
  paymentReference = null,
}) {
  if (!orderId || typeof orderId !== 'string') {
    throw Object.assign(new Error('orderId is required'), { code: 'INVALID_ORDER_ID' });
  }
  const ref = paymentReference ? String(paymentReference).trim().toUpperCase() : generatePaymentReference({ nowMs });
  const qrPayload = buildEmvVietQrPayload({ bankBin, accountNumber, amountVnd, paymentReference: ref });
  const createdAtMs = nowMs;
  const expiresAtMs = nowMs + Math.max(60 * 1000, Number(ttlMs) || 15 * 60 * 1000);

  return Object.freeze({
    method: 'BANK_TRANSFER_QR',
    providerMode: 'BANK_QR_AUTO',
    status: 'PENDING',
    orderId,
    paymentReference: ref,
    expectedAmountVnd: String(amountVnd),
    bankBin: String(bankBin).trim(),
    recipientAccountHash: hashRecipientAccount(bankBin, accountNumber),
    beneficiaryAccountMasked: maskAccountNumber(accountNumber),
    qrPayload,
    createdAtIso: new Date(createdAtMs + 7 * 60 * 60 * 1000).toISOString().replace('Z', '+07:00'),
    expiresAtMs,
    expiresAtIso: new Date(expiresAtMs + 7 * 60 * 60 * 1000).toISOString().replace('Z', '+07:00'),
    isSettled: false,
  });
}

module.exports = Object.freeze({
  PAYMENT_REF_RE,
  generatePaymentReference,
  computeCrc16Ccitt,
  verifyEmvVietQrCrc,
  buildEmvVietQrPayload,
  hashRecipientAccount,
  maskAccountNumber,
  createBankTransferPaymentIntent,
});
