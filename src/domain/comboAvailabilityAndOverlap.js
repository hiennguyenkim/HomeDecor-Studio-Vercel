'use strict';

const {
  CATALOG_COMBO_IDS,
  CURATED_COMBO_DEFINITIONS,
} = require('./catalogReferenceConstants');

const COMBO_MIN_AVAILABLE_SETS = 1;
const COMBO_LOW_STOCK_MAX_SETS = 2;
const MAX_SAFE_QUANTITY = Number.MAX_SAFE_INTEGER;

const COMBO_AVAILABILITY_STATUSES = Object.freeze({
  OUT_OF_STOCK: 'OUT_OF_STOCK',
  LOW_STOCK: 'LOW_STOCK',
  IN_STOCK: 'IN_STOCK',
});

const COMBO_AVAILABILITY_EVALUATION_NOTICE =
  'PURE_SNAPSHOT_EVALUATION_ONLY_NO_STOCK_RESERVATION_OR_ALLOCATION';

const SHARED_SKU_TRANSPARENCY_NOTICE =
  'STRUCTURAL_SHARED_SKU_ONLY_NOT_RUNTIME_CONTENTION_OR_ALLOCATION';

const COMBO_AVAILABILITY_ERROR_CODES = Object.freeze({
  INVALID_COMBO_DEFINITION: 'INVALID_COMBO_DEFINITION',
  INVALID_COMBO_ID: 'INVALID_COMBO_ID',
  INVALID_COMBO_LIST: 'INVALID_COMBO_LIST',
  DUPLICATE_COMBO_ID: 'DUPLICATE_COMBO_ID',
  INVALID_COMBO_ITEMS: 'INVALID_COMBO_ITEMS',
  INVALID_COMBO_ITEM: 'INVALID_COMBO_ITEM',
  INVALID_PRODUCT_ID: 'INVALID_PRODUCT_ID',
  INVALID_REQUIRED_QUANTITY: 'INVALID_REQUIRED_QUANTITY',
  QUANTITY_OVERFLOW: 'QUANTITY_OVERFLOW',
  INVALID_STOCK_SNAPSHOT: 'INVALID_STOCK_SNAPSHOT',
  INVALID_STOCK_ENTRY: 'INVALID_STOCK_ENTRY',
  FORBIDDEN_PROTOTYPE_KEY: 'FORBIDDEN_PROTOTYPE_KEY',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
});

const PROTOTYPE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const COMBO_DEFINITION_ALLOWED_KEYS = new Set([
  'id',
  'categoryId',
  'style',
  'items',
]);

const COMBO_ITEM_ALLOWED_KEYS = new Set([
  'productId',
  'quantity',
]);

function createDomainError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  Object.freeze(value);

  for (const key of Object.getOwnPropertyNames(value)) {
    const nested = value[key];
    if (nested !== null && typeof nested === 'object' && !Object.isFrozen(nested)) {
      deepFreeze(nested);
    }
  }

  return value;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPlainArray(value) {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
}

function isCanonicalArrayIndexKey(key, length) {
  if (typeof key !== 'string' || key.length === 0) {
    return false;
  }
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === key;
}

function isNonEmptyTrimmedString(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function assertNoForbiddenPrototypeKeysDeep(node, cycleErrorCode, ancestors = new Set()) {
  if (node === null || typeof node !== 'object') {
    return;
  }

  if (ancestors.has(node)) {
    throw createDomainError(
      cycleErrorCode,
      'Circular reference detected in input'
    );
  }

  ancestors.add(node);
  try {
    for (const key of Object.getOwnPropertyNames(node)) {
      if (PROTOTYPE_KEYS.has(key)) {
        throw createDomainError(
          COMBO_AVAILABILITY_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
          `Forbidden prototype-related key "${key}" is not allowed`
        );
      }
      assertNoForbiddenPrototypeKeysDeep(node[key], cycleErrorCode, ancestors);
    }

    for (const sym of Object.getOwnPropertySymbols(node)) {
      assertNoForbiddenPrototypeKeysDeep(node[sym], cycleErrorCode, ancestors);
    }
  } finally {
    ancestors.delete(node);
  }
}

function assertNoSymbolKeys(obj, contextLabel) {
  for (const sym of Object.getOwnPropertySymbols(obj)) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.UNKNOWN_FIELD,
      `${contextLabel} contains unknown Symbol key "${String(sym)}" outside the frozen schema`
    );
  }
}

