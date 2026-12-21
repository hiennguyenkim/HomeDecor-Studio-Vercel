'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const { INVENTORY_LOG_REASONS } = require('../domain/inventoryDecision');
const { CATALOG_STYLES, CATALOG_PRODUCT_TYPES } = require('../domain/catalogReferenceConstants');
const { normalizeSearchText, isValidProductType } = require('../domain/validationAndSearch');
const { formatBigIntStr } = require('../domain/money');
const { formatVndDisplay } = require('./catalogService');
const { AppError } = require('../middlewares/errorHandler');

const LOW_STOCK_THRESHOLD = 3; // Frozen SRS V2.1 FR-C7.1 (stock_quantity <= 3)

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,30}$/;
const SAFE_SKU_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,62}$/;
const SAFE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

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

function createAdminService({ repository, catalogService, checkoutAndOrderService, outboxWorkerService }) {
  async function listCategoriesWithCounts() {
    const [categories, products, combos] = await Promise.all([
      repository.listCategories(),
      repository.listProducts({ includeDeleted: true }),
      repository.listCombos(),
    ]);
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

  async function getDashboardOverview({ auditAction = '', auditRole = '', auditEntityType = '' } = {}) {
    const auditLoader =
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

    const [products, categories, combos, customersSafe, orderBundles, inventoryLogs, auditLogs, outboxEvents, webhookEvents, bankNotifState, assetReadiness] =
      await Promise.all([
        repository.listProducts({ includeDeleted: true }),
        listCategoriesWithCounts(),
        typeof repository.listCombos === 'function' ? repository.listCombos() : Promise.resolve([]),
        typeof repository.listUsersSafe === 'function' ? repository.listUsersSafe({ limit: 200 }) : Promise.resolve([]),
        repository.listAllOrders(),
        repository.listInventoryLogs({ limit: 40 }),
        auditLoader,
        repository.listOutboxEvents(),
        repository.listWebhookEvents(),
        bankNotifLoader(),
        catalogService.getAssetReadinessSummary(),
      ]);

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
      if (st === 'COMPLETED' || st === 'PAID') {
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
        totalCustomers: customersSafe.filter((u) => u.role === 'CUSTOMER').length,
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
      combos: (combos || []).map((cb) => ({ ...cb, bundlePriceFormatted: formatVndDisplay(cb.bundlePriceVnd || '0') })),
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
      auditLogs,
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
    if (typeof repository.listAuditLogsFiltered === 'function') {
      return repository.listAuditLogsFiltered(filters);
    }
    return repository.listAuditLogs({ limit: filters.limit || 60 });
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
    const [users, orderBundles] = await Promise.all([
      repository.listUsersSafe({ q: q || null, role: role || null, limit: 200 }),
      repository.listAllOrders(),
    ]);
    const statsByUser = new Map();
    for (const b of orderBundles) {
      const uid = b.order.userId;
      const cur = statsByUser.get(uid) || { orderCount: 0, confirmedSpendVnd: 0n };
      cur.orderCount += 1;
      if (b.order.status === 'PAID' || b.order.status === 'COMPLETED') {
        cur.confirmedSpendVnd += BigInt(b.order.finalAmountVnd);
      }
      statsByUser.set(uid, cur);
    }
    return users.map((u) => {
      const st = statsByUser.get(u.id) || { orderCount: 0, confirmedSpendVnd: 0n };
      return {
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        phone: u.phone || null,
        role: u.role,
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
    const [orders, consentHistory, drafts] = await Promise.all([
      repository.listOrdersByUser(customerId),
      repository.listConsentLogsByUser(customerId),
      repository.listRoomDraftsByUser(customerId),
    ]);
    return {
      customer: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        phone: user.phone || null,
        role: user.role,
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
