'use strict';

const crypto = require('node:crypto');
const { hashRecipientAccount } = require('../domain/vietQrAndBankRef');

// Least-privilege OAuth scope for dedicated bank-notification mailbox (read-only)
const GMAIL_OAUTH_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const PAYMENT_REF_EXTRACT_RE = /\b(HDS[0-9]{6}[A-Z2-9]{8})\b/i;
const TX_ID_EXTRACT_RE = /\b(?:ma\s*giao\s*dich|ma\s*gd|ref(?:erence)?)\s*[:#-]?\s*([A-Z0-9][A-Z0-9._-]{5,63})/i;
const FT_TX_ID_RE = /\b(FT[0-9A-Z]{6,32})\b/i;
const AMOUNT_EXTRACT_RE = /([+-])\s*([0-9][0-9.,]{2,15})\s*(?:VND|đ|d\b)/i;
const ACCT_EXTRACT_RE = /(?:tai\s*khoan|tk|account)\s*[:#-]?\s*([A-Z0-9*]{4,24})/i;

function extractEmailAddress(fromHeader) {
  const raw = String(fromHeader || '').trim().toLowerCase();
  const angleMatch = raw.match(/<([^>]+)>/);
  const candidate = (angleMatch ? angleMatch[1] : raw).trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate) ? candidate : null;
}

/**
 * Verifies SPF/DKIM/DMARC authentication headers from Gmail's Authentication-Results header.
 * Never trusts an email purely on `From:` display text or subject contents.
 */
function hasPassingMailAuth(authResultsHeader) {
  const raw = String(authResultsHeader || '').toLowerCase();
  if (!raw) return false;
  const dkimPass = /\bdkim=pass\b/.test(raw);
  const spfPass = /\bspf=pass\b/.test(raw);
  const dmarcPass = /\bdmarc=pass\b/.test(raw);
  return (dkimPass || dmarcPass) && spfPass;
}

function normalizeWholeVndAmount(formattedDigits) {
  const raw = String(formattedDigits || '').trim();
  // Reject fractional decimals like 100000.50
  if (/[.,][0-9]{1,2}$/.test(raw)) {
    return null;
  }
  const digits = raw.replace(/[.,]/g, '');
  if (!/^[1-9][0-9]{0,14}$/.test(digits)) {
    return null;
  }
  return digits;
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  const found = headers.find((h) => h && typeof h.name === 'string' && h.name.toLowerCase() === target);
  return found && typeof found.value === 'string' ? found.value : '';
}

/**
 * Validates a Google Cloud Pub/Sub push notification envelope for Gmail watch events.
 * Does NOT fetch full mailbox contents — only validates expected mailbox identity and historyId.
 */
function validateGmailPubSubPush({ body, expectedEmailAddress }) {
  if (!body || !body.message || typeof body.message.data !== 'string') {
    return { valid: false, reason: 'PUBSUB_MESSAGE_MISSING' };
  }
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(body.message.data, 'base64').toString('utf8'));
  } catch (_) {
    return { valid: false, reason: 'PUBSUB_DATA_INVALID_JSON' };
  }
  const email = String(decoded.emailAddress || '').trim().toLowerCase();
  const expected = String(expectedEmailAddress || '').trim().toLowerCase();
  if (!expected || email !== expected) {
    return { valid: false, reason: 'PUBSUB_MAILBOX_MISMATCH' };
  }
  if (!decoded.historyId || !/^[0-9]+$/.test(String(decoded.historyId))) {
    return { valid: false, reason: 'PUBSUB_HISTORY_ID_INVALID' };
  }
  return {
    valid: true,
    emailAddress: email,
    historyId: String(decoded.historyId),
    messageId: body.message.messageId || null,
  };
}

// Versioned bank email parser registry (avoids coupling reconciliation to a single bank template).
const BANK_EMAIL_PARSERS = new Map();

function registerBankEmailParser(parserId, parserFn) {
  if (!parserId || typeof parserId !== 'string' || !/^[a-z0-9_-]+@v[0-9]+$/i.test(parserId)) {
    throw Object.assign(new Error('parserId must look like <bank>@v1'), { code: 'INVALID_PARSER_ID' });
  }
  if (typeof parserFn !== 'function') {
    throw Object.assign(new Error('parserFn must be a function'), { code: 'INVALID_PARSER_FN' });
  }
  BANK_EMAIL_PARSERS.set(parserId, parserFn);
}

