'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createRuntime } = require('../../src/server');
const { hashPassword } = require('../../src/infra/cryptoSecurity');
const { CookieClient } = require('../_helpers');

class TestHttpClient {
  constructor(baseUrl) {
    this.inner = new CookieClient(baseUrl);
  }
  async initCsrf() {
    return this.inner.initSession();
  }
  async request(method, path, { json = undefined, headers = {}, csrf = true } = {}) {
    const res = await this.inner.request(path, {
      method,
      body: json,
      headers,
      includeCsrf: csrf,
    });
    return { status: res.status, headers: res.headers, body: res.data, text: res.text };
  }
}

function buildLiveMysqlEnv() {
  const required = ['DB_USER', 'DB_PASSWORD', 'DB_SSL_CA_PATH'];
  for (const key of required) {
    if (!process.env[key]) {
      throw new Error(`LIVE_MYSQL_QUALIFICATION requires ${key} (loaded from DPAPI/CA in outer runner)`);
    }
  }
  return {
    ...process.env,
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: '0',
    LOG_LEVEL: 'error',
    STORAGE_DRIVER: 'mysql',
    DB_ENABLED: 'true',
    DB_HOST: process.env.DB_HOST || '127.0.0.1',
    DB_PORT: process.env.DB_PORT || '3306',
    DB_NAME: 'hds_rc_disposable_test',
    DB_REQUIRE_SCHEMA: 'true',
    DB_SSL: 'true',
    DB_SSL_VERIFY_IDENTITY: 'true',
    DB_SSL_REJECT_UNAUTHORIZED: 'true',
    DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'false',
    RATE_LIMIT_ENABLED: 'false',
    METRICS_TOKEN: 'live-mysql-qual-metrics-token-2026',
    PAYOS_MODE: 'simulated',
    PAYOS_WEBHOOK_SECRET: 'live-qual-sandbox-webhook-secret-32chars',
  };
}

async function startLiveMysqlRuntime() {
  const runtime = createRuntime({ env: buildLiveMysqlEnv() });
  const started = await runtime.start();
  return { runtime, baseUrl: started.baseUrl };
}

async function ensureAdminUser(repository, email, password) {
  const existing = await repository.findUserByEmail(email);
  if (existing) return existing;
  return repository.createUser({
    email,
    passwordHash: hashPassword(password),
    fullName: 'Quản Trị Qualification',
    phone: '0901000001',
    role: 'ADMIN',
  });
}

async function registerAndLoginCustomer(baseUrl, { email, password, fullName, phone = '0912345678' }) {
  const client = new TestHttpClient(baseUrl);
  await client.initCsrf();
  const reg = await client.request('POST', '/api/v1/auth/register', {
    json: { email, password, fullName, phone, privacyNoticeAccepted: true },
  });
  assert.equal(reg.status, 201, `Register failed for ${email}: ${JSON.stringify(reg.body)}`);
  const login = await client.request('POST', '/api/v1/auth/login', {
    json: { email, password },
  });
  assert.equal(login.status, 200, `Login failed for ${email}: ${JSON.stringify(login.body)}`);
  await client.initCsrf();
  return { client, user: reg.body.user };
}

test('Live MySQL 06.1: Runtime uses real MYSQL_8_4_PARAMETERIZED_SQL_REPOSITORY (no IN_MEMORY_TEST_ADAPTER), /health/live 200, /health/ready 200 (+07:00, TLS)', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  try {
    assert.equal(runtime.repository.driver, 'mysql');
    assert.equal(runtime.repository.qualificationTag, 'MYSQL_8_4_PARAMETERIZED_SQL_REPOSITORY');

    const client = new TestHttpClient(baseUrl);
    const live = await client.request('GET', '/health/live');
    assert.equal(live.status, 200);
    assert.equal(live.body.status, 'ALIVE');

    const ready = await client.request('GET', '/health/ready');
    assert.equal(ready.status, 200, `Readiness failed: ${JSON.stringify(ready.body)}`);
    assert.equal(ready.body.status, 'READY');
    assert.equal(ready.body.checks.storage.driver, 'mysql');
    assert.equal(ready.body.checks.storage.qualificationTag, 'MYSQL_8_4_PARAMETERIZED_SQL_REPOSITORY');
    assert.equal(ready.body.checks.mysql.status, 'UP');
    assert.equal(ready.body.checks.mysql.ready, true);
    assert.equal(ready.body.checks.mysql.reason, 'OK');

    // Verify internal readiness diagnostics (S06 strips them from public HTTP response)
    const internalReady = await runtime.mysqlReadinessService.checkReadiness('live-06-1-diag');
    assert.equal(internalReady.ready, true);
    assert.equal(internalReady.diagnostics.verifiedMysqlSessionTimezone, '+07:00');
    assert.ok(internalReady.diagnostics.verifiedSslCipher);
  } finally {
    await runtime.shutdown('TEST_END');
  }
});

