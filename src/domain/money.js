'use strict';

/**
 * Pure Domain Exact Money & Single-Combo-Instance Pro-Rata Allocation (EDR-113, FR-D-03).
 *
 * Governance boundaries enforced:
 * - Zero catalog combo fixtures embedded here (C01).
 * - Explicit unit separation: VND vs CENTS never mixed in the same calculation (C02).
 * - Zero adapter serialization helper (e.g., no `toSafeJsonNumber`) in domain money (C07).
 * - Pro-rata function operates purely on the product lines belonging to a SINGLE Combo instance;
 *   it does not assume or create CR-06 (`combo_instance_id`) or CR-07 schema columns.
 */

const MONEY_UNITS = Object.freeze({
  VND: 'VND',
  CENTS: 'CENTS',
});

const CANONICAL_INT_MONEY_STRING_REGEX = /^(0|[1-9][0-9]*)$/;

function createMoneyError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Validates that a money amount is a strict non-negative (or strictly positive) BigInt.
 * Rejects numbers/floats to guarantee exact integer accounting with zero IEEE-754 drift.
 *
 * @param {bigint} value
 * @param {{ fieldName?: string, allowZero?: boolean }} [options]
 * @returns {bigint}
 */
function assertBigIntAmount(value, { fieldName = 'amount', allowZero = true } = {}) {
  if (typeof value !== 'bigint') {
    throw createMoneyError(
      'INVALID_MONEY_TYPE',
      `${fieldName} must be a bigint; received ${typeof value}`
    );
  }

  if (value < 0n || (!allowZero && value === 0n)) {
    throw createMoneyError(
      'INVALID_MONEY_VALUE',
      `${fieldName} must be ${allowZero ? '>= 0n' : '> 0n'}; received ${value.toString()}n`
    );
  }

  return value;
}

/**
 * Parses a canonical unsigned base-10 integer string into a BigInt.
 * Rejects decimals, signs, scientific notation, whitespace, or non-strings.
 *
 * @param {string} raw
 * @param {{ fieldName?: string, allowZero?: boolean }} [options]
 * @returns {bigint}
 */
function parseCanonicalMoneyString(raw, { fieldName = 'amount', allowZero = true } = {}) {
  if (typeof raw !== 'string' || !CANONICAL_INT_MONEY_STRING_REGEX.test(raw)) {
    throw createMoneyError(
      'INVALID_MONEY_STRING',
      `${fieldName} must be a canonical unsigned base-10 integer string`
    );
  }

  const parsed = BigInt(raw);
  return assertBigIntAmount(parsed, { fieldName, allowZero });
}

/**
 * Formats an exact BigInt money amount as a canonical base-10 decimal string.
 *
 * @param {bigint} amount
 * @param {{ fieldName?: string }} [options]
 * @returns {string}
 */
function formatBigIntStr(amount, { fieldName = 'amount' } = {}) {
  assertBigIntAmount(amount, { fieldName, allowZero: true });
  return amount.toString(10);
}

/**
 * Converts exact BigInt Cents (1 VND = 100n cents) into whole VND BigInt.
 * Rejects values not divisible by 100n with CURRENCY_CONVERSION_PRECISION_LOSS.
 *
 * @param {bigint} amountCents
 * @returns {bigint}
 */
function convertCentsToVndExact(amountCents) {
  assertBigIntAmount(amountCents, { fieldName: 'amountCents', allowZero: true });

  if (amountCents % 100n !== 0n) {
    throw createMoneyError(
      'CURRENCY_CONVERSION_PRECISION_LOSS',
      `amountCents (${amountCents.toString()}n) is not divisible by 100n`
    );
  }

  return amountCents / 100n;
}

/**
 * Converts whole VND BigInt into exact Cents BigInt (1 VND = 100n cents).
 *
 * @param {bigint} amountVnd
 * @returns {bigint}
 */
function convertVndToCentsExact(amountVnd) {
  assertBigIntAmount(amountVnd, { fieldName: 'amountVnd', allowZero: true });
  return amountVnd * 100n;
}

