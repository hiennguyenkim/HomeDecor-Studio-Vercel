'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, ConfigValidationError, sanitizeConfigForLog } = require('../src/config/env');
const { buildMysqlSslOptions, verifyTlsSocketIdentity } = require('../src/config/mysqlTls');
const {
  buildMysqlPoolConfig,
  createDatabasePool,
  acquirePoolConnection,
  closePoolGracefully,
} = require('../src/config/dbPool');
const { createMysqlStoreRepository } = require('../src/repositories/mysqlStoreRepository');
const { createRepository } = require('../src/repositories');
const {
  READINESS_PROBE_SQL,
  READINESS_SSL_CIPHER_SQL,
  buildPoolOptions,
  createMySqlReadinessService,
} = require('../src/services/mysqlReadinessService');
const { MYSQL_INIT_TIMEZONE_SQL } = require('../src/config/timezone');
const {
  hashPassword,
  verifyPassword,
  computeHmacSha256Hex,
  verifyHmacSha256Hex,
  validateRoomImageUpload,
  MAX_ROOM_UPLOAD_BYTES,
} = require('../src/infra/cryptoSecurity');
const { createLogger, sanitizeCorrelationIdForLog } = require('../src/services/logger');
const { createCaptureStream, startTestRuntime, CookieClient } = require('./_helpers');

test('Unit 01.1: env.js fail-fast rejects forbidden schemas, PAYOS live, AI Vision, TRUST_PROXY=true, and unallowlisted Condition A', () => {
  // Forbidden academic demo schema
  assert.throws(
    () => loadConfig({ STORAGE_DRIVER: 'memory', DB_NAME: 'homedecor_academic_demo' }),
    (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'DB_NAME')
  );

  // Forbidden PAYOS_MODE=live in isolated RC
  assert.throws(
    () => loadConfig({ PAYOS_MODE: 'live' }),
    (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'PAYOS_MODE')
  );

  // ADR-PROD-06: Cloud AI Vision locked false
  assert.throws(
    () => loadConfig({ FEATURE_AI_VISION: 'true' }),
    (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'FEATURE_AI_VISION')
  );

  // S05: TRUST_PROXY=true or wildcard rejected
  assert.throws(
    () => loadConfig({ TRUST_PROXY: 'true' }),
    (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'TRUST_PROXY')
  );
  assert.throws(
    () => loadConfig({ TRUST_PROXY: '*' }),
    (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'TRUST_PROXY')
  );

  // S02-R1 Condition A: TRUST_UPSTREAM_REQUEST_ID=true requires explicit proxy IP/CIDR/loopback
  assert.throws(
    () => loadConfig({ TRUST_PROXY: 'false', TRUST_UPSTREAM_REQUEST_ID: 'true' }),
    (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'TRUST_UPSTREAM_REQUEST_ID')
  );
  assert.throws(
    () => loadConfig({ TRUST_PROXY: '1', TRUST_UPSTREAM_REQUEST_ID: 'true' }),
    (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'TRUST_UPSTREAM_REQUEST_ID')
  );

  // Valid Condition A with explicit loopback proxy
  const okCfg = loadConfig({
    TRUST_PROXY: 'loopback',
    TRUST_UPSTREAM_REQUEST_ID: 'true',
    SESSION_SECRET: '0123456789abcdef0123456789abcdef0123',
    PAYOS_WEBHOOK_SECRET: 'payos-secret-value-1234567890',
    METRICS_TOKEN: 'metrics-secret-token',
  });
  assert.equal(okCfg.server.trustProxy, 'loopback');
  assert.equal(okCfg.server.trustUpstreamRequestId, true);
  assert.equal(okCfg.features.aiVision, false);

  // sanitizeConfigForLog never leaks secrets
  const sanitized = JSON.stringify(sanitizeConfigForLog(okCfg));
  assert.ok(!sanitized.includes('0123456789abcdef'));
  assert.ok(!sanitized.includes('payos-secret-value'));
  assert.ok(!sanitized.includes('metrics-secret-token'));
});

