'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { createMemoryStoreRepository } = require('../src/repositories/memoryStoreRepository');
const { createMysqlStoreRepository } = require('../src/repositories/mysqlStoreRepository');
const { createCatalogService } = require('../src/services/catalogService');
const { createFulfillmentService } = require('../src/services/fulfillmentService');
const { createAdminService } = require('../src/services/adminService');
const { createCheckoutAndOrderService } = require('../src/services/checkoutAndOrderService');
const { createWebController } = require('../src/controllers/webController');
const { loadConfig } = require('../src/config/env');

describe('36 — Admin TiDB Pool Fan-out Regression & Multi-action Audit Filtering', () => {
  it('36.1 mysqlStoreRepository compiles actions array into a single parameterized IN (...) query', async () => {
    const captured = [];
    const fakeConn = {
      async execute(sql, params) {
        captured.push({ sql, params });
        return [[], []];
      },
      async query(sql, params) {
        captured.push({ sql, params });
        return [[], []];
      },
      release() {},
    };
    const fakePool = {
      async getConnection() {
        return fakeConn;
      },
      async query(sql, params) {
        return fakeConn.query(sql, params);
      },
      async execute(sql, params) {
        captured.push({ sql, params });
        return [[], []];
      },
      async end() {},
    };
    const repo = createMysqlStoreRepository({ pool: fakePool, dialect: 'tidb', allowUnmanagedPoolForUnitTests: true });
    await repo.listAuditLogsFiltered({
      actions: ['USER_SHIPPER_ROLE_GRANTED', 'USER_DRIVER_ROLE_GRANTED', 'USER_SHIPPER_ROLE_GRANTED'],
      entityType: 'USER',
      limit: 500,
    });
    const auditQuery = captured.find((c) => /FROM audit_logs/i.test(c.sql));
    assert.ok(auditQuery, 'Expected SELECT FROM audit_logs query');
    assert.match(auditQuery.sql, /action IN \(\?, \?\)/);
    assert.match(auditQuery.sql, /entity_type = \?/);
    assert.deepEqual(auditQuery.params, ['USER_SHIPPER_ROLE_GRANTED', 'USER_DRIVER_ROLE_GRANTED', 'USER', 500]);
  });

  it('36.2 renderAdmin keeps peak concurrent repository calls low and deduplicates role/shipment/order loads', async () => {
    const baseRepo = createMemoryStoreRepository();
    const admin = await baseRepo.createUser({
      email: 'admin.fanout@homedecor.local',
      passwordHash: 'hash',
      fullName: 'Admin Fanout',
      phone: '0900000099',
      role: 'ADMIN',
      privacyNoticeAcknowledgedAt: new Date().toISOString(),
    });
    const shipUser = await baseRepo.createUser({
      email: 'shipper.fanout@homedecor.local',
      passwordHash: 'hash',
      fullName: 'Shipper Fanout',
      phone: '0901000200',
      role: 'CUSTOMER',
      privacyNoticeAcknowledgedAt: new Date().toISOString(),
    });
    const drvUser = await baseRepo.createUser({
      email: 'driver.fanout@homedecor.local',
      passwordHash: 'hash',
      fullName: 'Driver Fanout',
      phone: '0901000300',
      role: 'CUSTOMER',
      privacyNoticeAcknowledgedAt: new Date().toISOString(),
    });

    const tracked = [
      'listAuditLogsFiltered',
      'listAllOrders',
      'listProducts',
      'listCategories',
      'listCombos',
      'listUsersSafe',
      'listInventoryLogs',
      'listOutboxEvents',
      'listWebhookEvents',
      'listBankNotifications',
    ];
    let inFlight = 0;
    let peakInFlight = 0;
    const callCounts = Object.fromEntries(tracked.map((k) => [k, 0]));
    const spyRepo = { ...baseRepo };
    for (const prop of tracked) {
      const val = baseRepo[prop];
      if (typeof val !== 'function') continue;
      spyRepo[prop] = async (...args) => {
        callCounts[prop] += 1;
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 5));
        try {
          return await val.apply(baseRepo, args);
        } finally {
          inFlight -= 1;
        }
      };
    }

    const config = loadConfig({ NODE_ENV: 'test', STORAGE_DRIVER: 'memory', RATE_LIMIT_ENABLED: 'false' });
    const catalogService = createCatalogService({ repository: spyRepo, config });
    const checkoutAndOrderService = createCheckoutAndOrderService({ repository: spyRepo, catalogService, config });
    const fulfillmentService = createFulfillmentService({ repository: spyRepo, checkoutAndOrderService });
    const adminService = createAdminService({ repository: spyRepo, catalogService, fulfillmentService });

    await fulfillmentService.grantShipperRole(shipUser.id, { zone: 'Q1', actor: admin });
    await fulfillmentService.grantDriverRole(drvUser.id, { vehiclePlate: '51C-123.45', payloadKg: 1000, actor: admin });

    // Verify memory repo actions filter returns exact subset
    const subset = await baseRepo.listAuditLogsFiltered({
      actions: ['USER_SHIPPER_ROLE_GRANTED', 'USER_DRIVER_ROLE_GRANTED'],
      entityType: 'USER',
      limit: 50,
    });
    assert.equal(subset.length, 2);
    assert.ok(subset.every((r) => r.action === 'USER_SHIPPER_ROLE_GRANTED' || r.action === 'USER_DRIVER_ROLE_GRANTED'));

    const webController = createWebController({
      config,
      repository: spyRepo,
      catalogService,
      checkoutAndOrderService,
      adminService,
      fulfillmentService,
      authService: { isPasswordOtpRequired: () => false, getMaskedOtpEmail: () => '' },
      cartService: { getCart: async () => ({ itemCount: 0, items: [] }), buildCartSummary: async () => ({ itemCount: 0, items: [] }) },
    });

    // Reset counters right before renderAdmin
    peakInFlight = 0;
    for (const k of tracked) callCounts[k] = 0;

    let rendered = null;
    const req = {
      user: admin,
      query: {},
      headers: { host: '127.0.0.1:3000' },
      protocol: 'http',
      originalUrl: '/admin',
      correlationId: 'test-corr-id',
      get(h) { return this.headers[String(h).toLowerCase()]; },
    };
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      render(view, data) { rendered = { view, data }; return this; },
    };
    await webController.renderAdmin(req, res, (err) => { throw err; });

    assert.equal(res.statusCode, 200);
    assert.equal(rendered.view, 'admin');
    assert.equal(rendered.data.shippers.length, 1);
    assert.equal(rendered.data.drivers.length, 1);
    assert.equal(rendered.data.shippers[0].fullName, 'Shipper Fanout');
    assert.equal(rendered.data.drivers[0].fullName, 'Driver Fanout');
    assert.ok(peakInFlight <= 5, `Expected peakInFlight <= 5 to prevent TiDB queue saturation, got ${peakInFlight}`);
    assert.ok(callCounts.listAllOrders <= 2, `Expected <= 2 listAllOrders calls (sweep + dashboard), got ${callCounts.listAllOrders}`);
    assert.equal(callCounts.listUsersSafe, 1, 'listUsersSafe should be fetched once per GET /admin');
    assert.ok(callCounts.listAuditLogsFiltered <= 5, `Expected <= 5 audit queries (was 49+), got ${callCounts.listAuditLogsFiltered}`);
  });
});