function compareAsciiCodePoints(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function validateAndNormalizeVndLine(line, index, seenProductIds) {
  if (!line || typeof line !== 'object') {
    throw createMoneyError('INVALID_COMBO_LINE', `lines[${index}] must be an object`);
  }

  if (line.unit !== undefined && line.unit !== MONEY_UNITS.VND) {
    throw createMoneyError(
      'MIXED_CURRENCY_UNITS_FORBIDDEN',
      `lines[${index}] declared unit="${line.unit}", expected "${MONEY_UNITS.VND}"`
    );
  }

  if (typeof line.productId !== 'string' || line.productId.trim().length === 0) {
    throw createMoneyError('INVALID_PRODUCT_ID', `lines[${index}].productId must be a non-empty string`);
  }

  const productId = line.productId.trim();
  if (seenProductIds.has(productId)) {
    throw createMoneyError(
      'DUPLICATE_PRODUCT_ID_IN_COMBO_INSTANCE',
      `Duplicate productId "${productId}" within single combo instance`
    );
  }
  seenProductIds.add(productId);

  let quantityBigInt;
  if (typeof line.quantity === 'bigint') {
    quantityBigInt = line.quantity;
  } else if (typeof line.quantity === 'number' && Number.isInteger(line.quantity)) {
    quantityBigInt = BigInt(line.quantity);
  } else {
    throw createMoneyError(
      'INVALID_LINE_QUANTITY',
      `lines[${index}].quantity must be a positive integer`
    );
  }

  if (quantityBigInt <= 0n) {
    throw createMoneyError(
      'INVALID_LINE_QUANTITY',
      `lines[${index}].quantity must be > 0`
    );
  }

  const unitPriceVnd = assertBigIntAmount(line.unitPriceVnd, {
    fieldName: `lines[${index}].unitPriceVnd`,
    allowZero: false,
  });

  const lineTotalVnd = unitPriceVnd * quantityBigInt;
  if (line.lineTotalVnd !== undefined) {
    assertBigIntAmount(line.lineTotalVnd, {
      fieldName: `lines[${index}].lineTotalVnd`,
      allowZero: false,
    });
    if (line.lineTotalVnd !== lineTotalVnd) {
      throw createMoneyError(
        'LINE_TOTAL_MISMATCH',
        `lines[${index}].lineTotalVnd (${line.lineTotalVnd}n) !== unitPriceVnd * quantity (${lineTotalVnd}n)`
      );
    }
  }

  return Object.freeze({
    productId,
    quantity: quantityBigInt,
    unitPriceVnd,
    lineTotalVnd,
    unit: MONEY_UNITS.VND,
  });
}

/**
 * Allocates a combo discount across the product lines of a SINGLE Combo instance in whole VND BigInt.
 * Uses deterministic ordering (`ORDER BY product_id ASC`), BigInt Floor Division for lines 1..n-1,
 * and assigns remaining discount to the last line n (`EDR-113` / `CONFIRMED-DESIGN-RULE-01`).
 *
 * @param {{
 *   lines: Array<{ productId: string, quantity: number|bigint, unitPriceVnd: bigint, lineTotalVnd?: bigint, unit?: 'VND' }>,
 *   comboDiscountVnd: bigint,
 *   expectedSubtotalVnd?: bigint,
 *   unit?: 'VND'
 * }} params
 */
function allocateComboProRataDiscountVnd({
  lines,
  comboDiscountVnd,
  expectedSubtotalVnd,
  unit = MONEY_UNITS.VND,
}) {
  if (unit !== MONEY_UNITS.VND) {
    throw createMoneyError(
      'MIXED_CURRENCY_UNITS_FORBIDDEN',
      `allocateComboProRataDiscountVnd strictly requires unit="${MONEY_UNITS.VND}", got "${unit}"`
    );
  }

  if (!Array.isArray(lines) || lines.length === 0) {
    throw createMoneyError('INVALID_COMBO_LINES', 'lines must be a non-empty array');
  }

  assertBigIntAmount(comboDiscountVnd, {
    fieldName: 'comboDiscountVnd',
    allowZero: true,
  });

  const seenProductIds = new Set();
  const normalizedLines = lines.map((line, index) =>
    validateAndNormalizeVndLine(line, index, seenProductIds)
  );

  let originalSubtotalVnd = 0n;
  for (const line of normalizedLines) {
    originalSubtotalVnd += line.lineTotalVnd;
  }

  if (originalSubtotalVnd <= 0n) {
    throw createMoneyError('NON_POSITIVE_SUBTOTAL', 'originalSubtotalVnd must be strictly > 0n');
  }

  if (expectedSubtotalVnd !== undefined) {
    assertBigIntAmount(expectedSubtotalVnd, {
      fieldName: 'expectedSubtotalVnd',
      allowZero: false,
    });
    if (expectedSubtotalVnd !== originalSubtotalVnd) {
      throw createMoneyError(
        'SUBTOTAL_MISMATCH',
        `expectedSubtotalVnd (${expectedSubtotalVnd}n) does not match computed sum (${originalSubtotalVnd}n)`
      );
    }
  }

  if (comboDiscountVnd > originalSubtotalVnd) {
    throw createMoneyError(
      'COMBO_DISCOUNT_EXCEEDS_SUBTOTAL',
      `comboDiscountVnd (${comboDiscountVnd}n) exceeds originalSubtotalVnd (${originalSubtotalVnd}n)`
    );
  }

  // Deterministic ORDER BY product_id ASC ordering matching database lock/allocation contract
  const sortedLines = [...normalizedLines].sort((a, b) =>
    compareAsciiCodePoints(a.productId, b.productId)
  );

  let remainingDiscountVnd = comboDiscountVnd;
  const allocatedLines = [];

  for (let i = 0; i < sortedLines.length; i++) {
    const line = sortedLines[i];
    const isLast = i === sortedLines.length - 1;
    let discountAllocatedVnd;

    if (!isLast) {
      discountAllocatedVnd = (comboDiscountVnd * line.lineTotalVnd) / originalSubtotalVnd;
      remainingDiscountVnd -= discountAllocatedVnd;
    } else {
      if (remainingDiscountVnd < 0n || remainingDiscountVnd > line.lineTotalVnd) {
        throw createMoneyError(
          'DISCOUNT_ALLOCATION_OVERFLOW',
          `Remainder discount (${remainingDiscountVnd}n) exceeds final line total (${line.lineTotalVnd}n) for ${line.productId}`
        );
      }
      discountAllocatedVnd = remainingDiscountVnd;
    }

    const finalLineTotalVnd = line.lineTotalVnd - discountAllocatedVnd;
    allocatedLines.push(
      Object.freeze({
        productId: line.productId,
        quantity: line.quantity,
        unitPriceVnd: line.unitPriceVnd,
        lineTotalVnd: line.lineTotalVnd,
        discountAllocatedVnd,
        finalLineTotalVnd,
        isRemainderReceiver: isLast,
        unit: MONEY_UNITS.VND,
      })
    );
  }

  // Postcondition verification (exact accounting invariant)
  let totalAllocatedDiscountVnd = 0n;
  let totalFinalLineAmountVnd = 0n;
  for (const row of allocatedLines) {
    if (row.discountAllocatedVnd < 0n || row.finalLineTotalVnd < 0n) {
      throw createMoneyError('POSTCONDITION_NEGATIVE_LINE_VALUE', 'Allocated line values must be non-negative');
    }
    if (row.discountAllocatedVnd + row.finalLineTotalVnd !== row.lineTotalVnd) {
      throw createMoneyError('POSTCONDITION_LINE_BALANCE_MISMATCH', 'Line discount + final total !== original line total');
    }
    totalAllocatedDiscountVnd += row.discountAllocatedVnd;
    totalFinalLineAmountVnd += row.finalLineTotalVnd;
  }

  const expectedNetSubtotalVnd = originalSubtotalVnd - comboDiscountVnd;
  if (totalAllocatedDiscountVnd !== comboDiscountVnd || totalFinalLineAmountVnd !== expectedNetSubtotalVnd) {
    throw createMoneyError('POSTCONDITION_ACCOUNTING_MISMATCH', 'Pro-rata sum failed exact equality invariant');
  }

  return Object.freeze({
    unit: MONEY_UNITS.VND,
    originalSubtotalVnd,
    comboDiscountVnd,
    netMerchandiseSubtotalVnd: expectedNetSubtotalVnd,
    lines: Object.freeze(allocatedLines),
  });
}

module.exports = {
  MONEY_UNITS,
  assertBigIntAmount,
  parseCanonicalMoneyString,
  formatBigIntStr,
  convertCentsToVndExact,
  convertVndToCentsExact,
  allocateComboProRataDiscountVnd,
};
