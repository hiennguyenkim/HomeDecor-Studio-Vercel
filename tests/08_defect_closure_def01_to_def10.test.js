'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ODG06_ASSET_SLOTS_47 } = require('../src/config/catalogSeedData');
const { evaluateOdg06AssetReadiness, pngSupportsTransparency } = require('../ops/scripts/verify_odg06_assets');
const { createBackgroundWorker } = require('../src/workers/backgroundWorker');
const { createMetricsRegistry } = require('../src/infra/metricsRegistry');
const { startTestRuntime, CookieClient } = require('./_helpers');

const RC_ROOT = path.resolve(__dirname, '..');

function buildPngChunk(type, dataBuf) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4); // structural CRC placeholder (parser checks chunk boundaries)
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function buildPng({ colorType = 2, includeTrnsChunk = false, embedTrnsInText = false } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.from([
    0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
    0x08,
    colorType,
    0x00, 0x00, 0x00,
  ]);
  const chunks = [buildPngChunk('IHDR', ihdrData)];
  if (includeTrnsChunk) {
    chunks.push(buildPngChunk('tRNS', Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00])));
  }
  if (embedTrnsInText) {
    chunks.push(buildPngChunk('tEXt', Buffer.from('comment\0this text mentions tRNS falsely', 'ascii')));
  }
  chunks.push(buildPngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat([sig, ...chunks]);
}

test('DEF-01: Soft-deleting a SKU inside COMBO-01..06 does not crash /, /combos, or /api/v1/combos (gracefully marks OUT_OF_STOCK)', async () => {
  const srv = await startTestRuntime();
  try {
    const admin = new CookieClient(srv.baseUrl);
    assert.equal((await admin.login('admin@homedecor.local', 'AdminRC#2026!')).status, 200);

    // p-01 belongs to COMBO-01
    const delRes = await admin.request('/api/v1/admin/products/p-01/soft-delete', {
      method: 'POST',
      body: { isDeleted: true },
    });
    assert.equal(delRes.status, 200);

    const apiCombos = await fetch(`${srv.baseUrl}/api/v1/combos`);
    assert.equal(apiCombos.status, 200);
    const body = await apiCombos.json();
    const combo1 = body.combos.find((c) => c.id === 'COMBO-01');
    assert.ok(combo1);
    assert.equal(combo1.availability.isAvailable, false);
    assert.equal(combo1.availability.availabilityStatus, 'OUT_OF_STOCK');
    const deletedItem = combo1.detailedItems.find((i) => i.productId === 'p-01');
    assert.equal(deletedItem.isDeleted, true);
    assert.equal(deletedItem.stockQuantity, 0);

    const homeRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(homeRes.status, 200);
    const combosPage = await fetch(`${srv.baseUrl}/combos`);
    assert.equal(combosPage.status, 200);

    // Restore p-01 cleanly
    const resRes = await admin.request('/api/v1/admin/products/p-01/soft-delete', {
      method: 'POST',
      body: { isDeleted: false },
    });
    assert.equal(resRes.status, 200);
  } finally {
    await srv.stop();
  }
});

