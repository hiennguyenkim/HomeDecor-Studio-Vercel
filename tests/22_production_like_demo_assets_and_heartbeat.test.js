'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { createRuntime } = require('../src/server');
const {
  PRODUCT_IMAGE_MANIFEST,
  getProductImage,
  summarizeProductImages,
} = require('../src/config/productImages');
const { createBackgroundWorker } = require('../src/workers/backgroundWorker');

describe('22 — HDS-MASTER-02 GO-A Production-Like Demo (Image Manifest, SVG Fallback & Persistent Heartbeat)', () => {
  it('22.1 productImageManifest tracks all 20/20 canonical SKUs with verified sha256 and keeps ODG-06 0/47 separate', () => {
    assert.equal(PRODUCT_IMAGE_MANIFEST.items.length, 20);
    assert.match(PRODUCT_IMAGE_MANIFEST.commercialOdg06Status, /0\/47/);
    for (const item of PRODUCT_IMAGE_MANIFEST.items) {
      assert.equal(item.commercialOdg06Verified, false);
      assert.equal(item.status, 'DEMO_READY');
      assert.match(item.expectedFile, /^\/images\/products\/[a-z0-9-]+\.jpg$/);
      assert.ok(item.provenanceRef && item.provenanceRef.length >= 8, `Missing provenanceRef for ${item.productId}`);
      const meta = getProductImage(item.productId);
      assert.ok(meta, `Expected local self-hosted image for ${item.productId}`);
      const abs = path.join(__dirname, '..', 'src', 'public', meta.imageUrl);
      assert.ok(fs.existsSync(abs), `Missing file on disk: ${abs}`);
      const actualSha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      assert.equal(actualSha, meta.sha256, `Manifest sha256 mismatch for ${item.productId}`);
    }

    const summary = summarizeProductImages();
    assert.equal(summary.totalSkus, 20);
    assert.equal(summary.availableCount, 20, 'Expected all 20 SKU photos present on disk');
    assert.equal(summary.pendingCount, 0);

    // Non-existent product cleanly returns null (SVG fallback)
    assert.equal(getProductImage('p-999-missing'), null);
  });

  it('22.2 Storefront renders self-hosted <img> for all SKUs with transparent Demo labels and zero CSP violation', async () => {
    const rt = createRuntime({
      env: {
        NODE_ENV: 'test',
        PORT: '0',
        STORAGE_DRIVER: 'memory',
        RATE_LIMIT_ENABLED: 'false',
        METRICS_TOKEN: 'test-metrics-secret-token-32chars-xyz',
      },
      seedDefaultAccounts: true,
    });
    const srv = await new Promise((resolve) => {
      const s = rt.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${srv.address().port}`;
      const cat = await fetch(`${base}/catalog`);
      assert.equal(cat.status, 200);
      const catHtml = await cat.text();
      assert.ok(catHtml.includes('/images/products/sofa-vai-bac-au-oslo-3-cho.jpg'));
      assert.ok(catHtml.includes('title="Ảnh minh họa bản Demo'));
      assert.ok(!/\sstyle\s*=/i.test(catHtml), 'Catalog must contain zero inline styles');
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(catHtml), 'Catalog must contain zero inline scripts');

      const catAura = await fetch(`${base}/catalog?q=Aura`);
      assert.equal(catAura.status, 200);
      const catAuraHtml = await catAura.text();
      assert.ok(catAuraHtml.includes('/images/products/guong-dung-toan-than-khung-vom-aura.jpg'));
      assert.ok(catAuraHtml.includes('title="Ảnh minh họa bản Demo'));
      assert.ok(!/\sstyle\s*=/i.test(catAuraHtml), 'Catalog search must contain zero inline styles');
      assert.ok(!/<script(?![^>]*\bsrc=)/i.test(catAuraHtml), 'Catalog search must contain zero inline scripts');

      const imgRes = await fetch(`${base}/images/products/guong-dung-toan-than-khung-vom-aura.jpg`);
      assert.equal(imgRes.status, 200);
      assert.match(imgRes.headers.get('content-type') || '', /image\/jpeg/i);

      const pdp20 = await fetch(`${base}/san-pham/guong-dung-toan-than-khung-vom-aura`);
      assert.equal(pdp20.status, 200);
      const pdpHtml = await pdp20.text();
      assert.ok(pdpHtml.includes('pdp-gallery-img'));
      assert.ok(pdpHtml.includes('Hình ảnh tham khảo'));
      const readyRes = await fetch(`${base}/api/v1/assets/readiness`);
      assert.equal(readyRes.status, 200);
      const readyJson = await readyRes.json();
      assert.equal(readyJson.commercialReadyCount, 0);
      assert.equal(readyJson.mandatoryCoreSlots, 47);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });

  it('22.3 Worker persists WORKER_CYCLE_HEARTBEAT in audit_logs (Zero-DDL) and /api/v1/metrics surfaces it across fresh Web runtime', async () => {
    const rt = createRuntime({
      env: {
        NODE_ENV: 'test',
        PORT: '0',
        STORAGE_DRIVER: 'memory',
        RATE_LIMIT_ENABLED: 'false',
        METRICS_TOKEN: 'test-metrics-secret-token-32chars-xyz',
      },
      seedDefaultAccounts: true,
    });
    const srv = await new Promise((resolve) => {
      const s = rt.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${srv.address().port}`;
      // Before worker run -> persistent heartbeat is 0
      const mBefore = await fetch(`${base}/api/v1/metrics`, {
        headers: { 'X-Metrics-Token': 'test-metrics-secret-token-32chars-xyz' },
      });
      assert.equal(mBefore.status, 200);
      const jBefore = await mBefore.json();
      assert.equal(jBefore.operationalHealth.workerHeartbeatPersistentEpochSec, 0);
      assert.equal(jBefore.capabilities.aiVisionEnabled, false);

      // Run a standalone worker cycle with empty in-memory metrics (simulating separate Vercel CLI worker process)
      const worker = createBackgroundWorker({
        repository: rt.repository,
        outboxWorkerService: { drainPending: async () => [] },
        checkoutAndOrderService: { expireOverduePayOsOrders: async () => ({ expiredCount: 0 }) },
        previewStudioService: { purgeExpiredUploads: async () => ({ purgedCount: 0 }) },
        metrics: null,
      });
      await worker.runCycle({ forcePersistHeartbeat: true });

      const mAfter = await fetch(`${base}/api/v1/metrics`, {
        headers: { 'X-Metrics-Token': 'test-metrics-secret-token-32chars-xyz' },
      });
      assert.equal(mAfter.status, 200);
      const jAfter = await mAfter.json();
      assert.ok(jAfter.operationalHealth.workerHeartbeatPersistentEpochSec > 1700000000);
      assert.ok(jAfter.operationalHealth.workerHeartbeatEpochSec >= jAfter.operationalHealth.workerHeartbeatPersistentEpochSec);
      assert.equal(typeof jAfter.operationalHealth.workerHeartbeatAgeSeconds, 'number');

      const prom = await fetch(`${base}/api/v1/metrics?format=prometheus`, {
        headers: { 'X-Metrics-Token': 'test-metrics-secret-token-32chars-xyz' },
      });
      assert.equal(prom.status, 200);
      const promTxt = await prom.text();
      assert.match(promTxt, /hds_worker_last_heartbeat_epoch_sec\s+1\d{9,}/);

      // Missing token still fails closed with 403
      const denied = await fetch(`${base}/api/v1/metrics`);
      assert.equal(denied.status, 403);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      await rt.shutdown('TEST_DONE');
    }
  });
});
