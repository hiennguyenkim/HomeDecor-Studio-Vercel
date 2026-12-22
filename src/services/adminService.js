'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const { INVENTORY_LOG_REASONS } = require('../domain/inventoryDecision');
const { CATALOG_STYLES, CATALOG_PRODUCT_TYPES } = require('../domain/catalogReferenceConstants');
const { normalizeSearchText, isValidProductType } = require('../domain/validationAndSearch');
const { formatBigIntStr } = require('../domain/money');
const { detectImageMagicMime } = require('../infra/cryptoSecurity');
const { formatVndDisplay } = require('./catalogService');
const { AppError } = require('../middlewares/errorHandler');

const LOW_STOCK_THRESHOLD = 3; // Frozen SRS V2.1 FR-C7.1 (stock_quantity <= 3)

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,30}$/;
const SAFE_COMBO_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,30}$/;
const SAFE_SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/;
const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const SAFE_LOCAL_IMG_PATH_RE = /^\/images\/products\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:jpe?g|png|webp)$/;
const PRODUCT_IMG_UPDATED_ACTION = 'ADMIN_PRODUCT_IMAGE_UPDATED';
const PRODUCT_IMG_RESET_ACTION = 'ADMIN_PRODUCT_IMAGE_RESET';
const MAX_PRODUCT_IMAGE_BYTES = 200 * 1024; // 200 KB decoded (Zero-DDL JSON-safe across Vercel + TiDB)
const ALLOWED_PRODUCT_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const STRIPPED_AUDIT_KEYS = new Set(['dataBase64', 'otpHash', 'tokenHash']);