function assertAllowedObjectKeys(obj, allowedKeys, contextLabel) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (PROTOTYPE_KEYS.has(key)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
        `${contextLabel} contains forbidden prototype-related key "${key}"`
      );
    }
    if (!allowedKeys.has(key)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.UNKNOWN_FIELD,
        `${contextLabel} contains unknown field "${key}" outside the frozen schema`
      );
    }
  }

  assertNoSymbolKeys(obj, contextLabel);
}

function assertPlainArrayOwnProperties(arr, contextLabel) {
  for (const key of Object.getOwnPropertyNames(arr)) {
    if (key === 'length' || isCanonicalArrayIndexKey(key, arr.length)) {
      continue;
    }
    if (PROTOTYPE_KEYS.has(key)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
        `${contextLabel} contains forbidden prototype-related key "${key}"`
      );
    }
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.UNKNOWN_FIELD,
      `${contextLabel} contains custom non-index property "${key}" outside the frozen schema`
    );
  }

  assertNoSymbolKeys(arr, contextLabel);
}

function validateAndNormalizeStockSnapshot(stockSnapshot) {
  if (!isPlainObject(stockSnapshot)) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.INVALID_STOCK_SNAPSHOT,
      'stockSnapshot must be a plain object with Object.prototype or null prototype'
    );
  }

  assertNoForbiddenPrototypeKeysDeep(
    stockSnapshot,
    COMBO_AVAILABILITY_ERROR_CODES.INVALID_STOCK_SNAPSHOT
  );

  assertNoSymbolKeys(stockSnapshot, 'stockSnapshot');

  const normalizedStockByProductId = new Map();

  for (const key of Object.getOwnPropertyNames(stockSnapshot)) {
    if (PROTOTYPE_KEYS.has(key)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
        `stockSnapshot contains forbidden prototype-related key "${key}"`
      );
    }

    if (!isNonEmptyTrimmedString(key)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.INVALID_PRODUCT_ID,
        `stockSnapshot key "${key}" must be a non-empty string without leading or trailing whitespace`
      );
    }

    const value = stockSnapshot[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.INVALID_STOCK_ENTRY,
        `stockSnapshot["${key}"] must be a non-negative safe integer`
      );
    }

    normalizedStockByProductId.set(key, normalizeZero(value));
  }

  return normalizedStockByProductId;
}

