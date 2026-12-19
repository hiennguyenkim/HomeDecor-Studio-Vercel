'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mysqlCore = require('mysql2');
const { createMySqlReadinessService, READINESS_PROBE_SQL } = require('../src/services/mysqlReadinessService');
const { MYSQL_INIT_TIMEZONE_SQL } = require('../src/config/timezone');
const { startTestRuntime, CookieClient } = require('./_helpers');

test('Concurrency 05.1: 10 concurrent customers race for 3 remaining units -> exact 3 succeed (201), 7 blocked (409 INSUFFICIENT_STOCK), final stock === 0', async () => {
  const srv = await startTestRuntime();
  try {
    const admin = new CookieClient(srv.baseUrl);
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');

    // Set p-20 stock to exact 3 units
    const currentStock = (await admin.request('/api/v1/products/p-20')).data.product.stockQuantity;
    const delta = 3 - currentStock;
    if (delta !== 0) {
      await admin.request('/api/v1/admin/products/p-20/stock', {
        method: 'POST',
        body: { deltaQuantity: delta, note: 'Prepare 3-unit oversell race' },
      });
    }
    assert.equal((await admin.request('/api/v1/products/p-20')).data.product.stockQuantity, 3);

    // Register 10 distinct customers & place 1 unit of p-20 into each cart
    const clients = [];
    for (let i = 0; i < 10; i += 1) {
      const c = new CookieClient(srv.baseUrl);
      await c.initSession();
      const reg = await c.request('/api/v1/auth/register', {
        method: 'POST',
        body: {
          email: `racer${i}@example.vn`,
          password: 'RacePassword#2026',
          fullName: `Racer Customer ${i}`,
          privacyNoticeAccepted: true,
        },
      });
      assert.equal(reg.status, 201);
      const add = await c.request('/api/v1/cart/items', {
        method: 'POST',
        body: { productId: 'p-20', quantity: 1 },
      });
      assert.equal(add.status, 200);
      clients.push(c);
    }

    // Fire all 10 checkouts concurrently!
    const results = await Promise.all(
      clients.map((c, idx) =>
        c.request('/api/v1/checkout', {
          method: 'POST',
          headers: { 'Idempotency-Key': `race-key-${idx}-000001` },
          body: {
            paymentMethod: 'COD',
            recipientName: `Racer ${idx}`,
            phone: '0912345678',
            address: `Số ${idx} Đường ABC`,
            province: 'TP. Hồ Chí Minh',
          },
        })
      )
    );

    const succeeded = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409 && r.data.code === 'INSUFFICIENT_STOCK');
    assert.equal(succeeded.length, 3, `Expected exact 3 checkouts to succeed, got ${succeeded.length}`);
    assert.equal(conflicts.length, 7, `Expected exact 7 oversell conflicts, got ${conflicts.length}`);

    const finalStock = (await admin.request('/api/v1/products/p-20')).data.product.stockQuantity;
    assert.equal(finalStock, 0);
  } finally {
    await srv.stop();
  }
});

test('Concurrency 05.2: 10 concurrent checkouts with SAME Idempotency-Key create exact 1 order & 1 stock deduction; concurrent cancels restore stock exact 1 time', async () => {
  const srv = await startTestRuntime();
  try {
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

    const p11Before = (await cust.request('/api/v1/products/p-11')).data.product.stockQuantity;
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-11', quantity: 2 } });

    const payload = {
      paymentMethod: 'COD',
      recipientName: 'Nguyễn Minh Anh',
      phone: '0912345678',
      address: '55 Đồng Khởi',
      province: 'TP. Hồ Chí Minh',
    };

    const burst = await Promise.all(
      Array.from({ length: 10 }, () =>
        cust.request('/api/v1/checkout', {
          method: 'POST',
          headers: { 'Idempotency-Key': 'same-idem-burst-99999' },
          body: payload,
        })
      )
    );

    const created = burst.filter((r) => r.status === 201);
    const replayed = burst.filter((r) => r.status === 200 && r.data.replayed === true);
    assert.equal(created.length, 1);
    assert.equal(replayed.length, 9);
    const orderId = created[0].data.order.id;
    assert.ok(burst.every((r) => r.data.order.id === orderId));
    assert.equal((await cust.request('/api/v1/products/p-11')).data.product.stockQuantity, p11Before - 2);

    // Now fire 5 concurrent cancel requests against the same PENDING order -> stock restored EXACT ONCE
    const cancels = await Promise.all(
      Array.from({ length: 5 }, () =>
        cust.request(`/api/v1/orders/${orderId}/cancel`, { method: 'POST', body: {} })
      )
    );
    const restoredCount = cancels.filter((r) => r.status === 200 && r.data.restoredStock === true).length;
    assert.equal(restoredCount, 1);
    assert.equal((await cust.request('/api/v1/products/p-11')).data.product.stockQuantity, p11Before);
  } finally {
    await srv.stop();
  }
});