test('DEF-02 & SA-F03: Manual Payment Reconciliation negative cases, paymentId check, same-order concurrency & cross-order duplicate ref concurrency', async () => {
  const srv = await startTestRuntime();
  try {
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

    // Create 2 PAYOS orders and 1 COD order
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-17', quantity: 1 } });
    const o1 = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': 'def02-o1' },
        body: { paymentMethod: 'PAYOS', recipientName: 'Khách DEF02', phone: '0901234567', address: '12 Lê Lợi, Quận 1', province: 'TP.HCM' },
      })
    ).data;

    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-18', quantity: 1 } });
    const o2 = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': 'def02-o2' },
        body: { paymentMethod: 'PAYOS', recipientName: 'Khách DEF02', phone: '0901234567', address: '12 Lê Lợi, Quận 1', province: 'TP.HCM' },
      })
    ).data;

    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-19', quantity: 1 } });
    const oCod = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': 'def02-cod' },
        body: { paymentMethod: 'COD', recipientName: 'Khách DEF02', phone: '0901234567', address: '12 Lê Lợi, Quận 1', province: 'TP.HCM' },
      })
    ).data;

    const admin = new CookieClient(srv.baseUrl);
    assert.equal((await admin.login('admin@homedecor.local', 'AdminRC#2026!')).status, 200);

    // COD order rejected 409 ONLY_PAYOS_SUPPORTED
    const codAttempt = await admin.request(`/api/v1/admin/orders/${oCod.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Kiểm thử từ chối đơn COD trong ADR-06',
        providerEvidenceRef: 'FT-DEF02-COD-001',
        expectedAmountVnd: oCod.order.finalAmountVnd,
        expectedOrderCode: oCod.order.orderCode,
      },
    });
    assert.equal(codAttempt.status, 409);
    assert.equal(codAttempt.data.code, 'ONLY_PAYOS_SUPPORTED');

    // Missing/invalid providerEvidenceRef rejected 400
    const badRef = await admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Kiểm thử thiếu mã bằng chứng sao kê',
        providerEvidenceRef: 'x!',
        expectedAmountVnd: o1.order.finalAmountVnd,
        expectedOrderCode: o1.order.orderCode,
      },
    });
    assert.equal(badRef.status, 400);
    assert.equal(badRef.data.code, 'INVALID_PROVIDER_EVIDENCE_REF');

    // Wrong expectedOrderCode rejected 409 ORDER_IDENTITY_MISMATCH
    const badCode = await admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Kiểm thử sai mã đơn hàng trong ADR-06',
        providerEvidenceRef: 'FT-DEF02-SAME-001',
        expectedAmountVnd: o1.order.finalAmountVnd,
        expectedOrderCode: 'HDS-20990101-WRONG1',
      },
    });
    assert.equal(badCode.status, 409);
    assert.equal(badCode.data.code, 'ORDER_IDENTITY_MISMATCH');

    // Wrong expectedPaymentId rejected 409 PAYMENT_IDENTITY_MISMATCH
    const badPayId = await admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Kiểm thử sai paymentId trong ADR-06',
        providerEvidenceRef: 'FT-DEF02-SAME-001',
        expectedAmountVnd: o1.order.finalAmountVnd,
        expectedOrderCode: o1.order.orderCode,
        expectedPaymentId: '00000000-0000-4000-8000-ffffffffffff',
      },
    });
    assert.equal(badPayId.status, 409);
    assert.equal(badPayId.data.code, 'PAYMENT_IDENTITY_MISMATCH');

    // Concurrent duplicate requests on the SAME order (o1)
    const sameOrderRace = await Promise.all([
      admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
        method: 'POST',
        body: {
          reason: 'Đối soát đồng thời cùng đơn hàng lần 1',
          providerEvidenceRef: 'FT-DEF02-SAME-001',
          expectedAmountVnd: o1.order.finalAmountVnd,
          expectedOrderCode: o1.order.orderCode,
          expectedPaymentId: o1.payment.id,
        },
      }),
      admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
        method: 'POST',
        body: {
          reason: 'Đối soát đồng thời cùng đơn hàng lần 2',
          providerEvidenceRef: 'FT-DEF02-SAME-001',
          expectedAmountVnd: o1.order.finalAmountVnd,
          expectedOrderCode: o1.order.orderCode,
          expectedPaymentId: o1.payment.id,
        },
      }),
    ]);
    assert.ok(sameOrderRace.every((r) => r.status === 200));
    assert.equal(sameOrderRace.filter((r) => r.data.outcome === 'RECONCILED_PAID').length, 1);
    assert.equal(sameOrderRace.filter((r) => r.data.outcome === 'IDEMPOTENT_REPLAY').length, 1);
    const o1Audits = await srv.runtime.repository.listAuditLogsFiltered({
      action: 'ADMIN_MANUAL_PAYMENT_RECONCILE',
      entityId: o1.order.id,
    });
    assert.equal(o1Audits.length, 1);

    // Cross-order concurrent duplicate providerEvidenceRef -> exact 1x 200, 1x 409 (ZERO 500)
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-17', quantity: 1 } });
    const o3 = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': 'def02-o3' },
        body: { paymentMethod: 'PAYOS', recipientName: 'Khách DEF02', phone: '0901234567', address: '12 Lê Lợi, Quận 1', province: 'TP.HCM' },
      })
    ).data;

    const crossRace = await Promise.all([
      admin.request(`/api/v1/admin/orders/${o2.order.id}/manual-payment-reconcile`, {
        method: 'POST',
        body: {
          reason: 'Đối soát chéo đơn cùng ref trên o2',
          providerEvidenceRef: 'FT-DEF02-CROSS-777',
          expectedAmountVnd: o2.order.finalAmountVnd,
          expectedOrderCode: o2.order.orderCode,
        },
      }),
      admin.request(`/api/v1/admin/orders/${o3.order.id}/manual-payment-reconcile`, {
        method: 'POST',
        body: {
          reason: 'Đối soát chéo đơn cùng ref trên o3',
          providerEvidenceRef: 'FT-DEF02-CROSS-777',
          expectedAmountVnd: o3.order.finalAmountVnd,
          expectedOrderCode: o3.order.orderCode,
        },
      }),
    ]);
    assert.equal(crossRace.filter((r) => r.status === 200 && r.data.outcome === 'RECONCILED_PAID').length, 1);
    assert.equal(crossRace.filter((r) => r.status === 409 && r.data.code === 'DUPLICATE_PROVIDER_EVIDENCE_REF').length, 1);

    // Direct repository unique constraint check (even bypassing service pre-check)
    const loserId = crossRace.find((r) => r.status === 409) ? (await srv.runtime.repository.findOrderById(o2.order.id)).order.status === 'PENDING' ? o2.order.id : o3.order.id : null;
    assert.ok(loserId);
    await assert.rejects(
      () => srv.runtime.repository.updatePaymentByOrderId(loserId, { transactionId: 'FT-DEF02-CROSS-777' }),
      (err) => err.code === 'DUPLICATE_PROVIDER_EVIDENCE_REF' && err.statusCode === 409
    );

    // Non-PENDING payment status rejected with 409 PAYMENT_STATUS_NOT_PENDING
    await srv.runtime.repository.updatePaymentByOrderId(loserId, { status: 'FAILED' });
    const loserBundle = await srv.runtime.repository.findOrderById(loserId);
    const failedPayAttempt = await admin.request(`/api/v1/admin/orders/${loserId}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Kiểm thử payment status FAILED phải bị từ chối',
        providerEvidenceRef: 'FT-DEF02-NEWREF-999',
        expectedAmountVnd: loserBundle.order.finalAmountVnd,
        expectedOrderCode: loserBundle.order.orderCode,
      },
    });
    assert.equal(failedPayAttempt.status, 409);
    assert.equal(failedPayAttempt.data.code, 'PAYMENT_STATUS_NOT_PENDING');
  } finally {
    await srv.stop();
  }
});

