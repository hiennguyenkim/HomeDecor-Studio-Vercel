'use strict';

const MAX_SAFE_QUANTITY = Number.MAX_SAFE_INTEGER;

const SKU_PRECHECK_STATUSES = Object.freeze({
  OK: 'OK',
  DISCONTINUED: 'DISCONTINUED',
  MISSING_FROM_SNAPSHOT: 'MISSING_FROM_SNAPSHOT',
  OVERSELL_DETECTED: 'OVERSELL_DETECTED',
});

const CHECKOUT_PRECHECK_VERDICTS = Object.freeze({
  READY_FOR_TX_VERIFICATION: 'READY_FOR_TX_VERIFICATION',
  BLOCKED: 'BLOCKED',
});

const LOCK_ORDER_ADVISORY_DISCLAIMER =
  'DETERMINISTIC_ORDER_PROPOSAL_ONLY_DOES_NOT_GUARANTEE_DEADLOCK_PREVENTION_OR_TX_ISOLATION';

const STOCK_PRECHECK_CONCURRENCY_DISCLAIMER =
  'PURE_IN_MEMORY_PRECHECK_ONLY_REQUIRES_DB_FOR_UPDATE_AND_ATOMIC_CONDITIONAL_UPDATE';

const CHECKOUT_DEMAND_PRECHECK_ERROR_CODES = Object.freeze({
  INVALID_DEMAND_LINES: 'INVALID_DEMAND_LINES',
  EMPTY_DEMAND_LINES: 'EMPTY_DEMAND_LINES',
  INVALID_DEMAND_LINE: 'INVALID_DEMAND_LINE',
  INVALID_PRODUCT_ID: 'INVALID_PRODUCT_ID',
  INVALID_DEMAND_QUANTITY: 'INVALID_DEMAND_QUANTITY',
  QUANTITY_OVERFLOW: 'QUANTITY_OVERFLOW',
  INVALID_INVENTORY_SNAPSHOT: 'INVALID_INVENTORY_SNAPSHOT',
  INVALID_INVENTORY_ENTRY: 'INVALID_INVENTORY_ENTRY',
  FORBIDDEN_PROTOTYPE_KEY: 'FORBIDDEN_PROTOTYPE_KEY',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
});

const PROTOTYPE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const DEMAND_LINE_ALLOWED_KEYS = new Set([
  'productId',
  'quantity',
]);

const INVENTORY_ENTRY_ALLOWED_KEYS = new Set([
  'stockQuantity',
  'isDeleted',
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

function isDataPropertyDescriptor(descriptor) {
  return (
    descriptor !== undefined &&
    hasOwn(descriptor, 'value') &&
    !hasOwn(descriptor, 'get') &&
    !hasOwn(descriptor, 'set')
  );
}

function readOwnDataProperty(obj, key, contextLabel) {
  const descriptor = Object.getOwnPropertyDescriptor(obj, key);
  if (!isDataPropertyDescriptor(descriptor)) {
    throw createDomainError(
      CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.UNKNOWN_FIELD,
      `${contextLabel} property "${String(key)}" must be a data property (accessor getters/setters are not allowed)`
    );
  }
  return descriptor.value;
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

// Locale-independent UTF-16 code-unit binary comparator (equals ASCII lexical order for ASCII IDs).
// Never uses localeCompare(). MySQL collation parity (e.g. case sensitivity) remains a G6 check.
function compareProductId(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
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
          CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
          `Forbidden prototype-related key "${key}" is not allowed`
        );
      }
      const value = readOwnDataProperty(node, key, 'input');
      assertNoForbiddenPrototypeKeysDeep(value, cycleErrorCode, ancestors);
    }

    for (const sym of Object.getOwnPropertySymbols(node)) {
      const value = readOwnDataProperty(node, sym, 'input');
      assertNoForbiddenPrototypeKeysDeep(value, cycleErrorCode, ancestors);
    }
  } finally {
    ancestors.delete(node);
  }
}

function assertNoSymbolKeys(obj, contextLabel) {
  for (const sym of Object.getOwnPropertySymbols(obj)) {
    throw createDomainError(
      CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.UNKNOWN_FIELD,
      `${contextLabel} contains unknown Symbol key "${String(sym)}" outside the frozen schema`
    );
  }
}

