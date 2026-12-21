'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, ConfigValidationError } = require('../src/config/env');
const {
  hashPassword,
  hashLegacyScryptPassword,
  isBcryptHash,
  isLegacyScryptHash,
  verifyPassword,
  needsPasswordRehash,
} = require('../src/infra/cryptoSecurity');
const { ODG06_ASSET_SLOTS_47 } = require('../src/config/catalogSeedData');
const { evaluateOdg06AssetReadiness } = require('../ops/scripts/verify_odg06_assets');
const { startTestRuntime, CookieClient } = require('./_helpers');

const RC_ROOT = path.resolve(__dirname, '..');

function buildMinimalPng(colorType) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.from([0x00, 0x00, 0x00, 0x0d]);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.from([
    0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
    0x08,
    colorType,
    0x00, 0x00, 0x00,
  ]);
  const ihdrCrc = Buffer.from([0x00, 0x00, 0x00, 0x00]);
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iend]);
}

test('WaveA 07.1: P0 fixes — ODG-06 verifier magic-bytes + T04 alpha check, COOKIE_SECURE prod guard, hidden demo creds in prod, route-scoped upload limit, error cartCount, systemd & Nginx v2', async () => {
  // A01: ODG-06 verifier executes cleanly on real files (no detectImageMagicBytes TypeError) and enforces T04 alpha
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hds-odg06-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'opaque.png'), buildMinimalPng(2));
    fs.writeFileSync(path.join(tmpDir, 'alpha.png'), buildMinimalPng(6));
    const slots = ODG06_ASSET_SLOTS_47.map((s) => {
      if (s.slotId === 'ODG06-T04-P-01') {
        return {
          ...s,
          status: 'COMMERCIAL_READY',
          licenseStatus: 'COMMERCIAL_CC0_VERIFIED',
          provenanceRef: 'CC0-TEST-AUDIT-REF-001',
          filePath: 'opaque.png',
        };
      }
      if (s.slotId === 'ODG06-T04-P-02') {
        return {
          ...s,
          status: 'COMMERCIAL_READY',
          licenseStatus: 'COMMERCIAL_CC0_VERIFIED',
          provenanceRef: 'CC0-TEST-AUDIT-REF-002',
          filePath: 'alpha.png',
        };
      }
      return s;
    });
    const report = evaluateOdg06AssetReadiness(slots, { assetRootDir: tmpDir });
    assert.equal(report.commercialGatePassed, false);
    const s1 = report.slots.find((x) => x.slotId === 'ODG06-T04-P-01');
    const s2 = report.slots.find((x) => x.slotId === 'ODG06-T04-P-02');
    assert.equal(s1.slotGroup, 'G1_G2_PRODUCT_T04_CUTOUT');
    assert.ok(s1.issues.includes('T04_CUTOUT_MISSING_ALPHA_TRANSPARENCY'));
    assert.equal(s2.passed, true);
    assert.deepEqual(s2.issues, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // A03: Production requires COOKIE_SECURE=true
  assert.throws(
    () =>
      loadConfig({
        NODE_ENV: 'production',
        PORT: '3100',
        COOKIE_SECURE: 'false',
        SESSION_SECRET: 'production-secret-string-at-least-32-chars-long',
      }),
    (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'COOKIE_SECURE')
  );

  // A05 & A06: Nginx webhook v2 + systemd private writable dir + dedicated worker unit
  const nginxConf = fs.readFileSync(path.join(RC_ROOT, 'ops/nginx/homedecor-studio.conf'), 'utf8');
  assert.ok(nginxConf.includes('/api/v1/webhooks/payos(?:/v2)?'));
  assert.ok(nginxConf.includes('client_max_body_size 8m;'));
  const webSvc = fs.readFileSync(path.join(RC_ROOT, 'ops/systemd/homedecor-studio.service'), 'utf8');
  assert.ok(webSvc.includes('ReadWritePaths=/var/lib/homedecor-studio/temp_rooms'));
  const workerSvc = fs.readFileSync(path.join(RC_ROOT, 'ops/systemd/homedecor-studio-worker.service'), 'utf8');
  assert.ok(workerSvc.includes('src/worker.js'));
  assert.ok(workerSvc.includes('KillSignal=SIGTERM'));

  // A02: Demo credentials MUST NOT render on /auth/login when NODE_ENV=production
  const prodSrv = await startTestRuntime({
    NODE_ENV: 'production',
    PORT: '3199',
    COOKIE_SECURE: 'true',
    SESSION_SECRET: 'production-secret-string-at-least-32-chars-long',
    PAYOS_WEBHOOK_SECRET: 'prod-payos-webhook-secret-32chars-explicit',
    RATE_LIMIT_STORE: 'upstash_redis',
    UPSTASH_REDIS_REST_URL: 'https://redis.example.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'upstash-prod-token-explicit-9876543210',
  });
  try {
    const loginRes = await fetch(`${prodSrv.baseUrl}/auth/login`);
    assert.equal(loginRes.status, 200);
    const loginHtml = await loginRes.text();
    assert.ok(!loginHtml.includes('CustomerRC#2026!'));
    assert.ok(!loginHtml.includes('AdminRC#2026!'));
  } finally {
    await prodSrv.stop();
  }

  // A04 & A10: Route-scoped 8MB upload body limit (global stays 256KB -> 413) & error page cartCount
  const srv = await startTestRuntime();
  try {
    const client = new CookieClient(srv.baseUrl);
    const login = await client.login('customer@homedecor.local', 'CustomerRC#2026!');
    assert.equal(login.status, 200);
    await client.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 2 } });

    // A10: Logged-in 404 HTML page shows actual cart count (2), not 0
    const errRes = await client.request('/non-existent-route-a10', {
      headers: { Accept: 'text/html' },
    });
    assert.equal(errRes.status, 404);
    assert.ok(errRes.text.includes('Giỏ hàng (<span id="nav-cart-count">2</span>)'));

    // A04: Normal route rejects >256KB payload with 413
    const bigNormal = await client.request('/api/v1/auth/login', {
      method: 'POST',
      body: { email: 'customer@homedecor.local', password: 'x'.repeat(300 * 1024) },
    });
    assert.equal(bigNormal.status, 413);

    // A04: Upload route accepts >256KB valid JPEG base64 (~320KB binary = ~430KB base64)
    const bigJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(320 * 1024, 0x22)]);
    const upOk = await client.request('/api/v1/studio/upload-validate', {
      method: 'POST',
      body: {
        imageBase64: bigJpeg.toString('base64'),
        declaredMimeType: 'image/jpeg',
        filename: 'living-room-large.jpg',
        widthPx: 1920,
        heightPx: 1080,
      },
    });
    assert.equal(upOk.status, 201);
    assert.equal(upOk.data.upload.byteLength, bigJpeg.length);
  } finally {
    await srv.stop();
  }
});