test('DEF-04, DEF-05 & DEF-06: Customer timeline hides internal metadata, password change rotates/revokes sessions, production disables default account seeding & strict path check', async () => {
  // DEF-06: Production runtime MUST NOT seed default RC accounts
  const prodSrv = await startTestRuntime({
    NODE_ENV: 'production',
    PORT: '3198',
    COOKIE_SECURE: 'true',
    SESSION_SECRET: 'production-secret-string-at-least-32-chars-long',
    PAYOS_WEBHOOK_SECRET: 'prod-payos-webhook-secret-32chars-explicit',
    RATE_LIMIT_STORE: 'upstash_redis',
    UPSTASH_REDIS_REST_URL: 'https://redis.example.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'upstash-prod-token-explicit-9876543210',
  });
  try {
    assert.equal(await prodSrv.runtime.repository.findUserByEmail('admin@homedecor.local'), null);
    assert.equal(await prodSrv.runtime.repository.findUserByEmail('customer@homedecor.local'), null);
  } finally {
    await prodSrv.stop();
  }

  const srv = await startTestRuntime({
    FEATURE_PRIVATE_ROOM_UPLOAD: 'true',
    PRIVATE_UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'hds-def06-')),
  });
  try {
    const custSessionA = new CookieClient(srv.baseUrl);
    const custSessionB = new CookieClient(srv.baseUrl);
    assert.equal((await custSessionA.login('customer@homedecor.local', 'CustomerRC#2026!')).status, 200);
    assert.equal((await custSessionB.login('customer@homedecor.local', 'CustomerRC#2026!')).status, 200);

    // DEF-04: Order reconciled by Admin carries secret internal reason/ref -> customer /orders/:id MUST NOT see it!
    await custSessionA.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-17', quantity: 1 } });
    const payosOrd = (
      await custSessionA.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': 'def04-timeline-1' },
        body: { paymentMethod: 'PAYOS', recipientName: 'Khách Timeline', phone: '0901234567', address: '12 Lê Lợi, Quận 1', province: 'TP.HCM' },
      })
    ).data;
    const admin = new CookieClient(srv.baseUrl);
    assert.equal((await admin.login('admin@homedecor.local', 'AdminRC#2026!')).status, 200);
    assert.equal(
      (
        await admin.request(`/api/v1/admin/orders/${payosOrd.order.id}/manual-payment-reconcile`, {
          method: 'POST',
          body: {
            reason: 'INTERNAL-SECRET-BANK-MEMO-9876',
            providerEvidenceRef: 'FT-SECRET-EVIDENCE-4567',
            expectedAmountVnd: payosOrd.order.finalAmountVnd,
            expectedOrderCode: payosOrd.order.orderCode,
          },
        })
      ).status,
      200
    );

    const custHtml = await custSessionA.request(`/orders/${payosOrd.order.id}`, { headers: { Accept: 'text/html' } });
    assert.equal(custHtml.status, 200);
    assert.ok(!custHtml.text.includes('INTERNAL-SECRET-BANK-MEMO-9876'));
    assert.ok(!custHtml.text.includes('FT-SECRET-EVIDENCE-4567'));

    const adminHtml = await admin.request(`/orders/${payosOrd.order.id}`, { headers: { Accept: 'text/html' } });
    assert.equal(adminHtml.status, 200);
    assert.ok(adminHtml.text.includes('FT-SECRET-EVIDENCE-4567'));

    // DEF-05: Changing password rotates session A (new cookie + csrfToken) and revokes session B!
    const oldCookieA = custSessionA.getCookieHeader();
    const chg = await custSessionA.request('/api/v1/auth/password', {
      method: 'POST',
      body: {
        currentPassword: 'CustomerRC#2026!',
        newPassword: 'NewStrongPass#2026!',
        confirmPassword: 'NewStrongPass#2026!',
      },
    });
    assert.equal(chg.status, 200);
    assert.ok(chg.data.csrfToken);
    assert.notEqual(custSessionA.getCookieHeader(), oldCookieA);

    const meA = await custSessionA.request('/api/v1/auth/me');
    assert.equal(meA.status, 200);
    assert.equal(meA.data.authenticated, true);

    const meB = await custSessionB.request('/api/v1/auth/me');
    assert.equal(meB.status, 200);
    assert.equal(meB.data.authenticated, false);

    // DEF-06: storageKey with `..` prefix MUST be rejected even if already stored in DB
    const badRec = await srv.runtime.repository.createUploadedRoomRecord({
      userId: (await srv.runtime.repository.findUserByEmail('customer@homedecor.local')).id,
      guestToken: null,
      storageKey: '../../etc/passwd',
      detectedMime: 'image/png',
      byteLength: 100,
      expiresAt: '2026-01-01T00:00:00.000+07:00',
    });
    const purgeRes = await srv.runtime.services.previewStudioService.purgeExpiredUploads();
    assert.equal(purgeRes.fileUnlinkErrors.length, 1);
    assert.equal(purgeRes.retainedForRetryCount, 1);
    // DEF-07: DB row retained because path/unlink failed!
    assert.ok(await srv.runtime.repository.findUploadedRoomById(badRec.id));

    // DEF-07: Idempotent crash-recovery check — simulate physical file already removed before DB delete
    const orphanRec = await srv.runtime.repository.createUploadedRoomRecord({
      userId: (await srv.runtime.repository.findUserByEmail('customer@homedecor.local')).id,
      guestToken: null,
      storageKey: 'temp_rooms/already-unlinked-before-crash.png',
      detectedMime: 'image/png',
      byteLength: 100,
      expiresAt: '2026-01-01T00:00:00.000+07:00',
    });
    const purgeRes2 = await srv.runtime.services.previewStudioService.purgeExpiredUploads();
    assert.equal(purgeRes2.purgedCount, 1);
    assert.equal(await srv.runtime.repository.findUploadedRoomById(orphanRec.id), null);
    // badRec STILL retained safely until fixed/quarantined
    assert.ok(await srv.runtime.repository.findUploadedRoomById(badRec.id));
  } finally {
    await srv.stop();
  }
});