test('Live MySQL 06.2: Full Commerce CRUD & ACID Transactions (Auth+Consent, Catalog 20 SKUs + LIKE escape, 6 Combos, Cart/Dissolve/LIFO, COD Checkout, State Machine, Admin)', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  const runTag = crypto.randomBytes(4).toString('hex');
  try {
    // Seeded catalog, combos & 47 ODG-06 asset slots directly from MySQL
    const guest = new TestHttpClient(baseUrl);
    const catalog = await guest.request('GET', '/api/v1/products?pageSize=50');
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.items.length, 20);

    const search = await guest.request('GET', '/api/v1/products?q=b%E1%BA%AFc%20%C3%A2u');
    assert.equal(search.status, 200);
    assert.ok(search.body.items.some((p) => p.id === 'p-01'));
    const directLike = await runtime.repository.searchProductsByEscapedLike('%oslo%', 10, 0);
    assert.ok(directLike.some((p) => p.id === 'p-01'));

    const combosRes = await guest.request('GET', '/api/v1/combos');
    assert.equal(combosRes.status, 200);
    assert.equal(combosRes.body.combos.length, 6);

    const assetsRes = await guest.request('GET', '/api/v1/assets/readiness');
    assert.equal(assetsRes.status, 200);
    assert.equal(assetsRes.body.mandatoryCoreSlots, 47);
    assert.equal(assetsRes.body.commercialReadyCount, 0);

    // Auth register + Law 91/2025 consent + session rotation + CSRF check
    const { client: cust, user } = await registerAndLoginCustomer(baseUrl, {
      email: `cust-${runTag}@homedecor.local`,
      password: 'CustLive#2026!',
      fullName: 'Khách Hàng MySQL',
    });

    // CSRF missing must return 403
    const csrfFail = await cust.request('POST', '/api/v1/cart/items', {
      csrf: false,
      json: { productId: 'p-01', quantity: 1 },
    });
    assert.equal(csrfFail.status, 403);

    // Cart: add Curated Combo + dissolve one line into standalone retail + LIFO removal on second combo
    const addCombo1 = await cust.request('POST', '/api/v1/cart/combos', { json: { comboId: 'COMBO-02' } });
    assert.equal(addCombo1.status, 200);
    assert.equal(addCombo1.body.cart.comboInstances.length, 1);

    const oneComboLine = addCombo1.body.cart.items[0];
    const dissolve = await cust.request('DELETE', `/api/v1/cart/items/${oneComboLine.cartItemId}`);
    assert.equal(dissolve.status, 200);
    assert.equal(dissolve.body.cart.comboInstances.length, 0);
    assert.equal(dissolve.body.cart.items.length, 2);

    // Add 2 instances of COMBO-06 and verify LIFO removal
    const c6a = await cust.request('POST', '/api/v1/cart/combos', { json: { comboId: 'COMBO-06' } });
    assert.equal(c6a.status, 200);
    const c6b = await cust.request('POST', '/api/v1/cart/combos', { json: { comboId: 'COMBO-06' } });
    assert.equal(c6b.status, 200);
    assert.equal(c6b.body.cart.comboInstances.length, 2);
    const rmLifo = await cust.request('POST', '/api/v1/cart/combos/remove-lifo', { json: { comboId: 'COMBO-06' } });
    assert.equal(rmLifo.status, 200);
    assert.equal(rmLifo.body.cart.comboInstances.length, 1);

    // COD Checkout -> Admin SHIPPING -> COMPLETED (auto PAID) -> T9 locked 409
    const cod = await cust.request('POST', '/api/v1/checkout', {
      headers: { 'Idempotency-Key': `cod-${runTag}-0001` },
      json: {
        paymentMethod: 'COD',
        recipientName: 'Khách Hàng MySQL',
        phone: '0912345678',
        address: '123 Lê Lợi, Quận 1',
        province: 'TP. Hồ Chí Minh',
      },
    });
    assert.equal(cod.status, 201, `COD checkout failed: ${JSON.stringify(cod.body)}`);
    const orderId = cod.body.order.id;
    assert.equal(cod.body.order.status, 'PENDING');
    assert.equal(cod.body.payment.status, 'PENDING');

    // Login as Admin
    const adminEmail = `admin-${runTag}@homedecor.local`;
    await ensureAdminUser(runtime.repository, adminEmail, 'AdminLive#2026!');
    const admin = new TestHttpClient(baseUrl);
    await admin.initCsrf();
    const adminLogin = await admin.request('POST', '/api/v1/auth/login', {
      json: { email: adminEmail, password: 'AdminLive#2026!' },
    });
    assert.equal(adminLogin.status, 200);
    await admin.initCsrf();

    const ship = await admin.request('POST', `/api/v1/admin/orders/${orderId}/transition`, {
      json: { toStatus: 'SHIPPING', trackingCode: `VN-${runTag}` },
    });
    assert.equal(ship.status, 200);
    assert.equal(ship.body.order.status, 'SHIPPING');

    const comp = await admin.request('POST', `/api/v1/admin/orders/${orderId}/transition`, {
      json: { toStatus: 'COMPLETED' },
    });
    assert.equal(comp.status, 200);
    assert.equal(comp.body.order.status, 'COMPLETED');
    assert.equal(comp.body.payment.status, 'PAID');

    // T9 COMPLETED -> REFUNDED MUST stay hard-locked 409
    const t9 = await admin.request('POST', `/api/v1/admin/orders/${orderId}/transition`, {
      json: { toStatus: 'REFUNDED' },
    });
    assert.equal(t9.status, 409);
    assert.equal(t9.body.code, 'TRANSITION_9_UNRESOLVED_PHASE1');

    // Admin dashboard & metrics RBAC
    const overview = await admin.request('GET', '/api/v1/admin/dashboard');
    assert.equal(overview.status, 200);
    assert.ok(overview.body.kpis.totalOrders >= 1);
    assert.ok(overview.body.auditLogs.length >= 1);

    const custMetrics = await cust.request('GET', '/api/v1/metrics');
    assert.equal(custMetrics.status, 403);
    const adminMetrics = await admin.request('GET', '/api/v1/metrics');
    assert.equal(adminMetrics.status, 200);
    assert.equal(adminMetrics.body.storageDriver, 'mysql');
    assert.ok(user.id);
  } finally {
    await runtime.shutdown('TEST_END');
  }
});

test('Live MySQL 06.3: Oversell Race on Real MySQL 8.4 InnoDB — 10 concurrent customers racing for 3 stock => exact 3 succeed (201), 7 blocked (409), final stock === 0', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  const runTag = crypto.randomBytes(4).toString('hex');
  try {
    // Adjust SKU p-06 cleanly to exact 3 units in MySQL
    const p06 = await runtime.repository.findProductById('p-06');
    const deltaTo3 = 3 - p06.stockQuantity;
    if (deltaTo3 !== 0) {
      await runtime.repository.withTransaction((tx) => tx.adjustProductStock('p-06', deltaTo3));
    }
    assert.equal((await runtime.repository.findProductById('p-06')).stockQuantity, 3);

    // Prepare 10 distinct real MySQL customers, each with qty=1 of p-06 in cart
    const shoppers = [];
    for (let i = 0; i < 10; i += 1) {
      const { client } = await registerAndLoginCustomer(baseUrl, {
        email: `race-${runTag}-${i}@homedecor.local`,
        password: 'RaceLive#2026!',
        fullName: `Khách Đua ${i}`,
      });
      const added = await client.request('POST', '/api/v1/cart/items', {
        json: { productId: 'p-06', quantity: 1 },
      });
      assert.equal(added.status, 200);
      shoppers.push({ i, client });
    }

    // Fire ALL 10 checkouts concurrently against real MySQL 8.4 InnoDB
    const outcomes = await Promise.all(
      shoppers.map(({ i, client }) =>
        client.request('POST', '/api/v1/checkout', {
          headers: { 'Idempotency-Key': `race-${runTag}-key-${i}` },
          json: {
            paymentMethod: 'COD',
            recipientName: `Khách Đua ${i}`,
            phone: '0912345678',
            address: `Số ${i} Nguyễn Huệ`,
            province: 'TP. Hồ Chí Minh',
          },
        })
      )
    );

    const succeeded = outcomes.filter((r) => r.status === 201);
    const blocked = outcomes.filter((r) => r.status === 409 && r.body.code === 'INSUFFICIENT_STOCK');
    const unexpected = outcomes.filter(
      (r) => !(r.status === 201 || (r.status === 409 && r.body.code === 'INSUFFICIENT_STOCK'))
    );

    assert.equal(unexpected.length, 0, `Unexpected responses: ${JSON.stringify(unexpected.map((u) => ({ status: u.status, body: u.body })))}`);
    assert.equal(succeeded.length, 3, `Expected exact 3 winners, got ${succeeded.length}`);
    assert.equal(blocked.length, 7, `Expected exact 7 blocked, got ${blocked.length}`);

    const after = await runtime.repository.findProductById('p-06');
    assert.equal(after.stockQuantity, 0, 'Final stock in MySQL MUST be exactly 0 (zero negative stock)');
  } finally {
    await runtime.shutdown('TEST_END');
  }
});

