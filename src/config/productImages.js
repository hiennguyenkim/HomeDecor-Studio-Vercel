'use strict';

const fs = require('node:fs');
const path = require('node:path');
const manifest = require('./productImageManifest.json');

const PRODUCTS_IMG_DIR = path.join(__dirname, '..', 'public', 'images', 'products');
const ALLOWED_EXTS = ['.webp', '.jpg', '.jpeg', '.png'];

const byKey = new Map();
for (const item of manifest.items || []) {
  byKey.set(item.productId, item);
  byKey.set(item.slug, item);
  byKey.set(item.sku, item);
}

function resolveExistingLocalImage(item, baseDir = PRODUCTS_IMG_DIR) {
  if (!item || !item.slug) return null;
  if (typeof item.expectedFile === 'string' && item.expectedFile.startsWith('/images/products/')) {
    const fileName = path.basename(item.expectedFile);
    if (!fileName.includes('..') && fs.existsSync(path.join(baseDir, fileName))) {
      return `/images/products/${fileName}`;
    }
  }
  for (const ext of ALLOWED_EXTS) {
    const fileName = `${item.slug}${ext}`;
    if (fs.existsSync(path.join(baseDir, fileName))) {
      return `/images/products/${fileName}`;
    }
  }
  return null;
}

/**
 * Returns self-hosted image metadata when a verified file exists on disk under
 * src/public/images/products/ (zero external CDN, strict CSP `img-src 'self' data:`),
 * or null so templates fall back seamlessly to the Fusion inline SVG symbol.
 */
function getProductImage(productOrKey, { baseDir = PRODUCTS_IMG_DIR, overridesMap = null } = {}) {
  const pidKey =
    typeof productOrKey === 'string'
      ? productOrKey
      : productOrKey && typeof productOrKey === 'object'
        ? productOrKey.id || productOrKey.productId || ''
        : '';

  if (overridesMap && pidKey && overridesMap.has(pidKey)) {
    const ov = overridesMap.get(pidKey);
    if (ov && ov.imageUrl) {
      return {
        productId: pidKey,
        slug: (productOrKey && productOrKey.slug) || pidKey,
        imageUrl: ov.imageUrl,
        webpUrl: null,
        alt: ov.alt || (productOrKey && productOrKey.name) || pidKey,
        sourceType: ov.source === 'upload' ? 'ADMIN_UPLOADED' : 'ADMIN_OVERRIDE_PATH',
        disclosureLabel: ov.disclosureLabel || 'Ảnh sản phẩm cập nhật bởi quản trị viên',
        commercialOdg06Verified: false,
        sha256: ov.sha256 || null,
        isAdminOverride: true,
      };
    }
  }

  let item = null;
  if (typeof productOrKey === 'string') {
    item = byKey.get(productOrKey) || null;
  } else if (productOrKey && typeof productOrKey === 'object') {
    item =
      byKey.get(productOrKey.id) ||
      byKey.get(productOrKey.productId) ||
      byKey.get(productOrKey.slug) ||
      byKey.get(productOrKey.sku) ||
      null;
  }
  if (!item) return null;

  const imageUrl = resolveExistingLocalImage(item, baseDir);
  if (!imageUrl) return null;

  const webpFileName = `${path.basename(imageUrl, path.extname(imageUrl))}.webp`;
  const webpUrl =
    !webpFileName.includes('..') && fs.existsSync(path.join(baseDir, webpFileName))
      ? `/images/products/${webpFileName}`
      : null;

  return {
    productId: item.productId,
    slug: item.slug,
    imageUrl,
    webpUrl,
    alt: item.name,
    sourceType: item.sourceType || 'DEMO_SYNTHETIC_GENERATED',
    disclosureLabel: manifest.defaultDisclosureLabel,
    commercialOdg06Verified: false,
    sha256: item.sha256 || null,
  };
}

function summarizeProductImages({ baseDir = PRODUCTS_IMG_DIR } = {}) {
  const items = manifest.items || [];
  let availableCount = 0;
  for (const it of items) {
    if (resolveExistingLocalImage(it, baseDir)) availableCount += 1;
  }
  return {
    totalSkus: items.length,
    availableCount,
    pendingCount: items.length - availableCount,
    commercialOdg06Status: manifest.commercialOdg06Status,
  };
}

module.exports = Object.freeze({
  PRODUCT_IMAGE_MANIFEST: manifest,
  PRODUCTS_IMG_DIR,
  getProductImage,
  summarizeProductImages,
});
