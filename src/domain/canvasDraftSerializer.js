'use strict';

const CANVAS_DRAFT_SCHEMA_VERSION = 1;
const CANVAS_DRAFT_SCHEMA_VERSION_V2 = 2;
const SUPPORTED_DRAFT_SCHEMA_VERSIONS = Object.freeze([
  CANVAS_DRAFT_SCHEMA_VERSION,
  CANVAS_DRAFT_SCHEMA_VERSION_V2,
]);

const CANVAS_ROOM_PRESET_IDS = Object.freeze([
  'LIVING_ROOM',
  'BEDROOM',
  'STUDIO',
]);

const CANVAS_PRESET_OBJECT_CODES = Object.freeze([
  'TV_55',
  'WINDOW',
  'DOOR',
  'PLANT',
]);

const MAX_DRAFT_ITEMS = 100;
const MAX_DRAFT_JSON_BYTES = 65536;
const COMMERCIAL_PRODUCT_ID_REGEX = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const CANVAS_DRAFT_ERROR_CODES = Object.freeze({
  INVALID_DRAFT_INPUT: 'INVALID_DRAFT_INPUT',
  INVALID_DRAFT_JSON: 'INVALID_DRAFT_JSON',
  DRAFT_PAYLOAD_TOO_LARGE: 'DRAFT_PAYLOAD_TOO_LARGE',
  UNSUPPORTED_DRAFT_SCHEMA_VERSION: 'UNSUPPORTED_DRAFT_SCHEMA_VERSION',
  INVALID_ROOM_PRESET_ID: 'INVALID_ROOM_PRESET_ID',
  INVALID_ROOM_WIDTH_CM: 'INVALID_ROOM_WIDTH_CM',
  INVALID_DRAFT_ITEMS: 'INVALID_DRAFT_ITEMS',
  INVALID_DRAFT_ITEM: 'INVALID_DRAFT_ITEM',
  FORBIDDEN_PROTOTYPE_KEY: 'FORBIDDEN_PROTOTYPE_KEY',
  FORBIDDEN_UPLOAD_OR_IMAGE_DATA: 'FORBIDDEN_UPLOAD_OR_IMAGE_DATA',
  FORBIDDEN_PII_OR_SESSION_FIELD: 'FORBIDDEN_PII_OR_SESSION_FIELD',
  UNKNOWN_DRAFT_FIELD: 'UNKNOWN_DRAFT_FIELD',
  INVALID_PRESET_FLAG: 'INVALID_PRESET_FLAG',
  INVALID_PRESET_OBJECT_CODE: 'INVALID_PRESET_OBJECT_CODE',
  INVALID_COMMERCIAL_PRODUCT_ID: 'INVALID_COMMERCIAL_PRODUCT_ID',
  INVALID_RELATIVE_COORDINATE: 'INVALID_RELATIVE_COORDINATE',
  INVALID_ITEM_DIMENSION: 'INVALID_ITEM_DIMENSION',
  INVALID_ROTATION_DEG: 'INVALID_ROTATION_DEG',
  INVALID_Z_INDEX: 'INVALID_Z_INDEX',
});

const ROOM_PRESET_ID_SET = new Set(CANVAS_ROOM_PRESET_IDS);
const PRESET_OBJECT_CODE_SET = new Set(CANVAS_PRESET_OBJECT_CODES);

const ROOT_ALLOWED_KEYS = new Set([
  'schemaVersion',
  'roomPresetId',
  'roomWidthCm',
  'items',
]);

const PRESET_ITEM_ALLOWED_KEYS = new Set([
  'isPreset',
  'presetObjectCode',
  'xRatio',
  'yRatio',
  'widthCm',
  'heightCm',
]);

const COMMERCIAL_ITEM_ALLOWED_KEYS = new Set([
  'isPreset',
  'productId',
  'xRatio',
  'yRatio',
  'widthCm',
  'heightCm',
]);

const PRESET_ITEM_V2_ALLOWED_KEYS = new Set([
  ...PRESET_ITEM_ALLOWED_KEYS,
  'rotationDeg',
  'zIndex',
]);

const COMMERCIAL_ITEM_V2_ALLOWED_KEYS = new Set([
  ...COMMERCIAL_ITEM_ALLOWED_KEYS,
  'rotationDeg',
  'zIndex',
]);

