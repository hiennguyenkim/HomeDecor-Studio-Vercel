'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../src/config/env');
const {
  createUpstashRedisRateLimitStore,
  createMemoryRateLimitStore,
  normalizeKeyNamespace,
} = require('../src/infra/distributedRateLimitStore');
const { SEED_DEMO_REVIEWS, DEFAULT_DEMO_COUPONS } = require('../src/domain/couponAndShipping');
const { validateTiDbMigrations } = require('../ops/scripts/validate_tidb_migrations');
const {
  buildMigration005Steps,
  executeMigration005Plan,
  BLOCKED_TARGET_SCHEMAS,
} = require('../ops/scripts/apply_tidb_mig005');
const {
  createMysqlStoreRepository,
  MYSQL_SQL_CONTRACTS,
} = require('../src/repositories/mysqlStoreRepository');
const { startTestRuntime, CookieClient } = require('./_helpers');

const ROOT = path.resolve(__dirname, '..');

describe('21 — HDS-MASTER-02 Public Evaluation Prep (Namespace, VietQR Copy, Mig 005, Atomic Coupon & Zero-DDL RBAC)', () => {
  it('21.1 RATE_LIMIT_KEY_NAMESPACE validates strict format and prefixes all Redis & memory keys', async () => {
    for (const ns of ['hds-demo:rl', 'hds-preview:rl', 'hds-eval:rl', 'hds:rl']) {
      const cfg = loadConfig({ RATE_LIMIT_KEY_NAMESPACE: ns });
      assert.equal(cfg.server.rateLimitKeyNamespace, ns);
      assert.equal(normalizeKeyNamespace(ns), ns);
    }
    for (const bad of ['BAD UPPER', 'has space', ':lead', 'trail:', 'ab', 'a/b/c']) {
      assert.throws(() => loadConfig({ RATE_LIMIT_KEY_NAMESPACE: bad }), /RATE_LIMIT_KEY_NAMESPACE/);
      assert.throws(() => normalizeKeyNamespace(bad), /Invalid rate-limit keyNamespace/);
    }

    const seenKeys = [];
    const redis = createUpstashRedisRateLimitStore({
      restUrl: 'https://example-eval.upstash.io',
      restToken: 'tok-redacted-test',
      keyNamespace: 'hds-eval:rl',
      fetchImpl: async (_url, init) => {
        const cmds = JSON.parse(init.body);
        seenKeys.push(cmds[0][1]);
        return {
          ok: true,
          async json() {
            return [{ result: 1 }, { result: 1 }, { result: 60000 }];
          },
        };
      },
    });
    const r = await redis.incrementAndCheck({ key: 'auth:127.0.0.1', windowMs: 60000, maxRequests: 10 });
    assert.equal(r.allowed, true);
    assert.equal(seenKeys[0], 'hds-eval:rl:auth:127.0.0.1');

    const mem = createMemoryRateLimitStore({ windowMs: 60000, keyNamespace: 'hds-demo:rl' });
    assert.equal(mem.keyNamespace, 'hds-demo:rl');
    const mr = await mem.incrementAndCheck({ key: 'auth:127.0.0.1', windowMs: 60000, maxRequests: 1 });
    assert.equal(mr.allowed, true);
    const mr2 = await mem.incrementAndCheck({ key: 'auth:127.0.0.1', windowMs: 60000, maxRequests: 1 });
    assert.equal(mr2.allowed, false);
  });

  it('21.2 Conditional VietQR copy in footer.ejs, terms.ejs & checkout.ejs matches bankTransferQrEnabled', async () => {
    const srvOff = await startTestRuntime({ FEATURE_BANK_TRANSFER_QR: 'false' });
    try {
      const cli = new CookieClient(srvOff.baseUrl);
      const home = await cli.request('/', { headers: { Accept: 'text/html' } });
      assert.equal(home.status, 200);
      assert.ok(!/VietQR/i.test(home.text), 'footer must not advertise VietQR when disabled');
      assert.ok(home.text.includes('COD / PayOS Sandbox'));

      const terms = await cli.request('/dieu-khoan', { headers: { Accept: 'text/html' } });
      assert.equal(terms.status, 200);
      assert.ok(!/VietQR/i.test(terms.text), 'terms must not advertise VietQR when disabled');
    } finally {
      await srvOff.stop();
    }

    const srvOn = await startTestRuntime({
      FEATURE_BANK_TRANSFER_QR: 'true',
      BANK_QR_BIN: '970436',
      BANK_QR_ACCOUNT_NUMBER: '0123456789',
      BANK_QR_SIMULATION_ENABLED: 'true',
    });
    try {
      const cli = new CookieClient(srvOn.baseUrl);
      const home = await cli.request('/', { headers: { Accept: 'text/html' } });
      assert.equal(home.status, 200);
      assert.ok(home.text.includes('VietQR'));
      assert.ok(home.text.includes('DEMO — KHÔNG CHUYỂN TIỀN THẬT'));

      const terms = await cli.request('/dieu-khoan', { headers: { Accept: 'text/html' } });
      assert.equal(terms.status, 200);
      assert.ok(terms.text.includes('VietQR'));
      assert.ok(terms.text.includes('DEMO — KHÔNG CHUYỂN TIỀN THẬT'));
    } finally {
      await srvOn.stop();
    }
  });

  it('21.3 TiDB migration validator verifies 001..005, split DDL, destructive 005_down.sql & Zero-DDL RBAC', () => {
    const res = validateTiDbMigrations();
    assert.equal(res.ok, true, `Validation errors: ${JSON.stringify(res.errors)}`);
    assert.equal(res.totalCoreTables, 20);
    assert.equal(res.totalDraft004Tables, 1);
    assert.equal(res.totalDraft005Tables, 2);
    assert.equal(res.rollback005.dropsReviewsAndCoupons, true);
    assert.equal(res.rollback005.hasDestructiveWarning, true);

    const mig005Sql = fs.readFileSync(path.join(ROOT, 'database/tidb/005_coupons_and_product_reviews.sql'), 'utf8');
    const mig005CodeOnly = mig005Sql.split(/\r?\n/).filter((l) => !l.trim().startsWith('--')).join('\n');
    assert.ok(!/DEMO_EVALUATOR/i.test(mig005CodeOnly));
    assert.ok(!/ON\s+DELETE\s+CASCADE/i.test(mig005CodeOnly));
    assert.ok(/ON\s+DELETE\s+SET\s+NULL/i.test(mig005CodeOnly));
    assert.ok(/uq_reviews_product_user/i.test(mig005CodeOnly));
    assert.ok(/fk_orders_coupon/i.test(mig005CodeOnly));

    const seed002 = fs.readFileSync(path.join(ROOT, 'database/seeds/002_public_eval_extras_seed.sql'), 'utf8');
    assert.ok(seed002.includes('CHAO2026') && seed002.includes('HOMEDECOR10') && seed002.includes('FREESHIP'));
    const oneVerifiedHits = seed002.match(/',\s*1,\s*'2026-/g) || [];
    assert.equal(oneVerifiedHits.length, 0, 'Synthetic seed reviews must never have verified_purchase = 1');

    const core001 = fs.readFileSync(path.join(ROOT, 'database/tidb/001_core_catalog_and_users.sql'), 'utf8');
    assert.ok(core001.includes("ENUM('CUSTOMER', 'ADMIN')"));
    assert.ok(!core001.includes('DEMO_EVALUATOR'));
  });

  it('21.4 Resume-safe apply_tidb_mig005 runner handles checksum, apply, resume skip, drift fail-closed & blocked schemas', async () => {
    const plan = buildMigration005Steps();
    assert.equal(plan.statementCount, 10);
    assert.equal(plan.ddlSteps.length, 8);
    assert.ok(BLOCKED_TARGET_SCHEMAS.has('hds_vercel_preview'));
    assert.ok(BLOCKED_TARGET_SCHEMAS.has('hds_rc_disposable_test'));
    assert.throws(() => buildMigration005Steps({ expectedSha256: 'deadbeef' }), /SHA-256 mismatch/);

    const state = {
      columns: new Map(),
      indexes: new Map(),
      hasCouponsTable: false,
      hasReviewsTable: false,
      fks: [],
    };
    const queries = [];
    const populateAfter = (sql) => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS coupons')) {
        state.hasCouponsTable = true;
        for (const [c, t, n] of [
          ['code', 'varchar(32)', false],
          ['title', 'varchar(140)', false],
          ['discount_type', "enum('FIXED_VND','PERCENT','FREE_SHIPPING')", false],
          ['discount_value', 'bigint(20)', false],
          ['max_discount_vnd', 'bigint(20)', true],
          ['min_order_vnd', 'bigint(20)', false],
          ['usage_limit', 'int(10) unsigned', false],
          ['used_count', 'int(10) unsigned', false],
          ['expires_at', 'datetime(3)', true],
          ['is_active', 'tinyint(1)', false],
          ['created_at', 'datetime(3)', false],
          ['updated_at', 'datetime(3)', false],
        ]) {
          state.columns.set(`coupons.${c}`, { type: t, nullable: n, defaultVal: null });
        }
        state.indexes.set('coupons.PRIMARY', { unique: true, cols: ['code'] });
        state.indexes.set('coupons.idx_coupons_active_expires', { unique: false, cols: ['is_active', 'expires_at'] });
      } else if (sql.includes('CREATE TABLE IF NOT EXISTS product_reviews')) {
        state.hasReviewsTable = true;
        for (const [c, t, n] of [
          ['id', 'varchar(36)', false],
          ['product_id', 'varchar(32)', false],
          ['user_id', 'varchar(36)', true],
          ['author_name', 'varchar(120)', false],
          ['rating', 'tinyint(3) unsigned', false],
          ['comment', 'varchar(500)', false],
          ['verified_purchase', 'tinyint(1)', false],
          ['created_at', 'datetime(3)', false],
        ]) {
          state.columns.set(`product_reviews.${c}`, { type: t, nullable: n, defaultVal: null });
        }
        state.indexes.set('product_reviews.PRIMARY', { unique: true, cols: ['id'] });
        state.indexes.set('product_reviews.uq_reviews_product_user', { unique: true, cols: ['product_id', 'user_id'] });
        state.fks.push(
          { TABLE_NAME: 'product_reviews', CONSTRAINT_NAME: 'fk_reviews_product', COLUMN_NAME: 'product_id', REFERENCED_TABLE_NAME: 'products', DELETE_RULE: 'RESTRICT' },
          { TABLE_NAME: 'product_reviews', CONSTRAINT_NAME: 'fk_reviews_user', COLUMN_NAME: 'user_id', REFERENCED_TABLE_NAME: 'users', DELETE_RULE: 'SET NULL' }
        );
      } else if (sql.includes('ADD COLUMN coupon_code')) {
        state.columns.set('orders.coupon_code', { type: 'varchar(32)', nullable: true, defaultVal: null });
      } else if (sql.includes('ADD COLUMN coupon_discount_vnd')) {
        state.columns.set('orders.coupon_discount_vnd', { type: 'bigint(20)', nullable: false, defaultVal: '0' });
      } else if (sql.includes('ADD COLUMN shipping_fee_vnd')) {
        state.columns.set('orders.shipping_fee_vnd', { type: 'bigint(20)', nullable: false, defaultVal: '0' });
      } else if (sql.includes('ADD COLUMN shipping_zone')) {
        state.columns.set('orders.shipping_zone', { type: 'varchar(32)', nullable: true, defaultVal: null });
      } else if (sql.includes('ADD KEY idx_orders_coupon_code')) {
        state.indexes.set('orders.idx_orders_coupon_code', { unique: false, cols: ['coupon_code'] });
      } else if (sql.includes('ADD CONSTRAINT fk_orders_coupon')) {
        state.fks.push({ TABLE_NAME: 'orders', CONSTRAINT_NAME: 'fk_orders_coupon', COLUMN_NAME: 'coupon_code', REFERENCED_TABLE_NAME: 'coupons', DELETE_RULE: 'RESTRICT' });
      }
    };

    const run1 = await executeMigration005Plan({
      plan,
      dbName: 'hds_mig005_canary',
      queryFn: async (sql) => {
        queries.push(sql);
        if (sql.includes('SELECT version, checksum_sha256')) return [[]];
        populateAfter(sql);
        return [{ affectedRows: 1 }];
      },
      introspectFn: async () => state,
    });
    assert.equal(run1.ok, true);
    assert.equal(run1.markerRecorded, true);
    assert.equal(run1.steps.filter((s) => s.action === 'APPLIED').length, 8);
    assert.ok(queries.some((q) => q.includes('INSERT INTO schema_migrations (version, checksum_sha256)')));

    // Re-run (resume): all 8 steps skipped safely & matching checksum_sha256 accepted
    const run2 = await executeMigration005Plan({
      plan,
      dbName: 'hds_mig005_canary',
      queryFn: async (sql) => {
        if (sql.includes('SELECT version, checksum_sha256')) {
          return [[{ version: plan.version, checksum_sha256: plan.checksumSha256 }]];
        }
        return [{ affectedRows: 1 }];
      },
      introspectFn: async () => state,
    });
    assert.equal(run2.ok, true);
    assert.equal(run2.steps.filter((s) => s.action === 'SKIP_ALREADY_APPLIED').length, 8);

    // schema_migrations checksum drift fails closed
    await assert.rejects(
      () =>
        executeMigration005Plan({
          plan,
          dbName: 'hds_mig005_canary',
          queryFn: async (sql) => {
            if (sql.includes('SELECT version, checksum_sha256')) {
              return [[{ version: plan.version, checksum_sha256: '0'.repeat(64) }]];
            }
            return [{ affectedRows: 1 }];
          },
          introspectFn: async () => state,
        }),
      /schema_migrations checksum drift/
    );

    // Drift fails closed
    state.columns.set('orders.shipping_zone', { type: 'int(11)', nullable: true, defaultVal: null });
    await assert.rejects(
      () =>
        executeMigration005Plan({
          plan,
          dbName: 'hds_mig005_canary',
          queryFn: async () => [{ affectedRows: 1 }],
          introspectFn: async () => state,
        }),
      /Schema drift detected BEFORE step 06_orders_add_shipping_zone/
    );
  });

  it('21.5 MySQL repository extras adapter uses atomic conditional coupon UPDATE, anonymizes null user reviews, and gates 22-col order insert', async () => {
    const executed = [];
    const fakePool = {
      async query(sql, params) {
        executed.push({ sql: String(sql), params: params || [] });
        if (String(sql).includes('UPDATE coupons SET used_count')) {
          return [{ affectedRows: params[0] === 'EXHAUSTED' ? 0 : 1 }];
        }
        if (String(sql).includes('INSERT INTO product_reviews')) {
          if (params[2] === 'dup-user') {
            const e = new Error('dup');
            e.code = 'ER_DUP_ENTRY';
            throw e;
          }
          return [{ affectedRows: 1 }];
        }
        if (String(sql).includes('SELECT * FROM product_reviews WHERE id')) {
          return [[{ id: 'r1', product_id: 'p-01', user_id: null, author_name: 'Old Name', rating: 5, comment: 'Good item', verified_purchase: 0, created_at: new Date() }]];
        }
        return [{ affectedRows: 1 }];
      },
      async getConnection() {
        return { query: fakePool.query, release() {} };
      },
      async end() {},
    };

    const repo = createMysqlStoreRepository({
      pool: fakePool,
      extrasSqlPersistence: true,
      allowUnmanagedPoolForUnitTests: true,
    });
    assert.ok(MYSQL_SQL_CONTRACTS.CONSUME_COUPON_USAGE_ATOMIC.includes('used_count < usage_limit'));
    assert.equal(await repo.consumeCouponUsageAtomic('CHAO2026'), true);
    assert.equal(await repo.consumeCouponUsageAtomic('EXHAUSTED'), false);

    await assert.rejects(
      () => repo.createProductReview({ id: 'r-dup', productId: 'p-01', userId: 'dup-user', authorName: 'A', rating: 5, comment: 'Nice sofa' }),
      (err) => err.code === 'DUPLICATE_REVIEW'
    );

    const anon = await repo.createProductReview({ id: 'r1', productId: 'p-01', userId: null, authorName: 'Old Name', rating: 5, comment: 'Good item' });
    assert.equal(anon.authorName, 'Khách hàng đã ẩn danh');

    await repo.createOrderWithItemsAndPayment({
      order: {
        id: 'o-1', orderCode: 'HDS-1', userId: 'u-1', status: 'PENDING', paymentMethod: 'COD',
        subtotalAmountVnd: '12900000', discountAmountVnd: '500000', couponCode: 'CHAO2026',
        couponDiscountVnd: '500000', shippingFeeVnd: '250000', shippingZone: 'NATIONWIDE',
        finalAmountVnd: '12650000', shippingRecipientName: 'A', shippingPhone: '0912345678',
        shippingAddress: '123', shippingProvince: 'Đà Nẵng',
      },
      items: [],
      payment: {
        id: 'pay-1', orderId: 'o-1', method: 'COD', providerMode: 'COD_LOCAL', status: 'PENDING', amountVnd: '12650000',
      },
    });
    const orderSql = executed.find((q) => q.sql.includes('INSERT INTO orders'));
    assert.ok(orderSql && orderSql.sql.includes('coupon_code, coupon_discount_vnd, shipping_fee_vnd, shipping_zone'));
  });

  it('21.6 Synthetic seed integrity (0 fake verified badges), duplicate review 409, and 5-way concurrent coupon race (limit=2)', async () => {
    assert.equal(SEED_DEMO_REVIEWS.length, 10);
    for (const r of SEED_DEMO_REVIEWS) {
      assert.equal(r.verifiedPurchase, false, `Seed review ${r.id} must not fake verifiedPurchase`);
      assert.equal(r.userId, null);
    }
    for (const c of DEFAULT_DEMO_COUPONS) {
      assert.equal(c.usedCount, 0);
    }

    const srv = await startTestRuntime();
    try {
      const admin = new CookieClient(srv.baseUrl);
      await admin.login('admin@homedecor.local', 'AdminRC#2026!');
      const cp = await admin.request('/api/v1/admin/coupons', {
        method: 'POST',
        body: {
          code: 'RACE2',
          title: 'Giới hạn đúng 2 lượt',
          discountType: 'FIXED_VND',
          discountValue: '100000',
          minOrderVnd: '1000000',
          usageLimit: 2,
        },
      });
      assert.equal(cp.status, 201);

      const customers = [];
      for (let i = 0; i < 5; i += 1) {
        const cli = new CookieClient(srv.baseUrl);
        await cli.initSession();
        const reg = await cli.request('/api/v1/auth/register', {
          method: 'POST',
          body: {
            email: `race.coupon.${i}@example.invalid`,
            password: 'Password#2026!',
            fullName: `Khách Test ${i}`,
            phone: `091234560${i}`,
            privacyNoticeAccepted: true,
          },
        });
        assert.equal(reg.status, 201, `Register ${i} failed: ${JSON.stringify(reg.data)}`);
        const add = await cli.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } });
        assert.equal(add.status, 200, `Add cart ${i} failed: ${JSON.stringify(add.data)}`);
        customers.push(cli);
      }

      const results = await Promise.all(
        customers.map((cli, idx) =>
          cli.request('/api/v1/checkout', {
            method: 'POST',
            headers: { 'Idempotency-Key': `idem-race-coupon-${idx}` },
            body: {
              paymentMethod: 'COD',
              recipientName: `Khách Test ${idx}`,
              phone: `091234560${idx}`,
              address: '10 Đường Demo',
              province: 'TP. Hồ Chí Minh',
              couponCode: 'RACE2',
            },
          })
        )
      );
      const created = results.filter((r) => r.status === 201);
      const exhausted = results.filter((r) => r.status === 409 && r.data.code === 'COUPON_EXHAUSTED');
      assert.equal(created.length, 2, `Expected exact 2 successes, got statuses: ${results.map((r) => r.status)}`);
      assert.equal(exhausted.length, 3, `Expected exact 3 COUPON_EXHAUSTED, got: ${JSON.stringify(results.map((r) => ({ s: r.status, c: r.data && r.data.code })))}`);

      const adminList = await admin.request('/api/v1/admin/coupons');
      const raceRow = adminList.data.coupons.find((c) => c.code === 'RACE2');
      assert.equal(raceRow.usedCount, 2);

      // Duplicate review blocked (409 DUPLICATE_REVIEW)
      const firstRev = await customers[0].request('/api/v1/products/p-01/reviews', {
        method: 'POST',
        body: { rating: 5, comment: 'Rất chắc chắn và đẹp.' },
      });
      assert.equal(firstRev.status, 201);
      const dupRev = await customers[0].request('/api/v1/products/p-01/reviews', {
        method: 'POST',
        body: { rating: 4, comment: 'Thử gửi lần hai xem có chặn trùng không.' },
      });
      assert.equal(dupRev.status, 409);
      assert.equal(dupRev.data.code, 'DUPLICATE_REVIEW');
    } finally {
      await srv.stop();
    }
  });
});
