'use strict';

const {
  PARAMETRIC_SCALE_ERROR_CODES,
  calculateParametricScale,
} = require('./parametricScale');

const CANVAS_SCALE_LAYOUT_ERROR_CODES = Object.freeze({
  INVALID_SCALE_INPUT: PARAMETRIC_SCALE_ERROR_CODES.INVALID_SCALE_INPUT,
  INVALID_VIEWPORT_WIDTH: PARAMETRIC_SCALE_ERROR_CODES.INVALID_VIEWPORT_WIDTH,
  INVALID_ROOM_WIDTH: PARAMETRIC_SCALE_ERROR_CODES.INVALID_ROOM_WIDTH,
  INVALID_LAYOUT_INPUT: 'INVALID_LAYOUT_INPUT',
  INVALID_VIEWPORT_HEIGHT: 'INVALID_VIEWPORT_HEIGHT',
  INVALID_LAYOUT_ITEMS: 'INVALID_LAYOUT_ITEMS',
  INVALID_LAYOUT_ITEM: 'INVALID_LAYOUT_ITEM',
  INVALID_RELATIVE_COORDINATE: 'INVALID_RELATIVE_COORDINATE',
  INVALID_ITEM_DIMENSION: 'INVALID_ITEM_DIMENSION',
  NON_FINITE_COMPUTED_RESULT: PARAMETRIC_SCALE_ERROR_CODES.NON_FINITE_COMPUTED_RESULT,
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

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function assertPositiveFiniteNumber(value, code, fieldName) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw createDomainError(code, `${fieldName} must be a finite number greater than 0`);
  }
  return value;
}

function assertRelativeCoordinate(item, key, index) {
  if (!hasOwn(item, key)) {
    throw createDomainError(
      CANVAS_SCALE_LAYOUT_ERROR_CODES.INVALID_RELATIVE_COORDINATE,
      `items[${index}].${key} is required and must be a finite number in [0, 1]`
    );
  }
  const value = item[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw createDomainError(
      CANVAS_SCALE_LAYOUT_ERROR_CODES.INVALID_RELATIVE_COORDINATE,
      `items[${index}].${key} must be a finite number in [0, 1]`
    );
  }
  return normalizeZero(value);
}

function assertItemDimension(item, key, index) {
  if (!hasOwn(item, key)) {
    throw createDomainError(
      CANVAS_SCALE_LAYOUT_ERROR_CODES.INVALID_ITEM_DIMENSION,
      `items[${index}].${key} is required and must be a finite number greater than 0`
    );
  }
  return assertPositiveFiniteNumber(
    item[key],
    CANVAS_SCALE_LAYOUT_ERROR_CODES.INVALID_ITEM_DIMENSION,
    `items[${index}].${key}`
  );
}

/**
 * Pure 2.5D Canvas scale layout helper reusing WP-GREEN-01A calculateParametricScale().
 *
 * Contract (WP-GREEN-05B-1 / UNR-05B-01 & UNR-05B-02):
 * - Top-left origin with normalized relative coordinates xRatio, yRatio in [0, 1].
 * - Preserves xRatio, yRatio, and item order across room/viewport resizes without back-updating ratios.
 * - Uses only the 4 V1 layout fields (xRatio, yRatio, widthCm, heightCm); never outputs
 *   zIndex, rotationDeg, isPreset, presetObjectCode, or productId.
 * - Does not clamp display dimensions when an object exceeds the viewport.
 */
function computeCanvasScaledLayout(input) {
  if (!isPlainObject(input)) {
    throw createDomainError(
      CANVAS_SCALE_LAYOUT_ERROR_CODES.INVALID_LAYOUT_INPUT,
      'input must be a non-null plain object'
    );
  }

  const scale = calculateParametricScale({
    viewportWidthPx: input.viewportWidthPx,
    roomWidthCm: input.roomWidthCm,
  });

  const viewportHeightPx = assertPositiveFiniteNumber(
    input.viewportHeightPx,
    CANVAS_SCALE_LAYOUT_ERROR_CODES.INVALID_VIEWPORT_HEIGHT,
    'viewportHeightPx'
  );

  if (!Array.isArray(input.items)) {
    throw createDomainError(
      CANVAS_SCALE_LAYOUT_ERROR_CODES.INVALID_LAYOUT_ITEMS,
      'items must be an array'
    );
  }

  const scaledItems = [];

  for (let i = 0; i < input.items.length; i += 1) {
    if (!hasOwn(input.items, i)) {
      throw createDomainError(
        CANVAS_SCALE_LAYOUT_ERROR_CODES.INVALID_LAYOUT_ITEM,
        `items[${i}] must be a plain object (sparse array holes are not allowed)`
      );
    }

    const rawItem = input.items[i];
    if (!isPlainObject(rawItem)) {
      throw createDomainError(
        CANVAS_SCALE_LAYOUT_ERROR_CODES.INVALID_LAYOUT_ITEM,
        `items[${i}] must be a plain object`
      );
    }

    const xRatio = assertRelativeCoordinate(rawItem, 'xRatio', i);
    const yRatio = assertRelativeCoordinate(rawItem, 'yRatio', i);
    const widthCm = assertItemDimension(rawItem, 'widthCm', i);
    const heightCm = assertItemDimension(rawItem, 'heightCm', i);

    const xPx = normalizeZero(xRatio * scale.viewportWidthPx);
    const yPx = normalizeZero(yRatio * viewportHeightPx);
    const displayWidthPx = widthCm * scale.pxPerCm;
    const displayHeightPx = heightCm * scale.pxPerCm;

    if (
      !Number.isFinite(xPx) ||
      !Number.isFinite(yPx) ||
      !Number.isFinite(displayWidthPx) ||
      displayWidthPx <= 0 ||
      !Number.isFinite(displayHeightPx) ||
      displayHeightPx <= 0
    ) {
      throw createDomainError(
        CANVAS_SCALE_LAYOUT_ERROR_CODES.NON_FINITE_COMPUTED_RESULT,
        `Computed layout values for items[${i}] are not valid finite numbers`
      );
    }

    scaledItems.push({
      index: i,
      xRatio,
      yRatio,
      xPx,
      yPx,
      widthCm,
      heightCm,
      displayWidthPx,
      displayHeightPx,
    });
  }

  return {
    scale,
    viewport: {
      widthPx: scale.viewportWidthPx,
      heightPx: viewportHeightPx,
    },
    items: scaledItems,
  };
}

module.exports = {
  CANVAS_SCALE_LAYOUT_ERROR_CODES,
  computeCanvasScaledLayout,
};
