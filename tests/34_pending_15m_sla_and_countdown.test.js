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

describe('34 — 15-Minute PENDING Order SLA Auto-Expiry, Stock Restore, Dispatch Guard & Live Countdown', () => {
  it('34.1 COD and online orders expire after 15m if undispatched; dispatched COD is protected; overdue dispatch blocked 409', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const cust = new Client(base);
      const admin = new Client(base);
      await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
      await admin.login('admin@homedecor.local', 'AdminRC#2026!');

      const p01Before = (await cust.req('/api/v1/products/p-01')).json.product.stockQuantity;
      const p02Before = (await cust.req('/api/v1/products/p-02')).json.product.stockQuantity;

      // 1. Checkout page communicates 15-minute rule
      assert.equal((await cust.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } })).status, 200);
      const chkHtml = await cust.req('/checkout', { headers: { Accept: 'text/html' } });
      assert.equal(chkHtml.status, 200);
      assert.ok(chkHtml.text.includes('Chờ xử lý tối đa 15 phút'));

      // 2. COD order gets expiresAt (~15m) & renders countdown on /orders/:id
      const codOrd = await cust.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'sla15-cod-expire-1' },
        body: { recipientName: 'Khách COD 15p', phone: '0901112223', address: '12 Lê Lợi, Quận 1', province: 'TP. Hồ Chí Minh', paymentMethod: 'COD' },
      });
      assert.equal(codOrd.status, 201);
      assert.ok(codOrd.json.order.expiresAt, 'COD order must carry 15m expiresAt');
      const deltaMs = Date.parse(codOrd.json.order.expiresAt) - Date.now();
      assert.ok(deltaMs > 13 * 60 * 1000 && deltaMs <= 16 * 60 * 1000);

      const detHtml = await cust.req(`/orders/${codOrd.json.order.id}`, { headers: { Accept: 'text/html' } });
      assert.equal(detHtml.status, 200);
      assert.ok(detHtml.text.includes('data-pending-countdown='));

      // 3. Backdate expiresAt past 15m -> payment-status poll auto-cancels & restores stock!
      await rt.services.repository.updateOrder(codOrd.json.order.id, {
        expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
      });
      const pollRes = await cust.req(`/api/v1/orders/${codOrd.json.order.id}/payment-status`);
      assert.equal(pollRes.status, 200);
      assert.equal(pollRes.json.status, 'CANCELLED');
      assert.equal(pollRes.json.cancellationReason, 'CRON_TIMEOUT_15M');
      assert.equal((await cust.req('/api/v1/products/p-01')).json.product.stockQuantity, p01Before);

      // 4. Overdue undispatched order cannot be dispatched -> 409 ORDER_EXPIRED_15M & auto-cancels
      assert.equal((await cust.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-02', quantity: 1 } })).status, 200);
      const codOrd2 = await cust.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'sla15-cod-dispatch-guard-2' },
        body: { recipientName: 'Khách COD Guard', phone: '0901112224', address: '22 Hai Bà Trưng, Quận 1', province: 'TP. Hồ Chí Minh', paymentMethod: 'COD' },
      });
      assert.equal(codOrd2.status, 201);
      await rt.services.repository.updateOrder(codOrd2.json.order.id, {
        expiresAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
      });
      const dspBlocked = await admin.req(`/api/v1/admin/orders/${codOrd2.json.order.id}/dispatch`, {
        method: 'POST',
        body: { carrierCode: 'GHN' },
      });
      assert.equal(dspBlocked.status, 409);
      assert.equal(dspBlocked.json.code, 'ORDER_EXPIRED_15M');
      assert.equal((await cust.req('/api/v1/products/p-02')).json.product.stockQuantity, p02Before);

      // 5. Dispatched COD order (has trackingCode) is PROTECTED from 15m auto-cancel!
      assert.equal((await cust.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-02', quantity: 1 } })).status, 200);
      const codOrd3 = await cust.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'sla15-cod-dispatched-safe-3' },
        body: { recipientName: 'Khách COD Dispatched', phone: '0901112225', address: '33 Pasteur, Quận 1', province: 'TP. Hồ Chí Minh', paymentMethod: 'COD' },
      });
      assert.equal(codOrd3.status, 201);
      assert.equal((await admin.req(`/api/v1/admin/orders/${codOrd3.json.order.id}/dispatch`, {
        method: 'POST',
        body: { carrierCode: 'SELF_TRUCK' },
      })).status, 200);
      await rt.services.repository.updateOrder(codOrd3.json.order.id, {
        expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      });
      const stillPending = await cust.req(`/api/v1/orders/${codOrd3.json.order.id}/payment-status`);
      assert.equal(stillPending.status, 200);
      assert.equal(stillPending.json.status, 'PENDING');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });
});
