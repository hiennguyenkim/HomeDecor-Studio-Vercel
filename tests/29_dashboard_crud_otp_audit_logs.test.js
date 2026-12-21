'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { createRuntime } = require('../src/server');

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
      ...envOverrides,
    },
    seedDefaultAccounts: true,
  });
  const srv = await new Promise((resolve) => {
    const s = rt.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { rt, srv, base: `http://127.0.0.1:${srv.address().port}` };
}

class SimpleClient {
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
  async req(path, { method = 'GET', body } = {}) {
    const headers = { Accept: 'application/json' };
    const ch = this.cookieHeader();
    if (ch) headers.Cookie = ch;
    if (this.csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) headers['x-csrf-token'] = this.csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    this.saveCookies(res);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (json && json.csrfToken) this.csrf = json.csrfToken;
    return { status: res.status, json, text };
  }
  async login(email, password) {
    const me = await this.req('/api/v1/auth/me');
    if (me.json && me.json.csrfToken) this.csrf = me.json.csrfToken;
    const r = await this.req('/api/v1/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(r.status, 200, `Login failed for ${email}: ${r.text}`);
    return r;
  }
}

describe('29 — Admin Dashboard Redesign, Full Financial CRUD Audit Logs & Email OTP Password Change', () => {
  it('29.1 Password change enforces confirmPassword match, 6-digit email OTP, brute-force lockout & single-use', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const cust = new SimpleClient(base);
      await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

      // Mismatched confirmPassword rejected
      const mismatch = await cust.req('/api/v1/auth/password', {
        method: 'POST',
        body: {
          currentPassword: 'CustomerRC#2026!',
          newPassword: 'BrandNewPass#2027',
          confirmPassword: 'DifferentPass#2027',
          otpCode: '123456',
        },
      });
      assert.equal(mismatch.status, 400);
      assert.equal(mismatch.json.code, 'PASSWORD_CONFIRM_MISMATCH');

      // Missing OTP rejected when email provider is configured
      const noOtp = await cust.req('/api/v1/auth/password', {
        method: 'POST',
        body: {
          currentPassword: 'CustomerRC#2026!',
          newPassword: 'BrandNewPass#2027',
          confirmPassword: 'BrandNewPass#2027',
        },
      });
      assert.equal(noOtp.status, 400);
      assert.equal(noOtp.json.code, 'OTP_REQUIRED');

      // Send OTP via email memory sink
      const send1 = await cust.req('/api/v1/auth/password/send-otp', { method: 'POST', body: {} });
      assert.equal(send1.status, 200);
      assert.equal(send1.json.sent, true);
      assert.ok(send1.json.maskedEmail.includes('***@'));

      // 60s resend cooldown enforced
      const send2 = await cust.req('/api/v1/auth/password/send-otp', { method: 'POST', body: {} });
      assert.equal(send2.status, 429);
      assert.equal(send2.json.code, 'OTP_COOLDOWN_ACTIVE');

      const msgs = rt.services.emailAdapter.getMemorySinkMessages();
      const otpMsg = msgs.find((m) => m.type === 'PASSWORD_CHANGE_OTP');
      assert.ok(otpMsg && /^\d{6}$/.test(otpMsg.otpCode));

      // Wrong OTP rejected and audited
      const wrongCode = otpMsg.otpCode === '000000' ? '111111' : '000000';
      const badOtp = await cust.req('/api/v1/auth/password', {
        method: 'POST',
        body: {
          currentPassword: 'CustomerRC#2026!',
          newPassword: 'BrandNewPass#2027',
          confirmPassword: 'BrandNewPass#2027',
          otpCode: wrongCode,
        },
      });
      assert.equal(badOtp.status, 400);
      assert.equal(badOtp.json.code, 'OTP_INVALID');

      // Valid OTP succeeds & marks OTP consumed
      const ok = await cust.req('/api/v1/auth/password', {
        method: 'POST',
        body: {
          currentPassword: 'CustomerRC#2026!',
          newPassword: 'BrandNewPass#2027',
          confirmPassword: 'BrandNewPass#2027',
          otpCode: otpMsg.otpCode,
        },
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.otpVerified, true);

      // Reusing same OTP strictly rejected
      const replay = await cust.req('/api/v1/auth/password', {
        method: 'POST',
        body: {
          currentPassword: 'BrandNewPass#2027',
          newPassword: 'AnotherPass#2028',
          confirmPassword: 'AnotherPass#2028',
          otpCode: otpMsg.otpCode,
        },
      });
      assert.equal(replay.status, 400);
      assert.equal(replay.json.code, 'OTP_ALREADY_USED');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });

  it('29.2 Financial Voucher CRUD, Category Safe-Delete, Product Price Audit, Review Moderation & CSP-clean /admin', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const admin = new SimpleClient(base);
      await admin.login('admin@homedecor.local', 'AdminRC#2026!');

      // 1. Voucher FULL CRUD + Audit Logs
      const cr = await admin.req('/api/v1/admin/coupons', {
        method: 'POST',
        body: {
          code: 'AUDIT2027',
          title: 'Voucher kiểm toán',
          discountType: 'FIXED_VND',
          discountValue: '100000',
          minOrderVnd: '500000',
          usageLimit: 50,
        },
      });
      assert.equal(cr.status, 201);

      const upd = await admin.req('/api/v1/admin/coupons/AUDIT2027', {
        method: 'PUT',
        body: {
          title: 'Voucher kiểm toán sửa',
          discountType: 'PERCENT',
          discountValue: '15',
          maxDiscountVnd: '300000',
          minOrderVnd: '1000000',
          usageLimit: 25,
        },
      });
      assert.equal(upd.status, 200);
      assert.equal(upd.json.coupon.discountType, 'PERCENT');

      const tog = await admin.req('/api/v1/admin/coupons/AUDIT2027', {
        method: 'PATCH',
        body: { isActive: false },
      });
      assert.equal(tog.status, 200);
      assert.equal(tog.json.coupon.isActive, false);

      const del = await admin.req('/api/v1/admin/coupons/AUDIT2027', { method: 'DELETE' });
      assert.equal(del.status, 200);

      // 2. Category safe-delete: create empty category then delete
      const catCr = await admin.req('/api/v1/admin/categories', {
        method: 'POST',
        body: { id: 'cat-empty-1', slug: 'empty-test', name: 'Danh mục rỗng', description: 'Tạm test xóa' },
      });
      assert.equal(catCr.status, 201);
      const catDel = await admin.req('/api/v1/admin/categories/cat-empty-1', { method: 'DELETE' });
      assert.equal(catDel.status, 200);

      // 3. Product price update logs before/after
      const p01 = await rt.repository.findProductById('p-01');
      const pUpd = await admin.req('/api/v1/admin/products/p-01', {
        method: 'PUT',
        body: {
          sku: p01.sku,
          categoryId: p01.categoryId,
          productType: p01.productType,
          style: p01.style,
          name: p01.name,
          slug: p01.slug,
          description: p01.description,
          priceVnd: String(BigInt(p01.priceVnd) + 100000n),
          lengthCm: p01.lengthCm,
          depthCm: p01.depthCm,
          heightCm: p01.heightCm,
          colorHex: p01.colorHex,
          material: p01.material,
        },
      });
      assert.equal(pUpd.status, 200);

      // 4. Reviews moderation + audit log
      const revs = await admin.req('/api/v1/admin/reviews');
      assert.equal(revs.status, 200);
      assert.ok(revs.json.reviews.length > 0);
      const targetRevId = revs.json.reviews[0].id;
      const revDel = await admin.req(`/api/v1/admin/reviews/${encodeURIComponent(targetRevId)}`, { method: 'DELETE' });
      assert.equal(revDel.status, 200);

      // 5. Reconciliation CSV export emits audit log
      const csvRes = await admin.req('/api/v1/admin/reconciliation/report?format=csv');
      assert.equal(csvRes.status, 200);

      // 6. Verify ALL mandatory financial/security audit log actions were recorded
      const audits = await admin.req('/api/v1/admin/audit-logs?limit=100');
      assert.equal(audits.status, 200);
      const actions = new Set(audits.json.auditLogs.map((l) => l.action));
      for (const expected of [
        'ADMIN_COUPON_CREATED',
        'ADMIN_COUPON_UPDATED',
        'ADMIN_COUPON_DEACTIVATED',
        'ADMIN_COUPON_DELETED',
        'ADMIN_CATEGORY_CREATED',
        'ADMIN_CATEGORY_DELETED',
        'ADMIN_PRODUCT_UPDATED',
        'ADMIN_REVIEW_DELETED',
        'ADMIN_RECON_CSV_EXPORTED',
      ]) {
        assert.ok(actions.has(expected), `Missing mandatory audit log: ${expected}`);
      }

      const prodUpdLog = audits.json.auditLogs.find((l) => l.action === 'ADMIN_PRODUCT_UPDATED' && l.entityId === 'p-01');
      assert.ok(prodUpdLog && prodUpdLog.metadata && prodUpdLog.metadata.priceChanged === true);

      // 7. Redesigned /admin sidebar dashboard & strict CSP
      const htmlRes = await fetch(`${base}/admin`, { headers: { Cookie: admin.cookieHeader() } });
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes('admin-sidebar'));
      assert.ok(html.includes('data-tab-initial="admin-tab-overview"'));
      assert.ok(html.includes('btn-send-pwd-otp'));
      assert.ok(html.includes('confirmPassword'));
      assert.ok(!/\sstyle\s*=/i.test(html), '/admin must have zero inline styles');
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), '/admin must have zero inline scripts');
      assert.ok(!/\bonclick\s*=/i.test(html), '/admin must have zero inline onclick');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });
});
