'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, sanitizeConfigForLog } = require('../src/config/env');
const { computeHmacSha256Hex } = require('../src/infra/cryptoSecurity');
const { verifyEmvVietQrCrc } = require('../src/domain/vietQrAndBankRef');
const { createMysqlStoreRepository } = require('../src/repositories/mysqlStoreRepository');
const { probeTiDbCompatibility } = require('../ops/scripts/verify_tidb_compatibility');
const { validateTiDbMigrations } = require('../ops/scripts/validate_tidb_migrations');
const { createUnifiedPaymentVerificationEngine } = require('../src/services/unifiedPaymentVerificationEngine');
const { parseGmailBankNotification } = require('../src/infra/gmailReconciliationAdapter');
const vercelHandler = require('../api/index');

const FIXTURES = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'gmail_bank_samples.json'), 'utf8')
);

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => vercelHandler(req, res));
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function mergeCookies(existing, res) {
  const map = new Map();
  if (existing) {
    for (const part of existing.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const sc of setCookies) {
    const nv = sc.split(';')[0];
    const idx = nv.indexOf('=');
    if (idx > 0) map.set(nv.slice(0, idx).trim(), nv.slice(idx + 1).trim());
  }
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
}

function hydrateFixture(sampleObj, replacements) {
  const raw = JSON.stringify(sampleObj);
  let out = raw;
  for (const [k, v] of Object.entries(replacements)) {
    out = out.replaceAll(`{{${k}}}`, String(v));
  }
  return JSON.parse(out);
}

function formatCommaVnd(digits) {
  return String(digits).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

async function loginAndGetSession(baseUrl, email, password) {
  const me0 = await fetch(`${baseUrl}/api/v1/auth/me`);
  let cookie = mergeCookies('', me0);
  const csrf0 = (await me0.json()).csrfToken;
  const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf0 },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(loginRes.status, 200);
  cookie = mergeCookies(cookie, loginRes);
  const data = await loginRes.json();
  return { cookie, csrfToken: data.csrfToken, user: data.user };
}

describe('16 — HDS-VERCEL-FREE-02 (End-to-End Bank Transfer QR Checkout, Gmail Pipeline & TiDB Probe)', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    vercelHandler.__resetForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  it('16.1 Feature flag OFF hides option, rejects checkout 503, and env redacts BANK_QR_ACCOUNT_NUMBER', async () => {
    assert.throws(
      () => loadConfig({ NODE_ENV: 'development', FEATURE_BANK_TRANSFER_QR: 'true' }),
      /BANK_QR_BIN/i
    );
    const validCfg = loadConfig({
      NODE_ENV: 'development',
      FEATURE_BANK_TRANSFER_QR: 'true',
      BANK_QR_BIN: '970436',
      BANK_QR_ACCOUNT_NUMBER: '0123456789',
      BANK_EMAIL_TRUSTED_SENDERS: 'alerts@synthetic-bank.example,vcbalerts@synthetic-vcb.example',
      BANK_EMAIL_PARSER_ID: 'vietcombank@v1',
    });
    const sanitized = sanitizeConfigForLog(validCfg);
    assert.equal(sanitized.payments.bankQrAccountNumber, '[REDACTED]');
    assert.equal(sanitized.payments.bankEmailTrustedSendersCount, 2);

    process.env.NODE_ENV = 'development';
    process.env.STORAGE_DRIVER = 'memory';
    process.env.DB_ENABLED = 'false';
    process.env.RATE_LIMIT_ENABLED = 'false';
    process.env.FEATURE_BANK_TRANSFER_QR = 'false';

    const { server, baseUrl } = await startServer();
    try {
      const sess = await loginAndGetSession(baseUrl, 'customer@homedecor.local', 'CustomerRC#2026!');
      const add = await fetch(`${baseUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: sess.cookie, 'x-csrf-token': sess.csrfToken },
        body: JSON.stringify({ productId: 'p-01', quantity: 1 }),
      });
      assert.equal(add.status, 200);

      const page = await fetch(`${baseUrl}/checkout`, { headers: { cookie: sess.cookie } });
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.equal(html.includes('value="BANK_TRANSFER_QR"'), false);

      const chk = await fetch(`${baseUrl}/api/v1/checkout`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: sess.cookie,
          'x-csrf-token': sess.csrfToken,
          'idempotency-key': 'idem-bankqr-off-001',
        },
        body: JSON.stringify({
          paymentMethod: 'BANK_TRANSFER_QR',
          recipientName: 'Nguyen Minh Anh',
          phone: '0912345678',
          address: '123 Duong Le Loi, Quan 1',
          province: 'TP. Ho Chi Minh',
        }),
      });
      assert.equal(chk.status, 503);
      assert.equal((await chk.json()).code, 'BANK_TRANSFER_QR_DISABLED');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('16.2..16.5 Full HTTP Bank QR Checkout (303), Rejected Events, Atomic Webhook + Cross-Source Gmail Dedup & GMAIL_API Settlement', async () => {
    const webhookSecret = 'hds-free02-bank-webhook-secret-32c!';
    process.env.NODE_ENV = 'development';
    process.env.STORAGE_DRIVER = 'memory';
    process.env.DB_ENABLED = 'false';
    process.env.RATE_LIMIT_ENABLED = 'false';
    process.env.FEATURE_BANK_TRANSFER_QR = 'true';
    process.env.BANK_QR_SIMULATION_ENABLED = 'true';
    process.env.BANK_WEBHOOK_SECRET = webhookSecret;
    process.env.BANK_QR_BIN = FIXTURES.expectedBankBin;
    process.env.BANK_QR_ACCOUNT_NUMBER = FIXTURES.expectedAccountNumber;
    process.env.BANK_EMAIL_TRUSTED_SENDERS = FIXTURES.trustedSenders.join(',');
    process.env.BANK_EMAIL_PARSER_ID = 'vietcombank@v1';

    const { server, baseUrl } = await startServer();
    try {
      const cust = await loginAndGetSession(baseUrl, 'customer@homedecor.local', 'CustomerRC#2026!');
      const admin = await loginAndGetSession(baseUrl, 'admin@homedecor.local', 'AdminRC#2026!');

      // Add item and inspect /checkout showing BANK_TRANSFER_QR option
      assert.equal(
        (
          await fetch(`${baseUrl}/api/v1/cart/items`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: cust.cookie, 'x-csrf-token': cust.csrfToken },
            body: JSON.stringify({ productId: 'p-01', quantity: 1 }),
          })
        ).status,
        200
      );

      const chkPage = await fetch(`${baseUrl}/checkout`, { headers: { cookie: cust.cookie } });
      const chkHtml = await chkPage.text();
      assert.equal(chkHtml.includes('value="BANK_TRANSFER_QR"'), true);
      assert.equal(chkHtml.includes('KHÔNG CHUYỂN TIỀN THẬT'), true);

      // Submit SSR checkout form -> MUST redirect 303 to /orders/:id
      const formBody = new URLSearchParams({
        _csrf: cust.csrfToken,
        idempotencyKey: 'idem-bankqr-ssr-order-1',
        recipientName: 'Nguyen Minh Anh',
        phone: '0912345678',
        address: '123 Duong Le Loi, Quan 1',
        province: 'TP. Ho Chi Minh',
        paymentMethod: 'BANK_TRANSFER_QR',
      });
      const ssrChk = await fetch(`${baseUrl}/checkout`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cust.cookie },
        body: formBody.toString(),
      });
      assert.equal(ssrChk.status, 303);
      const location = ssrChk.headers.get('location');
      assert.match(location, /^\/orders\/[0-9a-f-]{36}$/i);
      const orderId1 = location.split('/').pop();

      // Fetch order detail JSON + SSR HTML
      const orderJson1 = await (await fetch(`${baseUrl}/api/v1/orders/${orderId1}`, { headers: { cookie: cust.cookie } })).json();
      assert.equal(orderJson1.order.status, 'PENDING');
      assert.equal(orderJson1.order.paymentMethod, 'BANK_TRANSFER_QR');
      assert.equal(orderJson1.payment.providerMode, 'BANK_QR_AUTO');
      assert.equal(orderJson1.payment.beneficiaryAccountMasked, '******6789');
      assert.match(orderJson1.payment.paymentReference, /^HDS[0-9]{6}[A-Z2-9]{8}$/);
      assert.equal(verifyEmvVietQrCrc(orderJson1.payment.qrCode), true);

      const detailHtml = await (await fetch(`${baseUrl}${location}`, { headers: { cookie: cust.cookie } })).text();
      assert.equal(detailHtml.includes(orderJson1.payment.paymentReference), true);
      assert.equal(detailHtml.includes('******6789'), true);
      const htmlWithoutQrPayload = detailHtml.replaceAll(orderJson1.payment.qrCode, '');
      assert.equal(
        htmlWithoutQrPayload.includes(FIXTURES.expectedAccountNumber),
        false,
        'raw account number must never appear in display HTML outside the EMVCo VietQR payload itself'
      );
      assert.equal(/<img[^>]+qr/i.test(detailHtml), false, 'must not render external QR CDN img');

      const expectedAmt = Number(orderJson1.order.finalAmountVnd);
      const ref1 = orderJson1.payment.paymentReference;
      const sendBankWebhook = async (payloadObj) => {
        const raw = JSON.stringify(payloadObj);
        const sig = computeHmacSha256Hex(raw, webhookSecret);
        const r = await fetch(`${baseUrl}/api/v1/webhooks/bank`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-bank-signature': sig },
          body: raw,
        });
        return { status: r.status, body: await r.json() };
      };

      // Rejected events MUST keep order PENDING
      const outgoing = await sendBankWebhook({
        id: 'wh-out-1', transferType: 'out', transferAmount: expectedAmt, content: ref1,
        referenceCode: 'FT16OUT001', accountNumber: FIXTURES.expectedAccountNumber, bankBin: FIXTURES.expectedBankBin,
      });
      assert.equal(outgoing.status, 200);
      assert.equal(outgoing.body.outcome, 'IGNORED_OUTGOING');

      const wrongBen = await sendBankWebhook({
        id: 'wh-wrong-ben-1', transferType: 'in', transferAmount: expectedAmt, content: ref1,
        referenceCode: 'FT16BEN001', accountNumber: '9999999999', bankBin: FIXTURES.expectedBankBin,
      });
      assert.equal(wrongBen.body.outcome, 'WRONG_BENEFICIARY');

      const wrongAmt = await sendBankWebhook({
        id: 'wh-wrong-amt-1', transferType: 'in', transferAmount: expectedAmt - 1000, content: ref1,
        referenceCode: 'FT16AMT001', accountNumber: FIXTURES.expectedAccountNumber, bankBin: FIXTURES.expectedBankBin,
      });
      assert.equal(wrongAmt.body.outcome, 'AMOUNT_MISMATCH');

      // Check spoofed & SPF/DKIM-failed Gmail fixtures via paymentGatewayService
      const rt = vercelHandler.getVercelRuntime();
      const spoofRes = await rt.services.paymentGatewayService.processGmailNotificationMessage(
        hydrateFixture(FIXTURES.samples.spoofedSender, {
          AMOUNT_COMMA: formatCommaVnd(expectedAmt), PAYMENT_REF: ref1, BANK_TX_ID: 'VCB16SPOOF1',
        })
      );
      assert.equal(spoofRes.outcome, 'UNTRUSTED_SOURCE');

      const authFailRes = await rt.services.paymentGatewayService.processGmailNotificationMessage(
        hydrateFixture(FIXTURES.samples.failedSpfDkim, {
          AMOUNT_COMMA: formatCommaVnd(expectedAmt), PAYMENT_REF: ref1, BANK_TX_ID: 'VCB16AUTHFAIL',
        })
      );
      assert.equal(authFailRes.outcome, 'UNTRUSTED_SOURCE');

      // Still PENDING after all bad events!
      const stillPending = await (await fetch(`${baseUrl}/api/v1/orders/${orderId1}`, { headers: { cookie: cust.cookie } })).json();
      assert.equal(stillPending.order.status, 'PENDING');
      assert.equal(stillPending.order.reconciliationStatus, 'MISMATCH_AMOUNT');

      // Valid bank webhook settles atomically
      const settleWh = await sendBankWebhook({
        id: 'wh-valid-1', transferType: 'in', transferAmount: expectedAmt, content: `Chuyen khoan ${ref1}`,
        referenceCode: 'FT16SETTLE01', accountNumber: FIXTURES.expectedAccountNumber, bankBin: FIXTURES.expectedBankBin,
      });
      assert.equal(settleWh.status, 200);
      assert.equal(settleWh.body.outcome, 'APPLIED');
      assert.equal(settleWh.body.newStatus, 'PAID');

      const paid1 = await (await fetch(`${baseUrl}/api/v1/orders/${orderId1}`, { headers: { cookie: cust.cookie } })).json();
      assert.equal(paid1.order.status, 'PAID');
      assert.equal(paid1.payment.reconciliationSource, 'BANK_WEBHOOK');
      assert.equal(paid1.payment.transactionId, 'FT16SETTLE01');

      // Duplicate webhook event -> DUPLICATE_SOURCE_EVENT
      const dupWh = await sendBankWebhook({
        id: 'wh-valid-1', transferType: 'in', transferAmount: expectedAmt, content: `Chuyen khoan ${ref1}`,
        referenceCode: 'FT16SETTLE01', accountNumber: FIXTURES.expectedAccountNumber, bankBin: FIXTURES.expectedBankBin,
      });
      assert.equal(dupWh.body.outcome, 'DUPLICATE_SOURCE_EVENT');

      // Cross-source Gmail message carrying SAME bankTransactionId -> DUPLICATE_BANK_TX
      const crossDup = await rt.services.paymentGatewayService.processGmailNotificationMessage(
        hydrateFixture(FIXTURES.samples.vcbIncomingValid, {
          AMOUNT_COMMA: formatCommaVnd(expectedAmt), PAYMENT_REF: ref1, BANK_TX_ID: 'FT16SETTLE01',
        })
      );
      assert.equal(crossDup.outcome, 'DUPLICATE_BANK_TX');

      // Second order settled via trusted Gmail vietcombank@v1 (zero raw HTML persisted!)
      await fetch(`${baseUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cust.cookie, 'x-csrf-token': cust.csrfToken },
        body: JSON.stringify({ productId: 'p-02', quantity: 1 }),
      });
      const ord2 = await (
        await fetch(`${baseUrl}/api/v1/checkout`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: cust.cookie,
            'x-csrf-token': cust.csrfToken,
            'idempotency-key': 'idem-bankqr-gmail-order-2',
          },
          body: JSON.stringify({
            paymentMethod: 'BANK_TRANSFER_QR',
            recipientName: 'Nguyen Minh Anh',
            phone: '0912345678',
            address: '123 Duong Le Loi, Quan 1',
            province: 'TP. Ho Chi Minh',
          }),
        })
      ).json();
      assert.equal(ord2.order.status, 'PENDING');

      const vcbFix = hydrateFixture(FIXTURES.samples.vcbIncomingValid, {
        AMOUNT_COMMA: formatCommaVnd(ord2.order.finalAmountVnd),
        PAYMENT_REF: ord2.payment.paymentReference,
        BANK_TX_ID: 'VCB16GMAILOK2',
      });
      vcbFix.message.id = 'gmail-syn-vcb-settle-002';
      const gmailSettle = await rt.services.paymentGatewayService.processGmailNotificationMessage(vcbFix);
      assert.equal(gmailSettle.outcome, 'APPLIED');
      assert.equal(gmailSettle.reconciliationSource, 'GMAIL_API');

      // Confirm zero raw HTML body stored in bank notifications or audit logs
      const allNotifs = await rt.services.repository.listBankNotifications();
      assert.equal(JSON.stringify(allNotifs).includes('SENSITIVE_RAW_HTML'), false);
      assert.equal(JSON.stringify(allNotifs).includes('PGh0bWw'), false);

      // Confirm Admin settlement report tracks bankQrSettledVnd accurately
      const report = await (
        await fetch(`${baseUrl}/api/v1/admin/reconciliation/report`, { headers: { cookie: admin.cookie } })
      ).json();
      const expectedBankTotal = BigInt(orderJson1.order.finalAmountVnd) + BigInt(ord2.order.finalAmountVnd);
      assert.equal(report.totals.bankQrSettledVnd, expectedBankTotal.toString(10));
      assert.equal(report.totals.netSettledRevenueVnd, expectedBankTotal.toString(10));
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('16.6 Overdue BANK_TRANSFER_QR order expires via T3 (CRON_TIMEOUT_15M) and restores stock once', async () => {
    process.env.NODE_ENV = 'development';
    process.env.STORAGE_DRIVER = 'memory';
    process.env.DB_ENABLED = 'false';
    process.env.RATE_LIMIT_ENABLED = 'false';
    process.env.FEATURE_BANK_TRANSFER_QR = 'true';
    process.env.BANK_QR_BIN = '970436';
    process.env.BANK_QR_ACCOUNT_NUMBER = '0123456789';

    const { server, baseUrl } = await startServer();
    try {
      const cust = await loginAndGetSession(baseUrl, 'customer@homedecor.local', 'CustomerRC#2026!');
      const rt = vercelHandler.getVercelRuntime();
      const beforeProd = await rt.services.repository.findProductById('p-01');

      await fetch(`${baseUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: cust.cookie, 'x-csrf-token': cust.csrfToken },
        body: JSON.stringify({ productId: 'p-01', quantity: 2 }),
      });
      const ord = await (
        await fetch(`${baseUrl}/api/v1/checkout`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: cust.cookie,
            'x-csrf-token': cust.csrfToken,
            'idempotency-key': 'idem-bankqr-expire-001',
          },
          body: JSON.stringify({
            paymentMethod: 'BANK_TRANSFER_QR',
            recipientName: 'Nguyen Minh Anh',
            phone: '0912345678',
            address: '123 Duong Le Loi, Quan 1',
            province: 'TP. Ho Chi Minh',
          }),
        })
      ).json();
      assert.equal(ord.order.status, 'PENDING');
      const expRes = await rt.services.checkoutAndOrderService.expireOverduePayOsOrders({
        nowMs: Date.parse(ord.order.expiresAt) + 5000,
      });
      assert.equal(expRes.expiredCount, 1);
      assert.equal(expRes.expiredOrderIds[0], ord.order.id);
      const afterProd = await rt.services.repository.findProductById('p-01');
      assert.equal(afterProd.stockQuantity, beforeProd.stockQuantity);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('16.7 mysqlStoreRepository preserves 20-table COD SQL, uses 004 cols for BANK_TRANSFER_QR, checks affectedRows, and TiDB probe blocks forbidden schemas', async () => {
    const queries = [];
    const fakePool = {
      async query(sql, params) {
        queries.push({ sql, params });
        if (sql.includes('UPDATE orders SET status')) return [{ affectedRows: 0 }];
        if (sql.includes('SELECT * FROM orders WHERE id =')) return [[]];
        return [{ affectedRows: 1 }];
      },
      async getConnection() {
        throw new Error('not used in unit contract test');
      },
      async end() {},
    };
    const repo = createMysqlStoreRepository({ pool: fakePool, allowUnmanagedPoolForUnitTests: true });
    await repo.createOrderWithItemsAndPayment({
      order: { id: 'o-cod', orderCode: 'HDS-1', userId: 'u-1', status: 'PENDING', paymentMethod: 'COD', subtotalAmountVnd: '100', discountAmountVnd: '0', finalAmountVnd: '100', shippingRecipientName: 'A', shippingPhone: '0912345678', shippingAddress: '123 Street Name', shippingProvince: 'HCM' },
      items: [],
      payment: { id: 'p-cod', method: 'COD', providerMode: 'COD_LOCAL', status: 'PENDING', amountVnd: '100' },
    });
    const codPayInsert = queries.find((q) => q.sql.includes('INSERT INTO payments'));
    assert.equal(codPayInsert.sql.includes('payment_reference'), false, 'COD insert must stay 20-table Zero-DDL compatible');

    queries.length = 0;
    await repo.createOrderWithItemsAndPayment({
      order: { id: 'o-qr', orderCode: 'HDS-2', userId: 'u-1', status: 'PENDING', paymentMethod: 'BANK_TRANSFER_QR', subtotalAmountVnd: '100', discountAmountVnd: '0', finalAmountVnd: '100', shippingRecipientName: 'A', shippingPhone: '0912345678', shippingAddress: '123 Street Name', shippingProvince: 'HCM' },
      items: [],
      payment: { id: 'p-qr', method: 'BANK_TRANSFER_QR', providerMode: 'BANK_QR_AUTO', status: 'PENDING', amountVnd: '100', paymentReference: 'HDS261220K7M4P9XR', qrCode: '000201...', bankBin: '970436', beneficiaryAccountMasked: '******6789' },
    });
    const qrPayInsert = queries.find((q) => q.sql.includes('INSERT INTO payments'));
    assert.equal(qrPayInsert.sql.includes('payment_reference'), true);

    await assert.rejects(
      () =>
        repo.applyBankTransferPayment({
          orderId: 'o-qr',
          paymentId: 'p-qr',
          bankTransactionId: 'FT999',
          reconciliationSource: 'BANK_WEBHOOK',
          occurredAtIso: '2026-12-20T03:30:00.000+07:00',
        }),
      (err) => err && err.code === 'CONCURRENT_PAYMENT_CONFLICT'
    );

    await assert.rejects(
      () =>
        probeTiDbCompatibility({
          env: {
            NODE_ENV: 'development',
            DB_HOST: '127.0.0.1',
            DB_PORT: '4000',
            DB_USER: 'probe',
            DB_PASSWORD: 'synthetic-password',
            DB_NAME: 'homedecor_academic_demo',
            DB_DIALECT: 'tidb',
          },
          allowDisposableProbe: false,
        }),
      /forbidden system or non-production schema/i
    );
  });

  it('16.8 Phase A audit: canonical orders->payments lock order, FOR UPDATE on bank_tx lookup, and payments-first atomic update', async () => {
    const txQueries = [];
    const fakeConn = {
      async query(sql, params) {
        txQueries.push(sql);
        if (sql === 'START TRANSACTION' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.startsWith('SET SESSION')) {
          return [{}];
        }
        if (sql.includes('SELECT order_id FROM payments WHERE payment_reference')) {
          return [[{ order_id: 'o-lock-1' }]];
        }
        if (sql.includes('SELECT * FROM orders WHERE id = ? LIMIT 1 FOR UPDATE')) {
          return [[{
            id: 'o-lock-1', order_code: 'HDS-LOCK-1', user_id: 'u-1', status: 'PENDING', payment_method: 'BANK_TRANSFER_QR',
            subtotal_amount_vnd: '100', discount_amount_vnd: '0', final_amount_vnd: '100',
            shipping_recipient_name: 'A', shipping_phone: '0912345678', shipping_address: 'Addr', shipping_province: 'HCM',
            reconciliation_status: 'NONE', is_late_payment: 0,
          }]];
        }
        if (sql.includes('SELECT * FROM order_items')) return [[]];
        if (sql.includes('SELECT * FROM payments WHERE order_id = ? LIMIT 1')) {
          return [[{ id: 'p-lock-1', order_id: 'o-lock-1', method: 'BANK_TRANSFER_QR', provider_mode: 'BANK_QR_AUTO', status: 'PENDING', amount_vnd: '100', payment_reference: 'HDS261220K7M4P9XR' }]];
        }
        if (sql.includes('UPDATE payments SET status')) {
          const dupErr = new Error('Duplicate entry');
          dupErr.code = 'ER_DUP_ENTRY';
          dupErr.errno = 1062;
          throw dupErr;
        }
        return [[{ ok: 1 }]];
      },
      release() {},
      destroy() {},
    };
    const fakePool = {
      async query() { return [[]]; },
      async getConnection() { return fakeConn; },
      async end() {},
    };
    const repo = createMysqlStoreRepository({ pool: fakePool, allowUnmanagedPoolForUnitTests: true });
    await repo.withTransaction(async (tx) => {
      await tx.findAppliedBankTransactionById('FTLOCK1');
      assert.match(txQueries.find((q) => q.includes('bank_payment_notifications')), /FOR UPDATE$/);

      txQueries.length = 0;
      const found = await tx.findPaymentIntentByReference('HDS261220K7M4P9XR');
      assert.equal(found.order.id, 'o-lock-1');
      assert.equal(txQueries[0].includes('FOR UPDATE'), false, 'initial ref lookup must not lock payments before orders');
      const orderLockIdx = txQueries.findIndex((q) => q.includes('FROM orders WHERE id = ? LIMIT 1 FOR UPDATE'));
      const payLockIdx = txQueries.findIndex((q) => q.includes('FROM payments WHERE order_id = ? LIMIT 1 FOR UPDATE'));
      assert.equal(orderLockIdx >= 0 && payLockIdx > orderLockIdx, true, 'must lock orders BEFORE payments');

      txQueries.length = 0;
      await assert.rejects(
        () =>
          tx.applyBankTransferPayment({
            orderId: 'o-lock-1',
            paymentId: 'p-lock-1',
            bankTransactionId: 'FTDUP1',
            reconciliationSource: 'BANK_WEBHOOK',
            occurredAtIso: '2026-12-20T03:30:00.000+07:00',
          }),
        (err) => err && err.code === 'DUPLICATE_PROVIDER_EVIDENCE_REF'
      );
      assert.equal(txQueries.some((q) => q.includes('UPDATE orders SET status')), false, 'must NOT update orders when payments UNIQUE check fails');
    });
  });

  it('16.9 Phase A audit: concurrent duplicate preserves AUTO_MATCHED, masked Gmail account fails closed, and TiDB validator passes', async () => {
    let manualReviewCalled = 0;
    let recordedOutcome = null;
    const engine = createUnifiedPaymentVerificationEngine({
      expectedBankBin: '970436',
      expectedAccountNumber: '0123456789',
      store: {
        async withTransaction(fn) {
          return fn({
            async findBankNotificationBySourceEventId() { return null; },
            // Simulates snapshot-isolation race where Gate 4 saw null before winning tx committed
            async findAppliedBankTransactionById() { return null; },
            async findPaymentIntentByReference() {
              return {
                order: { id: 'o-race', status: 'PAID', reconciliationStatus: 'AUTO_MATCHED' },
                payment: { id: 'p-race', method: 'BANK_TRANSFER_QR', status: 'PAID', amountVnd: '100000', expectedAmountVnd: '100000', transactionId: 'FT16RACE01' },
              };
            },
            async markOrderManualReview() { manualReviewCalled += 1; },
            async recordBankNotification(rec) { recordedOutcome = rec.outcome; },
          });
        },
      },
    });
    const raceRes = await engine.processNormalizedEvent({
      source: 'GMAIL_API',
      sourceEventId: 'gmail:race-002',
      bankTransactionId: 'FT16RACE01',
      direction: 'INCOMING',
      amountVnd: '100000',
      paymentReference: 'HDS261220K7M4P9XR',
      recipientAccountHash: engine.expectedRecipientHash,
      senderTrusted: true,
    });
    assert.equal(raceRes.outcome, 'DUPLICATE_BANK_TX');
    assert.equal(recordedOutcome, 'DUPLICATE_BANK_TX');
    assert.equal(manualReviewCalled, 0, 'concurrent duplicate must NEVER overwrite AUTO_MATCHED to MANUAL_REVIEW');

    // Masked account number in bank email snippet must NOT match full expected beneficiary hash
    const maskedEvent = parseGmailBankNotification({
      message: {
        id: 'gmail-masked-acct-01',
        snippet: 'TK: ****6789 +100,000 VND. ND: HDS261220K7M4P9XR. Ma GD: FT16MASKED1.',
        payload: {
          headers: [
            { name: 'From', value: 'vcbalerts@synthetic-vcb.example' },
            { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass; spf=pass; dmarc=pass' },
          ],
        },
      },
      trustedSenders: ['vcbalerts@synthetic-vcb.example'],
      expectedBankBin: '970436',
      expectedAccountNumber: '0123456789',
      parserId: 'vietcombank@v1',
    });
    assert.notEqual(maskedEvent.recipientAccountHash, engine.expectedRecipientHash);

    const tidbValidation = validateTiDbMigrations();
    assert.equal(tidbValidation.ok, true);
    assert.equal(tidbValidation.totalCoreTables, 20);
    assert.equal(tidbValidation.totalDraft004Tables, 1);
    assert.equal(tidbValidation.rollback004.dropsNotificationsTable, true);
    assert.equal(tidbValidation.warnings.some((w) => /tidb_enable_check_constraint=OFF/i.test(w)), true);
  });
});