function validateAndNormalizeComboDefinition(comboDefinition, contextLabel = 'comboDefinition') {
  if (!isPlainObject(comboDefinition)) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_DEFINITION,
      `${contextLabel} must be a non-null plain object`
    );
  }

  assertAllowedObjectKeys(comboDefinition, COMBO_DEFINITION_ALLOWED_KEYS, contextLabel);

  if (!hasOwn(comboDefinition, 'id') || !isNonEmptyTrimmedString(comboDefinition.id)) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_ID,
      `${contextLabel}.id must be a non-empty string without leading or trailing whitespace`
    );
  }

  if (
    hasOwn(comboDefinition, 'categoryId') &&
    !isNonEmptyTrimmedString(comboDefinition.categoryId)
  ) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_DEFINITION,
      `${contextLabel}.categoryId, when provided, must be a non-empty trimmed string`
    );
  }

  if (hasOwn(comboDefinition, 'style') && !isNonEmptyTrimmedString(comboDefinition.style)) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_DEFINITION,
      `${contextLabel}.style, when provided, must be a non-empty trimmed string`
    );
  }

  if (!hasOwn(comboDefinition, 'items') || !isPlainArray(comboDefinition.items)) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_ITEMS,
      `${contextLabel}.items must be a plain Array`
    );
  }

  assertPlainArrayOwnProperties(comboDefinition.items, `${contextLabel}.items`);

  if (comboDefinition.items.length === 0) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_ITEMS,
      `${contextLabel}.items must contain at least one item`
    );
  }

  const aggregatedQuantitiesByProductId = new Map();

  for (let i = 0; i < comboDefinition.items.length; i += 1) {
    if (!hasOwn(comboDefinition.items, i)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_ITEM,
        `${contextLabel}.items[${i}] must be a plain object (sparse array holes are not allowed)`
      );
    }

    const rawItem = comboDefinition.items[i];
    if (!isPlainObject(rawItem)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_ITEM,
        `${contextLabel}.items[${i}] must be a plain object`
      );
    }

    assertAllowedObjectKeys(rawItem, COMBO_ITEM_ALLOWED_KEYS, `${contextLabel}.items[${i}]`);

    if (!hasOwn(rawItem, 'productId') || !isNonEmptyTrimmedString(rawItem.productId)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.INVALID_PRODUCT_ID,
        `${contextLabel}.items[${i}].productId must be a non-empty string without leading or trailing whitespace`
      );
    }

    if (
      !hasOwn(rawItem, 'quantity') ||
      typeof rawItem.quantity !== 'number' ||
      !Number.isSafeInteger(rawItem.quantity) ||
      rawItem.quantity < 1
    ) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.INVALID_REQUIRED_QUANTITY,
        `${contextLabel}.items[${i}].quantity must be a positive safe integer`
      );
    }

    const productId = rawItem.productId;
    const quantity = rawItem.quantity;
    const currentTotal = aggregatedQuantitiesByProductId.get(productId) ?? 0;

    if (currentTotal > MAX_SAFE_QUANTITY - quantity) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.QUANTITY_OVERFLOW,
        `Aggregated requiredQuantity for productId "${productId}" in combo "${comboDefinition.id}" exceeds Number.MAX_SAFE_INTEGER`
      );
    }

    aggregatedQuantitiesByProductId.set(productId, currentTotal + quantity);
  }

  const aggregatedItems = [];
  for (const [productId, requiredQuantity] of aggregatedQuantitiesByProductId.entries()) {
    aggregatedItems.push({ productId, requiredQuantity });
  }

  return {
    id: comboDefinition.id,
    items: aggregatedItems,
  };
}

function evaluateNormalizedComboWithNormalizedStock(normalizedCombo, stockMap) {
  let availableComboSets = MAX_SAFE_QUANTITY;
  const rawComponentStats = [];
  const missingProductIds = [];

  for (const { productId, requiredQuantity } of normalizedCombo.items) {
    const isMissingFromSnapshot = !stockMap.has(productId);
    const effectiveStockQuantity = isMissingFromSnapshot ? 0 : stockMap.get(productId);
    const possibleSets = Number(BigInt(effectiveStockQuantity) / BigInt(requiredQuantity));

    if (isMissingFromSnapshot) {
      missingProductIds.push(productId);
    }

    if (possibleSets < availableComboSets) {
      availableComboSets = possibleSets;
    }

    rawComponentStats.push({
      productId,
      requiredQuantity,
      effectiveStockQuantity,
      possibleSets,
      isMissingFromSnapshot,
    });
  }

  const bottleneckProductIds = [];
  const components = [];

  for (const stat of rawComponentStats) {
    const isBottleneck = stat.possibleSets === availableComboSets;
    if (isBottleneck) {
      bottleneckProductIds.push(stat.productId);
    }
    components.push({
      productId: stat.productId,
      requiredQuantity: stat.requiredQuantity,
      effectiveStockQuantity: stat.effectiveStockQuantity,
      possibleSets: stat.possibleSets,
      isBottleneck,
      isMissingFromSnapshot: stat.isMissingFromSnapshot,
    });
  }

  const isAvailable = availableComboSets >= COMBO_MIN_AVAILABLE_SETS;
  const isLowStock =
    availableComboSets >= COMBO_MIN_AVAILABLE_SETS &&
    availableComboSets <= COMBO_LOW_STOCK_MAX_SETS;

  let availabilityStatus = COMBO_AVAILABILITY_STATUSES.OUT_OF_STOCK;
  if (isLowStock) {
    availabilityStatus = COMBO_AVAILABILITY_STATUSES.LOW_STOCK;
  } else if (isAvailable) {
    availabilityStatus = COMBO_AVAILABILITY_STATUSES.IN_STOCK;
  }

  return deepFreeze({
    comboId: normalizedCombo.id,
    availableComboSets,
    isAvailable,
    isLowStock,
    availabilityStatus,
    bottleneckProductIds,
    missingProductIds,
    components,
    evaluationNotice: COMBO_AVAILABILITY_EVALUATION_NOTICE,
  });
}

