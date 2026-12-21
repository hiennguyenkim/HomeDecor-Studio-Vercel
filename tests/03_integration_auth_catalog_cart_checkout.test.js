'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTestRuntime, CookieClient } = require('./_helpers');

test('Integration 03.1: Auth Register (Law 91/2025 consent), Session Fixation rotation, Login lockout, Logout revocation, CSRF 403, Rate Limit 429', async () => {
  const srv = await startTestRuntime({ RATE_LIMIT_ENABLED: 'true' });
  try {
    const client = new CookieClient(srv.baseUrl);
    await client.initSession();
    const guestCookieBefore = client.cookies.get('hds_sid');
    const guestCsrfBefore = client.csrfToken;
    assert.ok(guestCookieBefore && guestCookieBefore.length === 64);

    // 1. CSRF missing rejected 403
    const noCsrf = await client.request('/api/v1/auth/register', {
      method: 'POST',
      includeCsrf: false,
      body: { email: 'new@test.vn', password: 'Password#123', fullName: 'Test User', privacyNoticeAccepted: true },
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.data.code, 'CSRF_TOKEN_INVALID');

    // 2. Missing Law 91/2025 privacy notice consent rejected 400
    const noConsent = await client.request('/api/v1/auth/register', {
      method: 'POST',
      body: { email: 'new@test.vn', password: 'Password#123', fullName: 'Test User', privacyNoticeAccepted: false },
    });
    assert.equal(noConsent.status, 400);

    // 3. Valid registration rotates session ID & CSRF token (anti session-fixation)
    const reg = await client.request('/api/v1/auth/register', {
      method: 'POST',
      body: {
        email: 'minh.tam@example.vn',
        password: 'StrongPassword#2026',
        fullName: 'Trần Minh Tâm',
        phone: '0912345678',
        privacyNoticeAccepted: true,
      },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.user.role, 'CUSTOMER');
    const authCookieAfter = client.cookies.get('hds_sid');
    assert.notEqual(authCookieAfter, guestCookieBefore);
    assert.notEqual(client.csrfToken, guestCsrfBefore);

    // Profile & password change
    const prof = await client.request('/api/v1/auth/profile', {
      method: 'PATCH',
      body: { fullName: 'Trần Minh Tâm Updated', phone: '0988777666' },
    });
    assert.equal(prof.status, 200);
    assert.equal(prof.data.user.fullName, 'Trần Minh Tâm Updated');

    const chg = await client.request('/api/v1/auth/password', {
      method: 'POST',
      body: {
        currentPassword: 'StrongPassword#2026',
        newPassword: 'NewStrongPassword#2026',
        confirmPassword: 'NewStrongPassword#2026',
      },
    });
    assert.equal(chg.status, 200);

    // Customer cannot access Admin endpoint -> 403
    const forbiddenAdmin = await client.request('/api/v1/admin/dashboard');
    assert.equal(forbiddenAdmin.status, 403);

    // Logout revokes session
    const lo = await client.request('/api/v1/auth/logout', { method: 'POST', body: {} });
    assert.equal(lo.status, 200);
    const meAfterLogout = await client.request('/api/v1/auth/me');
    assert.equal(meAfterLogout.data.authenticated, false);

    // Brute-force lockout after 5 wrong attempts on seeded customer account
    const attacker = new CookieClient(srv.baseUrl);
    await attacker.initSession();
    for (let i = 0; i < 5; i += 1) {
      const bad = await attacker.login('customer@homedecor.local', 'WrongPassword!');
      assert.equal(bad.status, 401);
    }
    const locked = await attacker.login('customer@homedecor.local', 'CustomerRC#2026!');
    assert.equal(locked.status, 423);
    assert.equal(locked.data.code, 'ACCOUNT_LOCKED');

    // Rate limit HTTP 429 enforcement on auth endpoint
    let hit429 = false;
    for (let i = 0; i < 20; i += 1) {
      const r = await attacker.login('nobody@example.com', 'WrongPassword1!');
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, 'Auth rate limiter must return HTTP 429');
  } finally {
    await srv.stop();
  }
});

test('Integration 03.2: Catalog Vietnamese search + LIKE escape, 6 Combos + shared SKU, ODG-06 0/47, Cart clamping, Combo add/dissolve/LIFO, Reversible Guest Cart Merge', async () => {
  const srv = await startTestRuntime();
  try {
    const client = new CookieClient(srv.baseUrl);

    // Vietnamese diacritic-insensitive search ("ban tra" matches "Bàn Trà")
    const s1 = await client.request('/api/v1/products?q=ban%20tra');
    assert.equal(s1.status, 200);
    assert.ok(s1.data.items.length >= 1);
    assert.equal(s1.data.appliedFilters.escapedLikePattern, '%ban tra%');

    // SQL LIKE wildcard characters `%` and `_` safely escaped
    const s2 = await client.request('/api/v1/products?q=100%25_test');
    assert.equal(s2.status, 200);
    assert.equal(s2.data.appliedFilters.escapedLikePattern, '%100\\%\\_test%');

    // 6 Curated combos + shared SKU transparency
    const combosRes = await client.request('/api/v1/combos');
    assert.equal(combosRes.status, 200);
    assert.equal(combosRes.data.combos.length, 6);
    assert.ok(combosRes.data.sharedSkuTransparency.sharedSkus.length >= 1);

    // ODG-06 asset readiness honest 0/47 report
    const assetRes = await client.request('/api/v1/assets/readiness');
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.data.mandatoryCoreSlots, 47);
    assert.equal(assetRes.data.commercialReadyCount, 0);
    assert.equal(assetRes.data.commercialGatePassed, false);

    // Guest cart disabled by default (pending PO-PROD-03)
    await client.initSession();
    const guestDisabled = await client.request('/api/v1/cart/guest-items', {
      method: 'POST',
      body: { productId: 'p-01', quantity: 1 },
    });
    assert.equal(guestDisabled.status, 403);
    assert.equal(guestDisabled.data.code, 'GUEST_CART_DISABLED_PENDING_PO');

    // Login as seeded customer
    const loginRes = await client.login('customer@homedecor.local', 'CustomerRC#2026!');
    assert.equal(loginRes.status, 200);

    // Add retail item beyond stock -> clamped to stock ceiling
    const p01 = (await client.request('/api/v1/products/p-01')).data.product;
    const addClamp = await client.request('/api/v1/cart/items', {
      method: 'POST',
      body: { productId: 'p-01', quantity: 99 },
    });
    assert.equal(addClamp.status, 200);
    assert.equal(addClamp.data.clamped.hasClamped, true);
    assert.equal(addClamp.data.clamped.finalQty, p01.stockQuantity);

    // Decrease quantity back to 1
    const cartItemId = addClamp.data.cart.items[0].cartItemId;
    const upd1 = await client.request(`/api/v1/cart/items/${cartItemId}`, {
      method: 'PATCH',
      body: { mode: 'update', quantity: 1 },
    });
    assert.equal(upd1.status, 200);
    assert.equal(upd1.data.cart.totalUnits, 1);

    // Add two instances of COMBO-01 -> distinct comboInstanceId & pro-rata discount applied
    const c1 = await client.request('/api/v1/cart/combos', { method: 'POST', body: { comboId: 'COMBO-01' } });
    assert.equal(c1.status, 200);
    const c2 = await client.request('/api/v1/cart/combos', { method: 'POST', body: { comboId: 'COMBO-01' } });
    assert.equal(c2.status, 200);
    assert.notEqual(c1.data.comboInstanceId, c2.data.comboInstanceId);
    assert.equal(c2.data.cart.comboInstances.length, 2);

    // LIFO remove removes newest combo instance (c2) first while preserving c1
    const lifo = await client.request('/api/v1/cart/combos/remove-lifo', {
      method: 'POST',
      body: { comboId: 'COMBO-01' },
    });
    assert.equal(lifo.status, 200);
    assert.equal(lifo.data.removedComboInstanceId, c2.data.comboInstanceId);
    assert.equal(lifo.data.cart.comboInstances.length, 1);

    // Removing a single line inside remaining combo instance dissolves combo into standalone retail lines
    const comboLine = lifo.data.cart.items.find((i) => i.comboInstanceId === c1.data.comboInstanceId);
    assert.ok(comboLine);
    const dissolve = await client.request(`/api/v1/cart/items/${comboLine.cartItemId}`, { method: 'DELETE' });
    assert.equal(dissolve.status, 200);
    assert.equal(dissolve.data.dissolvedComboInstanceId, c1.data.comboInstanceId);
    assert.equal(dissolve.data.cart.comboInstances.length, 0);
    assert.equal(dissolve.data.cart.discountVnd, '0');
  } finally {
    await srv.stop();
  }
});

test('Integration 03.3: Reversible Guest Cart Merge flag works when FEATURE_GUEST_CART_MERGE=true', async () => {
  const srv = await startTestRuntime({ FEATURE_GUEST_CART_MERGE: 'true' });
  try {
    const client = new CookieClient(srv.baseUrl);
    await client.initSession();

    const gAdd = await client.request('/api/v1/cart/guest-items', {
      method: 'POST',
      body: { productId: 'p-02', quantity: 2 },
    });
    assert.equal(gAdd.status, 200);

    const loginRes = await client.login('customer@homedecor.local', 'CustomerRC#2026!');
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.data.guestCartMerge.mergedCount, 1);

    const cartRes = await client.request('/api/v1/cart');
    assert.equal(cartRes.data.cart.totalUnits, 2);
    assert.equal(cartRes.data.cart.items[0].productId, 'p-02');
  } finally {
    await srv.stop();
  }
});

