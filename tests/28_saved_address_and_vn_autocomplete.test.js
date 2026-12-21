'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createRuntime } = require('../src/server');
const { createMemoryStoreRepository } = require('../src/repositories/memoryStoreRepository');
const { createAuthService } = require('../src/services/authService');
const { createStreetSuggestAdapter } = require('../src/infra/streetSuggestAdapter');

function assertCspClean(html, label) {
  assert.ok(!/<script(?![^>]*src=)/i.test(html), `${label} must not contain inline scripts`);
  assert.ok(!/\sstyle\s*=/i.test(html), `${label} must not contain inline styles`);
  assert.ok(!/\bon(?:click|input|change|submit)=/i.test(html), `${label} must not contain inline handlers`);
}

function getCookie(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return raw.map((c) => c.split(';')[0]).join('; ');
}

function getCsrf(html) {
  const m = html.match(/name="csrf-token"\s+content="([^"]+)"/);
  return m ? m[1] : '';
}

describe('Suite 28: Zero-DDL Saved Address Book & Self-Hosted Vietnam 3-Tier Autocomplete', () => {
  it('28.1 authService saves/loads default address in audit_logs and includes it in DSAR export', async () => {
    const repo = createMemoryStoreRepository({ seedDefaultAccounts: true });
    const auth = createAuthService({ repository: repo });
    const user = await repo.findUserByEmail('customer@homedecor.local');

    assert.equal(await auth.getDefaultAddress(user.id), null);

    const saved = await auth.saveDefaultAddress(user.id, {
      province: 'TP. Hồ Chí Minh',
      district: 'Quận 1',
      ward: 'Phường Bến Nghé',
      street: '123 Đường Lê Lợi',
      note: 'Giao giờ hành chính',
    });
    assert.equal(saved.fullAddress, '123 Đường Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh');

    const loaded = await auth.getDefaultAddress(user.id);
    assert.equal(loaded.province, 'TP. Hồ Chí Minh');
    assert.equal(loaded.district, 'Quận 1');
    assert.equal(loaded.ward, 'Phường Bến Nghé');
    assert.equal(loaded.note, 'Giao giờ hành chính');

    const dsar = await auth.exportPersonalData(user.id);
    assert.equal(dsar.defaultAddress.fullLine, '123 Đường Lê Lợi, Phường Bến Nghé, Quận 1');
  });

  it('28.2 /tai-khoan & /checkout save, auto-prefill default address, serve self-hosted vnAddressData.js & pass strict CSP', async () => {
    const rt = createRuntime({
      env: { NODE_ENV: 'test', PORT: '0', HOST: '127.0.0.1', STORAGE_DRIVER: 'memory', RATE_LIMIT_ENABLED: 'false' },
    });
    const started = await rt.start();
    try {
      const loginPage = await fetch(`${started.baseUrl}/dang-nhap`);
      let cookie = getCookie(loginPage);
      let csrf = getCsrf(await loginPage.text());

      const loginRes = await fetch(`${started.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: JSON.stringify({ email: 'customer@homedecor.local', password: 'CustomerRC#2026!' }),
      });
      assert.equal(loginRes.status, 200);
      cookie = getCookie(loginRes);
      const loginJson = await loginRes.json();
      csrf = loginJson.csrfToken;

      const saveRes = await fetch(`${started.baseUrl}/api/v1/auth/address`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: JSON.stringify({
          province: 'Đà Nẵng',
          district: 'Quận Hải Châu',
          ward: 'Phường Thạch Thang',
          street: '45 Bạch Đằng',
          note: 'Gọi trước 15p',
        }),
      });
      assert.equal(saveRes.status, 200);
      const saveJson = await saveRes.json();
      assert.equal(saveJson.defaultAddress.province, 'Đà Nẵng');

      const accRes = await fetch(`${started.baseUrl}/tai-khoan`, { headers: { cookie } });
      assert.equal(accRes.status, 200);
      const accHtml = await accRes.text();
      assert.ok(accHtml.includes('id="account-address-form"'));
      assert.ok(accHtml.includes('45 Bạch Đằng'));
      assert.ok(accHtml.includes('Quận Hải Châu'));
      assert.ok(accHtml.includes('/js/vnAddressData.js'));
      assertCspClean(accHtml, '/tai-khoan');

      // Add 1 item to cart so /checkout renders
      await fetch(`${started.baseUrl}/api/v1/cart/items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: JSON.stringify({ productId: 'p-19', quantity: 1 }),
      });
      const chkRes = await fetch(`${started.baseUrl}/checkout`, { headers: { cookie } });
      assert.equal(chkRes.status, 200);
      const chkHtml = await chkRes.text();
      assert.ok(chkHtml.includes('data-vn-address-form="1"'));
      assert.ok(chkHtml.includes('Dùng địa chỉ đã lưu'));
      assert.ok(chkHtml.includes('45 Bạch Đằng'));
      assert.ok(chkHtml.includes('Đà Nẵng'));
      assert.ok(chkHtml.includes('/js/vnAddressData.js'));
      assertCspClean(chkHtml, '/checkout');

      const jsRes = await fetch(`${started.baseUrl}/js/vnAddressData.js`);
      assert.equal(jsRes.status, 200);
      const jsText = await jsRes.text();
      assert.ok(jsText.includes('TP. Hồ Chí Minh') && jsText.includes('Hà Nội') && jsText.includes('Đà Nẵng'));
    } finally {
      await rt.shutdown('TEST_DONE');
    }
  });

  it('28.3 Full Vietnam static JSON datasets (63 provinces 3-tier & 34 merged 2-tier) & streetSuggestAdapter proxy work cleanly', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'js', 'vnAddressData.js'), 'utf8');
    assert.ok(!/https?:\/\//i.test(src), 'vnAddressData.js must be strictly self-hosted');

    const v63 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'data', 'vn-admin-63.json'), 'utf8'));
    const v34 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'data', 'vn-admin-34.json'), 'utf8'));
    assert.equal(v63.length, 63);
    assert.equal(v34.length, 34);
    const totalDistricts = v63.reduce((acc, p) => acc + p[1].length, 0);
    const totalWards63 = v63.reduce((acc, p) => acc + p[1].reduce((a2, d) => a2 + d[1].length, 0), 0);
    const totalWards34 = v34.reduce((acc, p) => acc + p[1].length, 0);
    assert.ok(totalDistricts >= 690, `expected >= 690 districts, got ${totalDistricts}`);
    assert.ok(totalWards63 >= 10000, `expected >= 10000 wards (63), got ${totalWards63}`);
    assert.ok(totalWards34 >= 3300, `expected >= 3300 wards (34), got ${totalWards34}`);

    // Street suggest proxy adapter (mocked Nominatim, cache hit + graceful outage fallback)
    let fetchCalls = 0;
    const adapter = createStreetSuggestAdapter({
      fetchImpl: async () => {
        fetchCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              display_name: '123, Đường Lê Lợi, Phường Bến Thành, Quận 1, Thành phố Hồ Chí Minh, Việt Nam',
              address: { house_number: '123', road: 'Đường Lê Lợi', suburb: 'Phường Bến Thành', city_district: 'Quận 1', city: 'Thành phố Hồ Chí Minh' },
            },
          ],
        };
      },
    });
    const r1 = await adapter.suggestStreets({ q: '123 Le Loi', province: 'TP. Hồ Chí Minh' });
    assert.equal(r1.suggestions.length, 1);
    assert.equal(r1.suggestions[0].street, '123 Đường Lê Lợi');
    assert.equal(r1.suggestions[0].province, 'TP. Hồ Chí Minh');
    assert.equal(r1.cached, false);
    const r2 = await adapter.suggestStreets({ q: '123 Le Loi', province: 'TP. Hồ Chí Minh' });
    assert.equal(r2.cached, true);
    assert.equal(fetchCalls, 1);

    // Graceful failure returns empty array instead of throwing
    const broken = createStreetSuggestAdapter({ fetchImpl: async () => ({ ok: false, status: 429 }) });
    const rFail = await broken.suggestStreets({ q: 'Nguyen Hue' });
    assert.deepEqual(rFail.suggestions, []);
    assert.equal(rFail.unavailable, true);
  });
});