test('Resilience 05.3: Real mysql2@3.27.0 Condition B socket cancellation during wire-protocol SET -> pending SELECT mid-query shutdown', async () => {
  const wireServer = mysqlCore.createServer();
  const wireConns = new Set();
  const receivedSqlSequence = [];
  let probeQueryReceivedResolve;
  const probeQueryReceived = new Promise((r) => {
    probeQueryReceivedResolve = r;
  });

  wireServer.on('connection', (conn) => {
    wireConns.add(conn);
    conn.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.4.13-rc-wire-mock',
      connectionId: 1,
      statusFlags: 2,
      characterSet: 45,
      capabilityFlags: 0x0000f7ff,
      authCallback: (_params, cb) => {
        cb(null);
        conn._resetSequenceId();
      },
    });
    conn.on('stmt_prepare', (sql) => {
      receivedSqlSequence.push(sql);
      if (sql === MYSQL_INIT_TIMEZONE_SQL) {
        conn.sequenceId = 1;
        conn.writeOk();
        conn._resetSequenceId();
      }
    });
    conn.on('query', (sql) => {
      receivedSqlSequence.push(sql);
      if (sql === READINESS_PROBE_SQL) {
        probeQueryReceivedResolve();
      }
    });
    conn.on('error', () => {});
    conn.on('close', () => wireConns.delete(conn));
  });

  await new Promise((r) => wireServer.listen(0, '127.0.0.1', r));
  const { port } = wireServer._server.address();

  const service = createMySqlReadinessService({
    dbConfig: {
      enabled: true,
      host: '127.0.0.1',
      port,
      user: 'probe_ro',
      password: 'pw',
      database: null,
      connectionLimit: 2,
      queueLimit: 5,
      connectTimeoutMs: 5000,
      readinessTimeoutMs: 5000,
      ssl: false,
    },
    logger: null,
  });

  try {
    const probeP = service.checkReadiness('rc-midquery-shutdown');
    await probeQueryReceived;

    // C02-T-B-01: Assert ordered SQL execution MYSQL_INIT_TIMEZONE_SQL -> READINESS_PROBE_SQL before close()
    assert.deepEqual(receivedSqlSequence, [MYSQL_INIT_TIMEZONE_SQL, READINESS_PROBE_SQL]);

    const t0 = Date.now();
    await Promise.all([service.close(), service.close()]);
    const probeRes = await probeP;
    const closeElapsed = Date.now() - t0;

    assert.equal(probeRes.ready, false);
    assert.equal(probeRes.reason, 'MYSQL_POOL_CLOSED');
    assert.ok(closeElapsed < 1500, `Expected fast socket cancellation, took ${closeElapsed}ms`);
    assert.equal(service.isClosed(), true);
    assert.equal(service.getActiveLifecycleCount(), 0);
    assert.equal(service.getTrackedSocketCount(), 0);
  } finally {
    for (const c of wireConns) {
      if (c.stream) c.stream.destroy();
      c.close();
    }
    await new Promise((r) => wireServer.close(r));
  }
});

test('Load & Bootstrap 05.4: 100 concurrent HTTP requests stay under p95 < 250ms & child process fail-fast exits non-zero on forbidden schema', async () => {
  const srv = await startTestRuntime();
  try {
    const start = Date.now();
    const responses = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        fetch(`${srv.baseUrl}${i % 2 === 0 ? '/api/v1/products?page=1&pageSize=10' : '/health/live'}`)
      )
    );
    const elapsedMs = Date.now() - start;
    assert.ok(responses.every((r) => r.status === 200));

    const snap = srv.runtime.metrics.snapshot();
    assert.ok(snap.counters.httpRequestsTotal >= 100);
    assert.ok(snap.httpLatencyMs.p95 < 250, `Expected p95 < 250ms, got ${snap.httpLatencyMs.p95}ms`);
    assert.ok(elapsedMs < 5000);
  } finally {
    await srv.stop();
  }

  // Child process fail-fast check on forbidden DB_NAME
  const serverEntry = path.resolve(__dirname, '../src/server.js');
  const exitCode = await new Promise((resolve) => {
    const child = spawn(process.execPath, [serverEntry], {
      env: {
        ...process.env,
        STORAGE_DRIVER: 'memory',
        DB_NAME: 'homedecor_academic_demo',
      },
      stdio: 'ignore',
    });
    child.on('exit', (code) => resolve(code));
  });
  assert.notEqual(exitCode, 0, 'Forbidden schema must fail fast with non-zero exit code');
});