function sanitizeAuditMetadata(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const clean = {};
  for (const [k, v] of Object.entries(meta)) {
    if (STRIPPED_AUDIT_KEYS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

function sanitizeAuditRow(row) {
  if (!row) return row;
  return {
    ...row,
    metadata: sanitizeAuditMetadata(row.metadata),
  };
}

const comboItemInputSchema = z.object({
  productId: z.string().trim().min(1).max(32),
  quantity: z.coerce.number().int().min(1).max(50),
});

const comboBaseSchema = z.object({
  categoryId: z.string().trim().min(1).max(32),
  style: z.string().trim().transform((v) => v.toUpperCase()).refine((v) => CATALOG_STYLES.includes(v), 'Invalid style'),
  name: z.string().trim().min(2).max(200),
  description: z.string().trim().min(1).max(1000),
  discountVnd: z.preprocess(
    (v) => (typeof v === 'number' && Number.isInteger(v) ? String(v) : typeof v === 'string' && v.trim() !== '' ? v.trim() : '0'),
    z.string().regex(/^\d{1,12}$/)
  ),
  isActive: z.boolean().optional().default(true),
  items: z.array(comboItemInputSchema).min(1).max(20),
});

const createComboSchema = comboBaseSchema.extend({
  id: z.string().trim().toUpperCase().regex(SAFE_COMBO_ID_RE).optional(),
});

function slugifyAscii(text) {
  const normalized = normalizeSearchText(String(text || ''))
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized.slice(0, 64).replace(/-+$/g, '');
}

const categorySchema = z.object({
  id: z.string().trim().regex(SAFE_ID_RE).optional(),
  slug: z.string().trim().toLowerCase().regex(SAFE_SLUG_RE).max(64).optional(),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().min(1).max(1000),
});

const productBaseSchema = z.object({
  sku: z.string().trim().regex(SAFE_SKU_RE),
  categoryId: z.string().trim().min(1).max(32),
  productType: z.string().trim().refine((v) => isValidProductType(v), 'Invalid productType'),
  style: z.string().trim().transform((v) => v.toUpperCase()).refine((v) => CATALOG_STYLES.includes(v), 'Invalid style'),
  name: z.string().trim().min(2).max(200),
  slug: z.string().trim().toLowerCase().regex(SAFE_SLUG_RE).max(200).optional(),
  description: z.string().trim().min(1).max(2000),
  priceVnd: z.preprocess(
    (v) => (typeof v === 'number' && Number.isInteger(v) ? String(v) : typeof v === 'string' ? v.trim() : ''),
    z.string().regex(/^[1-9]\d{0,14}$/)
  ),
  lengthCm: z.coerce.number().int().min(1).max(2000),
  depthCm: z.coerce.number().int().min(1).max(2000),
  heightCm: z.coerce.number().int().min(1).max(2000),
  colorHex: z.string().trim().regex(HEX_COLOR_RE).default('#7C5128'),
  material: z.string().trim().min(2).max(160),
});

const createProductSchema = productBaseSchema.extend({
  id: z.string().trim().regex(SAFE_ID_RE).optional(),
  stockQuantity: z.coerce.number().int().min(0).max(100000).default(0),
});

function buildProductSearchText({ name, sku, material, productType, style }) {
  return normalizeSearchText(`${name} ${sku} ${material} ${productType} ${style}`).slice(0, 512);
}

function isConfirmedPaidOrder(bundle) {
  const st = bundle && bundle.order ? bundle.order.status : '';
  const paySt = bundle && bundle.payment ? bundle.payment.status : '';
  if (st === 'CANCELLED' || st === 'REFUNDED') return false;
  return st === 'COMPLETED' || st === 'PAID' || (st === 'SHIPPING' && paySt === 'PAID');
}

function createAdminService({ repository, catalogService, checkoutAndOrderService, outboxWorkerService, fulfillmentService = null }) {
  async function fetchEffectiveRoleMaps() {
    if (fulfillmentService && typeof fulfillmentService.loadOperationalRoleMaps === 'function') {
      return fulfillmentService.loadOperationalRoleMaps({ forceRefresh: true });
    }
    return { shippers: new Map(), drivers: new Map() };
  }

  function resolveUserEffectiveRole(user, roleMaps) {
    if (!user) return 'CUSTOMER';
    if (user.role === 'ADMIN') return 'ADMIN';
    const uid = String(user.id);
    if (roleMaps && roleMaps.drivers && roleMaps.drivers.has(uid)) return 'DRIVER';
    if (roleMaps && roleMaps.shippers && roleMaps.shippers.has(uid)) return 'SHIPPER';
    return user.role;
  }

  function extractOperationalMeta(user, roleMaps) {
    if (!user || user.role === 'ADMIN' || !roleMaps) return null;
    const uid = String(user.id);
    if (roleMaps.drivers && roleMaps.drivers.has(uid)) return roleMaps.drivers.get(uid);
    if (roleMaps.shippers && roleMaps.shippers.has(uid)) return roleMaps.shippers.get(uid);
    return null;
  }
  let imageOverrideCache = { loadedAtMs: 0, map: new Map() };
  const IMAGE_CACHE_TTL_MS = 10000;

  async function computeProductImageOverrides({ forceRefresh = false } = {}) {
    if (!forceRefresh && Date.now() - imageOverrideCache.loadedAtMs < IMAGE_CACHE_TTL_MS) {
      return imageOverrideCache.map;
    }
    const nextMap = new Map();
    if (typeof repository.listAuditLogsFiltered === 'function') {
      const [updatedLogs, resetLogs] = await Promise.all([
        repository.listAuditLogsFiltered({ action: PRODUCT_IMG_UPDATED_ACTION, entityType: 'PRODUCT', limit: 100 }),
        repository.listAuditLogsFiltered({ action: PRODUCT_IMG_RESET_ACTION, entityType: 'PRODUCT', limit: 100 }),
      ]);
      const combined = [];
      for (const lg of updatedLogs || []) combined.push({ type: 'SET', lg });
      for (const lg of resetLogs || []) combined.push({ type: 'RESET', lg });
      combined.sort((a, b) => new Date(a.lg.createdAt || 0).getTime() - new Date(b.lg.createdAt || 0).getTime());
      for (const entry of combined) {
        const pid = String(entry.lg.entityId || '');
        if (!pid) continue;
        if (entry.type === 'RESET') {
          nextMap.delete(pid);
        } else {
          const meta = entry.lg.metadata || {};
          if (meta.source === 'upload' && meta.sha256 && meta.mime) {
            nextMap.set(pid, {
              source: 'upload',
              imageUrl: `/api/v1/media/products/${encodeURIComponent(pid)}?v=${String(meta.sha256).slice(0, 8)}`,
              mime: meta.mime,
              sha256: meta.sha256,
              alt: meta.alt || '',
              disclosureLabel: 'Ảnh sản phẩm cập nhật bởi quản trị viên',
            });
          } else if (meta.source === 'path' && SAFE_LOCAL_IMG_PATH_RE.test(String(meta.imagePath || ''))) {
            nextMap.set(pid, {
              source: 'path',
              imageUrl: String(meta.imagePath),
              mime: null,
              sha256: null,
              alt: meta.alt || '',
              disclosureLabel: 'Ảnh sản phẩm nội bộ cửa hàng',
            });
          }
        }
      }
    }
    imageOverrideCache = { loadedAtMs: Date.now(), map: nextMap };
    return nextMap;
  }

  async function getProductImageOverridesMap() {
    return computeProductImageOverrides({ forceRefresh: false });
  }

  async function getProductImageBinary(productId) {
    if (typeof repository.listAuditLogsFiltered !== 'function') return null;
    const pid = String(productId || '').trim();
    if (!SAFE_ID_RE.test(pid)) return null;
    const [updatedLogs, resetLogs] = await Promise.all([
      repository.listAuditLogsFiltered({ action: PRODUCT_IMG_UPDATED_ACTION, entityType: 'PRODUCT', entityId: pid, limit: 1 }),
      repository.listAuditLogsFiltered({ action: PRODUCT_IMG_RESET_ACTION, entityType: 'PRODUCT', entityId: pid, limit: 1 }),
    ]);
    const latestSet = Array.isArray(updatedLogs) && updatedLogs[0] ? updatedLogs[0] : null;
    if (!latestSet) return null;
    const latestReset = Array.isArray(resetLogs) && resetLogs[0] ? resetLogs[0] : null;
    if (latestReset && new Date(latestReset.createdAt || 0).getTime() >= new Date(latestSet.createdAt || 0).getTime()) {
      return null;
    }
    const meta = latestSet.metadata || {};
    if (meta.source !== 'upload' || !meta.dataBase64 || !ALLOWED_PRODUCT_IMAGE_MIMES.has(meta.mime)) {
      return null;
    }
    const buffer = Buffer.from(String(meta.dataBase64), 'base64');
    return { buffer, mime: meta.mime, sha256: meta.sha256 || null };
  }

  async function setProductImage(productId, payload, { actor, correlationId = null }) {
    const pid = String(productId || '').trim();
    const product = typeof repository.findProductById === 'function' ? await repository.findProductById(pid) : null;
    if (!product) {
      throw new AppError('Product not found', {
        statusCode: 404,
        code: 'PRODUCT_NOT_FOUND',
        publicMessage: 'Không tìm thấy sản phẩm.',
      });
    }
    const rawPath = payload && typeof payload.imagePath === 'string' ? payload.imagePath.trim() : '';
    const rawBase64 = payload && typeof payload.imageBase64 === 'string' ? payload.imageBase64.trim() : '';
    const alt = payload && typeof payload.alt === 'string' ? payload.alt.trim().slice(0, 160) : product.name;

    if (rawBase64) {
      const stripped = rawBase64.replace(/^data:image\/(?:png|jpeg|jpg|webp);base64,/i, '').replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/=]+$/.test(stripped)) {
        throw new AppError('Invalid base64 image payload', {
          statusCode: 400,
          code: 'INVALID_IMAGE_DATA',
          publicMessage: 'Dữ liệu ảnh tải lên không hợp lệ.',
        });
      }
      const buffer = Buffer.from(stripped, 'base64');
      if (buffer.length === 0 || buffer.length > MAX_PRODUCT_IMAGE_BYTES) {
        throw new AppError('Image size out of bounds', {
          statusCode: 400,
          code: 'INVALID_IMAGE_SIZE',
          publicMessage: 'Ảnh tải lên phải lớn hơn 0 byte và không vượt quá 200 KB (hệ thống tự nén trước khi gửi).',
        });
      }
      const detectedMime = detectImageMagicMime(buffer);
      if (!detectedMime || !ALLOWED_PRODUCT_IMAGE_MIMES.has(detectedMime)) {
        throw new AppError('Disallowed or spoofed image MIME type', {
          statusCode: 400,
          code: 'INVALID_IMAGE_MIME',
          publicMessage: 'Chỉ chấp nhận tệp ảnh thật PNG, JPEG hoặc WebP (đã chặn SVG/script giả mạo).',
        });
      }
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      await repository.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: PRODUCT_IMG_UPDATED_ACTION,
        entityType: 'PRODUCT',
        entityId: pid,
        correlationId,
        metadata: {
          source: 'upload',
          mime: detectedMime,
          byteLength: buffer.length,
          sha256,
          alt,
          dataBase64: buffer.toString('base64'),
        },
      });
      imageOverrideCache = { loadedAtMs: 0, map: new Map() };
      return {
        productId: pid,
        source: 'upload',
        mime: detectedMime,
        byteLength: buffer.length,
        sha256,
        imageUrl: `/api/v1/media/products/${encodeURIComponent(pid)}?v=${sha256.slice(0, 8)}`,
      };
    }

    if (rawPath) {
      if (rawPath.includes('..') || !SAFE_LOCAL_IMG_PATH_RE.test(rawPath)) {
        throw new AppError('Unsafe or unsupported image path', {
          statusCode: 400,
          code: 'INVALID_IMAGE_PATH',
          publicMessage: 'Đường dẫn ảnh chỉ được dùng tệp nội bộ /images/products/*.jpg|png|webp (chặn URL ngoài, SVG, javascript: và path traversal).',
        });
      }
      await repository.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: PRODUCT_IMG_UPDATED_ACTION,
        entityType: 'PRODUCT',
        entityId: pid,
        correlationId,
        metadata: { source: 'path', imagePath: rawPath, alt },
      });
      imageOverrideCache = { loadedAtMs: 0, map: new Map() };
      return { productId: pid, source: 'path', imageUrl: rawPath };
    }

    throw new AppError('Missing image upload or path', {
      statusCode: 400,
      code: 'IMAGE_PAYLOAD_REQUIRED',
      publicMessage: 'Vui lòng chọn tệp ảnh PNG/JPEG/WebP hoặc nhập đường dẫn /images/products/...',
    });
  }

  async function resetProductImage(productId, { actor, correlationId = null }) {
    const pid = String(productId || '').trim();
    const product = typeof repository.findProductById === 'function' ? await repository.findProductById(pid) : null;
    if (!product) {
      throw new AppError('Product not found', {
        statusCode: 404,
        code: 'PRODUCT_NOT_FOUND',
        publicMessage: 'Không tìm thấy sản phẩm.',
      });
    }
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: actor.role,
      action: PRODUCT_IMG_RESET_ACTION,
      entityType: 'PRODUCT',
      entityId: pid,
      correlationId,
      metadata: { sku: product.sku },
    });
    imageOverrideCache = { loadedAtMs: 0, map: new Map() };
    return { productId: pid, reset: true };
  }

  async function decorateCombosWithTotals(rawCombos, allProducts) {
    const prodMap = new Map((allProducts || []).map((p) => [p.id, p]));
    return (rawCombos || []).map((cb) => {
      let retailVnd = 0n;
      const itemsDetailed = (cb.items || []).map((it) => {
        const p = prodMap.get(it.productId);
        const unit = p ? BigInt(p.priceVnd) : 0n;
        retailVnd += unit * BigInt(it.quantity || 0);
        return {
          productId: it.productId,
          productName: p ? p.name : it.productId,
          sku: p ? p.sku : '',
          quantity: Number(it.quantity || 1),
        };
      });
      const discVnd = BigInt(cb.discountVnd || '0');
      const bundleVnd = retailVnd > discVnd ? retailVnd - discVnd : 0n;
      return {
        ...cb,
        itemsDetailed,
        retailTotalVnd: formatBigIntStr(retailVnd),
        retailTotalFormatted: formatVndDisplay(retailVnd),
        discountFormatted: formatVndDisplay(discVnd),
        bundlePriceVnd: formatBigIntStr(bundleVnd),
        bundlePriceFormatted: formatVndDisplay(bundleVnd),
      };
    });
  }

  async function listCombosAdmin() {
    const [combos, products] = await Promise.all([
      typeof repository.listCombos === 'function' ? repository.listCombos() : Promise.resolve([]),
      repository.listProducts({ includeDeleted: true }),
    ]);
    return decorateCombosWithTotals(combos, products);
  }

  function dedupeAndValidateComboItems(items) {
    const seen = new Set();
    const out = [];
    for (const it of items) {
      if (seen.has(it.productId)) {
        throw new AppError('Duplicate productId in combo items', {
          statusCode: 400,
          code: 'COMBO_DUPLICATE_ITEM',
          publicMessage: `Sản phẩm ${it.productId} bị lặp trong cùng một Combo.`,
        });
      }
      seen.add(it.productId);
      out.push({ productId: it.productId, quantity: Number(it.quantity) });
    }
    return out;
  }

  async function createCombo(payload, { actor, correlationId = null }) {
    const parsed = createComboSchema.safeParse(payload || {});
    if (!parsed.success) {
      throw new AppError('Invalid combo payload', {
        statusCode: 400,
        code: 'INVALID_COMBO_INPUT',
        publicMessage: 'Dữ liệu Combo không hợp lệ (cần tên, danh mục, phong cách, giảm giá >= 0 và tối thiểu 1 sản phẩm).',
      });
    }
    const data = parsed.data;
    const cleanItems = dedupeAndValidateComboItems(data.items);
    const comboId = data.id || `COMBO-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    return repository.withTransaction(async (tx) => {
      const cat = await tx.findCategoryById(data.categoryId);
      if (!cat) {
        throw new AppError('Category not found', {
          statusCode: 400,
          code: 'CATEGORY_NOT_FOUND',
          publicMessage: 'Danh mục được chọn không tồn tại.',
        });
      }
      let retailVnd = 0n;
      for (const it of cleanItems) {
        const p = await tx.findProductById(it.productId);
        if (!p) {
          throw new AppError('Product not found for combo item', {
            statusCode: 400,
            code: 'PRODUCT_NOT_FOUND',
            publicMessage: `Sản phẩm ${it.productId} không tồn tại.`,
          });
        }
        retailVnd += BigInt(p.priceVnd) * BigInt(it.quantity);
      }
      if (BigInt(data.discountVnd) >= retailVnd) {
        throw new AppError('Combo discount exceeds retail total', {
          statusCode: 400,
          code: 'COMBO_DISCOUNT_TOO_HIGH',
          publicMessage: 'Mức giảm giá Combo phải nhỏ hơn tổng giá bán lẻ các sản phẩm trong bộ.',
        });
      }
      let created;
      try {
        created = await tx.createCombo({
          id: comboId,
          categoryId: data.categoryId,
          style: data.style,
          name: data.name,
          description: data.description,
          discountVnd: data.discountVnd,
          isActive: data.isActive,
          items: cleanItems,
        });
      } catch (err) {
        if (err && err.code === 'COMBO_DUPLICATE_KEY') {
          throw new AppError('Duplicate combo ID', {
            statusCode: 409,
            code: 'COMBO_DUPLICATE_KEY',
            publicMessage: `Mã Combo ${comboId} đã tồn tại.`,
          });
        }
        throw err;
      }
      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_COMBO_CREATED',
        entityType: 'COMBO',
        entityId: created.id,
        correlationId,
        metadata: {
          name: created.name,
          discountVnd: created.discountVnd,
          itemCount: created.items.length,
          items: created.items,
        },
      });
      return created;
    });
  }

  async function updateCombo(comboId, payload, { actor, correlationId = null }) {
    const parsed = comboBaseSchema.safeParse(payload || {});
    if (!parsed.success) {
      throw new AppError('Invalid combo update payload', {
        statusCode: 400,
        code: 'INVALID_COMBO_INPUT',
        publicMessage: 'Dữ liệu cập nhật Combo không hợp lệ.',
      });
    }
    const data = parsed.data;
    const cleanItems = dedupeAndValidateComboItems(data.items);
    return repository.withTransaction(async (tx) => {
      const before = await tx.findComboById(comboId);
      if (!before) {
        throw new AppError('Combo not found', {
          statusCode: 404,
          code: 'COMBO_NOT_FOUND',
          publicMessage: `Không tìm thấy Combo ${comboId}.`,
        });
      }
      const cat = await tx.findCategoryById(data.categoryId);
      if (!cat) {
        throw new AppError('Category not found', {
          statusCode: 400,
          code: 'CATEGORY_NOT_FOUND',
          publicMessage: 'Danh mục được chọn không tồn tại.',
        });
      }
      let retailVnd = 0n;
      for (const it of cleanItems) {
        const p = await tx.findProductById(it.productId);
        if (!p) {
          throw new AppError('Product not found for combo item', {
            statusCode: 400,
            code: 'PRODUCT_NOT_FOUND',
            publicMessage: `Sản phẩm ${it.productId} không tồn tại.`,
          });
        }
        retailVnd += BigInt(p.priceVnd) * BigInt(it.quantity);
      }
      if (BigInt(data.discountVnd) >= retailVnd) {
        throw new AppError('Combo discount exceeds retail total', {
          statusCode: 400,
          code: 'COMBO_DISCOUNT_TOO_HIGH',
          publicMessage: 'Mức giảm giá Combo phải nhỏ hơn tổng giá bán lẻ các sản phẩm trong bộ.',
        });
      }
      const updated = await tx.updateCombo(comboId, {
        categoryId: data.categoryId,
        style: data.style,
        name: data.name,
        description: data.description,
        discountVnd: data.discountVnd,
        isActive: data.isActive,
        items: cleanItems,
      });
      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_COMBO_UPDATED',
        entityType: 'COMBO',
        entityId: updated.id,
        correlationId,
        metadata: {
          before: { name: before.name, discountVnd: before.discountVnd, isActive: before.isActive, itemCount: before.items.length },
          after: { name: updated.name, discountVnd: updated.discountVnd, isActive: updated.isActive, itemCount: updated.items.length },
        },
      });
      return updated;
    });
  }

  async function deleteCombo(comboId, { actor, correlationId = null }) {
    return repository.withTransaction(async (tx) => {
      const deleted = await tx.deleteCombo(comboId);
      if (!deleted) {
        throw new AppError('Combo not found', {
          statusCode: 404,
          code: 'COMBO_NOT_FOUND',
          publicMessage: `Không tìm thấy Combo ${comboId}.`,
        });
      }
      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_COMBO_DELETED',
        entityType: 'COMBO',
        entityId: comboId,
        correlationId,
        metadata: { deletedName: deleted.name, discountVnd: deleted.discountVnd, itemCount: (deleted.items || []).length },
      });
      return { deleted: true, comboId };
    });
  }

  async function listCategoriesWithCounts(preloaded = null) {
    const categories = await repository.listCategories();
    const products = preloaded && Array.isArray(preloaded.products) ? preloaded.products : await repository.listProducts({ includeDeleted: true });
    const combos = preloaded && Array.isArray(preloaded.combos) ? preloaded.combos : await repository.listCombos();
    const prodCountByCat = new Map();
    const activeProdCountByCat = new Map();
    for (const p of products) {
      prodCountByCat.set(p.categoryId, (prodCountByCat.get(p.categoryId) || 0) + 1);
      if (!p.isDeleted) {
        activeProdCountByCat.set(p.categoryId, (activeProdCountByCat.get(p.categoryId) || 0) + 1);
      }
    }
    const comboCountByCat = new Map();
    for (const cb of combos) {
      comboCountByCat.set(cb.categoryId, (comboCountByCat.get(cb.categoryId) || 0) + 1);
    }
    return categories.map((c) => ({
      ...c,
      productCount: prodCountByCat.get(c.id) || 0,
      activeProductCount: activeProdCountByCat.get(c.id) || 0,
      comboCount: comboCountByCat.get(c.id) || 0,
    }));
  }

  async function getDashboardOverview({ auditAction = '', auditRole = '', auditEntityType = '', roleMaps: preloadedRoleMaps = null } = {}) {
    const auditLoader = () =>
      typeof repository.listAuditLogsFiltered === 'function'
        ? repository.listAuditLogsFiltered({
            action: auditAction || null,
            actorRole: auditRole || null,
            entityType: auditEntityType || null,
            limit: 60,
          })
        : repository.listAuditLogs({ limit: 60 });

    const bankNotifLoader = async () => {
      if (typeof repository.listBankNotifications !== 'function') {
        return { available: false, rows: [] };
      }
      try {
        const rows = await repository.listBankNotifications({});
        return { available: true, rows: Array.isArray(rows) ? rows : [] };
      } catch (err) {
        if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146)) {
          return { available: false, rows: [] };
        }
        throw err;
      }
    };

    // Wave execution keeps TiDB Cloud Serverless pool waiters far below the queue limit (2 repo conns)
    const [products, combos] = await Promise.all([
      repository.listProducts({ includeDeleted: true }),
      typeof repository.listCombos === 'function' ? repository.listCombos() : Promise.resolve([]),
    ]);
    const [categories, customersSafe] = await Promise.all([
      listCategoriesWithCounts({ products, combos }),
      typeof repository.listUsersSafe === 'function' ? repository.listUsersSafe({ limit: 200 }) : Promise.resolve([]),
    ]);
    const [orderBundles, inventoryLogs] = await Promise.all([
      repository.listAllOrders(),
      repository.listInventoryLogs({ limit: 40 }),
    ]);
    const [auditLogs, outboxEvents] = await Promise.all([
      auditLoader(),
      repository.listOutboxEvents(),
    ]);
    const [webhookEvents, bankNotifState] = await Promise.all([
      repository.listWebhookEvents(),
      bankNotifLoader(),
    ]);
    const assetReadiness = await catalogService.getAssetReadinessSummary();
    const roleMaps = preloadedRoleMaps || (await fetchEffectiveRoleMaps());

    let completedRevenueVnd = 0n;
    let totalOrdersAmountVnd = 0n;
    const statusCounts = {
      PENDING: 0,
      PAID: 0,
      SHIPPING: 0,
      COMPLETED: 0,
      CANCELLED: 0,
      REFUNDED: 0,
    };

    for (const b of orderBundles) {
      const st = b.order.status;
      if (Object.prototype.hasOwnProperty.call(statusCounts, st)) statusCounts[st] += 1;
      totalOrdersAmountVnd += BigInt(b.order.finalAmountVnd);
      if (isConfirmedPaidOrder(b)) {
        completedRevenueVnd += BigInt(b.order.finalAmountVnd);
      }
    }

    const activeProducts = products.filter((p) => !p.isDeleted);
    const lowStockProducts = activeProducts.filter((p) => p.stockQuantity <= LOW_STOCK_THRESHOLD);
    const deadLetterEvents = outboxEvents.filter((e) => e.status === 'DEAD_LETTER');
    const manualReconciliationWebhooks = webhookEvents.filter(
      (e) => e.outcome === 'MANUAL_RECONCILIATION' || e.outcome === 'LATE_WEBHOOK_REFUND_T8'
    );

    return {
      kpis: {
        totalProducts: activeProducts.length,
        totalCategories: categories.length,
        totalCustomers: customersSafe.filter((u) => resolveUserEffectiveRole(u, roleMaps) === 'CUSTOMER').length,
        totalShippers: customersSafe.filter((u) => resolveUserEffectiveRole(u, roleMaps) === 'SHIPPER').length,
        totalDrivers: customersSafe.filter((u) => resolveUserEffectiveRole(u, roleMaps) === 'DRIVER').length,
        lowStockThreshold: LOW_STOCK_THRESHOLD,
        lowStockCount: lowStockProducts.length,
        totalOrders: orderBundles.length,
        statusCounts,
        confirmedRevenueVnd: formatBigIntStr(completedRevenueVnd),
        confirmedRevenueFormatted: formatVndDisplay(completedRevenueVnd),
        totalGrossOrderVolumeVnd: formatBigIntStr(totalOrdersAmountVnd),
        totalGrossOrderVolumeFormatted: formatVndDisplay(totalOrdersAmountVnd),
        outboxPendingCount: outboxEvents.filter((e) => e.status === 'PENDING').length,
        outboxDeadLetterCount: deadLetterEvents.length,
        manualReconciliationCount: manualReconciliationWebhooks.length,
      },
      categories,
      combos: await decorateCombosWithTotals(combos, products),
      usersSafe: customersSafe,
      products: products.map((p) => ({ ...p, priceFormatted: formatVndDisplay(p.priceVnd) })),
      lowStockProducts,
      orders: orderBundles.map((b) => ({
        order: {
          ...b.order,
          finalAmountFormatted: formatVndDisplay(b.order.finalAmountVnd),
        },
        items: b.items,
        payment: b.payment,
      })),
      inventoryLogs,
      auditLogs: (auditLogs || []).map(sanitizeAuditRow),
      outboxEvents: outboxEvents.slice(0, 40),
      webhookEvents: webhookEvents.slice(0, 40),
      bankNotificationsAvailable: bankNotifState.available,
      bankNotifications: bankNotifState.rows.slice(0, 50),
      assetReadiness: {
        gate: assetReadiness.gate,
        mandatoryCoreSlots: assetReadiness.mandatoryCoreSlots,
        commercialReadyCount: assetReadiness.commercialReadyCount,
        unqualifiedPlaceholderCount: assetReadiness.unqualifiedPlaceholderCount,
        commercialGatePassed: assetReadiness.commercialGatePassed,
        qualificationNotice: assetReadiness.qualificationNotice,
      },
    };
  }

  async function adjustProductInventory({ productId, deltaQuantity, note = '' }, { actor, correlationId = null }) {
    const delta = Number(deltaQuantity);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 10000) {
      throw new AppError('deltaQuantity must be a non-zero integer within [-10000, 10000]', {
        statusCode: 400,
        code: 'INVALID_STOCK_DELTA',
        publicMessage: 'Số lượng điều chỉnh tồn kho phải là số nguyên khác 0.',
      });
    }

    return repository.withTransaction(async (tx) => {
      let updated;
      try {
        updated = await tx.adjustProductStock(productId, delta);
      } catch (err) {
        throw new AppError(err.message, {
          statusCode: err.code === 'PRODUCT_NOT_FOUND' ? 404 : 409,
          code: err.code || 'STOCK_ADJUST_FAILED',
          publicMessage: err.code === 'NEGATIVE_STOCK_FORBIDDEN' ? 'Tồn kho sau điều chỉnh không được âm.' : err.message,
        });
      }

      const logEntry = await tx.appendInventoryLog({
        productId,
        orderId: null,
        actorUserId: actor.id,
        deltaQuantity: delta,
        stockAfter: updated.stockQuantity,
        reason: INVENTORY_LOG_REASONS.ADMIN_ADJUST,
        note: String(note || 'Admin adjustment').trim().slice(0, 200),
      });

      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_INVENTORY_ADJUSTED',
        entityType: 'PRODUCT',
        entityId: productId,
        correlationId,
        metadata: { deltaQuantity: delta, stockAfter: updated.stockQuantity },
      });

      return { product: updated, inventoryLog: logEntry };
    });
  }

  async function transitionOrderAsAdmin(orderId, payload, { actor, correlationId = null }) {
    return checkoutAndOrderService.transitionOrder(orderId, {
      toStatus: payload.toStatus,
      trackingCode: payload.trackingCode || null,
      cancellationReason: payload.cancellationReason || 'ADMIN_CANCEL',
      physicalReturnVerified: Boolean(payload.physicalReturnVerified),
      actor,
      correlationId,
    });
  }

  async function replayDeadLetterOutbox(outboxId, { actor, correlationId = null }) {
    const replayed = await outboxWorkerService.replayDeadLetter(outboxId, { actor, correlationId });
    if (!replayed) {
      throw new AppError('Dead-letter outbox event not found', {
        statusCode: 404,
        code: 'OUTBOX_DLQ_NOT_FOUND',
        publicMessage: 'Không tìm thấy sự kiện DEAD_LETTER tương ứng.',
      });
    }
    return replayed;
  }

  async function setProductSoftDeleted(productId, isDeleted, { actor, correlationId = null }) {
    const targetDeleted = Boolean(isDeleted);
    const updated = await repository.setProductDeleted(productId, targetDeleted);
    if (!updated) {
      throw new AppError('Product not found', {
        statusCode: 404,
        code: 'PRODUCT_NOT_FOUND',
        publicMessage: 'Không tìm thấy sản phẩm.',
      });
    }
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: actor.role,
      action: targetDeleted ? 'ADMIN_PRODUCT_SOFT_DELETED' : 'ADMIN_PRODUCT_RESTORED',
      entityType: 'PRODUCT',
      entityId: productId,
      correlationId,
      metadata: { isDeleted: targetDeleted, sku: updated.sku },
    });
    return updated;
  }

  async function listAuditLogsFiltered(filters = {}) {
    const raw = typeof repository.listAuditLogsFiltered === 'function'
      ? await repository.listAuditLogsFiltered(filters)
      : await repository.listAuditLogs({ limit: filters.limit || 60 });
    return (raw || []).map(sanitizeAuditRow);
  }

  async function createProduct(payload, { actor, correlationId = null }) {
    const parsed = createProductSchema.safeParse(payload || {});
    if (!parsed.success) {
      throw new AppError('Invalid product creation payload', {
        statusCode: 400,
        code: 'INVALID_PRODUCT_INPUT',
        publicMessage: 'Dữ liệu tạo sản phẩm không hợp lệ (kiểm tra SKU, giá nguyên đồng VND, kích thước cm, màu hex và chất liệu).',
      });
    }
    const data = parsed.data;
    const productId = data.id || `p-${crypto.randomBytes(4).toString('hex')}`;
    const slug = data.slug || slugifyAscii(data.name) || productId;
    if (!SAFE_SLUG_RE.test(slug)) {
      throw new AppError('Invalid product slug', {
        statusCode: 400,
        code: 'INVALID_PRODUCT_SLUG',
        publicMessage: 'Slug sản phẩm chỉ được chứa chữ thường, số và dấu gạch ngang.',
      });
    }

    return repository.withTransaction(async (tx) => {
      const cat = await tx.findCategoryById(data.categoryId);
      if (!cat) {
        throw new AppError('Category not found', {
          statusCode: 400,
          code: 'CATEGORY_NOT_FOUND',
          publicMessage: 'Danh mục được chọn không tồn tại.',
        });
      }

      let created;
      try {
        created = await tx.createProduct({
          id: productId,
          sku: data.sku,
          categoryId: data.categoryId,
          productType: data.productType,
          style: data.style,
          name: data.name,
          slug,
          description: data.description,
          priceVnd: data.priceVnd,
          stockQuantity: data.stockQuantity,
          lengthCm: data.lengthCm,
          depthCm: data.depthCm,
          heightCm: data.heightCm,
          colorHex: data.colorHex,
          material: data.material,
          searchText: buildProductSearchText(data),
        });
      } catch (err) {
        if (err && err.code === 'PRODUCT_DUPLICATE_KEY') {
          throw new AppError(err.message, {
            statusCode: 409,
            code: 'PRODUCT_DUPLICATE_KEY',
            publicMessage: 'Mã sản phẩm (ID), SKU hoặc slug đã tồn tại.',
          });
        }
        if (err && err.code === 'CATEGORY_NOT_FOUND') {
          throw new AppError(err.message, {
            statusCode: 400,
            code: 'CATEGORY_NOT_FOUND',
            publicMessage: 'Danh mục được chọn không tồn tại.',
          });
        }
        throw err;
      }

      if (data.stockQuantity > 0) {
        await tx.appendInventoryLog({
          productId: created.id,
          orderId: null,
          actorUserId: actor.id,
          deltaQuantity: data.stockQuantity,
          stockAfter: created.stockQuantity,
          reason: INVENTORY_LOG_REASONS.ADMIN_ADJUST,
          note: 'Initial stock on SKU creation',
        });
      }

      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_PRODUCT_CREATED',
        entityType: 'PRODUCT',
        entityId: created.id,
        correlationId,
        metadata: { sku: created.sku, slug: created.slug, categoryId: created.categoryId },
      });

      return { ...created, priceFormatted: formatVndDisplay(created.priceVnd) };
    });
  }

  async function updateProduct(productId, payload, { actor, correlationId = null }) {
    const parsed = productBaseSchema.safeParse(payload || {});
    if (!parsed.success) {
      throw new AppError('Invalid product update payload', {
        statusCode: 400,
        code: 'INVALID_PRODUCT_INPUT',
        publicMessage: 'Dữ liệu cập nhật sản phẩm không hợp lệ (kiểm tra SKU, giá nguyên đồng VND, kích thước cm, màu hex và chất liệu).',
      });
    }
    const data = parsed.data;
    const slug = data.slug || slugifyAscii(data.name) || String(productId).toLowerCase();
    if (!SAFE_SLUG_RE.test(slug)) {
      throw new AppError('Invalid product slug', {
        statusCode: 400,
        code: 'INVALID_PRODUCT_SLUG',
        publicMessage: 'Slug sản phẩm chỉ được chứa chữ thường, số và dấu gạch ngang.',
      });
    }

    return repository.withTransaction(async (tx) => {
      const cat = await tx.findCategoryById(data.categoryId);
      if (!cat) {
        throw new AppError('Category not found', {
          statusCode: 400,
          code: 'CATEGORY_NOT_FOUND',
          publicMessage: 'Danh mục được chọn không tồn tại.',
        });
      }
      const before = typeof tx.findProductById === 'function' ? await tx.findProductById(productId) : null;

      let updated;
      try {
        updated = await tx.updateProduct(productId, {
          sku: data.sku,
          categoryId: data.categoryId,
          productType: data.productType,
          style: data.style,
          name: data.name,
          slug,
          description: data.description,
          priceVnd: data.priceVnd,
          lengthCm: data.lengthCm,
          depthCm: data.depthCm,
          heightCm: data.heightCm,
          colorHex: data.colorHex,
          material: data.material,
          searchText: buildProductSearchText(data),
        });
      } catch (err) {
        if (err && err.code === 'PRODUCT_DUPLICATE_KEY') {
          throw new AppError(err.message, {
            statusCode: 409,
            code: 'PRODUCT_DUPLICATE_KEY',
            publicMessage: 'SKU hoặc slug đã được sử dụng bởi sản phẩm khác.',
          });
        }
        if (err && err.code === 'CATEGORY_NOT_FOUND') {
          throw new AppError(err.message, {
            statusCode: 400,
            code: 'CATEGORY_NOT_FOUND',
            publicMessage: 'Danh mục được chọn không tồn tại.',
          });
        }
        throw err;
      }

      if (!updated) {
        throw new AppError('Product not found', {
          statusCode: 404,
          code: 'PRODUCT_NOT_FOUND',
          publicMessage: 'Không tìm thấy sản phẩm cần cập nhật.',
        });
      }

      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_PRODUCT_UPDATED',
        entityType: 'PRODUCT',
        entityId: updated.id,
        correlationId,
        metadata: {
          sku: updated.sku,
          slug: updated.slug,
          categoryId: updated.categoryId,
          priceBeforeVnd: before ? String(before.priceVnd) : null,
          priceAfterVnd: String(updated.priceVnd),
          priceChanged: Boolean(before && String(before.priceVnd) !== String(updated.priceVnd)),
        },
      });

      return { ...updated, priceFormatted: formatVndDisplay(updated.priceVnd) };
    });
  }

  async function createCategory(payload, { actor, correlationId = null }) {
    const parsed = categorySchema.safeParse(payload || {});
    if (!parsed.success) {
      throw new AppError('Invalid category creation payload', {
        statusCode: 400,
        code: 'INVALID_CATEGORY_INPUT',
        publicMessage: 'Dữ liệu danh mục không hợp lệ (ID, slug, tên 2–120 ký tự, mô tả bắt buộc).',
      });
    }
    const data = parsed.data;
    const slug = data.slug || slugifyAscii(data.name);
    if (!slug || !SAFE_SLUG_RE.test(slug)) {
      throw new AppError('Invalid category slug', {
        statusCode: 400,
        code: 'INVALID_CATEGORY_SLUG',
        publicMessage: 'Slug danh mục chỉ được chứa chữ thường, số và dấu gạch ngang.',
      });
    }
    const categoryId = data.id || `cat-${crypto.randomBytes(4).toString('hex')}`;

    return repository.withTransaction(async (tx) => {
      let created;
      try {
        created = await tx.createCategory({
          id: categoryId,
          slug,
          name: data.name,
          description: data.description,
        });
      } catch (err) {
        if (err && err.code === 'CATEGORY_DUPLICATE_KEY') {
          throw new AppError(err.message, {
            statusCode: 409,
            code: 'CATEGORY_DUPLICATE_KEY',
            publicMessage: 'Mã danh mục (ID) hoặc slug đã tồn tại.',
          });
        }
        throw err;
      }

      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_CATEGORY_CREATED',
        entityType: 'CATEGORY',
        entityId: created.id,
        correlationId,
        metadata: { slug: created.slug, name: created.name },
      });

      return created;
    });
  }

  async function updateCategory(categoryId, payload, { actor, correlationId = null }) {
    const parsed = categorySchema.omit({ id: true }).safeParse(payload || {});
    if (!parsed.success) {
      throw new AppError('Invalid category update payload', {
        statusCode: 400,
        code: 'INVALID_CATEGORY_INPUT',
        publicMessage: 'Dữ liệu cập nhật danh mục không hợp lệ.',
      });
    }
    const data = parsed.data;
    const slug = data.slug || slugifyAscii(data.name);
    if (!slug || !SAFE_SLUG_RE.test(slug)) {
      throw new AppError('Invalid category slug', {
        statusCode: 400,
        code: 'INVALID_CATEGORY_SLUG',
        publicMessage: 'Slug danh mục chỉ được chứa chữ thường, số và dấu gạch ngang.',
      });
    }

    return repository.withTransaction(async (tx) => {
      let updated;
      try {
        updated = await tx.updateCategory(categoryId, {
          slug,
          name: data.name,
          description: data.description,
        });
      } catch (err) {
        if (err && err.code === 'CATEGORY_DUPLICATE_KEY') {
          throw new AppError(err.message, {
            statusCode: 409,
            code: 'CATEGORY_DUPLICATE_KEY',
            publicMessage: 'Slug danh mục đã được sử dụng bởi danh mục khác.',
          });
        }
        throw err;
      }

      if (!updated) {
        throw new AppError('Category not found', {
          statusCode: 404,
          code: 'CATEGORY_NOT_FOUND',
          publicMessage: 'Không tìm thấy danh mục cần cập nhật.',
        });
      }

      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_CATEGORY_UPDATED',
        entityType: 'CATEGORY',
        entityId: updated.id,
        correlationId,
        metadata: { slug: updated.slug, name: updated.name },
      });

      return updated;
    });
  }

  async function deleteCategory(categoryId, { actor, correlationId = null }) {
    return repository.withTransaction(async (tx) => {
      if (typeof tx.deleteCategory !== 'function') {
        throw new AppError('Category deletion unavailable', {
          statusCode: 501,
          code: 'CATEGORY_DELETE_UNSUPPORTED',
          publicMessage: 'Chức năng xóa danh mục chưa sẵn sàng.',
        });
      }
      let deleted;
      try {
        deleted = await tx.deleteCategory(categoryId);
      } catch (err) {
        if (err && err.code === 'CATEGORY_IN_USE') {
          throw new AppError('Category still in use', {
            statusCode: 409,
            code: 'CATEGORY_IN_USE',
            publicMessage: 'Danh mục đang chứa sản phẩm hoặc combo nên không thể xóa. Hãy chuyển sản phẩm sang danh mục khác trước.',
          });
        }
        throw err;
      }
      if (!deleted) {
        throw new AppError('Category not found', {
          statusCode: 404,
          code: 'CATEGORY_NOT_FOUND',
          publicMessage: 'Không tìm thấy danh mục cần xóa.',
        });
      }
      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_CATEGORY_DELETED',
        entityType: 'CATEGORY',
        entityId: categoryId,
        correlationId,
        metadata: { deletedSlug: deleted.slug, deletedName: deleted.name },
      });
      return { deleted: true, categoryId };
    });
  }

  async function listCustomers({ q = '', role = '' } = {}) {
    const normalizedRole = String(role || '').trim().toUpperCase();
    const dbRoleFilter = normalizedRole === 'ADMIN' ? 'ADMIN' : normalizedRole ? 'CUSTOMER' : null;
    const [users, orderBundles, roleMaps] = await Promise.all([
      repository.listUsersSafe({ q: q || null, role: dbRoleFilter, limit: 200 }),
      repository.listAllOrders(),
      fetchEffectiveRoleMaps(),
    ]);
    const statsByUser = new Map();
    for (const b of orderBundles) {
      const uid = b.order.userId;
      const cur = statsByUser.get(uid) || { orderCount: 0, confirmedSpendVnd: 0n };
      cur.orderCount += 1;
      if (isConfirmedPaidOrder(b)) {
        cur.confirmedSpendVnd += BigInt(b.order.finalAmountVnd);
      }
      statsByUser.set(uid, cur);
    }
    const rows = users.map((u) => {
      const st = statsByUser.get(u.id) || { orderCount: 0, confirmedSpendVnd: 0n };
      const effectiveRole = resolveUserEffectiveRole(u, roleMaps);
      const opMeta = extractOperationalMeta(u, roleMaps);
      return {
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        phone: u.phone || null,
        role: effectiveRole,
        dbRole: u.role,
        operationalMeta: opMeta,
        privacyNoticeAcknowledgedAt: u.privacyNoticeAcknowledgedAt || null,
        failedLoginAttempts: Number(u.failedLoginAttempts || 0),
        lockedUntil: u.lockedUntil || null,
        createdAt: u.createdAt || null,
        updatedAt: u.updatedAt || null,
        orderCount: st.orderCount,
        confirmedSpendVnd: formatBigIntStr(st.confirmedSpendVnd),
        confirmedSpendFormatted: formatVndDisplay(st.confirmedSpendVnd),
      };
    });
    return normalizedRole ? rows.filter((r) => r.role === normalizedRole) : rows;
  }

  async function getCustomerDetail(customerId) {
    const user = await repository.findUserSafeById(customerId);
    if (!user) {
      throw new AppError('Customer not found', {
        statusCode: 404,
        code: 'CUSTOMER_NOT_FOUND',
        publicMessage: 'Không tìm thấy tài khoản khách hàng.',
      });
    }
    const [orders, consentHistory, drafts, roleMaps] = await Promise.all([
      repository.listOrdersByUser(customerId),
      repository.listConsentLogsByUser(customerId),
      repository.listRoomDraftsByUser(customerId),
      fetchEffectiveRoleMaps(),
    ]);
    const effectiveRole = resolveUserEffectiveRole(user, roleMaps);
    const opMeta = extractOperationalMeta(user, roleMaps);
    return {
      customer: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        phone: user.phone || null,
        role: effectiveRole,
        dbRole: user.role,
        operationalMeta: opMeta,
        privacyNoticeAcknowledgedAt: user.privacyNoticeAcknowledgedAt || null,
        failedLoginAttempts: Number(user.failedLoginAttempts || 0),
        lockedUntil: user.lockedUntil || null,
        createdAt: user.createdAt || null,
        updatedAt: user.updatedAt || null,
      },
      orders: orders.map((b) => ({
        order: {
          ...b.order,
          finalAmountFormatted: formatVndDisplay(b.order.finalAmountVnd),
        },
        payment: b.payment
          ? {
              method: b.payment.method,
              status: b.payment.status,
              amountVnd: b.payment.amountVnd,
              paidAt: b.payment.paidAt,
            }
          : null,
      })),
      consentHistory,
      roomDraftCount: drafts.length,
    };
  }

  return Object.freeze({
    LOW_STOCK_THRESHOLD,
    CATALOG_STYLES,
    CATALOG_PRODUCT_TYPES,
    getDashboardOverview,
    listCategoriesWithCounts,
    createCategory,
    updateCategory,
    deleteCategory,
    listCombosAdmin,
    createCombo,
    updateCombo,
    deleteCombo,
    getProductImageOverridesMap,
    getProductImageBinary,
    setProductImage,
    resetProductImage,
    createProduct,
    updateProduct,
    listCustomers,
    getCustomerDetail,
    adjustProductInventory,
    setProductSoftDeleted,
    listAuditLogsFiltered,
    transitionOrderAsAdmin,
    replayDeadLetterOutbox,
  });
}

module.exports = Object.freeze({
  createAdminService,
});