const PROTOTYPE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const FORBIDDEN_UPLOAD_IMAGE_KEYS = new Set([
  'uploadedroomid',
  'uploaded_room_id',
  'uploadedroom',
  'uploaded_room',
  'uploadedrooms',
  'uploaded_rooms',
  'filepath',
  'file_path',
  'filename',
  'file_name',
  'originalfilename',
  'original_filename',
  'roomimage',
  'room_image',
  'roomimageurl',
  'room_image_url',
  'backgroundimage',
  'background_image',
  'backgroundurl',
  'background_url',
  'backdropurl',
  'backdrop_url',
  'image',
  'imageurl',
  'image_url',
  'imagesrc',
  'image_src',
  'img',
  'imgurl',
  'img_url',
  'photo',
  'photourl',
  'photo_url',
  'src',
  'url',
  'uri',
  'asseturl',
  'asset_url',
  'assetpath',
  'asset_path',
  'dataurl',
  'data_url',
  'datauri',
  'data_uri',
  'base64',
  'blob',
  'bloburl',
  'blob_url',
  'thumbnail',
  'thumbnailurl',
  'thumbnail_url',
  'previewrender',
  'preview_render',
  'previewurl',
  'preview_url',
  'previewimage',
  'preview_image',
  'roompreview',
  'room_preview',
  'roompreviewid',
  'room_preview_id',
  'storagepath',
  'storage_path',
  'temproom',
  'temp_room',
]);

const FORBIDDEN_PII_SESSION_DB_MONEY_KEYS = new Set([
  'userid',
  'user_id',
  'guesttoken',
  'guest_token',
  'sessionid',
  'session_id',
  'sessiontoken',
  'session_token',
  'token',
  'accesstoken',
  'access_token',
  'orderaccesstoken',
  'order_access_token',
  'csrftoken',
  'csrf_token',
  'cookie',
  'auth',
  'password',
  'lockseq',
  'lock_seq',
  'email',
  'phone',
  'phonenumber',
  'phone_number',
  'recipientphone',
  'recipient_phone',
  'recipientname',
  'recipient_name',
  'fullname',
  'full_name',
  'customername',
  'customer_name',
  'address',
  'shippingaddress',
  'shipping_address',
  'province',
  'ip',
  'ipaddress',
  'ip_address',
  'useragent',
  'user_agent',
  'pii',
  'saveddesignid',
  'saved_design_id',
  'saveddesign',
  'saved_design',
  'saveddesigns',
  'saved_designs',
  'consentid',
  'consent_id',
  'orderid',
  'order_id',
  'cartid',
  'cart_id',
  'cartitemid',
  'cart_item_id',
  'comboinstanceid',
  'combo_instance_id',
  'combogroupid',
  'combo_group_id',
  'price',
  'unitprice',
  'unit_price',
  'unitpricesnapshot',
  'unit_price_snapshot',
  'originalprice',
  'original_price',
  'amount',
  'subtotal',
  'subtotalamount',
  'subtotal_amount',
  'discount',
  'discountamount',
  'discount_amount',
  'discountallocated',
  'discount_allocated',
  'finalamount',
  'final_amount',
  'finallinetotal',
  'final_line_total',
  'totalprice',
  'total_price',
  'comboamount',
  'combo_amount',
  'originaltotalamount',
  'original_total_amount',
  'savings',
  'vnd',
  'cents',
]);

const FORBIDDEN_UPLOAD_IMAGE_VALUE_PATTERNS = [
  /^\s*data:/i,
  /;base64,/i,
  /^\s*blob:/i,
  /^\s*(https?|ftp|file):\/\//i,
  /(\/storage\/|\/api\/rooms\/|temp_rooms|\/public\/images\/)/i,
  /([a-zA-Z]:\\|\\\\|\.\.[/\\])/,
  /\.(png|jpe?g|webp|gif|svg|bmp|heic|glb|gltf)(\?.*)?$/i,
];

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

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function containsForbiddenImageOrUriValue(value) {
  if (typeof value !== 'string') {
    return false;
  }
  for (const pattern of FORBIDDEN_UPLOAD_IMAGE_VALUE_PATTERNS) {
    if (pattern.test(value)) {
      return true;
    }
  }
  return false;
}