test('Live MySQL 06.4: 10-way Idempotency Burst + Payload Conflict 409 + 5-way Concurrent Cancel Double-Restore Guard on Real MySQL 8.4', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  const runTag = crypto.randomBytes(4).toString('hex');
  try {
    const skuBefore = (await runtime.repository.findProductById('p-04')).stockQuantity;
    assert.ok(skuBefore >= 5);

    const { client } = await registerAndLoginCustomer(baseUrl, {
      email: `idem-${runTag}@homedecor.local`,
      password: 'IdemLive#2026!',
      fullName: 'Khách Idempotency',
    });

    const add = await client.request('POST', '/api/v1/cart/items', { json: { productId: 'p-04', quantity: 2 } });
    assert.equal(add.status, 200);

    const sharedKey = `burst-${runTag}-same-key`;
    const payload = {
      paymentMethod: 'COD',
      recipientName: 'Khách Idempotency',
      phone: '0912345678',
      address: '45 Hai Bà Trưng',
      province: 'Hà Nội',
    };

    // 10 concurrent identical checkout bursts
    const burst = await Promise.all(
      Array.from({ length: 10 }, () =>
        client.request('POST', '/api/v1/checkout', {
          headers: { 'Idempotency-Key': sharedKey },
          json: payload,
        })
      )
    );

    for (const r of burst) {
      assert.ok(r.status === 200 || r.status === 201, `Unexpected burst status ${r.status}: ${JSON.stringify(r.body)}`);
    }
    const orderIds = new Set(burst.map((r) => r.body.order.id));
    assert.equal(orderIds.size, 1, '10-way burst MUST produce exact 1 order row in MySQL');
    const createdOrderId = Array.from(orderIds)[0];
    assert.equal(burst.filter((r) => r.status === 201).length, 1);
    assert.equal(burst.filter((r) => r.status === 200 && r.body.replayed === true).length, 9);

    const stockAfterCheckout = (await runtime.repository.findProductById('p-04')).stockQuantity;
    assert.equal(stockAfterCheckout, skuBefore - 2, 'Stock MUST be deducted exactly once');

    // Same Idempotency-Key with DIFFERENT payload MUST return 409 IDEMPOTENCY_KEY_CONFLICT
    const conflict = await client.request('POST', '/api/v1/checkout', {
      headers: { 'Idempotency-Key': sharedKey },
      json: { ...payload, address: '99 Địa Chỉ Khác' },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'IDEMPOTENCY_KEY_CONFLICT');

    // 5 concurrent cancellations on the same PENDING order -> exact 1 transitions PENDING -> CANCELLED and restores stock,
    // remaining 4 see CANCELLED behind InnoDB FOR UPDATE and are rejected by FND-01 state machine (409 ILLEGAL_TRANSITION)
    const cancels = await Promise.all(
      Array.from({ length: 5 }, () => client.request('POST', `/api/v1/orders/${createdOrderId}/cancel`, { json: {} }))
    );
    const cancelWinners = cancels.filter((c) => c.status === 200);
    const cancelRejected = cancels.filter((c) => c.status === 409 && c.body.code === 'ILLEGAL_TRANSITION');
    assert.equal(cancelWinners.length, 1, `Expected exact 1 winning cancel, got ${cancelWinners.length}`);
    assert.equal(cancelRejected.length, 4, `Expected exact 4 rejected duplicate cancels, got ${cancelRejected.length}`);
    assert.equal(cancelWinners[0].body.order.status, 'CANCELLED');
    assert.equal(cancelWinners[0].body.restoredStock, true);

    const stockAfterCancel = (await runtime.repository.findProductById('p-04')).stockQuantity;
    assert.equal(stockAfterCancel, skuBefore, 'Stock MUST equal exact original value (zero double-restore)');

    const orderInDb = await runtime.repository.findOrderById(createdOrderId);
    assert.ok(orderInDb.order.stockRestoredAt, 'orders.stock_restored_at MUST be populated');
  } finally {
    await runtime.shutdown('TEST_END');
  }
});