test('WaveB1 07.2: ADR-02 bcryptjs hashing + legacy scrypt transparent rehash, /account, /tra-cuu-don-hang, SQL catalog search, Admin soft-delete & audit filter', async () => {
  const bcryptHash = hashPassword('MyPass#2026');
  assert.equal(isBcryptHash(bcryptHash), true);
  assert.equal(needsPasswordRehash(bcryptHash), false);
  assert.equal(verifyPassword('MyPass#2026', bcryptHash), true);
  assert.equal(verifyPassword('WrongPass#1', bcryptHash), false);

  const legacyHash = hashLegacyScryptPassword('LegacyPass#2026');
  assert.equal(isLegacyScryptHash(legacyHash), true);
  assert.equal(needsPasswordRehash(legacyHash), true);
  assert.equal(verifyPassword('LegacyPass#2026', legacyHash), true);

  const srv = await startTestRuntime();
  try {
    const legacyUser = await srv.runtime.repository.createUser({
      email: 'legacy.scrypt@example.com',
      passwordHash: legacyHash,
      fullName: 'Người Dùng Cũ',
      phone: '0901234567',
      role: 'CUSTOMER',
      privacyNoticeAcknowledgedAt: '2026-12-18T10:00:00.000+07:00',
    });
    assert.equal(isLegacyScryptHash(legacyUser.passwordHash), true);

    const cust = new CookieClient(srv.baseUrl);
    const loginRes = await cust.login('legacy.scrypt@example.com', 'LegacyPass#2026');
    assert.equal(loginRes.status, 200);

    const afterRehash = await srv.runtime.repository.findUserById(legacyUser.id);
    assert.equal(isBcryptHash(afterRehash.passwordHash), true);
    assert.equal(verifyPassword('LegacyPass#2026', afterRehash.passwordHash), true);

    const cust2 = new CookieClient(srv.baseUrl);
    const loginRes2 = await cust2.login('legacy.scrypt@example.com', 'LegacyPass#2026');
    assert.equal(loginRes2.status, 200);

    const accPage = await cust2.request('/account', { headers: { Accept: 'text/html' } });
    assert.equal(accPage.status, 200);
    assert.ok(accPage.text.includes('account-profile-form'));
    assert.ok(accPage.text.includes('account-password-form'));

    const privPage = await cust2.request('/chinh-sach-bao-mat', { headers: { Accept: 'text/html' } });
    assert.equal(privPage.status, 200);
    assert.ok(privPage.text.includes('91/2025/QH15'));
    const termsPage = await cust2.request('/dieu-khoan', { headers: { Accept: 'text/html' } });
    assert.equal(termsPage.status, 200);

    const comboStyle = await cust2.request('/api/v1/combos?style=SCANDINAVIAN');
    assert.equal(comboStyle.status, 200);
    assert.ok(comboStyle.data.combos.length >= 1);
    assert.ok(comboStyle.data.combos.every((c) => c.style === 'SCANDINAVIAN'));

    const guestLookup = await fetch(`${srv.baseUrl}/tra-cuu-don-hang?orderCode=HDS-FAKE-123456`);
    assert.equal(guestLookup.status, 200);
    const guestHtml = await guestLookup.text();
    assert.ok(guestHtml.includes('Đăng nhập để tra cứu đơn hàng'));

    await cust2.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } });
    const chk = await cust2.request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'idempotency-key': 'waveb1-lookup-001' },
      body: {
        paymentMethod: 'COD',
        recipientName: 'Người Dùng Cũ',
        phone: '0901234567',
        address: '123 Đường Nguyễn Huệ, Quận 1',
        province: 'TP.HCM',
      },
    });
    assert.equal(chk.status, 201);
    const ordDetail = await cust2.request(`/orders/${chk.data.order.id}`, { headers: { Accept: 'text/html' } });
    assert.equal(ordDetail.status, 200);
    assert.ok(ordDetail.text.includes('ORDER_CREATED'));
    const authLookup = await cust2.request(
      `/tra-cuu-don-hang?orderCode=${encodeURIComponent(chk.data.order.orderCode)}`,
      { headers: { Accept: 'text/html' } }
    );
    assert.equal(authLookup.status, 200);
    assert.ok(authLookup.text.includes(chk.data.order.orderCode));

    const admin = new CookieClient(srv.baseUrl);
    assert.equal((await admin.login('admin@homedecor.local', 'AdminRC#2026!')).status, 200);

    const softDel = await admin.request('/api/v1/admin/products/p-20/soft-delete', {
      method: 'POST',
      body: { isDeleted: true },
    });
    assert.equal(softDel.status, 200);
    assert.equal(softDel.data.product.isDeleted, true);
    assert.equal((await admin.request('/api/v1/products/p-20')).status, 404);

    const restore = await admin.request('/api/v1/admin/products/p-20/soft-delete', {
      method: 'POST',
      body: { isDeleted: false },
    });
    assert.equal(restore.status, 200);
    assert.equal(restore.data.product.isDeleted, false);

    const auditFiltered = await admin.request('/api/v1/admin/audit-logs?action=ADMIN_PRODUCT_SOFT_DELETED');
    assert.equal(auditFiltered.status, 200);
    assert.ok(auditFiltered.data.auditLogs.length >= 1);

    const adminPage = await admin.request('/admin', { headers: { Accept: 'text/html' } });
    assert.equal(adminPage.status, 200);
    assert.ok(adminPage.text.includes('p-20'));
    assert.ok(adminPage.text.includes('physicalReturnVerified'));
    assert.ok(adminPage.text.includes('Biến động tồn kho'));
    assert.ok(adminPage.text.includes('Sự kiện Webhook thanh toán'));
  } finally {
    await srv.stop();
  }
});