/**
 * Pure snapshot evaluator for a single combo's available set count and low-stock status.
 *
 * Contract (WP-GREEN-06A / UNR-06A-01..06):
 * - Aggregates duplicate productId quantities within the combo before dividing.
 * - Computes MIN(FLOOR(effectiveStockQuantity / requiredQuantity)) using exact BigInt division.
 * - Treats missing own keys in stockSnapshot as effectiveStockQuantity = 0 (isMissingFromSnapshot: true);
 *   never infers catalog non-existence or DB deletion.
 * - Pure domain status/booleans only (never returns UI display copy such as "Sắp hết hàng").
 * - Does not reserve, deduct, or allocate stock; never mutates inputs; returns deeply frozen output.
 */
function evaluateComboAvailability(comboDefinition, stockSnapshot) {
  if (!isPlainObject(comboDefinition)) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_DEFINITION,
      'comboDefinition must be a non-null plain object'
    );
  }

  assertNoForbiddenPrototypeKeysDeep(
    comboDefinition,
    COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_DEFINITION
  );

  const normalizedCombo = validateAndNormalizeComboDefinition(comboDefinition, 'comboDefinition');
  const stockMap = validateAndNormalizeStockSnapshot(stockSnapshot);

  return evaluateNormalizedComboWithNormalizedStock(normalizedCombo, stockMap);
}

/**
 * Evaluates all 6 frozen WP-GREEN-04A Curated Combos independently against a single stockSnapshot
 * in canonical CATALOG_COMBO_IDS order (COMBO-01..COMBO-06).
 *
 * Never deducts or allocates shared SKU stock across combos.
 */
function evaluateCuratedCombosAvailability(stockSnapshot) {
  const stockMap = validateAndNormalizeStockSnapshot(stockSnapshot);

  const combos = [];
  const availableComboIds = [];
  const lowStockComboIds = [];
  const outOfStockComboIds = [];

  for (const comboId of CATALOG_COMBO_IDS) {
    const comboDef = CURATED_COMBO_DEFINITIONS[comboId];
    const normalizedCombo = validateAndNormalizeComboDefinition(
      comboDef,
      `CURATED_COMBO_DEFINITIONS["${comboId}"]`
    );
    const result = evaluateNormalizedComboWithNormalizedStock(normalizedCombo, stockMap);

    combos.push(result);
    if (result.isAvailable) {
      availableComboIds.push(result.comboId);
    } else {
      outOfStockComboIds.push(result.comboId);
    }
    if (result.isLowStock) {
      lowStockComboIds.push(result.comboId);
    }
  }

  return deepFreeze({
    combos,
    availableComboIds,
    lowStockComboIds,
    outOfStockComboIds,
    evaluationNotice: COMBO_AVAILABILITY_EVALUATION_NOTICE,
  });
}

