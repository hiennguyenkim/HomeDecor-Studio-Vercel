'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const { createRuntime } = require('../src/server');
const { main: buildStatic } = require('../scripts/prepare-vercel-static');

describe('37 — Studio 3D WebGL (Self-hosted Three.js 0.188.0) & glTF/AR Export Readiness', () => {
  it('37.1 Serves strictly allowlisted Three.js ES modules from self with bare specifier rewritten & blocks path traversal', async () => {
    const rt = createRuntime({
      env: {
        NODE_ENV: 'test',
        PORT: '0',
        STORAGE_DRIVER: 'memory',
        RATE_LIMIT_ENABLED: 'false',
        EMAIL_PROVIDER: 'disabled',
      },
      seedDefaultAccounts: true,
    });
    const srv = await new Promise((resolve) => {
      const s = rt.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      for (const file of ['three.core.js', 'three.module.js', 'OrbitControls.js', 'GLTFExporter.js']) {
        const res = await fetch(`${base}/vendor/three/${file}`);
        assert.equal(res.status, 200, `Expected 200 for /vendor/three/${file}`);
        assert.match(res.headers.get('content-type') || '', /application\/javascript/i);
        const body = await res.text();
        assert.ok(body.length > 5000, `${file} body unexpectedly small`);
        if (file === 'OrbitControls.js' || file === 'GLTFExporter.js') {
          assert.equal(/from\s+['"]three['"]/.test(body), false, `${file} must not keep bare 'three' specifier`);
          assert.ok(body.includes("from './three.module.js'"), `${file} must rewrite specifier to ./three.module.js`);
        }
      }

      // Allowlist blocks arbitrary files & traversal
      for (const bad of ['../package.json', 'three.webgpu.js', 'nonexistent.js']) {
        const r = await fetch(`${base}/vendor/three/${encodeURIComponent(bad)}`);
        assert.equal(r.status, 404, `Expected 404 for disallowed vendor path ${bad}`);
      }

      // /studio renders 2.5D <-> 3D controls, color/material data attributes & strict CSP compliance
      const stRes = await fetch(`${base}/studio`, { headers: { Accept: 'text/html' } });
      assert.equal(stRes.status, 200);
      const html = await stRes.text();
      assert.ok(html.includes('id="studio-mode-2d"'));
      assert.ok(html.includes('id="studio-mode-3d"'));
      assert.ok(html.includes('id="studio-3d-panel"'));
      assert.ok(html.includes('id="studio-3d-export-glb"'));
      assert.ok(html.includes('id="studio-3d-export-png"'));
      assert.ok(html.includes('data-color-hex="#D8CFC4"'));
      assert.ok(html.includes('type="module" src="/js/studio3d.js'));
      // Strict CSP hygiene: no inline style=, no onclick=, no external CDN URL
      assert.equal(/\sstyle=|\son(click|change|submit|input)=/i.test(html), false);
      assert.equal(/cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare/i.test(html), false);

      // Verify direct 3D drag + rotate + delete sync bridge exists
      const js3d = await (await fetch(`${base}/js/studio3d.js`)).text();
      const js2d = await (await fetch(`${base}/js/studio.js`)).text();
      assert.ok(js3d.includes('intersectPlane(floorPlane'));
      assert.ok(js3d.includes('isDraggingItem'));
      assert.ok(js3d.includes('Xoay -15°'));
      assert.ok(js3d.includes('Xoay +15°'));
      assert.ok(js3d.includes('isWallMountedItem'));
      assert.ok(js3d.includes('elevationCmByUid'));
      assert.ok(js3d.includes('wallPlane'));
      assert.ok(js3d.includes('Hạ -10cm'));
      assert.ok(js3d.includes('Nâng +10cm'));
      assert.ok(js3d.includes('updateItemTransform'));
      assert.ok(js2d.includes('updateItemTransform(uid, patch)'));
      assert.ok(js2d.includes('removeByUid(uid)'));
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('37.2 prepare-vercel-static bundles public/vendor/three/* cleanly with zero bare imports', () => {
    buildStatic();
    const threeOut = path.resolve(__dirname, '..', 'public', 'vendor', 'three');
    for (const file of ['three.core.js', 'three.module.js', 'OrbitControls.js', 'GLTFExporter.js']) {
      const full = path.join(threeOut, file);
      assert.ok(fs.existsSync(full), `Missing static output ${full}`);
      if (file === 'OrbitControls.js' || file === 'GLTFExporter.js') {
        const text = fs.readFileSync(full, 'utf8');
        assert.equal(/from\s+['"]three['"]/.test(text), false);
        assert.ok(text.includes("from './three.module.js'"));
      }
    }
  });
});
