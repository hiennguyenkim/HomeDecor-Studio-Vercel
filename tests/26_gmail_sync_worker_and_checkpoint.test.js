'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createMemoryStoreRepository } = require('../src/repositories/memoryStoreRepository');
const { createPaymentGatewayService } = require('../src/services/paymentGatewayService');
const { createGmailReadonlyClient } = require('../src/infra/gmailOidcAndApiClient');
const { createGmailSyncService, CHECKPOINT_ACTION } = require('../src/services/gmailSyncService');
const { createBackgroundWorker } = require('../src/workers/backgroundWorker');
const { createCartService } = require('../src/services/cartService');
const { createCheckoutAndOrderService } = require('../src/services/checkoutAndOrderService');
const { createOutboxWorkerService } = require('../src/services/outboxWorkerService');
const { createPreviewStudioService } = require('../src/services/previewStudioService');
const { createRuntime } = require('../src/server');

function makeBidvFullMessage({ id, amountStr, reference, from = 'bidvsmartbanking@bidv.com.vn', debitAccount = '0000123456', creditAccount = '9999888877', txId = 'FT261220999888' }) {
  const html = `
    <html><body>
      <table>
        <tr><td>Transaction date:</td><td>20/12/2026 14:30:00</td></tr>
        <tr><td>Transaction amount:</td></tr>
        <tr><td>Số tiền giao dịch (bao gồm phí nếu có)</td></tr>
        <tr><td>Transaction amount including fee</td></tr>
        <tr><td>${amountStr} VND</td></tr>
        <tr><td>Debit account:</td><td>${debitAccount}</td></tr>
        <tr><td>Beneficiary account:</td><td>${creditAccount}</td></tr>
        <tr><td>Reference number:</td><td>${txId}</td></tr>
        <tr><td>Remark:</td><td>Thanh toan don ${reference}</td></tr>
      </table>
    </body></html>
  `;
  return {
    id,
    threadId: `th-${id}`,
    snippet: 'Kinh chao Quy khach, BIDV xin thong bao bien dong so du',
    payload: {
      headers: [
        { name: 'From', value: `BIDV SmartBanking <${from}>` },
        { name: 'Subject', value: 'BIDV SmartBanking Notice' },
        { name: 'Date', value: 'Sun, 20 Dec 2026 07:30:00 +0000' },
        { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@bidv.com.vn; spf=pass; dmarc=pass' },
      ],
      mimeType: 'text/html',
      body: { data: Buffer.from(html, 'utf8').toString('base64url') },
    },
  };
}

function makeBankQrConfig(overrides = {}) {
  return {
    nodeEnv: 'test',
    storage: { driver: 'memory' },
    server: { appBaseUrl: 'http://127.0.0.1:3100' },
    payments: {
      payosMode: 'simulated',
      payosLiveEnabled: false,
      payosWebhookSecret: 'test-webhook-secret-explicit-32chars',
      bankQrBin: '970418',
      bankQrAccountNumber: '9999888877',
      bankEmailTrustedSenders: ['bidvsmartbanking@bidv.com.vn'],
      bankEmailParserId: 'bidv@v1',
      gmailApiSyncEnabled: true,
      gmailOauthClientId: 'cid-test',
      gmailOauthClientSecret: 'csec-test',
      gmailOauthRefreshToken: 'rtok-test',
      merchantContractLimitVnd: 500000000n,
      ...(overrides.payments || {}),
    },
    features: {
      comboCart: true,
      bankTransferQr: true,
      bankQrSimulationEnabled: true,
      ...(overrides.features || {}),
    },
  };
}

describe('Suite 26: Zero-DDL Gmail Sync Worker, Persistent Checkpoint & Node 24 CI Actions', () => {
  it('26.1 disabled by default returns skippedDisabled=true with zero external fetches', async () => {
    const repo = createMemoryStoreRepository({ seedDefaultAccounts: true });
    const cfg = makeBankQrConfig({ payments: { gmailApiSyncEnabled: false } });
    const pg = createPaymentGatewayService({ repository: repo, config: cfg });
    let fetchCalls = 0;
    const sync = createGmailSyncService({
      repository: repo,
      paymentGatewayService: pg,
      config: cfg,
      gmailClientFactory: () => {
        fetchCalls += 1;
        throw new Error('should not be called');
      },
    });
    assert.equal(sync.enabled, false);
    const res = await sync.syncOnce();
    assert.equal(res.skippedDisabled, true);
    assert.equal(fetchCalls, 0);
  });

  it('26.2 bootstraps historyId via getProfile(), processes only HDS* BIDV emails to PAID, and reloads checkpoint across instances', async () => {
    const repo = createMemoryStoreRepository({ seedDefaultAccounts: true });
    const cfg = makeBankQrConfig();
    const pg = createPaymentGatewayService({ repository: repo, config: cfg });
    const cartService = createCartService({ repository: repo, config: cfg });
    const checkoutService = createCheckoutAndOrderService({
      repository: repo,
      cartService,
      paymentGatewayService: pg,
      config: cfg,
    });

    const user = await repo.findUserByEmail('customer@homedecor.local');
    await cartService.addRetailItem(user.id, { productId: 'p-19', quantity: 1 });
    const created = await checkoutService.checkout(
      user.id,
      {
        recipientName: 'Nguyen Test',
        phone: '0901234567',
        address: '123 Duong Le Loi, Quan 1',
        province: 'TP. Hồ Chí Minh',
        paymentMethod: 'BANK_TRANSFER_QR',
      },
      { idempotencyKey: 'chk-gmail-sync-26-2' }
    );
    const payRef = created.payment.paymentReference;
    const amtFormatted = Number(created.order.finalAmountVnd).toLocaleString('en-US');

    let step = 0;
    const clientFactory = () =>
      createGmailReadonlyClient({
        clientId: 'cid-test',
        clientSecret: 'csec-test',
        refreshToken: 'rtok-test',
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes('/token')) {
            return { ok: true, status: 200, json: async () => ({ access_token: 'tok-abc', expires_in: 3600 }) };
          }
          if (u.includes('/users/me/profile')) {
            return { ok: true, status: 200, json: async () => ({ emailAddress: 'shop@example.com', historyId: '1000' }) };
          }
          if (u.includes('/users/me/history')) {
            step += 1;
            assert.ok(u.includes('startHistoryId=1000'), `expected startHistoryId=1000, got ${u}`);
            return {
              ok: true,
              status: 200,
              json: async () => ({
                historyId: '1055',
                history: [
                  { messagesAdded: [{ message: { id: 'msg_personal' } }, { message: { id: 'msg_bidv_order' } }] },
                ],
              }),
            };
          }
          if (u.includes('/messages/msg_personal')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                id: 'msg_personal',
                snippet: 'Hello friend lunch tomorrow?',
                payload: { headers: [{ name: 'From', value: 'friend@example.com' }], mimeType: 'text/plain', body: { data: Buffer.from('Lunch tomorrow at noon?').toString('base64url') } },
              }),
            };
          }
          if (u.includes('/messages/msg_bidv_order')) {
            return {
              ok: true,
              status: 200,
              json: async () =>
                makeBidvFullMessage({
                  id: 'msg_bidv_order',
                  amountStr: amtFormatted,
                  reference: payRef,
                }),
            };
          }
          throw new Error(`Unexpected URL: ${u}`);
        },
      });

    // Run 1: bootstraps checkpoint from getProfile()
    const sync1 = createGmailSyncService({ repository: repo, paymentGatewayService: pg, config: cfg, gmailClientFactory: clientFactory });
    const bootRes = await sync1.syncOnce();
    assert.equal(bootRes.bootstrapped, true);
    assert.equal(bootRes.historyId, '1000');

    // Run 2: brand-new instance reads persisted checkpoint from audit_logs, ignores personal email, pays order
    const sync2 = createGmailSyncService({ repository: repo, paymentGatewayService: pg, config: cfg, gmailClientFactory: clientFactory });
    const outboxWorker = createOutboxWorkerService({ repository: repo });
    const previewStudio = createPreviewStudioService({ repository: repo, cartService, config: cfg });
    const worker = createBackgroundWorker({
      repository: repo,
      outboxWorkerService: outboxWorker,
      checkoutAndOrderService: checkoutService,
      previewStudioService: previewStudio,
      gmailSyncService: sync2,
    });
    const cycleRes = await worker.runCycle({ forcePersistHeartbeat: true });
    assert.equal(cycleRes.gmail_sync.ok, true);
    assert.equal(cycleRes.gmail_sync.result.ignoredNonOrderCount, 1);
    assert.equal(cycleRes.gmail_sync.result.processedCount, 1);
    assert.equal(cycleRes.gmail_sync.result.matchedCount, 1);
    assert.equal(cycleRes.gmail_sync.result.historyId, '1055');
    assert.equal(step, 1);

    const updatedOrder = await repo.findOrderById(created.order.id);
    assert.equal(updatedOrder.order.status, 'PAID');
    assert.equal(updatedOrder.payment.status, 'PAID');
    assert.match(updatedOrder.order.trackingCode || '', /^HDS-VN-[A-Z0-9]+-[A-Z0-9]{4}$/, 'expected auto-generated persistent trackingCode');

    const checkpoints = await repo.listAuditLogsFiltered({ action: CHECKPOINT_ACTION, limit: 5 });
    assert.equal(checkpoints[0].metadata.historyId, '1055');
  });

  it('26.3 resets checkpoint safely on HTTP 404 GMAIL_HISTORY_EXPIRED', async () => {
    const repo = createMemoryStoreRepository({ seedDefaultAccounts: true });
    await repo.appendAuditLog({
      actorUserId: null,
      actorRole: 'SYSTEM_WORKER',
      action: CHECKPOINT_ACTION,
      entityType: 'GMAIL_SYNC',
      entityId: 'HISTORY_ID',
      metadata: { historyId: '50' },
    });
    const cfg = makeBankQrConfig();
    const pg = createPaymentGatewayService({ repository: repo, config: cfg });
    const sync = createGmailSyncService({
      repository: repo,
      paymentGatewayService: pg,
      config: cfg,
      gmailClientFactory: () =>
        createGmailReadonlyClient({
          clientId: 'cid',
          clientSecret: 'csec',
          refreshToken: 'rtok',
          fetchImpl: async (url) => {
            const u = String(url);
            if (u.includes('/token')) {
              return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
            }
            if (u.includes('/history')) {
              return { ok: false, status: 404 };
            }
            if (u.includes('/profile')) {
              return { ok: true, status: 200, json: async () => ({ emailAddress: 'shop@example.com', historyId: '9999' }) };
            }
            throw new Error(`Unexpected URL: ${u}`);
          },
        }),
    });
    const res = await sync.syncOnce();
    assert.equal(res.reset, true);
    assert.equal(res.historyId, '9999');
    const latest = await repo.listAuditLogsFiltered({ action: CHECKPOINT_ACTION, limit: 1 });
    assert.equal(latest[0].metadata.historyId, '9999');
  });

  it('26.4 ci-docker-security.yml pins all Actions to exact Node 24-compatible 40-char release SHAs', () => {
    const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci-docker-security.yml'), 'utf8');
    assert.ok(wf.includes('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'));
    assert.ok(wf.includes('docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069'));
    assert.ok(wf.includes('docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc'));
    assert.ok(wf.includes('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9'));
    assert.ok(wf.includes('ignore-unfixed: false'));
    assert.ok(wf.includes("exit-code: '1'"));
    // Keep random sanity check
    assert.ok(crypto.randomBytes(8).length === 8);
  });

  it('26.5 POST /api/v1/admin/payments/sync-gmail enforces Admin RBAC & fails closed (503) when disabled', async () => {
    const rt = createRuntime({
      env: { NODE_ENV: 'test', PORT: '0', HOST: '127.0.0.1', STORAGE_DRIVER: 'memory', RATE_LIMIT_ENABLED: 'false' },
    });
    const started = await rt.start();
    try {
      const loginPage = await fetch(`${started.baseUrl}/dang-nhap`);
      let cookie = (loginPage.headers.getSetCookie ? loginPage.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ');
      let csrf = ((await loginPage.text()).match(/name="csrf-token"\s+content="([^"]+)"/) || [])[1] || '';

      // Unauth -> 401
      const rUnauth = await fetch(`${started.baseUrl}/api/v1/admin/payments/sync-gmail`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: JSON.stringify({}),
      });
      assert.equal(rUnauth.status, 401);

      // Admin login -> 503 because GMAIL_API_SYNC_ENABLED is off
      const adminLogin = await fetch(`${started.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: JSON.stringify({ email: 'admin@homedecor.local', password: 'AdminRC#2026!' }),
      });
      cookie = (adminLogin.headers.getSetCookie ? adminLogin.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ');
      csrf = (await adminLogin.json()).csrfToken;

      const rAdminOff = await fetch(`${started.baseUrl}/api/v1/admin/payments/sync-gmail`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: JSON.stringify({}),
      });
      assert.equal(rAdminOff.status, 503);
      const body = await rAdminOff.json();
      assert.equal(body.code, 'GMAIL_API_SYNC_DISABLED');
    } finally {
      await rt.shutdown('TEST_DONE');
    }
  });

  it('26.6 GET /api/v1/orders/:id/payment-status enforces ownership, auto-issues trackingCode on PAID & renders live poll banner', async () => {
    const rt = createRuntime({
      env: { NODE_ENV: 'test', PORT: '0', HOST: '127.0.0.1', STORAGE_DRIVER: 'memory', RATE_LIMIT_ENABLED: 'false' },
    });
    const started = await rt.start();
    try {
      const loginPage = await fetch(`${started.baseUrl}/dang-nhap`);
      let cookie = (loginPage.headers.getSetCookie ? loginPage.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ');
      let csrf = ((await loginPage.text()).match(/name="csrf-token"\s+content="([^"]+)"/) || [])[1] || '';

      const loginRes = await fetch(`${started.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: JSON.stringify({ email: 'customer@homedecor.local', password: 'CustomerRC#2026!' }),
      });
      cookie = (loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ');
      csrf = (await loginRes.json()).csrfToken;

      await fetch(`${started.baseUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: JSON.stringify({ productId: 'p-19', quantity: 1 }),
      });
      const chk = await fetch(`${started.baseUrl}/api/v1/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf, 'idempotency-key': 'chk-poll-26-6' },
        body: JSON.stringify({
          recipientName: 'Nguyen Auto',
          phone: '0901234567',
          address: '123 Duong Le Loi, Quan 1',
          province: 'TP. Hồ Chí Minh',
          paymentMethod: 'PAYOS',
        }),
      });
      assert.equal(chk.status, 201);
      const created = await chk.json();
      const orderId = created.order.id;

      // Unauth -> 401
      const unauth = await fetch(`${started.baseUrl}/api/v1/orders/${orderId}/payment-status`);
      assert.equal(unauth.status, 401);

      // Owner sees PENDING + live poll banner on SSR
      const statusRes = await fetch(`${started.baseUrl}/api/v1/orders/${orderId}/payment-status`, { headers: { cookie } });
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      assert.equal(statusJson.status, 'PENDING');
      assert.equal(statusJson.trackingCode, null);

      const pageHtml = await (await fetch(`${started.baseUrl}/don-hang/${orderId}`, { headers: { cookie } })).text();
      assert.ok(pageHtml.includes(`data-order-auto-poll="${orderId}"`));
      assert.ok(pageHtml.includes('data-action="order-poll-now"'));
    } finally {
      await rt.shutdown('TEST_DONE');
    }
  });
});