function assertNoForbiddenPrototypeKeysDeep(node, ancestors = new Set()) {
  if (node === null || typeof node !== 'object') {
    return;
  }

  if (ancestors.has(node)) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_DRAFT_INPUT,
      'Circular reference detected in canvas draft'
    );
  }

  ancestors.add(node);
  try {
    for (const key of Object.getOwnPropertyNames(node)) {
      if (PROTOTYPE_KEYS.has(key)) {
        throw createDomainError(
          CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
          `Forbidden prototype-related key "${key}" is not allowed in canvas draft`
        );
      }
      assertNoForbiddenPrototypeKeysDeep(node[key], ancestors);
    }

    for (const sym of Object.getOwnPropertySymbols(node)) {
      assertNoForbiddenPrototypeKeysDeep(node[sym], ancestors);
    }
  } finally {
    ancestors.delete(node);
  }
}

function scanSymbolKeys(obj, contextLabel) {
  for (const sym of Object.getOwnPropertySymbols(obj)) {
    const value = obj[sym];
    if (containsForbiddenImageOrUriValue(value)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_UPLOAD_OR_IMAGE_DATA,
        `${contextLabel}[${String(sym)}] contains forbidden upload, URI, base64, or asset path value`
      );
    }
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.UNKNOWN_DRAFT_FIELD,
      `${contextLabel} contains unknown Symbol key "${String(sym)}" outside the frozen draft schema`
    );
  }
}

function scanObjectKeysForSecurity(obj, contextLabel) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (PROTOTYPE_KEYS.has(key)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
        `${contextLabel} contains forbidden prototype-related key "${key}"`
      );
    }

    const normalizedKey = key.toLowerCase();
    if (FORBIDDEN_UPLOAD_IMAGE_KEYS.has(normalizedKey)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_UPLOAD_OR_IMAGE_DATA,
        `${contextLabel} contains forbidden upload/image field "${key}"`
      );
    }

    if (FORBIDDEN_PII_SESSION_DB_MONEY_KEYS.has(normalizedKey)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_PII_OR_SESSION_FIELD,
        `${contextLabel} contains forbidden PII/session/DB/money field "${key}"`
      );
    }

    const value = obj[key];
    if (containsForbiddenImageOrUriValue(value)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_UPLOAD_OR_IMAGE_DATA,
        `${contextLabel}.${key} contains forbidden upload, URI, base64, or asset path value`
      );
    }
  }

  scanSymbolKeys(obj, contextLabel);
}

function scanArrayOwnProperties(arr, contextLabel) {
  for (const key of Object.getOwnPropertyNames(arr)) {
    if (key === 'length' || isCanonicalArrayIndexKey(key, arr.length)) {
      continue;
    }

    if (PROTOTYPE_KEYS.has(key)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_PROTOTYPE_KEY,
        `${contextLabel} contains forbidden prototype-related key "${key}"`
      );
    }

    const normalizedKey = key.toLowerCase();
    if (FORBIDDEN_UPLOAD_IMAGE_KEYS.has(normalizedKey)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_UPLOAD_OR_IMAGE_DATA,
        `${contextLabel} contains forbidden upload/image field "${key}"`
      );
    }

    if (FORBIDDEN_PII_SESSION_DB_MONEY_KEYS.has(normalizedKey)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_PII_OR_SESSION_FIELD,
        `${contextLabel} contains forbidden PII/session/DB/money field "${key}"`
      );
    }

    const value = arr[key];
    if (containsForbiddenImageOrUriValue(value)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_UPLOAD_OR_IMAGE_DATA,
        `${contextLabel}.${key} contains forbidden upload, URI, base64, or asset path value`
      );
    }

    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.UNKNOWN_DRAFT_FIELD,
      `${contextLabel} contains custom non-index property "${key}" outside the frozen draft schema`
    );
  }

  scanSymbolKeys(arr, contextLabel);
}

function assertAllowedKeysOnly(obj, allowedKeys, contextLabel) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowedKeys.has(key)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.UNKNOWN_DRAFT_FIELD,
        `${contextLabel} contains unknown field "${key}" outside the frozen draft schema`
      );
    }
  }
}

