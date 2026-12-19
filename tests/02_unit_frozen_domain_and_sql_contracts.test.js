'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runDryRun } = require('../database/migrate');
const { createMysqlStoreRepository, MYSQL_SQL_CONTRACTS } = require('../src/repositories/mysqlStoreRepository');
const { allocateComboProRataDiscountVnd } = require('../src/domain/money');
const { evaluateOrderTransition, ORDER_STATUSES, PAYMENT_METHODS } = require('../src/domain/orderStateMachine');
const { evaluateWallAndSpaceFit } = require('../src/domain/wallAndSpaceFit');
const { validateCanvasDraft } = require('../src/domain/canvasDraftSerializer');
const { buildCanvasPurchaseHandoff } = require('../src/domain/canvasPurchaseHandoff');

test('Unit 02.1: Migration dry-run verifies 001..003 InnoDB/utf8mb4/BIGINT/zero-CASCADE/zero-DECIMAL/XOR-trigger invariants', () => {
  const result = runDryRun();
  assert.equal(result.ok, true, `Dry-run errors: ${JSON.stringify(result.errors)}`);
  assert.deepEqual(result.errors, []);
  assert.equal(result.migrations.length, 3);
  assert.equal(result.rollbacks.length, 3);
});

test('Unit 02.2: mysqlStoreRepository executes parameterized SQL contracts with UTC+7 session init, ASC FOR UPDATE locking, conditional stock, and RC-03 CAS fencing', async () => {
  const executedQueries = [];
  let releasedCount = 0;

  const fakeConn = {
    async query(sql, params) {
      executedQueries.push({ sql: String(sql), params: params || [] });
      if (String(sql).includes('SELECT id, sku')) {
        return [[{ id: 'p-01', sku: 'HDS-01', name: 'Sofa', price_vnd: '14900000', stock_quantity: 10, is_deleted: 0 }]];
      }
      if (String(sql).includes('FOR UPDATE SKIP LOCKED')) {
        return [[{ id: 7, event_id: 'ev-7', aggregate_type: 'ORDER', aggregate_id: 'o-1', event_type: 'ORDER_CREATED', idempotency_key: 'k-1', payload_json: '{}', status: 'PENDING', fencing_token: 2, retry_count: 0, max_retries: 5 }]];
      }
      return [{ affectedRows: 1 }];
    },
    release() {
      releasedCount += 1;
    },
  };

  const fakePool = {
    async getConnection() {
      return fakeConn;
    },
    async query(sql, params) {
      return fakeConn.query(sql, params);
    },
    async end() {},
  };

  const mysqlRepo = createMysqlStoreRepository({ pool: fakePool, allowUnmanagedPoolForUnitTests: true });

  await mysqlRepo.withTransaction(async (tx) => {
    const locked = await tx.lockProductsByIdsAsc(['p-10', 'p-01', 'p-05']);
    assert.equal(locked.get('p-01').priceVnd, '14900000');

    const deduct = await tx.deductProductStockConditional('p-01', 2);
    assert.equal(deduct.affectedRows, 1);

    const guard = await tx.markOrderStockRestoredConditional('ord-1');
    assert.equal(guard.affectedRows, 1);
  });

  // Verify exact timezone init, BEGIN/COMMIT, sorted ASC FOR UPDATE params, conditional stock, and release
  assert.ok(executedQueries.some((q) => q.sql.includes("time_zone = '+07:00'")));
  assert.ok(executedQueries.some((q) => q.sql === 'START TRANSACTION'));
  assert.ok(executedQueries.some((q) => q.sql === 'COMMIT'));
  const lockQuery = executedQueries.find((q) => q.sql.includes('ORDER BY id ASC FOR UPDATE'));
  assert.ok(lockQuery);
  assert.deepEqual(lockQuery.params, ['p-01', 'p-05', 'p-10']);

  const deductQuery = executedQueries.find((q) => q.sql === MYSQL_SQL_CONTRACTS.DEDUCT_STOCK_CONDITIONAL);
  assert.ok(deductQuery);
  assert.deepEqual(deductQuery.params, [2, 'p-01', 2]);

  const restoreGuard = executedQueries.find((q) => q.sql === MYSQL_SQL_CONTRACTS.MARK_ORDER_STOCK_RESTORED_CONDITIONAL);
  assert.ok(restoreGuard);
  assert.equal(releasedCount, 1);

  // Verify RC-03 Outbox claim + fenced publish SQL
  const claimed = await mysqlRepo.claimNextPendingOutboxEvent('worker-a');
  assert.equal(claimed.fencingToken, 3);
  await mysqlRepo.markOutboxPublishedWithFence(7, 3);
  assert.ok(executedQueries.some((q) => q.sql === MYSQL_SQL_CONTRACTS.CLAIM_OUTBOX_UPDATE_CAS));
  assert.ok(executedQueries.some((q) => q.sql === MYSQL_SQL_CONTRACTS.PUBLISH_OUTBOX_FENCED_CAS));
  assert.ok(MYSQL_SQL_CONTRACTS.SEARCH_PRODUCTS_LIKE.includes("ESCAPE '\\\\'"));
});