function assertAllowedObjectKeys(obj, allowedKeys, contextLabel) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (PROTOTYPE_KEYS.has(key)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
        `${contextLabel} contains forbidden prototype-related key "${key}"`
      );
    }
    if (!allowedKeys.has(key)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.UNKNOWN_FIELD,
        `${contextLabel} contains unknown field "${key}" outside the frozen schema`
      );
    }
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (!isDataPropertyDescriptor(descriptor)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.UNKNOWN_FIELD,
        `${contextLabel}.${key} must be a data property (accessor getters/setters are not allowed)`
      );
    }
  }

  assertNoSymbolKeys(obj, contextLabel);
}

function assertPlainArrayOwnProperties(arr, contextLabel) {
  for (const key of Object.getOwnPropertyNames(arr)) {
    if (key === 'length' || isCanonicalArrayIndexKey(key, arr.length)) {
      const descriptor = Object.getOwnPropertyDescriptor(arr, key);
      if (!isDataPropertyDescriptor(descriptor)) {
        throw createDomainError(
          CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.UNKNOWN_FIELD,
          `${contextLabel}[${key}] must be a data property (accessor getters/setters are not allowed)`
        );
      }
      continue;
    }
    if (PROTOTYPE_KEYS.has(key)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
        `${contextLabel} contains forbidden prototype-related key "${key}"`
      );
    }
    throw createDomainError(
      CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.UNKNOWN_FIELD,
      `${contextLabel} contains custom non-index property "${key}" outside the frozen schema`
    );
  }

  assertNoSymbolKeys(arr, contextLabel);
}

function validateAndNormalizeInventorySnapshot(inventorySnapshot) {
  if (!isPlainObject(inventorySnapshot)) {
    throw createDomainError(
      CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_INVENTORY_SNAPSHOT,
      'inventorySnapshot must be a plain object with Object.prototype or null prototype'
    );
  }

  assertNoForbiddenPrototypeKeysDeep(
    inventorySnapshot,
    CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_INVENTORY_SNAPSHOT
  );

  assertNoSymbolKeys(inventorySnapshot, 'inventorySnapshot');

  const normalizedMap = new Map();

  for (const key of Object.getOwnPropertyNames(inventorySnapshot)) {
    if (PROTOTYPE_KEYS.has(key)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
        `inventorySnapshot contains forbidden prototype-related key "${key}"`
      );
    }

    if (!isNonEmptyTrimmedString(key)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_PRODUCT_ID,
        `inventorySnapshot key "${key}" must be a non-empty string without leading or trailing whitespace`
      );
    }

    const rawEntry = readOwnDataProperty(inventorySnapshot, key, 'inventorySnapshot');
    if (!isPlainObject(rawEntry)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_INVENTORY_ENTRY,
        `inventorySnapshot["${key}"] must be a plain object with { stockQuantity, isDeleted }`
      );
    }

    assertAllowedObjectKeys(
      rawEntry,
      INVENTORY_ENTRY_ALLOWED_KEYS,
      `inventorySnapshot["${key}"]`
    );

    if (!hasOwn(rawEntry, 'stockQuantity')) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_INVENTORY_ENTRY,
        `inventorySnapshot["${key}"].stockQuantity must be a non-negative safe integer`
      );
    }
    const stockQuantity = readOwnDataProperty(
      rawEntry,
      'stockQuantity',
      `inventorySnapshot["${key}"]`
    );
    if (
      typeof stockQuantity !== 'number' ||
      !Number.isSafeInteger(stockQuantity) ||
      stockQuantity < 0
    ) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_INVENTORY_ENTRY,
        `inventorySnapshot["${key}"].stockQuantity must be a non-negative safe integer`
      );
    }

    if (!hasOwn(rawEntry, 'isDeleted')) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_INVENTORY_ENTRY,
        `inventorySnapshot["${key}"].isDeleted must be a strict boolean`
      );
    }
    const isDeleted = readOwnDataProperty(
      rawEntry,
      'isDeleted',
      `inventorySnapshot["${key}"]`
    );
    if (typeof isDeleted !== 'boolean') {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_INVENTORY_ENTRY,
        `inventorySnapshot["${key}"].isDeleted must be a strict boolean`
      );
    }

    normalizedMap.set(key, {
      stockQuantity: normalizeZero(stockQuantity),
      isDeleted,
    });
  }

  return normalizedMap;
}

/**
 * Pure multi-line SKU demand aggregator (WP-GREEN-06B / UNR-06B-02).
 *
 * Rules:
 * - Requires a non-empty plain dense Array of closed 2-field objects `{ productId, quantity }`.
 * - Aggregates duplicate `productId` lines in first-occurrence order with per-SKU safe-integer
 *   overflow protection (no cross-SKU totalUnits sum).
 * - Never mutates inputs; returns deeply frozen output.
 */