test('Integration 03.4: COD & PayOS Checkout, Idempotency replay/409 conflict, State Machine T1..T8 + T9 lock, 15m TTL expiration, IDOR 403', async () => {
  const srv = await startTestRuntime();
  try {
    const cust = new CookieClient(srv.baseUrl);
    const admin = new CookieClient(srv.baseUrl);
    const otherCust = new CookieClient(srv.baseUrl);

    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');
    await otherCust.initSession();
    await otherCust.request('/api/v1/auth/register', {
      method: 'POST',
      body: {
        email: 'other.cust@example.vn',
        password: 'OtherPassword#2026',
        fullName: 'Khách Hàng Khác',
        privacyNoticeAccepted: true,
      },
    });

    const p03Before = (await cust.request('/api/v1/products/p-03')).data.product.stockQuantity;
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-03', quantity: 2 } });

    const shippingPayload = {
      paymentMethod: 'COD',
      recipientName: 'Nguyễn Minh Anh',
      phone: '0912345678',
      address: '123 Lê Lợi, Quận 1',
      province: 'TP. Hồ Chí Minh',
    };

    // 1. Checkout creates order (201) and deducts stock
    const chk1 = await cust.request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-key-cod-0001' },
      body: shippingPayload,
    });
    assert.equal(chk1.status, 201);
    assert.equal(chk1.data.replayed, false);
    assert.equal(chk1.data.order.status, 'PENDING');
    const orderId = chk1.data.order.id;

    const p03After = (await cust.request('/api/v1/products/p-03')).data.product.stockQuantity;
    assert.equal(p03After, p03Before - 2);

    // 2. Identical Idempotency-Key + same payload replays safely (200) without double deduction
    const chkReplay = await cust.request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-key-cod-0001' },
      body: shippingPayload,
    });
    assert.equal(chkReplay.status, 200);
    assert.equal(chkReplay.data.replayed, true);
    assert.equal(chkReplay.data.order.id, orderId);
    assert.equal((await cust.request('/api/v1/products/p-03')).data.product.stockQuantity, p03Before - 2);

    // 3. Same Idempotency-Key with DIFFERENT payload rejected 409
    const chkConflict = await cust.request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-key-cod-0001' },
      body: { ...shippingPayload, address: '999 Nguyễn Huệ, Quận 1' },
    });
    assert.equal(chkConflict.status, 409);
    assert.equal(chkConflict.data.code, 'IDEMPOTENCY_KEY_CONFLICT');

    // 4. Cross-user IDOR blocked 403
    const idorRead = await otherCust.request(`/api/v1/orders/${orderId}`);
    assert.equal(idorRead.status, 403);

    // 5. COD T2 requires trackingCode (400 if missing, 200 if provided)
    const noTrack = await admin.request(`/api/v1/admin/orders/${orderId}/transition`, {
      method: 'POST',
      body: { toStatus: 'SHIPPING' },
    });
    assert.equal(noTrack.status, 400);
    assert.equal(noTrack.data.code, 'TRACKING_CODE_REQUIRED');

    const toShip = await admin.request(`/api/v1/admin/orders/${orderId}/transition`, {
      method: 'POST',
      body: { toStatus: 'SHIPPING', trackingCode: 'VN-COD-8899' },
    });
    assert.equal(toShip.status, 200);
    assert.equal(toShip.data.order.status, 'SHIPPING');

    // 6. COD T6 SHIPPING -> COMPLETED sets payment.status = PAID
    const toComplete = await admin.request(`/api/v1/admin/orders/${orderId}/transition`, {
      method: 'POST',
      body: { toStatus: 'COMPLETED' },
    });
    assert.equal(toComplete.status, 200);
    assert.equal(toComplete.data.order.status, 'COMPLETED');
    assert.equal(toComplete.data.payment.status, 'PAID');

    // 7. T9 COMPLETED -> REFUNDED hard-locked 409
    const t9Blocked = await admin.request(`/api/v1/admin/orders/${orderId}/transition`, {
      method: 'POST',
      body: { toStatus: 'REFUNDED' },
    });
    assert.equal(t9Blocked.status, 409);
    assert.equal(t9Blocked.data.code, 'TRANSITION_9_UNRESOLVED_PHASE1');

    // 8. PayOS 15m TTL expiration -> T3 CANCELLED with CRON_TIMEOUT_15M & atomic stock restore
    const p04Before = (await cust.request('/api/v1/products/p-04')).data.product.stockQuantity;
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-04', quantity: 1 } });
    const payosOrder = await cust.request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'idem-key-payos-ttl-01' },
      body: { ...shippingPayload, paymentMethod: 'PAYOS' },
    });
    assert.equal(payosOrder.status, 201);
    assert.ok(payosOrder.data.order.expiresAt);
    assert.equal((await cust.request('/api/v1/products/p-04')).data.product.stockQuantity, p04Before - 1);

    const expRes = await admin.request('/api/v1/admin/orders/expire-payos', {
      method: 'POST',
      body: { simulateNowMs: Date.now() + 20 * 60 * 1000 },
    });
    assert.equal(expRes.status, 200);
    assert.equal(expRes.data.expiredCount, 1);

    const expiredOrder = (await cust.request(`/api/v1/orders/${payosOrder.data.order.id}`)).data;
    assert.equal(expiredOrder.order.status, 'CANCELLED');
    assert.equal(expiredOrder.order.cancellationReason, 'CRON_TIMEOUT_15M');
    assert.equal((await cust.request('/api/v1/products/p-04')).data.product.stockQuantity, p04Before);

    // 9. CANCELLED -> PAID hard-locked 409
    const revBlocked = await admin.request(`/api/v1/admin/orders/${payosOrder.data.order.id}/transition`, {
      method: 'POST',
      body: { toStatus: 'PAID' },
    });
    assert.equal(revBlocked.status, 409);
    assert.equal(revBlocked.data.code, 'PROPOSED_TRANSITION_NOT_APPROVED');
  } finally {
    await srv.stop();
  }
});

