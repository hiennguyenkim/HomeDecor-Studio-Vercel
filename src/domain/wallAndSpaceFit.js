'use strict';

const ROOM_PRESETS_CM = Object.freeze({
  STUDIO: Object.freeze({ wallLengthCm: 350, roomDepthCm: 300 }),
  STANDARD_2BR: Object.freeze({ wallLengthCm: 420, roomDepthCm: 380 }),
  TOWNHOUSE: Object.freeze({ wallLengthCm: 500, roomDepthCm: 450 }),
});

const COFFEE_TABLE_CLEARANCE_CM = 45;

const ROOM_WIDTH_WARNING_BOUNDS_CM = Object.freeze({
  MIN_CM: 220,
  MAX_CM: 1200,
});

const WALL_FIT_LAYOUT_DISCLAIMER =
  'Công thức áp dụng cho cách kê sofa sát tường, bàn trà cách mặt sofa 45cm và lối đi phía sau bàn.';

const WALL_RATIO_STATUSES = Object.freeze({
  BELOW_50: 'BELOW_50',
  IDEAL: 'IDEAL',
  SLIGHTLY_TIGHT: 'SLIGHTLY_TIGHT',
  NOT_RECOMMENDED: 'NOT_RECOMMENDED',
});

const WALKWAY_STATUSES = Object.freeze({
  SPACIOUS: 'SPACIOUS',
  ADEQUATE: 'ADEQUATE',
  BLOCKED: 'BLOCKED',
});

const WALL_FIT_WARNING_CODES = Object.freeze({
  ROOM_WIDTH_BELOW_MIN_220CM: 'ROOM_WIDTH_BELOW_MIN_220CM',
  ROOM_WIDTH_ABOVE_MAX_1200CM: 'ROOM_WIDTH_ABOVE_MAX_1200CM',
});

const WALL_FIT_ERROR_CODES = Object.freeze({
  INVALID_WALL_FIT_INPUT: 'INVALID_WALL_FIT_INPUT',
  INVALID_DIMENSION_VALUE: 'INVALID_DIMENSION_VALUE',
  INVALID_ROOM_INPUT: 'INVALID_ROOM_INPUT',
  AMBIGUOUS_ROOM_INPUT: 'AMBIGUOUS_ROOM_INPUT',
  INVALID_ROOM_PRESET: 'INVALID_ROOM_PRESET',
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

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function assertPositiveFiniteNumber(value, fieldName) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw createDomainError(
      WALL_FIT_ERROR_CODES.INVALID_DIMENSION_VALUE,
      `${fieldName} must be a finite number greater than 0`
    );
  }
  return value;
}

function resolveRoomDimensions(room) {
  if (!isPlainObject(room)) {
    throw createDomainError(
      WALL_FIT_ERROR_CODES.INVALID_ROOM_INPUT,
      'room must be a non-null plain object'
    );
  }

  const hasPresetKey = hasOwn(room, 'preset');
  const hasWallKey = hasOwn(room, 'wallLengthCm');
  const hasDepthKey = hasOwn(room, 'roomDepthCm');
  const hasAnyCustomKey = hasWallKey || hasDepthKey;

  if (hasPresetKey && hasAnyCustomKey) {
    throw createDomainError(
      WALL_FIT_ERROR_CODES.AMBIGUOUS_ROOM_INPUT,
      'room cannot combine preset with custom wallLengthCm/roomDepthCm dimensions'
    );
  }

  if (hasPresetKey) {
    if (typeof room.preset !== 'string' || !hasOwn(ROOM_PRESETS_CM, room.preset)) {
      throw createDomainError(
        WALL_FIT_ERROR_CODES.INVALID_ROOM_PRESET,
        'room.preset must be one of STUDIO, STANDARD_2BR, or TOWNHOUSE'
      );
    }

    const presetDims = ROOM_PRESETS_CM[room.preset];
    return {
      source: 'PRESET',
      presetCode: room.preset,
      wallLengthCm: presetDims.wallLengthCm,
      roomDepthCm: presetDims.roomDepthCm,
    };
  }

  if (!hasAnyCustomKey) {
    throw createDomainError(
      WALL_FIT_ERROR_CODES.INVALID_ROOM_INPUT,
      'room must specify either preset or both wallLengthCm and roomDepthCm'
    );
  }

  const wallLengthCm = assertPositiveFiniteNumber(room.wallLengthCm, 'room.wallLengthCm');
  const roomDepthCm = assertPositiveFiniteNumber(room.roomDepthCm, 'room.roomDepthCm');

  return {
    source: 'CUSTOM',
    presetCode: null,
    wallLengthCm,
    roomDepthCm,
  };
}