test('Unit 01.2: cryptoSecurity scrypt hashing, HMAC-SHA256 verification, and ADR-LOCK-06 room upload magic-byte validator', () => {
  const hash1 = hashPassword('MySecretPass#2026');
  const hash2 = hashPassword('MySecretPass#2026');
  assert.notEqual(hash1, hash2); // random per-hash salt
  assert.equal(verifyPassword('MySecretPass#2026', hash1), true);
  assert.equal(verifyPassword('WrongPass', hash1), false);

  const payload = '{"event":"PAID","amount":"100000"}';
  const sig = computeHmacSha256Hex(payload, 'secret-key-xyz');
  assert.equal(verifyHmacSha256Hex(payload, sig, 'secret-key-xyz'), true);
  assert.equal(verifyHmacSha256Hex(payload, '0'.repeat(64), 'secret-key-xyz'), false);

  // Valid JPEG magic bytes + panoramic W/H > 1.8 quality warning signal
  const jpegBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x11)]);
  const okJpeg = validateRoomImageUpload({
    buffer: jpegBuf,
    declaredMimeType: 'image/jpeg',
    filename: 'my_living_room.jpg',
    widthPx: 2400,
    heightPx: 1000,
  });
  assert.equal(okJpeg.ok, true);
  assert.equal(okJpeg.detectedMime, 'image/jpeg');
  assert.equal(okJpeg.privacyBoundary, 'LOCAL_ONLY_NO_CLOUD_AI_TRANSFER');
  assert.ok(okJpeg.storageKey.startsWith('private_temp_room_'));
  assert.ok(okJpeg.qualitySignals.includes('WIDE_ASPECT_RATIO_ABOVE_1_8'));

  // Path traversal filename strictly rejected
  const traversal = validateRoomImageUpload({
    buffer: jpegBuf,
    declaredMimeType: 'image/jpeg',
    filename: '../etc/passwd/my_room.jpg',
  });
  assert.equal(traversal.ok, false);
  assert.equal(traversal.code, 'INVALID_FILENAME_PATH_TRAVERSAL');

  // Valid PNG magic bytes
  const pngBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  assert.equal(validateRoomImageUpload({ buffer: pngBuf, declaredMimeType: 'image/png' }).ok, true);

  // Valid WebP magic bytes (RIFF....WEBP)
  const webpBuf = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'ascii'),
    Buffer.alloc(32),
  ]);
  assert.equal(validateRoomImageUpload({ buffer: webpBuf, declaredMimeType: 'image/webp' }).ok, true);

  // Forged SVG/HTML masquerading as JPEG rejected
  const forged = validateRoomImageUpload({
    buffer: Buffer.from('<svg onload=alert(1)></svg>', 'utf8'),
    declaredMimeType: 'image/jpeg',
  });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, 'UNSUPPORTED_IMAGE_MAGIC_BYTES');

  // Oversize > 5,000,000 bytes rejected
  const huge = validateRoomImageUpload({
    buffer: Buffer.alloc(MAX_ROOM_UPLOAD_BYTES + 1),
    declaredMimeType: 'image/jpeg',
  });
  assert.equal(huge.ok, false);
  assert.equal(huge.code, 'UPLOAD_TOO_LARGE');
});