/**
 * Pure structural transparency analyzer identifying SKUs shared across two or more distinct combos.
 *
 * Contract (WP-GREEN-06A / UNR-06A-03..05):
 * - Explicit `combos` argument required (no default parameter; undefined throws INVALID_COMBO_LIST).
 * - Rejects duplicate combo IDs with DUPLICATE_COMBO_ID (not cart multi-instance aggregation).
 * - Aggregates duplicate SKU lines within each combo before reporting quantitiesByCombo.
 * - Strictly excludes combined cross-combo demand totals to prevent stock-contention misinterpretation.
 * - Sorts sharedSkus by ASCII productId ASC while preserving input order in comboIds / quantitiesByCombo.
 */
function analyzeSharedSkuTransparency(combos) {
  if (!isPlainArray(combos)) {
    throw createDomainError(
      COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_LIST,
      'combos must be a plain Array'
    );
  }

  assertNoForbiddenPrototypeKeysDeep(combos, COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_LIST);
  assertPlainArrayOwnProperties(combos, 'combos');

  const evaluatedComboIds = [];
  const seenComboIds = new Set();
  const appearancesByProductId = new Map();

  for (let i = 0; i < combos.length; i += 1) {
    if (!hasOwn(combos, i)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.INVALID_COMBO_LIST,
        `combos[${i}] is a sparse array hole, which is not allowed`
      );
    }

    const normalizedCombo = validateAndNormalizeComboDefinition(combos[i], `combos[${i}]`);

    if (seenComboIds.has(normalizedCombo.id)) {
      throw createDomainError(
        COMBO_AVAILABILITY_ERROR_CODES.DUPLICATE_COMBO_ID,
        `Duplicate combo id "${normalizedCombo.id}" is not allowed in structural shared-SKU analysis`
      );
    }

    seenComboIds.add(normalizedCombo.id);
    evaluatedComboIds.push(normalizedCombo.id);

    for (const { productId, requiredQuantity } of normalizedCombo.items) {
      let entries = appearancesByProductId.get(productId);
      if (!entries) {
        entries = [];
        appearancesByProductId.set(productId, entries);
      }
      entries.push({
        comboId: normalizedCombo.id,
        requiredQuantity,
      });
    }
  }

  const sharedProductIds = [];
  for (const [productId, entries] of appearancesByProductId.entries()) {
    if (entries.length >= 2) {
      sharedProductIds.push(productId);
    }
  }

  sharedProductIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const sharedSkus = [];
  for (const productId of sharedProductIds) {
    const quantitiesByCombo = appearancesByProductId.get(productId);
    const comboIds = quantitiesByCombo.map((entry) => entry.comboId);
    sharedSkus.push({
      productId,
      comboIds,
      comboCount: comboIds.length,
      quantitiesByCombo,
    });
  }

  return deepFreeze({
    evaluatedComboIds,
    totalComboCount: evaluatedComboIds.length,
    hasSharedSkus: sharedSkus.length > 0,
    sharedSkus,
    transparencyNotice: SHARED_SKU_TRANSPARENCY_NOTICE,
  });
}

/**
 * Zero-argument canonical helper analyzing structural shared SKUs across the 6 frozen
 * WP-GREEN-04A Curated Combos in CATALOG_COMBO_IDS order.
 */
function analyzeCuratedCombosSharedSkus() {
  const canonicalCombos = CATALOG_COMBO_IDS.map((comboId) => CURATED_COMBO_DEFINITIONS[comboId]);
  return analyzeSharedSkuTransparency(canonicalCombos);
}

module.exports = Object.freeze({
  COMBO_MIN_AVAILABLE_SETS,
  COMBO_LOW_STOCK_MAX_SETS,
  MAX_SAFE_QUANTITY,
  COMBO_AVAILABILITY_STATUSES,
  COMBO_AVAILABILITY_EVALUATION_NOTICE,
  SHARED_SKU_TRANSPARENCY_NOTICE,
  COMBO_AVAILABILITY_ERROR_CODES,
  evaluateComboAvailability,
  evaluateCuratedCombosAvailability,
  analyzeSharedSkuTransparency,
  analyzeCuratedCombosSharedSkus,
});
