'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC_PUBLIC = path.join(ROOT, 'src', 'public');
const OUT_PUBLIC = path.join(ROOT, 'public');
const FABRIC_DIST = path.join(ROOT, 'node_modules', 'fabric', 'dist', 'index.min.js');

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function main() {
  fs.rmSync(OUT_PUBLIC, { recursive: true, force: true });
  copyDirRecursive(SRC_PUBLIC, OUT_PUBLIC);

  if (!fs.existsSync(FABRIC_DIST)) {
    throw new Error(`Missing Fabric.js bundle at ${FABRIC_DIST}`);
  }
  const vendorOut = path.join(OUT_PUBLIC, 'vendor');
  fs.mkdirSync(vendorOut, { recursive: true });
  fs.copyFileSync(FABRIC_DIST, path.join(vendorOut, 'fabric.min.js'));

  console.log('[prepare-vercel-static] Populated public/ with static assets and vendor/fabric.min.js');
}

if (require.main === module) {
  main();
}

module.exports = { main };