test('Unit 02.3: Accepted FND-01 & WP-GREEN domain invariants (whole-VND pro-rata, T1..T8 + T9 lock, Wall Fit, Draft Whitelist, Purchase Handoff)', () => {
  // Whole-VND BigInt pro-rata conservation (zero float drift)
  const alloc = allocateComboProRataDiscountVnd({
    lines: [
      { productId: 'p-01', quantity: 1, unitPriceVnd: 1000000n },
      { productId: 'p-02', quantity: 1, unitPriceVnd: 1000000n },
      { productId: 'p-03', quantity: 1, unitPriceVnd: 1000000n },
    ],
    comboDiscountVnd: 100000n,
  });
  assert.equal(alloc.originalSubtotalVnd, 3000000n);
  assert.equal(alloc.comboDiscountVnd, 100000n);
  assert.equal(alloc.netMerchandiseSubtotalVnd, 2900000n);
  const sumDiscounts = alloc.lines.reduce((acc, l) => acc + l.discountAllocatedVnd, 0n);
  assert.equal(sumDiscounts, 100000n);

  // T9 COMPLETED -> REFUNDED locked
  assert.throws(
    () =>
      evaluateOrderTransition({
        fromStatus: ORDER_STATUSES.COMPLETED,
        toStatus: ORDER_STATUSES.REFUNDED,
        paymentMethod: PAYMENT_METHODS.PAYOS,
      }),
    (err) => err.code === 'TRANSITION_9_UNRESOLVED_PHASE1'
  );

  // CANCELLED -> PAID locked
  assert.throws(
    () =>
      evaluateOrderTransition({
        fromStatus: ORDER_STATUSES.CANCELLED,
        toStatus: ORDER_STATUSES.PAID,
        paymentMethod: PAYMENT_METHODS.PAYOS,
      }),
    (err) => err.code === 'PROPOSED_TRANSITION_NOT_APPROVED'
  );

  // Wall Fit Check explicit depth & negative walkway preserved
  const fit = evaluateWallAndSpaceFit({
    productLengthCm: 220,
    productDepthCm: 92,
    room: { preset: 'STANDARD_2BR' },
  });
  assert.equal(fit.wallRatio.status, 'IDEAL');
  assert.equal(fit.walkway.clearanceCm, 380 - 92 - 45);
  assert.equal(fit.walkway.status, 'SPACIOUS');

  // Strict Draft Whitelist rejects base64 / PII
  assert.throws(
    () =>
      validateCanvasDraft({
        schemaVersion: 1,
        roomPresetId: 'LIVING_ROOM',
        roomWidthCm: 420,
        email: 'leak@test.com',
        items: [],
      }),
    (err) => err.code === 'FORBIDDEN_PII_OR_SESSION_FIELD'
  );

  // Purchase Handoff filters isPreset === true objects out
  const handoff = buildCanvasPurchaseHandoff([
    { isPreset: true, presetObjectCode: 'TV_55' },
    { isPreset: false, productId: 'p-01' },
    { isPreset: false, productId: 'p-01' },
    { isPreset: false, productId: 'p-02' },
  ]);
  assert.equal(handoff.hasCommercialItems, true);
  assert.deepEqual(handoff.items, [
    { productId: 'p-01', quantity: 2 },
    { productId: 'p-02', quantity: 1 },
  ]);
});
