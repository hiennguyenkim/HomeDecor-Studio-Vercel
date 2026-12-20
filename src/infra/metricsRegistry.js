'use strict';

function computePercentile(sortedValues, percentile) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sortedValues.length) - 1)
  );
  return Number(sortedValues[idx].toFixed(2));
}

function createMetricsRegistry({ maxLatencySamples = 2000 } = {}) {
  const startedAtMs = Date.now();
  const counters = {
    httpRequestsTotal: 0,
    http4xxTotal: 0,
    http5xxTotal: 0,
    rateLimitRejectedTotal: 0,
    csrfRejectedTotal: 0,
    checkoutSuccessTotal: 0,
    checkoutIdempotentReplayTotal: 0,
    checkoutOversellBlockedTotal: 0,
    webhookAcceptedTotal: 0,
    webhookDuplicateTotal: 0,
    webhookSignatureRejectedTotal: 0,
    outboxPublishedTotal: 0,
    outboxDeadLetterTotal: 0,
    workerJobRunsTotal: 0,
    workerJobErrorsTotal: 0,
    bankNotifUntrustedTotal: 0,
    bankNotifAmountMismatchTotal: 0,
    bankNotifDuplicateTotal: 0,
    dbPoolAcquireTimeoutTotal: 0,
  };
  const gauges = {
    workerLastHeartbeatEpochSec: 0,
  };
  const latenciesMs = [];

  function recordHttpRequest({ statusCode, durationMs }) {
    counters.httpRequestsTotal += 1;
    if (statusCode >= 400 && statusCode < 500) counters.http4xxTotal += 1;
    if (statusCode >= 500) counters.http5xxTotal += 1;
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
      if (latenciesMs.length >= maxLatencySamples) {
        latenciesMs.shift();
      }
      latenciesMs.push(durationMs);
    }
  }

  function increment(counterName, delta = 1) {
    if (Object.prototype.hasOwnProperty.call(counters, counterName)) {
      counters[counterName] += delta;
    }
  }

  function setGauge(gaugeName, value) {
    if (Object.prototype.hasOwnProperty.call(gauges, gaugeName) && Number.isFinite(Number(value))) {
      gauges[gaugeName] = Number(value);
    }
  }

  function snapshot() {
    const sorted = [...latenciesMs].sort((a, b) => a - b);
    return {
      uptimeSeconds: Number(((Date.now() - startedAtMs) / 1000).toFixed(2)),
      counters: { ...counters },
      gauges: { ...gauges },
      httpLatencyMs: {
        samples: sorted.length,
        p50: computePercentile(sorted, 50),
        p95: computePercentile(sorted, 95),
        p99: computePercentile(sorted, 99),
        max: sorted.length > 0 ? Number(sorted[sorted.length - 1].toFixed(2)) : 0,
      },
    };
  }

  return Object.freeze({
    recordHttpRequest,
    increment,
    setGauge,
    snapshot,
  });
}

module.exports = Object.freeze({
  createMetricsRegistry,
});
