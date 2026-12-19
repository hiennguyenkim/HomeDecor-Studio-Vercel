'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeHmacSha256Hex } = require('../src/infra/cryptoSecurity');
const { startTestRuntime, CookieClient } = require('./_helpers');

test('Integration 04.1: PayOS Simulated Sandbox Webhook — HMAC 401, T1 PAID, RC-05 duplicate vs same-tx T5 REFUNDED + stock restore, stale sequence, amount mismatch, distinct tx conflict, Late T8 zero double-restore', async () => {
  const webhookSecret = 'test-payos-webhook-secret-9876543210';
  const srv = await startTestRuntime({ PAYOS_WEBHOOK_SECRET: webhookSecret });
  try {
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

    const sendSignedWebhook = async (payload, overrideSig = null) => {
      const raw = JSON.stringify(payload);
      const sig = overrideSig !== null ? overrideSig : computeHmacSha256Hex(raw, webhookSecret);
      return cust.request('/api/v1/webhooks/payos', {
        method: 'POST',
        includeCsrf: false, // CSRF-exempt HMAC endpoint
        headers: {
          'Content-Type': 'application/json',
          'X-PayOS-Signature': sig,
        },
        rawBody: raw,
      });
    };

    // Order A: Normal PayOS flow (T1 PAID -> duplicate event NOOP -> stale seq ignored -> same-tx T5 REFUNDED + stock restore)
    const p05Before = (await cust.request('/api/v1/products/p-05')).data.product.stockQuantity;
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-05', quantity: 2 } });
    const ordA = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-payos-wh-orderA' },
        body: {
          paymentMethod: 'PAYOS',
          recipientName: 'Nguyễn Minh Anh',
          phone: '0912345678',
          address: '10 Hai Bà Trưng',
          province: 'Hà Nội',
        },
      })
    ).data.order;
    assert.equal((await cust.request('/api/v1/products/p-05')).data.product.stockQuantity, p05Before - 2);

    const paidPayload = {
      webhookEventId: 'wh-evt-A-001',
      paymentTransactionId: 'payos-tx-A-100',
      orderId: ordA.id,
      eventType: 'PAYMENT_PAID',
      providerSequence: 10,
      providerEventAt: '2026-12-18T16:10:00+07:00',
      amountVnd: ordA.finalAmountVnd,
    };

    // Invalid HMAC signature rejected 401
    const badSig = await sendSignedWebhook(paidPayload, 'deadbeef'.repeat(8));
    assert.equal(badSig.status, 401);
    assert.equal(badSig.data.code, 'WEBHOOK_SIGNATURE_INVALID');

    // Valid T1 PAID
    const okPaid = await sendSignedWebhook(paidPayload);
    assert.equal(okPaid.status, 200);
    assert.equal(okPaid.data.ack, true);
    assert.equal(okPaid.data.outcome, 'APPLIED');
    assert.equal(okPaid.data.newStatus, 'PAID');

    // RC-05 Layer 1: Exact duplicate webhookEventId returns durable ACK NOOP
    const dupEvt = await sendSignedWebhook(paidPayload);
    assert.equal(dupEvt.status, 200);
    assert.equal(dupEvt.data.ack, true);
    assert.equal(dupEvt.data.outcome, 'DUPLICATE_EVENT_NOOP');

    // Stale lower providerSequence ignored safely
    const staleEvt = await sendSignedWebhook({
      ...paidPayload,
      webhookEventId: 'wh-evt-A-002-stale',
      providerSequence: 9,
    });
    assert.equal(staleEvt.status, 200);
    assert.equal(staleEvt.data.outcome, 'STALE_EVENT_IGNORED');

    // Distinct paymentTransactionId on already-paid order -> MANUAL_RECONCILIATION
    const conflictTx = await sendSignedWebhook({
      ...paidPayload,
      webhookEventId: 'wh-evt-A-003-conflict',
      paymentTransactionId: 'payos-tx-OTHER-999',
      providerSequence: 11,
    });
    assert.equal(conflictTx.status, 200);
    assert.equal(conflictTx.data.outcome, 'MANUAL_RECONCILIATION');
    assert.equal(conflictTx.data.reason, 'DISTINCT_PAYMENT_TRANSACTION_CONFLICT');

    // RC-05 Layer 2: Same paymentTransactionId with NEW webhookEventId & higher sequence progresses PAID -> REFUNDED (T5) + restores stock once
    const refundEvt = await sendSignedWebhook({
      webhookEventId: 'wh-evt-A-004-refund',
      paymentTransactionId: 'payos-tx-A-100',
      orderId: ordA.id,
      eventType: 'PAYMENT_REFUNDED',
      providerSequence: 12,
      providerEventAt: '2026-12-18T16:12:00+07:00',
      amountVnd: ordA.finalAmountVnd,
    });
    assert.equal(refundEvt.status, 200);
    assert.equal(refundEvt.data.outcome, 'APPLIED');
    assert.equal(refundEvt.data.newStatus, 'REFUNDED');
    assert.equal(refundEvt.data.restoredStock, true);
    assert.equal((await cust.request('/api/v1/products/p-05')).data.product.stockQuantity, p05Before);

    // Order B: Amount mismatch -> MISMATCH_AMOUNT; then Customer cancel -> Late PayOS Webhook T8 (CANCELLED -> REFUNDED, ZERO double stock restore!)
    const p06Before = (await cust.request('/api/v1/products/p-06')).data.product.stockQuantity;
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-06', quantity: 1 } });
    const ordB = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-payos-wh-orderB' },
        body: {
          paymentMethod: 'PAYOS',
          recipientName: 'Nguyễn Minh Anh',
          phone: '0912345678',
          address: '10 Hai Bà Trưng',
          province: 'Hà Nội',
        },
      })
    ).data.order;

    const mismatch = await sendSignedWebhook({
      webhookEventId: 'wh-evt-B-mismatch',
      paymentTransactionId: 'payos-tx-B-100',
      orderId: ordB.id,
      eventType: 'PAYMENT_PAID',
      providerSequence: 1,
      providerEventAt: '2026-12-18T16:13:00+07:00',
      amountVnd: '1000',
    });
    assert.equal(mismatch.status, 200);
    assert.equal(mismatch.data.outcome, 'MANUAL_RECONCILIATION');
    assert.equal(mismatch.data.reason, 'AMOUNT_MISMATCH');

    // Customer cancels PENDING order -> stock restored back to p06Before
    const cancelB = await cust.request(`/api/v1/orders/${ordB.id}/cancel`, { method: 'POST', body: {} });
    assert.equal(cancelB.status, 200);
    assert.equal(cancelB.data.restoredStock, true);
    assert.equal((await cust.request('/api/v1/products/p-06')).data.product.stockQuantity, p06Before);

    // Late PayOS PAYMENT_PAID arrives on CANCELLED order -> T8 CANCELLED -> REFUNDED, stock MUST NOT double restore!
    const lateT8 = await sendSignedWebhook({
      webhookEventId: 'wh-evt-B-late-t8',
      paymentTransactionId: 'payos-tx-B-100',
      orderId: ordB.id,
      eventType: 'PAYMENT_PAID',
      providerSequence: 2,
      providerEventAt: '2026-12-18T16:25:00+07:00',
      amountVnd: ordB.finalAmountVnd,
    });
    assert.equal(lateT8.status, 200);
    assert.equal(lateT8.data.outcome, 'LATE_WEBHOOK_REFUND_T8');
    assert.equal(lateT8.data.newStatus, 'REFUNDED');
    assert.equal((await cust.request('/api/v1/products/p-06')).data.product.stockQuantity, p06Before);
  } finally {
    await srv.stop();
  }
});

