'use strict';

/**
 * HDS-MASTER-02 — Production-Like Capability Demo Verifier (8-component matrix)
 * Runs safe, non-destructive HTTP/API proofs against a target Public Evaluation URL
 * (e.g. https://homedecor-studio-eval.vercel.app). NEVER prints secrets, tokens, or cookies.
 *
 * Usage:
 *   EVAL_BASE_URL=https://homedecor-studio-eval.vercel.app \
 *   [EVAL_METRICS_TOKEN=...] \
 *   [EVAL_TEST_REDIS_RATE_LIMIT=true] \
 *   node ops/scripts/verify_production_like_demo.js
 */

const { summarizeProductImages } = require('../../src/config/productImages');

const BASE_URL = String(process.env.EVAL_BASE_URL || 'https://homedecor-studio-eval.vercel.app').replace(/\/+$/, '');
const METRICS_TOKEN = process.env.EVAL_METRICS_TOKEN || '';
const TEST_REDIS_RL = process.env.EVAL_TEST_REDIS_RATE_LIMIT === 'true';

async function fetchJson(urlPath, opts = {}) {
  const res = await fetch(`${BASE_URL}${urlPath}`, { redirect: 'manual', ...opts });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { status: res.status, text, json, headers: res.headers };
}

(async () => {
  const report = {
    baseUrl: BASE_URL,
    timestamp: new Date().toISOString(),
    productImagesLocal: summarizeProductImages(),
    checks: {},
    overallStatus: 'PASS',
  };

  // 1. TiDB persistence readiness
  const ready = await fetchJson('/health/ready');
  const tidbUp =
    ready.status === 200 &&
    ready.json &&
    ready.json.ready === true &&
    ready.json.checks &&
    ready.json.checks.storage &&
    ready.json.checks.storage.dialect === 'tidb';
  report.checks.tidbReadiness = {
    status: tidbUp ? 'PASS' : 'FAIL',
    httpStatus: ready.status,
    dialect: ready.json && ready.json.checks && ready.json.checks.storage ? ready.json.checks.storage.dialect : null,
    mysqlStatus: ready.json && ready.json.checks && ready.json.checks.mysql ? ready.json.checks.mysql.status : null,
  };
  if (!tidbUp) report.overallStatus = 'FAIL';

  // 2. Public storefront & disclosure checks
  const home = await fetchJson('/');
  const terms = await fetchJson('/dieu-khoan');
  const publicOk =
    home.status === 200 &&
    terms.status === 200 &&
    home.text.includes('minh họa') &&
    terms.text.includes('TÀI LIỆU DEMO');
  report.checks.publicCatalogAndDisclosures = {
    status: publicOk ? 'PASS' : 'FAIL',
    homeStatus: home.status,
    termsStatus: terms.status,
  };
  if (!publicOk) report.overallStatus = 'FAIL';

  // 3. ODG-06 honest asset readiness endpoint
  const odg = await fetchJson('/api/v1/assets/readiness');
  report.checks.odg06AssetGate = {
    status: odg.status === 200 ? 'PASS' : 'FAIL',
    gateStatus: odg.json ? odg.json.status : null,
    commercialReadyCount: odg.json ? odg.json.commercialReadyCount : null,
    mandatoryCoreSlots: odg.json ? odg.json.mandatoryCoreSlots : null,
  };
  if (odg.status !== 200) report.overallStatus = 'FAIL';

  // 4. Metrics & Persistent Worker Heartbeat (JSON + Prometheus)
  if (!METRICS_TOKEN) {
    const unauth = await fetchJson('/api/v1/metrics');
    report.checks.metricsAndHeartbeat = {
      status: unauth.status === 403 ? 'PASS_FAIL_CLOSED_ONLY' : 'FAIL',
      unauthenticatedHttpStatus: unauth.status,
      note: 'Set EVAL_METRICS_TOKEN to verify authenticated JSON + Prometheus scrape and workerHeartbeatEpochSec',
    };
    if (unauth.status !== 403) report.overallStatus = 'FAIL';
  } else {
    const unauth = await fetchJson('/api/v1/metrics');
    const authJson = await fetchJson('/api/v1/metrics', { headers: { 'X-Metrics-Token': METRICS_TOKEN } });
    const authProm = await fetchJson('/api/v1/metrics?format=prometheus', { headers: { 'X-Metrics-Token': METRICS_TOKEN } });
    const hb = authJson.json && authJson.json.operationalHealth ? authJson.json.operationalHealth.workerHeartbeatEpochSec : 0;
    const caps = authJson.json ? authJson.json.capabilities : null;
    const ok =
      unauth.status === 403 &&
      authJson.status === 200 &&
      authProm.status === 200 &&
      authProm.text.includes('hds_worker_last_heartbeat_epoch_sec');
    report.checks.metricsAndHeartbeat = {
      status: ok ? 'PASS' : 'FAIL',
      unauthenticatedHttpStatus: unauth.status,
      prometheusStatus: authProm.status,
      workerHeartbeatEpochSec: hb,
      capabilities: caps,
    };
    if (!ok) report.overallStatus = 'FAIL';
  }

  // 5. Optional live Redis distributed rate-limit 429 check (explicit opt-in so normal runs stay gentle)
  if (!TEST_REDIS_RL) {
    report.checks.redisRateLimit = {
      status: 'SKIPPED',
      note: 'Pass EVAL_TEST_REDIS_RATE_LIMIT=true after enabling Upstash Redis on eval to prove HTTP 429',
    };
  } else {
    const statuses = [];
    for (let i = 0; i < 23; i += 1) {
      const r = await fetchJson('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'rl-probe@example.invalid', password: 'WrongPassword#123' }),
      });
      statuses.push(r.status);
      if (r.status === 429) break;
    }
    const hit429 = statuses.includes(429);
    report.checks.redisRateLimit = {
      status: hit429 ? 'PASS' : 'FAIL',
      attempts: statuses.length,
      saw429: hit429,
      lastStatus: statuses[statuses.length - 1],
    };
    if (!hit429) report.overallStatus = 'FAIL';
  }

  // 6. Private room storage gate probe (non-destructive)
  const roomDeny = await fetchJson('/api/v1/studio/rooms/preview/non-existent-probe-id');
  report.checks.privateRoomStorageGate = {
    status: roomDeny.status === 403 || roomDeny.status === 404 ? 'PASS' : 'FAIL',
    httpStatus: roomDeny.status,
    code: roomDeny.json ? roomDeny.json.error || roomDeny.json.code : null,
  };
  if (!(roomDeny.status === 403 || roomDeny.status === 404)) report.overallStatus = 'FAIL';

  // 7. Webhook fail-closed signature check (PayOS & Bank Webhook)
  const badPayOs = await fetchJson('/api/v1/webhooks/payos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-payos-signature': 'invalid-sig' },
    body: JSON.stringify({ eventId: 'evt-probe-invalid' }),
  });
  const badBank = await fetchJson('/api/v1/webhooks/bank', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-bank-signature': 'invalid-sig' },
    body: JSON.stringify({ txId: 'tx-probe-invalid' }),
  });
  const whOk = [400, 401, 403, 503].includes(badPayOs.status) && [400, 401, 403, 503].includes(badBank.status);
  report.checks.webhookSignatureReject = {
    status: whOk ? 'PASS' : 'FAIL',
    payosBadSigStatus: badPayOs.status,
    bankBadSigStatus: badBank.status,
  };
  if (!whOk) report.overallStatus = 'FAIL';

  console.log(JSON.stringify(report, null, 2));
  process.exit(report.overallStatus === 'PASS' ? 0 : 1);
})().catch((err) => {
  console.error('VERIFY_PRODUCTION_LIKE_DEMO_ERROR:', err.message);
  process.exit(1);
});
