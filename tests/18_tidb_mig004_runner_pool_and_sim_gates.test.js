'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createRuntime } = require('../src/server');
const { loadConfig, isSimulationEnvironmentAllowed } = require('../src/config/env');
const {
  buildMysqlPoolConfig,
  FIXED_CONNECTION_LIMIT,
  TIDB_DEFAULT_REPO_CONNECTION_LIMIT,
  TIDB_MAX_REPO_CONNECTION_LIMIT,
} = require('../src/config/dbPool');
const {
  EXPECTED_MIGRATION_004_SHA256,
  assertPathOutsideRepo,
  buildMigration004Steps,
  runResumeSafeMigration004,
} = require('../ops/scripts/apply_tidb_mig004');
const {
  assertOutsideRepo: assertBackupOutsideRepo,
  computeCanonicalTableHash,
} = require('../ops/scripts/tidb_backup_and_verify');

function makeSyntheticGmailMsg({ id = 'msg-18-01', from = 'alert@bank.test', subject = 'Bien dong so du', authResults = 'mx.google.com; dkim=pass header.d=bank.test; spf=pass; dmarc=pass', bodyText }) {
  const headers = [
    { name: 'From', value: from },
    { name: 'Subject', value: subject },
    { name: 'Date', value: 'Sun, 20 Dec 2026 08:40:00 +0700' },
  ];
  if (authResults) {
    headers.push({ name: 'Authentication-Results', value: authResults });
  }
  return {
    id,
    snippet: bodyText,
    payload: {
      headers,
      body: {
        data: Buffer.from(`<html><body>${bodyText}</body></html>`, 'utf8').toString('base64url'),
      },
    },
  };
}