test('Integration 04.2: RC-03 Outbox CAS fencing, stale fence ignored, retry to DEAD_LETTER, and Admin DLQ replay', async () => {
  const srv = await startTestRuntime();
  try {
    const repo = srv.runtime.repository;
    const worker = srv.runtime.services.outboxWorkerService;
    const admin = new CookieClient(srv.baseUrl);
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');

    // Insert synthetic outbox event with maxRetries=2
    const ev = await repo.insertOutboxEvent({
      aggregateType: 'ORDER',
      aggregateId: 'ord-outbox-test',
      eventType: 'ORDER_NOTIFICATION',
      idempotencyKey: 'outbox-test-key-1',
      payload: { hello: 'world' },
      maxRetries: 2,
    });

    // Claim & verify stale fence token (old token) is rejected
    const claimed = await repo.claimNextPendingOutboxEvent('worker-1');
    assert.equal(claimed.fencingToken, 1);
    const staleRes = await repo.markOutboxPublishedWithFence(claimed.id, 0);
    assert.equal(staleRes.affectedRows, 0);

    // Fail twice using valid fence -> transitions to DEAD_LETTER
    await repo.markOutboxFailureWithFence(claimed.id, claimed.fencingToken, 'transient error 1');
    const r2 = await worker.processOne({
      workerId: 'worker-2',
      customDispatcher: async () => {
        throw new Error('permanent downstream timeout');
      },
    });
    assert.equal(r2.status, 'DEAD_LETTER');

    // Admin replays DEAD_LETTER back to PENDING via HTTP API, then drains successfully
    const replayRes = await admin.request(`/api/v1/admin/outbox/${ev.id}/replay`, { method: 'POST', body: {} });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.data.outboxEvent.status, 'PENDING');

    const drainRes = await admin.request('/api/v1/admin/outbox/drain', { method: 'POST', body: {} });
    assert.equal(drainRes.status, 200);
    assert.ok(drainRes.data.processed.some((p) => p.id === ev.id && p.status === 'PUBLISHED'));
  } finally {
    await srv.stop();
  }
});

