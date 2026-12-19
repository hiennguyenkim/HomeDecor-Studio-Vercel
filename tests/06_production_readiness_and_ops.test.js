'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, ConfigValidationError, sanitizeConfigForLog } = require('../src/config/env');
const {
  CANONICAL_PAYOS_LIVE_ORIGIN,
  sortObjDataByKey,
  convertObjToQueryStr,
  buildCanonicalPayOsSignatureData,
  signCreatePaymentRequest,
  signPayOsPaymentWebhookData,
  signPayOsData,
  verifyPayOsWebhookDataSignature,
  verifyPayOsWebhookEnvelope,
  assertAllowedPayOsBaseUrl,
  createPayOsLiveAdapter,
} = require('../src/infra/payosLiveAdapter');
const { escapeCsvCell } = require('../src/services/reconciliationService');
const { evaluateOdg06AssetReadiness } = require('../ops/scripts/verify_odg06_assets');
const { startTestRuntime, CookieClient } = require('./_helpers');

const RC_ROOT = path.resolve(__dirname, '..');

test('ProdOps 06.1: PayOS Live Adapter enforces fail-closed config gates, SSRF origin lock, canonical sorted HMAC-SHA256, and mocked v2 link creation', async () => {
  // Missing Finance signoff or credentials MUST fail closed
  assert.throws(
    () => loadConfig({ PAYOS_MODE: 'live', PAYOS_LIVE_ENABLED: 'true', PAYOS_CLIENT_ID: 'cid' }),
    (err) => err instanceof ConfigValidationError && err.issues.some((i) => i.field === 'PAYOS_MODE')
  );

  // Untrusted SSRF PayOS base URL MUST fail closed
  assert.throws(
    () => assertAllowedPayOsBaseUrl('https://evil.payos.attacker.example'),
    (err) => err.code === 'PAYOS_UNTRUSTED_ORIGIN_FORBIDDEN'
  );
  assert.throws(
    () => assertAllowedPayOsBaseUrl('http://api-merchant.payos.vn'),
    (err) => err.code === 'PAYOS_UNTRUSTED_ORIGIN_FORBIDDEN'
  );

  // Full explicit Finance + credentials unlock succeeds and redacts secrets in logs
  const liveCfg = loadConfig({
    PAYOS_MODE: 'live',
    PAYOS_LIVE_ENABLED: 'true',
    PAYOS_CLIENT_ID: 'live-client-id-secret',
    PAYOS_API_KEY: 'live-api-key-secret',
    PAYOS_CHECKSUM_KEY: 'live-checksum-key-secret-32chars',
    FINANCE_LIVE_SIGNOFF_REF: 'FIN-SIGNOFF-2026-001',
    PAYOS_WEBHOOK_SECRET: 'live-webhook-secret-32chars-value',
  });
  assert.equal(liveCfg.payments.payosMode, 'live');
  assert.equal(liveCfg.payments.financeLiveSignoffRef, 'FIN-SIGNOFF-2026-001');
  const sanitized = JSON.stringify(sanitizeConfigForLog(liveCfg));
  assert.ok(!sanitized.includes('live-client-id-secret'));
  assert.ok(!sanitized.includes('live-api-key-secret'));
  assert.ok(!sanitized.includes('live-checksum-key-secret'));

  // Canonical PayOS sorted-key HMAC-SHA256 verification
  const sampleData = {
    returnUrl: 'https://homedecor.vn/return',
    amount: 12900000,
    orderCode: 2026121801,
    cancelUrl: 'https://homedecor.vn/cancel',
    description: 'HDS 2026121801',
  };
  const canonical = buildCanonicalPayOsSignatureData(sampleData);
  assert.equal(
    canonical,
    'amount=12900000&cancelUrl=https://homedecor.vn/cancel&description=HDS 2026121801&orderCode=2026121801&returnUrl=https://homedecor.vn/return'
  );
  const sig = signPayOsData(sampleData, 'unit-test-checksum-key-32chars');
  assert.equal(verifyPayOsWebhookDataSignature(sampleData, sig, 'unit-test-checksum-key-32chars'), true);
  assert.equal(verifyPayOsWebhookDataSignature(sampleData, '0'.repeat(64), 'unit-test-checksum-key-32chars'), false);

  // Mocked PayOS v2 payment link creation (zero live network calls)
  let capturedUrl = null;
  let capturedHeaders = null;
  let capturedBody = null;
  const adapter = createPayOsLiveAdapter({
    clientId: 'cid-mock',
    apiKey: 'apikey-mock',
    checksumKey: 'checksum-mock-32chars',
    financeSignoffRef: 'FIN-TEST-001',
    fetchFn: async (url, opts) => {
      capturedUrl = url;
      capturedHeaders = opts.headers;
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            code: '00',
            data: {
              paymentLinkId: 'pl-live-mock-001',
              checkoutUrl: 'https://pay.payos.vn/web/pl-live-mock-001',
              qrCode: '000201010212',
              status: 'PENDING',
            },
          };
        },
      };
    },
  });

  const link = await adapter.createPaymentLink({
    orderCodeInt: 2026121801,
    amountVnd: 12900000,
    description: 'HDS-20261218-01',
    returnUrl: 'https://homedecor.vn/orders/1',
    cancelUrl: 'https://homedecor.vn/orders/1?cancelled=1',
    expiredAtUnixSec: 1797600000,
  });
  assert.equal(capturedUrl, `${CANONICAL_PAYOS_LIVE_ORIGIN}/v2/payment-requests`);
  assert.equal(capturedHeaders['x-client-id'], 'cid-mock');
  assert.equal(capturedHeaders['x-api-key'], 'apikey-mock');
  assert.equal(capturedBody.signature.length, 64);
  assert.equal(link.providerMode, 'PAYOS_LIVE');
  assert.equal(link.paymentLinkId, 'pl-live-mock-001');
});