test('DEF-07, DEF-08, DEF-09 & DEF-10: Worker error isolation + lock-after-TX, cart blank qty rejected, Prometheus worker metrics, Nginx/systemd hardening & strict PNG chunk parser', async () => {
  // DEF-07: Worker error isolation (failing job does not stop other jobs) + Prometheus metrics
  const metrics = createMetricsRegistry();
  const fakeRepo = {
    async withWorkerAdvisoryLock(_name, fn) {
      return { acquired: true, result: await fn() };
    },
    async deleteExpiredSessions() {
      return { deletedCount: 2 };
    },
    async appendAuditLog() {},
  };
  const worker = createBackgroundWorker({
    repository: fakeRepo,
    outboxWorkerService: {
      async drainPending() {
        throw new Error('INJECTED_OUTBOX_FAILURE');
      },
    },
    checkoutAndOrderService: {
      async expireOverduePayOsOrders() {
        return { expiredCount: 0 };
      },
    },
    previewStudioService: {
      async purgeExpiredUploads() {
        return { purgedCount: 0 };
      },
    },
    metrics,
    maxRetriesPerJob: 1,
  });
  const cycle = await worker.runCycle();
  assert.equal(cycle.outbox_drain.ok, false);
  assert.equal(cycle.payos_expiry.ok, true);
  assert.equal(cycle.upload_ttl.ok, true);
  assert.equal(cycle.session_cleanup.ok, true);
  assert.equal(metrics.snapshot().counters.workerJobErrorsTotal, 1);
  assert.equal(metrics.snapshot().counters.workerJobRunsTotal, 3);

  // DEF-07: MemoryStore advisory lock does NOT strand after inside withTransaction()
  const srv = await startTestRuntime();
  try {
    const repo = srv.runtime.repository;
    const lockRun1 = await repo.withWorkerAdvisoryLock('tx_lock_check', async () => {
      await repo.withTransaction(async (tx) => {
        await tx.appendAuditLog({
          actorUserId: null,
          actorRole: 'SYSTEM',
          action: 'LOCK_TX_TEST',
          entityType: 'SYSTEM',
          entityId: '1',
        });
      });
      return 'ok1';
    });
    assert.equal(lockRun1.acquired, true);
    const lockRun2 = await repo.withWorkerAdvisoryLock('tx_lock_check', async () => 'ok2');
    assert.equal(lockRun2.acquired, true);
    assert.equal(lockRun2.result, 'ok2');

    // Prometheus output includes worker job counters
    const admin = new CookieClient(srv.baseUrl);
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');
    const prom = await admin.request('/api/v1/metrics?format=prometheus', { headers: { Accept: 'text/plain' } });
    assert.equal(prom.status, 200);
    assert.ok(prom.text.includes('hds_worker_job_runs_total'));
    assert.ok(prom.text.includes('hds_worker_job_errors_total'));

    // DEF-08: Blank/null quantity in cart PATCH update MUST return 400 and NOT delete item!
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
    const addRes = await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-17', quantity: 2 } });
    const itemId = addRes.data.cart.items[0].cartItemId;
    const nullQty = await cust.request(`/api/v1/cart/items/${itemId}`, {
      method: 'PATCH',
      body: { mode: 'update', quantity: null },
    });
    assert.equal(nullQty.status, 400);
    assert.equal(nullQty.data.code, 'INVALID_CART_QUANTITY');
    const cartAfter = await cust.request('/api/v1/cart');
    assert.equal(cartAfter.data.cart.items.length, 1);
    assert.equal(cartAfter.data.cart.items[0].quantity, 2);

    // DEF-09: Nginx trailing-slash protection, systemd StateDirectory + PRIVATE_UPLOAD_DIR, .env.example completeness
    const nginx = fs.readFileSync(path.join(RC_ROOT, 'ops/nginx/homedecor-studio.conf'), 'utf8');
    assert.ok(nginx.includes('location ~ ^/api/v1/metrics/?$'));
    assert.ok(nginx.includes('payos(?:/v2)?/?$'));
    const webSvc = fs.readFileSync(path.join(RC_ROOT, 'ops/systemd/homedecor-studio.service'), 'utf8');
    const workerSvc = fs.readFileSync(path.join(RC_ROOT, 'ops/systemd/homedecor-studio-worker.service'), 'utf8');
    assert.ok(webSvc.includes('StateDirectory=homedecor-studio homedecor-studio/temp_rooms'));
    assert.ok(webSvc.includes('Environment=PRIVATE_UPLOAD_DIR=/var/lib/homedecor-studio/temp_rooms'));
    assert.ok(workerSvc.includes('StateDirectory=homedecor-studio homedecor-studio/temp_rooms'));
    assert.ok(workerSvc.includes('Environment=PRIVATE_UPLOAD_DIR=/var/lib/homedecor-studio/temp_rooms'));
    const envEx = fs.readFileSync(path.join(RC_ROOT, '.env.example'), 'utf8');
    for (const k of ['UPLOAD_REQUEST_BODY_LIMIT', 'PRIVATE_UPLOAD_DIR', 'FEATURE_PRIVATE_ROOM_UPLOAD', 'PAYOS_LIVE_ENABLED', 'PAYOS_CHECKSUM_KEY']) {
      assert.ok(envEx.includes(k), `.env.example missing ${k}`);
    }

    // DEF-10: Strict PNG chunk parsing (rejects `tRNS` text inside tEXt chunk, accepts real `tRNS` chunk, handles directory without EISDIR crash)
    assert.equal(pngSupportsTransparency(buildPng({ colorType: 2, embedTrnsInText: true })), false);
    assert.equal(pngSupportsTransparency(buildPng({ colorType: 3, includeTrnsChunk: true })), true);
    assert.equal(pngSupportsTransparency(buildPng({ colorType: 6 })), true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hds-def10-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'as_directory.png'));
      const slots = ODG06_ASSET_SLOTS_47.map((s) =>
        s.slotId === 'ODG06-T04-P-01'
          ? {
              ...s,
              status: 'COMMERCIAL_READY',
              licenseStatus: 'COMMERCIAL_CC0_VERIFIED',
              provenanceRef: 'CC0-DEF10-DIR-TEST',
              filePath: 'as_directory.png',
            }
          : s
      );
      const rep = evaluateOdg06AssetReadiness(slots, { assetRootDir: tmpDir });
      const s1 = rep.slots.find((x) => x.slotId === 'ODG06-T04-P-01');
      assert.ok(s1.issues.includes('ASSET_FILE_MISSING'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // DEF-07: worker.js --once exits 0 on healthy memory run
    const onceRun = spawnSync(process.execPath, ['src/worker.js', '--once'], {
      cwd: RC_ROOT,
      env: { ...process.env, NODE_ENV: 'development', STORAGE_DRIVER: 'memory', LOG_LEVEL: 'error' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(onceRun.status, 0);
  } finally {
    await srv.stop();
  }
});