function assertRelativeCoordinate(item, key, index) {
  if (!hasOwn(item, key)) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_RELATIVE_COORDINATE,
      `items[${index}].${key} is required and must be a finite number in [0, 1]`
    );
  }
  const value = item[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_RELATIVE_COORDINATE,
      `items[${index}].${key} must be a finite number in [0, 1]`
    );
  }
  return normalizeZero(value);
}

function assertItemDimension(item, key, index) {
  if (!hasOwn(item, key)) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_ITEM_DIMENSION,
      `items[${index}].${key} is required and must be a finite number greater than 0`
    );
  }
  const value = item[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_ITEM_DIMENSION,
      `items[${index}].${key} must be a finite number greater than 0`
    );
  }
  return value;
}

function assertRotationDeg(item, index) {
  if (!hasOwn(item, 'rotationDeg')) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_ROTATION_DEG,
      `items[${index}].rotationDeg is required in schemaVersion 2`
    );
  }
  const value = item.rotationDeg;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 360) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_ROTATION_DEG,
      `items[${index}].rotationDeg must be a finite number in [0, 360)`
    );
  }
  const scaled = value * 100;
  const roundedScaled = Math.round(scaled);
  if (Math.abs(scaled - roundedScaled) > 1e-6) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_ROTATION_DEG,
      `items[${index}].rotationDeg must have at most 2 decimal places`
    );
  }
  const normalized = roundedScaled / 100;
  if (normalized < 0 || normalized >= 360) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_ROTATION_DEG,
      `items[${index}].rotationDeg must be in [0, 360)`
    );
  }
  return normalizeZero(normalized);
}

function assertZIndex(item, index) {
  if (!hasOwn(item, 'zIndex')) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_Z_INDEX,
      `items[${index}].zIndex is required in schemaVersion 2`
    );
  }
  const value = item.zIndex;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= MAX_DRAFT_ITEMS) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_Z_INDEX,
      `items[${index}].zIndex must be an integer in [0, ${MAX_DRAFT_ITEMS - 1}]`
    );
  }
  return normalizeZero(value);
}

function validateAndNormalizeDraftItem(rawItem, index, schemaVersion) {
  if (!isPlainObject(rawItem)) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_DRAFT_ITEM,
      `items[${index}] must be a plain object`
    );
  }

  scanObjectKeysForSecurity(rawItem, `items[${index}]`);

  if (!hasOwn(rawItem, 'isPreset') || typeof rawItem.isPreset !== 'boolean') {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_PRESET_FLAG,
      `items[${index}].isPreset must be a strict boolean`
    );
  }

  const isPreset = rawItem.isPreset;
  const isV2 = schemaVersion === CANVAS_DRAFT_SCHEMA_VERSION_V2;

  if (isPreset === true) {
    assertAllowedKeysOnly(
      rawItem,
      isV2 ? PRESET_ITEM_V2_ALLOWED_KEYS : PRESET_ITEM_ALLOWED_KEYS,
      `items[${index}]`
    );

    if (!hasOwn(rawItem, 'presetObjectCode') || typeof rawItem.presetObjectCode !== 'string' || !PRESET_OBJECT_CODE_SET.has(rawItem.presetObjectCode)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.INVALID_PRESET_OBJECT_CODE,
        `items[${index}].presetObjectCode must be one of ${CANVAS_PRESET_OBJECT_CODES.join(', ')}`
      );
    }

    const xRatio = assertRelativeCoordinate(rawItem, 'xRatio', index);
    const yRatio = assertRelativeCoordinate(rawItem, 'yRatio', index);
    const widthCm = assertItemDimension(rawItem, 'widthCm', index);
    const heightCm = assertItemDimension(rawItem, 'heightCm', index);

    if (isV2) {
      return {
        isPreset: true,
        presetObjectCode: rawItem.presetObjectCode,
        xRatio,
        yRatio,
        widthCm,
        heightCm,
        rotationDeg: assertRotationDeg(rawItem, index),
        zIndex: assertZIndex(rawItem, index),
      };
    }

    return {
      isPreset: true,
      presetObjectCode: rawItem.presetObjectCode,
      xRatio,
      yRatio,
      widthCm,
      heightCm,
    };
  }

  assertAllowedKeysOnly(
    rawItem,
    isV2 ? COMMERCIAL_ITEM_V2_ALLOWED_KEYS : COMMERCIAL_ITEM_ALLOWED_KEYS,
    `items[${index}]`
  );

  if (
    !hasOwn(rawItem, 'productId') ||
    typeof rawItem.productId !== 'string' ||
    !COMMERCIAL_PRODUCT_ID_REGEX.test(rawItem.productId)
  ) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_COMMERCIAL_PRODUCT_ID,
      `items[${index}].productId must match ASCII identifier syntax /^[A-Za-z][A-Za-z0-9_-]{0,63}$/`
    );
  }

  const xRatio = assertRelativeCoordinate(rawItem, 'xRatio', index);
  const yRatio = assertRelativeCoordinate(rawItem, 'yRatio', index);
  const widthCm = assertItemDimension(rawItem, 'widthCm', index);
  const heightCm = assertItemDimension(rawItem, 'heightCm', index);

  if (isV2) {
    return {
      isPreset: false,
      productId: rawItem.productId,
      xRatio,
      yRatio,
      widthCm,
      heightCm,
      rotationDeg: assertRotationDeg(rawItem, index),
      zIndex: assertZIndex(rawItem, index),
    };
  }

  return {
    isPreset: false,
    productId: rawItem.productId,
    xRatio,
    yRatio,
    widthCm,
    heightCm,
  };
}