function makeFakeIntrospectState({ pre004 = true, appliedStepIds = [], driftStep = null } = {}) {
  const columns = new Map();
  const indexes = new Map();
  let hasBpnTable = false;
  let bpnFks = [];

  if (pre004) {
    columns.set('orders.payment_method', { type: "enum('cod','payos')", nullable: false, defaultVal: null });
    columns.set('payments.method', { type: "enum('cod','payos')", nullable: false, defaultVal: null });
    columns.set('payments.provider_mode', { type: "enum('cod_local','simulated_sandbox')", nullable: false, defaultVal: null });
  }
  const colDefs = {
    '01_orders_payment_method_enum': ['orders.payment_method', { type: "enum('cod','payos','bank_transfer_qr')", nullable: false, defaultVal: null }],
    '02_payments_method_enum': ['payments.method', { type: "enum('cod','payos','bank_transfer_qr')", nullable: false, defaultVal: null }],
    '03_payments_provider_mode_enum': ['payments.provider_mode', { type: "enum('cod_local','simulated_sandbox','payos_live','bank_qr_auto')", nullable: false, defaultVal: null }],
    '04_payments_add_payment_reference': ['payments.payment_reference', { type: 'varchar(64)', nullable: true, defaultVal: null }],
    '05_payments_add_payment_link_id': ['payments.payment_link_id', { type: 'varchar(128)', nullable: true, defaultVal: null }],
    '06_payments_add_payos_order_code': ['payments.payos_order_code', { type: 'bigintunsigned', nullable: true, defaultVal: null }],
    '07_payments_add_checkout_url': ['payments.checkout_url', { type: 'varchar(512)', nullable: true, defaultVal: null }],
    '08_payments_add_qr_code': ['payments.qr_code', { type: 'text', nullable: true, defaultVal: null }],
    '09_payments_add_bank_bin': ['payments.bank_bin', { type: 'varchar(16)', nullable: true, defaultVal: null }],
    '10_payments_add_beneficiary_account_masked': ['payments.beneficiary_account_masked', { type: 'varchar(32)', nullable: true, defaultVal: null }],
    '11_payments_add_reconciliation_source': ['payments.reconciliation_source', { type: "enum('none','payos_webhook','bank_webhook','gmail_api','admin_manual')", nullable: false, defaultVal: 'NONE' }],
    '12_payments_add_expires_at': ['payments.expires_at', { type: 'datetime(3)', nullable: true, defaultVal: null }],
  };
  const idxDefs = {
    '13_payments_uq_payment_reference': ['payments.uq_payments_payment_reference', { unique: true, cols: ['payment_reference'] }],
    '14_payments_uq_payment_link_id': ['payments.uq_payments_payment_link_id', { unique: true, cols: ['payment_link_id'] }],
    '15_payments_uq_payos_order_code': ['payments.uq_payments_payos_order_code', { unique: true, cols: ['payos_order_code'] }],
  };
  const bpnCols = [
    ['source_event_id', 'varchar(160)', false],
    ['source', "enum('bank_webhook','gmail_api')", false],
    ['bank_transaction_id', 'varchar(128)', true],
    ['direction', "enum('incoming','outgoing','unknown')", false],
    ['amount_vnd', 'bigint', true],
    ['payment_reference', 'varchar(64)', true],
    ['recipient_account_hash', 'char(64)', true],
    ['sender_trusted', 'tinyint(1)', false],
    ['payload_hash', 'char(64)', false],
    ['outcome', "enum('applied','duplicate_source_event','duplicate_bank_tx','untrusted_source','ignored_outgoing','wrong_beneficiary','unmatched_reference','amount_mismatch','payment_expired','order_not_eligible','manual_review')", false],
    ['order_id', 'varchar(36)', true],
    ['occurred_at', 'datetime(3)', true],
    ['received_at', 'datetime(3)', false],
  ];

  for (const id of appliedStepIds) {
    if (colDefs[id]) columns.set(colDefs[id][0], colDefs[id][1]);
    if (idxDefs[id]) indexes.set(idxDefs[id][0], idxDefs[id][1]);
    if (id === '16_create_bank_payment_notifications') {
      hasBpnTable = true;
      for (const [c, t, n] of bpnCols) columns.set(`bank_payment_notifications.${c}`, { type: t, nullable: n, defaultVal: null });
      indexes.set('bank_payment_notifications.PRIMARY', { unique: true, cols: ['source_event_id'] });
      bpnFks = [{ CONSTRAINT_NAME: 'fk_bpn_order', COLUMN_NAME: 'order_id', REFERENCED_TABLE_NAME: 'orders', DELETE_RULE: 'RESTRICT' }];
    }
  }
  if (driftStep === '04_payments_add_payment_reference') {
    columns.set('payments.payment_reference', { type: 'varchar(32)', nullable: false, defaultVal: null });
  }
  return { columns, indexes, hasBpnTable, bpnFks, applyStep(id) {
    if (colDefs[id]) columns.set(colDefs[id][0], colDefs[id][1]);
    if (idxDefs[id]) indexes.set(idxDefs[id][0], idxDefs[id][1]);
    if (id === '16_create_bank_payment_notifications') {
      this.hasBpnTable = true;
      for (const [c, t, n] of bpnCols) columns.set(`bank_payment_notifications.${c}`, { type: t, nullable: n, defaultVal: null });
      indexes.set('bank_payment_notifications.PRIMARY', { unique: true, cols: ['source_event_id'] });
      this.bpnFks = [{ CONSTRAINT_NAME: 'fk_bpn_order', COLUMN_NAME: 'order_id', REFERENCED_TABLE_NAME: 'orders', DELETE_RULE: 'RESTRICT' }];
    }
  } };
}

async function startRuntimeServer(envOverrides) {
  const rt = createRuntime({ env: { PORT: '0', RATE_LIMIT_ENABLED: 'false', ...envOverrides } });
  const server = http.createServer(rt.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    rt,
    baseUrl,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await rt.shutdown('TEST_DONE');
    },
  };
}

