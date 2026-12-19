'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestRuntime, CookieClient } = require('./_helpers');

const RC_ROOT = path.resolve(__dirname, '..');

describe('10 — HDS-FINAL-04 (Favicon, Cache-Busting, Autocomplete, Draft Contract & Handover Package)', () => {
  let srv;

  before(async () => {
    srv = await startTestRuntime();
  });

  after(async () => {
    await srv.stop();
  });

  it('10.1 Favicon SVG serves 200 and /favicon.ico returns 204 (zero 404 console noise)', async () => {
    const client = new CookieClient(srv.baseUrl);
    const svg = await client.request('/favicon.svg', { headers: { Accept: 'image/svg+xml' } });
    assert.equal(svg.status, 200);
    assert.match(svg.headers.get('content-type') || '', /image\/svg\+xml/);

    const ico = await client.request('/favicon.ico');
    assert.equal(ico.status, 204);
  });

  it('10.2 Content-hash ?v= cache-busting and favicon link appear on storefront & Studio HTML', async () => {
    const client = new CookieClient(srv.baseUrl);
    const studio = await client.request('/studio', { headers: { Accept: 'text/html' } });
    assert.equal(studio.status, 200);
    assert.match(studio.text, /<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg">/);
    assert.match(studio.text, /href="\/css\/studio\.css\?v=[a-f0-9]{10}"/);
    assert.match(studio.text, /src="\/js\/app\.js\?v=[a-f0-9]{10}"/);
    assert.match(studio.text, /src="\/js\/studio\.js\?v=[a-f0-9]{10}"/);
    // Versioned draftJson schemaVersion: 2 contract (v1 read-compatible) explicitly documented in UI
    assert.match(studio.text, /draftJson schemaVersion: 2/);
  });

  it('10.3 Auth, Account & Checkout forms include standard HTML5 autocomplete attributes', async () => {
    const anon = new CookieClient(srv.baseUrl);
    const reg = await anon.request('/auth/register', { headers: { Accept: 'text/html' } });
    assert.equal(reg.status, 200);
    assert.match(reg.text, /name="fullName"[^>]*autocomplete="name"/);
    assert.match(reg.text, /name="phone"[^>]*autocomplete="tel"/);

    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');
    const acc = await cust.request('/account', { headers: { Accept: 'text/html' } });
    assert.equal(acc.status, 200);
    assert.match(acc.text, /name="fullName"[^>]*autocomplete="name"/);
    assert.match(acc.text, /name="phone"[^>]*autocomplete="tel"/);

    await cust.request('/api/v1/cart/items', { method: 'POST', body: { productId: 'p-01', quantity: 1 } });
    const chk = await cust.request('/checkout', { headers: { Accept: 'text/html' } });
    assert.equal(chk.status, 200);
    assert.match(chk.text, /name="recipientName"[^>]*autocomplete="name"/);
    assert.match(chk.text, /name="phone"[^>]*autocomplete="tel"/);
    assert.match(chk.text, /name="address"[^>]*autocomplete="street-address"/);
    assert.match(chk.text, /name="province"[^>]*autocomplete="address-level1"/);
  });

  it('10.4 GitHub handover package exists and excludes secrets / private keys', async () => {
    const requiredFiles = [
      '.gitignore',
      '.env.example',
      'README.md',
      'docs/ARCHITECTURE.md',
      'docs/RELEASE_NOTES.md',
      'package.json',
      'package-lock.json',
    ];
    for (const rel of requiredFiles) {
      const abs = path.join(RC_ROOT, rel);
      assert.ok(fs.existsSync(abs), `Missing handover file: ${rel}`);
    }

    const gitignore = fs.readFileSync(path.join(RC_ROOT, '.gitignore'), 'utf8');
    for (const entry of ['node_modules/', '.env', '!.env.example', '*.cred.xml', '*.pem', '*.key']) {
      assert.ok(gitignore.includes(entry), `.gitignore missing entry: ${entry}`);
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(RC_ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.scripts.test.includes('08_defect_closure_def01_to_def10.test.js'));
    assert.ok(pkg.scripts.test.includes('09_hds_final03_features.test.js'));
    assert.ok(pkg.scripts.test.includes('10_hds_final04_handover.test.js'));

    // Verify README & docs contain zero private key blocks
    for (const docRel of ['README.md', '.env.example', 'docs/ARCHITECTURE.md', 'docs/RELEASE_NOTES.md']) {
      const txt = fs.readFileSync(path.join(RC_ROOT, docRel), 'utf8');
      assert.equal(/BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/.test(txt), false, `Private key pattern in ${docRel}`);
    }
  });
});
