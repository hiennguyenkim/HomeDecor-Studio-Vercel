'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeHmacSha256Hex } = require('../src/infra/cryptoSecurity');
const {
  PAYMENT_REF_RE,
  generatePaymentReference,
  verifyEmvVietQrCrc,
  createBankTransferPaymentIntent,
} = require('../src/domain/vietQrAndBankRef');
const {
  GMAIL_OAUTH_READONLY_SCOPE,
  validateGmailPubSubPush,
  parseGmailBankNotification,
} = require('../src/infra/gmailReconciliationAdapter');
const { parseAndVerifyBankWebhook } = require('../src/infra/bankWebhookAdapter');
const {
  RECONCILIATION_OUTCOMES,
  createUnifiedPaymentVerificationEngine,
} = require('../src/services/unifiedPaymentVerificationEngine');

const BANK_BIN = '970436'; // Vietcombank NAPAS BIN (fixture only)
const ACCT_NUM = '0123456789'; // Synthetic test fixture only
const TRUSTED_SENDER = 'alerts@example-bank.test';
const WEBHOOK_SECRET = 'bank-webhook-test-secret-32-chars-ok';

function createInMemoryPaymentStore() {
  let queue = Promise.resolve();
  const orders = new Map();
  const payments = new Map();
  const paymentsByRef = new Map();
  const notifications = new Map();
  const audits = [];
  const outbox = [];

  function seedIntent(intent) {
    orders.set(intent.orderId, {
      id: intent.orderId,
      status: 'PENDING',
      paymentMethod: 'BANK_TRANSFER_QR',
      reconciliationStatus: 'NONE',
    });
    const pay = {
      id: `pay-${intent.orderId}`,
      orderId: intent.orderId,
      method: 'BANK_TRANSFER_QR',
      status: 'PENDING',
      paymentReference: intent.paymentReference,
      expectedAmountVnd: intent.expectedAmountVnd,
      amountVnd: intent.expectedAmountVnd,
      expiresAtMs: intent.expiresAtMs,
      transactionId: null,
      reconciliationSource: 'NONE',
    };
    payments.set(pay.id, pay);
    paymentsByRef.set(intent.paymentReference, pay);
  }

  async function withTransaction(fn) {
    const run = queue.then(async () => {
      const tx = {
        async findBankNotificationBySourceEventId(id) {
          return notifications.get(id) || null;
        },
        async findAppliedBankTransactionById(txId) {
          for (const n of notifications.values()) {
            if (n.bankTransactionId === txId && n.outcome === 'APPLIED') return n;
          }
          return null;
        },
        async findPaymentIntentByReference(ref) {
          const payment = paymentsByRef.get(ref);
          if (!payment) return null;
          const order = orders.get(payment.orderId);
          return order ? { order, payment } : null;
        },
        async recordBankNotification(rec) {
          notifications.set(rec.sourceEventId, { ...rec });
        },
        async markOrderManualReview(orderId, reconStatus) {
          const o = orders.get(orderId);
          if (o) o.reconciliationStatus = reconStatus;
        },
        async applyBankTransferPayment({ orderId, paymentId, bankTransactionId, reconciliationSource }) {
          const o = orders.get(orderId);
          const p = payments.get(paymentId);
          o.status = 'PAID';
          o.reconciliationStatus = 'AUTO_MATCHED';
          p.status = 'PAID';
          p.transactionId = bankTransactionId;
          p.reconciliationSource = reconciliationSource;
        },
        async appendAuditEvent(ev) {
          audits.push(ev);
        },
        async enqueueOutboxEvent(ev) {
          outbox.push(ev);
        },
      };
      return fn(tx);
    });
    queue = run.catch(() => {});
    return run;
  }

  return { seedIntent, withTransaction, orders, payments, notifications, audits, outbox };
}

function makeSignedWebhookRaw(payload, secret = WEBHOOK_SECRET) {
  const rawBody = JSON.stringify(payload);
  return { rawBody, signatureHeader: computeHmacSha256Hex(rawBody, secret) };
}

