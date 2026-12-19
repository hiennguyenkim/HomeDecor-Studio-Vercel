'use strict';

const COMMERCIAL_CANVAS_FILTER_ERROR_CODES = Object.freeze({
  INVALID_CANVAS_ITEMS_INPUT: 'INVALID_CANVAS_ITEMS_INPUT',
  INVALID_CANVAS_ITEM: 'INVALID_CANVAS_ITEM',
  INVALID_PRESET_FLAG: 'INVALID_PRESET_FLAG',
});

function createDomainError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Pure domain filter that returns commercial canvas items eligible for purchase flow.
 *
 * Rules:
 * - Excludes an item strictly when own property `isPreset === true`.
 * - Retains items without an own `isPreset` property.
 * - Fails closed (`INVALID_PRESET_FLAG`) if own property `isPreset` is present and not a boolean.
 * - Never excludes by `price === 0` or display/product name.
 * - Returns a new array preserving original order and object identity without mutating inputs.
 */
function filterCommercialCanvasItems(items) {
  if (!Array.isArray(items)) {
    throw createDomainError(
      COMMERCIAL_CANVAS_FILTER_ERROR_CODES.INVALID_CANVAS_ITEMS_INPUT,
      'items must be an array'
    );
  }

  const commercialItems = [];

  for (let i = 0; i < items.length; i += 1) {
    if (!(i in items)) {
      throw createDomainError(
        COMMERCIAL_CANVAS_FILTER_ERROR_CODES.INVALID_CANVAS_ITEM,
        `items[${i}] must be a plain object (sparse array holes are not allowed)`
      );
    }

    const item = items[i];
    if (!isPlainObject(item)) {
      throw createDomainError(
        COMMERCIAL_CANVAS_FILTER_ERROR_CODES.INVALID_CANVAS_ITEM,
        `items[${i}] must be a plain object`
      );
    }

    if (hasOwn(item, 'isPreset')) {
      const presetFlag = item.isPreset;
      if (typeof presetFlag !== 'boolean') {
        throw createDomainError(
          COMMERCIAL_CANVAS_FILTER_ERROR_CODES.INVALID_PRESET_FLAG,
          `items[${i}].isPreset must be a boolean when present`
        );
      }
      if (presetFlag === true) {
        continue;
      }
    }

    commercialItems.push(item);
  }

  return commercialItems;
}

module.exports = {
  COMMERCIAL_CANVAS_FILTER_ERROR_CODES,
  filterCommercialCanvasItems,
};