test('ProdOps 06.2: Finance Settlement & Reconciliation API — whole-VND BigInt totals, formula-injection-safe CSV export, and Admin exception resolution', async () => {
  assert.equal(escapeCsvCell('=CMD|calc'), `"'=CMD|calc"`);
  assert.equal(escapeCsvCell('+SUM(A1:A2)'), `"'+SUM(A1:A2)"`);
  assert.equal(escapeCsvCell('@HYPERLINK("x")'), `"'@HYPERLINK(""x"")"`);

  const srv = await startTestRuntime();
  try {
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

    // Create PayOS order and trigger amount mismatch webhook -> MANUAL_RECONCILIATION
    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-17', quantity: 1 } });
    const chk = await cust.request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'recon-payos-0001' },
      body: {
        paymentMethod: 'PAYOS',
        recipientName: 'Nguyễn Minh Anh',
        phone: '0912345678',
        address: '12 Lê Lợi, Quận 1',
        province: 'TP. Hồ Chí Minh',
      },
    });
    assert.equal(chk.status, 201);
    const orderId = chk.data.order.id;

    const mismatchPayload = {
      webhookEventId: 'wh-recon-mismatch-1',
      paymentTransactionId: 'tx-recon-mismatch-1',
      orderId,
      eventType: 'PAYMENT_PAID',
      providerSequence: 1,
      providerEventAt: '2026-12-18T19:50:00.000+07:00',
      amountVnd: '1000', // deliberate mismatch vs 2450000
    };
    const raw = JSON.stringify(mismatchPayload);
    const sig = srv.runtime.services.paymentGatewayService.signWebhookPayload(raw);
    const wh = await fetch(`${srv.baseUrl}/api/v1/webhooks/payos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-payos-signature': sig },
      body: raw,
    });
    assert.equal(wh.status, 200);

    // Non-admin MUST be blocked 403
    const custDenied = await cust.request('/api/v1/admin/reconciliation/report');
    assert.equal(custDenied.status, 403);

    // Admin fetches JSON + CSV reports and resolves exception
    const admin = new CookieClient(srv.baseUrl);
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');

    const jsonRep = await admin.request('/api/v1/admin/reconciliation/report');
    assert.equal(jsonRep.status, 200);
    assert.equal(jsonRep.data.currency, 'VND');
    assert.equal(jsonRep.data.financeLiveQualificationStatus, 'BLOCKED_PENDING_PAYOS_LIVE_AND_FINANCE_SIGNOFF');
    assert.equal(jsonRep.data.totals.unresolvedExceptionCount, 1);
    assert.equal(jsonRep.data.exceptions[0].reconciliationStatus, 'MISMATCH_AMOUNT');

    const csvRep = await admin.request('/api/v1/admin/reconciliation/report?format=csv', {
      headers: { Accept: 'text/csv' },
    });
    assert.equal(csvRep.status, 200);
    assert.ok(csvRep.text.includes('order_code'));
    assert.ok(csvRep.text.includes('MISMATCH_AMOUNT'));

    const resolved = await admin.request(`/api/v1/admin/reconciliation/${orderId}/resolve`, {
      method: 'POST',
      body: { resolutionNote: 'Finance verified manual bank refund ref #FIN-2026-99' },
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.data.reconciliationStatus, 'RESOLVED');

    const afterRep = await admin.request('/api/v1/admin/reconciliation/report');
    assert.equal(afterRep.data.totals.unresolvedExceptionCount, 0);
  } finally {
    await srv.stop();
  }
});

test('ProdOps 06.3: Law 91/2025 Privacy DSAR Export (secret-free), Consent Withdrawal Ledger, and Expired Room Upload TTL Purge', async () => {
  const srv = await startTestRuntime();
  try {
    const cust = new CookieClient(srv.baseUrl);
    await cust.initSession();
    const reg = await cust.request('/api/v1/auth/register', {
      method: 'POST',
      body: {
        email: 'dsar-customer@homedecor.local',
        password: 'DsarPass#2026!',
        fullName: 'Trần Bảo Châu',
        phone: '0912345679',
        privacyNoticeAccepted: true,
      },
    });
    assert.equal(reg.status, 201);

    const dsar = await cust.request('/api/v1/auth/privacy-export');
    assert.equal(dsar.status, 200);
    assert.equal(dsar.data.profile.email, 'dsar-customer@homedecor.local');
    assert.equal(dsar.data.profile.passwordHash, undefined);
    assert.ok(dsar.data.consentHistory.some((c) => c.action === 'ACCEPTED'));

    const withdraw = await cust.request('/api/v1/auth/consent/withdraw', {
      method: 'POST',
      body: { reason: 'Customer opted out of optional marketing' },
    });
    assert.equal(withdraw.status, 200);
    assert.equal(withdraw.data.withdrawn, true);
    assert.equal(withdraw.data.consentLog.action, 'WITHDRAWN');

    const dsarAfter = await cust.request('/api/v1/auth/privacy-export');
    assert.ok(dsarAfter.data.consentHistory.some((c) => c.action === 'WITHDRAWN'));

    // Create an expired uploaded_rooms record and verify Admin TTL purge removes it
    await srv.runtime.repository.createUploadedRoomRecord({
      userId: reg.data.user.id,
      guestToken: null,
      storageKey: 'private/expired-room-test.png',
      detectedMime: 'image/png',
      byteLength: 4096,
      expiresAt: '2026-01-01T00:00:00.000+07:00',
    });

    const admin = new CookieClient(srv.baseUrl);
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');
    const purge = await admin.request('/api/v1/admin/studio/purge-expired-uploads', {
      method: 'POST',
      body: { simulateNowIso: '2026-12-18T20:00:00.000+07:00' },
    });
    assert.equal(purge.status, 200);
    assert.equal(purge.data.purgedCount, 1);
  } finally {
    await srv.stop();
  }
});

test('ProdOps 06.4: ODG-06 47-Slot Commercial Asset Verifier strictly rejects placeholders and academic-demo substitutes', () => {
  const current = evaluateOdg06AssetReadiness();
  assert.equal(current.mandatoryCoreSlots, 47);
  assert.equal(current.commercialReadyCount, 0);
  assert.equal(current.commercialGatePassed, false);
  assert.equal(current.status, 'BLOCKED_EXTERNAL_ODG06');

  // Academic-demo substitution attempt MUST be flagged
  const fakeSlots = [
    {
      slotId: 'ODG06-IMG-P-01',
      status: 'COMMERCIAL_READY',
      licenseStatus: 'COMMERCIAL_OWNED',
      provenanceRef: 'HomeDecor-Studio/academic-demo/public/img/p-01.png',
    },
  ];
  const fakeReport = evaluateOdg06AssetReadiness(fakeSlots);
  assert.equal(fakeReport.commercialGatePassed, false);
  assert.ok(fakeReport.slots[0].issues.includes('FORBIDDEN_ACADEMIC_OR_PLACEHOLDER_SUBSTITUTE'));
});

test('ProdOps 06.5: Production Ops Artifacts (Dockerfile SIGTERM, Nginx Condition A, Alerts YAML) & Prometheus Metrics Endpoint', async () => {
  const dockerfile = fs.readFileSync(path.join(RC_ROOT, 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('STOPSIGNAL SIGTERM'));
  assert.ok(dockerfile.includes('USER node'));
  assert.ok(dockerfile.includes('CMD ["node", "src/server.js"]'));
  assert.ok(dockerfile.includes('TZ=Asia/Ho_Chi_Minh'));

  const nginxConf = fs.readFileSync(path.join(RC_ROOT, 'ops/nginx/homedecor-studio.conf'), 'utf8');
  assert.ok(nginxConf.includes('proxy_set_header X-Request-Id $request_id;'));
  assert.ok(nginxConf.includes('server 127.0.0.1:3100'));
  assert.ok(nginxConf.includes('client_max_body_size 8m;'));
  assert.ok(nginxConf.includes('/api/v1/webhooks/payos(?:/v2)?'));

  const alertsYml = fs.readFileSync(path.join(RC_ROOT, 'ops/monitoring/alerts.yml'), 'utf8');
  assert.ok(alertsYml.includes('hds_readiness_quarantined_destroy_failures_total'));
  assert.ok(alertsYml.includes('hds_outbox_dead_letter_total'));

  const srv = await startTestRuntime({ METRICS_TOKEN: 'prom-scrape-secret-token-2026' });
  try {
    const prom = await fetch(`${srv.baseUrl}/api/v1/metrics?format=prometheus`, {
      headers: { 'x-metrics-token': 'prom-scrape-secret-token-2026' },
    });
    assert.equal(prom.status, 200);
    const body = await prom.text();
    assert.ok(body.includes('hds_http_requests_total'));
    assert.ok(body.includes('hds_readiness_quarantined_destroy_failures_total 0'));
    assert.ok(body.includes('hds_outbox_dead_letter_total'));
  } finally {
    await srv.stop();
  }
});

test('ProdOps 06.6: Official PayOS v2 Payment Webhook `data` Conformance — canonicalization (null/undefined/nested arrays), 8 security/business scenarios, never auto-PAID', async () => {
  // 1. Canonicalization rules per official PayOS Node.js SDK
  const rawDataWithEdgeCases = {
    zeta: undefined,
    nullField: null,
    strNull: 'null',
    strUndef: 'undefined',
    items: [{ z: 2, a: 1 }],
    amount: 2450000,
  };
  const canonical = convertObjToQueryStr(sortObjDataByKey(rawDataWithEdgeCases));
  assert.equal(
    canonical,
    'amount=2450000&items=[{"a":1,"z":2}]&nullField=&strNull=&strUndef='
  );

  // Signing outer envelope MUST NOT pass payload.data verification
  const key = 'payos-conformance-checksum-key-32ch';
  const sampleData = { orderCode: 123456, amount: 3000, currency: 'VND', code: '00' };
  const outerSigned = signPayOsPaymentWebhookData({ code: '00', desc: 'success', success: true, data: sampleData }, key);
  const outerCheck = verifyPayOsWebhookEnvelope(
    { code: '00', desc: 'success', success: true, data: sampleData, signature: outerSigned },
    key
  );
  assert.equal(outerCheck.valid, false);
  assert.equal(outerCheck.reason, 'SIGNATURE_MISMATCH');

  // Payment-request creation signature uses strictly the 5 request fields
  const reqSig = signCreatePaymentRequest(
    { amount: 3000, cancelUrl: 'https://a/c', description: 'HDS 1', orderCode: 1, returnUrl: 'https://a/r' },
    key
  );
  assert.equal(reqSig.length, 64);

  // 2. Full HTTP + transactional verification across all 8 required scenarios
  const srv = await startTestRuntime();
  try {
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

    const createPayOsOrder = async (idemKey, productId = 'p-17') => {
      await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId, quantity: 1 } });
      const res = await cust.request('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: {
          paymentMethod: 'PAYOS',
          recipientName: 'Nguyễn Minh Anh',
          phone: '0912345678',
          address: '12 Lê Lợi, Quận 1',
          province: 'TP. Hồ Chí Minh',
        },
      });
      assert.equal(res.status, 201);
      return res.data.order;
    };

    const postOfficialWebhook = async (envelope) => {
      const res = await fetch(`${srv.baseUrl}/api/v1/webhooks/payos/v2`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
      });
      return { status: res.status, data: await res.json() };
    };

    const ord1 = await createPayOsOrder('payos-v2-ord-0001');
    const validData1 = {
      orderCode: 2026121801,
      amount: Number(ord1.finalAmountVnd),
      description: `Thanh toan ${ord1.orderCode}`,
      accountNumber: '12345678',
      reference: 'FT2026121800001',
      transactionDateTime: '2026-12-18 20:20:00',
      currency: 'VND',
      paymentLinkId: 'plink-official-0001',
      code: '00',
      desc: 'Thành công',
      counterAccountBankId: null,
      counterAccountName: '',
      virtualAccountNumber: '',
    };
    const validSig1 = srv.runtime.services.paymentGatewayService.signOfficialWebhookData(validData1);
    const validEnvelope1 = { code: '00', desc: 'success', success: true, data: validData1, signature: validSig1 };

    // (2) Modified data -> 401
    const tampered = await postOfficialWebhook({
      ...validEnvelope1,
      data: { ...validData1, amount: Number(ord1.finalAmountVnd) + 1 },
    });
    assert.equal(tampered.status, 401);
    assert.equal(tampered.data.code, 'WEBHOOK_SIGNATURE_INVALID');

    // (3) Wrong checksum key -> 401
    const wrongKeySig = signPayOsPaymentWebhookData(validData1, 'completely-wrong-checksum-key-9999');
    const wrongKeyRes = await postOfficialWebhook({ ...validEnvelope1, signature: wrongKeySig });
    assert.equal(wrongKeyRes.status, 401);
    assert.equal(wrongKeyRes.data.code, 'WEBHOOK_SIGNATURE_INVALID');

    // (4) Missing & malformed signature -> 401
    const missingSig = await postOfficialWebhook({ code: '00', desc: 'success', success: true, data: validData1 });
    assert.equal(missingSig.status, 401);
    const malformedSig = await postOfficialWebhook({ ...validEnvelope1, signature: 'not-a-64-hex-sig!' });
    assert.equal(malformedSig.status, 401);

    // (5) Missing required data (missing outer data object OR signed incomplete data) -> 400
    const missingDataObj = await postOfficialWebhook({ code: '00', desc: 'success', success: true, signature: validSig1 });
    assert.equal(missingDataObj.status, 400);
    assert.equal(missingDataObj.data.code, 'WEBHOOK_DATA_INVALID');

    const incompleteData = { orderCode: 2026121801, amount: Number(ord1.finalAmountVnd) };
    const incompleteSig = srv.runtime.services.paymentGatewayService.signOfficialWebhookData(incompleteData);
    const incompleteRes = await postOfficialWebhook({
      code: '00',
      desc: 'success',
      success: true,
      data: incompleteData,
      signature: incompleteSig,
    });
    assert.equal(incompleteRes.status, 400);
    assert.equal(incompleteRes.data.code, 'WEBHOOK_DATA_INVALID');

    // (1) Official valid PayOS webhook -> 200 APPLIED (PENDING -> PAID)
    const okRes = await postOfficialWebhook(validEnvelope1);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.outcome, 'APPLIED');
    assert.equal(okRes.data.newStatus, 'PAID');

    // (6) Duplicate webhook replay -> 200 DUPLICATE_EVENT_NOOP
    const dupRes = await postOfficialWebhook(validEnvelope1);
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.data.outcome, 'DUPLICATE_EVENT_NOOP');

    // (7) Order / amount / currency mismatch -> MANUAL_RECONCILIATION (NEVER marked PAID)
    const ord2 = await createPayOsOrder('payos-v2-ord-0002', 'p-18');
    const badAmountData = {
      ...validData1,
      orderCode: 2026121802,
      description: `Thanh toan ${ord2.orderCode}`,
      reference: 'FT2026121800002',
      paymentLinkId: 'plink-official-0002',
      amount: 1000,
    };
    const badAmtRes = await postOfficialWebhook({
      code: '00',
      desc: 'success',
      success: true,
      data: badAmountData,
      signature: srv.runtime.services.paymentGatewayService.signOfficialWebhookData(badAmountData),
    });
    assert.equal(badAmtRes.status, 200);
    assert.equal(badAmtRes.data.outcome, 'MANUAL_RECONCILIATION');
    assert.equal(badAmtRes.data.reason, 'AMOUNT_MISMATCH');
    assert.equal((await srv.runtime.repository.findOrderById(ord2.id)).order.status, 'PENDING');

    const badCurrData = {
      ...badAmountData,
      amount: Number(ord2.finalAmountVnd),
      currency: 'USD',
      reference: 'FT2026121800003',
    };
    const badCurrRes = await postOfficialWebhook({
      code: '00',
      desc: 'success',
      success: true,
      data: badCurrData,
      signature: srv.runtime.services.paymentGatewayService.signOfficialWebhookData(badCurrData),
    });
    assert.equal(badCurrRes.status, 200);
    assert.equal(badCurrRes.data.outcome, 'MANUAL_RECONCILIATION');
    assert.equal(badCurrRes.data.reason, 'UNSUPPORTED_CURRENCY');
    assert.equal((await srv.runtime.repository.findOrderById(ord2.id)).order.status, 'PENDING');

    // Non-existent order -> 404 ORDER_NOT_FOUND
    const unknownOrderData = {
      ...validData1,
      orderCode: 99999999,
      description: 'Thanh toan HDS-20990101-FFFFFF',
      reference: 'FT2026121800099',
    };
    const unknownOrderRes = await postOfficialWebhook({
      code: '00',
      desc: 'success',
      success: true,
      data: unknownOrderData,
      signature: srv.runtime.services.paymentGatewayService.signOfficialWebhookData(unknownOrderData),
    });
    assert.equal(unknownOrderRes.status, 404);
    assert.equal(unknownOrderRes.data.code, 'ORDER_NOT_FOUND');

    // (8) Invalid state transition (SHIPPING -> PAID) -> 409 ILLEGAL_TRANSITION (never overwritten to PAID)
    const ord3 = await createPayOsOrder('payos-v2-ord-0003', 'p-19');
    await srv.runtime.repository.updateOrder(ord3.id, { status: 'SHIPPING', trackingCode: 'VN-LOCKED-3' });
    const shippingPaidData = {
      ...validData1,
      orderCode: 2026121803,
      description: `Thanh toan ${ord3.orderCode}`,
      amount: Number(ord3.finalAmountVnd),
      reference: 'FT2026121800033',
      paymentLinkId: 'plink-official-0003',
    };
    const invalidTrRes = await postOfficialWebhook({
      code: '00',
      desc: 'success',
      success: true,
      data: shippingPaidData,
      signature: srv.runtime.services.paymentGatewayService.signOfficialWebhookData(shippingPaidData),
    });
    assert.equal(invalidTrRes.status, 409);
    assert.equal(invalidTrRes.data.code, 'ILLEGAL_TRANSITION');
    assert.equal((await srv.runtime.repository.findOrderById(ord3.id)).order.status, 'SHIPPING');

    // Provider non-'00' failure code MUST NOT mark PENDING order as PAID
    const failCodeData = {
      ...badAmountData,
      amount: Number(ord2.finalAmountVnd),
      currency: 'VND',
      reference: 'FT2026121800004',
      code: '01',
      desc: 'Giao dịch thất bại',
    };
    const failCodeRes = await postOfficialWebhook({
      code: '01',
      desc: 'failed',
      success: false,
      data: failCodeData,
      signature: srv.runtime.services.paymentGatewayService.signOfficialWebhookData(failCodeData),
    });
    assert.equal(failCodeRes.status, 200);
    assert.equal(failCodeRes.data.reason, 'PROVIDER_NON_SUCCESS_CODE');
    assert.equal((await srv.runtime.repository.findOrderById(ord2.id)).order.status, 'PENDING');

    // Confirm zero secret leakage in captured runtime logs
    const allLogs = srv.stdoutCap.lines.join('\n') + srv.stderrCap.lines.join('\n');
    assert.ok(!allLogs.includes('test-payos-webhook-secret'));
  } finally {
    await srv.stop();
  }
});
