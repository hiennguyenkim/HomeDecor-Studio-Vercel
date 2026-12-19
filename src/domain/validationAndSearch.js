'use strict';

/**
 * Pure Search Normalization, SQL LIKE Escaping, 16 Product Types & VN Shipping Input Validation.
 * References: EDR-106, SRS FR-C1.1/C1.2/C4.3, PRE_IMPLEMENT_RULES Rule 6, Checklist D07-D09.
 */

const PRODUCT_TYPES_16 = Object.freeze([
  'sofa',
  'coffee_table',
  'tv_shelf',
  'chair',
  'bed',
  'nightstand',
  'wardrobe',
  'vanity',
  'mattress',
  'dining_table',
  'kitchen_shelf',
  'wine_cabinet',
  'rug',
  'lamp',
  'plant',
  'mirror',
]);

const PRODUCT_TYPE_SET = new Set(PRODUCT_TYPES_16);
const VN_PHONE_REGEX = /^(0[35789])[0-9]{8}$/;

function createValidationError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Checks whether a productType belongs to the 16 canonical types defined in EDR-106.
 *
 * @param {string} productType
 * @returns {boolean}
 */
function isValidProductType(productType) {
  return typeof productType === 'string' && PRODUCT_TYPE_SET.has(productType);
}

/**
 * Normalizes Vietnamese text into diacritic-free lowercase tokens for `search_text` lookup.
 *
 * @param {string} input
 * @returns {string}
 */
function normalizeSearchText(input) {
  if (typeof input !== 'string') {
    throw createValidationError('INVALID_SEARCH_INPUT', 'Search input must be a string');
  }

  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Escapes SQL LIKE wildcards (`\`, `%`, `_`) so user input is treated as a literal substring
 * when used with `LIKE ? ESCAPE '\\'`.
 *
 * @param {string} keyword
 * @param {string} [escapeChar='\\']
 * @returns {string}
 */
function escapeSqlLikePattern(keyword, escapeChar = '\\') {
  if (typeof keyword !== 'string') {
    throw createValidationError('INVALID_SEARCH_INPUT', 'LIKE keyword must be a string');
  }
  if (typeof escapeChar !== 'string' || escapeChar.length !== 1) {
    throw createValidationError('INVALID_ESCAPE_CHAR', 'escapeChar must be a single character');
  }

  let out = '';
  for (const ch of keyword) {
    if (ch === escapeChar || ch === '%' || ch === '_') {
      out += escapeChar + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Produces both normalized search text and safely escaped SQL LIKE pattern (`%keyword%`).
 *
 * @param {string} rawQuery
 * @returns {{ normalizedKeyword: string, escapedLikePattern: string }}
 */
function buildNormalizedLikeQuery(rawQuery) {
  const normalizedKeyword = normalizeSearchText(rawQuery);
  if (normalizedKeyword.length === 0) {
    throw createValidationError('EMPTY_SEARCH_QUERY', 'Search query must contain at least 1 non-whitespace character');
  }

  const escaped = escapeSqlLikePattern(normalizedKeyword, '\\');
  return Object.freeze({
    normalizedKeyword,
    escapedLikePattern: `%${escaped}%`,
  });
}

/**
 * Validates a Vietnamese 10-digit mobile phone number per PRE_IMPLEMENT_RULES Rule 6.
 * Rejects +84 prefix, spaces/dashes, 11-digit legacy numbers, and 02 landline numbers.
 *
 * @param {string} phone
 * @returns {{ valid: boolean, normalized: string|null, errorCode: string|null }}
 */
function validateVietnamPhone(phone) {
  if (typeof phone !== 'string' || !VN_PHONE_REGEX.test(phone)) {
    return Object.freeze({
      valid: false,
      normalized: null,
      errorCode: 'INVALID_VN_PHONE',
    });
  }

  return Object.freeze({
    valid: true,
    normalized: phone,
    errorCode: null,
  });
}

/**
 * Validates shipping fields prior to order creation (FR-D-01, Checklist D07-D09).
 *
 * @param {{ recipientName: string, phone: string, address: string, province: string }} params
 * @returns {{ valid: true, recipientName: string, phone: string, address: string, province: string }}
 */
function validateShippingInput({ recipientName, phone, address, province }) {
  if (typeof recipientName !== 'string' || recipientName.trim().length < 2) {
    throw createValidationError('INVALID_RECIPIENT_NAME', 'Recipient name must be at least 2 characters');
  }

  const phoneCheck = validateVietnamPhone(phone);
  if (!phoneCheck.valid) {
    throw createValidationError(
      'INVALID_VN_PHONE',
      'Phone number must be a valid 10-digit Vietnam mobile number starting with 03/05/07/08/09'
    );
  }

  if (typeof address !== 'string' || address.trim().length < 10) {
    throw createValidationError('ADDRESS_TOO_SHORT', 'Shipping address must be at least 10 characters');
  }

  if (typeof province !== 'string' || province.trim().length === 0) {
    throw createValidationError('PROVINCE_REQUIRED', 'Province/City is required');
  }

  return Object.freeze({
    valid: true,
    recipientName: recipientName.trim(),
    phone: phoneCheck.normalized,
    address: address.trim(),
    province: province.trim(),
  });
}

module.exports = {
  PRODUCT_TYPES_16,
  VN_PHONE_REGEX,
  isValidProductType,
  normalizeSearchText,
  escapeSqlLikePattern,
  buildNormalizedLikeQuery,
  validateVietnamPhone,
  validateShippingInput,
};
