'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { createRuntime } = require('../src/server');

// Valid 1x1 PNG (67 bytes, real magic bytes 89 50 4E 47 0D 0A 1A 0A)
const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function startServer(envOverrides = {}) {
  const rt = createRuntime({
    env: {
      NODE_ENV: 'test',
      PORT: '0',
      STORAGE_DRIVER: 'memory',
      RATE_LIMIT_ENABLED: 'false',
      EMAIL_PROVIDER: 'memory_sink',
      EMAIL_FROM_ADDRESS: 'no-reply@homedecor.local',
      METRICS_TOKEN: 'test-metrics-secret-token-32chars-xyz',
      PAYOS_WEBHOOK_SECRET: 'test-payos-webhook-secret-min-16chars',
      ...envOverrides,
    },
    seedDefaultAccounts: true,
  });
  const srv = await new Promise((resolve) => {
    const s = rt.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { rt, srv, base: `http://127.0.0.1:${srv.address().port}` };
}

class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
    this.csrf = '';
  }
  saveCookies(res) {
    const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    for (const raw of list) {
      const pair = raw.split(';')[0];
      const idx = pair.indexOf('=');
      if (idx > 0) this.cookies.set(pair.slice(0, idx), pair.slice(idx + 1));
    }
  }
  cookieHeader() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async req(path, { method = 'GET', body, headers: extra = {}, skipCsrf = false } = {}) {
    const headers = { Accept: 'application/json', ...extra };
    const ch = this.cookieHeader();
    if (ch) headers.Cookie = ch;
    if (!skipCsrf && this.csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      headers['x-csrf-token'] = this.csrf;
    }
    if (body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    this.saveCookies(res);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (json && json.csrfToken) this.csrf = json.csrfToken;
    return { status: res.status, json, text, headers: res.headers };
  }
  async initCsrf() {
    const me = await this.req('/api/v1/auth/me');
    if (me.json && me.json.csrfToken) this.csrf = me.json.csrfToken;
  }
  async login(email, password) {
    await this.initCsrf();
    const r = await this.req('/api/v1/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(r.status, 200, `Login failed for ${email}: ${r.text}`);
    return r;
  }
}

describe('30 — Full E2E Matrix: Customer, Admin (Combos CRUD, Image Upload, Scroll UI) & Hacker Red-Team', () => {
  it('30.1 FULL CUSTOMER + ADMIN JOURNEY: Register, Combo, Voucher, Checkout, Review, DSAR, Combo CRUD, Image Upload, Scroll CSS & Audit Trail', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const custA = new Client(base);
      const admin = new Client(base);

      // --- CUSTOMER A JOURNEY ---
      await custA.initCsrf();
      const reg = await custA.req('/api/v1/auth/register', {
        method: 'POST',
        body: {
          email: 'khach.a@homedecor.test',
          password: 'CustAPass#2026!',
          fullName: 'Nguyễn Khách A',
          phone: '0912345678',
          privacyNoticeAccepted: true,
        },
      });
      assert.equal(reg.status, 201);
      await custA.login('khach.a@homedecor.test', 'CustAPass#2026!');

      // Save address & verify Vietnamese catalog search
      const addrSave = await custA.req('/api/v1/auth/address', {
        method: 'PUT',
        body: { province: 'TP. Hồ Chí Minh', district: 'Quận 1', ward: 'Phường Bến Thành', street: '123 Lê Lợi' },
      });
      assert.equal(addrSave.status, 200);
      const catRes = await custA.req('/api/v1/products?q=oslo');
      assert.equal(catRes.status, 200);
      assert.ok(catRes.json.items.length >= 1);

      // Add retail + save Studio draft
      assert.equal((await custA.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } })).status, 200);
      const draftRes = await custA.req('/api/v1/studio/drafts', {
        method: 'POST',
        body: {
          name: 'Phòng khách A',
          draft: {
            schemaVersion: 1,
            roomPresetId: 'LIVING_ROOM',
            roomWidthCm: 420,
            items: [{ isPreset: false, productId: 'p-01', xRatio: 0.2, yRatio: 0.55, widthCm: 220, heightCm: 84 }],
          },
        },
      });
      assert.equal(draftRes.status, 201);

      // Checkout COD with voucher CHAO2026 + fake client price tampering ignored!
      const chk1 = await custA.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'matrix-cust-a-idem-001' },
        body: {
          recipientName: 'Nguyễn Khách A',
          phone: '0912345678',
          address: '123 Lê Lợi, Phường Bến Thành, Quận 1',
          province: 'TP. Hồ Chí Minh',
          paymentMethod: 'COD',
          couponCode: 'CHAO2026',
          finalAmountVnd: '1', // Tamper attempt — must be ignored!
          status: 'PAID', // Tamper attempt — must be ignored!
        },
      });
      assert.equal(chk1.status, 201);
      assert.equal(chk1.json.order.status, 'PENDING');
      assert.ok(BigInt(chk1.json.order.finalAmountVnd) > 1000000n, 'Server must compute real VND total');
      const orderAId = chk1.json.order.id;

      // Idempotency replay returns identical order
      const chkReplay = await custA.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'matrix-cust-a-idem-001' },
        body: {
          recipientName: 'Nguyễn Khách A',
          phone: '0912345678',
          address: '123 Lê Lợi, Phường Bến Thành, Quận 1',
          province: 'TP. Hồ Chí Minh',
          paymentMethod: 'COD',
          couponCode: 'CHAO2026',
        },
      });
      assert.equal(chkReplay.status, 200);
      assert.equal(chkReplay.json.order.id, orderAId);

      // Product review create + duplicate block
      const rev1 = await custA.req('/api/v1/products/p-01/reviews', {
        method: 'POST',
        body: { rating: 5, comment: 'Sofa chắc chắn, giao nhanh.' },
      });
      assert.equal(rev1.status, 201);
      const revDup = await custA.req('/api/v1/products/p-01/reviews', {
        method: 'POST',
        body: { rating: 4, comment: 'Gửi trùng đánh giá lần 2.' },
      });
      assert.equal(revDup.status, 409);

      // DSAR export excludes secrets & withdraw records audit
      const dsar = await custA.req('/api/v1/auth/privacy-export');
      assert.equal(dsar.status, 200);
      assert.ok(!JSON.stringify(dsar.json).includes('passwordHash'));
      assert.ok(!JSON.stringify(dsar.json).includes('otpHash'));
      assert.equal((await custA.req('/api/v1/auth/consent/withdraw', { method: 'POST', body: { reason: 'Test rút đồng ý' } })).status, 200);

      // --- ADMIN JOURNEY ---
      await admin.login('admin@homedecor.local', 'AdminRC#2026!');

      // Independent table scroll CSS present
      const cssRes = await fetch(`${base}/css/studio.css`);
      const css = await cssRes.text();
      assert.ok(css.includes('.admin-content .table-wrap'));
      assert.ok(css.includes('position: sticky'));
      assert.ok(css.includes('.admin-mini-table'));

      // Admin Dashboard SSR contains Combo CRUD, Product Image drawer, mini-table scroll & strict CSP
      const admPage = await fetch(`${base}/admin`, { headers: { Cookie: admin.cookieHeader() } });
      assert.equal(admPage.status, 200);
      const admHtml = await admPage.text();
      assert.ok(admHtml.includes('admin-combo-form'));
      assert.ok(admHtml.includes('admin-product-image-form'));
      assert.ok(admHtml.includes('admin-mini-table'));
      assert.ok(!/\sstyle\s*=/i.test(admHtml));
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(admHtml));

      // Combo FULL CRUD + validation + audit log
      const badComboSku = await admin.req('/api/v1/admin/combos', {
        method: 'POST',
        body: {
          id: 'COMBO-BAD',
          categoryId: 'cat-01',
          style: 'SCANDINAVIAN',
          name: 'Combo lỗi SKU',
          description: 'Tham chiếu SKU không tồn tại',
          discountVnd: '100000',
          items: [{ productId: 'p-nonexistent-999', quantity: 1 }],
        },
      });
      assert.equal(badComboSku.status, 400);

      const badComboDisc = await admin.req('/api/v1/admin/combos', {
        method: 'POST',
        body: {
          id: 'COMBO-BAD2',
          categoryId: 'cat-01',
          style: 'SCANDINAVIAN',
          name: 'Combo lỗ vốn',
          description: 'Giảm lớn hơn tổng giá bán lẻ',
          discountVnd: '999999999',
          items: [{ productId: 'p-01', quantity: 1 }],
        },
      });
      assert.equal(badComboDisc.status, 400);

      const comboCr = await admin.req('/api/v1/admin/combos', {
        method: 'POST',
        body: {
          id: 'COMBO-99',
          categoryId: 'cat-01',
          style: 'MODERN',
          name: 'Bộ Phòng Khách Kiểm Thử',
          description: 'Combo tạo từ trang quản trị.',
          discountVnd: '500000',
          isActive: true,
          items: [{ productId: 'p-01', quantity: 1 }, { productId: 'p-02', quantity: 1 }],
        },
      });
      assert.equal(comboCr.status, 201);
      assert.equal(comboCr.json.combo.id, 'COMBO-99');

      const comboUpd = await admin.req('/api/v1/admin/combos/COMBO-99', {
        method: 'PUT',
        body: {
          categoryId: 'cat-01',
          style: 'MINIMALIST',
          name: 'Bộ Phòng Khách Đã Sửa',
          description: 'Cập nhật giảm giá và item.',
          discountVnd: '300000',
          isActive: true,
          items: [{ productId: 'p-01', quantity: 1 }],
        },
      });
      assert.equal(comboUpd.status, 200);
      assert.equal(comboUpd.json.combo.items.length, 1);

      const comboDel = await admin.req('/api/v1/admin/combos/COMBO-99', { method: 'DELETE' });
      assert.equal(comboDel.status, 200);

      // Product Image Upload (real PNG magic bytes -> served w/ nosniff + visible on /catalog + dataBase64 stripped from audit logs)
      const imgSet = await admin.req('/api/v1/admin/products/p-01/image', {
        method: 'PUT',
        body: { imageBase64: `data:image/png;base64,${VALID_1X1_PNG_BASE64}`, alt: 'Ảnh tải thử Sofa Oslo' },
      });
      assert.equal(imgSet.status, 200);
      assert.match(imgSet.json.imageUrl, /^\/api\/v1\/media\/products\/p-01\?v=/);

      const mediaRes = await fetch(`${base}${imgSet.json.imageUrl}`);
      assert.equal(mediaRes.status, 200);
      assert.equal(mediaRes.headers.get('content-type'), 'image/png');
      assert.equal(mediaRes.headers.get('x-content-type-options'), 'nosniff');

      const catalogAfterImg = await fetch(`${base}/catalog`);
      const catalogHtml = await catalogAfterImg.text();
      assert.ok(catalogHtml.includes('/api/v1/media/products/p-01?v='), 'Uploaded image override must render in /catalog');

      // Audit logs MUST strip dataBase64 & otpHash & tokenHash!
      const auditRes = await admin.req('/api/v1/admin/audit-logs?limit=100');
      assert.equal(auditRes.status, 200);
      const rawAuditStr = JSON.stringify(auditRes.json.auditLogs);
      assert.ok(!rawAuditStr.includes('dataBase64'), 'Audit log API must never dump raw image base64');
      assert.ok(!rawAuditStr.includes('otpHash'), 'Audit log API must never expose OTP hashes');
      assert.ok(!rawAuditStr.includes('tokenHash'), 'Audit log API must never expose reset token hashes');

      const auditActions = new Set(auditRes.json.auditLogs.map((l) => l.action));
      for (const expected of [
        'ADMIN_COMBO_CREATED',
        'ADMIN_COMBO_UPDATED',
        'ADMIN_COMBO_DELETED',
        'ADMIN_PRODUCT_IMAGE_UPDATED',
      ]) {
        assert.ok(auditActions.has(expected), `Missing audit log: ${expected}`);
      }

      // Reset product image back to original
      const imgReset = await admin.req('/api/v1/admin/products/p-01/image', { method: 'DELETE' });
      assert.equal(imgReset.status, 200);
      assert.equal((await fetch(`${base}/api/v1/media/products/p-01`)).status, 404);

      // Cannot hard-delete voucher CHAO2026 because Customer A already used it!
      const delUsedCoupon = await admin.req('/api/v1/admin/coupons/CHAO2026', { method: 'DELETE' });
      assert.equal(delUsedCoupon.status, 409);
      assert.equal(delUsedCoupon.json.code, 'COUPON_IN_USE');

      // Admin transitions Order A: PENDING(COD) -> SHIPPING -> COMPLETED
      const ship = await admin.req(`/api/v1/admin/orders/${orderAId}/transition`, {
        method: 'POST',
        body: { toStatus: 'SHIPPING', trackingCode: 'HDS-VN-MATRIX-001' },
      });
      assert.equal(ship.status, 200);
      const done = await admin.req(`/api/v1/admin/orders/${orderAId}/transition`, {
        method: 'POST',
        body: { toStatus: 'COMPLETED' },
      });
      assert.equal(done.status, 200);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });

  it('30.2 HACKER RED-TEAM MATRIX: RBAC, CSRF, IDOR, SQLi, XSS, SSRF/Polyglot Image Upload, Lockout, OTP Brute-Force & Forged Webhook', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const anon = new Client(base);
      const custA = new Client(base);
      const custB = new Client(base);
      const admin = new Client(base);

      await anon.initCsrf();
      await custA.login('customer@homedecor.local', 'CustomerRC#2026!');
      await custB.initCsrf();
      await custB.req('/api/v1/auth/register', {
        method: 'POST',
        body: {
          email: 'hacker.b@homedecor.test',
          password: 'HackerPass#2026!',
          fullName: 'Hacker B',
          privacyNoticeAccepted: true,
        },
      });
      await custB.login('hacker.b@homedecor.test', 'HackerPass#2026!');
      await admin.login('admin@homedecor.local', 'AdminRC#2026!');

      // 1. RBAC: unauthenticated & CUSTOMER blocked from ALL new/existing Admin routes
      const protectedEndpoints = [
        ['GET', '/api/v1/admin/combos'],
        ['POST', '/api/v1/admin/combos'],
        ['PUT', '/api/v1/admin/combos/COMBO-01'],
        ['DELETE', '/api/v1/admin/combos/COMBO-01'],
        ['PUT', '/api/v1/admin/products/p-01/image'],
        ['DELETE', '/api/v1/admin/products/p-01/image'],
        ['POST', '/api/v1/admin/coupons'],
        ['PUT', '/api/v1/admin/coupons/CHAO2026'],
        ['DELETE', '/api/v1/admin/coupons/CHAO2026'],
        ['DELETE', '/api/v1/admin/categories/cat-01'],
        ['GET', '/api/v1/admin/reviews'],
        ['DELETE', '/api/v1/admin/reviews/rev-1'],
        ['GET', '/api/v1/admin/audit-logs'],
      ];
      for (const [m, p] of protectedEndpoints) {
        const ra = await anon.req(p, { method: m, body: m !== 'GET' && m !== 'DELETE' ? {} : undefined });
        assert.equal(ra.status, 401, `Anon must get 401 on ${m} ${p}`);
        const rb = await custB.req(p, { method: m, body: m !== 'GET' && m !== 'DELETE' ? {} : undefined });
        assert.equal(rb.status, 403, `Customer must get 403 on ${m} ${p}`);
      }

      // 2. CSRF bypass blocked
      const noCsrf = await admin.req('/api/v1/admin/coupons', {
        method: 'POST',
        skipCsrf: true,
        body: { code: 'NOCSRF1', title: 'Bad', discountType: 'FIXED_VND', discountValue: '10000' },
      });
      assert.equal(noCsrf.status, 403);

      // 3. IDOR: Customer B cannot read/cancel Customer A's order, draft, or payment status
      assert.equal((await custA.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } })).status, 200);
      const ordA = await custA.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idor-ord-a-1' },
        body: {
          recipientName: 'Victim A',
          phone: '0901112233',
          address: '10 Nguyễn Huệ',
          province: 'TP. Hồ Chí Minh',
          paymentMethod: 'COD',
        },
      });
      assert.equal(ordA.status, 201);
      const oid = ordA.json.order.id;
      assert.equal((await custB.req(`/api/v1/orders/${oid}`)).status, 403);
      assert.equal((await custB.req(`/api/v1/orders/${oid}/payment-status`)).status, 403);
      assert.equal((await custB.req(`/api/v1/orders/${oid}/cancel`, { method: 'POST', body: {} })).status, 403);

      const drA = await custA.req('/api/v1/studio/drafts', {
        method: 'POST',
        body: {
          name: 'Private Draft A',
          draft: {
            schemaVersion: 1,
            roomPresetId: 'LIVING_ROOM',
            roomWidthCm: 420,
            items: [],
          },
        },
      });
      assert.equal(drA.status, 201);
      assert.equal((await custB.req(`/api/v1/studio/drafts/${drA.json.draft.id}`, { method: 'DELETE' })).status, 403);

      // 4. SQL Injection probes never 500 or leak rows
      const sqli1 = await anon.req(`/api/v1/products?q=${encodeURIComponent("%' OR 1=1 --")}`);
      assert.equal(sqli1.status, 200);
      assert.equal(sqli1.json.items.length, 0);
      const sqli2 = await admin.req(`/api/v1/admin/customers?q=${encodeURIComponent("'; DROP TABLE users;--")}`);
      assert.equal(sqli2.status, 200);

      // 5. SSRF, Path Traversal, SVG XSS & Oversized Image Upload attacks
      const badPaths = [
        'javascript:alert(1)',
        'http://169.254.169.254/latest/meta-data/',
        'http://127.0.0.1:3000/admin',
        'https://evil.example/payload.svg',
        '/images/products/../../etc/passwd.jpg',
        '/images/products/xss.svg',
      ];
      for (const badPath of badPaths) {
        const r = await admin.req('/api/v1/admin/products/p-01/image', {
          method: 'PUT',
          body: { imagePath: badPath },
        });
        assert.equal(r.status, 400, `Unsafe imagePath must be rejected: ${badPath}`);
      }

      // SVG / HTML script polyglot disguised as JPEG
      const svgPoly = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>').toString('base64');
      const polyRes = await admin.req('/api/v1/admin/products/p-01/image', {
        method: 'PUT',
        body: { imageBase64: `data:image/jpeg;base64,${svgPoly}` },
      });
      assert.equal(polyRes.status, 400);
      assert.equal(polyRes.json.code, 'INVALID_IMAGE_MIME');

      // Oversized PNG (> 200 KB) rejected
      const bigBuf = Buffer.concat([Buffer.from(VALID_1X1_PNG_BASE64, 'base64'), Buffer.alloc(210 * 1024, 0)]);
      const bigRes = await admin.req('/api/v1/admin/products/p-01/image', {
        method: 'PUT',
        body: { imageBase64: bigBuf.toString('base64') },
      });
      assert.equal(bigRes.status, 400);
      assert.equal(bigRes.json.code, 'INVALID_IMAGE_SIZE');

      // 6. Stored XSS escaping in Combo name & Review comment
      const xssCombo = await admin.req('/api/v1/admin/combos', {
        method: 'POST',
        body: {
          id: 'COMBO-XSS',
          categoryId: 'cat-01',
          style: 'MODERN',
          name: '<script>alert("xss")</script> Combo',
          description: '<img src=x onerror=alert(1)>',
          discountVnd: '100000',
          items: [{ productId: 'p-01', quantity: 1 }],
        },
      });
      assert.equal(xssCombo.status, 201);
      const combosHtml = await (await fetch(`${base}/combos`)).text();
      assert.ok(!combosHtml.includes('<script>alert("xss")</script>'), 'XSS script tag must be HTML escaped in /combos');
      assert.ok(!combosHtml.includes('<img src=x onerror=alert(1)>'), 'XSS onerror tag must be HTML escaped in /combos');
      await admin.req('/api/v1/admin/combos/COMBO-XSS', { method: 'DELETE' });

      // 7. Financial tampering: >90% percent coupon & negative stock
      const badCp = await admin.req('/api/v1/admin/coupons', {
        method: 'POST',
        body: { code: 'FREE99', title: 'Lỗ hổng 99%', discountType: 'PERCENT', discountValue: '99' },
      });
      assert.equal(badCp.status, 400);
      const negStock = await admin.req('/api/v1/admin/products/p-01/stock', {
        method: 'POST',
        body: { deltaQuantity: -9999, note: 'Tamper stock negative' },
      });
      assert.equal(negStock.status, 409);

      // 8. Forged PayOS webhook HMAC rejected 401
      const forgedWh = await fetch(`${base}/api/v1/webhooks/payos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-payos-signature': 'deadbeef' },
        body: JSON.stringify({ orderCode: 'FAKE', status: 'PAID' }),
      });
      assert.equal(forgedWh.status, 401);

      // 9. OTP brute-force lockout after 5 wrong guesses
      assert.equal((await custB.req('/api/v1/auth/password/send-otp', { method: 'POST', body: {} })).status, 200);
      for (let i = 0; i < 5; i += 1) {
        const bad = await custB.req('/api/v1/auth/password', {
          method: 'POST',
          body: {
            currentPassword: 'HackerPass#2026!',
            newPassword: 'NewHackerPass#2027!',
            confirmPassword: 'NewHackerPass#2027!',
            otpCode: '000000',
          },
        });
        assert.equal(bad.status, 400);
      }
      const lockedOtp = await custB.req('/api/v1/auth/password', {
        method: 'POST',
        body: {
          currentPassword: 'HackerPass#2026!',
          newPassword: 'NewHackerPass#2027!',
          confirmPassword: 'NewHackerPass#2027!',
          otpCode: '000000',
        },
      });
      assert.equal(lockedOtp.status, 429);
      assert.equal(lockedOtp.json.code, 'OTP_LOCKED');

      // 10. Brute-force Login lockout after 5 failed attempts
      const bf = new Client(base);
      await bf.initCsrf();
      for (let i = 0; i < 5; i += 1) {
        const fail = await bf.req('/api/v1/auth/login', {
          method: 'POST',
          body: { email: 'hacker.b@homedecor.test', password: 'WrongPassword!' },
        });
        assert.equal(fail.status, 401);
      }
      const lockedLogin = await bf.req('/api/v1/auth/login', {
        method: 'POST',
        body: { email: 'hacker.b@homedecor.test', password: 'HackerPass#2026!' },
      });
      assert.equal(lockedLogin.status, 423);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });
});