test('Unit 01.3: Logger PII/secret redaction preserves RFC 4122 UUIDv4 correlation IDs with all-digit node tails', () => {
  const cap = createCaptureStream();
  const logger = createLogger({ service: 'rc-test', level: 'info', stdout: cap.stream, stderr: cap.stream });

  const digitTailUuid = '4f3a1200-9876-4123-89ab-123456789012';
  assert.equal(sanitizeCorrelationIdForLog(digitTailUuid), digitTailUuid);
  assert.equal(sanitizeCorrelationIdForLog('0912345678'), '[REDACTED_PHONE]');

  logger.info('pii_check', {
    correlationId: digitTailUuid,
    email: 'secret.user@example.com',
    phone: '0912345678',
    password: 'PlaintextPassword123',
    note: 'Contact 0987654321 or test@domain.vn',
  });

  const logs = cap.parsed();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].correlationId, digitTailUuid);
  assert.equal(logs[0].context.email, '[REDACTED]');
  assert.equal(logs[0].context.phone, '[REDACTED]');
  assert.equal(logs[0].context.password, '[REDACTED]');
  assert.ok(!logs[0].context.note.includes('0987654321'));
  assert.ok(!logs[0].context.note.includes('test@domain.vn'));
});

test('Unit 01.4: HTTP S01-S06 security posture — liveness independent of MySQL, strict Helmet CSP, untrusted X-Request-Id ignored, no raw URL/PII in logs', async () => {
  const srv = await startTestRuntime();
  try {
    const client = new CookieClient(srv.baseUrl);

    // S01: /health/live does NOT claim verified MySQL timezone
    const live = await client.request('/health/live', {
      headers: { 'X-Request-Id': '0912345678-pii-probe' },
    });
    assert.equal(live.status, 200);
    assert.equal(live.data.status, 'ALIVE');
    assert.equal(live.data.mysqlSessionTimezone, undefined);
    // S02-R1: Untrusted client X-Request-Id ignored; internal UUIDv4 generated
    const returnedCorrId = live.headers.get('x-request-id');
    assert.match(returnedCorrId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.notEqual(returnedCorrId, '0912345678-pii-probe');

    // Helmet strict CSP & no x-powered-by
    assert.equal(live.headers.get('x-powered-by'), null);
    const csp = live.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(csp.includes("style-src 'self'"));
    assert.ok(!csp.includes('unsafe-inline'));

    // S01 + S06: /health/ready in memory mode reports isolated adapter honestly and never fakes MySQL UP
    const ready = await client.request('/health/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.data.status, 'READY');
    assert.equal(ready.data.checks.storage.driver, 'memory');
    assert.equal(ready.data.checks.storage.qualificationTag, 'IN_MEMORY_TEST_ADAPTER_NOT_LIVE_MYSQL_DDL');
    assert.equal(ready.data.checks.mysql.status, 'DISABLED');
    assert.equal(ready.data.checks.mysql.ready, false);

    // S02: Request with sensitive query string must never appear in stdout logs
    await client.request('/api/v1/products?q=sofa&phone=0912345678&token=supersecret');
    const rawLogs = srv.stdoutCap.lines.join('\n');
    assert.ok(!rawLogs.includes('0912345678'));
    assert.ok(!rawLogs.includes('supersecret'));
    assert.ok(!rawLogs.includes('0912345678-pii-probe'));
  } finally {
    await srv.stop();
  }
});

test('Unit 01.5: TLS-01 parity across RC env.js, dbPool.js, and mysqlReadinessService.js — pinned CA, verifyIdentity default true, Ssl_cipher check, fail-closed invalid certs', async () => {
  const synthPem =
    '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArcfixtureonly\n-----END CERTIFICATE-----\n';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hds-rc-tls-'));
  const caPath = path.join(dir, 'ca.pem');
  const keyPath = path.join(dir, 'ca-key.pem');
  fs.writeFileSync(caPath, synthPem, 'utf8');
  fs.writeFileSync(keyPath, '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n', 'utf8');

  try {
    // Production DB enabled without TLS + CA fails fast
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'production',
          PORT: '3100',
          SESSION_SECRET: 'production-secret-string-at-least-32-chars-long',
          DB_ENABLED: 'true',
          DB_USER: 'app_ro',
          DB_PASSWORD: 'SecretPassword!1',
          DB_SSL: 'false',
        }),
      (err) =>
        err instanceof ConfigValidationError &&
        err.issues.some((i) => i.field === 'DB_SSL') &&
        err.issues.some((i) => i.field === 'DB_SSL_CA_PATH')
    );

    // Private key material in DB_SSL_CA_PATH rejected
    assert.throws(
      () =>
        loadConfig({
          NODE_ENV: 'development',
          DB_ENABLED: 'true',
          DB_USER: 'app_ro',
          DB_PASSWORD: 'SecretPassword!1',
          DB_SSL: 'true',
          DB_SSL_CA_PATH: keyPath,
        }),
      (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'DB_SSL_CA_PATH')
    );

    // Forbidden allowPublicKeyRetrieval & rejectUnauthorized=false rejected
    assert.throws(
      () => loadConfig({ DB_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true' }),
      (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'DB_ALLOW_PUBLIC_KEY_RETRIEVAL')
    );
    assert.throws(
      () => loadConfig({ DB_SSL_REJECT_UNAUTHORIZED: 'false' }),
      (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'DB_SSL_REJECT_UNAUTHORIZED')
    );

    // Valid production TLS config produces identical SSL options across readiness & dbPool
    const prodCfg = loadConfig({
      NODE_ENV: 'production',
      PORT: '3100',
      COOKIE_SECURE: 'true',
      SESSION_SECRET: 'production-secret-string-at-least-32-chars-long',
      PAYOS_WEBHOOK_SECRET: 'prod-payos-webhook-secret-32chars-explicit',
      RATE_LIMIT_STORE: 'upstash_redis',
      UPSTASH_REDIS_REST_URL: 'https://redis.example.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'upstash-prod-token-explicit-9876543210',
      STORAGE_DRIVER: 'mysql',
      DB_ENABLED: 'true',
      DB_HOST: '127.0.0.1',
      DB_USER: 'app_ro',
      DB_PASSWORD: 'SecretPassword!1',
      DB_NAME: 'hds_prod_rc',
      DB_SSL: 'true',
      DB_SSL_CA_PATH: caPath,
      DB_SSL_VERIFY_IDENTITY: 'true',
    });

    const readinessOpts = buildPoolOptions(prodCfg.db);
    const { mysqlPoolConfig } = buildMysqlPoolConfig({
      host: prodCfg.db.host,
      port: prodCfg.db.port,
      user: prodCfg.db.user,
      password: prodCfg.db.password,
      database: prodCfg.db.database,
      ssl: prodCfg.db.ssl,
      sslCaPem: prodCfg.db.sslCaPem,
      sslVerifyIdentity: prodCfg.db.sslVerifyIdentity,
    });

    assert.deepEqual(readinessOpts.ssl, mysqlPoolConfig.ssl);
    assert.equal(mysqlPoolConfig.ssl.rejectUnauthorized, true);
    assert.equal(mysqlPoolConfig.ssl.verifyIdentity, true);
    assert.equal(mysqlPoolConfig.ssl.ca, synthPem);
    assert.equal(mysqlPoolConfig.allowPublicKeyRetrieval, undefined);

    // dbPool rejects insecure overrides
    assert.throws(
      () => buildMysqlPoolConfig({ ssl: true, allowPublicKeyRetrieval: true }),
      /INSECURE_TLS_CONFIG_FORBIDDEN|strictly forbidden/
    );
    assert.throws(
      () => buildMysqlPoolConfig({ ssl: { rejectUnauthorized: false } }),
      /INSECURE_TLS_CONFIG_FORBIDDEN|strictly forbidden/
    );

    // Readiness service checks TLS socket + SAN + active Ssl_cipher on exact session and fails closed when missing/empty
    const makeValidTlsStream = ({
      authorized = true,
      authorizationError = null,
      san = 'IP Address:127.0.0.1, DNS:localhost',
      cn = '127.0.0.1',
    } = {}) => {
      const EventEmitter = require('node:events');
      const s = new EventEmitter();
      s.authorized = authorized;
      s.authorizationError = authorizationError;
      s.closed = false;
      s.destroyed = false;
      s.getProtocol = () => 'TLSv1.3';
      s.getPeerCertificate = () => ({
        subject: { CN: cn },
        issuer: { CN: 'HDS-Local-MySQL84-CA' },
        subjectaltname: san,
      });
      s.destroy = () => {
        if (!s.closed) {
          s.destroyed = true;
          s.closed = true;
          s.emit('close');
        }
      };
      return s;
    };

    const makeReadinessSvc = ({ cipherValue = 'TLS_AES_256_GCM_SHA384', stream = makeValidTlsStream() } = {}) => {
      const stats = { executedSql: [], releaseCalls: 0, destroyCalls: 0 };
      const svc = createMySqlReadinessService({
        dbConfig: prodCfg.db,
        logger: null,
        createPoolFn: () => ({
          async getConnection() {
            const conn = {
              async query(q) {
                const sql = typeof q === 'string' ? q : q.sql;
                stats.executedSql.push(sql);
                if (sql === MYSQL_INIT_TIMEZONE_SQL) return [[]];
                if (sql === READINESS_PROBE_SQL) return [[{ ok: 1, session_tz: '+07:00', server_version: '8.4.13' }]];
                if (sql === READINESS_SSL_CIPHER_SQL) return [[{ Variable_name: 'Ssl_cipher', Value: cipherValue }]];
                return [[]];
              },
              release() {
                stats.releaseCalls += 1;
              },
              destroy() {
                stats.destroyCalls += 1;
              },
            };
            if (stream) conn.connection = { stream };
            return conn;
          },
          async end() {},
        }),
      });
      return { svc, stats };
    };

    const rOk = makeReadinessSvc();
    const okRes = await rOk.svc.checkReadiness('rc-tls-ok');
    assert.equal(okRes.ready, true);
    assert.equal(okRes.diagnostics.verifiedSslCipher, 'TLS_AES_256_GCM_SHA384');
    assert.equal(rOk.stats.releaseCalls, 1);
    assert.equal(rOk.stats.destroyCalls, 0);
    await rOk.svc.close();

    // TLS-R1: Missing TLS socket on readiness path fails closed with 0 SQL & destroy-only
    const rNoTls = makeReadinessSvc({ stream: null });
    const noTlsRes = await rNoTls.svc.checkReadiness('rc-tls-missing-socket');
    assert.equal(noTlsRes.ready, false);
    assert.equal(noTlsRes.reason, 'MYSQL_TLS_NOT_ACTIVE');
    assert.equal(rNoTls.stats.executedSql.length, 0);
    assert.equal(rNoTls.stats.destroyCalls, 1);
    assert.equal(rNoTls.stats.releaseCalls, 0);
    await rNoTls.svc.close();

    // Empty Ssl_cipher fails closed
    const rEmpty = makeReadinessSvc({ cipherValue: '' });
    const emptyRes = await rEmpty.svc.checkReadiness('rc-tls-empty');
    assert.equal(emptyRes.ready, false);
    assert.equal(emptyRes.reason, 'MYSQL_TLS_NOT_ACTIVE');
    await rEmpty.svc.close();

    // TLS-R2: Centralized business dbPool.js acquirePoolConnection() + mysqlStoreRepository enforces TLS peer & IP SAN BEFORE ANY SQL
    const makeManagedBusinessPool = (streamFactory) => {
      const EventEmitter = require('node:events');
      const stats = { executedSql: [], releaseCalls: 0, destroyCalls: 0 };
      const pool = createDatabasePool({
        host: prodCfg.db.host,
        port: prodCfg.db.port,
        user: prodCfg.db.user,
        password: prodCfg.db.password,
        database: prodCfg.db.database,
        ssl: prodCfg.db.ssl,
        sslCaPem: prodCfg.db.sslCaPem,
        sslVerifyIdentity: true,
        rawPoolFactory: () => {
          const ee = new EventEmitter();
          const allConnections = [];
          return {
            pool: { _allConnections: allConnections },
            on: ee.on.bind(ee),
            async getConnection() {
              const stream = streamFactory ? streamFactory() : null;
              const core = { threadId: 77, stream, destroy() {} };
              const rawConn = {
                threadId: 77,
                connection: core,
                async query(sql, params) {
                  stats.executedSql.push(String(sql));
                  if (String(sql).includes('SELECT @@session.time_zone')) return [[{ session_tz: '+07:00' }]];
                  if (String(sql).includes('SELECT id, sku')) {
                    return [[{ id: 'p-01', sku: 'HDS-01', name: 'Sofa', price_vnd: '12900000', stock_quantity: 10, is_deleted: 0 }]];
                  }
                  return [[]];
                },
                async execute(sql, params) {
                  return rawConn.query(sql, params);
                },
                async beginTransaction() {
                  stats.executedSql.push('BEGIN');
                },
                async commit() {
                  stats.executedSql.push('COMMIT');
                },
                async rollback() {
                  stats.executedSql.push('ROLLBACK');
                },
                release() {
                  stats.releaseCalls += 1;
                },
                destroy() {
                  stats.destroyCalls += 1;
                  if (stream && typeof stream.destroy === 'function') stream.destroy();
                },
              };
              allConnections.push(core);
              return rawConn;
            },
            async end() {
              for (const c of allConnections) {
                if (c.stream && typeof c.stream.destroy === 'function') c.stream.destroy();
              }
            },
          };
        },
      });
      return { pool, stats };
    };

    // TLS-R2 Positive: matching SAN 127.0.0.1 succeeds through dbPool & mysqlStoreRepository
    {
      const { pool, stats } = makeManagedBusinessPool(() => makeValidTlsStream());
      const repo = createMysqlStoreRepository({ pool });
      const locked = await repo.lockProductsByIdsAsc(['p-01']);
      assert.equal(locked.get('p-01').sku, 'HDS-01');
      assert.equal(stats.releaseCalls, 1);
      assert.equal(stats.destroyCalls, 0);
      assert.ok(stats.executedSql.some((s) => s.includes("time_zone = '+07:00'")));
      await closePoolGracefully(pool);
    }

    // TLS-R2 Negative 1: Trusted CA but wrong SAN/IP -> MYSQL_TLS_IDENTITY_MISMATCH, 0 SQL, destroyed once, NEVER released
    {
      const { pool, stats } = makeManagedBusinessPool(() =>
        makeValidTlsStream({ authorized: true, san: 'IP Address:10.99.99.99, DNS:evil.local', cn: 'evil.local' })
      );
      await assert.rejects(
        () => acquirePoolConnection(pool),
        (err) => err.code === 'MYSQL_TLS_IDENTITY_MISMATCH'
      );
      assert.equal(stats.executedSql.length, 0, 'TLS-R2: zero SQL may run on SAN mismatch');
      assert.equal(stats.destroyCalls, 1, 'TLS-R2: failed connection must be destroyed');
      assert.equal(stats.releaseCalls, 0, 'TLS-R2: failed connection must NEVER be released to pool');
      assert.equal(pool.getRuntimeMetrics().activeBorrowedCount, 0);
      await closePoolGracefully(pool);
    }

    // TLS-R2 Negative 2: Non-TLS cleartext socket (no getPeerCertificate) when DB_SSL=true -> MYSQL_TLS_NOT_ACTIVE, 0 SQL, destroyed once, NEVER released
    {
      const EventEmitter = require('node:events');
      const makeCleartextTcpSocket = () => {
        const s = new EventEmitter();
        s.closed = false;
        s.destroyed = false;
        s.destroy = () => {
          if (!s.closed) {
            s.destroyed = true;
            s.closed = true;
            s.emit('close');
          }
        };
        return s;
      };
      const { pool, stats } = makeManagedBusinessPool(makeCleartextTcpSocket);
      await assert.rejects(
        () => acquirePoolConnection(pool),
        (err) => err.code === 'MYSQL_TLS_NOT_ACTIVE'
      );
      assert.equal(stats.executedSql.length, 0, 'TLS-R1/R2: zero SQL may run without TLS socket');
      assert.equal(stats.destroyCalls, 1);
      assert.equal(stats.releaseCalls, 0);
      assert.equal(pool.getRuntimeMetrics().activeBorrowedCount, 0);
      await closePoolGracefully(pool);
    }

    // TLS-R2 Negative 3: Unauthorized / untrusted CA -> MYSQL_TLS_UNAUTHORIZED, 0 SQL, destroyed once, NEVER released
    {
      const { pool, stats } = makeManagedBusinessPool(() =>
        makeValidTlsStream({ authorized: false, authorizationError: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
      );
      await assert.rejects(
        () => acquirePoolConnection(pool),
        (err) => err.code === 'MYSQL_TLS_UNAUTHORIZED'
      );
      assert.equal(stats.executedSql.length, 0);
      assert.equal(stats.destroyCalls, 1);
      assert.equal(stats.releaseCalls, 0);
      assert.equal(pool.getRuntimeMetrics().activeBorrowedCount, 0);
      await closePoolGracefully(pool);
    }

    // TLS-R2-FB: Unmanaged raw pool rejected fail-closed by default AND rejected in production even with unit-test flag
    {
      const fakeRawPool = { async getConnection() {}, async query() {}, async end() {} };
      assert.throws(
        () => createMysqlStoreRepository({ pool: fakeRawPool }),
        (err) => err.code === 'UNMANAGED_MYSQL_POOL_FORBIDDEN'
      );

      const prevNodeEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        assert.throws(
          () => createMysqlStoreRepository({ pool: fakeRawPool, allowUnmanagedPoolForUnitTests: true }),
          (err) => err.code === 'UNMANAGED_MYSQL_POOL_FORBIDDEN'
        );
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }

      // Production composition root (createRepository) rejects unmanaged pool injection and constructs managed pool by default
      assert.throws(
        () => createRepository({ config: prodCfg, pool: fakeRawPool }),
        (err) => err.code === 'UNMANAGED_MYSQL_POOL_FORBIDDEN'
      );
      const managedRepo = createRepository({ config: prodCfg });
      assert.equal(managedRepo.driver, 'mysql');
      await managedRepo.close();
    }

    // Strict forceDestroy contract on RC readiness: missing destroy() quarantines connection & NEVER calls release()
    {
      let releaseCount = 0;
      const sqlCount = [];
      const noDestroySvc = createMySqlReadinessService({
        dbConfig: prodCfg.db,
        logger: null,
        createPoolFn: () => ({
          async getConnection() {
            return {
              connection: {
                stream: makeValidTlsStream({ authorized: true, san: 'IP Address:10.99.99.99', cn: 'bad.local' }),
              },
              async query(sql) {
                sqlCount.push(sql);
                return [[]];
              },
              release() {
                releaseCount += 1;
              },
            };
          },
          async end() {},
        }),
      });
      const res = await noDestroySvc.checkReadiness('rc-no-destroy');
      assert.equal(res.ready, false);
      assert.equal(res.reason, 'MYSQL_TLS_IDENTITY_MISMATCH');
      assert.equal(sqlCount.length, 0);
      assert.equal(releaseCount, 0);
      assert.equal(noDestroySvc.getQuarantinedDestroyFailureCount(), 1);
      await noDestroySvc.close();
    }

    assert.equal(buildMysqlSslOptions(prodCfg.db).verifyIdentity, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