test('WaveB2 07.3: ADR-01 Fabric.js 7.4.0 static serving + /studio SSR + ADR-04 Private Room Upload feature-gate OFF by default & authorized storage/IDOR/delete/purge when enabled', async () => {
  const defaultSrv = await startTestRuntime();
  try {
    const fabRes = await fetch(`${defaultSrv.baseUrl}/vendor/fabric.min.js`);
    assert.equal(fabRes.status, 200);
    const fabText = await fabRes.text();
    assert.ok(fabText.length > 100000);

    const studioRes = await fetch(`${defaultSrv.baseUrl}/studio?combo=COMBO-01`);
    assert.equal(studioRes.status, 200);
    const studioHtml = await studioRes.text();
    assert.ok(studioHtml.includes('data-studio-renderer="fabric-7.4.0"'));
    assert.ok(studioHtml.includes('/vendor/fabric.min.js'));
    assert.ok(studioHtml.includes('studio-update-draft'));
    assert.ok(studioHtml.includes('±15%'));
    assert.ok(studioHtml.includes('data-preload-combo="COMBO-01"'));
    assert.ok(!studioHtml.includes('onclick='));

    const c = new CookieClient(defaultSrv.baseUrl);
    await c.login('customer@homedecor.local', 'CustomerRC#2026!');
    const blockedUpload = await c.request('/api/v1/studio/rooms/upload', {
      method: 'POST',
      body: {
        imageBase64: buildMinimalPng(6).toString('base64'),
        declaredMimeType: 'image/png',
        filename: 'private-room.png',
      },
    });
    assert.equal(blockedUpload.status, 403);
    assert.equal(blockedUpload.data.code, 'PRIVATE_ROOM_UPLOAD_GATE_CLOSED');
  } finally {
    await defaultSrv.stop();
  }

  const privDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hds-private-rooms-'));
  const enabledSrv = await startTestRuntime({
    FEATURE_PRIVATE_ROOM_UPLOAD: 'true',
    PRIVATE_UPLOAD_DIR: privDir,
  });
  try {
    const owner = new CookieClient(enabledSrv.baseUrl);
    await owner.login('customer@homedecor.local', 'CustomerRC#2026!');

    // Path traversal filename is rejected fail-closed with 400
    const badPath = await owner.request('/api/v1/studio/rooms/upload', {
      method: 'POST',
      body: {
        imageBase64: buildMinimalPng(6).toString('base64'),
        declaredMimeType: 'image/png',
        filename: '../evil/room.png',
      },
    });
    assert.equal(badPath.status, 400);

    const up = await owner.request('/api/v1/studio/rooms/upload', {
      method: 'POST',
      body: {
        imageBase64: buildMinimalPng(6).toString('base64'),
        declaredMimeType: 'image/png',
        filename: 'my-living-room.png',
      },
    });
    assert.equal(up.status, 201);
    assert.equal(up.data.upload.storedPhysically, true);
    const roomId = up.data.upload.id;
    const savedBaseName = path.basename(up.data.upload.storageKey);
    const physicalPath = path.join(privDir, savedBaseName);
    assert.equal(fs.existsSync(physicalPath), true);

    const ownerPrev = await owner.request(`/api/v1/studio/rooms/preview/${roomId}`, {
      headers: { Accept: '*/*' },
    });
    assert.equal(ownerPrev.status, 200);
    assert.equal(ownerPrev.headers.get('cache-control'), 'private, no-store');

    const dsar = await owner.request('/api/v1/auth/privacy-export');
    assert.equal(dsar.status, 200);
    assert.ok(Array.isArray(dsar.data.uploadedRooms) && dsar.data.uploadedRooms.length >= 1);
    assert.ok(!JSON.stringify(dsar.data).includes('passwordHash'));

    const other = new CookieClient(enabledSrv.baseUrl);
    await other.initSession();
    await other.request('/api/v1/auth/register', {
      method: 'POST',
      body: {
        email: 'other.idor@example.com',
        password: 'OtherUser#2026!',
        fullName: 'Khách Khác',
        privacyNoticeAccepted: true,
      },
    });
    const idorPrev = await other.request(`/api/v1/studio/rooms/preview/${roomId}`);
    assert.equal(idorPrev.status, 403);
    assert.equal(idorPrev.data.code, 'FORBIDDEN_ROOM_ACCESS');

    const delRes = await owner.request(`/api/v1/studio/rooms/${roomId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.fileUnlinked, true);
    assert.equal(fs.existsSync(physicalPath), false);

    const expiredKey = 'temp_rooms/expired-file-test.png';
    const expiredPath = path.join(privDir, 'expired-file-test.png');
    fs.writeFileSync(expiredPath, buildMinimalPng(6));
    await enabledSrv.runtime.repository.createUploadedRoomRecord({
      userId: (await enabledSrv.runtime.repository.findUserByEmail('customer@homedecor.local')).id,
      guestToken: null,
      storageKey: expiredKey,
      detectedMime: 'image/png',
      byteLength: 60,
      expiresAt: '2026-01-01T00:00:00.000+07:00',
    });
    const purge1 = await enabledSrv.runtime.services.previewStudioService.purgeExpiredUploads();
    assert.equal(purge1.purgedCount, 1);
    assert.equal(purge1.filesUnlinkedCount, 1);
    assert.equal(fs.existsSync(expiredPath), false);
    const purge2 = await enabledSrv.runtime.services.previewStudioService.purgeExpiredUploads();
    assert.equal(purge2.purgedCount, 0);
  } finally {
    await enabledSrv.stop();
    fs.rmSync(privDir, { recursive: true, force: true });
  }
});

test('WaveB3 07.4: ADR-03 PayOS Live adapter wired into checkout & reconciliation via mocked transport, /payos/return NEVER auto-PAID, and Zero-DDL fail-closed on MySQL', async () => {
  const fetchCalls = [];
  const mockFetch = async (url, init) => {
    fetchCalls.push({ url, method: init.method });
    if (String(url).includes('/v2/payment-requests') && init.method === 'POST') {
      const payload = {
        code: '00',
        desc: 'success',
        data: {
          paymentLinkId: 'pl_mock_live_001',
          checkoutUrl: 'https://pay.payos.vn/web/pl_mock_live_001',
          qrCode: '000201010212MOCKQR',
          status: 'PENDING',
        },
      };
      return {
        ok: true,
        status: 200,
        async json() { return payload; },
        async text() { return JSON.stringify(payload); },
      };
    }
    const statusPayload = {
      code: '00',
      desc: 'success',
      data: { status: 'PAID', amount: 1850000 },
    };
    return {
      ok: true,
      status: 200,
      async json() { return statusPayload; },
      async text() { return JSON.stringify(statusPayload); },
    };
  };

  const srv = await startTestRuntime(
    {
      PAYOS_MODE: 'live',
      PAYOS_LIVE_ENABLED: 'true',
      FINANCE_LIVE_SIGNOFF_REF: 'FIN-TEST-MOCK-2026',
      PAYOS_CLIENT_ID: 'mock-client-id',
      PAYOS_API_KEY: 'mock-api-key',
      PAYOS_CHECKSUM_KEY: 'mock-checksum-key-32-chars-minimum',
    },
    { payosFetchFn: mockFetch }
  );
  try {
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-18', quantity: 1 } });
    const chk = await cust.request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'idempotency-key': 'payos-live-mock-001' },
      body: {
        paymentMethod: 'PAYOS',
        recipientName: 'Khách Live Mock',
        phone: '0901234567',
        address: '88 Đồng Khởi, Quận 1',
        province: 'TP.HCM',
      },
    });
    assert.equal(chk.status, 201);
    assert.equal(chk.data.payment.providerMode, 'PAYOS_LIVE');
    assert.equal(chk.data.payment.checkoutUrl, 'https://pay.payos.vn/web/pl_mock_live_001');
    assert.equal(fetchCalls.length, 1);

    const retPage = await cust.request(`/payos/return?orderCode=${encodeURIComponent(chk.data.order.orderCode)}`, {
      headers: { Accept: 'text/html' },
    });
    assert.equal(retPage.status, 200);
    assert.ok(retPage.text.includes('KHÔNG'));
    const ordAfterReturn = await srv.runtime.repository.findOrderById(chk.data.order.id);
    assert.equal(ordAfterReturn.order.status, 'PENDING');

    const admin = new CookieClient(srv.baseUrl);
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');
    const provCheck = await admin.request(`/api/v1/admin/reconciliation/${chk.data.order.id}/provider-status`);
    assert.equal(provCheck.status, 200);
    assert.equal(provCheck.data.checked, true);
    assert.equal(provCheck.data.providerStatus, 'PAID');

    const expRes = await srv.runtime.services.checkoutAndOrderService.expireOverduePayOsOrders({
      nowMs: Date.now() + 20 * 60 * 1000,
    });
    assert.equal(expRes.expiredCount, 0);
    assert.equal(expRes.deferredForManualReviewCount, 1);
    const ordAfterExp = await srv.runtime.repository.findOrderById(chk.data.order.id);
    assert.equal(ordAfterExp.order.status, 'PENDING');
    assert.equal(ordAfterExp.order.reconciliationStatus, 'MANUAL_REVIEW');
  } finally {
    await srv.stop();
  }

  const fakeMysqlConfig = {
    storage: { driver: 'mysql' },
    payments: {
      payosMode: 'live',
      payosLiveEnabled: true,
      financeLiveSignoffRef: 'FIN-TEST',
      payosClientId: 'c',
      payosApiKey: 'k',
      payosChecksumKey: 's',
      payosApiBaseUrl: 'https://api-merchant.payos.vn',
      payosWebhookSecret: 'secret-1234567890123456',
    },
  };
  const { createPaymentGatewayService } = require('../src/services/paymentGatewayService');
  const pgMysql = createPaymentGatewayService({ repository: {}, config: fakeMysqlConfig });
  await assert.rejects(
    () =>
      pgMysql.prepareCheckoutPayment({
        orderId: 'ord-1',
        orderCode: 'HDS-20261218-AAAAAA',
        paymentMethod: 'PAYOS',
        amountVnd: '1850000',
        expiresAt: null,
      }),
    (err) => err.code === 'ZERO_DDL_PAYMENTS_SCHEMA_LIMITATION' && err.statusCode === 503
  );
});

test('WaveB3 07.5: ADR-06 Secure Admin Manual Payment Reconciliation — RBAC, mandatory reason/evidence, amount/order identity, idempotency, cross-order duplicate block, state machine lock', async () => {
  const srv = await startTestRuntime();
  try {
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-18', quantity: 1 } });
    const o1 = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': 'adr06-o1' },
        body: { paymentMethod: 'PAYOS', recipientName: 'Khách A', phone: '0901234567', address: '12 Lê Lợi, Quận 1', province: 'TP.HCM' },
      })
    ).data;
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-19', quantity: 1 } });
    const o2 = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'idempotency-key': 'adr06-o2' },
        body: { paymentMethod: 'PAYOS', recipientName: 'Khách A', phone: '0901234567', address: '12 Lê Lợi, Quận 1', province: 'TP.HCM' },
      })
    ).data;

    const custAttempt = await cust.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Khách tự gọi phải bị chặn',
        providerEvidenceRef: 'FT-BANK-20261218-001',
        expectedAmountVnd: o1.order.finalAmountVnd,
        expectedOrderCode: o1.order.orderCode,
      },
    });
    assert.equal(custAttempt.status, 403);

    const admin = new CookieClient(srv.baseUrl);
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');

    assert.equal(
      (
        await admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
          method: 'POST',
          body: {
            reason: 'short',
            providerEvidenceRef: 'FT-BANK-20261218-001',
            expectedAmountVnd: o1.order.finalAmountVnd,
            expectedOrderCode: o1.order.orderCode,
          },
        })
      ).status,
      400
    );

    const badAmt = await admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Đối chiếu sao kê ngân hàng khớp mã đơn nhưng sai tiền',
        providerEvidenceRef: 'FT-BANK-20261218-001',
        expectedAmountVnd: '999999',
        expectedOrderCode: o1.order.orderCode,
      },
    });
    assert.equal(badAmt.status, 409);
    assert.equal(badAmt.data.code, 'AMOUNT_IDENTITY_MISMATCH');

    const ok = await admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Đã đối soát sao kê Vietcombank & bảng điều khiển PayOS khớp 100%',
        providerEvidenceRef: 'FT-BANK-20261218-001',
        expectedAmountVnd: o1.order.finalAmountVnd,
        expectedOrderCode: o1.order.orderCode,
      },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.outcome, 'RECONCILED_PAID');
    assert.equal(ok.data.status, 'PAID');

    const replay = await admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Đã đối soát sao kê Vietcombank & bảng điều khiển PayOS khớp 100%',
        providerEvidenceRef: 'FT-BANK-20261218-001',
        expectedAmountVnd: o1.order.finalAmountVnd,
        expectedOrderCode: o1.order.orderCode,
      },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.idempotent, true);

    const conflict = await admin.request(`/api/v1/admin/orders/${o1.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Thử ghi đè mã sao kê khác trên đơn đã PAID',
        providerEvidenceRef: 'FT-BANK-OTHER-999',
        expectedAmountVnd: o1.order.finalAmountVnd,
        expectedOrderCode: o1.order.orderCode,
      },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, 'PAYMENT_EVIDENCE_CONFLICT');

    const dupOrder = await admin.request(`/api/v1/admin/orders/${o2.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Thử tái sử dụng mã sao kê của đơn 1 cho đơn 2',
        providerEvidenceRef: 'FT-BANK-20261218-001',
        expectedAmountVnd: o2.order.finalAmountVnd,
        expectedOrderCode: o2.order.orderCode,
      },
    });
    assert.equal(dupOrder.status, 409);
    assert.equal(dupOrder.data.code, 'DUPLICATE_PROVIDER_EVIDENCE_REF');

    await cust.request(`/api/v1/orders/${o2.order.id}/cancel`, { method: 'POST', body: {} });
    const cancelledAttempt = await admin.request(`/api/v1/admin/orders/${o2.order.id}/manual-payment-reconcile`, {
      method: 'POST',
      body: {
        reason: 'Thử chuyển CANCELLED sang PAID phải bị state machine chặn',
        providerEvidenceRef: 'FT-BANK-20261218-002',
        expectedAmountVnd: o2.order.finalAmountVnd,
        expectedOrderCode: o2.order.orderCode,
      },
    });
    assert.equal(cancelledAttempt.status, 409);
  } finally {
    await srv.stop();
  }
});

test('WaveB3 07.6: ADR-05 Dedicated Background Worker — outbox drain, PayOS expiry, upload TTL, session cleanup, lock contention skip & per-job error isolation', async () => {
  const srv = await startTestRuntime();
  try {
    const repo = srv.runtime.repository;
    const worker = srv.runtime.services.backgroundWorker;

    await repo.saveSession({
      sessionId: 'expired-sid-worker-test-1',
      userId: null,
      csrfToken: 'csrf-1',
      payload: {},
      revokedAt: null,
      expiresAt: '2026-01-01T00:00:00.000+07:00',
    });
    await repo.createUploadedRoomRecord({
      userId: (await repo.findUserByEmail('customer@homedecor.local')).id,
      guestToken: null,
      storageKey: 'temp_rooms/worker-exp-1.jpg',
      detectedMime: 'image/jpeg',
      byteLength: 100,
      expiresAt: '2026-01-01T00:00:00.000+07:00',
    });
    await repo.insertOutboxEvent({
      aggregateType: 'ORDER',
      aggregateId: 'worker-agg-1',
      eventType: 'WORKER_TEST_EVENT',
      idempotencyKey: 'WORKER_TEST:1',
      payload: { ok: true },
    });

    const cycle = await worker.runCycle();
    assert.equal(cycle.outbox_drain.ok, true);
    assert.equal(cycle.outbox_drain.result.processedCount, 1);
    assert.equal(cycle.payos_expiry.ok, true);
    assert.equal(cycle.upload_ttl.ok, true);
    assert.equal(cycle.upload_ttl.result.purgedCount, 1);
    assert.equal(cycle.session_cleanup.ok, true);
    assert.equal(cycle.session_cleanup.result.deletedCount, 1);

    const heldLockCheck = await repo.withWorkerAdvisoryLock('outbox_drain', async () => {
      const inner = await worker.runCycle();
      return inner.outbox_drain;
    });
    assert.equal(heldLockCheck.acquired, true);
    assert.equal(heldLockCheck.result.skippedLocked, true);

    const stats = worker.getStats();
    assert.ok(stats.jobs.outbox_drain.runs >= 1);
    assert.ok(stats.jobs.outbox_drain.skippedLocked >= 1);
    assert.equal(stats.jobs.session_cleanup.errors, 0);
  } finally {
    await srv.stop();
  }
});
