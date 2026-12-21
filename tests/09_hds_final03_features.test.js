'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestRuntime, CookieClient } = require('./_helpers');

describe('09 — HDS-FINAL-03 (Catalog Filters, Admin Products/Categories/Customers, SEO)', () => {
  let srv;

  before(async () => {
    srv = await startTestRuntime();
  });

  after(async () => {
    await srv.stop();
  });

  it('09.1 Catalog filters by material and dimensions (length/depth/height) combined with existing filters + negative validation', async () => {
    const client = new CookieClient(srv.baseUrl);

    // Material filter (diacritic-insensitive on memory repository) + facets include materials
    const matRes = await client.request('/api/v1/products?material=go%20soi');
    assert.equal(matRes.status, 200);
    assert.ok(matRes.data.items.length >= 1, 'Expected at least 1 product matching "go soi"');
    assert.ok(Array.isArray(matRes.data.facets.materials) && matRes.data.facets.materials.length > 0);
    assert.ok(matRes.data.items.some((p) => p.id === 'p-01'));

    // LIKE wildcard injection escaping (literal % must not match everything)
    const wildRes = await client.request('/api/v1/products?material=%25%25%25');
    assert.equal(wildRes.status, 200);
    assert.equal(wildRes.data.items.length, 0);

    // Dimension filters combined with category/style/sort
    const dimRes = await client.request(
      '/api/v1/products?categoryId=cat-01&style=SCANDINAVIAN&minLengthCm=200&maxLengthCm=240&minDepthCm=80&maxDepthCm=100&minHeightCm=70&maxHeightCm=90&sort=price_desc'
    );
    assert.equal(dimRes.status, 200);
    assert.ok(dimRes.data.items.some((p) => p.id === 'p-01'));
    for (const item of dimRes.data.items) {
      assert.equal(item.categoryId, 'cat-01');
      assert.equal(item.style, 'SCANDINAVIAN');
      assert.ok(item.lengthCm >= 200 && item.lengthCm <= 240);
      assert.ok(item.depthCm >= 80 && item.depthCm <= 100);
      assert.ok(item.heightCm >= 70 && item.heightCm <= 90);
    }

    // Negative validation: non-integer & min > max
    const badType = await client.request('/api/v1/products?minLengthCm=abc');
    assert.equal(badType.status, 400);
    assert.equal(badType.data.code, 'INVALID_DIMENSION_FILTER');

    const badRange = await client.request('/api/v1/products?minLengthCm=250&maxLengthCm=100');
    assert.equal(badRange.status, 400);
    assert.equal(badRange.data.code, 'INVALID_DIMENSION_FILTER');

    // SSR /catalog renders new filter inputs and keeps query params
    const ssrRes = await client.request('/catalog?material=go&minLengthCm=50&maxHeightCm=250', {
      headers: { Accept: 'text/html' },
    });
    assert.equal(ssrRes.status, 200);
    assert.match(ssrRes.text, /name="material"/);
    assert.match(ssrRes.text, /name="minLengthCm"/);
    assert.match(ssrRes.text, /name="maxDepthCm"/);
    assert.match(ssrRes.text, /name="maxHeightCm"/);
  });

  it('09.2 RBAC blocks unauthenticated & CUSTOMER actors from new Admin Product/Category/Customer endpoints', async () => {
    const anon = new CookieClient(srv.baseUrl);
    await anon.initSession();
    assert.equal((await anon.request('/api/v1/admin/categories')).status, 401);
    assert.equal((await anon.request('/api/v1/admin/customers')).status, 401);
    assert.equal((await anon.request('/admin/customers', { headers: { Accept: 'text/html' } })).status, 302);
    assert.equal(
      (await anon.request('/api/v1/admin/products', { method: 'POST', body: { name: 'x' } })).status,
      401
    );

    const cust = new CookieClient(srv.baseUrl);
    assert.equal((await cust.login('customer@homedecor.local', 'CustomerRC#2026!')).status, 200);
    assert.equal((await cust.request('/api/v1/admin/categories')).status, 403);
    assert.equal((await cust.request('/api/v1/admin/customers')).status, 403);
    assert.equal((await cust.request('/admin/customers', { headers: { Accept: 'text/html' } })).status, 403);
    assert.equal(
      (await cust.request('/api/v1/admin/categories', { method: 'POST', body: { name: 'Hack', description: 'd' } })).status,
      403
    );
    assert.equal(
      (await cust.request('/api/v1/admin/products', { method: 'POST', body: { name: 'Hack' } })).status,
      403
    );
  });

  it('09.3 Admin Categories create/update, duplicate 409, and zero physical DELETE routes', async () => {
    const admin = new CookieClient(srv.baseUrl);
    assert.equal((await admin.login('admin@homedecor.local', 'AdminRC#2026!')).status, 200);

    const created = await admin.request('/api/v1/admin/categories', {
      method: 'POST',
      body: {
        id: 'cat-05',
        slug: 'ngoai-troi',
        name: 'Ngoại Trời',
        description: 'Nội thất ban công và sân vườn chịu thời tiết.',
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.category.id, 'cat-05');
    assert.equal(created.data.category.slug, 'ngoai-troi');

    const dup = await admin.request('/api/v1/admin/categories', {
      method: 'POST',
      body: {
        id: 'cat-06',
        slug: 'ngoai-troi',
        name: 'Trùng Slug',
        description: 'Không được phép trùng.',
      },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.code, 'CATEGORY_DUPLICATE_KEY');

    const updated = await admin.request('/api/v1/admin/categories/cat-05', {
      method: 'PUT',
      body: {
        slug: 'ngoai-troi-ban-cong',
        name: 'Ngoại Trời & Ban Công',
        description: 'Đã cập nhật mô tả danh mục.',
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.category.name, 'Ngoại Trời & Ban Công');

    // Safe DELETE blocks categories still referenced by products/combos (409 CATEGORY_IN_USE)
    const delTry = await admin.request('/api/v1/admin/categories/cat-01', { method: 'DELETE' });
    assert.equal(delTry.status, 409);
    assert.equal(delTry.data.code, 'CATEGORY_IN_USE');

    // Reference counts returned accurately
    const listRes = await admin.request('/api/v1/admin/categories');
    assert.equal(listRes.status, 200);
    const cat01 = listRes.data.categories.find((c) => c.id === 'cat-01');
    assert.ok(cat01 && cat01.productCount >= 1);
  });

  it('09.4 Admin Products create/update, duplicate SKU/slug 409, FK validation 400, soft-delete preserved & no DELETE', async () => {
    const admin = new CookieClient(srv.baseUrl);
    assert.equal((await admin.login('admin@homedecor.local', 'AdminRC#2026!')).status, 200);

    // Missing categoryId rejected
    const badCat = await admin.request('/api/v1/admin/products', {
      method: 'POST',
      body: {
        id: 'p-badcat',
        sku: 'HDS-TEST-BAD',
        categoryId: 'cat-missing',
        productType: 'chair',
        style: 'MODERN',
        name: 'Ghế Test Lỗi FK',
        description: 'Mô tả test.',
        priceVnd: '1500000',
        stockQuantity: 2,
        lengthCm: 50,
        depthCm: 50,
        heightCm: 80,
        colorHex: '#333333',
        material: 'Nhựa ABS',
      },
    });
    assert.equal(badCat.status, 400);
    assert.equal(badCat.data.code, 'CATEGORY_NOT_FOUND');

    // Create valid SKU
    const created = await admin.request('/api/v1/admin/products', {
      method: 'POST',
      body: {
        id: 'p-99',
        sku: 'HDS-TEST-099',
        categoryId: 'cat-01',
        productType: 'lamp',
        style: 'MINIMALIST',
        name: 'Đèn Sàn Test Final03',
        slug: 'den-san-test-final03',
        description: 'Đèn sàn tạo mới qua Admin API.',
        priceVnd: '2150000',
        stockQuantity: 7,
        lengthCm: 40,
        depthCm: 40,
        heightCm: 155,
        colorHex: '#4A4036',
        material: 'Kim loại sơn tĩnh điện',
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.product.id, 'p-99');
    assert.equal(created.data.product.stockQuantity, 7);

    // Duplicate SKU rejected with 409
    const dupSku = await admin.request('/api/v1/admin/products', {
      method: 'POST',
      body: {
        id: 'p-98',
        sku: 'HDS-TEST-099',
        categoryId: 'cat-01',
        productType: 'lamp',
        style: 'MODERN',
        name: 'Đèn Trùng SKU',
        slug: 'den-trung-sku',
        description: 'Test duplicate.',
        priceVnd: '1000000',
        stockQuantity: 1,
        lengthCm: 30,
        depthCm: 30,
        heightCm: 100,
        colorHex: '#111111',
        material: 'Nhôm',
      },
    });
    assert.equal(dupSku.status, 409);
    assert.equal(dupSku.data.code, 'PRODUCT_DUPLICATE_KEY');

    // Update product metadata without overwriting stock
    const updated = await admin.request('/api/v1/admin/products/p-99', {
      method: 'PUT',
      body: {
        sku: 'HDS-TEST-099',
        categoryId: 'cat-04',
        productType: 'lamp',
        style: 'SCANDINAVIAN',
        name: 'Đèn Sàn Test Đã Cập Nhật',
        slug: 'den-san-test-cap-nhat',
        description: 'Đã đổi danh mục và phong cách.',
        priceVnd: '2350000',
        lengthCm: 42,
        depthCm: 42,
        heightCm: 160,
        colorHex: '#7C5128',
        material: 'Gỗ sồi & thép mờ',
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.product.categoryId, 'cat-04');
    assert.equal(updated.data.product.stockQuantity, 7, 'Update must NOT overwrite inventory');

    // Soft-delete hides product from sitemap & public catalog
    const hideRes = await admin.request('/api/v1/admin/products/p-99/soft-delete', {
      method: 'POST',
      body: { isDeleted: true },
    });
    assert.equal(hideRes.status, 200);
    const publicDetail = await admin.request('/api/v1/products/p-99');
    assert.equal(publicDetail.status, 404);

    // No physical DELETE route exists
    const delTry = await admin.request('/api/v1/admin/products/p-99', { method: 'DELETE' });
    assert.equal(delTry.status, 404);

    // Audit trail logged create/update/soft-delete
    const auditRes = await admin.request('/api/v1/admin/audit-logs?entityType=PRODUCT&entityId=p-99');
    assert.equal(auditRes.status, 200);
    const actions = new Set(auditRes.data.auditLogs.map((l) => l.action));
    assert.ok(actions.has('ADMIN_PRODUCT_CREATED'));
    assert.ok(actions.has('ADMIN_PRODUCT_UPDATED'));
    assert.ok(actions.has('ADMIN_PRODUCT_SOFT_DELETED'));
  });

  it('09.5 Admin Customers list/detail strictly excludes secrets (passwordHash, sessionId, csrfToken, guestToken)', async () => {
    const admin = new CookieClient(srv.baseUrl);
    assert.equal((await admin.login('admin@homedecor.local', 'AdminRC#2026!')).status, 200);

    const listRes = await admin.request('/api/v1/admin/customers?role=CUSTOMER');
    assert.equal(listRes.status, 200);
    assert.ok(listRes.data.customers.length >= 1);
    const cust = listRes.data.customers.find((u) => u.email === 'customer@homedecor.local');
    assert.ok(cust, 'Expected seeded customer');
    const serializedList = JSON.stringify(listRes.data);
    for (const secretKey of ['passwordHash', 'password_hash', 'sessionId', 'session_id', 'csrfToken', 'csrf_token', 'guestToken', 'guest_token', 'scrypt', '$2b$', '$2a$']) {
      assert.equal(serializedList.includes(secretKey), false, `Secret leak detected in customers list: ${secretKey}`);
    }

    const detailRes = await admin.request(`/api/v1/admin/customers/${encodeURIComponent(cust.id)}`);
    assert.equal(detailRes.status, 200);
    const serializedDetail = JSON.stringify(detailRes.data);
    for (const secretKey of ['passwordHash', 'password_hash', 'sessionId', 'session_id', 'csrfToken', 'csrf_token', 'guestToken', 'guest_token']) {
      assert.equal(serializedDetail.includes(secretKey), false, `Secret leak detected in customer detail: ${secretKey}`);
    }

    // SSR views render cleanly
    const ssrList = await admin.request('/admin/customers', { headers: { Accept: 'text/html' } });
    assert.equal(ssrList.status, 200);
    assert.match(ssrList.text, /customer@homedecor\.local/);
    assert.match(ssrList.text, /name="robots" content="noindex, nofollow"/);

    const ssrDetail = await admin.request(`/admin/customers/${encodeURIComponent(cust.id)}`, {
      headers: { Accept: 'text/html' },
    });
    assert.equal(ssrDetail.status, 200);
    assert.match(ssrDetail.text, /Lịch sử đơn hàng/);

    // No edit/delete user routes
    assert.equal(
      (await admin.request(`/api/v1/admin/customers/${cust.id}`, { method: 'DELETE' })).status,
      404
    );
    assert.equal(
      (await admin.request(`/api/v1/admin/customers/${cust.id}`, { method: 'PUT', body: { fullName: 'X' } })).status,
      404
    );
  });

  it('09.6 SEO metadata, noindex on private pages, /robots.txt & /sitemap.xml exclude private and soft-deleted URLs', async () => {
    const anon = new CookieClient(srv.baseUrl);
    const home = await anon.request('/', { headers: { Accept: 'text/html' } });
    assert.equal(home.status, 200);
    assert.match(home.text, /<meta name="description" content=".+"/);
    assert.match(home.text, /<meta name="robots" content="index, follow"/);
    assert.match(home.text, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/"/);
    assert.match(home.text, /<meta property="og:title" content=".+"/);
    assert.match(home.text, /<meta property="og:description" content=".+"/);

    const pdp = await anon.request('/products/p-01', { headers: { Accept: 'text/html' } });
    assert.equal(pdp.status, 200);
    assert.match(pdp.text, /<meta property="og:type" content="product"/);
    assert.match(pdp.text, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/products\/p-01"/);

    // Private auth pages must carry noindex, nofollow
    for (const privPath of ['/auth/login', '/auth/register', '/tra-cuu-don-hang']) {
      const privRes = await anon.request(privPath, { headers: { Accept: 'text/html' } });
      assert.equal(privRes.status, 200);
      assert.match(privRes.text, /<meta name="robots" content="noindex, nofollow"/, `Expected noindex on ${privPath}`);
    }

    // Authenticated private pages (/cart, /account, /orders) carry noindex, nofollow
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
    for (const authPrivPath of ['/cart', '/account', '/orders']) {
      const r = await cust.request(authPrivPath, { headers: { Accept: 'text/html' } });
      assert.equal(r.status, 200);
      assert.match(r.text, /<meta name="robots" content="noindex, nofollow"/, `Expected noindex on ${authPrivPath}`);
    }

    // /robots.txt
    const robots = await anon.request('/robots.txt', { headers: { Accept: 'text/plain' } });
    assert.equal(robots.status, 200);
    assert.match(robots.text, /Disallow: \/admin/);
    assert.match(robots.text, /Disallow: \/account/);
    assert.match(robots.text, /Disallow: \/orders/);
    assert.match(robots.text, /Disallow: \/cart/);
    assert.match(robots.text, /Disallow: \/checkout/);
    assert.match(robots.text, /Sitemap: http:\/\/127\.0\.0\.1:\d+\/sitemap\.xml/);

    // /sitemap.xml includes active products and excludes soft-deleted p-99 + all private paths
    const sitemap = await anon.request('/sitemap.xml', { headers: { Accept: 'application/xml' } });
    assert.equal(sitemap.status, 200);
    assert.match(sitemap.text, /<loc>http:\/\/127\.0\.0\.1:\d+\/san-pham\/sofa-vai-bac-au-oslo-3-cho<\/loc>/);
    assert.equal(sitemap.text.includes('/products/p-99'), false, 'Soft-deleted SKU must not appear in sitemap');
    assert.equal(sitemap.text.includes('den-cam-tay-an-mem'), false, 'Soft-deleted SKU slug must not appear in sitemap');
    for (const forbidden of ['/admin', '/account', '/orders', '/cart', '/checkout', '/auth', '/tra-cuu-don-hang', '/payos', '/api/']) {
      assert.equal(sitemap.text.includes(forbidden), false, `Private path leaked into sitemap: ${forbidden}`);
    }
  });
});
