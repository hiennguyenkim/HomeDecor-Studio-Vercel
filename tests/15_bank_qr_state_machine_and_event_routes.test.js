'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { computeHmacSha256Hex } = require('../src/infra/cryptoSecurity');
const { evaluateOrderTransition, ORDER_STATUSES, PAYMENT_METHODS } = require('../src/domain/orderStateMachine');
const vercelHandler = require('../api/index');

const ROOT = path.resolve(__dirname, '..');

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => vercelHandler(req, res));
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

describe('15 — HDS-VERCEL-FREE-01 (BANK_TRANSFER_QR State Machine, Event-Driven Webhooks & TiDB CHECK Candidate)', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    vercelHandler.__resetForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  it('15.1 Order state machine enforces T1/T3/T4/T5/T6/T7/T8 for BANK_TRANSFER_QR and blocks T2/T9/CANCELLED->PAID', () => {
    assert.equal(PAYMENT_METHODS.BANK_TRANSFER_QR, 'BANK_TRANSFER_QR');
    assert.equal(evaluateOrderTransition({ fromStatus: 'PENDING', toStatus: 'PAID', paymentMethod: 'BANK_TRANSFER_QR' }).transitionId, 'T1');
    assert.equal(evaluateOrderTransition({ fromStatus: 'PENDING', toStatus: 'CANCELLED', paymentMethod: 'BANK_TRANSFER_QR' }).transitionId, 'T3');
    assert.equal(evaluateOrderTransition({ fromStatus: 'PAID', toStatus: 'SHIPPING', paymentMethod: 'BANK_TRANSFER_QR', trackingCode: 'GHN123' }).transitionId, 'T4');
    assert.equal(evaluateOrderTransition({ fromStatus: 'PAID', toStatus: 'REFUNDED', paymentMethod: 'BANK_TRANSFER_QR' }).transitionId, 'T5');
    assert.equal(evaluateOrderTransition({ fromStatus: 'SHIPPING', toStatus: 'COMPLETED', paymentMethod: 'BANK_TRANSFER_QR' }).transitionId, 'T6');
    assert.equal(evaluateOrderTransition({ fromStatus: 'CANCELLED', toStatus: 'REFUNDED', paymentMethod: 'BANK_TRANSFER_QR', isLateWebhook: true }).transitionId, 'T8');
    assert.equal(evaluateOrderTransition({ fromStatus: 'PAID', toStatus: 'PAID', paymentMethod: 'BANK_TRANSFER_QR' }).idempotentNoop, true);

    assert.throws(
      () => evaluateOrderTransition({ fromStatus: 'PENDING', toStatus: 'SHIPPING', paymentMethod: 'BANK_TRANSFER_QR', trackingCode: 'GHN123' }),
      /not permitted/i
    );
    assert.throws(
      () => evaluateOrderTransition({ fromStatus: ORDER_STATUSES.COMPLETED, toStatus: ORDER_STATUSES.REFUNDED, paymentMethod: 'BANK_TRANSFER_QR' }),
      (err) => err && err.code === 'TRANSITION_9_UNRESOLVED_PHASE1'
    );
    assert.throws(
      () => evaluateOrderTransition({ fromStatus: ORDER_STATUSES.CANCELLED, toStatus: ORDER_STATUSES.PAID, paymentMethod: 'BANK_TRANSFER_QR' }),
      (err) => err && err.code === 'PROPOSED_TRANSITION_NOT_APPROVED'
    );
  });

  it('15.2 Event-driven /api/v1/webhooks/bank & /gmail-pubsub fail closed (503) when unconfigured', async () => {
    process.env.NODE_ENV = 'development';
    process.env.STORAGE_DRIVER = 'memory';
    process.env.DB_ENABLED = 'false';
    process.env.RATE_LIMIT_ENABLED = 'false';
    delete process.env.BANK_WEBHOOK_SECRET;
    delete process.env.GMAIL_PUBSUB_EXPECTED_EMAIL;

    const { server, baseUrl } = await startServer();
    try {
      const bank = await fetch(`${baseUrl}/api/v1/webhooks/bank`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(bank.status, 503);

      const gmail = await fetch(`${baseUrl}/api/v1/webhooks/gmail-pubsub`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(gmail.status, 503);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('15.3 Configured /api/v1/webhooks/bank validates HMAC & /gmail-pubsub validates mailbox identity', async () => {
    const secret = 'event-bank-webhook-secret-32-chars!!';
    process.env.NODE_ENV = 'development';
    process.env.STORAGE_DRIVER = 'memory';
    process.env.DB_ENABLED = 'false';
    process.env.RATE_LIMIT_ENABLED = 'false';
    process.env.BANK_WEBHOOK_SECRET = secret;
    process.env.GMAIL_PUBSUB_EXPECTED_EMAIL = 'alerts@homedecor.test';
    process.env.FEATURE_BANK_TRANSFER_QR = 'false';

    const { server, baseUrl } = await startServer();
    try {
      const raw = JSON.stringify({
        id: 'evt-bank-15',
        transferType: 'in',
        transferAmount: 500000,
        content: 'HDS261220K7M4P9XR',
        referenceCode: 'FT1500001',
        accountNumber: '0123456789',
        bankBin: '970436',
      });
      const bad = await fetch(`${baseUrl}/api/v1/webhooks/bank`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bank-signature': '0'.repeat(64) },
        body: raw,
      });
      assert.equal(bad.status, 401);

      const sig = computeHmacSha256Hex(raw, secret);
      const ok = await fetch(`${baseUrl}/api/v1/webhooks/bank`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bank-signature': sig },
        body: raw,
      });
      assert.equal(ok.status, 202);
      const okJson = await ok.json();
      assert.equal(okJson.sourceEventId, 'webhook:evt-bank-15');
      assert.equal(okJson.accepted, false); // FEATURE_BANK_TRANSFER_QR stays OFF pending migration 004

      const badMailbox = await fetch(`${baseUrl}/api/v1/webhooks/gmail-pubsub`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: { data: Buffer.from(JSON.stringify({ emailAddress: 'evil@other.test', historyId: '99' })).toString('base64') },
        }),
      });
      assert.equal(badMailbox.status, 403);

      const goodMailbox = await fetch(`${baseUrl}/api/v1/webhooks/gmail-pubsub`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message: { messageId: 'ps-15', data: Buffer.from(JSON.stringify({ emailAddress: 'alerts@homedecor.test', historyId: '4567' })).toString('base64') },
        }),
      });
      assert.equal(goodMailbox.status, 200);
      assert.equal((await goodMailbox.json()).historyId, '4567');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('15.4 TiDB 003 includes candidate DB-level CHECK XOR constraint alongside 0 CREATE TRIGGER statements (no literal \\r\\n)', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'database/tidb/003_preview_outbox_audit_assets.sql'), 'utf8');
    assert.equal(sql.includes('\\r\\n'), false, 'database/tidb/003 must not contain literal escaped \\r\\n');
    const codeLines = sql.split(/\r?\n/).filter((l) => !l.trim().startsWith('--'));
    assert.equal(codeLines.some((l) => /CREATE\s+TRIGGER/i.test(l)), false);
    assert.equal(sql.includes('trg_uploaded_rooms_bu_xor') && !codeLines.some((l) => /trg_uploaded_rooms_bu_xor/i.test(l)), true);
    assert.equal(codeLines.some((l) => /chk_uploaded_rooms_xor/i.test(l)), true);
  });
});