function classifyWallRatio(wallRatioPercent) {
  if (wallRatioPercent < 50) {
    return WALL_RATIO_STATUSES.BELOW_50;
  }
  if (wallRatioPercent <= 75) {
    return WALL_RATIO_STATUSES.IDEAL;
  }
  if (wallRatioPercent <= 85) {
    return WALL_RATIO_STATUSES.SLIGHTLY_TIGHT;
  }
  return WALL_RATIO_STATUSES.NOT_RECOMMENDED;
}

function classifyWalkway(walkwayCm) {
  if (walkwayCm >= 90) {
    return WALKWAY_STATUSES.SPACIOUS;
  }
  if (walkwayCm >= 60) {
    return WALKWAY_STATUSES.ADEQUATE;
  }
  return WALKWAY_STATUSES.BLOCKED;
}

function collectRoomWidthWarnings(wallLengthCm) {
  const warnings = [];
  if (wallLengthCm < ROOM_WIDTH_WARNING_BOUNDS_CM.MIN_CM) {
    warnings.push({
      code: WALL_FIT_WARNING_CODES.ROOM_WIDTH_BELOW_MIN_220CM,
      field: 'wallLengthCm',
      valueCm: wallLengthCm,
    });
  } else if (wallLengthCm > ROOM_WIDTH_WARNING_BOUNDS_CM.MAX_CM) {
    warnings.push({
      code: WALL_FIT_WARNING_CODES.ROOM_WIDTH_ABOVE_MAX_1200CM,
      field: 'wallLengthCm',
      valueCm: wallLengthCm,
    });
  }
  return warnings;
}

/**
 * Evaluates Wall Ratio and Walkway clearance per SRS FR-C8.1 and KNOWN_LIMITATIONS R3.4.
 * Requires explicit productDepthCm (never implicitly maps products.width_cm).
 * Preserves negative walkway values and wall ratios > 100% without clamping.
 */
function evaluateWallAndSpaceFit(input) {
  if (!isPlainObject(input)) {
    throw createDomainError(
      WALL_FIT_ERROR_CODES.INVALID_WALL_FIT_INPUT,
      'input must be a non-null plain object'
    );
  }

  const productLengthCm = assertPositiveFiniteNumber(input.productLengthCm, 'productLengthCm');
  const productDepthCm = assertPositiveFiniteNumber(input.productDepthCm, 'productDepthCm');
  const resolvedRoom = resolveRoomDimensions(input.room);

  const wallRatioPercent = (productLengthCm / resolvedRoom.wallLengthCm) * 100;
  if (!Number.isFinite(wallRatioPercent)) {
    throw createDomainError(
      WALL_FIT_ERROR_CODES.NON_FINITE_COMPUTED_RESULT,
      'Computed wall ratio is not finite'
    );
  }

  const walkwayCm = resolvedRoom.roomDepthCm - productDepthCm - COFFEE_TABLE_CLEARANCE_CM;
  if (!Number.isFinite(walkwayCm)) {
    throw createDomainError(
      WALL_FIT_ERROR_CODES.NON_FINITE_COMPUTED_RESULT,
      'Computed walkway clearance is not finite'
    );
  }

  return {
    room: resolvedRoom,
    wallRatio: {
      percent: wallRatioPercent,
      status: classifyWallRatio(wallRatioPercent),
    },
    walkway: {
      clearanceCm: walkwayCm,
      coffeeTableOffsetCm: COFFEE_TABLE_CLEARANCE_CM,
      status: classifyWalkway(walkwayCm),
    },
    warnings: collectRoomWidthWarnings(resolvedRoom.wallLengthCm),
    disclaimer: WALL_FIT_LAYOUT_DISCLAIMER,
  };
}

module.exports = {
  ROOM_PRESETS_CM,
  COFFEE_TABLE_CLEARANCE_CM,
  ROOM_WIDTH_WARNING_BOUNDS_CM,
  WALL_FIT_LAYOUT_DISCLAIMER,
  WALL_RATIO_STATUSES,
  WALKWAY_STATUSES,
  WALL_FIT_WARNING_CODES,
  WALL_FIT_ERROR_CODES,
  evaluateWallAndSpaceFit,
};
