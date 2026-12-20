'use strict';

const crypto = require('node:crypto');
const { clampSingleProductQuantity } = require('../domain/inventoryDecision');
const { allocateComboProRataDiscountVnd, formatBigIntStr } = require('../domain/money');
const { evaluateComboAvailability } = require('../domain/comboAvailabilityAndOverlap');
const { formatVndDisplay } = require('./catalogService');
const { AppError } = require('../middlewares/errorHandler');

function createCartService({ repository, config }) {
  async function buildCartSummary(userId, store = repository) {
    const [rawItems, products, combos] = await Promise.all([
      store.listCartItemsByUser(userId),
      store.listProducts({ includeDeleted: true }),
      store.listCombos(),
    ]);

    const productById = new Map(products.map((p) => [p.id, p]));
    const comboById = new Map(combos.map((c) => [c.id, c]));

    // Group combo lines by comboInstanceId for exact pro-rata allocation (EDR-113)
    const comboGroups = new Map();
    const standaloneItems = [];

    for (const item of rawItems) {
      if (item.comboInstanceId && item.comboId) {
        if (!comboGroups.has(item.comboInstanceId)) {
          comboGroups.set(item.comboInstanceId, {
            comboId: item.comboId,
            comboInstanceId: item.comboInstanceId,
            items: [],
          });
        }
        comboGroups.get(item.comboInstanceId).items.push(item);
      } else {
        standaloneItems.push(item);
      }
    }

    let subtotalVnd = 0n;
    let totalDiscountVnd = 0n;
    let finalTotalVnd = 0n;
    let totalUnits = 0;

    const pricedLines = [];

    // 1. Standalone retail lines (0 combo discount)
    for (const item of standaloneItems) {
      const prod = productById.get(item.productId);
      if (!prod || prod.isDeleted) continue;
      const unitPriceVnd = BigInt(prod.priceVnd);
      const lineTotalVnd = unitPriceVnd * BigInt(item.quantity);
      subtotalVnd += lineTotalVnd;
      finalTotalVnd += lineTotalVnd;
      totalUnits += item.quantity;

      pricedLines.push({
        cartItemId: item.id,
        productId: item.productId,
        productName: prod.name,
        productType: prod.productType,
        sku: prod.sku,
        comboId: null,
        comboInstanceId: null,
        quantity: item.quantity,
        stockQuantity: prod.stockQuantity,
        unitPriceVnd: formatBigIntStr(unitPriceVnd),
        unitPriceFormatted: formatVndDisplay(unitPriceVnd),
        lineTotalVnd: formatBigIntStr(lineTotalVnd),
        discountAllocatedVnd: '0',
        discountAllocatedFormatted: '0 ₫',
        finalLineTotalVnd: formatBigIntStr(lineTotalVnd),
        finalLineTotalFormatted: formatVndDisplay(lineTotalVnd),
      });
    }

    // 2. Combo instance groups (exact BigInt pro-rata discount per combo_instance_id)
    const comboSummaries = [];
    for (const group of comboGroups.values()) {
      const combo = comboById.get(group.comboId);
      if (!combo) continue;

      const allocInputLines = group.items
        .map((it) => {
          const prod = productById.get(it.productId);
          if (!prod || prod.isDeleted) return null;
          return {
            cartItemId: it.id,
            productId: it.productId,
            productName: prod.name,
            productType: prod.productType,
            sku: prod.sku,
            stockQuantity: prod.stockQuantity,
            quantity: it.quantity,
            unitPriceVnd: BigInt(prod.priceVnd),
          };
        })
        .filter(Boolean);

      if (allocInputLines.length === 0) continue;

      const allocation = allocateComboProRataDiscountVnd({
        lines: allocInputLines.map((l) => ({
          productId: l.productId,
          quantity: l.quantity,
          unitPriceVnd: l.unitPriceVnd,
        })),
        comboDiscountVnd: BigInt(combo.discountVnd),
      });

      subtotalVnd += allocation.originalSubtotalVnd;
      totalDiscountVnd += allocation.comboDiscountVnd;
      finalTotalVnd += allocation.netMerchandiseSubtotalVnd;

      const metaByProduct = new Map(allocInputLines.map((l) => [l.productId, l]));
      for (const allocLine of allocation.lines) {
        const meta = metaByProduct.get(allocLine.productId);
        totalUnits += Number(allocLine.quantity);
        pricedLines.push({
          cartItemId: meta.cartItemId,
          productId: allocLine.productId,
          productName: meta.productName,
          productType: meta.productType,
          sku: meta.sku,
          comboId: group.comboId,
          comboName: combo.name,
          comboInstanceId: group.comboInstanceId,
          quantity: Number(allocLine.quantity),
          stockQuantity: meta.stockQuantity,
          unitPriceVnd: formatBigIntStr(allocLine.unitPriceVnd),
          unitPriceFormatted: formatVndDisplay(allocLine.unitPriceVnd),
          lineTotalVnd: formatBigIntStr(allocLine.lineTotalVnd),
          discountAllocatedVnd: formatBigIntStr(allocLine.discountAllocatedVnd),
          discountAllocatedFormatted: formatVndDisplay(allocLine.discountAllocatedVnd),
          finalLineTotalVnd: formatBigIntStr(allocLine.finalLineTotalVnd),
          finalLineTotalFormatted: formatVndDisplay(allocLine.finalLineTotalVnd),
        });
      }

      comboSummaries.push({
        comboId: combo.id,
        comboName: combo.name,
        comboInstanceId: group.comboInstanceId,
        discountVnd: formatBigIntStr(allocation.comboDiscountVnd),
        discountFormatted: formatVndDisplay(allocation.comboDiscountVnd),
        finalComboTotalVnd: formatBigIntStr(allocation.netMerchandiseSubtotalVnd),
        finalComboTotalFormatted: formatVndDisplay(allocation.netMerchandiseSubtotalVnd),
      });
    }

    return {
      items: pricedLines,
      comboInstances: comboSummaries,
      totalUnits,
      subtotalVnd: formatBigIntStr(subtotalVnd),
      subtotalFormatted: formatVndDisplay(subtotalVnd),
      discountVnd: formatBigIntStr(totalDiscountVnd),
      discountFormatted: formatVndDisplay(totalDiscountVnd),
      finalTotalVnd: formatBigIntStr(finalTotalVnd),
      finalTotalFormatted: formatVndDisplay(finalTotalVnd),
    };
  }

  async function addRetailItem(userId, { productId, quantity = 1 }) {
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
      throw new AppError('Invalid item quantity', {
        statusCode: 400,
        code: 'INVALID_CART_QUANTITY',
        publicMessage: 'Số lượng sản phẩm phải từ 1 đến 100.',
      });
    }

    return repository.withTransaction(async (tx) => {
      const product = await tx.findProductById(productId);
      if (!product || product.isDeleted) {
        throw new AppError('Product not found', {
          statusCode: 404,
          code: 'PRODUCT_NOT_FOUND',
          publicMessage: 'Sản phẩm không tồn tại hoặc đã ngừng kinh doanh.',
        });
      }

      const existingItems = await tx.listCartItemsByUser(userId);
      const existingRetail = existingItems.find((i) => i.productId === productId && !i.comboInstanceId);
      const currentInCart = existingRetail ? existingRetail.quantity : 0;

      const clamped = clampSingleProductQuantity({
        mode: 'add',
        stockQuantity: product.stockQuantity,
        currentInCart,
        addedQty: qty,
      });

      if (clamped.outOfStock || clamped.finalQty === 0) {
        throw new AppError('Product is out of stock', {
          statusCode: 409,
          code: 'OUT_OF_STOCK',
          publicMessage: `Sản phẩm "${product.name}" hiện đã hết hàng.`,
        });
      }

      await tx.upsertRetailCartItem({ userId, productId, quantity: clamped.finalQty });
      return { clamped };
    }).then(async ({ clamped }) => ({
      clamped,
      cart: await buildCartSummary(userId),
    }));
  }

  async function updateRetailItemQuantity(userId, cartItemId, { mode = 'update', quantity }) {
    return repository.withTransaction(async (tx) => {
      const item = await tx.findCartItemById(cartItemId);
      if (!item) {
        throw new AppError('Cart item not found', { statusCode: 404, code: 'CART_ITEM_NOT_FOUND', publicMessage: 'Không tìm thấy sản phẩm trong giỏ.' });
      }
      if (item.userId !== userId) {
        throw new AppError('Forbidden cart ownership', { statusCode: 403, code: 'FORBIDDEN_CART_ACCESS', publicMessage: 'Không có quyền thao tác giỏ hàng này.' });
      }
      if (item.comboInstanceId) {
        throw new AppError('Cannot edit single line quantity inside intact combo; remove line to dissolve combo', {
          statusCode: 409,
          code: 'COMBO_LINE_IMMUTABLE_QTY',
          publicMessage: 'Không thể đổi lẻ số lượng trong bộ Combo; hãy xóa món để tách combo hoặc xóa cả bộ.',
        });
      }

      const product = await tx.findProductById(item.productId);
      if (!product || product.isDeleted) {
        await tx.deleteCartItemById(cartItemId);
        return { removed: true, clamped: { finalQty: 0, outOfStock: true, reason: 'DISCONTINUED' } };
      }

      if (mode === 'update') {
        // DEF-08: Reject null/empty/NaN/non-integer quantity instead of silently coercing Number(null) -> 0 & deleting item
        const isValidIntQty =
          quantity !== null &&
          quantity !== undefined &&
          quantity !== '' &&
          Number.isInteger(Number(quantity)) &&
          Number(quantity) >= 0;
        if (!isValidIntQty) {
          throw new AppError('Invalid cart quantity', {
            statusCode: 400,
            code: 'INVALID_CART_QUANTITY',
            publicMessage: 'Số lượng sản phẩm phải là số nguyên không âm.',
          });
        }
      }

      const clamped = clampSingleProductQuantity({
        mode,
        stockQuantity: product.stockQuantity,
        currentInCart: item.quantity,
        requestedTargetQty: mode === 'update' ? Number(quantity) : undefined,
      });

      if (clamped.finalQty === 0) {
        await tx.deleteCartItemById(cartItemId);
        return { removed: true, clamped };
      }

      await tx.upsertRetailCartItem({ userId, productId: item.productId, quantity: clamped.finalQty });
      return { removed: false, clamped };
    }).then(async (res) => ({
      ...res,
      cart: await buildCartSummary(userId),
    }));
  }

  /**
   * Adds a complete Curated Combo as a distinct combo_instance_id (G5-B2, gated by config.features.comboCart).
   */
  async function addCuratedCombo(userId, comboId) {
    if (!config.features.comboCart) {
      throw new AppError('Combo cart disabled by feature flag', {
        statusCode: 403,
        code: 'FEATURE_COMBO_CART_DISABLED',
        publicMessage: 'Tính năng thêm trọn bộ Combo vào giỏ đang tắt theo cấu hình.',
      });
    }

    return repository.withTransaction(async (tx) => {
      const combo = await tx.findComboById(comboId);
      if (!combo || !combo.isActive) {
        throw new AppError('Combo not found', { statusCode: 404, code: 'COMBO_NOT_FOUND', publicMessage: 'Không tìm thấy gói Combo.' });
      }

      const products = await tx.listProducts({ includeDeleted: false });
      const stockSnapshot = {};
      for (const p of products) stockSnapshot[p.id] = p.stockQuantity;

      // Account for already-in-cart demand for this user
      const existingCart = await tx.listCartItemsByUser(userId);
      const effectiveSnapshot = { ...stockSnapshot };
      for (const ci of existingCart) {
        if (effectiveSnapshot[ci.productId] !== undefined) {
          effectiveSnapshot[ci.productId] = Math.max(0, effectiveSnapshot[ci.productId] - ci.quantity);
        }
      }

      const avail = evaluateComboAvailability(
        { id: combo.id, categoryId: combo.categoryId, style: combo.style, items: combo.items },
        effectiveSnapshot
      );

      if (!avail.isAvailable) {
        throw new AppError('Insufficient stock for combo', {
          statusCode: 409,
          code: 'COMBO_OUT_OF_STOCK',
          publicMessage: `Không đủ tồn kho để thêm trọn bộ "${combo.name}".`,
        });
      }

      const comboInstanceId = crypto.randomUUID();
      await tx.insertComboCartItems({
        userId,
        comboId: combo.id,
        comboInstanceId,
        items: combo.items,
      });

      return { comboInstanceId, comboId: combo.id };
    }).then(async (res) => ({
      ...res,
      cart: await buildCartSummary(userId),
    }));
  }

  /**
   * Removes a cart line.
   * If the line belongs to a combo_instance_id (G5-TX / TA-F09), dissolves that combo instance:
   * deletes the targeted line and converts remaining lines of that exact combo_instance_id into
   * standalone retail lines (merging quantities with existing retail lines while clamping to stock).
   */
  async function removeCartItem(userId, cartItemId) {
    return repository.withTransaction(async (tx) => {
      const target = await tx.findCartItemById(cartItemId);
      if (!target) {
        throw new AppError('Cart item not found', { statusCode: 404, code: 'CART_ITEM_NOT_FOUND', publicMessage: 'Không tìm thấy sản phẩm trong giỏ.' });
      }
      if (target.userId !== userId) {
        throw new AppError('Forbidden cart ownership', { statusCode: 403, code: 'FORBIDDEN_CART_ACCESS', publicMessage: 'Không có quyền thao tác giỏ hàng này.' });
      }

      if (!target.comboInstanceId) {
        await tx.deleteCartItemById(cartItemId);
        return { dissolvedComboInstanceId: null };
      }

      const instanceId = target.comboInstanceId;
      const allItems = await tx.listCartItemsByUser(userId);
      const siblingLines = allItems.filter(
        (i) => i.comboInstanceId === instanceId && i.id !== cartItemId
      );

      // Delete entire combo instance rows first (avoiding unique-key collisions on merge)
      await tx.deleteCartItemsByComboInstance(userId, instanceId);

      // Re-insert remaining siblings as standalone retail lines in deterministic product_id ASC order (G5-TX)
      siblingLines.sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
      const updatedUserItems = await tx.listCartItemsByUser(userId);

      for (const sib of siblingLines) {
        const prod = await tx.findProductById(sib.productId);
        if (!prod || prod.isDeleted || prod.stockQuantity <= 0) continue;
        const existingRetail = updatedUserItems.find((i) => i.productId === sib.productId && !i.comboInstanceId);
        const currentQty = existingRetail ? existingRetail.quantity : 0;
        const clamped = clampSingleProductQuantity({
          mode: 'add',
          stockQuantity: prod.stockQuantity,
          currentInCart: currentQty,
          addedQty: sib.quantity,
        });
        if (clamped.finalQty > 0) {
          const merged = await tx.upsertRetailCartItem({
            userId,
            productId: sib.productId,
            quantity: clamped.finalQty,
          });
          if (!existingRetail) updatedUserItems.push(merged);
          else existingRetail.quantity = merged.quantity;
        }
      }

      return { dissolvedComboInstanceId: instanceId };
    }).then(async (res) => ({
      ...res,
      cart: await buildCartSummary(userId),
    }));
  }

  /**
   * Removes an entire combo instance (or newest LIFO instance for a comboId per PO-PROD-04 Option A).
   */
  async function removeComboInstance(userId, { comboInstanceId = null, comboId = null }) {
    return repository.withTransaction(async (tx) => {
      const items = await tx.listCartItemsByUser(userId);
      let targetInstanceId = comboInstanceId;

      if (!targetInstanceId && comboId) {
        // Deterministic LIFO tie-break: latest createdAt DESC, comboInstanceId DESC
        const matching = items
          .filter((i) => i.comboId === comboId && i.comboInstanceId)
          .sort((a, b) =>
            a.createdAt > b.createdAt
              ? -1
              : a.createdAt < b.createdAt
                ? 1
                : b.comboInstanceId.localeCompare(a.comboInstanceId)
          );
        if (matching.length > 0) targetInstanceId = matching[0].comboInstanceId;
      }

      if (!targetInstanceId) {
        throw new AppError('Combo instance not found in cart', {
          statusCode: 404,
          code: 'COMBO_INSTANCE_NOT_FOUND',
          publicMessage: 'Không tìm thấy gói combo này trong giỏ hàng.',
        });
      }

      await tx.deleteCartItemsByComboInstance(userId, targetInstanceId);
      return { removedComboInstanceId: targetInstanceId };
    }).then(async (res) => ({
      ...res,
      cart: await buildCartSummary(userId),
    }));
  }

  // Reversible Guest Cart + Merge (gated behind config.features.guestCartMerge per pending PO-PROD-03)
  async function addGuestCartItem(guestSessionId, { productId, quantity = 1 }) {
    if (!config.features.guestCartMerge) {
      throw new AppError('Guest cart is disabled pending PO-PROD-03 decision', {
        statusCode: 403,
        code: 'GUEST_CART_DISABLED_PENDING_PO',
        publicMessage: 'Vui lòng đăng nhập để thêm sản phẩm vào giỏ hàng.',
      });
    }
    const product = await repository.findProductById(productId);
    if (!product || product.isDeleted || product.stockQuantity <= 0) {
      throw new AppError('Product unavailable', { statusCode: 409, code: 'OUT_OF_STOCK', publicMessage: 'Sản phẩm không còn hàng.' });
    }
    const items = await repository.listGuestCartItems(guestSessionId);
    const existing = items.find((i) => i.productId === productId);
    const clamped = clampSingleProductQuantity({
      mode: 'add',
      stockQuantity: product.stockQuantity,
      currentInCart: existing ? existing.quantity : 0,
      addedQty: Number(quantity) || 1,
    });
    if (existing) existing.quantity = clamped.finalQty;
    else items.push({ productId, quantity: clamped.finalQty });
    await repository.saveGuestCartItems(guestSessionId, items);
    return { items };
  }

  async function mergeGuestCartOnLogin(guestSessionId, userId) {
    if (!config.features.guestCartMerge || !guestSessionId) {
      return { mergedCount: 0, featureEnabled: false };
    }
    const guestItems = await repository.listGuestCartItems(guestSessionId);
    if (guestItems.length === 0) return { mergedCount: 0, featureEnabled: true };

    for (const gi of guestItems) {
      try {
        await addRetailItem(userId, { productId: gi.productId, quantity: gi.quantity });
      } catch (_) {
        // skip out-of-stock / discontinued guest items safely
      }
    }
    await repository.clearGuestCart(guestSessionId);
    return { mergedCount: guestItems.length, featureEnabled: true };
  }

  return Object.freeze({
    buildCartSummary,
    addRetailItem,
    updateRetailItemQuantity,
    addCuratedCombo,
    removeCartItem,
    removeComboInstance,
    addGuestCartItem,
    mergeGuestCartOnLogin,
  });
}

module.exports = Object.freeze({
  createCartService,
});
