'use strict';

const crypto = require('node:crypto');
const { formatUtcPlus7Iso } = require('../config/timezone');
const {
  CANONICAL_CATEGORIES,
  CANONICAL_PRODUCTS,
  CANONICAL_COMBOS,
  ODG06_ASSET_SLOTS_47,
} = require('../config/catalogSeedData');
const { hashPassword } = require('../infra/cryptoSecurity');
const { normalizeSearchText } = require('../domain/validationAndSearch');
const { DEFAULT_DEMO_COUPONS, SEED_DEMO_REVIEWS, normalizeCouponCode } = require('../domain/couponAndShipping');

function cloneDeep(value) {
  return structuredClone(value);
}

/**
 * Isolated ACID-semantics Transactional In-Memory Repository Adapter.
 * Uses a FIFO async mutex + deep-snapshot rollback inside withTransaction() so concurrent
 * checkouts, stock deductions, idempotency keys, double-restore guards, webhook deduplication,
 * and outbox fencing tokens execute atomically during isolated automated & E2E verification.
 *
 * Governance classification: IN_MEMORY_TEST_ADAPTER — does NOT replace live MySQL 8.4 DDL/DML qualification.
 */
function createMemoryStoreRepository({ seedDefaultAccounts = true } = {}) {
  let lockSeqCounter = 1n;
  let invLogSeq = 1;
  let auditLogSeq = 1;
  let consentLogSeq = 1;
  let outboxSeq = 1;

  function buildInitialState() {
    const state = {
      users: new Map(), // id -> user
      sessions: new Map(), // sessionId -> session
      consentLogs: [],
      categories: new Map(CANONICAL_CATEGORIES.map((c) => [c.id, cloneDeep(c)])),
      products: new Map(CANONICAL_PRODUCTS.map((p) => [p.id, cloneDeep(p)])),
      combos: new Map(CANONICAL_COMBOS.map((c) => [c.id, cloneDeep(c)])),
      cartItems: new Map(), // id -> cartItem
      guestCarts: new Map(), // guestSessionId -> Array<cartItem>
      idempotencyKeys: new Map(), // `${userId}::${key}` -> record
      orders: new Map(), // id -> order
      orderItems: new Map(), // orderId -> Array<orderItem>
      payments: new Map(), // orderId -> payment
      webhookEvents: new Map(), // webhookEventId -> event
      bankNotifications: new Map(), // sourceEventId -> normalized bank notification (migration 004 ledger)
      inventoryLogs: [],
      roomDrafts: new Map(), // id -> draft
      uploadedRooms: new Map(), // id -> record
      outboxEvents: new Map(), // id (number) -> event
      auditLogs: [],
      assetSlots: new Map(ODG06_ASSET_SLOTS_47.map((s) => [s.slotId, cloneDeep(s)])),
      coupons: new Map(DEFAULT_DEMO_COUPONS.map((c) => [c.code, cloneDeep(c)])),
      productReviews: SEED_DEMO_REVIEWS.map((r) => cloneDeep(r)),
    };

    if (seedDefaultAccounts) {
      const now = formatUtcPlus7Iso(new Date());
      const adminId = '00000000-0000-4000-8000-000000000001';
      state.users.set(adminId, {
        id: adminId,
        lockSeq: (lockSeqCounter++).toString(10),
        email: 'admin@homedecor.local',
        passwordHash: hashPassword('AdminRC#2026!'),
        fullName: 'Quản Trị Hệ Thống HomeDecor',
        phone: '0901000001',
        role: 'ADMIN',
        privacyNoticeAcknowledgedAt: now,
        failedLoginAttempts: 0,
        lockedUntil: null,
        createdAt: now,
        updatedAt: now,
      });

      const custId = '00000000-0000-4000-8000-000000000002';
      state.users.set(custId, {
        id: custId,
        lockSeq: (lockSeqCounter++).toString(10),
        email: 'customer@homedecor.local',
        passwordHash: hashPassword('CustomerRC#2026!'),
        fullName: 'Nguyễn Minh Anh',
        phone: '0912345678',
        role: 'CUSTOMER',
        privacyNoticeAcknowledgedAt: now,
        failedLoginAttempts: 0,
        lockedUntil: null,
        createdAt: now,
        updatedAt: now,
      });
    }

    return state;
  }

  let db = buildInitialState();

  // FIFO async mutex serializes transactions so concurrent checkout/cancel races have true ACID isolation
  let txQueue = Promise.resolve();
  let inTxDepth = 0;
  // DEF-07: Keep worker advisory lock registry OUTSIDE cloned `db` snapshot so TX commits never strand locks!
  const activeWorkerLocks = new Set();

  function makeDao(targetState) {
    const dao = {
      // --- Users & Consent ---
      async findUserByEmail(email) {
        const lower = String(email || '').trim().toLowerCase();
        for (const u of targetState.users.values()) {
          if (u.email === lower) return cloneDeep(u);
        }
        return null;
      },
      async findUserById(id) {
        const u = targetState.users.get(id);
        return u ? cloneDeep(u) : null;
      },
      async listUsersSafe({ q = null, role = null, limit = 100 } = {}) {
        const maxRows = Math.min(200, Math.max(1, Number.parseInt(String(limit), 10) || 100));
        const kw = q ? normalizeSearchText(String(q)) : '';
        const roleFilter = role ? String(role).trim().toUpperCase() : '';
        let list = Array.from(targetState.users.values());
        if (roleFilter === 'CUSTOMER' || roleFilter === 'ADMIN') {
          list = list.filter((u) => u.role === roleFilter);
        }
        if (kw) {
          list = list.filter(
            (u) =>
              normalizeSearchText(u.fullName || '').includes(kw) ||
              String(u.email || '').toLowerCase().includes(kw) ||
              String(u.phone || '').includes(kw)
          );
        }
        list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id.localeCompare(b.id)));
        return list.slice(0, maxRows).map((u) => ({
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
        }));
      },
      async findUserSafeById(id) {
        const u = targetState.users.get(id);
        if (!u) return null;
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
        };
      },
      async createUser({ email, passwordHash, fullName, phone = null, role = 'CUSTOMER', privacyNoticeAcknowledgedAt }) {
        const lower = String(email).trim().toLowerCase();
        for (const u of targetState.users.values()) {
          if (u.email === lower) {
            const err = new Error('Email already registered');
            err.code = 'EMAIL_ALREADY_EXISTS';
            throw err;
          }
        }
        const now = formatUtcPlus7Iso(new Date());
        const user = {
          id: crypto.randomUUID(),
          lockSeq: (lockSeqCounter++).toString(10),
          email: lower,
          passwordHash,
          fullName: String(fullName).trim(),
          phone: phone || null,
          role,
          privacyNoticeAcknowledgedAt: privacyNoticeAcknowledgedAt || now,
          failedLoginAttempts: 0,
          lockedUntil: null,
          createdAt: now,
          updatedAt: now,
        };
        targetState.users.set(user.id, user);
        return cloneDeep(user);
      },
      async updateUser(id, patch) {
        const u = targetState.users.get(id);
        if (!u) return null;
        Object.assign(u, patch, { updatedAt: formatUtcPlus7Iso(new Date()) });
        return cloneDeep(u);
      },
      async appendConsentLog({ userId, noticeVersion, action, correlationId }) {
        const entry = {
          id: consentLogSeq++,
          userId,
          noticeVersion,
          action,
          correlationId: correlationId || null,
          createdAt: formatUtcPlus7Iso(new Date()),
        };
        targetState.consentLogs.push(entry);
        return cloneDeep(entry);
      },
      async listConsentLogsByUser(userId) {
        return targetState.consentLogs
          .filter((c) => c.userId === userId)
          .sort((a, b) => b.id - a.id)
          .map(cloneDeep);
      },

      // --- Sessions ---
      async getSession(sessionId) {
        const s = targetState.sessions.get(sessionId);
        if (!s || s.revokedAt) return null;
        if (new Date(s.expiresAt).getTime() <= Date.now()) {
          targetState.sessions.delete(sessionId);
          return null;
        }
        return cloneDeep(s);
      },
      async saveSession(session) {
        targetState.sessions.set(session.sessionId, cloneDeep(session));
        return cloneDeep(session);
      },
      async revokeSession(sessionId) {
        const s = targetState.sessions.get(sessionId);
        if (s) {
          s.revokedAt = formatUtcPlus7Iso(new Date());
          s.updatedAt = s.revokedAt;
        }
      },
      async revokeUserSessions(userId, { exceptSessionId = null } = {}) {
        const now = formatUtcPlus7Iso(new Date());
        let revokedCount = 0;
        for (const s of targetState.sessions.values()) {
          if (s.userId === userId && s.sessionId !== exceptSessionId && !s.revokedAt) {
            s.revokedAt = now;
            s.updatedAt = now;
            revokedCount += 1;
          }
        }
        return { revokedCount };
      },
      async deleteExpiredSessions(nowIso = formatUtcPlus7Iso(new Date())) {
        const nowMs = new Date(nowIso).getTime();
        let deletedCount = 0;
        for (const [id, s] of targetState.sessions.entries()) {
          if (s.revokedAt || new Date(s.expiresAt).getTime() <= nowMs) {
            targetState.sessions.delete(id);
            deletedCount += 1;
          }
        }
        return { deletedCount };
      },

      // --- Catalog & Combos ---
      async listCategories() {
        return Array.from(targetState.categories.values())
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(cloneDeep);
      },
      async findCategoryById(id) {
        const c = targetState.categories.get(id);
        return c ? cloneDeep(c) : null;
      },
      async createCategory({ id, slug, name, description }) {
        if (targetState.categories.has(id)) {
          const err = new Error('Category ID or slug already exists');
          err.code = 'CATEGORY_DUPLICATE_KEY';
          throw err;
        }
        const slugLower = String(slug).trim().toLowerCase();
        for (const c of targetState.categories.values()) {
          if (String(c.slug).toLowerCase() === slugLower) {
            const err = new Error('Category slug already exists');
            err.code = 'CATEGORY_DUPLICATE_KEY';
            throw err;
          }
        }
        const cat = {
          id,
          slug: slugLower,
          name: String(name).trim(),
          description: String(description).trim(),
          createdAt: formatUtcPlus7Iso(new Date()),
        };
        targetState.categories.set(cat.id, cat);
        return cloneDeep(cat);
      },
      async updateCategory(categoryId, { slug, name, description }) {
        const existing = targetState.categories.get(categoryId);
        if (!existing) return null;
        const slugLower = String(slug).trim().toLowerCase();
        for (const c of targetState.categories.values()) {
          if (c.id !== categoryId && String(c.slug).toLowerCase() === slugLower) {
            const err = new Error('Category slug already exists');
            err.code = 'CATEGORY_DUPLICATE_KEY';
            throw err;
          }
        }
        existing.slug = slugLower;
        existing.name = String(name).trim();
        existing.description = String(description).trim();
        return cloneDeep(existing);
      },
      async deleteCategory(categoryId) {
        const existing = targetState.categories.get(categoryId);
        if (!existing) return null;
        for (const p of targetState.products.values()) {
          if (p.categoryId === categoryId) {
            const err = new Error('Category still referenced by products');
            err.code = 'CATEGORY_IN_USE';
            throw err;
          }
        }
        for (const cb of targetState.combos.values()) {
          if (cb.categoryId === categoryId) {
            const err = new Error('Category still referenced by combos');
            err.code = 'CATEGORY_IN_USE';
            throw err;
          }
        }
        targetState.categories.delete(categoryId);
        return cloneDeep(existing);
      },
      async createProduct(productInput) {
        if (!targetState.categories.has(productInput.categoryId)) {
          const err = new Error('Referenced category does not exist');
          err.code = 'CATEGORY_NOT_FOUND';
          throw err;
        }
        const skuKey = String(productInput.sku).trim().toLowerCase();
        const slugKey = String(productInput.slug).trim().toLowerCase();
        if (targetState.products.has(productInput.id)) {
          const err = new Error('Product ID already exists');
          err.code = 'PRODUCT_DUPLICATE_KEY';
          throw err;
        }
        for (const p of targetState.products.values()) {
          if (String(p.sku).toLowerCase() === skuKey || String(p.slug).toLowerCase() === slugKey) {
            const err = new Error('Product SKU or slug already exists');
            err.code = 'PRODUCT_DUPLICATE_KEY';
            throw err;
          }
        }
        const now = formatUtcPlus7Iso(new Date());
        const product = {
          id: productInput.id,
          sku: String(productInput.sku).trim(),
          categoryId: productInput.categoryId,
          productType: productInput.productType,
          style: productInput.style,
          name: String(productInput.name).trim(),
          slug: slugKey,
          description: String(productInput.description).trim(),
          priceVnd: String(productInput.priceVnd),
          stockQuantity: Number(productInput.stockQuantity || 0),
          lengthCm: Number(productInput.lengthCm),
          depthCm: Number(productInput.depthCm),
          heightCm: Number(productInput.heightCm),
          colorHex: String(productInput.colorHex).trim(),
          material: String(productInput.material).trim(),
          searchText: productInput.searchText,
          isDeleted: false,
          createdAt: now,
          updatedAt: now,
        };
        targetState.products.set(product.id, product);
        return cloneDeep(product);
      },
      async updateProduct(productId, patch) {
        const existing = targetState.products.get(productId);
        if (!existing) return null;
        if (patch.categoryId && !targetState.categories.has(patch.categoryId)) {
          const err = new Error('Referenced category does not exist');
          err.code = 'CATEGORY_NOT_FOUND';
          throw err;
        }
        const skuKey = String(patch.sku).trim().toLowerCase();
        const slugKey = String(patch.slug).trim().toLowerCase();
        for (const p of targetState.products.values()) {
          if (p.id !== productId && (String(p.sku).toLowerCase() === skuKey || String(p.slug).toLowerCase() === slugKey)) {
            const err = new Error('Product SKU or slug already exists');
            err.code = 'PRODUCT_DUPLICATE_KEY';
            throw err;
          }
        }
        existing.sku = String(patch.sku).trim();
        existing.categoryId = patch.categoryId;
        existing.productType = patch.productType;
        existing.style = patch.style;
        existing.name = String(patch.name).trim();
        existing.slug = slugKey;
        existing.description = String(patch.description).trim();
        existing.priceVnd = String(patch.priceVnd);
        existing.lengthCm = Number(patch.lengthCm);
        existing.depthCm = Number(patch.depthCm);
        existing.heightCm = Number(patch.heightCm);
        existing.colorHex = String(patch.colorHex).trim();
        existing.material = String(patch.material).trim();
        existing.searchText = patch.searchText;
        existing.updatedAt = formatUtcPlus7Iso(new Date());
        return cloneDeep(existing);
      },
      async listProducts({ includeDeleted = false } = {}) {
        return Array.from(targetState.products.values())
          .filter((p) => includeDeleted || !p.isDeleted)
          .map(cloneDeep);
      },
      async queryProductsSql({
        normalizedQuery = '',
        categoryId = null,
        style = null,
        productType = null,
        normalizedMaterial = '',
        material = null,
        minLengthCm = null,
        maxLengthCm = null,
        minDepthCm = null,
        maxDepthCm = null,
        minHeightCm = null,
        maxHeightCm = null,
        minPriceVnd = null,
        maxPriceVnd = null,
        inStockOnly = false,
        sort = 'featured',
        page = 1,
        pageSize = 12,
      } = {}) {
        let products = Array.from(targetState.products.values()).filter((p) => !p.isDeleted);
        if (normalizedQuery) {
          products = products.filter((p) => p.searchText.includes(normalizedQuery));
        }
        if (categoryId) {
          products = products.filter((p) => p.categoryId === categoryId);
        }
        if (style) {
          products = products.filter((p) => p.style === style);
        }
        if (productType) {
          products = products.filter((p) => p.productType === productType);
        }
        const matKey = normalizedMaterial || (material ? normalizeSearchText(String(material)) : '');
        if (matKey) {
          products = products.filter((p) => normalizeSearchText(p.material || '').includes(matKey));
        }
        if (minLengthCm !== null && minLengthCm !== undefined) {
          products = products.filter((p) => p.lengthCm >= Number(minLengthCm));
        }
        if (maxLengthCm !== null && maxLengthCm !== undefined) {
          products = products.filter((p) => p.lengthCm <= Number(maxLengthCm));
        }
        if (minDepthCm !== null && minDepthCm !== undefined) {
          products = products.filter((p) => p.depthCm >= Number(minDepthCm));
        }
        if (maxDepthCm !== null && maxDepthCm !== undefined) {
          products = products.filter((p) => p.depthCm <= Number(maxDepthCm));
        }
        if (minHeightCm !== null && minHeightCm !== undefined) {
          products = products.filter((p) => p.heightCm >= Number(minHeightCm));
        }
        if (maxHeightCm !== null && maxHeightCm !== undefined) {
          products = products.filter((p) => p.heightCm <= Number(maxHeightCm));
        }
        if (minPriceVnd !== null && minPriceVnd !== undefined) {
          const minBig = BigInt(String(minPriceVnd));
          products = products.filter((p) => BigInt(p.priceVnd) >= minBig);
        }
        if (maxPriceVnd !== null && maxPriceVnd !== undefined) {
          const maxBig = BigInt(String(maxPriceVnd));
          products = products.filter((p) => BigInt(p.priceVnd) <= maxBig);
        }
        if (inStockOnly) {
          products = products.filter((p) => p.stockQuantity > 0);
        }
        if (sort === 'price_asc') {
          products.sort((a, b) => (BigInt(a.priceVnd) < BigInt(b.priceVnd) ? -1 : BigInt(a.priceVnd) > BigInt(b.priceVnd) ? 1 : a.id.localeCompare(b.id)));
        } else if (sort === 'price_desc') {
          products.sort((a, b) => (BigInt(a.priceVnd) > BigInt(b.priceVnd) ? -1 : BigInt(a.priceVnd) < BigInt(b.priceVnd) ? 1 : a.id.localeCompare(b.id)));
        } else {
          products.sort((a, b) => a.id.localeCompare(b.id));
        }
        const totalItems = products.length;
        const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
        const clampedPage = Math.min(Math.max(1, page), totalPages);
        const offset = (clampedPage - 1) * pageSize;
        return {
          items: products.slice(offset, offset + pageSize).map(cloneDeep),
          totalItems,
          page: clampedPage,
        };
      },
      async setProductDeleted(productId, isDeleted) {
        const p = targetState.products.get(productId);
        if (!p) return null;
        p.isDeleted = Boolean(isDeleted);
        return cloneDeep(p);
      },
      async findProductById(id) {
        const p = targetState.products.get(id);
        return p ? cloneDeep(p) : null;
      },
      async lockProductsByIdsAsc(productIds) {
        const uniqueSorted = Array.from(new Set(productIds)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const map = new Map();
        for (const id of uniqueSorted) {
          const p = targetState.products.get(id);
          if (p) map.set(id, cloneDeep(p));
        }
        return map;
      },
      async deductProductStockConditional(productId, quantity) {
        const p = targetState.products.get(productId);
        if (!p || p.isDeleted || p.stockQuantity < quantity) {
          return { affectedRows: 0, stockAfter: p ? p.stockQuantity : null };
        }
        p.stockQuantity -= quantity;
        return { affectedRows: 1, stockAfter: p.stockQuantity };
      },
      async restoreProductStock(productId, quantity) {
        const p = targetState.products.get(productId);
        if (!p) return null;
        p.stockQuantity += quantity;
        return p.stockQuantity;
      },
      async adjustProductStock(productId, deltaQuantity) {
        const p = targetState.products.get(productId);
        if (!p) {
          const err = new Error('Product not found');
          err.code = 'PRODUCT_NOT_FOUND';
          throw err;
        }
        const nextStock = p.stockQuantity + deltaQuantity;
        if (nextStock < 0) {
          const err = new Error('Resulting stock cannot be negative');
          err.code = 'NEGATIVE_STOCK_FORBIDDEN';
          throw err;
        }
        p.stockQuantity = nextStock;
        return cloneDeep(p);
      },
      async listCombos() {
        return Array.from(targetState.combos.values()).map(cloneDeep);
      },
      async findComboById(id) {
        const c = targetState.combos.get(id);
        return c ? cloneDeep(c) : null;
      },
      async createCombo({ id, categoryId, style, name, description, discountVnd, isActive = true, items = [] }) {
        if (targetState.combos.has(id)) {
          const dup = new Error('Combo ID already exists');
          dup.code = 'COMBO_DUPLICATE_KEY';
          throw dup;
        }
        if (!targetState.categories.has(categoryId)) {
          const fk = new Error('Referenced category does not exist');
          fk.code = 'CATEGORY_NOT_FOUND';
          throw fk;
        }
        for (const it of items) {
          if (!targetState.products.has(it.productId)) {
            const fk = new Error(`Referenced product not found: ${it.productId}`);
            fk.code = 'PRODUCT_NOT_FOUND';
            throw fk;
          }
        }
        const saved = {
          id,
          categoryId,
          style,
          name: String(name).trim(),
          description: String(description).trim(),
          discountVnd: String(discountVnd || '0'),
          isActive: Boolean(isActive),
          items: items.map((it) => ({ productId: it.productId, quantity: Number(it.quantity) })),
          createdAt: formatUtcPlus7Iso(new Date()),
        };
        targetState.combos.set(id, saved);
        return cloneDeep(saved);
      },
      async updateCombo(comboId, { categoryId, style, name, description, discountVnd, isActive = true, items = [] }) {
        const existing = targetState.combos.get(comboId);
        if (!existing) return null;
        if (!targetState.categories.has(categoryId)) {
          const fk = new Error('Referenced category does not exist');
          fk.code = 'CATEGORY_NOT_FOUND';
          throw fk;
        }
        for (const it of items) {
          if (!targetState.products.has(it.productId)) {
            const fk = new Error(`Referenced product not found: ${it.productId}`);
            fk.code = 'PRODUCT_NOT_FOUND';
            throw fk;
          }
        }
        existing.categoryId = categoryId;
        existing.style = style;
        existing.name = String(name).trim();
        existing.description = String(description).trim();
        existing.discountVnd = String(discountVnd || '0');
        existing.isActive = Boolean(isActive);
        existing.items = items.map((it) => ({ productId: it.productId, quantity: Number(it.quantity) }));
        return cloneDeep(existing);
      },
      async deleteCombo(comboId) {
        const existing = targetState.combos.get(comboId);
        if (!existing) return null;
        targetState.combos.delete(comboId);
        return cloneDeep(existing);
      },

      // --- Carts (Authenticated & Feature-Flagged Guest Cart) ---
      async listCartItemsByUser(userId) {
        return Array.from(targetState.cartItems.values())
          .filter((item) => item.userId === userId)
          .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id.localeCompare(b.id)))
          .map(cloneDeep);
      },
      async upsertRetailCartItem({ userId, productId, quantity }) {
        for (const item of targetState.cartItems.values()) {
          if (item.userId === userId && item.productId === productId && !item.comboInstanceId) {
            item.quantity = quantity;
            item.updatedAt = formatUtcPlus7Iso(new Date());
            return cloneDeep(item);
          }
        }
        const now = formatUtcPlus7Iso(new Date());
        const item = {
          id: crypto.randomUUID(),
          userId,
          productId,
          quantity,
          comboId: null,
          comboInstanceId: null,
          createdAt: now,
          updatedAt: now,
        };
        targetState.cartItems.set(item.id, item);
        return cloneDeep(item);
      },
      async insertComboCartItems({ userId, comboId, comboInstanceId, items }) {
        const now = formatUtcPlus7Iso(new Date());
        const inserted = [];
        for (const line of items) {
          const item = {
            id: crypto.randomUUID(),
            userId,
            productId: line.productId,
            quantity: line.quantity,
            comboId,
            comboInstanceId,
            createdAt: now,
            updatedAt: now,
          };
          targetState.cartItems.set(item.id, item);
          inserted.push(cloneDeep(item));
        }
        return inserted;
      },
      async findCartItemById(id) {
        const item = targetState.cartItems.get(id);
        return item ? cloneDeep(item) : null;
      },
      async deleteCartItemById(id) {
        return targetState.cartItems.delete(id);
      },
      async deleteCartItemsByComboInstance(userId, comboInstanceId) {
        let removed = 0;
        for (const [id, item] of targetState.cartItems.entries()) {
          if (item.userId === userId && item.comboInstanceId === comboInstanceId) {
            targetState.cartItems.delete(id);
            removed += 1;
          }
        }
        return removed;
      },
      async clearUserCart(userId) {
        for (const [id, item] of targetState.cartItems.entries()) {
          if (item.userId === userId) targetState.cartItems.delete(id);
        }
      },
      async listGuestCartItems(guestSessionId) {
        return cloneDeep(targetState.guestCarts.get(guestSessionId) || []);
      },
      async saveGuestCartItems(guestSessionId, items) {
        targetState.guestCarts.set(guestSessionId, cloneDeep(items));
      },
      async clearGuestCart(guestSessionId) {
        targetState.guestCarts.delete(guestSessionId);
      },

      // --- Idempotency, Orders, Payments & Webhooks ---
      async findIdempotencyKey(userId, idempotencyKey) {
        const rec = targetState.idempotencyKeys.get(`${userId}::${idempotencyKey}`);
        return rec ? cloneDeep(rec) : null;
      },
      async createIdempotencyKey({ userId, idempotencyKey, requestHash, orderId, status = 'COMPLETED' }) {
        const key = `${userId}::${idempotencyKey}`;
        if (targetState.idempotencyKeys.has(key)) {
          const err = new Error('Duplicate idempotency key');
          err.code = 'IDEMPOTENCY_KEY_EXISTS';
          throw err;
        }
        const rec = {
          userId,
          idempotencyKey,
          requestHash,
          orderId,
          status,
          createdAt: formatUtcPlus7Iso(new Date()),
        };
        targetState.idempotencyKeys.set(key, rec);
        return cloneDeep(rec);
      },
      async createOrderWithItemsAndPayment({ order, items, payment }) {
        targetState.orders.set(order.id, cloneDeep(order));
        targetState.orderItems.set(order.id, cloneDeep(items));
        targetState.payments.set(order.id, cloneDeep(payment));
        return {
          order: cloneDeep(order),
          items: cloneDeep(items),
          payment: cloneDeep(payment),
        };
      },
      async findOrderById(orderId) {
        const order = targetState.orders.get(orderId);
        if (!order) return null;
        return {
          order: cloneDeep(order),
          items: cloneDeep(targetState.orderItems.get(orderId) || []),
          payment: cloneDeep(targetState.payments.get(orderId) || null),
        };
      },
      async findOrderByOrderCode(orderCode) {
        const target = String(orderCode || '').trim();
        for (const order of targetState.orders.values()) {
          if (order.orderCode === target) {
            return {
              order: cloneDeep(order),
              items: cloneDeep(targetState.orderItems.get(order.id) || []),
              payment: cloneDeep(targetState.payments.get(order.id) || null),
            };
          }
        }
        return null;
      },
      async listOrdersByUser(userId) {
        return Array.from(targetState.orders.values())
          .filter((o) => o.userId === userId)
          .sort((a, b) => (a.createdAt > b.createdAt ? -1 : 1))
          .map((order) => ({
            order: cloneDeep(order),
            items: cloneDeep(targetState.orderItems.get(order.id) || []),
            payment: cloneDeep(targetState.payments.get(order.id) || null),
          }));
      },
      async listAllOrders() {
        return Array.from(targetState.orders.values())
          .sort((a, b) => (a.createdAt > b.createdAt ? -1 : 1))
          .map((order) => ({
            order: cloneDeep(order),
            items: cloneDeep(targetState.orderItems.get(order.id) || []),
            payment: cloneDeep(targetState.payments.get(order.id) || null),
          }));
      },
      async updateOrder(orderId, patch) {
        const order = targetState.orders.get(orderId);
        if (!order) return null;
        Object.assign(order, patch, { updatedAt: formatUtcPlus7Iso(new Date()) });
        return cloneDeep(order);
      },
      async markOrderStockRestoredConditional(orderId) {
        const order = targetState.orders.get(orderId);
        if (!order || order.stockRestoredAt !== null) {
          return { affectedRows: 0, stockRestoredAt: order ? order.stockRestoredAt : null };
        }
        order.stockRestoredAt = formatUtcPlus7Iso(new Date());
        order.updatedAt = order.stockRestoredAt;
        return { affectedRows: 1, stockRestoredAt: order.stockRestoredAt };
      },
      async findPaymentByTransactionId(transactionId) {
        const clean = String(transactionId || '').trim();
        if (!clean) return null;
        for (const p of targetState.payments.values()) {
          if (p.transactionId === clean) return cloneDeep(p);
        }
        return null;
      },
      async updatePaymentByOrderId(orderId, patch) {
        const payment = targetState.payments.get(orderId);
        if (!payment) return null;
        if (patch && patch.transactionId) {
          for (const [otherOrderId, otherPayment] of targetState.payments.entries()) {
            if (otherOrderId !== orderId && otherPayment.transactionId === patch.transactionId) {
              const dup = new Error('Duplicate payment transaction_id');
              dup.code = 'DUPLICATE_PROVIDER_EVIDENCE_REF';
              dup.statusCode = 409;
              throw dup;
            }
          }
        }
        Object.assign(payment, patch, { updatedAt: formatUtcPlus7Iso(new Date()) });
        return cloneDeep(payment);
      },
      async findWebhookEventById(webhookEventId) {
        const ev = targetState.webhookEvents.get(webhookEventId);
        return ev ? cloneDeep(ev) : null;
      },
      async recordWebhookEvent(eventRecord) {
        if (targetState.webhookEvents.has(eventRecord.webhookEventId)) {
          return { inserted: false, existing: cloneDeep(targetState.webhookEvents.get(eventRecord.webhookEventId)) };
        }
        const rec = { ...cloneDeep(eventRecord), receivedAt: formatUtcPlus7Iso(new Date()) };
        targetState.webhookEvents.set(rec.webhookEventId, rec);
        return { inserted: true, record: cloneDeep(rec) };
      },
      async listWebhookEvents({ outcome = null } = {}) {
        return Array.from(targetState.webhookEvents.values())
          .filter((e) => !outcome || e.outcome === outcome)
          .sort((a, b) => (a.receivedAt > b.receivedAt ? -1 : 1))
          .map(cloneDeep);
      },

      // --- Bank Transfer QR & Unified Payment Verification Engine Contract (Draft Migration 004) ---
      async findBankNotificationBySourceEventId(sourceEventId) {
        const rec = targetState.bankNotifications.get(String(sourceEventId || ''));
        return rec ? cloneDeep(rec) : null;
      },
      async findAppliedBankTransactionById(bankTransactionId) {
        const clean = String(bankTransactionId || '').trim().toUpperCase();
        if (!clean) return null;
        for (const rec of targetState.bankNotifications.values()) {
          if (rec.bankTransactionId && String(rec.bankTransactionId).toUpperCase() === clean && rec.outcome === 'APPLIED') {
            return cloneDeep(rec);
          }
        }
        return null;
      },
      async findPaymentIntentByReference(paymentReference) {
        const clean = String(paymentReference || '').trim().toUpperCase();
        if (!clean) return null;
        for (const [orderId, payment] of targetState.payments.entries()) {
          if (payment.paymentReference && String(payment.paymentReference).toUpperCase() === clean) {
            const order = targetState.orders.get(orderId);
            if (!order) return null;
            return {
              order: cloneDeep(order),
              payment: cloneDeep(payment),
            };
          }
        }
        return null;
      },
      async recordBankNotification(notification) {
        const key = String(notification.sourceEventId);
        if (targetState.bankNotifications.has(key)) {
          return { inserted: false, existing: cloneDeep(targetState.bankNotifications.get(key)) };
        }
        // Strict field whitelist — NEVER stores raw email HTML/body or full account numbers
        const rec = {
          sourceEventId: key,
          source: notification.source,
          bankTransactionId: notification.bankTransactionId ? String(notification.bankTransactionId).trim().toUpperCase() : null,
          direction: notification.direction || 'UNKNOWN',
          amountVnd: notification.amountVnd ? String(notification.amountVnd) : null,
          paymentReference: notification.paymentReference ? String(notification.paymentReference).trim().toUpperCase() : null,
          recipientAccountHash: notification.recipientAccountHash || null,
          senderTrusted: Boolean(notification.senderTrusted),
          payloadHash: notification.payloadHash || null,
          outcome: notification.outcome,
          orderId: notification.orderId || null,
          occurredAtIso: notification.occurredAtIso || null,
          receivedAt: formatUtcPlus7Iso(new Date()),
        };
        targetState.bankNotifications.set(key, rec);
        return { inserted: true, record: cloneDeep(rec) };
      },
      async listBankNotifications({ outcome = null } = {}) {
        return Array.from(targetState.bankNotifications.values())
          .filter((n) => !outcome || n.outcome === outcome)
          .sort((a, b) => (a.receivedAt > b.receivedAt ? -1 : 1))
          .map(cloneDeep);
      },
      async markOrderManualReview(orderId, reconciliationStatus = 'MANUAL_REVIEW') {
        const order = targetState.orders.get(orderId);
        if (!order) return null;
        order.reconciliationStatus = reconciliationStatus;
        order.updatedAt = formatUtcPlus7Iso(new Date());
        return cloneDeep(order);
      },
      async applyBankTransferPayment({ orderId, paymentId, bankTransactionId, reconciliationSource, occurredAtIso, trackingCode = null }) {
        const order = targetState.orders.get(orderId);
        const payment = targetState.payments.get(orderId);
        if (!order || !payment || payment.id !== paymentId) {
          throw Object.assign(new Error('Order or payment intent mismatch'), { code: 'PAYMENT_INTENT_MISMATCH' });
        }
        const cleanTx = String(bankTransactionId || '').trim().toUpperCase();
        // Mirror MySQL/TiDB contract: check UNIQUE transaction_id and PENDING states BEFORE mutating order/payment.
        for (const [otherOrderId, otherPayment] of targetState.payments.entries()) {
          if (otherOrderId !== orderId && otherPayment.transactionId === cleanTx) {
            throw Object.assign(new Error('Duplicate bank transaction_id'), {
              code: 'DUPLICATE_PROVIDER_EVIDENCE_REF',
              statusCode: 409,
            });
          }
        }
        if (payment.status !== 'PENDING' || order.status !== 'PENDING') {
          throw Object.assign(new Error('Order or payment intent is no longer PENDING for settlement'), {
            code: 'CONCURRENT_PAYMENT_CONFLICT',
            statusCode: 409,
          });
        }
        const nowIso = occurredAtIso || formatUtcPlus7Iso(new Date());
        order.status = 'PAID';
        order.reconciliationStatus = 'AUTO_MATCHED';
        if (trackingCode && !order.trackingCode) {
          order.trackingCode = String(trackingCode).trim().slice(0, 80);
        }
        order.updatedAt = formatUtcPlus7Iso(new Date());
        payment.status = 'PAID';
        payment.transactionId = cleanTx;
        payment.reconciliationSource = reconciliationSource;
        payment.providerSequence = (payment.providerSequence || 0) + 1;
        payment.providerEventAt = nowIso;
        payment.paidAt = nowIso;
        payment.updatedAt = formatUtcPlus7Iso(new Date());
        return { order: cloneDeep(order), payment: cloneDeep(payment) };
      },
      async appendAuditEvent({ action, entityType, entityId, actorRole = 'SYSTEM', actorUserId = null, correlationId = null, metadata = {} }) {
        return dao.appendAuditLog({ actorUserId, actorRole, action, entityType, entityId, correlationId, metadata });
      },
      async enqueueOutboxEvent({ eventType, aggregateType = 'ORDER', aggregateId, idempotencyKey, payload = {} }) {
        return dao.insertOutboxEvent({ aggregateType, aggregateId, eventType, idempotencyKey, payload });
      },

      // --- Inventory & Audit Ledgers ---
      async appendInventoryLog({ productId, orderId = null, actorUserId = null, deltaQuantity, stockAfter, reason, note = null }) {
        const entry = {
          id: invLogSeq++,
          productId,
          orderId,
          actorUserId,
          deltaQuantity,
          stockAfter,
          reason,
          note,
          createdAt: formatUtcPlus7Iso(new Date()),
        };
        targetState.inventoryLogs.push(entry);
        return cloneDeep(entry);
      },
      async listInventoryLogs({ limit = 100 } = {}) {
        return targetState.inventoryLogs.slice(-limit).reverse().map(cloneDeep);
      },
      async appendAuditLog({ actorUserId = null, actorRole = 'SYSTEM', action, entityType, entityId, correlationId = null, metadata = {} }) {
        const entry = {
          id: auditLogSeq++,
          actorUserId,
          actorRole,
          action,
          entityType,
          entityId,
          correlationId,
          metadata: cloneDeep(metadata),
          createdAt: formatUtcPlus7Iso(new Date()),
        };
        targetState.auditLogs.push(entry);
        return cloneDeep(entry);
      },
      async listAuditLogs({ limit = 100 } = {}) {
        return targetState.auditLogs.slice(-limit).reverse().map(cloneDeep);
      },
      async listAuditLogsFiltered({ action = null, actions = null, actorRole = null, entityType = null, entityId = null, limit = 100 } = {}) {
        const safeLimit = Math.min(500, Math.max(1, Number.parseInt(String(limit), 10) || 100));
        const actionSet =
          Array.isArray(actions) && actions.length > 0
            ? new Set(actions.map((a) => String(a || '').trim()).filter(Boolean))
            : null;
        return targetState.auditLogs
          .filter((lg) => {
            if (actionSet && actionSet.size > 0) {
              if (!actionSet.has(lg.action)) return false;
            } else if (action && lg.action !== action) {
              return false;
            }
            if (actorRole && lg.actorRole !== actorRole) return false;
            if (entityType && lg.entityType !== entityType) return false;
            if (entityId && lg.entityId !== entityId) return false;
            return true;
          })
          .slice(-safeLimit)
          .reverse()
          .map(cloneDeep);
      },

      // --- Preview Studio Drafts & Uploaded Rooms ---
      async listRoomDraftsByUser(userId) {
        return Array.from(targetState.roomDrafts.values())
          .filter((d) => d.userId === userId)
          .sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : 1))
          .map(cloneDeep);
      },
      async findRoomDraftById(id) {
        const d = targetState.roomDrafts.get(id);
        return d ? cloneDeep(d) : null;
      },
      async saveRoomDraft({ id = null, userId, name, roomPresetId, roomWidthCm, draftJson }) {
        const now = formatUtcPlus7Iso(new Date());
        const draftId = id || crypto.randomUUID();
        const existing = targetState.roomDrafts.get(draftId);
        const record = {
          id: draftId,
          userId,
          name: String(name).trim(),
          roomPresetId,
          roomWidthCm,
          draftJson: cloneDeep(draftJson),
          createdAt: existing ? existing.createdAt : now,
          updatedAt: now,
        };
        targetState.roomDrafts.set(draftId, record);
        return cloneDeep(record);
      },
      async deleteRoomDraft(id) {
        return targetState.roomDrafts.delete(id);
      },
      async createUploadedRoomRecord(rec) {
        // ADR-PROD-05: enforce single-principal XOR userId vs guestToken
        const hasUser = Boolean(rec.userId);
        const hasGuest = Boolean(rec.guestToken);
        if (hasUser === hasGuest) {
          const err = new Error('uploaded_rooms requires exactly one principal: userId XOR guestToken');
          err.code = 'SINGLE_PRINCIPAL_VIOLATION';
          throw err;
        }
        const record = {
          id: crypto.randomUUID(),
          ...cloneDeep(rec),
          createdAt: formatUtcPlus7Iso(new Date()),
        };
        targetState.uploadedRooms.set(record.id, record);
        return cloneDeep(record);
      },
      async findUploadedRoomById(id) {
        const r = targetState.uploadedRooms.get(id);
        return r ? cloneDeep(r) : null;
      },
      async listUploadedRoomsByUser(userId) {
        return Array.from(targetState.uploadedRooms.values())
          .filter((r) => r.userId === userId)
          .sort((a, b) => (a.createdAt > b.createdAt ? -1 : 1))
          .map(cloneDeep);
      },
      async deleteUploadedRoomById(id) {
        const existing = targetState.uploadedRooms.get(id);
        if (!existing) return null;
        targetState.uploadedRooms.delete(id);
        return cloneDeep(existing);
      },
      async listExpiredUploadedRooms(nowIso = formatUtcPlus7Iso(new Date())) {
        const nowMs = new Date(nowIso).getTime();
        const expired = [];
        for (const rec of targetState.uploadedRooms.values()) {
          if (new Date(rec.expiresAt).getTime() <= nowMs) {
            expired.push({ id: rec.id, storageKey: rec.storageKey, expiresAt: rec.expiresAt });
          }
        }
        return expired;
      },
      async purgeExpiredUploadedRooms(nowIso = formatUtcPlus7Iso(new Date())) {
        const nowMs = new Date(nowIso).getTime();
        const purgedStorageKeys = [];
        for (const [id, rec] of targetState.uploadedRooms.entries()) {
          if (new Date(rec.expiresAt).getTime() <= nowMs) {
            targetState.uploadedRooms.delete(id);
            if (rec.storageKey) purgedStorageKeys.push(rec.storageKey);
          }
        }
        return { purgedCount: purgedStorageKeys.length, purgedStorageKeys };
      },
      async withWorkerAdvisoryLock(lockName, workFn) {
        if (activeWorkerLocks.has(lockName)) {
          return { acquired: false, result: null };
        }
        activeWorkerLocks.add(lockName);
        try {
          const result = await workFn();
          return { acquired: true, result };
        } finally {
          activeWorkerLocks.delete(lockName);
        }
      },

      // --- Transactional Outbox (RC-03 Option B: CAS fencing + DEAD_LETTER) ---
      async insertOutboxEvent({ aggregateType, aggregateId, eventType, idempotencyKey, payload, maxRetries = 3 }) {
        for (const existing of targetState.outboxEvents.values()) {
          if (existing.idempotencyKey === idempotencyKey) {
            return cloneDeep(existing);
          }
        }
        const now = formatUtcPlus7Iso(new Date());
        const ev = {
          id: outboxSeq++,
          eventId: crypto.randomUUID(),
          aggregateType,
          aggregateId,
          eventType,
          idempotencyKey,
          payload: cloneDeep(payload),
          status: 'PENDING',
          fencingToken: 0,
          claimedBy: null,
          retryCount: 0,
          maxRetries,
          lastError: null,
          availableAt: now,
          publishedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        targetState.outboxEvents.set(ev.id, ev);
        return cloneDeep(ev);
      },
      async claimNextPendingOutboxEvent(workerId) {
        const nowMs = Date.now();
        const candidates = Array.from(targetState.outboxEvents.values())
          .filter((e) => e.status === 'PENDING' && new Date(e.availableAt).getTime() <= nowMs)
          .sort((a, b) => a.id - b.id);
        if (candidates.length === 0) return null;
        const ev = candidates[0];
        ev.status = 'PROCESSING';
        ev.fencingToken += 1;
        ev.claimedBy = workerId;
        ev.updatedAt = formatUtcPlus7Iso(new Date());
        return cloneDeep(ev);
      },
      async markOutboxPublishedWithFence(id, expectedFencingToken) {
        const ev = targetState.outboxEvents.get(id);
        if (!ev || ev.status !== 'PROCESSING' || ev.fencingToken !== expectedFencingToken) {
          return { affectedRows: 0 };
        }
        const now = formatUtcPlus7Iso(new Date());
        ev.status = 'PUBLISHED';
        ev.publishedAt = now;
        ev.updatedAt = now;
        return { affectedRows: 1, event: cloneDeep(ev) };
      },
      async markOutboxFailureWithFence(id, expectedFencingToken, errorMessage) {
        const ev = targetState.outboxEvents.get(id);
        if (!ev || ev.status !== 'PROCESSING' || ev.fencingToken !== expectedFencingToken) {
          return { affectedRows: 0 };
        }
        ev.retryCount += 1;
        ev.lastError = String(errorMessage || 'Unknown outbox error').slice(0, 250);
        ev.updatedAt = formatUtcPlus7Iso(new Date());
        if (ev.retryCount >= ev.maxRetries) {
          ev.status = 'DEAD_LETTER';
        } else {
          ev.status = 'PENDING';
          ev.availableAt = formatUtcPlus7Iso(new Date(Date.now()));
        }
        return { affectedRows: 1, event: cloneDeep(ev) };
      },
      async replayDeadLetterOutboxEvent(id) {
        const ev = targetState.outboxEvents.get(id);
        if (!ev || ev.status !== 'DEAD_LETTER') return null;
        ev.status = 'PENDING';
        ev.retryCount = 0;
        ev.lastError = null;
        ev.availableAt = formatUtcPlus7Iso(new Date());
        ev.updatedAt = ev.availableAt;
        return cloneDeep(ev);
      },
      async listOutboxEvents({ status = null } = {}) {
        return Array.from(targetState.outboxEvents.values())
          .filter((e) => !status || e.status === status)
          .sort((a, b) => b.id - a.id)
          .map(cloneDeep);
      },

      // --- ODG-06 Asset Readiness Registry ---
      async listAssetSlots() {
        return Array.from(targetState.assetSlots.values()).map(cloneDeep);
      },

      // --- Migration 005 extras: Coupons & Product Reviews (atomic transactional in-memory parity) ---
      async listCoupons({ activeOnly = false } = {}) {
        const now = Date.now();
        return Array.from(targetState.coupons.values())
          .filter((c) => (!activeOnly ? true : c.isActive && (!c.expiresAt || new Date(c.expiresAt).getTime() >= now)))
          .sort((a, b) => a.code.localeCompare(b.code))
          .map(cloneDeep);
      },

      async findCouponByCode(rawCode) {
        const code = normalizeCouponCode(rawCode);
        const row = targetState.coupons.get(code);
        return row ? cloneDeep(row) : null;
      },

      async createCoupon(record) {
        const code = normalizeCouponCode(record.code);
        if (targetState.coupons.has(code)) {
          const dup = new Error(`Duplicate coupon code ${code}`);
          dup.code = 'COUPON_ALREADY_EXISTS';
          throw dup;
        }
        const saved = {
          code,
          title: record.title,
          discountType: record.discountType,
          discountValue: String(record.discountValue),
          maxDiscountVnd: record.maxDiscountVnd ? String(record.maxDiscountVnd) : null,
          minOrderVnd: String(record.minOrderVnd || '0'),
          usageLimit: Number(record.usageLimit || 200),
          usedCount: 0,
          expiresAt: record.expiresAt || null,
          isActive: record.isActive !== false,
        };
        targetState.coupons.set(code, saved);
        return cloneDeep(saved);
      },

      async updateCouponActive(rawCode, isActive) {
        const code = normalizeCouponCode(rawCode);
        const existing = targetState.coupons.get(code);
        if (!existing) return null;
        existing.isActive = Boolean(isActive);
        return cloneDeep(existing);
      },

      async updateCoupon(rawCode, patch) {
        const code = normalizeCouponCode(rawCode);
        const existing = targetState.coupons.get(code);
        if (!existing) return null;
        if (patch.usageLimit !== undefined && Number(patch.usageLimit) < Number(existing.usedCount || 0)) {
          const err = new Error('usageLimit cannot be lower than usedCount');
          err.code = 'COUPON_USAGE_LIMIT_BELOW_USED';
          throw err;
        }
        if (patch.title !== undefined) existing.title = String(patch.title);
        if (patch.discountType !== undefined) existing.discountType = patch.discountType;
        if (patch.discountValue !== undefined) existing.discountValue = String(patch.discountValue);
        if (patch.maxDiscountVnd !== undefined) {
          existing.maxDiscountVnd = patch.maxDiscountVnd ? String(patch.maxDiscountVnd) : null;
        }
        if (patch.minOrderVnd !== undefined) existing.minOrderVnd = String(patch.minOrderVnd || '0');
        if (patch.usageLimit !== undefined) existing.usageLimit = Number(patch.usageLimit);
        if (patch.expiresAt !== undefined) existing.expiresAt = patch.expiresAt || null;
        if (patch.isActive !== undefined) existing.isActive = Boolean(patch.isActive);
        return cloneDeep(existing);
      },

      async deleteCoupon(rawCode) {
        const code = normalizeCouponCode(rawCode);
        const existing = targetState.coupons.get(code);
        if (!existing) return null;
        if (Number(existing.usedCount || 0) > 0) {
          const err = new Error('Cannot hard-delete a coupon that has already been used');
          err.code = 'COUPON_IN_USE';
          throw err;
        }
        targetState.coupons.delete(code);
        return cloneDeep(existing);
      },

      async consumeCouponUsageAtomic(rawCode, now = new Date()) {
        const code = normalizeCouponCode(rawCode);
        const existing = targetState.coupons.get(code);
        if (!existing || !existing.isActive) return false;
        if (existing.expiresAt && new Date(existing.expiresAt).getTime() < now.getTime()) return false;
        if (existing.usedCount >= existing.usageLimit) return false;
        existing.usedCount += 1;
        return true;
      },

      async listProductReviews(productId) {
        return targetState.productReviews
          .filter((r) => r.productId === productId)
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
          .map(cloneDeep);
      },

      async listAllProductReviews() {
        return targetState.productReviews.map(cloneDeep);
      },

      async createProductReview(record) {
        if (record.userId) {
          const dup = targetState.productReviews.find(
            (r) => r.productId === record.productId && r.userId === record.userId
          );
          if (dup) {
            const err = new Error('Duplicate review for product and user');
            err.code = 'DUPLICATE_REVIEW';
            throw err;
          }
        }
        const saved = {
          id: record.id,
          productId: record.productId,
          userId: record.userId || null,
          authorName: record.authorName,
          rating: Number(record.rating),
          comment: record.comment,
          verifiedPurchase: Boolean(record.verifiedPurchase),
          createdAt: record.createdAt || formatUtcPlus7Iso(new Date()),
        };
        targetState.productReviews.push(saved);
        return cloneDeep(saved);
      },

      async deleteProductReview(reviewId) {
        const idx = targetState.productReviews.findIndex((r) => r.id === reviewId);
        if (idx === -1) return null;
        const [removed] = targetState.productReviews.splice(idx, 1);
        return cloneDeep(removed);
      },
    };
    return dao;
  }

  async function withTransaction(workFn) {
    if (inTxDepth > 0) {
      return workFn(makeDao(db));
    }

    let releaseMutex;
    const prev = txQueue;
    txQueue = new Promise((resolve) => {
      releaseMutex = resolve;
    });

    await prev;
    inTxDepth += 1;
    const workingState = cloneDeep(db);
    try {
      const result = await workFn(makeDao(workingState));
      db = workingState;
      return result;
    } finally {
      inTxDepth -= 1;
      releaseMutex();
    }
  }

  const rootDao = makeDao(db);

  // Proxy reads/writes dynamically to latest committed `db` snapshot
  const repo = {
    driver: 'memory',
    qualificationTag: 'IN_MEMORY_TEST_ADAPTER_NOT_LIVE_MYSQL_DDL',
    withTransaction,
    reset() {
      db = buildInitialState();
    },
    async close() {},
  };

  for (const methodName of Object.keys(rootDao)) {
    repo[methodName] = (...args) => makeDao(db)[methodName](...args);
  }

  return Object.freeze(repo);
}

module.exports = Object.freeze({
  createMemoryStoreRepository,
});
