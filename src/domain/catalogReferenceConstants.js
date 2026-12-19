'use strict';

const { PRODUCT_TYPES_16 } = require('./validationAndSearch');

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

if (!Array.isArray(PRODUCT_TYPES_16) || PRODUCT_TYPES_16.length !== 16) {
  const err = new Error('FND-01 PRODUCT_TYPES_16 export is missing or incompatible');
  err.code = 'INVALID_FND01_PRODUCT_TYPES';
  throw err;
}

// Reused directly from accepted FND-01 single source of truth (immutable copy, zero FND-01 edits).
const CATALOG_PRODUCT_TYPES = Object.freeze([...PRODUCT_TYPES_16]);

// Locked per PO-accepted ODG-07 and frozen SRS FR-C8.2 / PRODUCT_NOTES §3 (UPPERCASE only).
const CATALOG_STYLES = Object.freeze([
  'SCANDINAVIAN',
  'MINIMALIST',
  'MODERN',
]);

// Locked per frozen SRS FR-C8.2 and PRODUCT_NOTES §3.
const CATALOG_CATEGORY_IDS = Object.freeze([
  'cat-01',
  'cat-02',
  'cat-03',
  'cat-04',
]);

// Pure structural Curated Combo definitions verbatim from frozen PRODUCT_NOTES_V1.1.md §3.
// Strictly excludes prices, amounts, discounts, savings, labels, slugs, dimensions, and unverified SKU mappings.
const CURATED_COMBO_DEFINITIONS = deepFreeze({
  'COMBO-01': {
    id: 'COMBO-01',
    categoryId: 'cat-01',
    style: 'SCANDINAVIAN',
    items: [
      { productId: 'p-01', quantity: 1 },
      { productId: 'p-03', quantity: 1 },
      { productId: 'p-17', quantity: 1 },
      { productId: 'p-18', quantity: 1 },
    ],
  },
  'COMBO-02': {
    id: 'COMBO-02',
    categoryId: 'cat-01',
    style: 'MINIMALIST',
    items: [
      { productId: 'p-02', quantity: 1 },
      { productId: 'p-04', quantity: 1 },
      { productId: 'p-05', quantity: 1 },
    ],
  },
  'COMBO-03': {
    id: 'COMBO-03',
    categoryId: 'cat-02',
    style: 'SCANDINAVIAN',
    items: [
      { productId: 'p-07', quantity: 1 },
      { productId: 'p-11', quantity: 1 },
      { productId: 'p-08', quantity: 2 },
    ],
  },
  'COMBO-04': {
    id: 'COMBO-04',
    categoryId: 'cat-02',
    style: 'MODERN',
    items: [
      { productId: 'p-09', quantity: 1 },
      { productId: 'p-10', quantity: 1 },
      { productId: 'p-20', quantity: 1 },
    ],
  },
  'COMBO-05': {
    id: 'COMBO-05',
    categoryId: 'cat-03',
    style: 'MODERN',
    items: [
      { productId: 'p-13', quantity: 1 },
      { productId: 'p-14', quantity: 4 },
      { productId: 'p-16', quantity: 1 },
    ],
  },
  'COMBO-06': {
    id: 'COMBO-06',
    categoryId: 'cat-04',
    style: 'SCANDINAVIAN',
    items: [
      { productId: 'p-17', quantity: 1 },
      { productId: 'p-18', quantity: 1 },
      { productId: 'p-19', quantity: 1 },
      { productId: 'p-20', quantity: 1 },
    ],
  },
});

const CATALOG_COMBO_IDS = Object.freeze(Object.keys(CURATED_COMBO_DEFINITIONS));

// Derived strictly from the 6 frozen Curated Combo definitions (17 verified product IDs).
// Excludes p-06, p-12, p-15 while ODG-06 Data Gate remains PENDING.
const curatedProductIdSet = new Set();
for (const comboId of CATALOG_COMBO_IDS) {
  for (const item of CURATED_COMBO_DEFINITIONS[comboId].items) {
    curatedProductIdSet.add(item.productId);
  }
}

const CURATED_COMBO_PRODUCT_IDS = Object.freeze(
  Array.from(curatedProductIdSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
);

module.exports = Object.freeze({
  CATALOG_PRODUCT_TYPES,
  CATALOG_STYLES,
  CATALOG_CATEGORY_IDS,
  CURATED_COMBO_PRODUCT_IDS,
  CATALOG_COMBO_IDS,
  CURATED_COMBO_DEFINITIONS,
});
