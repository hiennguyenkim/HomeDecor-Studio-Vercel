'use strict';

const {
  COMMERCIAL_CANVAS_FILTER_ERROR_CODES,
  filterCommercialCanvasItems,
} = require('./commercialCanvasFilter');

const MAX_SAFE_QUANTITY = Number.MAX_SAFE_INTEGER;

const CANVAS_PURCHASE_HANDOFF_ERROR_CODES = Object.freeze({
  INVALID_CANVAS_ITEMS_INPUT: COMMERCIAL_CANVAS_FILTER_ERROR_CODES.INVALID_CANVAS_ITEMS_INPUT,
  INVALID_CANVAS_ITEM: COMMERCIAL_CANVAS_FILTER_ERROR_CODES.INVALID_CANVAS_ITEM,
  INVALID_PRESET_FLAG: COMMERCIAL_CANVAS_FILTER_ERROR_CODES.INVALID_PRESET_FLAG,
  MISSING_COMMERCIAL_PRODUCT_ID: 'MISSING_COMMERCIAL_PRODUCT_ID',
  INVALID_COMMERCIAL_PRODUCT_ID: 'INVALID_COMMERCIAL_PRODUCT_ID',
  QUANTITY_OVERFLOW: 'QUANTITY_OVERFLOW',
});

function createDomainError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function extractValidatedProductId(item, index) {
  if (!hasOwn(item, 'productId')) {
    throw createDomainError(
      CANVAS_PURCHASE_HANDOFF_ERROR_CODES.MISSING_COMMERCIAL_PRODUCT_ID,
      `commercialItems[${index}] is missing required productId`
    );
  }

  const productId = item.productId;
  if (productId === undefined || productId === null) {
    throw createDomainError(
      CANVAS_PURCHASE_HANDOFF_ERROR_CODES.MISSING_COMMERCIAL_PRODUCT_ID,
      `commercialItems[${index}].productId cannot be null or undefined`
    );
  }

  if (typeof productId !== 'string' || productId.length === 0 || productId.trim() !== productId) {
    throw createDomainError(
      CANVAS_PURCHASE_HANDOFF_ERROR_CODES.INVALID_COMMERCIAL_PRODUCT_ID,
      `commercialItems[${index}].productId must be a non-empty string without leading or trailing whitespace`
    );
  }

  return productId;
}

/**
 * Normalizes plain-object Canvas DTOs into a pre-purchase handoff payload.
 *
 * Rules:
 * - Reuses filterCommercialCanvasItems() to exclude strictly `isPreset === true` items
 *   and propagate existing filter domain errors unchanged.
 * - Requires every retained commercial item to have a strict non-empty string `productId`
 *   with no leading or trailing whitespace (no silent trim).
 * - Aggregates duplicate productIds in first-occurrence order, counting 1 unit per Canvas DTO
 *   (ignoring any client-supplied quantity) with safe-integer overflow protection.
 * - Strips price and all other client-supplied fields from the output.
 * - Performs zero catalog/DB existence checks, zero money math, and zero I/O.
 */
function buildCanvasPurchaseHandoff(canvasItems) {
  const commercialItems = filterCommercialCanvasItems(canvasItems);

  if (commercialItems.length === 0) {
    return {
      hasCommercialItems: false,
      items: [],
    };
  }

  const countsByProductId = new Map();

  for (let i = 0; i < commercialItems.length; i += 1) {
    const productId = extractValidatedProductId(commercialItems[i], i);
    const currentQuantity = countsByProductId.get(productId) ?? 0;

    if (
      !Number.isSafeInteger(currentQuantity) ||
      currentQuantity < 0 ||
      currentQuantity >= MAX_SAFE_QUANTITY
    ) {
      throw createDomainError(
        CANVAS_PURCHASE_HANDOFF_ERROR_CODES.QUANTITY_OVERFLOW,
        `Aggregated quantity for productId "${productId}" exceeds Number.MAX_SAFE_INTEGER`
      );
    }

    countsByProductId.set(productId, currentQuantity + 1);
  }

  const items = [];
  for (const [productId, quantity] of countsByProductId.entries()) {
    items.push({ productId, quantity });
  }

  return {
    hasCommercialItems: true,
    items,
  };
}

module.exports = {
  MAX_SAFE_QUANTITY,
  CANVAS_PURCHASE_HANDOFF_ERROR_CODES,
  buildCanvasPurchaseHandoff,
};