function defaultExtractFields(minimalText) {
  const refMatch = minimalText.match(PAYMENT_REF_EXTRACT_RE);
  const txMatch = minimalText.match(TX_ID_EXTRACT_RE);
  const ftMatch = !txMatch ? minimalText.match(FT_TX_ID_RE) : null;
  const rawTx = txMatch ? txMatch[1] : ftMatch ? ftMatch[1] : null;
  const amtMatch = minimalText.match(AMOUNT_EXTRACT_RE);
  const acctMatch = minimalText.match(ACCT_EXTRACT_RE);
  return {
    paymentReference: refMatch ? refMatch[1].toUpperCase() : null,
    bankTransactionId: rawTx ? rawTx.replace(/[._-]+$/, '').toUpperCase() : null,
    direction: amtMatch ? (amtMatch[1] === '+' ? 'INCOMING' : amtMatch[1] === '-' ? 'OUTGOING' : 'UNKNOWN') : 'UNKNOWN',
    amountVnd: amtMatch ? normalizeWholeVndAmount(amtMatch[2]) : null,
    extractedAcct: acctMatch ? acctMatch[1].trim() : null,
  };
}

// Built-in parser: generic_vn_bank@v1
registerBankEmailParser('generic_vn_bank@v1', (minimalText) => defaultExtractFields(minimalText));

// Built-in parser: vietcombank@v1 (example versioned parser supporting "So du TK ... +1,234,000 VND ... Ma GD ...")
registerBankEmailParser('vietcombank@v1', (minimalText) => {
  const base = defaultExtractFields(minimalText);
  if (!base.bankTransactionId) {
    const vcbRef = minimalText.match(/\b(VCB[A-Z0-9]{6,32})\b/i);
    if (vcbRef) base.bankTransactionId = vcbRef[1].toUpperCase();
  }
  return base;
});

function listBankEmailParsers() {
  return [...BANK_EMAIL_PARSERS.keys()];
}

/**
 * Parses a Gmail API message metadata + minimal snippet into a canonical bank transaction event.
 * Data minimization: NEVER retains raw email HTML/body or OAuth credentials.
 */
function parseGmailBankNotification({
  message,
  trustedSenders = [],
  expectedBankBin = '',
  expectedAccountNumber = '',
  parserId = 'generic_vn_bank@v1',
}) {
  if (!message || typeof message.id !== 'string' || !message.id.trim()) {
    throw Object.assign(new Error('Gmail message.id is required for idempotency'), {
      code: 'GMAIL_MESSAGE_ID_REQUIRED',
    });
  }
  const parser = BANK_EMAIL_PARSERS.get(parserId);
  if (!parser) {
    throw Object.assign(new Error(`Unknown bank email parser: ${parserId}`), {
      code: 'UNKNOWN_BANK_EMAIL_PARSER',
    });
  }

  const headers = (message.payload && message.payload.headers) || [];
  const fromEmail = extractEmailAddress(getHeader(headers, 'From'));
  const authResults = getHeader(headers, 'Authentication-Results');
  const subject = getHeader(headers, 'Subject');
  const dateHeader = getHeader(headers, 'Date');
  const snippet = String(message.snippet || '');
  const minimalText = `${subject}\n${snippet}`.slice(0, 2000);

  const allowSet = new Set(trustedSenders.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));
  const senderTrusted = Boolean(fromEmail && allowSet.has(fromEmail) && hasPassingMailAuth(authResults));

  const parsedFields = parser(minimalText) || {};
  const paymentReference = parsedFields.paymentReference || null;
  const bankTransactionId = parsedFields.bankTransactionId || null;
  const direction = parsedFields.direction || 'UNKNOWN';
  const amountVnd = parsedFields.amountVnd || null;
  const extractedAcct = parsedFields.extractedAcct || null;

  let recipientAccountHash = null;
  if (extractedAcct && expectedBankBin) {
    recipientAccountHash = hashRecipientAccount(expectedBankBin, extractedAcct);
  } else if (expectedBankBin && expectedAccountNumber && extractedAcct === expectedAccountNumber) {
    recipientAccountHash = hashRecipientAccount(expectedBankBin, expectedAccountNumber);
  }

  const payloadHash = crypto
    .createHash('sha256')
    .update(`${parserId}|${message.id}|${fromEmail || ''}|${amountVnd || ''}|${paymentReference || ''}|${bankTransactionId || ''}`, 'utf8')
    .digest('hex');

  const occurredAtIso = dateHeader && !Number.isNaN(Date.parse(dateHeader))
    ? new Date(Date.parse(dateHeader)).toISOString()
    : new Date().toISOString();

  return Object.freeze({
    source: 'GMAIL_API',
    parserVersion: parserId,
    sourceEventId: `gmail:${message.id.trim()}`,
    bankTransactionId,
    direction,
    amountVnd,
    paymentReference,
    recipientAccountHash,
    senderTrusted,
    occurredAtIso,
    payloadHash,
  });
}

module.exports = Object.freeze({
  GMAIL_OAUTH_READONLY_SCOPE,
  registerBankEmailParser,
  listBankEmailParsers,
  extractEmailAddress,
  hasPassingMailAuth,
  validateGmailPubSubPush,
  parseGmailBankNotification,
});