test('Integration 03.5: All SSR EJS storefront, Studio 2.5D, auth, checkout, and Admin HTML views render HTTP 200 with strict CSP compliance (zero inline script/style/onclick)', async () => {
  const srv = await startTestRuntime();
  try {
    const cust = new CookieClient(srv.baseUrl);
    const admin = new CookieClient(srv.baseUrl);

    const assertCleanHtml = (res, routeLabel) => {
      assert.equal(res.status, 200, `${routeLabel} expected HTTP 200, got ${res.status}`);
      assert.ok(res.text.includes('<!DOCTYPE html>'), `${routeLabel} missing DOCTYPE`);
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(res.text), `${routeLabel} contains forbidden inline <script>`);
      assert.ok(!/\sonclick\s*=/i.test(res.text), `${routeLabel} contains forbidden inline onclick=`);
      assert.ok(!/\sstyle\s*=/i.test(res.text), `${routeLabel} contains forbidden inline style=`);
    };

    const htmlHeaders = { Accept: 'text/html' };

    for (const pubPath of ['/', '/catalog', '/products/p-01', '/combos', '/studio', '/auth/login', '/auth/register']) {
      assertCleanHtml(await cust.request(pubPath, { headers: htmlHeaders }), pubPath);
    }

    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } });

    for (const authPath of ['/cart', '/checkout', '/orders']) {
      assertCleanHtml(await cust.request(authPath, { headers: htmlHeaders }), authPath);
    }

    // Create an order to render /orders/:id
    const ord = (
      await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-ssr-order-check-01' },
        body: {
          paymentMethod: 'COD',
          recipientName: 'Nguyễn Minh Anh',
          phone: '0912345678',
          address: '45 Nguyễn Huệ',
          province: 'TP. Hồ Chí Minh',
        },
      })
    ).data.order;
    assertCleanHtml(await cust.request(`/orders/${ord.id}`, { headers: htmlHeaders }), '/orders/:id');

    // Render /admin as ADMIN
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');
    assertCleanHtml(await admin.request('/admin', { headers: htmlHeaders }), '/admin');

    // Render 404 error.ejs cleanly
    const notFound = await cust.request('/non-existent-page-xyz', { headers: htmlHeaders });
    assert.equal(notFound.status, 404);
    assert.ok(notFound.text.includes('HTTP 404'));
    assert.ok(!/\sstyle\s*=/i.test(notFound.text));
  } finally {
    await srv.stop();
  }
});
