'use strict';

const crypto = require('node:crypto');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { loadConfig, sanitizeConfigForLog } = require('../src/config/env');
const { createMemoryStoreRepository } = require('../src/repositories/memoryStoreRepository');
const { createEmailDeliveryAdapter } = require('../src/infra/emailDeliveryAdapter');
const { createGoogleOAuthClient, verifyGoogleIdTokenJwt } = require('../src/infra/googleOAuthClient');
const { createShippingCarrierAdapter } = require('../src/infra/shippingCarrierAdapter');
const { createAuthService } = require('../src/services/authService');
const { createPaymentGatewayService } = require('../src/services/paymentGatewayService');
const { createCommerceExtrasService } = require('../src/services/commerceExtrasService');
const { evaluateOdg06AssetReadiness } = require('../ops/scripts/verify_odg06_assets');
const { ODG06_ASSET_SLOTS_47 } = require('../src/config/catalogSeedData');
const { createRuntime } = require('../src/server');

function signRs256Jwt({ header, payload, privateKey }) {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const s = crypto.createSign('RSA-SHA256');
  s.update(`${h}.${p}`, 'ascii');
  s.end();
  return `${h}.${p}.${s.sign(privateKey).toString('base64url')}`;
}

describe('Suite 27: Password Reset, Google OAuth 2.0 (PKCE/JWKS), GHN/GHTK Shipping, PayOS Readiness & ODG-06 Honesty', () => {
  it('27.1 env.js validates EMAIL_PROVIDER, FEATURE_GOOGLE_OAUTH, SHIPPING_PROVIDER_MODE & redacts secrets', () => {
    const baseProd = {
      NODE_ENV: 'production',
      PORT: '3100',
      COOKIE_SECURE: 'true',
      SESSION_SECRET: 'prod-session-secret-explicitly-32plus-chars',
      PAYOS_WEBHOOK_SECRET: 'prod-payos-webhook-secret-explicit-32chars',
      RATE_LIMIT_STORE: 'upstash_redis',
      UPSTASH_REDIS_REST_URL: 'https://redis.example.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'upstash-prod-token-explicit-9876543210',
    };

    assert.throws(() => loadConfig({ ...baseProd, EMAIL_PROVIDER: 'memory_sink' }), /memory_sink/);
    assert.throws(() => loadConfig({ ...baseProd, EMAIL_PROVIDER: 'resend' }), /RESEND_API_KEY/);
    assert.throws(() => loadConfig({ ...baseProd, FEATURE_GOOGLE_OAUTH: 'true' }), /GOOGLE_OAUTH_CLIENT_ID/);
    assert.throws(() => loadConfig({ ...baseProd, SHIPPING_PROVIDER_MODE: 'ghn' }), /GHN_API_TOKEN/);
    assert.throws(() => loadConfig({ ...baseProd, SHIPPING_PROVIDER_MODE: 'ghtk' }), /GHTK_API_TOKEN/);

    const full = loadConfig({
      ...baseProd,
      EMAIL_PROVIDER: 'resend',
      EMAIL_FROM_ADDRESS: 'no-reply@homedecor.example.vn',
      RESEND_API_KEY: 're_super_secret_12345',
      FEATURE_GOOGLE_OAUTH: 'true',
      GOOGLE_OAUTH_CLIENT_ID: 'gid.apps.googleusercontent.com',
      GOOGLE_OAUTH_CLIENT_SECRET: 'gsec_super_secret_67890',
      GOOGLE_OAUTH_REDIRECT_URI: 'https://homedecor.example.vn/auth/google/callback',
      SHIPPING_PROVIDER_MODE: 'ghn',
      GHN_API_TOKEN: 'ghn_secret_tok_abc',
      GHN_SHOP_ID: '123456',
    });
    const safeStr = JSON.stringify(sanitizeConfigForLog(full));
    assert.ok(!safeStr.includes('re_super_secret_12345'));
    assert.ok(!safeStr.includes('gsec_super_secret_67890'));
    assert.ok(!safeStr.includes('ghn_secret_tok_abc'));
  });

  it('27.2 Forgot Password & Reset Password enforce anti-enumeration, SHA-256 hash-only storage, single-use, expiry & session revocation', async () => {
    const repo = createMemoryStoreRepository({ seedDefaultAccounts: true });
    const emailAdapter = createEmailDeliveryAdapter({ provider: 'memory_sink', nodeEnv: 'test' });
    const authService = createAuthService({ repository: repo, emailAdapter });

    // Unknown email returns identical accepted response & sends zero mail
    const unknownRes = await authService.requestPasswordReset({ email: 'ghost@example.com' });
    assert.equal(unknownRes.accepted, true);
    assert.equal(emailAdapter.getMemorySinkMessages().length, 0);

    // Seed active session for customer
    const customer = await repo.findUserByEmail('customer@homedecor.local');
    await repo.saveSession({
      sessionId: 'a'.repeat(64),
      userId: customer.id,
      csrfToken: 'b'.repeat(48),
      payload: {},
      revokedAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    // Issue token #1 then supersede with token #2
    const t0 = Date.now();
    await authService.requestPasswordReset({ email: 'customer@homedecor.local' }, { baseUrl: 'https://hds.test', nowMs: t0 });
    await authService.requestPasswordReset({ email: 'customer@homedecor.local' }, { baseUrl: 'https://hds.test', nowMs: t0 + 1000 });
    const msgs = emailAdapter.getMemorySinkMessages();
    assert.equal(msgs.length, 2);
    const token1 = new URL(msgs[0].resetUrl).searchParams.get('token');
    const token2 = new URL(msgs[1].resetUrl).searchParams.get('token');
    assert.ok(token1 && token2 && token1 !== token2);

    // Raw token MUST NEVER be stored in audit_logs
    const rawLogs = JSON.stringify(await repo.listAuditLogs({ limit: 50 }));
    assert.ok(!rawLogs.includes(token1));
    assert.ok(!rawLogs.includes(token2));

    // Superseded token #1 fails
    await assert.rejects(
      () => authService.resetPasswordWithToken({ token: token1, newPassword: 'NewPassword#2027' }, { nowMs: t0 + 2000 }),
      (err) => err.code === 'RESET_TOKEN_INVALID'
    );

    // Expired token #2 fails
    await assert.rejects(
      () => authService.resetPasswordWithToken({ token: token2, newPassword: 'NewPassword#2027' }, { nowMs: t0 + 20 * 60_000 }),
      (err) => err.code === 'RESET_TOKEN_EXPIRED'
    );

    // Valid token #2 succeeds & revokes old sessions
    const resetOk = await authService.resetPasswordWithToken({ token: token2, newPassword: 'NewPassword#2027' }, { nowMs: t0 + 5000 });
    assert.equal(resetOk.reset, true);
    assert.equal(await repo.getSession('a'.repeat(64)), null);

    // Replay of token #2 fails
    await assert.rejects(
      () => authService.resetPasswordWithToken({ token: token2, newPassword: 'AnotherPassword#99' }, { nowMs: t0 + 6000 }),
      (err) => err.code === 'RESET_TOKEN_USED'
    );

    // New password logs in cleanly
    const authed = await authService.authenticate({ email: 'customer@homedecor.local', password: 'NewPassword#2027' });
    assert.equal(authed.role, 'CUSTOMER');

    // Memory sink blocked in production
    assert.throws(() => createEmailDeliveryAdapter({ provider: 'memory_sink', nodeEnv: 'production' }), /forbidden in production/);
  });

  it('27.3 Google OAuth 2.0 client verifies PKCE S256, RS256 JWKS, nonce, email_verified & blocks ADMIN hijack', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'g-kid-1', alg: 'RS256', use: 'sig' };
    const nowSec = Math.floor(Date.now() / 1000);
    const clientId = 'web-cid-123.apps.googleusercontent.com';

    const repo = createMemoryStoreRepository({ seedDefaultAccounts: true });
    const authService = createAuthService({ repository: repo });

    const client = createGoogleOAuthClient({
      enabled: true,
      clientId,
      clientSecret: 'web-secret-xyz',
      redirectUri: 'https://hds.test/auth/google/callback',
      fetchJwks: async () => [jwk],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          id_token: signRs256Jwt({
            header: { alg: 'RS256', kid: 'g-kid-1' },
            payload: {
              iss: 'https://accounts.google.com',
              aud: clientId,
              sub: 'google-sub-999',
              email: 'google.buyer@example.com',
              email_verified: true,
              name: 'Google Buyer',
              nonce: pkce.nonce,
              iat: nowSec - 5,
              exp: nowSec + 300,
            },
            privateKey,
          }),
        }),
      }),
    });

    const pkce = client.generatePkcePair();
    const authUrl = new URL(client.buildAuthorizationUrl({ codeChallenge: pkce.codeChallenge, state: pkce.state, nonce: pkce.nonce }));
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authUrl.searchParams.get('nonce'), pkce.nonce);

    const profile = await client.exchangeCodeAndVerify({
      code: 'auth-code-abc',
      codeVerifier: pkce.codeVerifier,
      expectedNonce: pkce.nonce,
    });
    assert.equal(profile.email, 'google.buyer@example.com');

    // Wrong nonce rejected
    const badNonce = await verifyGoogleIdTokenJwt({
      idToken: signRs256Jwt({
        header: { alg: 'RS256', kid: 'g-kid-1' },
        payload: { iss: 'https://accounts.google.com', aud: clientId, email: 'a@b.com', email_verified: true, nonce: 'n1', exp: nowSec + 300 },
        privateKey,
      }),
      expectedClientId: clientId,
      expectedNonce: 'n2',
      fetchJwks: async () => [jwk],
      nowSec,
    });
    assert.equal(badNonce.valid, false);
    assert.equal(badNonce.reason, 'GOOGLE_ID_TOKEN_NONCE_MISMATCH');

    // New customer provisioned with CUSTOMER role
    const createdUser = await authService.authenticateOrRegisterGoogleUser(profile);
    assert.equal(createdUser.role, 'CUSTOMER');
    assert.equal(createdUser.email, 'google.buyer@example.com');

    // Existing ADMIN account CANNOT be signed in via Google OAuth
    await assert.rejects(
      () =>
        authService.authenticateOrRegisterGoogleUser({
          email: 'admin@homedecor.local',
          emailVerified: true,
          fullName: 'Admin Spoof',
        }),
      (err) => err.statusCode === 403 && err.code === 'GOOGLE_OAUTH_ADMIN_FORBIDDEN'
    );
  });

  it('27.4 GHN & GHTK shipping adapter quotes live, tracks orders, falls back honestly on outage & wires into commerceExtrasService', async () => {
    // Demo zone never fakes live quote
    const demo = createShippingCarrierAdapter({ mode: 'demo_zone' });
    const dQuote = await demo.quoteShipping({ province: 'Đà Nẵng', netMerchandiseVnd: 5000000n });
    assert.equal(dQuote.provider, 'DEMO_ZONE');
    assert.equal(dQuote.isLiveCarrierQuote, false);

    // GHN live quote & tracking
    const ghn = createShippingCarrierAdapter({
      mode: 'ghn',
      ghnApiToken: 'ghn-tok',
      ghnShopId: '9988',
      fetchImpl: async (url) => {
        if (String(url).includes('/shipping-order/fee')) {
          return { ok: true, status: 200, json: async () => ({ code: 200, data: { total: 85000 } }) };
        }
        return { ok: true, status: 200, json: async () => ({ code: 200, data: { status: 'delivering', updated_date: '2026-12-21T01:00:00Z' } }) };
      },
    });
    const extras = createCommerceExtrasService({ shippingCarrierAdapter: ghn });
    const q = await extras.quoteCheckout({ province: 'Đà Nẵng', subtotalVnd: '5000000', weightGrams: 12000 });
    assert.equal(q.shippingProvider, 'GHN');
    assert.equal(q.isLiveCarrierQuote, true);
    assert.equal(q.shippingFeeVnd, '85000');
    const tr = await ghn.trackShipment('GHN-L89XYZ');
    assert.equal(tr.isLiveCarrierTracking, true);
    assert.equal(tr.status, 'delivering');

    // GHTK outage falls back honestly to DEMO_ZONE
    const ghtkBroken = createShippingCarrierAdapter({
      mode: 'ghtk',
      ghtkApiToken: 'ghtk-tok',
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    const fb = await ghtkBroken.quoteShipping({ province: 'Đà Nẵng', netMerchandiseVnd: 5000000n });
    assert.equal(fb.provider, 'DEMO_ZONE');
    assert.equal(fb.isLiveCarrierQuote, false);
    assert.equal(fb.carrierFallbackReason, 'CARRIER_API_ERROR');
  });

  it('27.5 PayOS Live readiness reports exact missing gates (fail-closed) & ODG-06 remains honestly 0/47', () => {
    const repo = createMemoryStoreRepository({ seedDefaultAccounts: true });
    const pg = createPaymentGatewayService({
      repository: repo,
      config: { payments: { payosMode: 'simulated', payosLiveEnabled: false } },
    });
    const readiness = pg.getPayOsLiveReadinessStatus();
    assert.equal(readiness.liveActive, false);
    assert.ok(readiness.missingGates.includes('payosLiveEnabledFlag'));
    assert.ok(readiness.missingGates.includes('credentialsConfigured'));
    assert.ok(readiness.missingGates.includes('financeSignoffConfigured'));
    assert.ok(readiness.missingGates.includes('schema004VerifiedFlag'));

    const odg = evaluateOdg06AssetReadiness(ODG06_ASSET_SLOTS_47);
    assert.equal(odg.mandatoryCoreSlots, 47);
    assert.equal(odg.commercialReadyCount, 0);
    assert.equal(odg.status, 'BLOCKED_EXTERNAL_ODG06');
  });

  it('27.6 SSR routes (/quen-mat-khau, /dat-lai-mat-khau, /dang-nhap), /auth/google disabled gate & live-readiness RBAC verify clean', async () => {
    const rt = createRuntime({
      env: { NODE_ENV: 'test', PORT: '0', HOST: '127.0.0.1', STORAGE_DRIVER: 'memory', RATE_LIMIT_ENABLED: 'false' },
    });
    const started = await rt.start();
    try {
      for (const route of ['/dang-nhap', '/quen-mat-khau', '/dat-lai-mat-khau']) {
        const res = await fetch(`${started.baseUrl}${route}`);
        assert.equal(res.status, 200, `${route} expected 200`);
        const html = await res.text();
        assert.ok(!/<script(?![^>]*src=)/i.test(html), `${route} must not contain inline script`);
        assert.ok(!/\son(?:click|load|submit|error)=/i.test(html), `${route} must not contain inline handler`);
      }
      const gStart = await fetch(`${started.baseUrl}/auth/google`, { redirect: 'manual' });
      assert.equal(gStart.status, 503);

      const unauthTrack = await fetch(`${started.baseUrl}/api/v1/shipping/track/HDS-DEMO-1`);
      assert.equal(unauthTrack.status, 401);

      const unauthReadiness = await fetch(`${started.baseUrl}/api/v1/admin/payments/live-readiness`);
      assert.equal(unauthReadiness.status, 401);
    } finally {
      await rt.shutdown('TEST_DONE');
    }
  });

  it('27.7 Google OAuth user can set initial local password once WITHOUT currentPassword; subsequent changes require currentPassword', async () => {
    const repo = createMemoryStoreRepository({ seedDefaultAccounts: true });
    const authService = createAuthService({ repository: repo });

    const gUser = await authService.authenticateOrRegisterGoogleUser({
      email: 'newgoogle@example.com',
      emailVerified: true,
      fullName: 'New Google User',
    });
    assert.equal(await authService.needsInitialPassword(gUser.id), true);

    // First-time password setup succeeds WITHOUT currentPassword
    const setRes = await authService.changePassword(gUser.id, {
      newPassword: 'MyFirstPassword#2027',
      confirmPassword: 'MyFirstPassword#2027',
    });
    assert.equal(setRes.changed, true);
    assert.equal(setRes.mode, 'INITIAL_SET');
    assert.equal(await authService.needsInitialPassword(gUser.id), false);

    // Can now log in using email + password
    const authed = await authService.authenticate({ email: 'newgoogle@example.com', password: 'MyFirstPassword#2027' });
    assert.equal(authed.id, gUser.id);

    // Second change WITHOUT currentPassword is now strictly rejected
    await assert.rejects(
      () => authService.changePassword(gUser.id, {
        newPassword: 'SecondPassword#2028',
        confirmPassword: 'SecondPassword#2028',
      }),
      (err) => err.statusCode === 400
    );

    // Second change WITH correct currentPassword succeeds
    const changeOk = await authService.changePassword(gUser.id, {
      currentPassword: 'MyFirstPassword#2027',
      newPassword: 'SecondPassword#2028',
      confirmPassword: 'SecondPassword#2028',
    });
    assert.equal(changeOk.changed, true);
    assert.equal(changeOk.mode, 'CHANGED');
  });
});
