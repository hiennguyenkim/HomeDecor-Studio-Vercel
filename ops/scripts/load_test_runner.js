'use strict';

/**
 * HDS-MASTER-02 Track 1 — Safe Zero-Dependency Load Test Runner.
 * Refuses to target the live fallback demo or any host without explicit `--confirm-non-fallback`.
 * Intended strictly for isolated staging / commercial load-test environments (never TiDB Starter or fallback).
 */

const FORBIDDEN_HOST_PATTERNS = [/homedecor-studio-demo\.vercel\.app/i];

function parseArgs(argv) {
  const opts = {
    baseUrl: null,
    vus: 100,
    durationSec: 30,
    timeoutMs: 5000,
    confirmNonFallback: false,
    paths: ['/', '/catalog', '/api/v1/products', '/health/live'],
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (a === '--vus' && argv[i + 1]) opts.vus = Number(argv[++i]);
    else if (a === '--duration-sec' && argv[i + 1]) opts.durationSec = Number(argv[++i]);
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a === '--paths' && argv[i + 1]) opts.paths = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--confirm-non-fallback') opts.confirmNonFallback = true;
    else if (a === '--dry-run') opts.dryRun = true;
  }
  return opts;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function validateTarget(opts) {
  if (!opts.baseUrl) {
    throw Object.assign(new Error('--base-url is required'), { code: 'MISSING_BASE_URL' });
  }
  let parsed;
  try {
    parsed = new URL(opts.baseUrl);
  } catch (_) {
    throw Object.assign(new Error('Invalid --base-url'), { code: 'INVALID_BASE_URL' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('--base-url must be http or https'), { code: 'INVALID_PROTOCOL' });
  }
  for (const re of FORBIDDEN_HOST_PATTERNS) {
    if (re.test(parsed.host)) {
      throw Object.assign(new Error(`Refusing to load-test forbidden fallback host: ${parsed.host}`), {
        code: 'FORBIDDEN_FALLBACK_TARGET',
      });
    }
  }
  if (!opts.confirmNonFallback) {
    throw Object.assign(
      new Error('Safety guard: pass --confirm-non-fallback to confirm target is NOT Production/Fallback'),
      { code: 'MISSING_SAFETY_CONFIRMATION' }
    );
  }
  if (!Number.isInteger(opts.vus) || opts.vus < 1 || opts.vus > 500) {
    throw Object.assign(new Error('--vus must be an integer between 1 and 500'), { code: 'INVALID_VUS' });
  }
  if (!Number.isInteger(opts.durationSec) || opts.durationSec < 1 || opts.durationSec > 600) {
    throw Object.assign(new Error('--duration-sec must be between 1 and 600'), { code: 'INVALID_DURATION' });
  }
  return parsed.origin;
}

async function runLoadTest(opts, { fetchImpl = global.fetch } = {}) {
  const origin = validateTarget(opts);
  if (opts.dryRun) {
    return {
      dryRun: true,
      origin,
      vus: opts.vus,
      durationSec: opts.durationSec,
      paths: opts.paths,
    };
  }

  const endAtMs = Date.now() + opts.durationSec * 1000;
  const latencies = [];
  const statusBuckets = {};
  let totalRequests = 0;
  let errorCount = 0;
  let timeoutCount = 0;
  let cursor = 0;

  async function worker() {
    while (Date.now() < endAtMs) {
      const targetPath = opts.paths[cursor++ % opts.paths.length];
      const url = `${origin}${targetPath.startsWith('/') ? targetPath : `/${targetPath}`}`;
      const start = process.hrtime.bigint();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        const res = await fetchImpl(url, { method: 'GET', signal: controller.signal });
        const durMs = Number(process.hrtime.bigint() - start) / 1e6;
        latencies.push(durMs);
        totalRequests += 1;
        const bucket = `${Math.floor(res.status / 100)}xx`;
        statusBuckets[bucket] = (statusBuckets[bucket] || 0) + 1;
        if (res.status >= 500) errorCount += 1;
      } catch (err) {
        totalRequests += 1;
        errorCount += 1;
        if (err && err.name === 'AbortError') timeoutCount += 1;
        statusBuckets.network_error = (statusBuckets.network_error || 0) + 1;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const workers = Array.from({ length: opts.vus }, () => worker());
  await Promise.all(workers);

  const sorted = latencies.slice().sort((a, b) => a - b);
  const errorRate = totalRequests > 0 ? Number(((errorCount / totalRequests) * 100).toFixed(3)) : 0;
  return {
    origin,
    vus: opts.vus,
    durationSec: opts.durationSec,
    totalRequests,
    errorCount,
    timeoutCount,
    errorRatePercent: errorRate,
    statusBuckets,
    latencyMs: {
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      max: sorted.length > 0 ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
    },
    baselineThresholds: {
      errorRateUnder0_5Pct: errorRate < 0.5,
      p95Under500Ms: percentile(sorted, 95) < 500,
    },
  };
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  runLoadTest(opts)
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      process.exit(summary.dryRun || summary.errorRatePercent < 1 ? 0 : 2);
    })
    .catch((err) => {
      console.error(JSON.stringify({ error: err.code || 'LOAD_TEST_ERROR', message: err.message }));
      process.exit(1);
    });
}

module.exports = Object.freeze({
  parseArgs,
  validateTarget,
  runLoadTest,
});