test('Integration 04.3: Preview Studio Fit Check, Scale Layout, Strict Draft Whitelist + CRUD + IDOR 403, Purchase Handoff, Upload Validation, Admin Stock & Metrics RBAC', async () => {
  const srv = await startTestRuntime();
  try {
    const cust = new CookieClient(srv.baseUrl);
    const otherCust = new CookieClient(srv.baseUrl);
    const admin = new CookieClient(srv.baseUrl);

    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');
    await otherCust.initSession();
    await otherCust.request('/api/v1/auth/register', {
      method: 'POST',
      body: {
        email: 'studio.other@example.vn',
        password: 'OtherPassword#2026',
        fullName: 'Người Dùng Studio 2',
        privacyNoticeAccepted: true,
      },
    });

    // Wall Fit Check API
    const fitRes = await cust.request('/api/v1/studio/fit-check', {
      method: 'POST',
      body: { productLengthCm: 220, productDepthCm: 92, room: { preset: 'STUDIO' } },
    });
    assert.equal(fitRes.status, 200);
    assert.equal(fitRes.data.wallRatio.status, 'IDEAL');

    // Scale Layout API
    const scaleRes = await cust.request('/api/v1/studio/scale-layout', {
      method: 'POST',
      body: {
        viewportWidthPx: 840,
        viewportHeightPx: 500,
        roomWidthCm: 420,
        items: [{ xRatio: 0.2, yRatio: 0.5, widthCm: 220, heightCm: 84 }],
      },
    });
    assert.equal(scaleRes.status, 200);
    assert.equal(scaleRes.data.scale.pxPerCm, 2);
    assert.equal(scaleRes.data.items[0].displayWidthPx, 440);

    // Draft whitelist rejects forbidden base64 image field
    const badDraft = await cust.request('/api/v1/studio/drafts', {
      method: 'POST',
      body: {
        name: 'Bad Draft',
        draft: {
          schemaVersion: 1,
          roomPresetId: 'LIVING_ROOM',
          roomWidthCm: 420,
          backgroundUrl: 'data:image/png;base64,AAAA',
          items: [],
        },
      },
    });
    assert.equal(badDraft.status, 400);
    assert.equal(badDraft.data.code, 'FORBIDDEN_UPLOAD_OR_IMAGE_DATA');

    // Valid Draft save -> list -> IDOR delete blocked 403 -> owner delete 200
    const saved = await cust.request('/api/v1/studio/drafts', {
      method: 'POST',
      body: {
        name: 'Phòng khách Scandinavian',
        draft: {
          schemaVersion: 1,
          roomPresetId: 'LIVING_ROOM',
          roomWidthCm: 420,
          items: [
            { isPreset: true, presetObjectCode: 'TV_55', xRatio: 0.35, yRatio: 0.2, widthCm: 123, heightCm: 71 },
            { isPreset: false, productId: 'p-01', xRatio: 0.2, yRatio: 0.55, widthCm: 220, heightCm: 84 },
          ],
        },
      },
    });
    assert.equal(saved.status, 201);
    const draftId = saved.data.draft.id;

    const idorDel = await otherCust.request(`/api/v1/studio/drafts/${draftId}`, { method: 'DELETE' });
    assert.equal(idorDel.status, 403);

    // Purchase Handoff filters out TV_55 preset and adds p-01 to customer's cart
    const handoff = await cust.request('/api/v1/studio/handoff', {
      method: 'POST',
      body: {
        addToCart: true,
        items: [
          { isPreset: true, presetObjectCode: 'TV_55' },
          { isPreset: false, productId: 'p-01' },
        ],
      },
    });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.data.handoff.excludedPresetCount, 1);
    assert.equal(handoff.data.handoff.items.length, 1);
    assert.equal(handoff.data.cart.totalUnits, 1);

    const ownDel = await cust.request(`/api/v1/studio/drafts/${draftId}`, { method: 'DELETE' });
    assert.equal(ownDel.status, 200);

    // Room Upload validation API (valid PNG vs forged payload)
    const pngBase64 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]).toString('base64');
    const upOk = await cust.request('/api/v1/studio/upload-validate', {
      method: 'POST',
      body: { imageBase64: pngBase64, declaredMimeType: 'image/png', filename: 'room.png', widthPx: 2000, heightPx: 1000 },
    });
    assert.equal(upOk.status, 201);
    assert.ok(upOk.data.upload.qualitySignals.includes('WIDE_ASPECT_RATIO_ABOVE_1_8'));
    assert.ok(upOk.data.upload.userId && upOk.data.upload.guestToken === null);

    const upBad = await cust.request('/api/v1/studio/upload-validate', {
      method: 'POST',
      body: { imageBase64: Buffer.from('<script>alert(1)</script>').toString('base64'), declaredMimeType: 'image/jpeg', filename: 'evil.jpg' },
    });
    assert.equal(upBad.status, 400);

    // Admin Stock Adjust (+5 succeeds, -9999 negative stock blocked 409) & Metrics RBAC
    const adjOk = await admin.request('/api/v1/admin/products/p-07/stock', {
      method: 'POST',
      body: { deltaQuantity: 5, note: 'Restock test' },
    });
    assert.equal(adjOk.status, 200);
    assert.equal(adjOk.data.inventoryLog.reason, 'ADMIN_ADJUST');

    const adjNeg = await admin.request('/api/v1/admin/products/p-07/stock', {
      method: 'POST',
      body: { deltaQuantity: -9999, note: 'Invalid negative' },
    });
    assert.equal(adjNeg.status, 409);
    assert.equal(adjNeg.data.code, 'NEGATIVE_STOCK_FORBIDDEN');

    // Bounded array > 100 rejected
    const over100 = await admin.request('/api/v1/admin/products/batch-check', {
      method: 'POST',
      body: { productIds: Array.from({ length: 101 }, (_, i) => `p-${i}`) },
    });
    assert.equal(over100.status, 400);

    // Metrics RBAC: customer 403, admin 200
    assert.equal((await cust.request('/api/v1/metrics')).status, 403);
    const metricsOk = await admin.request('/api/v1/metrics');
    assert.equal(metricsOk.status, 200);
    assert.ok(metricsOk.data.metrics.counters.httpRequestsTotal > 0);
  } finally {
    await srv.stop();
  }
});
