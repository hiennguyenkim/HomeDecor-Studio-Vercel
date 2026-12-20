'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig, sanitizeConfigForLog } = require('../src/config/env');
const { createPaymentGatewayService } = require('../src/services/paymentGatewayService');
const { createMysqlStoreRepository } = require('../src/repositories/mysqlStoreRepository');
const {
  verifyGooglePubSubOidcJwt,
  createGmailReadonlyClient,
} = require('../src/infra/gmailOidcAndApiClient');
const { createUpstashRedisRateLimitStore } = require('../src/infra/distributedRateLimitStore');
const { createRateLimitMiddleware } = require('../src/middlewares/rateLimitMiddleware');
const {
  assertSafeStorageKey,
  createHttpSignedObjectStorageAdapter,
} = require('../src/infra/privateObjectStorageAdapter');
const { createMetricsRegistry } = require('../src/infra/metricsRegistry');
const { createHealthController } = require('../src/controllers/healthController');
const { createRouter } = require('../src/routes');
const {
  MIGRATION_004_VERSION,
  CANONICAL_TIDB_004_SHA256,
  verifyPayOsLiveSchema004,
} = require('../src/infra/payosSchemaVerifier');
const { validateTarget, runLoadTest } = require('../ops/scripts/load_test_runner');

const BASE_PROD_ENV = Object.freeze({
  NODE_ENV: 'production',
  PORT: '3100',
  COOKIE_SECURE: 'true',
  SESSION_SECRET: 'prod-session-secret-explicitly-32plus-chars',
  PAYOS_WEBHOOK_SECRET: 'prod-payos-webhook-secret-explicit-32chars',
  RATE_LIMIT_STORE: 'upstash_redis',
  UPSTASH_REDIS_REST_URL: 'https://redis.example.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'upstash-prod-token-explicit-9876543210',
});

