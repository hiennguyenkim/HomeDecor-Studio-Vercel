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

describe('31 — HDS Express Platform Shipping Channel, Zero-DDL SHIPPER Role, COD Settlement & Red-Team Security', () => {
  it('31.1 Full lifecycle: Admin creates shippers, unpaid online dispatch blocked, COD dispatch -> Shipper pickup -> codCollected gate -> COD settle, delivery failure alert, Shipper IDOR & revocation', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const admin = new Client(base);
      const cust = new Client(base);
      const shipperA = new Client(base);
      const shipperB = new Client(base);

      await admin.login('admin@homedecor.local', 'AdminRC#2026!');
      await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

      // 1. Admin creates 2 platform shippers (Zero-DDL!)
      const spARes = await admin.req('/api/v1/admin/shippers', {
        method: 'POST',
        body: {
          email: 'shipper.a@homedecor.local',
          password: 'ShipperAPass#2026!',
          fullName: 'Tài xế Minh',
          phone: '0901234561',
          zone: 'TP.HCM - Q1/Q3',
          vehicleNote: 'Xe tải 1 tấn',
        },
      });
      assert.equal(spARes.status, 201);
      assert.equal(spARes.json.shipper.role, 'SHIPPER');

      const spBRes = await admin.req('/api/v1/admin/shippers', {
        method: 'POST',
        body: {
          email: 'shipper.b@homedecor.local',
          password: 'ShipperBPass#2026!',
          fullName: 'Tài xế Lan',
          phone: '0901234562',
          zone: 'TP.HCM - Thủ Đức',
        },
      });
      assert.equal(spBRes.status, 201);

      // 2. Shipper login returns effective role SHIPPER and SSR login redirects to /shipper
      const spALogin = await shipperA.login('shipper.a@homedecor.local', 'ShipperAPass#2026!');
      assert.equal(spALogin.json.user.role, 'SHIPPER');
      await shipperB.login('shipper.b@homedecor.local', 'ShipperBPass#2026!');

      const formLoginClient = new Client(base);
      const loginHtml = await formLoginClient.req('/auth/login', { headers: { Accept: 'text/html' } });
      const csrfMatch = loginHtml.text.match(/name="csrf-token"\s+content="([^"]+)"/);
      const ssrLogin = await formLoginClient.req('/auth/login', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          email: 'shipper.a@homedecor.local',
          password: 'ShipperAPass#2026!',
          _csrf: csrfMatch[1],
        }).toString(),
      });
      assert.equal(ssrLogin.status, 303);
      assert.equal(ssrLogin.headers.get('location'), '/shipper');

      // 3. Shipper portal renders CSP-clean & personal pages redirect to /shipper
      const spPage = await shipperA.req('/shipper', { headers: { Accept: 'text/html' } });
      assert.equal(spPage.status, 200);
      assert.ok(spPage.text.includes('Cổng Shipper'));
      assert.ok(!spPage.text.includes('href="/cart"'));
      assert.ok(!spPage.text.includes('href="/admin"'));
      assert.ok(!/\sstyle\s*=/i.test(spPage.text));
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(spPage.text));
      assert.equal((await shipperA.req('/cart', { redirect: 'manual' })).headers.get('location'), '/shipper');
      assert.equal((await shipperA.req('/orders', { redirect: 'manual' })).headers.get('location'), '/shipper');

      // 4. Customer creates unpaid PayOS order -> Admin dispatch MUST be blocked 409!
      assert.equal((await cust.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } })).status, 200);
      const payosOrd = await cust.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'shipper-payos-block-1' },
        body: { recipientName: 'Khách PayOS', phone: '0911222333', address: '123 Đường Lê Lợi, Quận 1', province: 'TP. Hồ Chí Minh', paymentMethod: 'PAYOS' },
      });
      assert.equal(payosOrd.status, 201);
      assert.equal(payosOrd.json.order.trackingCode, null);
      const unpaidDispatch = await admin.req(`/api/v1/admin/orders/${payosOrd.json.order.id}/dispatch`, {
        method: 'POST',
        body: { carrierCode: 'HDS_EXPRESS', shipperId: spARes.json.shipper.userId },
      });
      assert.equal(unpaidDispatch.status, 409);
      assert.equal(unpaidDispatch.json.code, 'ONLINE_PAYMENT_REQUIRED');

      // 5. Customer creates COD order -> trackingCode is null initially
      assert.equal((await cust.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-02', quantity: 1 } })).status, 200);
      const codOrd = await cust.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'shipper-cod-flow-1' },
        body: { recipientName: 'Khách COD', phone: '0911222444', address: '22 Đường Hai Bà Trưng, Quận 1', province: 'TP. Hồ Chí Minh', paymentMethod: 'COD' },
      });
      assert.equal(codOrd.status, 201);
      const oid = codOrd.json.order.id;
      assert.equal(codOrd.json.order.trackingCode, null);

      // Admin dispatches COD order via HDS_EXPRESS to Shipper A -> trackingCode generated (HDS-EXP-...), status still PENDING until Shipper pickup!
      const disp = await admin.req(`/api/v1/admin/orders/${oid}/dispatch`, {
        method: 'POST',
        body: { carrierCode: 'HDS_EXPRESS', shipperId: spARes.json.shipper.userId, note: 'Gọi trước 15 phút' },
      });
      assert.equal(disp.status, 200);
      assert.match(disp.json.shipment.trackingCode, /^HDS-EXP-/);
      const afterDisp = await cust.req(`/api/v1/orders/${oid}`);
      assert.equal(afterDisp.json.order.status, 'PENDING');
      assert.equal(afterDisp.json.order.trackingCode, disp.json.shipment.trackingCode);

      // 6. RED-TEAM IDOR: Shipper B cannot read, pickup, transit, complete, or fail Shipper A's order!
      assert.equal((await shipperB.req(`/api/v1/orders/${oid}`)).status, 403);
      assert.equal((await shipperB.req(`/api/v1/shipper/orders/${oid}/pickup`, { method: 'POST', body: {} })).status, 403);
      assert.equal((await shipperB.req(`/api/v1/shipper/orders/${oid}/transit`, { method: 'POST', body: { stage: 'OUT_FOR_DELIVERY' } })).status, 403);
      assert.equal((await shipperB.req(`/api/v1/shipper/orders/${oid}/complete`, { method: 'POST', body: { codCollected: true } })).status, 403);
      assert.equal((await shipperB.req(`/api/v1/shipper/orders/${oid}/fail`, { method: 'POST', body: { reason: 'Hack fail' } })).status, 403);

      // RED-TEAM RBAC: Shipper CANNOT call Admin APIs, Customer CANNOT call Shipper APIs!
      assert.equal((await shipperA.req('/api/v1/admin/dashboard')).status, 403);
      assert.equal((await shipperA.req('/api/v1/admin/shippers')).status, 403);
      assert.equal((await cust.req('/api/v1/shipper/dashboard')).status, 403);
      assert.equal((await admin.req('/api/v1/shipper/dashboard')).status, 403);

      // 7. Shipper A picks up -> status becomes SHIPPING!
      const pu = await shipperA.req(`/api/v1/shipper/orders/${oid}/pickup`, { method: 'POST', body: {} });
      assert.equal(pu.status, 200);
      assert.equal(pu.json.status, 'SHIPPING');

      // Transit update appears on Customer's /orders/:id real timeline (no fake HDS-DEMO!)
      assert.equal((await shipperA.req(`/api/v1/shipper/orders/${oid}/transit`, { method: 'POST', body: { stage: 'OUT_FOR_DELIVERY', note: 'Cách nhà 1km' } })).status, 200);
      const custDetailHtml = await cust.req(`/orders/${oid}`, { headers: { Accept: 'text/html' } });
      assert.equal(custDetailHtml.status, 200);
      assert.ok(custDetailHtml.text.includes('HDS Express'));
      assert.ok(custDetailHtml.text.includes('Tài xế Minh'));
      assert.ok(custDetailHtml.text.includes('Cách nhà 1km'));
      assert.ok(!custDetailHtml.text.includes('MÔ PHỎNG VẬN CHUYỂN — DEMO'));

      // 8. Shipper A reports delivery failed -> order stays SHIPPING (cannot self-refund!)
      assert.equal((await shipperA.req(`/api/v1/shipper/orders/${oid}/fail`, { method: 'POST', body: { reason: 'Khách hẹn giao lại buổi chiều' } })).status, 200);
      assert.equal((await cust.req(`/api/v1/orders/${oid}`)).json.order.status, 'SHIPPING');

      // 9. Shipper A tries COD complete WITHOUT confirming cash -> 400 COD_COLLECTION_REQUIRED!
      const noCod = await shipperA.req(`/api/v1/shipper/orders/${oid}/complete`, { method: 'POST', body: { recipientNote: 'Giao xong', codCollected: false } });
      assert.equal(noCod.status, 400);
      assert.equal(noCod.json.code, 'COD_COLLECTION_REQUIRED');

      // Shipper A completes WITH codCollected: true -> COMPLETED + payment PAID + COD held!
      const compOk = await shipperA.req(`/api/v1/shipper/orders/${oid}/complete`, { method: 'POST', body: { recipientNote: 'Đã giao anh Hùng', codCollected: true } });
      assert.equal(compOk.status, 200);
      const afterComp = await cust.req(`/api/v1/orders/${oid}`);
      assert.equal(afterComp.json.order.status, 'COMPLETED');
      assert.equal(afterComp.json.payment.status, 'PAID');

      const dashHeld = await shipperA.req('/api/v1/shipper/dashboard');
      assert.equal(dashHeld.json.kpis.codHeldVnd, codOrd.json.order.finalAmountVnd);

      // 10. Admin settles COD -> double-settle blocked 409 -> codHeld becomes 0!
      const settle = await admin.req(`/api/v1/admin/orders/${oid}/cod-settle`, {
        method: 'POST',
        body: { evidenceRef: 'COD-PT-2026-01', note: 'Shipper Minh nộp tiền mặt' },
      });
      assert.equal(settle.status, 200);
      assert.equal((await admin.req(`/api/v1/admin/orders/${oid}/cod-settle`, { method: 'POST', body: { evidenceRef: 'COD-DUP' } })).status, 409);
      const dashAfter = await shipperA.req('/api/v1/shipper/dashboard');
      assert.equal(dashAfter.json.kpis.codHeldVnd, '0');
      assert.equal(dashAfter.json.kpis.codSettledVnd, codOrd.json.order.finalAmountVnd);

      // 11. Admin revokes Shipper B -> immediately loses SHIPPER access!
      assert.equal((await admin.req(`/api/v1/admin/shippers/${spBRes.json.shipper.userId}/revoke`, { method: 'POST', body: {} })).status, 200);
      assert.equal((await shipperB.req('/api/v1/shipper/dashboard')).status, 403);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });
});