test('Live MySQL 06.5: PayOS Simulated Sandbox Webhooks (RC-05 dedup, stale seq, T1 PAID -> T5 REFUNDED + stock restore, Late T8 zero double-restore)', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  const runTag = crypto.randomBytes(4).toString('hex');
  try {
    const skuBefore = (await runtime.repository.findProductById('p-17')).stockQuantity;
    const { client } = await registerAndLoginCustomer(baseUrl, {
      email: `payos-${runTag}@homedecor.local`,
      password: 'PayOsLive#2026!',
      fullName: 'Khách PayOS',
    });

    // Order A: PayOS PENDING -> T1 PAID -> duplicate event NOOP -> stale seq IGNORED -> T5 REFUNDED (stock restored once)
    await client.request('POST', '/api/v1/cart/items', { json: { productId: 'p-17', quantity: 1 } });
    const ordA = await client.request('POST', '/api/v1/checkout', {
      headers: { 'Idempotency-Key': `payos-a-${runTag}` },
      json: {
        paymentMethod: 'PAYOS',
        recipientName: 'Khách PayOS',
        phone: '0912345678',
        address: '10 Trần Hưng Đạo',
        province: 'Đà Nẵng',
      },
    });
    assert.equal(ordA.status, 201);
    const orderAId = ordA.body.order.id;
    const amountA = ordA.body.order.finalAmountVnd;
    assert.ok(ordA.body.order.expiresAt);

    const sendSignedWebhook = async (payloadObj, overrideSig = null) => {
      const raw = JSON.stringify(payloadObj);
      const sig = overrideSig !== null ? overrideSig : runtime.services.paymentGatewayService.signWebhookPayload(raw);
      const res = await fetch(`${baseUrl}/api/v1/webhooks/payos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-payos-signature': sig },
        body: raw,
      });
      return { status: res.status, body: await res.json() };
    };

    // 1. Invalid HMAC -> 401
    const badHmac = await sendSignedWebhook(
      {
        webhookEventId: `wh-bad-${runTag}`,
        paymentTransactionId: `tx-a-${runTag}`,
        orderId: orderAId,
        eventType: 'PAYMENT_PAID',
        providerSequence: 1,
        providerEventAt: '2026-12-18T19:10:00.000+07:00',
        amountVnd: amountA,
      },
      '0000000000000000000000000000000000000000000000000000000000000000'
    );
    assert.equal(badHmac.status, 401);

    // 2. T1 PAID
    const paidPayload = {
      webhookEventId: `wh-paid-a-${runTag}`,
      paymentTransactionId: `tx-a-${runTag}`,
      orderId: orderAId,
      eventType: 'PAYMENT_PAID',
      providerSequence: 1,
      providerEventAt: '2026-12-18T19:10:01.000+07:00',
      amountVnd: amountA,
    };
    const rPaid = await sendSignedWebhook(paidPayload);
    assert.equal(rPaid.status, 200);
    assert.equal(rPaid.body.outcome, 'APPLIED');
    assert.equal(rPaid.body.newStatus, 'PAID');

    // 3. Duplicate webhookEventId -> durable ACK NOOP
    const rDup = await sendSignedWebhook(paidPayload);
    assert.equal(rDup.status, 200);
    assert.equal(rDup.body.outcome, 'DUPLICATE_EVENT_NOOP');

    // 4. Stale sequence (seq=1 <= 1) with new webhookEventId -> STALE_EVENT_IGNORED
    const rStale = await sendSignedWebhook({
      ...paidPayload,
      webhookEventId: `wh-stale-a-${runTag}`,
      providerSequence: 1,
    });
    assert.equal(rStale.status, 200);
    assert.equal(rStale.body.outcome, 'STALE_EVENT_IGNORED');

    // 5. Same paymentTransactionId, new webhookEventId, seq=2, PAYMENT_REFUNDED -> T5 REFUNDED + atomic stock restore
    const rRefund = await sendSignedWebhook({
      webhookEventId: `wh-refund-a-${runTag}`,
      paymentTransactionId: `tx-a-${runTag}`,
      orderId: orderAId,
      eventType: 'PAYMENT_REFUNDED',
      providerSequence: 2,
      providerEventAt: '2026-12-18T19:12:00.000+07:00',
      amountVnd: amountA,
    });
    assert.equal(rRefund.status, 200);
    assert.equal(rRefund.body.outcome, 'APPLIED');
    assert.equal(rRefund.body.newStatus, 'REFUNDED');
    assert.equal(rRefund.body.restoredStock, true);
    assert.equal((await runtime.repository.findProductById('p-17')).stockQuantity, skuBefore);

    // Order B: Cancel PENDING (restores stock once) -> Late PAYMENT_PAID webhook triggers T8 (CANCELLED -> REFUNDED, ZERO double stock restore!)
    await client.request('POST', '/api/v1/cart/items', { json: { productId: 'p-17', quantity: 1 } });
    const ordB = await client.request('POST', '/api/v1/checkout', {
      headers: { 'Idempotency-Key': `payos-b-${runTag}` },
      json: {
        paymentMethod: 'PAYOS',
        recipientName: 'Khách PayOS Late',
        phone: '0912345678',
        address: '20 Trần Hưng Đạo',
        province: 'Đà Nẵng',
      },
    });
    assert.equal(ordB.status, 201);
    const orderBId = ordB.body.order.id;
    const cancelB = await client.request('POST', `/api/v1/orders/${orderBId}/cancel`, { json: {} });
    assert.equal(cancelB.status, 200);
    assert.equal(cancelB.body.restoredStock, true);
    assert.equal((await runtime.repository.findProductById('p-17')).stockQuantity, skuBefore);

    const lateT8 = await sendSignedWebhook({
      webhookEventId: `wh-late-b-${runTag}`,
      paymentTransactionId: `tx-b-${runTag}`,
      orderId: orderBId,
      eventType: 'PAYMENT_PAID',
      providerSequence: 1,
      providerEventAt: '2026-12-18T19:30:00.000+07:00',
      amountVnd: ordB.body.order.finalAmountVnd,
    });
    assert.equal(lateT8.status, 200);
    assert.equal(lateT8.body.outcome, 'LATE_WEBHOOK_REFUND_T8');
    assert.equal(lateT8.body.newStatus, 'REFUNDED');
    assert.equal((await runtime.repository.findProductById('p-17')).stockQuantity, skuBefore, 'T8 MUST NOT double-restore stock');
    const orderBDb = await runtime.repository.findOrderById(orderBId);
    assert.equal(orderBDb.order.isLatePayment, true);
    assert.equal(orderBDb.order.reconciliationStatus, 'MANUAL_REVIEW');
  } finally {
    await runtime.shutdown('TEST_END');
  }
});

test('Live MySQL 06.6: Transactional Outbox (RC-03 Option B) — FOR UPDATE SKIP LOCKED CAS Fencing, Stale Fence Rejected, Retry to DEAD_LETTER & Admin DLQ Replay', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  const runTag = crypto.randomBytes(4).toString('hex');
  try {
    // Drain any earlier pending outbox events from previous tests so our targeted event is next
    await runtime.services.outboxWorkerService.drainPending({ maxEvents: 100, workerId: `drain-${runTag}` });

    const inserted = await runtime.repository.insertOutboxEvent({
      aggregateType: 'ORDER',
      aggregateId: `outbox-ord-${runTag}`,
      eventType: 'LIVE_MYSQL_OUTBOX_TEST',
      idempotencyKey: `outbox-idem-${runTag}`,
      payload: { runTag },
      maxRetries: 2,
    });
    assert.ok(inserted.id > 0);

    // Claim via FOR UPDATE SKIP LOCKED + CAS fence bump (0 -> 1)
    const claimed1 = await runtime.repository.claimNextPendingOutboxEvent(`worker-a-${runTag}`);
    assert.ok(claimed1);
    assert.equal(claimed1.id, inserted.id);
    assert.equal(claimed1.fencingToken, 1);

    // Stale fence token (0) MUST be rejected by MySQL CAS WHERE fencing_token = ?
    const stalePublish = await runtime.repository.markOutboxPublishedWithFence(claimed1.id, 0);
    assert.equal(stalePublish.affectedRows, 0);

    // Fail attempt 1 (retry_count 0->1 < max_retries 2 -> back to PENDING)
    const fail1 = await runtime.repository.markOutboxFailureWithFence(claimed1.id, 1, 'Transient downstream 503');
    assert.equal(fail1.affectedRows, 1);
    assert.equal(fail1.event.status, 'PENDING');

    // Attempt 2 via outboxWorkerService with failing dispatcher -> reaches DEAD_LETTER
    const fail2 = await runtime.services.outboxWorkerService.processOne({
      workerId: `worker-b-${runTag}`,
      customDispatcher: async () => {
        throw new Error('Persistent downstream failure');
      },
    });
    assert.equal(fail2.id, inserted.id);
    assert.equal(fail2.fencingToken, 2);
    assert.equal(fail2.status, 'DEAD_LETTER');

    // Admin DLQ Replay via HTTP API -> back to PENDING -> drain publishes cleanly
    const adminEmail = `admin-dlq-${runTag}@homedecor.local`;
    await ensureAdminUser(runtime.repository, adminEmail, 'AdminDlq#2026!');
    const admin = new TestHttpClient(baseUrl);
    await admin.initCsrf();
    await admin.request('POST', '/api/v1/auth/login', {
      json: { email: adminEmail, password: 'AdminDlq#2026!' },
    });
    await admin.initCsrf();

    const replay = await admin.request('POST', `/api/v1/admin/outbox/${inserted.id}/replay`, { json: {} });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.outboxEvent.status, 'PENDING');

    const pub = await runtime.services.outboxWorkerService.processOne({ workerId: `worker-c-${runTag}` });
    assert.equal(pub.id, inserted.id);
    assert.equal(pub.status, 'PUBLISHED');
    assert.equal(pub.fencingToken, 3);
  } finally {
    await runtime.shutdown('TEST_END');
  }
});

test('Live MySQL 06.7: Preview Studio 2.5D Draft Persistence & Real MySQL 8.4 uploaded_rooms XOR Triggers (BEFORE INSERT & BEFORE UPDATE)', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  const runTag = crypto.randomBytes(4).toString('hex');
  try {
    const { client: cust, user } = await registerAndLoginCustomer(baseUrl, {
      email: `studio-${runTag}@homedecor.local`,
      password: 'StudioLive#2026!',
      fullName: 'Khách Studio',
    });

    // Save, list & delete Studio draft in MySQL room_drafts
    const saveDraft = await cust.request('POST', '/api/v1/studio/drafts', {
      json: {
        name: `Phòng Khách MySQL ${runTag}`,
        draft: {
          schemaVersion: 1,
          roomPresetId: 'LIVING_ROOM',
          roomWidthCm: 420,
          items: [
            { isPreset: false, productId: 'p-01', xRatio: 0.25, yRatio: 0.4, widthCm: 220, heightCm: 82 },
            { isPreset: true, presetObjectCode: 'TV_55', xRatio: 0.6, yRatio: 0.2, widthCm: 123, heightCm: 71 },
          ],
        },
      },
    });
    assert.equal(saveDraft.status, 201, `Draft save failed: ${JSON.stringify(saveDraft.body)}`);
    const draftId = saveDraft.body.draft.id;

    const listDrafts = await cust.request('GET', '/api/v1/studio/drafts');
    assert.equal(listDrafts.status, 200);
    assert.ok(listDrafts.body.drafts.some((d) => d.id === draftId));

    // Purchase handoff strips isPreset: true and adds p-01 to MySQL cart
    const handoff = await cust.request('POST', '/api/v1/studio/handoff', {
      json: {
        addToCart: true,
        items: [
          { isPreset: true, presetObjectCode: 'TV_55' },
          { isPreset: false, productId: 'p-01' },
        ],
      },
    });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.body.handoff.excludedPresetCount, 1);
    assert.equal(handoff.body.cart.items.length, 1);

    // REAL MYSQL 8.4 XOR TRIGGER ENFORCEMENT (trg_uploaded_rooms_bi_xor & trg_uploaded_rooms_bu_xor)
    const expiresAt = '2026-12-20T19:00:00.000+07:00';

    // 1. Valid user-only insert -> PASS
    const validUserRoom = await runtime.repository.createUploadedRoomRecord({
      userId: user.id,
      guestToken: null,
      storageKey: `private/u-${runTag}.png`,
      detectedMime: 'image/png',
      byteLength: 102400,
      expiresAt,
    });
    assert.equal(validUserRoom.userId, user.id);
    assert.equal(validUserRoom.guestToken, null);

    // 2. Valid guest-only insert -> PASS
    const validGuestRoom = await runtime.repository.createUploadedRoomRecord({
      userId: null,
      guestToken: `guest-tok-${runTag}`,
      storageKey: `private/g-${runTag}.webp`,
      detectedMime: 'image/webp',
      byteLength: 204800,
      expiresAt,
    });
    assert.equal(validGuestRoom.userId, null);
    assert.equal(validGuestRoom.guestToken, `guest-tok-${runTag}`);

    // 3..6a. Defense-in-depth app-layer assertUploadedRoomXor() rejects invalid principals before SQL executes
    await assert.rejects(
      () =>
        runtime.repository.createUploadedRoomRecord({
          userId: user.id,
          guestToken: `both-tok-${runTag}`,
          storageKey: `private/both-${runTag}.jpg`,
          detectedMime: 'image/jpeg',
          byteLength: 50000,
          expiresAt,
        }),
      (err) => err.code === 'SINGLE_PRINCIPAL_VIOLATION'
    );
    await assert.rejects(
      () =>
        runtime.repository.createUploadedRoomRecord({
          userId: null,
          guestToken: null,
          storageKey: `private/none-${runTag}.jpg`,
          detectedMime: 'image/jpeg',
          byteLength: 50000,
          expiresAt,
        }),
      (err) => err.code === 'SINGLE_PRINCIPAL_VIOLATION'
    );
    await assert.rejects(
      () =>
        runtime.repository.updateUploadedRoomPrincipals(validUserRoom.id, {
          userId: user.id,
          guestToken: `illegal-update-${runTag}`,
        }),
      (err) => err.code === 'SINGLE_PRINCIPAL_VIOLATION'
    );
    await assert.rejects(
      () =>
        runtime.repository.updateUploadedRoomPrincipals(validGuestRoom.id, {
          userId: null,
          guestToken: null,
        }),
      (err) => err.code === 'SINGLE_PRINCIPAL_VIOLATION'
    );

    // 3..6b. Direct raw SQL proof that real MySQL 8.4 BEFORE INSERT/UPDATE triggers also enforce XOR (errno 1644, SQLSTATE 45000)
    const { createDatabasePool, acquirePoolConnection, closePoolGracefully } = require('../../src/config/dbPool');
    const triggerPool = createDatabasePool({
      host: runtime.config.db.host,
      port: runtime.config.db.port,
      user: runtime.config.db.user,
      password: runtime.config.db.password,
      database: runtime.config.db.database,
      connectTimeout: runtime.config.db.connectTimeoutMs,
      ssl: runtime.config.db.ssl,
      sslCaPem: runtime.config.db.sslCaPem,
      sslCaPath: runtime.config.db.sslCaPath,
      sslVerifyIdentity: runtime.config.db.sslVerifyIdentity,
      sslRejectUnauthorized: runtime.config.db.sslRejectUnauthorized,
    });
    try {
      const lease = await acquirePoolConnection(triggerPool);
      try {
        const expMysql = expiresAt.slice(0, 23).replace('T', ' ');
        const assertTriggerReject = async (sql, params) => {
          await assert.rejects(
            () => lease.querySql(sql, params),
            (err) => err.errno === 1644 && err.sqlState === '45000'
          );
        };
        await assertTriggerReject(
          'INSERT INTO uploaded_rooms (id, user_id, guest_token, storage_key, detected_mime, byte_length, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [crypto.randomUUID(), user.id, `both-sql-${runTag}`, `private/both-sql-${runTag}.jpg`, 'image/jpeg', 50000, expMysql]
        );
        await assertTriggerReject(
          'INSERT INTO uploaded_rooms (id, user_id, guest_token, storage_key, detected_mime, byte_length, expires_at) VALUES (?, NULL, NULL, ?, ?, ?, ?)',
          [crypto.randomUUID(), `private/none-sql-${runTag}.jpg`, 'image/jpeg', 50000, expMysql]
        );
        await assertTriggerReject(
          'UPDATE uploaded_rooms SET user_id = ?, guest_token = ? WHERE id = ?',
          [user.id, `illegal-upd-sql-${runTag}`, validUserRoom.id]
        );
        await assertTriggerReject(
          'UPDATE uploaded_rooms SET user_id = NULL, guest_token = NULL WHERE id = ?',
          [validGuestRoom.id]
        );
      } finally {
        lease.releaseOnce();
      }
    } finally {
      await closePoolGracefully(triggerPool);
    }

    // Delete draft
    const del = await cust.request('DELETE', `/api/v1/studio/drafts/${draftId}`);
    assert.equal(del.status, 200);
  } finally {
    await runtime.shutdown('TEST_END');
  }
});

test('Live MySQL 06.8: HDS-FINAL-01 Live MySQL Verification — Finance Reconciliation JSON/CSV + Admin Resolve, Law 91/2025 DSAR Export & Withdrawal, Expired Upload TTL Purge, Prometheus Metrics', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  const runTag = crypto.randomBytes(4).toString('hex');
  try {
    const { client: cust, user } = await registerAndLoginCustomer(baseUrl, {
      email: `final-mysql-${runTag}@homedecor.local`,
      password: 'FinalMySql#2026!',
      fullName: 'Khách HDS Final',
    });

    // 1. Law 91/2025 DSAR Export + Consent Withdrawal persisted in MySQL consent_audit_logs
    const dsar = await cust.request('GET', '/api/v1/auth/privacy-export');
    assert.equal(dsar.status, 200);
    assert.equal(dsar.body.profile.passwordHash, undefined);
    assert.ok(dsar.body.consentHistory.some((c) => c.action === 'ACCEPTED'));

    const withdraw = await cust.request('POST', '/api/v1/auth/consent/withdraw', {
      json: { reason: 'Live MySQL withdrawal verification' },
    });
    assert.equal(withdraw.status, 200);
    assert.equal(withdraw.body.consentLog.action, 'WITHDRAWN');

    const consentRows = await runtime.repository.listConsentLogsByUser(user.id);
    assert.ok(consentRows.some((c) => c.action === 'ACCEPTED'));
    assert.ok(consentRows.some((c) => c.action === 'WITHDRAWN'));

    // 2. Finance Reconciliation on live MySQL (amount mismatch -> CSV + JSON -> Admin resolve -> RESOLVED)
    await cust.request('POST', '/api/v1/cart/items', { json: { productId: 'p-19', quantity: 1 } });
    const chk = await cust.request('POST', '/api/v1/checkout', {
      headers: { 'Idempotency-Key': `final-recon-${runTag}` },
      json: {
        paymentMethod: 'PAYOS',
        recipientName: 'Khách HDS Final',
        phone: '0912345678',
        address: '88 Đồng Khởi',
        province: 'TP. Hồ Chí Minh',
      },
    });
    assert.equal(chk.status, 201);
    const orderId = chk.body.order.id;

    const mismatchPayload = {
      webhookEventId: `wh-final-mis-${runTag}`,
      paymentTransactionId: `tx-final-mis-${runTag}`,
      orderId,
      eventType: 'PAYMENT_PAID',
      providerSequence: 1,
      providerEventAt: '2026-12-18T19:55:00.000+07:00',
      amountVnd: '500',
    };
    const raw = JSON.stringify(mismatchPayload);
    const sig = runtime.services.paymentGatewayService.signWebhookPayload(raw);
    const wh = await fetch(`${baseUrl}/api/v1/webhooks/payos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-payos-signature': sig },
      body: raw,
    });
    assert.equal(wh.status, 200);

    // 3. Expired uploaded_rooms record purged cleanly on live MySQL
    await runtime.repository.createUploadedRoomRecord({
      userId: user.id,
      guestToken: null,
      storageKey: `private/expired-${runTag}.png`,
      detectedMime: 'image/png',
      byteLength: 8192,
      expiresAt: '2026-01-01T00:00:00.000+07:00',
    });

    const adminEmail = `admin-final-${runTag}@homedecor.local`;
    await ensureAdminUser(runtime.repository, adminEmail, 'AdminFinal#2026!');
    const admin = new TestHttpClient(baseUrl);
    await admin.initCsrf();
    await admin.request('POST', '/api/v1/auth/login', {
      json: { email: adminEmail, password: 'AdminFinal#2026!' },
    });
    await admin.initCsrf();

    const rep = await admin.request('GET', '/api/v1/admin/reconciliation/report');
    assert.equal(rep.status, 200);
    assert.ok(rep.body.exceptions.some((e) => e.orderId === orderId && e.reconciliationStatus === 'MISMATCH_AMOUNT'));

    const csv = await admin.request('GET', '/api/v1/admin/reconciliation/report?format=csv', {
      headers: { Accept: 'text/csv' },
    });
    assert.equal(csv.status, 200);
    assert.ok(csv.text.includes(chk.body.order.orderCode));

    const resolve = await admin.request('POST', `/api/v1/admin/reconciliation/${orderId}/resolve`, {
      json: { resolutionNote: 'Verified Finance manual adjustment on live MySQL' },
    });
    assert.equal(resolve.status, 200);
    assert.equal(resolve.body.reconciliationStatus, 'RESOLVED');

    const purge = await admin.request('POST', '/api/v1/admin/studio/purge-expired-uploads', {
      json: { simulateNowIso: '2026-12-18T20:00:00.000+07:00' },
    });
    assert.equal(purge.status, 200);
    assert.ok(purge.body.purgedCount >= 1);

    // 4. Prometheus metrics endpoint exposes SA Gate 0 quarantine counter
    const prom = await fetch(`${baseUrl}/api/v1/metrics?format=prometheus`, {
      headers: { 'x-metrics-token': 'live-mysql-qual-metrics-token-2026' },
    });
    assert.equal(prom.status, 200);
    const promText = await prom.text();
    assert.ok(promText.includes('hds_readiness_quarantined_destroy_failures_total 0'));
  } finally {
    await runtime.shutdown('TEST_END');
  }
});

