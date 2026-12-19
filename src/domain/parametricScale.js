'use strict';

const PARAMETRIC_SCALE_TOLERANCE_PERCENT = 15;

const ROOM_WIDTH_WARNING_BOUNDS_CM = Object.freeze({
  MIN_CM: 220,
  MAX_CM: 1200,
});

const PARAMETRIC_SCALE_WARNING_CODES = Object.freeze({
  ROOM_WIDTH_BELOW_MIN_220CM: 'ROOM_WIDTH_BELOW_MIN_220CM',
  ROOM_WIDTH_ABOVE_MAX_1200CM: 'ROOM_WIDTH_ABOVE_MAX_1200CM',
});

const PARAMETRIC_SCALE_ERROR_CODES = Object.freeze({
  INVALID_SCALE_INPUT: 'INVALID_SCALE_INPUT',
  INVALID_VIEWPORT_WIDTH: 'INVALID_VIEWPORT_WIDTH',
  INVALID_ROOM_WIDTH: 'INVALID_ROOM_WIDTH',
  NON_FINITE_COMPUTED_RESULT: 'NON_FINITE_COMPUTED_RESULT',
});

function createDomainError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertPositiveFiniteNumber(value, code, fieldName) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw createDomainError(code, `${fieldName} must be a finite number greater than 0`);
  }
  return value;
}

function collectRoomWidthWarnings(roomWidthCm) {
  const warnings = [];
  if (roomWidthCm < ROOM_WIDTH_WARNING_BOUNDS_CM.MIN_CM) {
    warnings.push({
      code: PARAMETRIC_SCALE_WARNING_CODES.ROOM_WIDTH_BELOW_MIN_220CM,
      field: 'roomWidthCm',
      valueCm: roomWidthCm,
    });
  } else if (roomWidthCm > ROOM_WIDTH_WARNING_BOUNDS_CM.MAX_CM) {
    warnings.push({
      code: PARAMETRIC_SCALE_WARNING_CODES.ROOM_WIDTH_ABOVE_MAX_1200CM,
      field: 'roomWidthCm',
      valueCm: roomWidthCm,
    });
  }
  return warnings;
}

/**
 * Calculates the Single Parametric Scale per EDR-104 (Scale Ratio = W_viewport / RoomWidth_cm).
 * tolerancePercent (15) is declarative accuracy metadata only and does not alter pxPerCm/cmPerPx.
 * Contains no 4-point Homography and no W/H > 1.8 logic.
 */
function calculateParametricScale(input) {
  if (!isPlainObject(input)) {
    throw createDomainError(
      PARAMETRIC_SCALE_ERROR_CODES.INVALID_SCALE_INPUT,
      'input must be a non-null plain object'
    );
  }

  const viewportWidthPx = assertPositiveFiniteNumber(
    input.viewportWidthPx,
    PARAMETRIC_SCALE_ERROR_CODES.INVALID_VIEWPORT_WIDTH,
    'viewportWidthPx'
  );
  const roomWidthCm = assertPositiveFiniteNumber(
    input.roomWidthCm,
    PARAMETRIC_SCALE_ERROR_CODES.INVALID_ROOM_WIDTH,
    'roomWidthCm'
  );

  const pxPerCm = viewportWidthPx / roomWidthCm;
  const cmPerPx = roomWidthCm / viewportWidthPx;

  if (!Number.isFinite(pxPerCm) || pxPerCm <= 0 || !Number.isFinite(cmPerPx) || cmPerPx <= 0) {
    throw createDomainError(
      PARAMETRIC_SCALE_ERROR_CODES.NON_FINITE_COMPUTED_RESULT,
      'Computed parametric scale ratio is not a positive finite number'
    );
  }

  return {
    viewportWidthPx,
    roomWidthCm,
    pxPerCm,
    cmPerPx,
    tolerancePercent: PARAMETRIC_SCALE_TOLERANCE_PERCENT,
    warnings: collectRoomWidthWarnings(roomWidthCm),
  };
}

module.exports = {
  PARAMETRIC_SCALE_TOLERANCE_PERCENT,
  ROOM_WIDTH_WARNING_BOUNDS_CM,
  PARAMETRIC_SCALE_WARNING_CODES,
  PARAMETRIC_SCALE_ERROR_CODES,
  calculateParametricScale,
};