function signTestRs256Jwt({ header, payload, privateKey }) {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${h}.${p}`, 'ascii');
  signer.end();
  const sig = signer.sign(privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

describe('HDS-MASTER-02 Track 1: Production Prep & Security Hardening', () => {
  it('19.1 env.js Catch #7 rejects default PAYOS_WEBHOOK_SECRET in production & Catch #8 hardens Bank QR / PubSub OIDC', () => {
    // Catch #7: default dev PAYOS_WEBHOOK_SECRET must fail-fast in production
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'production',
          PORT: '3100',
          COOKIE_SECURE: 'true',
          SESSION_SECRET: 'prod-session-secret-explicitly-32plus-chars',
        }),
      /PAYOS_WEBHOOK_SECRET/
    );

    // Explicit non-default secret passes
    const valid = loadConfig({ ...BASE_PROD_ENV });
    assert.equal(valid.payments.payosLiveSchema004Verified, false);

    // Catch #8: production Bank QR without simulation requires webhook secret OR Gmail OIDC channel
    assert.throws(
      () =>
        loadConfig({
          ...BASE_PROD_ENV,
          FEATURE_BANK_TRANSFER_QR: 'true',
          BANK_QR_BIN: '970436',
          BANK_QR_ACCOUNT_NUMBER: '012345678901',
        }),
      /BANK_WEBHOOK_SECRET/
    );

    // Production Gmail Pub/Sub requires OIDC verification + audience + service account
    assert.throws(
      () =>
        loadConfig({
          ...BASE_PROD_ENV,
          GMAIL_PUBSUB_EXPECTED_EMAIL: 'bank-alerts@example.com',
        }),
      /GMAIL_PUBSUB_VERIFY_OIDC/
    );

    // Valid Bank QR + OIDC + Redis + S3 config redacts all secrets cleanly
    const full = loadConfig({
      ...BASE_PROD_ENV,
      FEATURE_BANK_TRANSFER_QR: 'true',
      BANK_QR_BIN: '970436',
      BANK_QR_ACCOUNT_NUMBER: '012345678901',
      BANK_EMAIL_TRUSTED_SENDERS: 'alerts@vcb.example',
      GMAIL_PUBSUB_EXPECTED_EMAIL: 'bank-alerts@example.com',
      GMAIL_PUBSUB_VERIFY_OIDC: 'true',
      GMAIL_PUBSUB_OIDC_AUDIENCE: 'https://api.example.com/api/v1/webhooks/gmail-pubsub',
      GMAIL_PUBSUB_OIDC_SERVICE_ACCOUNT: 'pubsub-push@proj.iam.gserviceaccount.com',
      GMAIL_API_SYNC_ENABLED: 'true',
      GMAIL_OAUTH_CLIENT_ID: 'oauth-cid',
      GMAIL_OAUTH_CLIENT_SECRET: 'oauth-secret-redacted',
      GMAIL_OAUTH_REFRESH_TOKEN: 'oauth-refresh-redacted',
      RATE_LIMIT_STORE: 'upstash_redis',
      UPSTASH_REDIS_REST_URL: 'https://redis.example.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'redis-token-redacted',
      PRIVATE_UPLOAD_STORAGE_DRIVER: 's3_presigned_http',
      OBJECT_STORAGE_ENDPOINT: 'https://s3.example.com',
      OBJECT_STORAGE_BUCKET: 'hds-private-rooms',
      OBJECT_STORAGE_ACCESS_KEY_ID: 'ak-redacted',
      OBJECT_STORAGE_SECRET_ACCESS_KEY: 'sk-redacted',
    });
    const sanitized = JSON.stringify(sanitizeConfigForLog(full));
    assert.ok(!sanitized.includes('oauth-secret-redacted'));
    assert.ok(!sanitized.includes('oauth-refresh-redacted'));
    assert.ok(!sanitized.includes('redis-token-redacted'));
    assert.ok(!sanitized.includes('ak-redacted'));
    assert.ok(!sanitized.includes('sk-redacted'));
  });

  it('19.2 PAYOS_LIVE_SCHEMA_004_VERIFIED gates PayOS Live MySQL & mysqlStoreRepository persists link/code/url', async () => {
    const baseCfg = {
      storage: { driver: 'mysql' },
      server: { appBaseUrl: 'https://homedecor.example.vn' },
      payments: {
        payosMode: 'live',
        payosLiveEnabled: true,
        payosLiveSchema004Verified: false,
        financeLiveSignoffRef: 'FIN-APPROVED-001',
        payosClientId: 'cid',
        payosApiKey: 'akey',
        payosChecksumKey: 'ckey',
        payosApiBaseUrl: 'https://api-merchant.payos.vn',
        payosWebhookSecret: 'explicit-webhook-secret-32chars!!',
      },
    };

    // Default false stays fail-closed
    const pgBlocked = createPaymentGatewayService({ repository: {}, config: baseCfg });
    await assert.rejects(
      () =>
        pgBlocked.prepareCheckoutPayment({
          orderId: 'ord-1',
          orderCode: 'HDS-20261220-ABCDEF',
          paymentMethod: 'PAYOS',
          amountVnd: '1000000',
        }),
      (err) => err.code === 'ZERO_DDL_PAYMENTS_SCHEMA_LIMITATION' && err.statusCode === 503
    );

    // When schema 004 verified = true WITHOUT real DB verifier -> STILL fail-closed (503)
    const pgNoVerifier = createPaymentGatewayService({
      repository: {},
      config: {
        ...baseCfg,
        payments: { ...baseCfg.payments, payosLiveSchema004Verified: true },
      },
    });
    await assert.rejects(
      () =>
        pgNoVerifier.prepareCheckoutPayment({
          orderId: 'ord-1',
          orderCode: 'HDS-20261220-ABCDEF',
          paymentMethod: 'PAYOS',
          amountVnd: '1000000',
        }),
      (err) => err.code === 'PAYOS_LIVE_SCHEMA_VERIFIER_UNAVAILABLE' && err.statusCode === 503
    );

    // When schema 004 verified = true WITH mismatching DB verifier -> STILL fail-closed (503)
    const pgMismatch = createPaymentGatewayService({
      repository: {
        async verifyPayOsLiveSchema004() {
          return { ok: false, code: 'PAYOS_LIVE_SCHEMA_MISMATCH', reasons: ['MISSING_ENUM_VALUE:payments.provider_mode:PAYOS_LIVE'] };
        },
      },
      config: {
        ...baseCfg,
        payments: { ...baseCfg.payments, payosLiveSchema004Verified: true },
      },
    });
    await assert.rejects(
      () =>
        pgMismatch.prepareCheckoutPayment({
          orderId: 'ord-1',
          orderCode: 'HDS-20261220-ABCDEF',
          paymentMethod: 'PAYOS',
          amountVnd: '1000000',
        }),
      (err) => err.code === 'PAYOS_LIVE_SCHEMA_MISMATCH' && err.statusCode === 503
    );

    // When schema 004 verified = true AND real DB verifier passes -> calls live adapter and returns link metadata (mocked fetch)
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      assert.ok(String(url).startsWith('https://api-merchant.payos.vn/'));
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            code: '00',
            data: {
              checkoutUrl: 'https://pay.payos.vn/web/link-abc',
              paymentLinkId: 'plink-abc-123',
              qrCode: '000201010212...',
              orderCode: 123456789,
            },
          }),
        json: async () => ({
          code: '00',
          data: {
            checkoutUrl: 'https://pay.payos.vn/web/link-abc',
            paymentLinkId: 'plink-abc-123',
            qrCode: '000201010212...',
            orderCode: 123456789,
          },
        }),
      };
    };
    try {
      const pgReady = createPaymentGatewayService({
        repository: {
          async verifyPayOsLiveSchema004() {
            return { ok: true, code: 'PAYOS_LIVE_SCHEMA_VERIFIED' };
          },
        },
        config: {
          ...baseCfg,
          payments: { ...baseCfg.payments, payosLiveSchema004Verified: true },
        },
      });
      const prepared = await pgReady.prepareCheckoutPayment({
        orderId: 'ord-1',
        orderCode: 'HDS-20261220-ABCDEF',
        paymentMethod: 'PAYOS',
        amountVnd: '1000000',
      });
      assert.equal(prepared.providerMode, 'PAYOS_LIVE');
      assert.equal(prepared.paymentLinkId, 'plink-abc-123');
      assert.equal(prepared.checkoutUrl, 'https://pay.payos.vn/web/link-abc');
      assert.ok(prepared.payosOrderCode);
    } finally {
      global.fetch = origFetch;
    }

    // Verify mysqlStoreRepository persists payment_link_id / payos_order_code / checkout_url & maps PAYOS_LIVE back
    const capturedQueries = [];
    const fakeConn = {
      release() {},
      async query(sql, params) {
        capturedQueries.push({ sql: String(sql), params: params || [] });
        if (/SELECT \* FROM orders WHERE id = /i.test(sql)) {
          return [[{ id: 'ord-live-1', order_code: 'HDS-LIVE-1', user_id: 'u-1', status: 'PENDING', payment_method: 'PAYOS', total_amount_vnd: '1000000', discount_amount_vnd: '0', final_amount_vnd: '1000000', subtotal_amount_vnd: '1000000' }]];
        }
        if (/SELECT \* FROM order_items/i.test(sql)) return [[]];
        if (/SELECT \* FROM payments WHERE order_id/i.test(sql)) {
          return [[{
            id: 'pay-live-1',
            order_id: 'ord-live-1',
            method: 'PAYOS',
            provider_mode: 'PAYOS_LIVE',
            status: 'PENDING',
            amount_vnd: '1000000',
            payment_link_id: 'plink-abc-123',
            payos_order_code: '987654321',
            checkout_url: 'https://pay.payos.vn/web/link-abc',
          }]];
        }
        return [{ affectedRows: 1 }];
      },
    };
    const fakePool = {
      query: fakeConn.query,
      async getConnection() {
        return fakeConn;
      },
      async end() {},
    };
    const repo = createMysqlStoreRepository({ pool: fakePool, allowUnmanagedPoolForUnitTests: true });
    const created = await repo.withTransaction((tx) =>
      tx.createOrderWithItemsAndPayment({
        order: {
          id: 'ord-live-1',
          orderCode: 'HDS-LIVE-1',
          userId: 'u-1',
          status: 'PENDING',
          paymentMethod: 'PAYOS',
          subtotalAmountVnd: '1000000',
          discountAmountVnd: '0',
          finalAmountVnd: '1000000',
          shippingRecipientName: 'Test User',
          shippingPhone: '0901234567',
          shippingAddress: '123 Duong Le Loi, Q1, TP HCM',
          shippingProvince: 'TP.HCM',
          reconciliationStatus: 'PENDING',
          isLatePayment: false,
          expiresAt: null,
        },
        items: [],
        payment: {
          id: 'pay-live-1',
          method: 'PAYOS',
          providerMode: 'PAYOS_LIVE',
          status: 'PENDING',
          amountVnd: '1000000',
          paymentLinkId: 'plink-abc-123',
          payosOrderCode: 987654321,
          checkoutUrl: 'https://pay.payos.vn/web/link-abc',
          qrCode: '000201...',
        },
      })
    );
    const payInsert = capturedQueries.find((q) => /INSERT INTO payments/i.test(q.sql));
    assert.ok(payInsert, 'expected INSERT INTO payments');
    assert.ok(payInsert.sql.includes('payment_link_id'));
    assert.ok(payInsert.sql.includes('payos_order_code'));
    assert.ok(payInsert.sql.includes('checkout_url'));
    assert.ok(payInsert.params.includes('plink-abc-123'));
    assert.ok(payInsert.params.includes('987654321'));
    assert.ok(payInsert.params.includes('https://pay.payos.vn/web/link-abc'));
    assert.equal(created.payment.paymentLinkId, 'plink-abc-123');
    assert.equal(created.payment.payosOrderCode, 987654321);
    assert.equal(created.payment.checkoutUrl, 'https://pay.payos.vn/web/link-abc');
    assert.equal(created.payment.qualificationNotice, 'PAYOS_LIVE');
  });

  it('19.3 verifyGooglePubSubOidcJwt strictly validates RS256 signature, issuer, aud, service account & expiry', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid-1', alg: 'RS256', use: 'sig' };
    const fetchJwks = async () => [jwk];
    const nowSec = Math.floor(Date.now() / 1000);
    const aud = 'https://api.example.com/api/v1/webhooks/gmail-pubsub';
    const sa = 'pubsub-push@proj.iam.gserviceaccount.com';

    const validJwt = signTestRs256Jwt({
      header: { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' },
      payload: {
        iss: 'https://accounts.google.com',
        aud,
        email: sa,
        email_verified: true,
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
      privateKey,
    });
    const ok = await verifyGooglePubSubOidcJwt({
      authorizationHeader: `Bearer ${validJwt}`,
      expectedAudience: aud,
      expectedServiceAccount: sa,
      fetchJwks,
      nowSec,
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.email, sa);

    // Expired token rejected
    const expiredJwt = signTestRs256Jwt({
      header: { alg: 'RS256', kid: 'test-kid-1' },
      payload: { iss: 'https://accounts.google.com', aud, email: sa, email_verified: true, iat: nowSec - 600, exp: nowSec - 120 },
      privateKey,
    });
    const expRes = await verifyGooglePubSubOidcJwt({
      authorizationHeader: `Bearer ${expiredJwt}`,
      expectedAudience: aud,
      expectedServiceAccount: sa,
      fetchJwks,
      nowSec,
    });
    assert.equal(expRes.valid, false);
    assert.equal(expRes.reason, 'PUBSUB_OIDC_TOKEN_EXPIRED');

    // Wrong audience rejected
    const badAud = await verifyGooglePubSubOidcJwt({
      authorizationHeader: `Bearer ${validJwt}`,
      expectedAudience: 'https://other.example.com/push',
      expectedServiceAccount: sa,
      fetchJwks,
      nowSec,
    });
    assert.equal(badAud.valid, false);
    assert.equal(badAud.reason, 'PUBSUB_OIDC_AUDIENCE_MISMATCH');

    // Tampered payload rejected
    const [h, , s] = validJwt.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud, email: sa, email_verified: true, exp: nowSec + 9999 })).toString('base64url');
    const tampered = await verifyGooglePubSubOidcJwt({
      authorizationHeader: `Bearer ${h}.${forgedPayload}.${s}`,
      expectedAudience: aud,
      expectedServiceAccount: sa,
      fetchJwks,
      nowSec,
    });
    assert.equal(tampered.valid, false);
    assert.equal(tampered.reason, 'PUBSUB_OIDC_INVALID_SIGNATURE');
  });

  it('19.4 createGmailReadonlyClient refreshes OAuth2 token & fetches metadata only (no full HTML body)', async () => {
    const calls = [];
    const client = createGmailReadonlyClient({
      clientId: 'cid',
      clientSecret: 'csec',
      refreshToken: 'rtok',
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), method: init.method });
        if (String(url).includes('/token')) {
          return { ok: true, status: 200, json: async () => ({ access_token: 'tok-123', expires_in: 3600 }) };
        }
        if (String(url).includes('/history')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              historyId: '999',
              history: [{ messagesAdded: [{ message: { id: 'msg_001' } }] }],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'msg_001',
            snippet: '+100,000 VND HDS261220K7M4P9XR',
            payload: { headers: [{ name: 'From', value: 'alerts@vcb.example' }] },
          }),
        };
      },
    });
    const hist = await client.listHistory({ startHistoryId: '100' });
    assert.deepEqual(hist.messageIds, ['msg_001']);
    const msg = await client.getMessageMetadata({ messageId: 'msg_001' });
    assert.equal(msg.id, 'msg_001');
    const getMsgCall = calls.find((c) => c.url.includes('/messages/msg_001'));
    assert.ok(getMsgCall.url.includes('format=metadata'));
    assert.ok(!getMsgCall.url.includes('format=full'));
    assert.ok(!getMsgCall.url.includes('format=raw'));
  });

  it('19.5 Upstash Redis rate-limit store enforces 429 & fails closed (503) on network outage', async () => {
    let calls = 0;
    const store = createUpstashRedisRateLimitStore({
      restUrl: 'https://redis.example.upstash.io',
      restToken: 'tok',
      failClosed: true,
      fetchImpl: async () => {
        calls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => [{ result: calls }, { result: 1 }, { result: 42000 }],
        };
      },
    });
    const mw = createRateLimitMiddleware({ enabled: true, windowMs: 60000, maxRequests: 1, keyPrefix: 'auth', store });
    const runMw = () =>
      new Promise((resolve) => {
        const res = {
          statusCode: 200,
          headers: {},
          setHeader(k, v) { this.headers[k] = v; },
          status(c) { this.statusCode = c; return this; },
          json(b) { resolve({ status: this.statusCode, body: b, headers: this.headers }); },
        };
        mw({ ip: '1.2.3.4', correlationId: 'c-1' }, res, () => resolve({ status: 200, next: true }));
      });
    assert.equal((await runMw()).next, true);
    const blocked = await runMw();
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, 'RATE_LIMIT_EXCEEDED');

    const brokenStore = createUpstashRedisRateLimitStore({
      restUrl: 'https://redis.example.upstash.io',
      restToken: 'tok',
      failClosed: true,
      fetchImpl: async () => { throw new Error('ECONNRESET'); },
    });
    const mwBroken = createRateLimitMiddleware({ enabled: true, windowMs: 60000, maxRequests: 5, store: brokenStore });
    const outage = await new Promise((resolve) => {
      const res = {
        statusCode: 200,
        headers: {},
        setHeader(k, v) { this.headers[k] = v; },
        status(c) { this.statusCode = c; return this; },
        json(b) { resolve({ status: this.statusCode, body: b }); },
      };
      mwBroken({ ip: '1.2.3.4' }, res, () => resolve({ status: 200, next: true }));
    });
    assert.equal(outage.status, 503);
    assert.equal(outage.body.error, 'RATE_LIMIT_STORE_UNAVAILABLE');
  });

  it('19.6 Private object storage adapter signs AWS SigV4 requests & rejects path traversal', async () => {
    assert.throws(() => assertSafeStorageKey('../secret.png'), /Invalid or unsafe/);
    const seen = [];
    const adapter = createHttpSignedObjectStorageAdapter({
      endpoint: 'https://s3.example.com',
      bucket: 'hds-private',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLE',
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), method: init.method, headers: init.headers });
        if (init.method === 'GET') return { ok: false, status: 404 };
        return { ok: true, status: 200 };
      },
    });
    await adapter.putObject({ storageKey: 'temp_rooms/room-1.png', buffer: Buffer.from('abc'), contentType: 'image/png' });
    assert.ok(seen[0].headers.authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/'));
    await assert.rejects(() => adapter.getObject({ storageKey: 'temp_rooms/room-1.png' }), (err) => err.code === 'ENOENT');
    const del = await adapter.deleteObject({ storageKey: 'temp_rooms/room-1.png' });
    assert.equal(del.deleted, true);
  });

  it('19.7 Track 1 Prometheus metrics, Nginx webhook routes, alerts.yml & load-test fallback guard verify clean', async () => {
    const metrics = createMetricsRegistry();
    metrics.increment('bankNotifUntrustedTotal', 2);
    metrics.increment('bankNotifAmountMismatchTotal', 1);
    metrics.increment('bankNotifDuplicateTotal', 3);
    metrics.increment('dbPoolAcquireTimeoutTotal', 1);
    metrics.setGauge('workerLastHeartbeatEpochSec', 1766200000);

    const hc = createHealthController({
      config: { appName: 'hds-test', server: { metricsToken: 'tok-123' }, storage: { driver: 'memory' }, payments: { payosMode: 'simulated' } },
      mysqlReadinessService: null,
      runtimeState: { shuttingDown: false },
      metrics,
      repository: { qualificationTag: 'TEST' },
    });
    let output = '';
    await hc.getMetrics(
      { get: (h) => (h.toLowerCase() === 'x-metrics-token' ? 'tok-123' : ''), query: { format: 'prometheus' }, correlationId: 'm1' },
      { setHeader() {}, status() { return this; }, send(s) { output = s; } }
    );
    assert.ok(output.includes('hds_bank_notif_untrusted_total 2'));
    assert.ok(output.includes('hds_bank_notif_amount_mismatch_total 1'));
    assert.ok(output.includes('hds_bank_notif_duplicate_total 3'));
    assert.ok(output.includes('hds_db_pool_acquire_timeout_total 1'));
    assert.ok(output.includes('hds_worker_last_heartbeat_epoch_sec 1766200000'));

    const nginxConf = fs.readFileSync(path.join(__dirname, '..', 'ops', 'nginx', 'homedecor-studio.conf'), 'utf8');
    assert.ok(nginxConf.includes('/api/v1/webhooks/bank'));
    assert.ok(nginxConf.includes('/api/v1/webhooks/gmail-pubsub'));

    const alertsYml = fs.readFileSync(path.join(__dirname, '..', 'ops', 'monitoring', 'alerts.yml'), 'utf8');
    assert.ok(alertsYml.includes('HdsBankNotificationUntrustedSpike'));
    assert.ok(alertsYml.includes('HdsWorkerHeartbeatStale'));
    assert.ok(alertsYml.includes('HdsDbPoolAcquireTimeoutDetected'));

    // Load test guard refuses fallback demo & missing confirmation
    assert.throws(
      () => validateTarget({ baseUrl: 'https://homedecor-studio-demo.vercel.app', vus: 10, durationSec: 5, confirmNonFallback: true }),
      /forbidden fallback/i
    );
    assert.throws(
      () => validateTarget({ baseUrl: 'https://staging.example.com', vus: 10, durationSec: 5, confirmNonFallback: false }),
      /confirm-non-fallback/i
    );
    const dry = await runLoadTest({ baseUrl: 'https://staging.example.com', vus: 100, durationSec: 30, confirmNonFallback: true, dryRun: true, paths: ['/'] });
    assert.equal(dry.dryRun, true);
  });

  it('19.8 Strict distributed Redis enforcement: Production rejects memory & override=false; Preview allows memory unless explicitly overridden', () => {
    // 1. VERCEL_ENV=production + memory (even with REQUIRE_DISTRIBUTED_RATE_LIMIT=false) MUST fail
    assert.throws(
      () =>
        loadConfig({
          ...BASE_PROD_ENV,
          VERCEL_ENV: 'production',
          VERCEL: '1',
          REQUIRE_DISTRIBUTED_RATE_LIMIT: 'false',
          RATE_LIMIT_STORE: 'memory',
          UPSTASH_REDIS_REST_URL: '',
          UPSTASH_REDIS_REST_TOKEN: '',
        }),
      /RATE_LIMIT_STORE=upstash_redis/
    );

    // 2. Local NODE_ENV=production without VERCEL_ENV=preview + memory MUST fail
    assert.throws(
      () =>
        loadConfig({
          ...BASE_PROD_ENV,
          RATE_LIMIT_STORE: 'memory',
          UPSTASH_REDIS_REST_URL: '',
          UPSTASH_REDIS_REST_TOKEN: '',
        }),
      /RATE_LIMIT_STORE=upstash_redis/
    );

    // 3. Production + upstash_redis + missing credentials MUST fail
    assert.throws(
      () =>
        loadConfig({
          ...BASE_PROD_ENV,
          VERCEL_ENV: 'production',
          UPSTASH_REDIS_REST_URL: '',
          UPSTASH_REDIS_REST_TOKEN: '',
        }),
      /UPSTASH_REDIS_REST_URL/
    );

    // 4. VERCEL_ENV=preview + memory remains supported
    const previewCfg = loadConfig({
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      PORT: '3100',
      COOKIE_SECURE: 'true',
      SESSION_SECRET: 'preview-session-secret-explicit-32plus-chars',
      PAYOS_WEBHOOK_SECRET: 'preview-payos-webhook-secret-32chars-xyz',
      RATE_LIMIT_STORE: 'memory',
    });
    assert.equal(previewCfg.server.requiresDistributedRateLimit, false);
    assert.equal(previewCfg.server.rateLimitStore, 'memory');

    // 5. Vercel Marketplace Upstash alias (KV_REST_API_URL / KV_REST_API_TOKEN) works as fallback
    const kvCfg = loadConfig({
      ...BASE_PROD_ENV,
      VERCEL_ENV: 'production',
      VERCEL: '1',
      RATE_LIMIT_STORE: 'upstash_redis',
      UPSTASH_REDIS_REST_URL: '',
      UPSTASH_REDIS_REST_TOKEN: '',
      KV_REST_API_URL: 'https://example-kv.upstash.io',
      KV_REST_API_TOKEN: 'example-kv-token-12345',
    });
    assert.equal(kvCfg.server.requiresDistributedRateLimit, true);
    assert.equal(kvCfg.server.upstashRedisRestUrl, 'https://example-kv.upstash.io');
    assert.equal(kvCfg.server.upstashRedisRestToken, 'example-kv-token-12345');

    // 5. Explicit REQUIRE_DISTRIBUTED_RATE_LIMIT=true overrides Preview memory allowance
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'production',
          VERCEL: '1',
          VERCEL_ENV: 'preview',
          PORT: '3100',
          COOKIE_SECURE: 'true',
          SESSION_SECRET: 'preview-session-secret-explicit-32plus-chars',
          PAYOS_WEBHOOK_SECRET: 'preview-payos-webhook-secret-32chars-xyz',
          REQUIRE_DISTRIBUTED_RATE_LIMIT: 'true',
          RATE_LIMIT_STORE: 'memory',
        }),
      /RATE_LIMIT_STORE=upstash_redis/
    );

    // 6. Defense-in-depth: createRouter refuses memory fallback if requiresDistributedRateLimit=true
    assert.throws(
      () =>
        createRouter({
          healthController: {},
          apiController: {},
          webController: {},
          config: { server: { rateLimitEnabled: true, requiresDistributedRateLimit: true, rateLimitStore: 'memory' } },
          metrics: null,
        }),
      (err) => err.code === 'DISTRIBUTED_RATE_LIMIT_REQUIRED'
    );
  });

  it('19.9 verifyPayOsLiveSchema004 inspects information_schema & schema_migrations accurately (pass + mismatch matrix)', async () => {
    function makeMockSchemaPool({
      columns = [
        { COLUMN_NAME: 'payment_link_id', DATA_TYPE: 'varchar', COLUMN_TYPE: 'varchar(128)', CHARACTER_MAXIMUM_LENGTH: 128, IS_NULLABLE: 'YES' },
        { COLUMN_NAME: 'payos_order_code', DATA_TYPE: 'bigint', COLUMN_TYPE: 'bigint unsigned', CHARACTER_MAXIMUM_LENGTH: null, IS_NULLABLE: 'YES' },
        { COLUMN_NAME: 'checkout_url', DATA_TYPE: 'varchar', COLUMN_TYPE: 'varchar(512)', CHARACTER_MAXIMUM_LENGTH: 512, IS_NULLABLE: 'YES' },
        { COLUMN_NAME: 'provider_mode', DATA_TYPE: 'enum', COLUMN_TYPE: "enum('COD_LOCAL','SIMULATED_SANDBOX','PAYOS_LIVE','BANK_QR_AUTO')", CHARACTER_MAXIMUM_LENGTH: null, IS_NULLABLE: 'NO' },
      ],
      stats = [
        { INDEX_NAME: 'uq_payments_payment_link_id', NON_UNIQUE: 0, SEQ_IN_INDEX: 1, COLUMN_NAME: 'payment_link_id' },
        { INDEX_NAME: 'uq_payments_payos_order_code', NON_UNIQUE: 0, SEQ_IN_INDEX: 1, COLUMN_NAME: 'payos_order_code' },
      ],
      migrations = [{ version: MIGRATION_004_VERSION, checksum_sha256: CANONICAL_TIDB_004_SHA256 }],
    } = {}) {
      return {
        async query(sql) {
          if (/information_schema\.COLUMNS/i.test(sql)) return [columns];
          if (/information_schema\.STATISTICS/i.test(sql)) return [stats];
          if (/FROM schema_migrations/i.test(sql)) return [migrations];
          return [[]];
        },
      };
    }

    // Valid schema passes
    const ok = await verifyPayOsLiveSchema004(makeMockSchemaPool());
    assert.equal(ok.ok, true);
    assert.equal(ok.code, 'PAYOS_LIVE_SCHEMA_VERIFIED');
    assert.equal(ok.providerModeHasPayOsLive, true);

    // Missing checkout_url column fails closed
    const missCol = await verifyPayOsLiveSchema004(
      makeMockSchemaPool({
        columns: [
          { COLUMN_NAME: 'payment_link_id', DATA_TYPE: 'varchar', COLUMN_TYPE: 'varchar(128)', CHARACTER_MAXIMUM_LENGTH: 128, IS_NULLABLE: 'YES' },
          { COLUMN_NAME: 'payos_order_code', DATA_TYPE: 'bigint', COLUMN_TYPE: 'bigint unsigned', CHARACTER_MAXIMUM_LENGTH: null, IS_NULLABLE: 'YES' },
          { COLUMN_NAME: 'provider_mode', DATA_TYPE: 'enum', COLUMN_TYPE: "enum('COD_LOCAL','SIMULATED_SANDBOX','PAYOS_LIVE','BANK_QR_AUTO')", CHARACTER_MAXIMUM_LENGTH: null, IS_NULLABLE: 'NO' },
        ],
      })
    );
    assert.equal(missCol.ok, false);
    assert.ok(missCol.reasons.includes('MISSING_COLUMN:payments.checkout_url'));

    // Non-unique index fails closed
    const nonUnique = await verifyPayOsLiveSchema004(
      makeMockSchemaPool({
        stats: [
          { INDEX_NAME: 'uq_payments_payment_link_id', NON_UNIQUE: 1, SEQ_IN_INDEX: 1, COLUMN_NAME: 'payment_link_id' },
          { INDEX_NAME: 'uq_payments_payos_order_code', NON_UNIQUE: 0, SEQ_IN_INDEX: 1, COLUMN_NAME: 'payos_order_code' },
        ],
      })
    );
    assert.equal(nonUnique.ok, false);
    assert.ok(nonUnique.reasons.includes('INDEX_NOT_UNIQUE:payments.uq_payments_payment_link_id'));

    // Missing PAYOS_LIVE enum fails closed
    const noEnum = await verifyPayOsLiveSchema004(
      makeMockSchemaPool({
        columns: [
          { COLUMN_NAME: 'payment_link_id', DATA_TYPE: 'varchar', COLUMN_TYPE: 'varchar(128)', CHARACTER_MAXIMUM_LENGTH: 128, IS_NULLABLE: 'YES' },
          { COLUMN_NAME: 'payos_order_code', DATA_TYPE: 'bigint', COLUMN_TYPE: 'bigint unsigned', CHARACTER_MAXIMUM_LENGTH: null, IS_NULLABLE: 'YES' },
          { COLUMN_NAME: 'checkout_url', DATA_TYPE: 'varchar', COLUMN_TYPE: 'varchar(512)', CHARACTER_MAXIMUM_LENGTH: 512, IS_NULLABLE: 'YES' },
          { COLUMN_NAME: 'provider_mode', DATA_TYPE: 'enum', COLUMN_TYPE: "enum('COD_LOCAL','SIMULATED_SANDBOX')", CHARACTER_MAXIMUM_LENGTH: null, IS_NULLABLE: 'NO' },
        ],
      })
    );
    assert.equal(noEnum.ok, false);
    assert.ok(noEnum.reasons.includes('MISSING_ENUM_VALUE:payments.provider_mode:PAYOS_LIVE'));

    // Checksum drift in schema_migrations fails closed
    const badSha = await verifyPayOsLiveSchema004(
      makeMockSchemaPool({
        migrations: [{ version: MIGRATION_004_VERSION, checksum_sha256: '0'.repeat(64) }],
      })
    );
    assert.equal(badSha.ok, false);
    assert.ok(badSha.reasons.includes(`MIGRATION_CHECKSUM_MISMATCH:${MIGRATION_004_VERSION}`));
  });

  it('19.10 Webhook secret separation, weak/placeholder rejection & pinned CI Docker Trivy workflow check', () => {
    // Identical BANK_WEBHOOK_SECRET and PAYOS_WEBHOOK_SECRET rejected even when Bank QR feature flag is OFF
    assert.throws(
      () =>
        loadConfig({
          ...BASE_PROD_ENV,
          FEATURE_BANK_TRANSFER_QR: 'false',
          BANK_WEBHOOK_SECRET: BASE_PROD_ENV.PAYOS_WEBHOOK_SECRET,
        }),
      /BANK_WEBHOOK_SECRET/
    );

    // Weak / placeholder webhook secrets rejected in production (both PayOS & Bank)
    for (const weak of [
      'sandbox-payos-webhook-secret-local-only',
      'replace-with-real-webhook-secret-value',
      'test-payos-webhook-secret-9876543210',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ]) {
      assert.throws(
        () => loadConfig({ ...BASE_PROD_ENV, PAYOS_WEBHOOK_SECRET: weak }),
        /PAYOS_WEBHOOK_SECRET/
      );
      assert.throws(
        () => loadConfig({ ...BASE_PROD_ENV, BANK_WEBHOOK_SECRET: weak }),
        /BANK_WEBHOOK_SECRET/
      );
    }

    // CI Docker security workflow exists, scans both images, exports SBOM/JSON, and pins every `uses:` to a 40-char SHA
    const wfPath = path.join(__dirname, '..', '.github', 'workflows', 'ci-docker-security.yml');
    const wf = fs.readFileSync(wfPath, 'utf8');
    assert.ok(wf.includes('file: Dockerfile'));
    assert.ok(wf.includes('file: worker/Dockerfile'));
    assert.ok(wf.includes('severity: HIGH,CRITICAL'));
    assert.ok(wf.includes('format: cyclonedx'));
    assert.ok(wf.includes('trivy-app-report.json'));
    assert.ok(wf.includes('trivy-worker-report.json'));
    assert.ok(wf.includes('sbom-app.cdx.json'));
    assert.ok(wf.includes('sbom-worker.cdx.json'));
    assert.ok(wf.includes('if: always()'));
    const usesMatches = [...wf.matchAll(/uses:\s+([^\s#]+)/g)].map((m) => m[1]);
    assert.ok(usesMatches.length >= 6);
    for (const ref of usesMatches) {
      assert.match(ref, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/, `Unpinned GitHub Action ref: ${ref}`);
    }
  });
});
