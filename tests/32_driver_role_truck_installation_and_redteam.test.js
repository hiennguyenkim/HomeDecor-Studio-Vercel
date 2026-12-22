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

describe('32 — HDS Truck DRIVER Role, Bulky Furniture Installation Flow, Role Separation & Red-Team Security', () => {
  it('32.1 Full lifecycle: Admin creates drivers & shipper, enforces role mutual exclusion & carrier matching, bulky installation & COD gates, IDOR/RBAC & settlement', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const admin = new Client(base);
      const cust = new Client(base);
      const shipper = new Client(base);
      const driverA = new Client(base);
      const driverB = new Client(base);

      await admin.login('admin@homedecor.local', 'AdminRC#2026!');
      await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

      // 1. Admin creates 1 shipper + 2 drivers (Zero-DDL!)
      const spRes = await admin.req('/api/v1/admin/shippers', {
        method: 'POST',
        body: { email: 'shp.express@homedecor.local', password: 'ShipperPass#2026!', fullName: 'Shipper Tuấn', phone: '0901112233' },
      });
      assert.equal(spRes.status, 201);

      const drvARes = await admin.req('/api/v1/admin/drivers', {
        method: 'POST',
        body: {
          email: 'driver.a@homedecor.local',
          password: 'DriverAPass#2026!',
          fullName: 'Tài xế Hùng',
          phone: '0908887766',
          vehiclePlate: '51c-842.19',
          payloadKg: 1000,
          vehicleNote: 'Xe tải thùng kín 1 tấn',
          assistantName: 'Lê Văn Minh',
          zone: 'TP.HCM - Nội thành',
        },
      });
      assert.equal(drvARes.status, 201);
      assert.equal(drvARes.json.driver.role, 'DRIVER');
      assert.equal(drvARes.json.driver.vehiclePlate, '51C-842.19');

      const drvBRes = await admin.req('/api/v1/admin/drivers', {
        method: 'POST',
        body: {
          email: 'driver.b@homedecor.local',
          password: 'DriverBPass#2026!',
          fullName: 'Tài xế Sơn',
          phone: '0909998877',
          vehiclePlate: '51D-333.44',
          payloadKg: 1500,
        },
      });
      assert.equal(drvBRes.status, 201);

      // 2. Mutual exclusion invariant: cannot hold SHIPPER and DRIVER simultaneously
      const conflictGrantDriver = await admin.req(`/api/v1/admin/drivers/${spRes.json.shipper.userId}/grant`, {
        method: 'POST',
        body: { vehiclePlate: '51C-111.22' },
      });
      assert.equal(conflictGrantDriver.status, 409);
      assert.equal(conflictGrantDriver.json.code, 'ROLE_ALREADY_ASSIGNED');

      const conflictGrantShipper = await admin.req(`/api/v1/admin/shippers/${drvARes.json.driver.userId}/grant`, {
        method: 'POST',
        body: {},
      });
      assert.equal(conflictGrantShipper.status, 409);
      assert.equal(conflictGrantShipper.json.code, 'ROLE_ALREADY_ASSIGNED');

      // 3. Login + SSR redirect to /driver + strict CSP & header isolation
      const drvALogin = await driverA.login('driver.a@homedecor.local', 'DriverAPass#2026!');
      assert.equal(drvALogin.json.user.role, 'DRIVER');
      await driverB.login('driver.b@homedecor.local', 'DriverBPass#2026!');
      await shipper.login('shp.express@homedecor.local', 'ShipperPass#2026!');

      const formLogin = new Client(base);
      const loginHtml = await formLogin.req('/auth/login', { headers: { Accept: 'text/html' } });
      const csrfMatch = loginHtml.text.match(/name="csrf-token"\s+content="([^"]+)"/);
      const ssrLogin = await formLogin.req('/auth/login', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          email: 'driver.a@homedecor.local',
          password: 'DriverAPass#2026!',
          _csrf: csrfMatch[1],
        }).toString(),
      });
      assert.equal(ssrLogin.status, 303);
      assert.equal(ssrLogin.headers.get('location'), '/driver');

      const drvPage = await driverA.req('/driver', { headers: { Accept: 'text/html' } });
      assert.equal(drvPage.status, 200);
      assert.ok(drvPage.text.includes('Cổng Tài xế'));
      assert.ok(drvPage.text.includes('51C-842.19'));
      assert.ok(drvPage.text.includes('Lê Văn Minh'));
      assert.ok(!drvPage.text.includes('href="/cart"'));
      assert.ok(!drvPage.text.includes('href="/admin"'));
      assert.ok(!drvPage.text.includes('href="/shipper"'));
      assert.ok(!/\sstyle\s*=/i.test(drvPage.text));
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(drvPage.text));
      assert.equal((await driverA.req('/cart', { redirect: 'manual' })).headers.get('location'), '/driver');
      assert.equal((await driverA.req('/orders', { redirect: 'manual' })).headers.get('location'), '/driver');

      // 4. Customer orders bulky Sofa (p-01) via COD
      assert.equal((await cust.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } })).status, 200);
      const bulkyOrd = await cust.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'driver-bulky-cod-1' },
        body: { recipientName: 'Chị Thảo', phone: '0912345678', address: '45 Nguyễn Huệ, Quận 1', province: 'TP. Hồ Chí Minh', paymentMethod: 'COD' },
      });
      assert.equal(bulkyOrd.status, 201);
      const oid = bulkyOrd.json.order.id;

      // 5. Role-to-carrier mismatch blocked
      const badShipperToTruck = await admin.req(`/api/v1/admin/orders/${oid}/dispatch`, {
        method: 'POST',
        body: { carrierCode: 'SELF_TRUCK', driverId: spRes.json.shipper.userId },
      });
      assert.equal(badShipperToTruck.status, 400);
      assert.equal(badShipperToTruck.json.code, 'INVALID_DRIVER_ID');

      const badDriverToExpress = await admin.req(`/api/v1/admin/orders/${oid}/dispatch`, {
        method: 'POST',
        body: { carrierCode: 'HDS_EXPRESS', shipperId: drvARes.json.driver.userId },
      });
      assert.equal(badDriverToExpress.status, 400);
      assert.equal(badDriverToExpress.json.code, 'INVALID_SHIPPER_ID');

      // 6. Dispatch bulky order to Driver A via SELF_TRUCK -> HDS-TRK-... generated, order stays PENDING
      const disp = await admin.req(`/api/v1/admin/orders/${oid}/dispatch`, {
        method: 'POST',
        body: { carrierCode: 'SELF_TRUCK', driverId: drvARes.json.driver.userId, note: 'Chung cư có thang hàng tầng B2' },
      });
      assert.equal(disp.status, 200);
      assert.match(disp.json.shipment.trackingCode, /^HDS-TRK-/);
      assert.equal(disp.json.shipment.vehiclePlate, '51C-842.19');
      assert.equal((await cust.req(`/api/v1/orders/${oid}`)).json.order.status, 'PENDING');

      // 7. RED-TEAM IDOR & RBAC
      assert.equal((await driverB.req(`/api/v1/orders/${oid}`)).status, 403);
      assert.equal((await driverB.req(`/api/v1/driver/orders/${oid}/pickup`, { method: 'POST', body: {} })).status, 403);
      assert.equal((await driverB.req(`/api/v1/driver/orders/${oid}/complete`, { method: 'POST', body: { codCollected: true, installationVerified: true } })).status, 403);
      assert.equal((await driverA.req('/api/v1/admin/dashboard')).status, 403);
      assert.equal((await driverA.req('/api/v1/admin/drivers')).status, 403);
      assert.equal((await driverA.req('/api/v1/shipper/dashboard')).status, 403);
      assert.equal((await shipper.req('/api/v1/driver/dashboard')).status, 403);
      assert.equal((await cust.req('/api/v1/driver/dashboard')).status, 403);

      // 8. Driver A departs -> SHIPPING + logs INSTALLING -> Customer sees plate & assistant on /orders/:id
      const dep = await driverA.req(`/api/v1/driver/orders/${oid}/pickup`, { method: 'POST', body: {} });
      assert.equal(dep.status, 200);
      assert.equal(dep.json.status, 'SHIPPING');
      assert.equal((await driverA.req(`/api/v1/driver/orders/${oid}/transit`, { method: 'POST', body: { stage: 'INSTALLING', note: 'Đang lắp chân sofa gỗ sồi' } })).status, 200);

      const detailHtml = await cust.req(`/orders/${oid}`, { headers: { Accept: 'text/html' } });
      assert.equal(detailHtml.status, 200);
      assert.ok(detailHtml.text.includes('Tài xế Hùng'));
      assert.ok(detailHtml.text.includes('51C-842.19'));
      assert.ok(detailHtml.text.includes('Lê Văn Minh'));
      assert.ok(detailHtml.text.includes('Đang lắp chân sofa gỗ sồi'));
      assert.ok(!detailHtml.text.includes('MÔ PHỎNG VẬN CHUYỂN — DEMO'));

      // 9. Bulky installation & COD gates enforced
      const noInst = await driverA.req(`/api/v1/driver/orders/${oid}/complete`, {
        method: 'POST',
        body: { recipientNote: 'Giao xong', codCollected: true, installationVerified: false },
      });
      assert.equal(noInst.status, 400);
      assert.equal(noInst.json.code, 'INSTALLATION_CONFIRM_REQUIRED');

      const noCod = await driverA.req(`/api/v1/driver/orders/${oid}/complete`, {
        method: 'POST',
        body: { recipientNote: 'Giao xong', codCollected: false, installationVerified: true },
      });
      assert.equal(noCod.status, 400);
      assert.equal(noCod.json.code, 'COD_COLLECTION_REQUIRED');

      const okComp = await driverA.req(`/api/v1/driver/orders/${oid}/complete`, {
        method: 'POST',
        body: { recipientNote: 'Chị Thảo đã nghiệm thu', codCollected: true, installationVerified: true },
      });
      assert.equal(okComp.status, 200);
      assert.equal(okComp.json.status, 'COMPLETED');
      assert.equal(okComp.json.installationVerified, true);

      // 10. COD settlement & double-settle block
      const held = await driverA.req('/api/v1/driver/dashboard');
      assert.equal(held.json.kpis.codHeldVnd, bulkyOrd.json.order.finalAmountVnd);
      const settle = await admin.req(`/api/v1/admin/orders/${oid}/cod-settle`, {
        method: 'POST',
        body: { evidenceRef: 'COD-TRK-001', note: 'Tài xế Hùng nộp quỹ COD' },
      });
      assert.equal(settle.status, 200);
      assert.equal((await admin.req(`/api/v1/admin/orders/${oid}/cod-settle`, { method: 'POST', body: { evidenceRef: 'COD-TRK-DUP' } })).status, 409);
      const settled = await driverA.req('/api/v1/driver/dashboard');
      assert.equal(settled.json.kpis.codHeldVnd, '0');
      assert.equal(settled.json.kpis.codSettledVnd, bulkyOrd.json.order.finalAmountVnd);

      // 11. Admin /admin/customers reflects effective roles (DRIVER w/ plate, SHIPPER), filters accurately, & counts PAID+SHIPPING in confirmedSpend
      const custAll = await admin.req('/api/v1/admin/customers');
      assert.equal(custAll.status, 200);
      const drvRow = custAll.json.customers.find((c) => c.email === 'driver.a@homedecor.local');
      assert.ok(drvRow);
      assert.equal(drvRow.role, 'DRIVER');
      assert.equal(drvRow.operationalMeta.vehiclePlate, '51C-842.19');
      const shpRow = custAll.json.customers.find((c) => c.email === 'shp.express@homedecor.local');
      assert.ok(shpRow);
      assert.equal(shpRow.role, 'SHIPPER');

      const onlyDrivers = await admin.req('/api/v1/admin/customers?role=DRIVER');
      assert.equal(onlyDrivers.status, 200);
      assert.ok(onlyDrivers.json.customers.length >= 2);
      assert.ok(onlyDrivers.json.customers.every((c) => c.role === 'DRIVER'));

      const onlyCustomers = await admin.req('/api/v1/admin/customers?role=CUSTOMER');
      assert.ok(onlyCustomers.json.customers.every((c) => c.role === 'CUSTOMER'));

      const custPageHtml = await admin.req('/admin/customers', { headers: { Accept: 'text/html' } });
      assert.equal(custPageHtml.status, 200);
      assert.ok(custPageHtml.text.includes('DRIVER (Tài xế)'));
      assert.ok(custPageHtml.text.includes('51C-842.19'));
      assert.ok(custPageHtml.text.includes('value="DRIVER"'));
      assert.ok(custPageHtml.text.includes('value="SHIPPER"'));

      // Verify paid-online + SHIPPING counts as confirmedSpendVnd & confirmedRevenueVnd!
      assert.equal((await cust.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-02', quantity: 1 } })).status, 200);
      const onlineOrd = await cust.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'driver-paid-shipping-rev-1' },
        body: { recipientName: 'Khách Online', phone: '0912345679', address: '12 Lê Lợi, Quận 1', province: 'TP. Hồ Chí Minh', paymentMethod: 'PAYOS' },
      });
      assert.equal(onlineOrd.status, 201);
      const o2 = onlineOrd.json.order.id;
      assert.equal((await admin.req(`/api/v1/admin/orders/${o2}/manual-payment-reconcile`, {
        method: 'POST',
        body: {
          expectedOrderCode: onlineOrd.json.order.orderCode,
          expectedAmountVnd: onlineOrd.json.order.finalAmountVnd,
          providerEvidenceRef: 'PAYOS-REV-CHECK-01',
          reason: 'Verify SHIPPING+PAID revenue accounting',
        },
      })).status, 200);
      assert.equal((await admin.req(`/api/v1/admin/orders/${o2}/transition`, {
        method: 'POST',
        body: { toStatus: 'SHIPPING', trackingCode: 'HDS-REV-CHECK-01' },
      })).status, 200);
      const expectedSpend = String(BigInt(bulkyOrd.json.order.finalAmountVnd) + BigInt(onlineOrd.json.order.finalAmountVnd));
      const custAfterRev = await admin.req('/api/v1/admin/customers?role=CUSTOMER');
      const custRow = custAfterRev.json.customers.find((c) => c.email === 'customer@homedecor.local');
      assert.equal(custRow.confirmedSpendVnd, expectedSpend);
      const admDash = await admin.req('/api/v1/admin/dashboard');
      assert.equal(admDash.json.kpis.confirmedRevenueVnd, expectedSpend);
      assert.equal(admDash.json.kpis.totalCustomers, 1);

      // 12. Admin revokes Driver B -> immediately loses access
      assert.equal((await admin.req(`/api/v1/admin/drivers/${drvBRes.json.driver.userId}/revoke`, { method: 'POST', body: {} })).status, 200);
      assert.equal((await driverB.req('/api/v1/driver/dashboard')).status, 403);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });
});
