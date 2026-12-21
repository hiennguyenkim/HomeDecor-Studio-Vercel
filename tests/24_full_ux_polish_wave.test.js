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

function extractCookie(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return raw.map((c) => c.split(';')[0]).join('; ');
}

function extractCsrf(html) {
  const m = html.match(/name="csrf-token"\s+content="([^"]+)"/);
  return m ? m[1] : '';
}

function assertCspClean(html, label) {
  assert.ok(!/\sstyle\s*=/i.test(html), `${label} must contain zero inline styles`);
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), `${label} must contain zero inline scripts`);
  assert.ok(!/\bonclick\s*=/i.test(html), `${label} must contain zero inline onclick`);
}

describe('24 — Full UX Upgrade Wave (Studio Tools, Price Chips, Freeship Bar, Immutable Cache & Combos Thumbs)', () => {
  it('24.1 Studio SSR renders category quick-filter chips, PNG export, Share Link & Fit Badge with strict CSP', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const res = await fetch(`${base}/phong-thu`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes('data-studio-cat-filter='));
      assert.ok(html.includes('id="studio-export-png"'));
      assert.ok(html.includes('id="studio-share-btn"'));
      assert.ok(html.includes('id="studio-fit-badge"'));
      assert.ok(html.includes('class="studio-toolbar-meta"'));
      assert.ok(html.includes('data-category-id='));
      assertCspClean(html, 'Studio');

      const cssRes = await fetch(`${base}/css/studio.css`);
      assert.equal(cssRes.status, 200);
      const css = await cssRes.text();
      assert.ok(css.includes('.hidden { display: none !important; }'), '.hidden must override .palette-item-photo display: grid');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });

  it('24.2 Catalog renders price-range chips, eager first-row loading & immutable cache for versioned static assets', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const catRes = await fetch(`${base}/san-pham`);
      assert.equal(catRes.status, 200);
      const html = await catRes.text();
      assert.ok(html.includes('catalog-price-chips'));
      assert.ok(html.includes('maxPriceVnd=3000000'));
      assert.ok(html.includes('fetchpriority="high"'));
      assert.ok(html.includes('loading="eager"'));
      assert.ok(html.includes('type="image/webp"'));
      assert.ok(html.includes('/images/products/sofa-vai-bac-au-oslo-3-cho.webp'));
      assertCspClean(html, 'Catalog');

      const webpRes = await fetch(`${base}/images/products/sofa-vai-bac-au-oslo-3-cho.webp`);
      assert.equal(webpRes.status, 200);
      assert.match(webpRes.headers.get('content-type') || '', /image\/webp/i);

      // Extract exact assetVersion URL from HTML
      const cssMatch = html.match(/href="(\/css\/studio\.css\?v=[a-f0-9]+)"/);
      assert.ok(cssMatch, 'Expected versioned studio.css link');
      const cssRes = await fetch(`${base}${cssMatch[1]}`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get('cache-control') || '', /immutable/i);

      // Unversioned asset should NOT get immutable 1-year header
      const unvRes = await fetch(`${base}/css/studio.css`);
      assert.equal(unvRes.status, 200);
      assert.ok(!/immutable/i.test(unvRes.headers.get('cache-control') || ''));

      // Missing path even with ?v= must NOT get immutable
      const missRes = await fetch(`${base}/css/does-not-exist.css${cssMatch[1].slice(cssMatch[1].indexOf('?'))}`);
      assert.equal(missRes.status, 404);
      assert.ok(!/immutable/i.test(missRes.headers.get('cache-control') || ''));

      // Combos shows thumbnails & price-nowrap
      const comboRes = await fetch(`${base}/bo-phoi`);
      assert.equal(comboRes.status, 200);
      const comboHtml = await comboRes.text();
      assert.ok(comboHtml.includes('thumb-combo'));
      assert.ok(comboHtml.includes('class="price-nowrap"'));
      assertCspClean(comboHtml, 'Combos');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });

  it('24.3 Cart renders free-shipping progress & voucher deep-links; Checkout pre-fills ?coupon=; production login hides internal creds', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const loginPage = await fetch(`${base}/auth/login`);
      const cookie0 = extractCookie(loginPage);
      const csrf0 = extractCsrf(await loginPage.text());

      const loginRes = await fetch(`${base}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie0, 'X-CSRF-Token': csrf0 },
        body: JSON.stringify({ email: 'customer@homedecor.local', password: 'CustomerRC#2026!' }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = extractCookie(loginRes) || cookie0;

      const catPage = await fetch(`${base}/san-pham`, { headers: { Cookie: cookie } });
      const csrf = extractCsrf(await catPage.text());

      const addRes = await fetch(`${base}/api/v1/cart/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf },
        body: JSON.stringify({ productId: 'p-01', quantity: 1 }),
      });
      assert.equal(addRes.status, 200);

      const cartRes = await fetch(`${base}/gio-hang`, { headers: { Cookie: cookie } });
      assert.equal(cartRes.status, 200);
      const cartHtml = await cartRes.text();
      assert.ok(cartHtml.includes('class="freeship-progress"'));
      assert.ok(cartHtml.includes('/checkout?coupon=CHAO2026'));
      assertCspClean(cartHtml, 'Cart');

      const chkRes = await fetch(`${base}/checkout?coupon=CHAO2026`, { headers: { Cookie: cookie } });
      assert.equal(chkRes.status, 200);
      const chkHtml = await chkRes.text();
      assert.ok(chkHtml.includes('value="CHAO2026"'));
      assertCspClean(chkHtml, 'Checkout');

      // Sanitize bad coupon query
      const badChk = await fetch(`${base}/checkout?coupon=%3Cscript%3E`, { headers: { Cookie: cookie } });
      const badHtml = await badChk.text();
      assert.ok(!badHtml.includes('value="<script>"'));
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }

    // Production login onboarding check (hides test creds)
    const prod = await startServer({
      NODE_ENV: 'production',
      PORT: '3000',
      VERCEL_ENV: 'preview',
      APP_BASE_URL: 'https://eval.example.com',
      SESSION_SECRET: 'prod-login-test-session-secret-32chars-xyz',
      PAYOS_WEBHOOK_SECRET: 'prod-login-test-payos-secret-32chars-abc',
      BANK_WEBHOOK_SECRET: 'prod-login-test-bank-secret-32chars-def',
      COOKIE_SECURE: 'true',
      PAYOS_MODE: 'simulated',
    });
    try {
      const r = await fetch(`${prod.base}/auth/login`);
      assert.equal(r.status, 200);
      const h = await r.text();
      assert.ok(!h.includes('AdminRC#2026!'));
      assert.ok(!h.includes('CustomerRC#2026!'));
      assert.ok(h.includes('Gợi ý trải nghiệm Demo'));
      assertCspClean(h, 'Prod Login');
    } finally {
      await new Promise((resolve) => prod.srv.close(resolve));
      await prod.rt.shutdown('TEST_DONE');
    }
  });

  it('24.5 Admin dashboard-only nav hides customer cart/orders/account links and redirects personal pages to /admin', async () => {
    const { rt, srv, base } = await startServer();
    try {
      const loginPage = await fetch(`${base}/auth/login`);
      const guestCookie = extractCookie(loginPage);
      const csrf = extractCsrf(await loginPage.text());
      const loginRes = await fetch(`${base}/auth/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: guestCookie },
        body: new URLSearchParams({
          email: 'admin@homedecor.local',
          password: 'AdminRC#2026!',
          _csrf: csrf,
        }).toString(),
      });
      assert.equal(loginRes.status, 303);
      assert.equal(loginRes.headers.get('location'), '/admin');
      const adminCookie = extractCookie(loginRes);

      const adminRes = await fetch(`${base}/admin`, { headers: { Cookie: adminCookie } });
      assert.equal(adminRes.status, 200);
      const adminHtml = await adminRes.text();
      assert.ok(adminHtml.includes('href="/admin">Bảng điều khiển</a>'));
      assert.ok(adminHtml.includes('href="/admin/customers">Khách hàng</a>'));
      assert.ok(adminHtml.includes('href="/">Xem cửa hàng</a>'));
      assert.ok(!adminHtml.includes('href="/cart"'), 'Admin header must not show cart link');
      assert.ok(!adminHtml.includes('href="/orders"'), 'Admin header must not show personal orders link');
      assert.ok(!adminHtml.includes('href="/account"'), 'Admin header must not show personal account link');
      assert.ok(!adminHtml.includes('href="/studio"'), 'Admin header must focus on dashboard links');
      assertCspClean(adminHtml, 'Admin Dashboard');

      for (const personalPath of ['/orders', '/account', '/cart', '/checkout']) {
        const r = await fetch(`${base}${personalPath}`, { redirect: 'manual', headers: { Cookie: adminCookie } });
        assert.equal(r.status, 303, `${personalPath} should redirect Admin`);
        assert.equal(r.headers.get('location'), '/admin', `${personalPath} should redirect Admin to /admin`);
      }
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });
});
