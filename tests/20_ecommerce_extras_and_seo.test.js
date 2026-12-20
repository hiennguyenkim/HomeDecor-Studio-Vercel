'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { startTestRuntime, CookieClient } = require('./_helpers');
const {
  calculateShippingFeeVnd,
  evaluateCouponApplication,
  DEFAULT_DEMO_COUPONS,
  computeReviewStats,
} = require('../src/domain/couponAndShipping');

describe('20 — E-Commerce Extras (Vouchers, Reviews, Shipping Zones), SEO Slug/OG & Strict CSP', () => {
  it('20.1 Pure domain shipping zones & coupon BigInt calculations', () => {
    // Inner city free
    assert.equal(calculateShippingFeeVnd('TP. Hồ Chí Minh', '3000000').shippingFeeVnd, '0');
    assert.equal(calculateShippingFeeVnd('Ha Noi', '2000000').shippingFeeVnd, '0');
    // Tier 2 near province
    assert.equal(calculateShippingFeeVnd('Bình Dương', '5000000').shippingFeeVnd, '150000');
    assert.equal(calculateShippingFeeVnd('Bình Dương', '15000000').shippingFeeVnd, '0');
    // Tier 3 nationwide
    assert.equal(calculateShippingFeeVnd('Đà Nẵng', '5000000').shippingFeeVnd, '250000');
    assert.equal(calculateShippingFeeVnd('Đà Nẵng', '20000000').shippingFeeVnd, '0');

    // Coupon FIXED_VND / PERCENT / FREE_SHIPPING
    const chao = DEFAULT_DEMO_COUPONS.find((c) => c.code === 'CHAO2026');
    const hd10 = DEFAULT_DEMO_COUPONS.find((c) => c.code === 'HOMEDECOR10');
    const fship = DEFAULT_DEMO_COUPONS.find((c) => c.code === 'FREESHIP');

    const r1 = evaluateCouponApplication({ coupon: chao, netMerchandiseVnd: '4000000', shippingFeeVnd: '0' });
    assert.equal(r1.valid, false);
    assert.equal(r1.reasonCode, 'COUPON_MIN_ORDER_NOT_MET');

    const r2 = evaluateCouponApplication({ coupon: chao, netMerchandiseVnd: '12900000', shippingFeeVnd: '0' });
    assert.equal(r2.valid, true);
    assert.equal(r2.couponDiscountVnd, '500000');

    // 10% of 20M capped at 1.5M
    const r3 = evaluateCouponApplication({ coupon: hd10, netMerchandiseVnd: '20000000', shippingFeeVnd: '0' });
    assert.equal(r3.valid, true);
    assert.equal(r3.couponDiscountVnd, '1500000');

    // Free shipping discounts 250k nationwide fee
    const r4 = evaluateCouponApplication({ coupon: fship, netMerchandiseVnd: '5000000', shippingFeeVnd: '250000' });
    assert.equal(r4.valid, true);
    assert.equal(r4.shippingDiscountVnd, '250000');

    // Review stats
    const st = computeReviewStats([{ rating: 5 }, { rating: 4 }, { rating: 5 }]);
    assert.equal(st.count, 3);
    assert.equal(st.averageRating, 4.7);
    assert.equal(st.distribution[5], 2);
  });

  it('20.2 Full HTTP E2E: /san-pham/:slug, og:image, sitemap slugs, coupon checkout + shipping fee, Admin coupon CRUD, & product reviews', async () => {
    const srv = await startTestRuntime();
    try {
      const cust = new CookieClient(srv.baseUrl);
      const admin = new CookieClient(srv.baseUrl);

      // 1. SEO slug route, og:image, sitemap & strict CSP
      const slugRes = await cust.request('/san-pham/sofa-vai-bac-au-oslo-3-cho', { headers: { Accept: 'text/html' } });
      assert.equal(slugRes.status, 200);
      assert.ok(slugRes.text.includes('Sofa Vải Bắc Âu Oslo 3 Chỗ'));
      assert.ok(slugRes.text.includes('property="og:image"'));
      assert.ok(slugRes.text.includes('/og-homedecor.svg'));
      assert.ok(slugRes.text.includes('pdp-fab-p-01'));
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(slugRes.text));
      assert.ok(!/\sstyle\s*=/i.test(slugRes.text));

      const ogRes = await fetch(`${srv.baseUrl}/og-homedecor.svg`);
      assert.equal(ogRes.status, 200);

      const smRes = await cust.request('/sitemap.xml');
      assert.equal(smRes.status, 200);
      assert.ok(smRes.text.includes('/san-pham/sofa-vai-bac-au-oslo-3-cho'));

      // 2. Public active coupons & seeded reviews
      const actCp = await cust.request('/api/v1/coupons/active');
      assert.equal(actCp.status, 200);
      assert.ok(actCp.data.coupons.length >= 3);

      const seedRev = await cust.request('/api/v1/products/p-01/reviews');
      assert.equal(seedRev.status, 200);
      assert.ok(seedRev.data.stats.count >= 2);

      // 3. Checkout quote + order with coupon CHAO2026 & Đà Nẵng shipping (250k)
      await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
      await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } });

      const qRes = await cust.request('/api/v1/checkout/quote?province=%C4%90%C3%A0%20N%E1%BA%B5ng&couponCode=CHAO2026');
      assert.equal(qRes.status, 200);
      assert.equal(qRes.data.quote.couponDiscountVnd, '500000');
      assert.equal(qRes.data.quote.shippingFeeVnd, '250000');
      assert.equal(qRes.data.quote.finalTotalVnd, '12650000'); // 12,900,000 - 500,000 + 250,000

      // Reject invalid coupon cleanly
      const badOrd = await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-bad-coupon-20-01' },
        body: {
          paymentMethod: 'COD',
          recipientName: 'Nguyễn Minh Anh',
          phone: '0912345678',
          address: '45 Nguyễn Huệ',
          province: 'Đà Nẵng',
          couponCode: 'NONEXISTENT99',
        },
      });
      assert.equal(badOrd.status, 400);
      assert.equal(badOrd.data.code, 'COUPON_NOT_FOUND');

      // Valid checkout with CHAO2026
      const okOrd = await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'idem-good-coupon-20-01' },
        body: {
          paymentMethod: 'COD',
          recipientName: 'Nguyễn Minh Anh',
          phone: '0912345678',
          address: '45 Nguyễn Huệ',
          province: 'Đà Nẵng',
          couponCode: 'CHAO2026',
        },
      });
      assert.equal(okOrd.status, 201);
      assert.equal(okOrd.data.order.couponCode, 'CHAO2026');
      assert.equal(okOrd.data.order.couponDiscountVnd, '500000');
      assert.equal(okOrd.data.order.shippingFeeVnd, '250000');
      assert.equal(okOrd.data.order.finalAmountVnd, '12650000');

      const detailHtml = await cust.request(`/orders/${okOrd.data.order.id}`, { headers: { Accept: 'text/html' } });
      assert.equal(detailHtml.status, 200);
      assert.ok(detailHtml.text.includes('CHAO2026'));
      assert.ok(detailHtml.text.includes('250.000'));

      // 4. Customer submits verified-purchase review (XSS safe)
      const revRes = await cust.request('/api/v1/products/p-01/reviews', {
        method: 'POST',
        body: { rating: 5, comment: 'Sofa rat dep <script>alert(1)</script> giao nhanh.' },
      });
      assert.equal(revRes.status, 201);
      assert.equal(revRes.data.review.verifiedPurchase, true);
      const pdpAfter = await cust.request('/san-pham/sofa-vai-bac-au-oslo-3-cho', { headers: { Accept: 'text/html' } });
      assert.ok(!pdpAfter.text.includes('<script>alert(1)</script>'));
      assert.ok(pdpAfter.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

      // 5. Admin coupon CRUD RBAC (customer blocked 403)
      const custAdminTry = await cust.request('/api/v1/admin/coupons');
      assert.equal(custAdminTry.status, 403);

      await admin.login('admin@homedecor.local', 'AdminRC#2026!');
      const newCp = await admin.request('/api/v1/admin/coupons', {
        method: 'POST',
        body: {
          code: 'TET2027',
          title: 'Ưu đãi Tết 2027',
          discountType: 'FIXED_VND',
          discountValue: '300000',
          minOrderVnd: '2000000',
          usageLimit: 50,
        },
      });
      assert.equal(newCp.status, 201);
      assert.equal(newCp.data.coupon.code, 'TET2027');

      const offCp = await admin.request('/api/v1/admin/coupons/TET2027', {
        method: 'PATCH',
        body: { isActive: false },
      });
      assert.equal(offCp.status, 200);
      assert.equal(offCp.data.coupon.isActive, false);

      const adminPage = await admin.request('/admin', { headers: { Accept: 'text/html' } });
      assert.equal(adminPage.status, 200);
      assert.ok(adminPage.text.includes('TET2027'));
      assert.ok(!/\sstyle\s*=/i.test(adminPage.text));
    } finally {
      await srv.stop();
    }
  });
});