function aggregateCheckoutSkuDemand(lines) {
  if (!isPlainArray(lines)) {
    throw createDomainError(
      CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_DEMAND_LINES,
      'lines must be a plain Array'
    );
  }

  assertNoForbiddenPrototypeKeysDeep(
    lines,
    CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_DEMAND_LINES
  );
  assertPlainArrayOwnProperties(lines, 'lines');

  if (lines.length === 0) {
    throw createDomainError(
      CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.EMPTY_DEMAND_LINES,
      'lines must contain at least one demand line'
    );
  }

  const demandByProductId = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    if (!hasOwn(lines, i)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_DEMAND_LINES,
        `lines[${i}] is a sparse array hole, which is not allowed`
      );
    }

    const rawLine = readOwnDataProperty(lines, String(i), 'lines');
    if (!isPlainObject(rawLine)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_DEMAND_LINE,
        `lines[${i}] must be a plain object`
      );
    }

    assertAllowedObjectKeys(rawLine, DEMAND_LINE_ALLOWED_KEYS, `lines[${i}]`);

    if (!hasOwn(rawLine, 'productId')) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_PRODUCT_ID,
        `lines[${i}].productId must be a non-empty string without leading or trailing whitespace`
      );
    }
    const productId = readOwnDataProperty(rawLine, 'productId', `lines[${i}]`);
    if (!isNonEmptyTrimmedString(productId)) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_PRODUCT_ID,
        `lines[${i}].productId must be a non-empty string without leading or trailing whitespace`
      );
    }

    if (!hasOwn(rawLine, 'quantity')) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_DEMAND_QUANTITY,
        `lines[${i}].quantity must be a positive safe integer`
      );
    }
    const quantity = readOwnDataProperty(rawLine, 'quantity', `lines[${i}]`);
    if (
      typeof quantity !== 'number' ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1
    ) {
      throw createDomainError(
        CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.INVALID_DEMAND_QUANTITY,
        `lines[${i}].quantity must be a positive safe integer`
      );
    }

    const existing = demandByProductId.get(productId);

    if (existing) {
      if (existing.totalDemand > MAX_SAFE_QUANTITY - quantity) {
        throw createDomainError(
          CHECKOUT_DEMAND_PRECHECK_ERROR_CODES.QUANTITY_OVERFLOW,
          `Aggregated totalDemand for productId "${productId}" exceeds Number.MAX_SAFE_INTEGER`
        );
      }
      existing.totalDemand += quantity;
      existing.sourceLineCount += 1;
    } else {
      demandByProductId.set(productId, {
        productId,
        totalDemand: quantity,
        sourceLineCount: 1,
      });
    }
  }

  const demands = [];
  for (const entry of demandByProductId.values()) {
    demands.push({
      productId: entry.productId,
      totalDemand: entry.totalDemand,
      sourceLineCount: entry.sourceLineCount,
    });
  }

  return deepFreeze({
    demands,
    totalDistinctSkus: demands.length,
    totalInputLines: lines.length,
  });
}

/**
 * Pure deterministic lock-order proposal planner (WP-GREEN-06B / UNR-06B-03 & UNR-06B-06).
 *
 * Rules:
 * - Reuses aggregateCheckoutSkuDemand(lines) internally.
 * - Sorts distinct SKUs using locale-independent binary comparator (`a < b ? -1 : a > b ? 1 : 0`).
 * - Advisory order proposal ONLY: does NOT guarantee deadlock prevention or DB transaction isolation.
 */
function planDeterministicSkuLockOrder(lines) {
  const aggregated = aggregateCheckoutSkuDemand(lines);

  const orderedDemands = aggregated.demands
    .map((entry) => ({
      productId: entry.productId,
      totalDemand: entry.totalDemand,
      sourceLineCount: entry.sourceLineCount,
    }))
    .sort((a, b) => compareProductId(a.productId, b.productId));

  const lockOrderProductIds = orderedDemands.map((entry) => entry.productId);

  return deepFreeze({
    lockOrderProductIds,
    orderedDemands,
    totalDistinctSkus: orderedDemands.length,
    lockOrderNotice: LOCK_ORDER_ADVISORY_DISCLAIMER,
  });
}