function makeGmailMsg({
  id,
  from = TRUSTED_SENDER,
  authResults = 'mx.google.com; dkim=pass header.i=@example-bank.test; spf=pass smtp.mailfrom=example-bank.test',
  subject = 'Bien dong so du',
  snippet,
  bodyHtml = '<html><body>FULL_SECRET_HTML_SHOULD_NOT_BE_STORED</body></html>',
}) {
  return {
    id,
    snippet,
    payload: {
      headers: [
        { name: 'From', value: from },
        { name: 'Authentication-Results', value: authResults },
        { name: 'Subject', value: subject },
        { name: 'Date', value: 'Sun, 20 Dec 2026 03:00:00 +0700' },
      ],
      body: { data: Buffer.from(bodyHtml, 'utf8').toString('base64') },
    },
  };
}

describe('13 — HDS-VERCEL-01 (Bank Transfer QR, Gmail API Adapter, Bank Webhook & Unified Engine)', () => {
  it('13.1 Generates unique unpredictable payment references and valid CRC-16 EMVCo VietQR (never auto-PAID)', () => {
    const refs = new Set();
    for (let i = 0; i < 200; i += 1) {
      const ref = generatePaymentReference({ nowMs: Date.UTC(2026, 11, 20, 3, 0, 0) });
      assert.match(ref, PAYMENT_REF_RE);
      assert.equal(refs.has(ref), false);
      refs.add(ref);
    }

    const intent = createBankTransferPaymentIntent({
      orderId: 'ord-qr-1',
      amountVnd: '12900000',
      bankBin: BANK_BIN,
      accountNumber: ACCT_NUM,
      nowMs: Date.UTC(2026, 11, 20, 3, 0, 0),
    });
    assert.equal(intent.status, 'PENDING');
    assert.equal(intent.isSettled, false);
    assert.equal(intent.beneficiaryAccountMasked, '******6789');
    assert.equal(verifyEmvVietQrCrc(intent.qrPayload), true);
    assert.equal(intent.qrPayload.includes('5303704'), true);
    assert.equal(intent.qrPayload.includes('12900000'), true);
    assert.equal(intent.qrPayload.includes(intent.paymentReference), true);
    assert.equal(verifyEmvVietQrCrc(`${intent.qrPayload.slice(0, -1)}X`), false);
  });

  it('13.2 Exact Bank Webhook match transitions PENDING -> PAID atomically with audit & outbox', async () => {
    const store = createInMemoryPaymentStore();
    const now = Date.UTC(2026, 11, 20, 3, 0, 0);
    const intent = createBankTransferPaymentIntent({
      orderId: 'ord-ok',
      amountVnd: '2500000',
      bankBin: BANK_BIN,
      accountNumber: ACCT_NUM,
      nowMs: now,
    });
    store.seedIntent(intent);

    const engine = createUnifiedPaymentVerificationEngine({
      store,
      expectedBankBin: BANK_BIN,
      expectedAccountNumber: ACCT_NUM,
    });

    const { rawBody, signatureHeader } = makeSignedWebhookRaw({
      id: 'evt-ok-1',
      transferType: 'in',
      transferAmount: 2500000,
      content: `Chuyen tien don ${intent.paymentReference}`,
      referenceCode: 'FT2612200001',
      accountNumber: ACCT_NUM,
      bankBin: BANK_BIN,
      transactionDate: '2026-12-20T03:01:00+07:00',
    });
    const ev = parseAndVerifyBankWebhook({ rawBody, signatureHeader, webhookSecret: WEBHOOK_SECRET, expectedBankBin: BANK_BIN });
    const res = await engine.processNormalizedEvent(ev, { nowMs: now + 60_000 });

    assert.equal(res.outcome, RECONCILIATION_OUTCOMES.APPLIED);
    assert.equal(store.orders.get('ord-ok').status, 'PAID');
    assert.equal(store.payments.get('pay-ord-ok').reconciliationSource, 'BANK_WEBHOOK');
    assert.equal(store.audits.length, 1);
    assert.equal(store.outbox.length, 1);

    // Webhook HMAC tamper rejected with 401
    assert.throws(
      () => parseAndVerifyBankWebhook({ rawBody, signatureHeader: '0'.repeat(64), webhookSecret: WEBHOOK_SECRET }),
      (err) => err && err.statusCode === 401 && err.code === 'BANK_WEBHOOK_SIGNATURE_INVALID'
    );
  });

  it('13.3 Wrong amount (partial & overpayment), wrong reference, wrong beneficiary, outgoing transfer never auto-PAID', async () => {
    const store = createInMemoryPaymentStore();
    const now = Date.UTC(2026, 11, 20, 3, 0, 0);
    const intent = createBankTransferPaymentIntent({
      orderId: 'ord-neg',
      amountVnd: '1000000',
      bankBin: BANK_BIN,
      accountNumber: ACCT_NUM,
      nowMs: now,
    });
    store.seedIntent(intent);

    const engine = createUnifiedPaymentVerificationEngine({
      store,
      expectedBankBin: BANK_BIN,
      expectedAccountNumber: ACCT_NUM,
    });

    const cases = [
      { id: 'e-part', tx: 'FT_PART', amt: 999000, ref: intent.paymentReference, acct: ACCT_NUM, type: 'in', expect: 'AMOUNT_MISMATCH' },
      { id: 'e-over', tx: 'FT_OVER', amt: 1005000, ref: intent.paymentReference, acct: ACCT_NUM, type: 'in', expect: 'AMOUNT_MISMATCH' },
      { id: 'e-ref', tx: 'FT_REF', amt: 1000000, ref: 'HDS261220ZZZZZZZZ', acct: ACCT_NUM, type: 'in', expect: 'UNMATCHED_REFERENCE' },
      { id: 'e-acct', tx: 'FT_ACCT', amt: 1000000, ref: intent.paymentReference, acct: '9999999999', type: 'in', expect: 'WRONG_BENEFICIARY' },
      { id: 'e-out', tx: 'FT_OUT', amt: 1000000, ref: intent.paymentReference, acct: ACCT_NUM, type: 'out', expect: 'IGNORED_OUTGOING' },
    ];

    for (const c of cases) {
      const { rawBody, signatureHeader } = makeSignedWebhookRaw({
        id: c.id,
        transferType: c.type,
        transferAmount: c.amt,
        content: `TT ${c.ref}`,
        referenceCode: c.tx,
        accountNumber: c.acct,
        bankBin: BANK_BIN,
      });
      const ev = parseAndVerifyBankWebhook({ rawBody, signatureHeader, webhookSecret: WEBHOOK_SECRET, expectedBankBin: BANK_BIN });
      const res = await engine.processNormalizedEvent(ev, { nowMs: now + 30_000 });
      assert.equal(res.outcome, c.expect, `Failed case ${c.id}`);
      assert.equal(store.orders.get('ord-neg').status, 'PENDING');
    }
    assert.equal(store.orders.get('ord-neg').reconciliationStatus, 'MISMATCH_AMOUNT');
    assert.equal(store.audits.length, 0);
  });

  it('13.4 Gmail API adapter enforces read-only scope, sender allowlist, SPF/DKIM, Pub/Sub check, and zero raw body persistence', async () => {
    assert.equal(GMAIL_OAUTH_READONLY_SCOPE, 'https://www.googleapis.com/auth/gmail.readonly');

    const pushOk = validateGmailPubSubPush({
      body: {
        message: {
          messageId: 'ps-1',
          data: Buffer.from(JSON.stringify({ emailAddress: 'bank-alerts@homedecor.test', historyId: '123456' })).toString('base64'),
        },
      },
      expectedEmailAddress: 'bank-alerts@homedecor.test',
    });
    assert.equal(pushOk.valid, true);
    assert.equal(pushOk.historyId, '123456');

    const pushBad = validateGmailPubSubPush({
      body: {
        message: {
          data: Buffer.from(JSON.stringify({ emailAddress: 'attacker@evil.test', historyId: '123' })).toString('base64'),
        },
      },
      expectedEmailAddress: 'bank-alerts@homedecor.test',
    });
    assert.equal(pushBad.valid, false);

    const store = createInMemoryPaymentStore();
    const now = Date.UTC(2026, 11, 20, 3, 0, 0);
    const intent = createBankTransferPaymentIntent({
      orderId: 'ord-gm',
      amountVnd: '3200000',
      bankBin: BANK_BIN,
      accountNumber: ACCT_NUM,
      nowMs: now,
    });
    store.seedIntent(intent);

    const engine = createUnifiedPaymentVerificationEngine({
      store,
      expectedBankBin: BANK_BIN,
      expectedAccountNumber: ACCT_NUM,
    });

    // Spoofed sender -> UNTRUSTED_SOURCE
    const spoofEv = parseGmailBankNotification({
      message: makeGmailMsg({
        id: 'gm-spoof',
        from: 'spoof@attacker.test',
        snippet: `TK ${ACCT_NUM} +3,200,000 VND MaGD FTGM00001 Noi dung ${intent.paymentReference}`,
      }),
      trustedSenders: [TRUSTED_SENDER],
      expectedBankBin: BANK_BIN,
      expectedAccountNumber: ACCT_NUM,
    });
    assert.equal((await engine.processNormalizedEvent(spoofEv, { nowMs: now + 10_000 })).outcome, 'UNTRUSTED_SOURCE');

    // Trusted sender but failed SPF/DKIM -> UNTRUSTED_SOURCE
    const failAuthEv = parseGmailBankNotification({
      message: makeGmailMsg({
        id: 'gm-badauth',
        authResults: 'mx.google.com; dkim=fail; spf=softfail',
        snippet: `TK ${ACCT_NUM} +3,200,000 VND MaGD FTGM00001 Noi dung ${intent.paymentReference}`,
      }),
      trustedSenders: [TRUSTED_SENDER],
      expectedBankBin: BANK_BIN,
      expectedAccountNumber: ACCT_NUM,
    });
    assert.equal((await engine.processNormalizedEvent(failAuthEv, { nowMs: now + 10_000 })).outcome, 'UNTRUSTED_SOURCE');
    assert.equal(store.orders.get('ord-gm').status, 'PENDING');

    // Legitimate trusted email -> APPLIED, no raw HTML stored
    const validEv = parseGmailBankNotification({
      message: makeGmailMsg({
        id: 'gm-valid',
        snippet: `TK ${ACCT_NUM} +3,200,000 VND MaGD FTGM00001 Noi dung ${intent.paymentReference}`,
      }),
      trustedSenders: [TRUSTED_SENDER],
      expectedBankBin: BANK_BIN,
      expectedAccountNumber: ACCT_NUM,
    });
    assert.equal((await engine.processNormalizedEvent(validEv, { nowMs: now + 10_000 })).outcome, 'APPLIED');
    assert.equal(store.orders.get('ord-gm').status, 'PAID');
    assert.equal(store.payments.get('pay-ord-gm').reconciliationSource, 'GMAIL_API');
    assert.equal(JSON.stringify(store.notifications.get('gmail:gm-valid')).includes('FULL_SECRET_HTML'), false);

    // Duplicate Gmail message -> DUPLICATE_SOURCE_EVENT
    assert.equal(
      (await engine.processNormalizedEvent(validEv, { nowMs: now + 20_000 })).outcome,
      'DUPLICATE_SOURCE_EVENT'
    );
  });

  it('13.5 Cross-source deduplication & concurrent race (Webhook + Gmail for exact same bank tx)', async () => {
    const store = createInMemoryPaymentStore();
    const now = Date.UTC(2026, 11, 20, 3, 0, 0);
    const intent = createBankTransferPaymentIntent({
      orderId: 'ord-race',
      amountVnd: '4500000',
      bankBin: BANK_BIN,
      accountNumber: ACCT_NUM,
      nowMs: now,
    });
    store.seedIntent(intent);
    const engine = createUnifiedPaymentVerificationEngine({
      store,
      expectedBankBin: BANK_BIN,
      expectedAccountNumber: ACCT_NUM,
    });

    const { rawBody, signatureHeader } = makeSignedWebhookRaw({
      id: 'wh-race-1',
      transferType: 'in',
      transferAmount: 4500000,
      content: intent.paymentReference,
      referenceCode: 'FTRACE998877',
      accountNumber: ACCT_NUM,
      bankBin: BANK_BIN,
    });
    const whEv = parseAndVerifyBankWebhook({ rawBody, signatureHeader, webhookSecret: WEBHOOK_SECRET, expectedBankBin: BANK_BIN });
    const gmEv = parseGmailBankNotification({
      message: makeGmailMsg({
        id: 'gm-race-1',
        snippet: `TK ${ACCT_NUM} +4,500,000 VND MaGD FTRACE998877 Noi dung ${intent.paymentReference}`,
      }),
      trustedSenders: [TRUSTED_SENDER],
      expectedBankBin: BANK_BIN,
      expectedAccountNumber: ACCT_NUM,
    });

    // Fire BOTH concurrently
    const [r1, r2] = await Promise.all([
      engine.processNormalizedEvent(whEv, { nowMs: now + 5_000 }),
      engine.processNormalizedEvent(gmEv, { nowMs: now + 5_000 }),
    ]);
    const outcomes = [r1.outcome, r2.outcome].sort();
    assert.deepEqual(outcomes, ['APPLIED', 'DUPLICATE_BANK_TX']);
    assert.equal(store.audits.length, 1);
    assert.equal(store.outbox.length, 1);

    // Retry same webhook event -> DUPLICATE_SOURCE_EVENT
    assert.equal((await engine.processNormalizedEvent(whEv, { nowMs: now + 6_000 })).outcome, 'DUPLICATE_SOURCE_EVENT');
  });

  it('13.6 Expired payment intent routes to MANUAL_REVIEW (never auto-PAID) & unified draft 004 stays unapplied', async () => {
    const store = createInMemoryPaymentStore();
    const now = Date.UTC(2026, 11, 20, 3, 0, 0);
    const intent = createBankTransferPaymentIntent({
      orderId: 'ord-exp',
      amountVnd: '750000',
      bankBin: BANK_BIN,
      accountNumber: ACCT_NUM,
      ttlMs: 15 * 60 * 1000,
      nowMs: now,
    });
    store.seedIntent(intent);
    const engine = createUnifiedPaymentVerificationEngine({
      store,
      expectedBankBin: BANK_BIN,
      expectedAccountNumber: ACCT_NUM,
    });

    const { rawBody, signatureHeader } = makeSignedWebhookRaw({
      id: 'wh-exp-1',
      transferType: 'in',
      transferAmount: 750000,
      content: intent.paymentReference,
      referenceCode: 'FTEXP000123',
      accountNumber: ACCT_NUM,
      bankBin: BANK_BIN,
    });
    const ev = parseAndVerifyBankWebhook({ rawBody, signatureHeader, webhookSecret: WEBHOOK_SECRET, expectedBankBin: BANK_BIN });
    const res = await engine.processNormalizedEvent(ev, { nowMs: intent.expiresAtMs + 60_000 });
    assert.equal(res.outcome, 'PAYMENT_EXPIRED');
    assert.equal(store.orders.get('ord-exp').status, 'PENDING');
    assert.equal(store.orders.get('ord-exp').reconciliationStatus, 'MANUAL_REVIEW');

    // Confirm unified migration 004 exists ONLY as draft outside database/migrations/
    const root = path.resolve(__dirname, '..');
    assert.ok(fs.existsSync(path.join(root, 'docs/proposed_migrations/004_unified_payments_bank_qr_and_payos_live.sql')));
    assert.equal(fs.existsSync(path.join(root, 'docs/proposed_migrations/004_payos_live_payments.sql')), false);
    assert.equal(fs.existsSync(path.join(root, 'database/migrations/004_unified_payments_bank_qr_and_payos_live.sql')), false);
  });
});