class Jar {
  constructor() { this.map = new Map(); }
  ingest(res) {
    for (const raw of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const pair = raw.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) this.map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  header() { return Array.from(this.map.entries()).map(([k, v]) => `${k}=${v}`).join('; '); }
}

async function httpJson(baseUrl, jar, pathname, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (jar && jar.header()) headers.cookie = jar.header();
  let body = opts.body;
  if (body && typeof body === 'object') {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method: opts.method || 'GET', headers, body });
  if (jar) jar.ingest(res);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, headers: res.headers, text, json };
}

describe('18 — HDS-MASTER-02 (Canonical TiDB 004, Resume-Safe Runner, Pool Budget 2+1, Sim Gates & Polish)', () => {
  it('18.1 Official TiDB migration 004 has 18 single-action statements and matches locked SHA-256', () => {
    const plan = buildMigration004Steps();
    assert.equal(plan.checksumSha256, EXPECTED_MIGRATION_004_SHA256);
    assert.equal(plan.statementCount, 18);
    assert.equal(plan.ddlSteps.length, 16);
    const bpnSql = plan.ddlSteps[15].sql;
    assert.doesNotMatch(bpnSql, /CREATE\s+TRIGGER/i);
    assert.doesNotMatch(bpnSql, /\b(raw_email|email_body|html_body|oauth_token|account_number)\b/i);
    assert.throws(
      () => assertPathOutsideRepo(path.resolve(__dirname, '..', 'tmp-checkpoint.json'), 'checkpointFile'),
      (err) => err && err.code === 'CHECKPOINT_INSIDE_REPO_FORBIDDEN'
    );
    assert.throws(
      () => assertBackupOutsideRepo(path.resolve(__dirname, '..', 'tmp-backup.json')),
      (err) => err && err.code === 'BACKUP_INSIDE_REPO_FORBIDDEN'
    );
  });

  it('18.2 Resume-safe runner: full run, partial resume skip, drift fail-closed & schema_migrations only at end', async () => {
    const plan = buildMigration004Steps();
    const tmpCp = path.join(os.tmpdir(), `hds-mig004-cp-${Date.now()}.json`);
    try {
      // (a) Full fresh run
      const stA = makeFakeIntrospectState({ pre004: true });
      const smRowsA = [];
      const resA = await runResumeSafeMigration004({
        dbName: 'hds_canary_mock',
        plan,
        checkpointFile: tmpCp,
        introspectFn: async () => stA,
        queryFn: async (sql) => {
          if (/SELECT version, checksum_sha256 FROM schema_migrations/i.test(sql)) return [smRowsA];
          if (/INSERT INTO schema_migrations/i.test(sql)) {
            smRowsA.push({ version: plan.version, checksum_sha256: plan.checksumSha256 });
            return [{ affectedRows: 1 }];
          }
          const matchedStep = plan.ddlSteps.find((s) => s.sql === sql);
          if (matchedStep) stA.applyStep(matchedStep.id);
          return [{ affectedRows: 0 }];
        },
      });
      assert.equal(resA.appliedCount, 16);
      assert.equal(resA.skippedCount, 0);
      assert.equal(smRowsA.length, 1);

      // (b) Partial resume (first 6 steps already applied)
      const first6 = plan.ddlSteps.slice(0, 6).map((s) => s.id);
      const stB = makeFakeIntrospectState({ pre004: false, appliedStepIds: first6 });
      const smRowsB = [];
      const executedB = [];
      const resB = await runResumeSafeMigration004({
        dbName: 'hds_canary_mock',
        plan,
        checkpointFile: tmpCp,
        introspectFn: async () => stB,
        queryFn: async (sql) => {
          if (/SELECT version, checksum_sha256 FROM schema_migrations/i.test(sql)) return [smRowsB];
          if (/INSERT INTO schema_migrations/i.test(sql)) {
            smRowsB.push({ version: plan.version, checksum_sha256: plan.checksumSha256 });
            return [{ affectedRows: 1 }];
          }
          const matchedStep = plan.ddlSteps.find((s) => s.sql === sql);
          if (matchedStep) {
            executedB.push(matchedStep.id);
            stB.applyStep(matchedStep.id);
          }
          return [{ affectedRows: 0 }];
        },
      });
      assert.equal(resB.skippedCount, 6);
      assert.equal(resB.appliedCount, 10);
      assert.equal(executedB.length, 10);
      assert.equal(smRowsB.length, 1);

      // (c) Drift detection aborts BEFORE schema_migrations insert
      const stC = makeFakeIntrospectState({
        pre004: false,
        appliedStepIds: plan.ddlSteps.slice(0, 3).map((s) => s.id),
        driftStep: '04_payments_add_payment_reference',
      });
      const smRowsC = [];
      await assert.rejects(
        () =>
          runResumeSafeMigration004({
            dbName: 'hds_canary_mock',
            plan,
            checkpointFile: tmpCp,
            introspectFn: async () => stC,
            queryFn: async (sql) => {
              if (/INSERT INTO schema_migrations/i.test(sql)) smRowsC.push({ inserted: true });
              return [[]];
            },
          }),
        (err) => err && err.code === 'MIGRATION_DEFINITION_DRIFT' && err.stepId === '04_payments_add_payment_reference'
      );
      assert.equal(smRowsC.length, 0);
    } finally {
      if (fs.existsSync(tmpCp)) fs.unlinkSync(tmpCp);
    }
  });

  it('18.3 PK-ordered canonical table row hash is deterministic regardless of input row order', () => {
    const h1 = computeCanonicalTableHash(
      [
        { id: 'b', b: 2, a: 'x' },
        { id: 'a', a: 'y', b: 1 },
      ],
      ['id']
    );
    const h2 = computeCanonicalTableHash(
      [
        { a: 'y', id: 'a', b: 1 },
        { b: 2, id: 'b', a: 'x' },
      ],
      ['id']
    );
    const h3 = computeCanonicalTableHash(
      [
        { id: 'a', a: 'CHANGED', b: 1 },
        { id: 'b', b: 2, a: 'x' },
      ],
      ['id']
    );
    assert.equal(h1, h2);
    assert.notEqual(h1, h3);
  });

  it('18.4 Pool budget: mysql stays locked at 10; tidb defaults to 2 repo + 1 readiness = 3 and bounds overrides', () => {
    // MySQL baseline unchanged
    assert.equal(buildMysqlPoolConfig({ dialect: 'mysql' }).mysqlPoolConfig.connectionLimit, FIXED_CONNECTION_LIMIT);
    assert.throws(
      () => buildMysqlPoolConfig({ dialect: 'mysql', connectionLimit: 2 }),
      (err) => err && err.code === 'INVALID_POOL_CONFIGURATION_INVARIANT'
    );

    // TiDB default 2 repo + 1 readiness = 3
    assert.equal(TIDB_DEFAULT_REPO_CONNECTION_LIMIT, 2);
    assert.equal(TIDB_MAX_REPO_CONNECTION_LIMIT, 5);
    assert.equal(buildMysqlPoolConfig({ dialect: 'tidb' }).mysqlPoolConfig.connectionLimit, 2);
    assert.throws(
      () => buildMysqlPoolConfig({ dialect: 'tidb', connectionLimit: 6 }),
      (err) => err && err.code === 'INVALID_POOL_CONFIGURATION_INVARIANT'
    );

    const tidbCfg = loadConfig({
      NODE_ENV: 'test',
      STORAGE_DRIVER: 'memory',
      DB_DIALECT: 'tidb',
    });
    assert.equal(tidbCfg.db.connectionLimit, 2);
    assert.equal(tidbCfg.db.readinessConnectionLimit, 1);
    assert.equal(tidbCfg.db.connectionLimit + tidbCfg.db.readinessConnectionLimit, 3);

    assert.throws(
      () => loadConfig({ NODE_ENV: 'test', STORAGE_DRIVER: 'memory', DB_DIALECT: 'tidb', DB_CONNECTION_LIMIT: '6' }),
      /DB_CONNECTION_LIMIT/
    );
    assert.throws(
      () => loadConfig({ NODE_ENV: 'test', STORAGE_DRIVER: 'memory', DB_DIALECT: 'tidb', DB_READINESS_CONNECTION_LIMIT: '3' }),
      /DB_READINESS_CONNECTION_LIMIT/
    );
  });

  it('18.5 Strict fail-closed simulation environment guard rejects missing/empty/prod VERCEL_ENV', () => {
    assert.equal(isSimulationEnvironmentAllowed({ nodeEnv: 'production', vercelEnv: 'preview', isVercel: true }), true);
    assert.equal(isSimulationEnvironmentAllowed({ nodeEnv: 'development', vercelEnv: null, isVercel: false }), true);
    assert.equal(isSimulationEnvironmentAllowed({ nodeEnv: 'test', vercelEnv: '', isVercel: false }), true);

    // Every ambiguous or production case MUST fail closed
    assert.equal(isSimulationEnvironmentAllowed({ nodeEnv: 'production', vercelEnv: 'production', isVercel: true }), false);
    assert.equal(isSimulationEnvironmentAllowed({ nodeEnv: 'production', vercelEnv: null, isVercel: false }), false);
    assert.equal(isSimulationEnvironmentAllowed({ nodeEnv: 'production', vercelEnv: '', isVercel: false }), false);
    assert.equal(isSimulationEnvironmentAllowed({ nodeEnv: 'development', vercelEnv: null, isVercel: true }), false);
    assert.equal(isSimulationEnvironmentAllowed({ nodeEnv: 'development', vercelEnv: 'production', isVercel: false }), false);
    assert.equal(isSimulationEnvironmentAllowed({ nodeEnv: 'development', vercelEnv: 'development', isVercel: true }), false);

    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'production',
          COOKIE_SECURE: 'true',
          SESSION_SECRET: 'x'.repeat(40),
          PORT: '3000',
          BANK_QR_SIMULATION_ENABLED: 'true',
          FEATURE_BANK_TRANSFER_QR: 'true',
          BANK_QR_BIN: '970436',
          BANK_QR_ACCOUNT_NUMBER: '000012345678',
        }),
      /BANK_QR_SIMULATION_ENABLED/
    );
  });

  it('18.6 Utility routes emit zero hds_sid cookie & /health/ready reports driver + dialect clearly', async () => {
    const srv = await startRuntimeServer({
      NODE_ENV: 'development',
      STORAGE_DRIVER: 'memory',
      DB_DIALECT: 'tidb',
    });
    try {
      for (const p of ['/health/live', '/health/ready', '/robots.txt', '/sitemap.xml']) {
        const res = await httpJson(srv.baseUrl, null, p);
        assert.equal(res.status, 200, `${p} must be 200`);
        const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
        assert.equal(
          setCookies.some((c) => c.startsWith('hds_sid=')),
          false,
          `${p} must NOT emit hds_sid cookie`
        );
      }
      const ready = await httpJson(srv.baseUrl, null, '/health/ready');
      assert.equal(ready.json.checks.storage.driver, 'memory');
      assert.equal(ready.json.checks.storage.dialect, null);
    } finally {
      await srv.close();
    }
  });

  it('18.7 Admin Gmail simulation route enforces RBAC, CSRF, env gate, settles Bank QR & populates reconciliation ledger', async () => {
    const srv = await startRuntimeServer({
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      PORT: '3000',
      COOKIE_SECURE: 'false',
      SESSION_SECRET: 's'.repeat(40),
      STORAGE_DRIVER: 'memory',
      FEATURE_BANK_TRANSFER_QR: 'true',
      BANK_QR_SIMULATION_ENABLED: 'true',
      BANK_QR_BIN: '970436',
      BANK_QR_ACCOUNT_NUMBER: '000012345678',
      BANK_EMAIL_TRUSTED_SENDERS: 'alert@bank.test',
      PAYOS_MODE: 'simulated',
      PAYOS_LIVE_ENABLED: 'false',
    }).catch(() => null);
    // In NODE_ENV=production COOKIE_SECURE=false is rejected by env validator; run with development local env (no VERCEL)
    assert.equal(srv, null);

    const localSrv = await startRuntimeServer({
      NODE_ENV: 'development',
      STORAGE_DRIVER: 'memory',
      FEATURE_BANK_TRANSFER_QR: 'true',
      BANK_QR_SIMULATION_ENABLED: 'true',
      BANK_QR_BIN: '970436',
      BANK_QR_ACCOUNT_NUMBER: '000012345678',
      BANK_EMAIL_TRUSTED_SENDERS: 'alert@bank.test',
      PAYOS_MODE: 'simulated',
      PAYOS_LIVE_ENABLED: 'false',
    });
    try {
      // Unauthenticated without CSRF -> 403 CSRF_TOKEN_INVALID; with CSRF -> 401
      const unauthNoCsrf = await httpJson(localSrv.baseUrl, null, '/api/v1/admin/payments/simulate-gmail-notification', {
        method: 'POST',
        body: { message: {} },
      });
      assert.equal(unauthNoCsrf.status, 403);
      const anonJar = new Jar();
      const anonMe = await httpJson(localSrv.baseUrl, anonJar, '/api/v1/auth/me');
      const unauth = await httpJson(localSrv.baseUrl, anonJar, '/api/v1/admin/payments/simulate-gmail-notification', {
        method: 'POST',
        headers: { 'x-csrf-token': anonMe.json.csrfToken },
        body: { message: {} },
      });
      assert.equal(unauth.status, 401);

      // Customer login -> checkout BANK_TRANSFER_QR -> verify TEST_SIMULATED label & forbidden simulation access (403)
      const custJar = new Jar();
      const me0 = await httpJson(localSrv.baseUrl, custJar, '/api/v1/auth/me');
      const custLogin = await httpJson(localSrv.baseUrl, custJar, '/api/v1/auth/login', {
        method: 'POST',
        headers: { 'x-csrf-token': me0.json.csrfToken },
        body: { email: 'customer@homedecor.local', password: 'CustomerRC#2026!' },
      });
      assert.equal(custLogin.status, 200);
      const custCsrf = custLogin.json.csrfToken;

      const custSimAttempt = await httpJson(localSrv.baseUrl, custJar, '/api/v1/admin/payments/simulate-gmail-notification', {
        method: 'POST',
        headers: { 'x-csrf-token': custCsrf },
        body: { message: {} },
      });
      assert.equal(custSimAttempt.status, 403);

      await httpJson(localSrv.baseUrl, custJar, '/api/v1/cart/items', {
        method: 'POST',
        headers: { 'x-csrf-token': custCsrf },
        body: { productId: 'p-03', quantity: 1 },
      });
      const co = await httpJson(localSrv.baseUrl, custJar, '/api/v1/checkout', {
        method: 'POST',
        headers: { 'x-csrf-token': custCsrf, 'idempotency-key': 'idem-sim-18-0001' },
        body: {
          paymentMethod: 'BANK_TRANSFER_QR',
          recipientName: 'Test Buyer',
          phone: '0912345678',
          address: '123 Duong Le Loi, Quan 1, TP HCM',
          province: 'TP. Hồ Chí Minh',
        },
      });
      assert.equal(co.status, 201);
      assert.equal(co.json.payment.qualificationNotice, 'BANK_QR_TEST_SIMULATED_ONLY');
      const paymentRef = co.json.payment.paymentReference;
      const amountVnd = co.json.order.finalAmountVnd;

      // Admin login -> simulate Gmail notification -> missing CSRF fails 403, valid CSRF settles 200
      const admJar = new Jar();
      const admMe0 = await httpJson(localSrv.baseUrl, admJar, '/api/v1/auth/me');
      const admLogin = await httpJson(localSrv.baseUrl, admJar, '/api/v1/auth/login', {
        method: 'POST',
        headers: { 'x-csrf-token': admMe0.json.csrfToken },
        body: { email: 'admin@homedecor.local', password: 'AdminRC#2026!' },
      });
      assert.equal(admLogin.status, 200);
      const admCsrf = admLogin.json.csrfToken;

      const noCsrf = await httpJson(localSrv.baseUrl, admJar, '/api/v1/admin/payments/simulate-gmail-notification', {
        method: 'POST',
        body: { message: {} },
      });
      assert.equal(noCsrf.status, 403);

      // Missing Authentication-Results header MUST be rejected as UNTRUSTED_SOURCE
      const untrustedMsg = makeSyntheticGmailMsg({
        id: 'msg-sim-18-untrusted',
        from: 'alert@bank.test',
        authResults: null,
        bodyText: `TK 000012345678 +${amountVnd} VND. ND: ${paymentRef}. Ma GD: FTSIM18BAD.`,
      });
      const untrustedRes = await httpJson(localSrv.baseUrl, admJar, '/api/v1/admin/payments/simulate-gmail-notification', {
        method: 'POST',
        headers: { 'x-csrf-token': admCsrf },
        body: { message: untrustedMsg },
      });
      assert.equal(untrustedRes.status, 200);
      assert.equal(untrustedRes.json.outcome, 'UNTRUSTED_SOURCE');

      const simMsg = makeSyntheticGmailMsg({
        id: 'msg-sim-18-ok',
        from: 'alert@bank.test',
        bodyText: `TK 000012345678 +${amountVnd} VND. ND: ${paymentRef}. Ma GD: FTSIM18001.`,
      });
      const simRes = await httpJson(localSrv.baseUrl, admJar, '/api/v1/admin/payments/simulate-gmail-notification', {
        method: 'POST',
        headers: { 'x-csrf-token': admCsrf },
        body: { message: simMsg },
      });
      assert.equal(simRes.status, 200);
      assert.equal(simRes.json.simulated, true);
      assert.equal(simRes.json.environmentTag, 'TEST_SIMULATED');
      assert.equal(simRes.json.outcome, 'APPLIED');

      // Reconciliation report & /admin SSR include bank notification ledger + TEST / SIMULATED badge (no raw HTML persisted)
      const recon = await httpJson(localSrv.baseUrl, admJar, '/api/v1/admin/reconciliation/report');
      assert.equal(recon.status, 200);
      assert.equal(recon.json.environmentTag, 'TEST_SIMULATED');
      assert.equal(recon.json.bankNotificationSummary.available, true);
      assert.equal(recon.json.bankNotificationSummary.applied, 1);
      assert.equal(recon.json.bankNotificationSummary.untrustedSource, 1);
      assert.equal(recon.json.bankNotifications.length, 2);
      assert.doesNotMatch(JSON.stringify(recon.json.bankNotifications), /<html>/i);

      const adminPage = await httpJson(localSrv.baseUrl, admJar, '/admin');
      assert.equal(adminPage.status, 200);
      assert.match(adminPage.text, /TEST \/ SIMULATED/);
      assert.match(adminPage.text, /FTSIM18001/);

      // Audit log captured simulated marker without leaking raw body
      const logs = await localSrv.rt.services.repository.listAuditLogs({ limit: 50 });
      const simAudit = logs.find((l) => l.action === 'ADMIN_GMAIL_NOTIFICATION_SIMULATED');
      assert.ok(simAudit, 'Expected ADMIN_GMAIL_NOTIFICATION_SIMULATED audit log');
      assert.equal(simAudit.metadata.simulated, true);
      assert.equal(simAudit.metadata.environmentTag, 'TEST_SIMULATED');
    } finally {
      await localSrv.close();
    }
  });
});