/**
 * Validates and returns a normalized canonical plain-object copy of a preset-only Canvas draft.
 *
 * Contract (WP-GREEN-05B-2 / UNR-05B-02..05):
 * - Schema minimization only (not a general DLP system; does not replace Legal/G1/G2 review).
 * - Strictly preset-only room backgrounds (LIVING_ROOM, BEDROOM, STUDIO) + explicit roomWidthCm > 0.
 * - Rejects upload/image/URI/base64/PII/session/DB/money fields, prototype keys, and unknown fields fail-closed.
 * - Syntax-validates commercial productId without DB or catalog existence checks.
 * - Never accesses window, localStorage, Fabric.js, or database.
 */
function validateCanvasDraft(draft) {
  if (!isPlainObject(draft)) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_DRAFT_INPUT,
      'draft must be a non-null plain object'
    );
  }

  assertNoForbiddenPrototypeKeysDeep(draft);
  scanObjectKeysForSecurity(draft, 'draft');
  assertAllowedKeysOnly(draft, ROOT_ALLOWED_KEYS, 'draft');

  if (
    !hasOwn(draft, 'schemaVersion') ||
    !SUPPORTED_DRAFT_SCHEMA_VERSIONS.includes(draft.schemaVersion)
  ) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.UNSUPPORTED_DRAFT_SCHEMA_VERSION,
      `draft.schemaVersion must be one of ${SUPPORTED_DRAFT_SCHEMA_VERSIONS.join(', ')}`
    );
  }

  const schemaVersion = draft.schemaVersion;

  if (
    !hasOwn(draft, 'roomPresetId') ||
    typeof draft.roomPresetId !== 'string' ||
    !ROOM_PRESET_ID_SET.has(draft.roomPresetId)
  ) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_ROOM_PRESET_ID,
      `draft.roomPresetId must be one of ${CANVAS_ROOM_PRESET_IDS.join(', ')}`
    );
  }

  if (
    !hasOwn(draft, 'roomWidthCm') ||
    typeof draft.roomWidthCm !== 'number' ||
    !Number.isFinite(draft.roomWidthCm) ||
    draft.roomWidthCm <= 0
  ) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_ROOM_WIDTH_CM,
      'draft.roomWidthCm must be a finite number greater than 0'
    );
  }

  if (!hasOwn(draft, 'items') || !isPlainArray(draft.items)) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_DRAFT_ITEMS,
      'draft.items must be a plain Array'
    );
  }

  scanArrayOwnProperties(draft.items, 'draft.items');

  if (draft.items.length > MAX_DRAFT_ITEMS) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.DRAFT_PAYLOAD_TOO_LARGE,
      `draft.items exceeds maximum allowed count of ${MAX_DRAFT_ITEMS}`
    );
  }

  const normalizedItems = [];
  for (let i = 0; i < draft.items.length; i += 1) {
    if (!hasOwn(draft.items, i)) {
      throw createDomainError(
        CANVAS_DRAFT_ERROR_CODES.INVALID_DRAFT_ITEM,
        `items[${i}] must be a plain object (sparse array holes are not allowed)`
      );
    }
    normalizedItems.push(validateAndNormalizeDraftItem(draft.items[i], i, schemaVersion));
  }

  if (schemaVersion === CANVAS_DRAFT_SCHEMA_VERSION_V2) {
    const zSet = new Set();
    for (let i = 0; i < normalizedItems.length; i += 1) {
      const z = normalizedItems[i].zIndex;
      if (zSet.has(z)) {
        throw createDomainError(
          CANVAS_DRAFT_ERROR_CODES.INVALID_Z_INDEX,
          `Duplicate zIndex ${z} detected in schemaVersion 2 draft`
        );
      }
      zSet.add(z);
    }
    for (let expected = 0; expected < normalizedItems.length; expected += 1) {
      if (!zSet.has(expected)) {
        throw createDomainError(
          CANVAS_DRAFT_ERROR_CODES.INVALID_Z_INDEX,
          `schemaVersion 2 draft zIndex values must form contiguous sequence 0..${normalizedItems.length - 1}`
        );
      }
    }
    normalizedItems.sort((a, b) => a.zIndex - b.zIndex);
  }

  return {
    schemaVersion,
    roomPresetId: draft.roomPresetId,
    roomWidthCm: draft.roomWidthCm,
    items: normalizedItems,
  };
}

