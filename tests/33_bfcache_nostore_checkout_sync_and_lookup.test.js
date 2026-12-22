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
  async req(path, { method = 'GET', body, headers: extra = {}, redirect = 'follow' } = {}) {
    const headers = { Accept: 'application/json', ...extra };
    const ch = this.cookieHeader();
    if (ch) headers.Cookie = ch;
    if (this.csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      headers['x-csrf-token'] = this.csrf;
    }
    if (body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers,
      redirect,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    this.saveCookies(res);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (json && json.csrfToken) this.csrf = json.csrfToken;
    return { status: res.status, json, text, headers: res.headers };
  }
  async login(email, password) {
    const me = await this.req('/api/v1/auth/me');
    if (me.json && me.json.csrfToken) this.csrf = me.json.csrfToken;
    const r = await this.req('/api/v1/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(r.status, 200);
    return r;
  }
}

describe('33 — BFCache No-Store Headers, Post-Checkout Back-Button Sync, Lookup Truthfulness & Portal UX', () => {
  it('33.1 Dynamic pages enforce private no-store, checkout back redirects cleanly with lastPlacedOrder banner, lookup never fabricates fake tracking code', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const cust = new Client(base);
      const admin = new Client(base);
      await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
      await admin.login('admin@homedecor.local', 'AdminRC#2026!');

      // 1. Dynamic authenticated routes return strict no-store & Vary: Cookie
      for (const p of ['/cart', '/orders', '/account', '/api/v1/cart', '/api/v1/orders']) {
        const r = await cust.req(p, { headers: { Accept: p.startsWith('/api/') ? 'application/json' : 'text/html' } });
        assert.equal(r.status, 200, `${p} expected 200`);
        assert.match(r.headers.get('cache-control') || '', /no-store/i, `${p} must set no-store`);
        assert.match(r.headers.get('vary') || '', /cookie/i, `${p} must set Vary: Cookie`);
      }

      // Admin route also no-store
      const admHtml = await admin.req('/admin', { headers: { Accept: 'text/html' } });
      assert.equal(admHtml.status, 200);
      assert.match(admHtml.headers.get('cache-control') || '', /no-store/i);

      // Static assets stay cacheable (not no-store)
      const jsApp = await cust.req('/js/app.js', { headers: { Accept: '*/*' } });
      assert.equal(jsApp.status, 200);
      assert.ok(!/no-store/i.test(jsApp.headers.get('cache-control') || ''));
      assert.ok(jsApp.text.includes('pageshow'));
      assert.ok(jsApp.text.includes('hds_cart_sync'));
      assert.ok(jsApp.text.includes('admin-tab-orders'));

      const jsFusion = await cust.req('/js/fusion.js', { headers: { Accept: '*/*' } });
      assert.equal(jsFusion.status, 200);
      assert.ok(jsFusion.text.includes('hds_driver_active_tab'));
      assert.ok(jsFusion.text.includes('hds_shipper_active_tab'));
      assert.ok(jsFusion.text.includes('checkout-submit-btn'));
      assert.ok(jsFusion.text.includes('data-order-live-sync'));

      // 2. Customer adds item -> GET /checkout -> POST /checkout (SSR) -> Back to /checkout -> /cart?from=checkout banner!
      assert.equal((await cust.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } })).status, 200);
      const chkPage = await cust.req('/checkout', { headers: { Accept: 'text/html' } });
      assert.equal(chkPage.status, 200);
      assert.match(chkPage.headers.get('cache-control') || '', /no-store/i);
      assert.ok(chkPage.text.includes('data-checkout-form="1"'));
      assert.ok(chkPage.text.includes('id="checkout-submit-btn"'));
      const csrfMatch = chkPage.text.match(/name="_csrf"\s+value="([^"]+)"/);
      const idemMatch = chkPage.text.match(/name="idempotencyKey"\s+value="([^"]+)"/);

      const chkPost = await cust.req('/checkout', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
        body: new URLSearchParams({
          _csrf: csrfMatch[1],
          idempotencyKey: idemMatch[1],
          recipientName: 'Khách Back Test',
          phone: '0901234567',
          province: 'TP. Hồ Chí Minh',
          district: 'Quận 1',
          ward: 'Phường Bến Nghé',
          street: '100 Đường Lê Lợi',
          paymentMethod: 'COD',
        }).toString(),
      });
      assert.equal(chkPost.status, 303);
      const orderLoc = chkPost.headers.get('location');
      assert.match(orderLoc, /^\/orders\/.+/);

      // Order detail page includes live sync + no stale copy
      const detailPage = await cust.req(orderLoc, { headers: { Accept: 'text/html' } });
      assert.equal(detailPage.status, 200);
      assert.match(detailPage.headers.get('cache-control') || '', /no-store/i);
      assert.ok(detailPage.text.includes('data-order-live-sync='));
      assert.ok(detailPage.text.includes('Làm mới trạng thái'));
      assert.ok(!detailPage.text.includes('cấp mã vận đơn ngay khi nhận tiền'));

      const codeMatch = detailPage.text.match(/HDS-\d{8}-[A-Z0-9]{6}/);
      assert.ok(codeMatch);
      const orderCode = codeMatch[0];

      // Pressing Back to /checkout redirects cleanly to /cart?from=checkout (never stale checkout form!)
      const backChk = await cust.req('/checkout', { redirect: 'manual', headers: { Accept: 'text/html' } });
      assert.equal(backChk.status, 303);
      assert.equal(backChk.headers.get('location'), '/cart?from=checkout');

      const cartAfter = await cust.req('/cart?from=checkout', { headers: { Accept: 'text/html' } });
      assert.equal(cartAfter.status, 200);
      assert.ok(cartAfter.text.includes(orderCode));
      assert.ok(cartAfter.text.includes('Xem đơn hàng vừa đặt'));
      assert.ok(cartAfter.text.includes(`href="${orderLoc}"`));

      // One-time banner cleared on subsequent visit
      const cartRepeat = await cust.req('/cart?from=checkout', { headers: { Accept: 'text/html' } });
      assert.ok(!cartRepeat.text.includes('Xem đơn hàng vừa đặt'));

      // 3. /tra-cuu-don-hang never fabricates fake tracking code on PENDING/PAID orders with null tracking_code
      const lookupPage = await cust.req(`/tra-cuu-don-hang?orderCode=${encodeURIComponent(orderCode)}`, { headers: { Accept: 'text/html' } });
      assert.equal(lookupPage.status, 200);
      assert.ok(lookupPage.text.includes('Chưa phát sinh vận đơn'));
      assert.ok(!lookupPage.text.includes(`HDS-VN-${orderCode.slice(-6)}`));
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });
});
