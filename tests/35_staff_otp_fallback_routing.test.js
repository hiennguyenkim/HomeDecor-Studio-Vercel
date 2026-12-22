'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { createRuntime } = require('../src/server');
const { loadConfig, ConfigValidationError, sanitizeConfigForLog } = require('../src/config/env');

async function startServer(envOverrides = {}) {
  const rt = createRuntime({
    env: {
      NODE_ENV: 'test',
      PORT: '0',
      STORAGE_DRIVER: 'memory',
      RATE_LIMIT_ENABLED: 'false',
      EMAIL_PROVIDER: 'memory_sink',
      EMAIL_FROM_ADDRESS: 'no-reply@homedecor.local',
      STAFF_OTP_FALLBACK_EMAIL: 'owner.verified@gmail.com',
      METRICS_TOKEN: 'test-metrics-secret-token-32chars-xyz',
      ...envOverrides,
    },
    seedDefaultAccounts: true,
  });
  const srv = await new Promise((resolve) => {
    const s = rt.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { rt, srv, base: `http://127.0.0.1:${srv.address().port}` };
}

class SimpleClient {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
    this.csrf = '';
  }
  saveCookies(res) {
    const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    for (const raw of list) {
      const pair = raw.split(';')[0];
      const idx = pair.indexOf('=');
      if (idx > 0) this.cookies.set(pair.slice(0, idx), pair.slice(idx + 1));
    }
  }
  cookieHeader() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async req(path, { method = 'GET', body, accept = 'application/json' } = {}) {
    const headers = { Accept: accept };
    const ch = this.cookieHeader();
    if (ch) headers.Cookie = ch;
    if (this.csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) headers['x-csrf-token'] = this.csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    this.saveCookies(res);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (json && json.csrfToken) this.csrf = json.csrfToken;
    return { status: res.status, json, text };
  }
  async login(email, password) {
    const me = await this.req('/api/v1/auth/me');
    if (me.json && me.json.csrfToken) this.csrf = me.json.csrfToken;
    const r = await this.req('/api/v1/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(r.status, 200, `Login failed for ${email}: ${r.text}`);
    return r;
  }
}

describe('35 — Option 2B: STAFF_OTP_FALLBACK_EMAIL Routing for Internal .local Accounts', () => {
  it('35.1 env.js validates STAFF_OTP_FALLBACK_EMAIL and never logs raw address', () => {
    const valid = loadConfig({
      NODE_ENV: 'test',
      STORAGE_DRIVER: 'memory',
      STAFF_OTP_FALLBACK_EMAIL: '  Owner.Ops@Gmail.com ',
    });
    assert.equal(valid.email.staffOtpFallbackEmail, 'owner.ops@gmail.com');
    const sanitized = sanitizeConfigForLog(valid);
    assert.equal(sanitized.email.staffOtpFallbackConfigured, true);
    assert.equal(JSON.stringify(sanitized).includes('owner.ops@gmail.com'), false);

    assert.throws(() => {
      loadConfig({
        NODE_ENV: 'test',
        STORAGE_DRIVER: 'memory',
        STAFF_OTP_FALLBACK_EMAIL: 'not-an-email',
      });
    }, ConfigValidationError);

    assert.throws(() => {
      loadConfig({
        NODE_ENV: 'test',
        STORAGE_DRIVER: 'memory',
        STAFF_OTP_FALLBACK_EMAIL: 'admin@homedecor.local',
      });
    }, ConfigValidationError);
  });

  it('35.2 Routes .local ADMIN/SHIPPER/DRIVER OTP & reset links to fallback while real external emails stay direct', async () => {
    const { rt, srv, base } = await startServer();
    try {
      // Seed real external customer, shipper (.local), and driver (.local)
      const adminClient = new SimpleClient(base);
      await adminClient.login('admin@homedecor.local', 'AdminRC#2026!');

      // 1) Admin (.local) renders masked fallback email on /admin and routes OTP to fallback
      const adminHtml = await adminClient.req('/admin', { accept: 'text/html' });
      assert.equal(adminHtml.status, 200);
      assert.ok(adminHtml.text.includes('ow***@gmail.com'), 'Admin page should display masked fallback email');
      assert.ok(adminHtml.text.includes('/quen-mat-khau'), 'Admin page should link to forgot password');

      const adminOtpRes = await adminClient.req('/api/v1/auth/password/send-otp', { method: 'POST', body: {} });
      assert.equal(adminOtpRes.status, 200);
      assert.equal(adminOtpRes.json.sent, true);
      assert.equal(adminOtpRes.json.routedToFallback, true);
      assert.equal(adminOtpRes.json.maskedEmail, 'ow***@gmail.com');

      let msgs = rt.services.emailAdapter.getMemorySinkMessages();
      const adminOtpMsg = msgs.find((m) => m.type === 'PASSWORD_CHANGE_OTP' && m.accountLabel === 'admin@homedecor.local');
      assert.ok(adminOtpMsg, 'Expected OTP message labeled with admin@homedecor.local');
      assert.equal(adminOtpMsg.toEmail, 'owner.verified@gmail.com');
      assert.ok(adminOtpMsg.subject.includes('[Tài khoản nội bộ: admin@homedecor.local]'));
      assert.ok(adminOtpMsg.text.includes('admin@homedecor.local'));

      // Complete admin password change using fallback OTP (proving end-to-end 2FA remains intact)
      const adminPwdChange = await adminClient.req('/api/v1/auth/password', {
        method: 'POST',
        body: {
          currentPassword: 'AdminRC#2026!',
          newPassword: 'AdminNewPass#2027!',
          confirmPassword: 'AdminNewPass#2027!',
          otpCode: adminOtpMsg.otpCode,
        },
      });
      assert.equal(adminPwdChange.status, 200);
      assert.equal(adminPwdChange.json.otpVerified, true);

      // Re-verify audit log stored masked fallback destination & routedToFallback=true (never raw fallback email)
      const issuedAudits = await rt.repository.listAuditLogsFiltered({
        action: 'PASSWORD_CHANGE_OTP_ISSUED',
        limit: 5,
      });
      assert.equal(issuedAudits[0].metadata.routedToFallback, true);
      assert.equal(issuedAudits[0].metadata.deliveryEmailMasked, 'ow***@gmail.com');
      assert.equal(JSON.stringify(issuedAudits[0]).includes('owner.verified@gmail.com'), false);

      // 2) Provision a SHIPPER (.local) and DRIVER (.local) and verify forgot-password + OTP routing
      const shipReg = new SimpleClient(base);
      const sMe = await shipReg.req('/api/v1/auth/me');
      shipReg.csrf = sMe.json.csrfToken;
      await shipReg.req('/api/v1/auth/register', {
        method: 'POST',
        body: {
          email: 'shipper.test@homedecor.local',
          password: 'ShipperPass#2026!',
          fullName: 'Shipper Nội Bộ',
          phone: '0901112233',
          privacyNoticeAccepted: true,
        },
      });
      await shipReg.login('shipper.test@homedecor.local', 'ShipperPass#2026!');
      const adminUser = await rt.repository.findUserByEmail('admin@homedecor.local');
      const shipUser = await rt.repository.findUserByEmail('shipper.test@homedecor.local');
      await rt.services.fulfillmentService.grantShipperRole(shipUser.id, {
        zone: 'TP.HCM - Q1',
        actor: adminUser,
      });
      const shipHtml = await shipReg.req('/shipper', { accept: 'text/html' });
      assert.equal(shipHtml.status, 200);
      assert.ok(shipHtml.text.includes('ow***@gmail.com'));
      assert.ok(shipHtml.text.includes('/quen-mat-khau'));

      const drvReg = new SimpleClient(base);
      const dMe = await drvReg.req('/api/v1/auth/me');
      drvReg.csrf = dMe.json.csrfToken;
      await drvReg.req('/api/v1/auth/register', {
        method: 'POST',
        body: {
          email: 'taixe.test@homedecor.local',
          password: 'DriverPass#2026!',
          fullName: 'Tài Xế Nội Bộ',
          phone: '0904445566',
          privacyNoticeAccepted: true,
        },
      });
      await drvReg.login('taixe.test@homedecor.local', 'DriverPass#2026!');
      const drvUser = await rt.repository.findUserByEmail('taixe.test@homedecor.local');
      await rt.services.fulfillmentService.grantDriverRole(drvUser.id, {
        vehiclePlate: '51C-999.88',
        payloadKg: 1000,
        actor: adminUser,
      });
      const drvHtml = await drvReg.req('/driver', { accept: 'text/html' });
      assert.equal(drvHtml.status, 200);
      assert.ok(drvHtml.text.includes('ow***@gmail.com'));
      assert.ok(drvHtml.text.includes('/quen-mat-khau'));

      // Forgot-password for .local driver routes reset link to fallback (anti-enumeration response unchanged)
      const forgotDrv = await drvReg.req('/api/v1/auth/forgot-password', {
        method: 'POST',
        body: { email: 'taixe.test@homedecor.local' },
      });
      assert.equal(forgotDrv.status, 200);
      assert.equal(forgotDrv.json.accepted, true);
      assert.equal(JSON.stringify(forgotDrv.json).includes('owner.verified@gmail.com'), false);

      // 3) Real external @gmail.com customer MUST go directly to their own email, NEVER fallback
      const realCust = new SimpleClient(base);
      const rcMe = await realCust.req('/api/v1/auth/me');
      realCust.csrf = rcMe.json.csrfToken;
      await realCust.req('/api/v1/auth/register', {
        method: 'POST',
        body: {
          email: 'real.customer@gmail.com',
          password: 'RealCustPass#2026!',
          fullName: 'Khách Hàng Thật',
          phone: '0987654321',
          privacyNoticeAccepted: true,
        },
      });
      await realCust.login('real.customer@gmail.com', 'RealCustPass#2026!');

      const realAccHtml = await realCust.req('/account', { accept: 'text/html' });
      assert.equal(realAccHtml.status, 200);
      assert.ok(realAccHtml.text.includes('re***@gmail.com'));
      assert.equal(realAccHtml.text.includes('ow***@gmail.com'), false);

      const realOtpRes = await realCust.req('/api/v1/auth/password/send-otp', { method: 'POST', body: {} });
      assert.equal(realOtpRes.status, 200);
      assert.equal(realOtpRes.json.routedToFallback, false);
      assert.equal(realOtpRes.json.maskedEmail, 're***@gmail.com');

      const forgotReal = await realCust.req('/api/v1/auth/forgot-password', {
        method: 'POST',
        body: { email: 'real.customer@gmail.com' },
      });
      assert.equal(forgotReal.status, 200);

      msgs = rt.services.emailAdapter.getMemorySinkMessages();
      const drvResetMsg = msgs.find((m) => m.type === 'PASSWORD_RESET' && m.accountLabel === 'taixe.test@homedecor.local');
      assert.ok(drvResetMsg, 'Expected driver reset email labeled with taixe.test@homedecor.local');
      assert.equal(drvResetMsg.toEmail, 'owner.verified@gmail.com');
      assert.ok(drvResetMsg.subject.includes('[Tài khoản nội bộ: taixe.test@homedecor.local]'));

      const realOtpMsg = msgs.find((m) => m.type === 'PASSWORD_CHANGE_OTP' && m.toEmail === 'real.customer@gmail.com');
      assert.ok(realOtpMsg, 'Real customer OTP must go directly to real.customer@gmail.com');
      assert.equal(realOtpMsg.accountLabel, null);
      assert.equal(realOtpMsg.subject.includes('Tài khoản nội bộ'), false);

      const realResetMsg = msgs.find((m) => m.type === 'PASSWORD_RESET' && m.toEmail === 'real.customer@gmail.com');
      assert.ok(realResetMsg, 'Real customer reset link must go directly to real.customer@gmail.com');
      assert.equal(realResetMsg.accountLabel, null);

      // Verify driver reset token actually resets password
      const tokenParam = new URL(drvResetMsg.resetUrl).searchParams.get('token');
      assert.ok(tokenParam);
      const resetRes = await drvReg.req('/api/v1/auth/reset-password', {
        method: 'POST',
        body: { token: tokenParam, newPassword: 'DriverResetPass#2027!' },
      });
      assert.equal(resetRes.status, 200);
      await drvReg.login('taixe.test@homedecor.local', 'DriverResetPass#2027!');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('35.3 Without STAFF_OTP_FALLBACK_EMAIL, .local behaves unchanged (no redirect)', async () => {
    const { rt, srv, base } = await startServer({ STAFF_OTP_FALLBACK_EMAIL: '' });
    try {
      const adminClient = new SimpleClient(base);
      await adminClient.login('admin@homedecor.local', 'AdminRC#2026!');
      const res = await adminClient.req('/api/v1/auth/password/send-otp', { method: 'POST', body: {} });
      assert.equal(res.status, 200);
      assert.equal(res.json.routedToFallback, false);
      assert.equal(res.json.maskedEmail, 'ad***@homedecor.local');
      const msgs = rt.services.emailAdapter.getMemorySinkMessages();
      const otpMsg = msgs.find((m) => m.type === 'PASSWORD_CHANGE_OTP');
      assert.equal(otpMsg.toEmail, 'admin@homedecor.local');
      assert.equal(otpMsg.accountLabel, null);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