/**
 * Validates and serializes a preset-only Canvas draft into deterministic canonical JSON.
 * Enforces MAX_DRAFT_JSON_BYTES using exact UTF-8 byte length.
 */
function serializeCanvasDraft(draft) {
  const normalized = validateCanvasDraft(draft);
  const canonicalJson = JSON.stringify(normalized);
  const byteLength = Buffer.byteLength(canonicalJson, 'utf8');

  if (byteLength > MAX_DRAFT_JSON_BYTES) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.DRAFT_PAYLOAD_TOO_LARGE,
      `Serialized draft exceeds ${MAX_DRAFT_JSON_BYTES} UTF-8 bytes (${byteLength} bytes)`
    );
  }

  return canonicalJson;
}

/**
 * Validates raw JSON string (UTF-8 byte ceiling, syntax, prototype keys, and frozen draft schema)
 * and returns a normalized canonical plain-object draft.
 */
function deserializeCanvasDraft(rawJson) {
  if (typeof rawJson !== 'string' || rawJson.length === 0) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_DRAFT_JSON,
      'rawJson must be a non-empty string'
    );
  }

  const byteLength = Buffer.byteLength(rawJson, 'utf8');
  if (byteLength > MAX_DRAFT_JSON_BYTES) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.DRAFT_PAYLOAD_TOO_LARGE,
      `Raw draft JSON exceeds ${MAX_DRAFT_JSON_BYTES} UTF-8 bytes (${byteLength} bytes)`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_DRAFT_JSON,
      'rawJson is not valid JSON'
    );
  }

  assertNoForbiddenPrototypeKeysDeep(parsed);

  if (!isPlainObject(parsed)) {
    throw createDomainError(
      CANVAS_DRAFT_ERROR_CODES.INVALID_DRAFT_INPUT,
      'Parsed draft JSON root must be a plain object'
    );
  }

  return validateCanvasDraft(parsed);
}

module.exports = {
  CANVAS_DRAFT_SCHEMA_VERSION,
  CANVAS_DRAFT_SCHEMA_VERSION_V2,
  SUPPORTED_DRAFT_SCHEMA_VERSIONS,
  CANVAS_ROOM_PRESET_IDS,
  CANVAS_PRESET_OBJECT_CODES,
  MAX_DRAFT_ITEMS,
  MAX_DRAFT_JSON_BYTES,
  COMMERCIAL_PRODUCT_ID_REGEX,
  CANVAS_DRAFT_ERROR_CODES,
  validateCanvasDraft,
  serializeCanvasDraft,
  deserializeCanvasDraft,
};