/**
 * Pure in-memory checkout stock & discontinued pre-check evaluator (WP-GREEN-06B / UNR-06B-04..06).
 *
 * Rules:
 * - Reuses demand aggregation and deterministic lock-order planning.
 * - Validates all own entries of `inventorySnapshot` (even unreferenced SKUs).
 * - Evaluates every distinct SKU in `lockOrderProductIds` order without short-circuiting on first blocker.
 * - Priority: DISCONTINUED (shortfallQuantity = 0) > MISSING_FROM_SNAPSHOT > OVERSELL_DETECTED > OK.
 * - Never reserves/deducts stock; `canProceedToTxVerification: true` authorizes only proceeding to
 *   authoritative DB transactional verification (`SELECT ... FOR UPDATE` + conditional `UPDATE`).
 */
function evaluateCheckoutStockPrecheck(lines, inventorySnapshot) {
  const plan = planDeterministicSkuLockOrder(lines);
  const snapshotMap = validateAndNormalizeInventorySnapshot(inventorySnapshot);

  const discontinuedProductIds = [];
  const missingSnapshotProductIds = [];
  const oversellProductIds = [];
  const skuEvaluations = [];

  for (const { productId, totalDemand } of plan.orderedDemands) {
    if (!snapshotMap.has(productId)) {
      missingSnapshotProductIds.push(productId);
      skuEvaluations.push({
        productId,
        totalDemand,
        snapshotPresent: false,
        isDeleted: null,
        snapshotStockQuantity: null,
        shortfallQuantity: null,
        status: SKU_PRECHECK_STATUSES.MISSING_FROM_SNAPSHOT,
      });
      continue;
    }

    const entry = snapshotMap.get(productId);

    if (entry.isDeleted === true) {
      discontinuedProductIds.push(productId);
      skuEvaluations.push({
        productId,
        totalDemand,
        snapshotPresent: true,
        isDeleted: true,
        snapshotStockQuantity: entry.stockQuantity,
        shortfallQuantity: 0,
        status: SKU_PRECHECK_STATUSES.DISCONTINUED,
      });
      continue;
    }

    if (totalDemand > entry.stockQuantity) {
      oversellProductIds.push(productId);
      skuEvaluations.push({
        productId,
        totalDemand,
        snapshotPresent: true,
        isDeleted: false,
        snapshotStockQuantity: entry.stockQuantity,
        shortfallQuantity: totalDemand - entry.stockQuantity,
        status: SKU_PRECHECK_STATUSES.OVERSELL_DETECTED,
      });
      continue;
    }

    skuEvaluations.push({
      productId,
      totalDemand,
      snapshotPresent: true,
      isDeleted: false,
      snapshotStockQuantity: entry.stockQuantity,
      shortfallQuantity: 0,
      status: SKU_PRECHECK_STATUSES.OK,
    });
  }

  const blockingReasonCodes = [];
  if (discontinuedProductIds.length > 0) {
    blockingReasonCodes.push(SKU_PRECHECK_STATUSES.DISCONTINUED);
  }
  if (missingSnapshotProductIds.length > 0) {
    blockingReasonCodes.push(SKU_PRECHECK_STATUSES.MISSING_FROM_SNAPSHOT);
  }
  if (oversellProductIds.length > 0) {
    blockingReasonCodes.push(SKU_PRECHECK_STATUSES.OVERSELL_DETECTED);
  }

  const canProceedToTxVerification = blockingReasonCodes.length === 0;
  const verdict = canProceedToTxVerification
    ? CHECKOUT_PRECHECK_VERDICTS.READY_FOR_TX_VERIFICATION
    : CHECKOUT_PRECHECK_VERDICTS.BLOCKED;

  return deepFreeze({
    canProceedToTxVerification,
    verdict,
    blockingReasonCodes,
    lockOrderProductIds: [...plan.lockOrderProductIds],
    discontinuedProductIds,
    missingSnapshotProductIds,
    oversellProductIds,
    skuEvaluations,
    lockOrderNotice: LOCK_ORDER_ADVISORY_DISCLAIMER,
    concurrencyNotice: STOCK_PRECHECK_CONCURRENCY_DISCLAIMER,
  });
}

module.exports = Object.freeze({
  MAX_SAFE_QUANTITY,
  SKU_PRECHECK_STATUSES,
  CHECKOUT_PRECHECK_VERDICTS,
  LOCK_ORDER_ADVISORY_DISCLAIMER,
  STOCK_PRECHECK_CONCURRENCY_DISCLAIMER,
  CHECKOUT_DEMAND_PRECHECK_ERROR_CODES,
  aggregateCheckoutSkuDemand,
  planDeterministicSkuLockOrder,
  evaluateCheckoutStockPrecheck,
});
