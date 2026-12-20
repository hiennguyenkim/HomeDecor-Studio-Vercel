'use strict';

const fs = require('node:fs');
const path = require('node:path');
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
      FEATURE_BANK_TRANSFER_QR: 'true',
      BANK_QR_BIN: '970436',
      BANK_QR_ACCOUNT_NUMBER: '000011112222',
      BANK_QR_SIMULATION_ENABLED: 'true',
      ...envOverrides,
    },
    seedDefaultAccounts: true,
  });
  const srv = await new Promise((resolve) => {
    const s = rt.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { rt, srv, base: `http://127.0.0.1:${srv.address().port}` };
}

class CookieClient {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
    this.csrf = null;
  }
  _save(res) {
    const arr = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of arr) {
      const pair = sc.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  async req(p, { method = 'GET', body, headers = {} } = {}) {
    const h = { Accept: 'application/json', ...headers };
    if (this.cookies.size) h.Cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    if (this.csrf && method !== 'GET') h['X-CSRF-Token'] = this.csrf;
    let payload;
    if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const r = await fetch(`${this.base}${p}`, { method, headers: h, body: payload, redirect: 'manual' });
    this._save(r);
    const ct = r.headers.get('content-type') || '';
    let data = null;
    let text = '';
    if (ct.includes('application/json')) {
      data = await r.json();
      if (data && data.csrfToken) this.csrf = data.csrfToken;
    } else {
      text = await r.text();
    }
    return { status: r.status, data, text, headers: r.headers };
  }
}

describe('23 — Studio Photos & Rug Scaling Fix, Friendly Vietnamese URLs, Invoice/Reorder & Demo Shipper Tracking', () => {
  it('23.1 Studio.js fixes rug scaling bug, restores catalog metadata, uses self-hosted photos & avoids fc.clear() during transform', () => {
    const js = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'js', 'studio.js'), 'utf8');
    assert.ok(js.includes('hdsIsFloorRug'), 'studio.js must track hdsIsFloorRug explicitly');
    assert.ok(js.includes('hdsBaseDepthCm'), 'studio.js must scale rug depthCm independently of heightCm');
    assert.ok(js.includes('replaceFabricItemInPlace'), 'studio.js must replace single scaled item without fc.clear()');
    assert.ok(js.includes('fabricLib.FabricImage'), 'studio.js must render self-hosted product photos via FabricImage');
    assert.ok(js.includes('studio-snap-grid'), 'studio.js must wire 10cm snap-to-grid checkbox');
    assert.ok(js.includes('resetSelectedToCatalogSize'), 'studio.js must support resetting item to catalog dimensions');
    assert.ok(js.includes("NEVER clamp to 10cm"), 'studio.js must preserve rug thickness');
  });

  it('23.2 Friendly Vietnamese URL aliases & Studio data-image-url attributes work cleanly with zero CSP violation', async () => {
    const { rt, srv, base } = await startServer();
    try {
      for (const route of ['/phong-thu', '/san-pham', '/bo-phoi', '/dang-nhap', '/dang-ky']) {
        const res = await fetch(`${base}${route}`);
        assert.equal(res.status, 200, `${route} should return 200`);
        const html = await res.text();
        assert.ok(!/\sstyle\s*=/i.test(html), `${route} must have zero inline styles`);
        assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), `${route} must have zero inline scripts`);
        if (route === '/phong-thu') {
          assert.ok(html.includes('data-image-url="/images/products/sofa-vai-bac-au-oslo-3-cho.jpg"'));
          assert.ok(html.includes('data-image-url="/images/products/guong-dung-toan-than-khung-vom-aura.jpg"'));
          assert.ok(html.includes('id="studio-scale-reset"'));
          assert.ok(html.includes('id="studio-snap-grid"'));
        }
      }

      for (const authRoute of ['/gio-hang', '/thanh-toan', '/don-hang']) {
        const res = await fetch(`${base}${authRoute}`, { redirect: 'manual' });
        assert.equal(res.status, 302, `${authRoute} should redirect unauthenticated user`);
      }
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });

  it('23.3 Order detail renders Invoice Print, Reorder, Vietnamese Lookup & Demo Shipper SVG Tracker after PAID (strict CSP)', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const c = new CookieClient(base);
      await c.req('/api/v1/auth/me');
      const reg = await c.req('/api/v1/auth/register', {
        method: 'POST',
        body: {
          email: 'shipper.demo@example.invalid',
          password: 'ShipperPassword#2026!',
          fullName: 'Khách Shipper Demo',
          phone: '0912345678',
          privacyNoticeAccepted: true,
        },
      });
      assert.equal(reg.status, 201);
      await c.req('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } });
      const chk = await c.req('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'shipper-demo-idem-1' },
        body: {
          paymentMethod: 'COD',
          recipientName: 'Khách Shipper Demo',
          phone: '0912345678',
          address: '123 Lê Lợi',
          province: 'TP.HCM',
        },
      });
      assert.equal(chk.status, 201);
      const orderId = chk.data.order.id;
      const orderCode = chk.data.order.orderCode;

      // Render via friendly Vietnamese URL /don-hang/:id
      const detPending = await c.req(`/don-hang/${orderId}`, { headers: { Accept: 'text/html' } });
      assert.equal(detPending.status, 200);
      assert.ok(detPending.text.includes('data-action="print-order"'));
      assert.ok(detPending.text.includes('data-action="reorder-items"'));
      assert.ok(!/\sstyle\s*=/i.test(detPending.text), 'order_detail must have zero inline styles');
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(detPending.text), 'order_detail must have zero inline scripts');

      // Transition order to SHIPPING via Admin -> Demo Shipper Tracking SVG MUST appear!
      const adm = new CookieClient(base);
      await adm.req('/api/v1/auth/me');
      const admLogin = await adm.req('/api/v1/auth/login', {
        method: 'POST',
        body: { email: 'admin@homedecor.local', password: 'AdminRC#2026!' },
      });
      assert.equal(admLogin.status, 200);
      const tr = await adm.req(`/api/v1/admin/orders/${orderId}/transition`, {
        method: 'POST',
        body: { toStatus: 'SHIPPING', trackingCode: 'HDS-GHN-DEMO-999' },
      });
      assert.equal(tr.status, 200);

      const detShip = await c.req(`/don-hang/${orderId}`, { headers: { Accept: 'text/html' } });
      assert.equal(detShip.status, 200);
      assert.ok(detShip.text.includes('MÔ PHỎNG VẬN CHUYỂN — DEMO'));
      assert.ok(detShip.text.includes('HDS-GHN-DEMO-999'));
      assert.ok(detShip.text.includes('data-shipper-tracker="1"'));
      assert.ok(detShip.text.includes('data-action="sim-shipper-next"'));
      assert.ok(!/\sstyle\s*=/i.test(detShip.text), 'shipper tracker must have zero inline styles');
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(detShip.text), 'shipper tracker must have zero inline scripts');

      // Lookup page shows Vietnamese status label & friendly link
      const lk = await c.req(`/tra-cuu-don-hang?orderCode=${encodeURIComponent(orderCode)}`, { headers: { Accept: 'text/html' } });
      assert.equal(lk.status, 200);
      assert.ok(lk.text.includes('Đang giao hàng'));
      assert.ok(lk.text.includes(`/don-hang/${orderId}`));
      assert.ok(!lk.text.includes('>SHIPPING<'));
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });
});
