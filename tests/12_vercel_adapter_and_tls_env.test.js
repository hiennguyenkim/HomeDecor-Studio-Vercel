'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, sanitizeConfigForLog } = require('../src/config/env');
const { signPayOsPaymentWebhookData } = require('../src/infra/payosLiveAdapter');
const vercelHandler = require('../api/index');
const { main: buildStatic } = require('../scripts/prepare-vercel-static');

const ROOT = path.resolve(__dirname, '..');
const SYNTH_CA_PEM =
  '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArcvercelca\n-----END CERTIFICATE-----\n';
const SYNTH_PRIVATE_KEY =
  '-----BEGIN PRIVATE KEY-----\nNEVER_ALLOW_THIS\n-----END PRIVATE KEY-----\n';

function startHandlerServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => vercelHandler(req, res));
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('12 — HDS-VERCEL-01 (Serverless Adapter, DB_SSL_CA_PEM, Static Build, APP_BASE_URL & PayOS Gate)', () => {
  const savedEnv = { ...process.env };

  afterEach(async () => {
    vercelHandler.__resetForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  it('12.1 api/index.js serves HTTP routes without listen() and reuses singleton runtime on warm calls', async () => {
    process.env.NODE_ENV = 'development';
    process.env.STORAGE_DRIVER = 'memory';
    process.env.DB_ENABLED = 'false';
    process.env.TRUST_PROXY = '1';
    process.env.RATE_LIMIT_ENABLED = 'false';
    process.env.PAYOS_MODE = 'simulated';
    process.env.PAYOS_WEBHOOK_SECRET = 'vercel-test-webhook-secret-32-chars';

    const { server, baseUrl } = await startHandlerServer();
    try {
      const live = await fetch(`${baseUrl}/health/live`);
      assert.equal(live.status, 200);
      const liveJson = await live.json();
      assert.equal(liveJson.status, 'ALIVE');

      const rt1 = vercelHandler.getVercelRuntime();
      const home = await fetch(`${baseUrl}/`);
      assert.equal(home.status, 200);
      const homeHtml = await home.text();
      assert.match(homeHtml, /HomeDecor Studio/);

      const studio = await fetch(`${baseUrl}/studio`);
      assert.equal(studio.status, 200);
      const studioHtml = await studio.text();
      assert.match(studioHtml, /draftJson schemaVersion: 2/);

      const rt2 = vercelHandler.getVercelRuntime();
      assert.strictEqual(rt1, rt2, 'Expected warm invocation singleton runtime reuse');
      assert.equal(rt1.server.listening, false, 'Vercel adapter must NOT bind a TCP listener');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('12.2 Official PayOS v2 webhook verifies HMAC signature through api/index.js (raw/canonical data preserved)', async () => {
    const secret = 'vercel-payos-webhook-secret-32chars';
    process.env.NODE_ENV = 'development';
    process.env.STORAGE_DRIVER = 'memory';
    process.env.DB_ENABLED = 'false';
    process.env.PAYOS_MODE = 'simulated';
    process.env.PAYOS_WEBHOOK_SECRET = secret;
    process.env.RATE_LIMIT_ENABLED = 'false';

    const { server, baseUrl } = await startHandlerServer();
    try {
      const data = {
        orderCode: 999999,
        amount: 100000,
        description: 'MISSING',
        reference: 'REF-VERCEL-TEST-01',
        transactionDateTime: '2026-12-20 03:00:00',
        currency: 'VND',
        paymentLinkId: 'plink_vercel_01',
        code: '00',
        desc: 'success',
      };
      // Bad signature -> 401
      const bad = await fetch(`${baseUrl}/api/v1/webhooks/payos/v2`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: '00', desc: 'success', success: true, data, signature: '0'.repeat(64) }),
      });
      assert.equal(bad.status, 401);

      // Valid signature for non-existent order -> passes HMAC check and fails at 404 ORDER_NOT_FOUND
      const validSig = signPayOsPaymentWebhookData(data, secret);
      const missingOrd = await fetch(`${baseUrl}/api/v1/webhooks/payos/v2`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: '00', desc: 'success', success: true, data, signature: validSig }),
      });
      assert.equal(missingOrd.status, 404);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('12.3 env.js accepts DB_SSL_CA_PEM (escaped newlines) & DB_SSL_CA_PEM_BASE64, redacts PEM from logs, rejects private keys', () => {
    const baseProdEnv = {
      NODE_ENV: 'production',
      PORT: '3100',
      SESSION_SECRET: 'prod-vercel-session-secret-32plus-chars',
      PAYOS_WEBHOOK_SECRET: 'prod-vercel-payos-webhook-secret-32chars',
      RATE_LIMIT_STORE: 'upstash_redis',
      UPSTASH_REDIS_REST_URL: 'https://redis.example.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'upstash-prod-token-explicit-9876543210',
      COOKIE_SECURE: 'true',
      STORAGE_DRIVER: 'mysql',
      DB_ENABLED: 'true',
      DB_HOST: 'mysql.example.com',
      DB_USER: 'hds_app',
      DB_PASSWORD: 'strong-secret-password',
      DB_NAME: 'hds_vercel_demo',
      DB_SSL: 'true',
      DB_SSL_VERIFY_IDENTITY: 'true',
      TRUST_PROXY: '1',
      APP_BASE_URL: 'https://homedecor-studio.vercel.app',
    };

    const cfgRaw = loadConfig({ ...baseProdEnv, DB_SSL_CA_PEM: SYNTH_CA_PEM.replace(/\n/g, '\\n') });
    assert.equal(cfgRaw.db.sslCaPem.includes('BEGIN CERTIFICATE'), true);
    assert.equal(cfgRaw.server.appBaseUrl, 'https://homedecor-studio.vercel.app');
    assert.equal(sanitizeConfigForLog(cfgRaw).db.sslCaConfigured, true);
    assert.equal(JSON.stringify(sanitizeConfigForLog(cfgRaw)).includes('MIIBIjAN'), false);

    const cfgB64 = loadConfig({
      ...baseProdEnv,
      DB_SSL_CA_PEM_BASE64: Buffer.from(SYNTH_CA_PEM, 'utf8').toString('base64'),
    });
    assert.equal(cfgB64.db.sslCaPem.includes('BEGIN CERTIFICATE'), true);

    assert.throws(
      () => loadConfig({ ...baseProdEnv, DB_SSL_CA_PEM: SYNTH_PRIVATE_KEY }),
      /private key/i
    );
    assert.throws(
      () => loadConfig({ ...baseProdEnv, DB_SSL_CA_PEM_BASE64: Buffer.from(SYNTH_PRIVATE_KEY, 'utf8').toString('base64') }),
      /private key/i
    );
    assert.throws(
      () => loadConfig({ ...baseProdEnv, DB_SSL_CA_PEM: '', DB_SSL_CA_PEM_BASE64: '', DB_SSL_CA_PATH: '' }),
      /DB_SSL_CA_PATH|DB_SSL_CA_PEM/
    );
    assert.throws(
      () => loadConfig({ ...baseProdEnv, DB_SSL_CA_PEM: SYNTH_CA_PEM, APP_BASE_URL: 'http://insecure.example.com' }),
      /APP_BASE_URL/
    );
  });

  it('12.4 prepare-vercel-static populates top-level public/ with CSS, JS, favicon, and Fabric.js bundle', () => {
    buildStatic();
    for (const rel of [
      'public/css/studio.css',
      'public/js/app.js',
      'public/js/studio.js',
      'public/favicon.svg',
      'public/vendor/fabric.min.js',
    ]) {
      const abs = path.join(ROOT, rel);
      assert.ok(fs.existsSync(abs), `Missing Vercel static output: ${rel}`);
      assert.ok(fs.statSync(abs).size > 100, `Unexpected tiny file: ${rel}`);
    }
  });

  it('12.5 vercel.json configures Fluid Compute, EJS includeFiles, static buildCommand, and no Edge runtime', () => {
    const vj = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
    assert.equal(vj.fluid, true);
    assert.equal(vj.buildCommand, 'npm run build');
    assert.match(vj.functions['api/index.js'].includeFiles, /src\/views/);
    assert.equal(JSON.stringify(vj).includes('"edge"'), false);
  });

  it('12.6 Draft PayOS Live migration 004 exists outside database/migrations/ and MySQL Live remains fail-closed', async () => {
    const mig004 = path.join(ROOT, 'docs/proposed_migrations/004_unified_payments_bank_qr_and_payos_live.sql');
    const down004 = path.join(ROOT, 'docs/proposed_migrations/004_down.sql');
    assert.ok(fs.existsSync(mig004));
    assert.ok(fs.existsSync(down004));
    assert.equal(fs.existsSync(path.join(ROOT, 'database/migrations/004_unified_payments_bank_qr_and_payos_live.sql')), false);
    assert.match(fs.readFileSync(mig004, 'utf8'), /PAYOS_LIVE/);
    assert.match(fs.readFileSync(mig004, 'utf8'), /BANK_TRANSFER_QR/);
    assert.match(fs.readFileSync(mig004, 'utf8'), /bank_payment_notifications/);
    assert.match(fs.readFileSync(mig004, 'utf8'), /payment_link_id/);
    assert.match(fs.readFileSync(mig004, 'utf8'), /payos_order_code/);

    const { createPaymentGatewayService } = require('../src/services/paymentGatewayService');
    const cfg = loadConfig({
      NODE_ENV: 'production',
      PORT: '3100',
      SESSION_SECRET: 'prod-vercel-session-secret-32plus-chars',
      PAYOS_WEBHOOK_SECRET: 'prod-vercel-payos-webhook-secret-32chars',
      RATE_LIMIT_STORE: 'upstash_redis',
      UPSTASH_REDIS_REST_URL: 'https://redis.example.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'upstash-prod-token-explicit-9876543210',
      COOKIE_SECURE: 'true',
      STORAGE_DRIVER: 'mysql',
      DB_ENABLED: 'true',
      DB_USER: 'hds_app',
      DB_PASSWORD: 'strong-secret-password',
      DB_NAME: 'hds_vercel_demo',
      DB_SSL: 'true',
      DB_SSL_CA_PEM: SYNTH_CA_PEM,
      DB_SSL_VERIFY_IDENTITY: 'true',
      PAYOS_MODE: 'live',
      PAYOS_LIVE_ENABLED: 'true',
      PAYOS_CLIENT_ID: 'client-id-dummy',
      PAYOS_API_KEY: 'api-key-dummy',
      PAYOS_CHECKSUM_KEY: 'checksum-key-dummy',
      FINANCE_LIVE_SIGNOFF_REF: 'REF-SIGN-001',
    });
    const svc = createPaymentGatewayService({ repository: {}, config: cfg });
    await assert.rejects(
      () =>
        svc.prepareCheckoutPayment({
          orderId: 'ord-1',
          orderCode: 'HDS-TEST-01',
          paymentMethod: 'PAYOS',
          amountVnd: '100000',
        }),
      (err) => err && err.code === 'ZERO_DDL_PAYMENTS_SCHEMA_LIMITATION' && err.statusCode === 503
    );
  });
});
