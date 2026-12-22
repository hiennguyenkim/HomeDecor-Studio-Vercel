'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC_PUBLIC = path.join(ROOT, 'src', 'public');
const OUT_PUBLIC = path.join(ROOT, 'public');
const FABRIC_DIST = path.join(ROOT, 'node_modules', 'fabric', 'dist', 'index.min.js');
const THREE_ROOT = path.join(ROOT, 'node_modules', 'three');

function copyThreeVendor(vendorOut) {
  const threeOut = path.join(vendorOut, 'three');
  fs.mkdirSync(threeOut, { recursive: true });
  const files = [
    { src: path.join(THREE_ROOT, 'build', 'three.core.js'), dst: 'three.core.js', rewrite: false },
    { src: path.join(THREE_ROOT, 'build', 'three.module.js'), dst: 'three.module.js', rewrite: false },
    { src: path.join(THREE_ROOT, 'examples', 'jsm', 'controls', 'OrbitControls.js'), dst: 'OrbitControls.js', rewrite: true },
    { src: path.join(THREE_ROOT, 'examples', 'jsm', 'exporters', 'GLTFExporter.js'), dst: 'GLTFExporter.js', rewrite: true },
  ];
  for (const f of files) {
    if (!fs.existsSync(f.src)) {
      throw new Error(`Missing Three.js asset at ${f.src}`);
    }
    const target = path.join(threeOut, f.dst);
    if (f.rewrite) {
      const srcCode = fs.readFileSync(f.src, 'utf8').replace(/from\s+['"]three['"]/g, "from './three.module.js'");
      fs.writeFileSync(target, srcCode, 'utf8');
    } else {
      fs.copyFileSync(f.src, target);
    }
  }
}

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
  copyThreeVendor(vendorOut);

  console.log('[prepare-vercel-static] Populated public/ with static assets, vendor/fabric.min.js and vendor/three/*');
}

if (require.main === module) {
  main();
}

module.exports = { main };