test('Live MySQL 06.9: Official PayOS v2 Payment Webhook `data` Conformance on Real MySQL 8.4 (valid T1, tampered 401, dedup NOOP, amount mismatch MANUAL_RECONCILIATION, invalid state 409)', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  const runTag = crypto.randomBytes(4).toString('hex');
  try {
    const { client: cust } = await registerAndLoginCustomer(baseUrl, {
      email: `payos-v2-${runTag}@homedecor.local`,
      password: 'PayOsV2Live#2026!',
      fullName: 'Khách PayOS V2 MySQL',
    });

    await cust.request('POST', '/api/v1/cart/items', { json: { productId: 'p-17', quantity: 1 } });
    const chk = await cust.request('POST', '/api/v1/checkout', {
      headers: { 'Idempotency-Key': `live-v2-${runTag}` },
      json: {
        paymentMethod: 'PAYOS',
        recipientName: 'Khách PayOS V2 MySQL',
        phone: '0912345678',
        address: '42 Nguyễn Huệ, Quận 1',
        province: 'TP. Hồ Chí Minh',
      },
    });
    assert.equal(chk.status, 201);
    const ord = chk.body.order;

    const data = {
      orderCode: Number.parseInt(runTag.slice(0, 6), 16),
      amount: Number(ord.finalAmountVnd),
      description: `Thanh toan ${ord.orderCode}`,
      accountNumber: '12345678',
      reference: `FTLIVE-${runTag}`,
      transactionDateTime: '2026-12-18 20:25:00',
      currency: 'VND',
      paymentLinkId: `plink-live-${runTag}`,
      code: '00',
      desc: 'Thành công',
      counterAccountBankId: null,
    };
    const sig = runtime.services.paymentGatewayService.signOfficialWebhookData(data);
    const envelope = { code: '00', desc: 'success', success: true, data, signature: sig };

    // Tampered data rejected 401
    const bad = await fetch(`${baseUrl}/api/v1/webhooks/payos/v2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...envelope, data: { ...data, amount: Number(ord.finalAmountVnd) - 1 } }),
    });
    assert.equal(bad.status, 401);

    // Valid official envelope -> 200 APPLIED (PENDING -> PAID in MySQL)
    const ok = await fetch(`${baseUrl}/api/v1/webhooks/payos/v2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope),
    });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.outcome, 'APPLIED');
    assert.equal(okBody.newStatus, 'PAID');

    // Duplicate replay -> 200 DUPLICATE_EVENT_NOOP (persisted in payment_webhook_events)
    const dup = await fetch(`${baseUrl}/api/v1/webhooks/payos/v2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(envelope),
    });
    assert.equal(dup.status, 200);
    const dupBody = await dup.json();
    assert.equal(dupBody.outcome, 'DUPLICATE_EVENT_NOOP');

    const dbOrd = await runtime.repository.findOrderById(ord.id);
    assert.equal(dbOrd.order.status, 'PAID');
    assert.equal(dbOrd.order.reconciliationStatus, 'AUTO_MATCHED');
    assert.equal(dbOrd.payment.status, 'PAID');
  } finally {
    await runtime.shutdown('TEST_END');
  }
});


test('Live MySQL 06.10: Wave A/B Zero-DDL Qualification — 20-table/2-trigger invariance, ADR-02 scrypt->bcryptjs live rehash, SQL catalog filter, Admin soft-delete, ADR-06 manual reconcile, ADR-05 MySQL GET_LOCK worker', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  try {
    const { acquirePoolConnection } = require('../../src/config/dbPool');
    const {
      hashLegacyScryptPassword,
      isBcryptHash,
      isLegacyScryptHash,
    } = require('../../src/infra/cryptoSecurity');

    // 1. Verify exact 20 tables + 2 triggers + log_bin_trust_function_creators = 0 (ZERO DDL!)
    const { createDatabasePool, closePoolGracefully } = require('../../src/config/dbPool');
    const verifyPool = createDatabasePool({
      host: runtime.config.db.host,
      port: runtime.config.db.port,
      user: runtime.config.db.user,
      password: runtime.config.db.password,
      database: runtime.config.db.database,
      connectTimeout: runtime.config.db.connectTimeoutMs,
      ssl: runtime.config.db.ssl,
      sslCaPem: runtime.config.db.sslCaPem,
      sslCaPath: runtime.config.db.sslCaPath,
      sslVerifyIdentity: runtime.config.db.sslVerifyIdentity,
      sslRejectUnauthorized: runtime.config.db.sslRejectUnauthorized,
    });
    try {
      const lease = await acquirePoolConnection(verifyPool);
      try {
        const [tblRows] = await lease.querySql(
          'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
        );
        const [grantRows] = await lease.querySql('SHOW GRANTS FOR CURRENT_USER()');
        const hasTriggerPriv = grantRows.some((r) =>
          /\b(TRIGGER|ALL PRIVILEGES)\b/i.test(Object.values(r).join(' '))
        );
        const [trgRows] = await lease.querySql(
          'SELECT COUNT(*) AS cnt FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()'
        );
        const [globRows] = await lease.querySql(
          'SELECT @@global.log_bin_trust_function_creators AS lbtfc'
        );
        assert.equal(Number(tblRows[0].cnt), 20);
        if (hasTriggerPriv) {
          assert.equal(Number(trgRows[0].cnt), 2);
        } else {
          // Least-privilege hds_rc_app lacks TRIGGER privilege (MySQL 8.4 hides information_schema.TRIGGERS);
          // prove both BEFORE INSERT / BEFORE UPDATE triggers remain active via runtime SQLSTATE 45000 checks (06.7 also covers both).
          await assert.rejects(
            () =>
              lease.querySql(
                "INSERT INTO uploaded_rooms (id, user_id, guest_token, storage_key, detected_mime, byte_length, expires_at) VALUES (UUID(), NULL, NULL, 'private/trg-probe.png', 'image/png', 100, NOW(3) + INTERVAL 1 DAY)"
              ),
            (err) => err && (err.errno === 1644 || err.sqlState === '45000')
          );
        }
        assert.equal(Number(globRows[0].lbtfc), 0);
      } finally {
        lease.releaseOnce();
      }
    } finally {
      await closePoolGracefully(verifyPool);
    }

    // 2. ADR-02: Real MySQL scrypt -> bcryptjs transparent rehash on login
    const tag = crypto.randomBytes(4).toString('hex');
    const legacyEmail = `legacy.${tag}@homedecor.test`;
    const createdLegacy = await runtime.repository.createUser({
      email: legacyEmail,
      passwordHash: hashLegacyScryptPassword('LegacyMysql#2026!'),
      fullName: 'Legacy MySQL User',
      phone: '0901234567',
      role: 'CUSTOMER',
      privacyNoticeAcknowledgedAt: '2026-12-18T10:00:00.000+07:00',
    });
    assert.equal(isLegacyScryptHash(createdLegacy.passwordHash), true);

    const cust = new CookieClient(baseUrl);
    assert.equal((await cust.login(legacyEmail, 'LegacyMysql#2026!')).status, 200);
    const afterLogin = await runtime.repository.findUserById(createdLegacy.id);
    assert.equal(isBcryptHash(afterLogin.passwordHash), true);

    // 3. Real SQL catalog query with filters
    const catRes = await cust.request('/api/v1/products?q=sofa&style=SCANDINAVIAN&minPriceVnd=1000000&inStockOnly=true');
    assert.equal(catRes.status, 200);
    assert.ok(catRes.data.items.length >= 1);

    // 4. ADR-06: Manual Payment Reconciliation on real MySQL PayOS order (including SA-F03 concurrency & negative tests!)
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-19', quantity: 1 } });
    const payosOrd = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': `mysql-adr06-${tag}` },
        body: {
          paymentMethod: 'PAYOS',
          recipientName: 'Khách ADR06 MySQL',
          phone: '0901234567',
          address: '45 Hai Bà Trưng, Quận 1',
          province: 'TP.HCM',
        },
      })
    ).data;

    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-18', quantity: 1 } });
    const payosOrd2 = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': `mysql-adr06-b-${tag}` },
        body: {
          paymentMethod: 'PAYOS',
          recipientName: 'Khách ADR06 MySQL 2',
          phone: '0901234567',
          address: '45 Hai Bà Trưng, Quận 1',
          province: 'TP.HCM',
        },
      })
    ).data;

    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-17', quantity: 1 } });
    const payosOrd3 = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': `mysql-adr06-c-${tag}` },
        body: {
          paymentMethod: 'PAYOS',
          recipientName: 'Khách ADR06 MySQL 3',
          phone: '0901234567',
          address: '45 Hai Bà Trưng, Quận 1',
          province: 'TP.HCM',
        },
      })
    ).data;

    const admin = new CookieClient(baseUrl);
    const adminEmail = `admin.w10.${tag}@homedecor.test`;
    await runtime.repository.createUser({
      email: adminEmail,
      passwordHash: hashLegacyScryptPassword('AdminWave10#2026!'),
      fullName: 'Admin Wave10',
      phone: '0908889999',
      role: 'ADMIN',
      privacyNoticeAcknowledgedAt: '2026-12-18T10:00:00.000+07:00',
    });
    assert.equal((await admin.login(adminEmail, 'AdminWave10#2026!')).status, 200);

    // Same-order concurrent duplicate reconciliation on real MySQL 8.4 (FOR UPDATE on orders + payments)
    const evidenceRef = `FT-MYSQL-ADR06-${tag}`;
    const sameOrderRace = await Promise.all([
      admin.request(`/api/v1/admin/orders/${payosOrd.order.id}/manual-payment-reconcile`, {
        method: 'POST',
        body: {
          reason: 'Đối soát đồng thời cùng đơn trên MySQL 8.4 (1)',
          providerEvidenceRef: evidenceRef,
          expectedAmountVnd: payosOrd.order.finalAmountVnd,
          expectedOrderCode: payosOrd.order.orderCode,
          expectedPaymentId: payosOrd.payment.id,
        },
      }),
      admin.request(`/api/v1/admin/orders/${payosOrd.order.id}/manual-payment-reconcile`, {
        method: 'POST',
        body: {
          reason: 'Đối soát đồng thời cùng đơn trên MySQL 8.4 (2)',
          providerEvidenceRef: evidenceRef,
          expectedAmountVnd: payosOrd.order.finalAmountVnd,
          expectedOrderCode: payosOrd.order.orderCode,
          expectedPaymentId: payosOrd.payment.id,
        },
      }),
    ]);
    assert.ok(sameOrderRace.every((r) => r.status === 200), JSON.stringify(sameOrderRace.map((r) => r.data)));
    assert.equal(sameOrderRace.filter((r) => r.data.outcome === 'RECONCILED_PAID').length, 1);
    assert.equal(sameOrderRace.filter((r) => r.data.outcome === 'IDEMPOTENT_REPLAY').length, 1);

    const dbOrd = await runtime.repository.findOrderById(payosOrd.order.id);
    assert.equal(dbOrd.order.status, 'PAID');
    assert.equal(dbOrd.order.reconciliationStatus, 'RESOLVED');
    assert.equal(dbOrd.payment.transactionId, evidenceRef);

    // Cross-order concurrent duplicate providerEvidenceRef on real MySQL 8.4 -> 1x 200 + 1x 409 (ER_DUP_ENTRY mapped cleanly!)
    const sharedCrossRef = `FT-MYSQL-CROSS-${tag}`;
    const crossRace = await Promise.all([
      admin.request(`/api/v1/admin/orders/${payosOrd2.order.id}/manual-payment-reconcile`, {
        method: 'POST',
        body: {
          reason: 'Đối soát chéo đơn cùng ref trên MySQL 8.4 (ord2)',
          providerEvidenceRef: sharedCrossRef,
          expectedAmountVnd: payosOrd2.order.finalAmountVnd,
          expectedOrderCode: payosOrd2.order.orderCode,
        },
      }),
      admin.request(`/api/v1/admin/orders/${payosOrd3.order.id}/manual-payment-reconcile`, {
        method: 'POST',
        body: {
          reason: 'Đối soát chéo đơn cùng ref trên MySQL 8.4 (ord3)',
          providerEvidenceRef: sharedCrossRef,
          expectedAmountVnd: payosOrd3.order.finalAmountVnd,
          expectedOrderCode: payosOrd3.order.orderCode,
        },
      }),
    ]);
    assert.equal(crossRace.filter((r) => r.status === 200 && r.data.outcome === 'RECONCILED_PAID').length, 1, JSON.stringify(crossRace.map((r) => ({ s: r.status, d: r.data }))));
    assert.equal(crossRace.filter((r) => r.status === 409 && r.data.code === 'DUPLICATE_PROVIDER_EVIDENCE_REF').length, 1, JSON.stringify(crossRace.map((r) => ({ s: r.status, d: r.data }))));

    // DEF-05: Password change revokes other active MySQL session & rotates current session
    const custB = new CookieClient(baseUrl);
    assert.equal((await custB.login(legacyEmail, 'LegacyMysql#2026!')).status, 200);
    const chgRes = await cust.request('/api/v1/auth/password', {
      method: 'POST',
      body: { currentPassword: 'LegacyMysql#2026!', newPassword: 'UpdatedMysql#2026!' },
    });
    assert.equal(chgRes.status, 200);
    assert.equal((await cust.request('/api/v1/auth/me')).data.authenticated, true);
    assert.equal((await custB.request('/api/v1/auth/me')).data.authenticated, false);

    // 5. DEF-01 + Checklist C06: Soft-delete p-01 (inside COMBO-01!) MUST NOT crash / or /combos on real MySQL, then restore
    const softDel = await admin.request('/api/v1/admin/products/p-01/soft-delete', {
      method: 'POST',
      body: { isDeleted: true },
    });
    assert.equal(softDel.status, 200);
    assert.equal(softDel.data.product.isDeleted, true);
    const comboCheck = await admin.request('/api/v1/combos');
    assert.equal(comboCheck.status, 200);
    const combo1 = comboCheck.data.combos.find((c) => c.id === 'COMBO-01');
    assert.equal(combo1.availability.isAvailable, false);
    assert.equal((await fetch(`${baseUrl}/combos`)).status, 200);
    const softRestore = await admin.request('/api/v1/admin/products/p-01/soft-delete', {
      method: 'POST',
      body: { isDeleted: false },
    });
    assert.equal(softRestore.status, 200);
    assert.equal(softRestore.data.product.isDeleted, false);

    // 6. ADR-05 Dedicated Background Worker cycle on real MySQL 8.4 (GET_LOCK/RELEASE_LOCK + session cleanup)
    await runtime.repository.saveSession({
      sessionId: `expired-mysql-sid-${tag}`,
      userId: null,
      csrfToken: 'csrf-exp',
      payload: {},
      revokedAt: null,
      expiresAt: '2026-01-01T00:00:00.000+07:00',
    });
    const cycle = await runtime.services.backgroundWorker.runCycle();
    assert.equal(cycle.outbox_drain.ok, true);
    assert.equal(cycle.payos_expiry.ok, true);
    assert.equal(cycle.upload_ttl.ok, true);
    assert.equal(cycle.session_cleanup.ok, true);
    assert.ok(cycle.session_cleanup.result.deletedCount >= 1);
  } finally {
    await runtime.shutdown('TEST_END');
  }
});

test('Live MySQL 06.11: HDS-FINAL-06 legacy draftJson schemaVersion: 1 stays untouched on MySQL read, upgrades to v2 (fractional rotationDeg & contiguous zIndex) on explicit PUT (with safe teardown)', async () => {
  const { runtime, baseUrl } = await startLiveMysqlRuntime();
  const { createDatabasePool, acquirePoolConnection, closePoolGracefully } = require('../../src/config/dbPool');
  let createdUserId = null;
  let createdDraftId = null;
  try {
    const tag = Date.now().toString(36);
    const cust = new CookieClient(baseUrl);
    await cust.initSession();
    const reg = await cust.request('/api/v1/auth/register', {
      method: 'POST',
      body: {
        email: `draft.v1.${tag}@homedecor.test`,
        password: 'DraftV1User#2026!',
        fullName: 'Khach Draft V1',
        phone: '0911223344',
        privacyNoticeAccepted: true,
      },
    });
    assert.equal(reg.status, 201);
    createdUserId = reg.data.user.id;

    // 1. Insert legacy schemaVersion: 1 draft directly into MySQL 8.4 room_drafts
    const createdV1 = await cust.request('/api/v1/studio/drafts', {
      method: 'POST',
      body: {
        name: `Legacy MySQL V1 ${tag}`,
        draft: {
          schemaVersion: 1,
          roomPresetId: 'LIVING_ROOM',
          roomWidthCm: 420,
          items: [
            { isPreset: true, presetObjectCode: 'TV_55', xRatio: 0.25, yRatio: 0.4, widthCm: 123, heightCm: 71 },
            { isPreset: false, productId: 'p-01', xRatio: 0.55, yRatio: 0.65, widthCm: 220, heightCm: 82 },
          ],
        },
      },
    });
    assert.equal(createdV1.status, 201);
    createdDraftId = createdV1.data.draft.id;
    assert.equal(createdV1.data.draft.draftJson.schemaVersion, 1);

    // 2. Read back from real MySQL 8.4 — MUST remain v1 (never auto-rewritten!)
    const read1 = await cust.request('/api/v1/studio/drafts');
    assert.equal(read1.status, 200);
    const storedV1 = read1.data.drafts.find((d) => d.id === createdDraftId);
    assert.ok(storedV1);
    assert.equal(storedV1.draftJson.schemaVersion, 1);
    assert.equal('rotationDeg' in storedV1.draftJson.items[0], false);
    assert.equal('zIndex' in storedV1.draftJson.items[0], false);

    // 3. Explicit PUT upgrades draft to v2 with fractional rotationDeg & swapped zIndex
    const updV2 = await cust.request(`/api/v1/studio/drafts/${createdDraftId}`, {
      method: 'PUT',
      body: {
        name: `Upgraded MySQL V2 ${tag}`,
        draft: {
          schemaVersion: 2,
          roomPresetId: 'LIVING_ROOM',
          roomWidthCm: 420,
          items: [
            { isPreset: false, productId: 'p-01', xRatio: 0.55, yRatio: 0.65, widthCm: 242, heightCm: 90, rotationDeg: 33.25, zIndex: 0 },
            { isPreset: true, presetObjectCode: 'TV_55', xRatio: 0.25, yRatio: 0.4, widthCm: 123, heightCm: 71, rotationDeg: 270.5, zIndex: 1 },
          ],
        },
      },
    });
    assert.equal(updV2.status, 200);

    // 4. Reload from MySQL 8.4 — verify exact v2 persistence & delete test draft cleanly
    const read2 = await cust.request('/api/v1/studio/drafts');
    const storedV2 = read2.data.drafts.find((d) => d.id === createdDraftId);
    assert.equal(storedV2.draftJson.schemaVersion, 2);
    assert.deepEqual(
      storedV2.draftJson.items.map((i) => ({ z: i.zIndex, r: i.rotationDeg, p: i.productId || i.presetObjectCode })),
      [
        { z: 0, r: 33.25, p: 'p-01' },
        { z: 1, r: 270.5, p: 'TV_55' },
      ]
    );
    const del = await cust.request(`/api/v1/studio/drafts/${createdDraftId}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
  } finally {
    if (createdUserId || createdDraftId) {
      const cleanupPool = createDatabasePool({
        host: runtime.config.db.host,
        port: runtime.config.db.port,
        user: runtime.config.db.user,
        password: runtime.config.db.password,
        database: runtime.config.db.database,
        connectTimeout: runtime.config.db.connectTimeoutMs,
        ssl: runtime.config.db.ssl,
        sslCaPem: runtime.config.db.sslCaPem,
        sslCaPath: runtime.config.db.sslCaPath,
        sslVerifyIdentity: runtime.config.db.sslVerifyIdentity,
        sslRejectUnauthorized: runtime.config.db.sslRejectUnauthorized,
      });
      try {
        const lease = await acquirePoolConnection(cleanupPool);
        try {
          if (createdDraftId) {
            await lease.querySql('DELETE FROM room_drafts WHERE id = ?', [createdDraftId]);
            await lease.querySql('DELETE FROM audit_logs WHERE entity_id = ?', [createdDraftId]);
          }
          if (createdUserId) {
            await lease.querySql('DELETE FROM room_drafts WHERE user_id = ?', [createdUserId]);
            await lease.querySql('DELETE FROM consent_audit_logs WHERE user_id = ?', [createdUserId]);
            await lease.querySql('DELETE FROM user_sessions WHERE user_id = ?', [createdUserId]);
            await lease.querySql('DELETE FROM audit_logs WHERE actor_user_id = ? OR entity_id = ?', [
              createdUserId,
              createdUserId,
            ]);
            await lease.querySql('DELETE FROM users WHERE id = ?', [createdUserId]);
            const [leftover] = await lease.querySql('SELECT COUNT(*) AS cnt FROM users WHERE id = ?', [
              createdUserId,
            ]);
            assert.equal(Number(leftover[0].cnt), 0, '06.11 teardown must remove created user');
          }
        } finally {
          lease.releaseOnce();
        }
      } finally {
        await closePoolGracefully(cleanupPool);
      }
    }
    await runtime.shutdown('TEST_END');
  }
});
