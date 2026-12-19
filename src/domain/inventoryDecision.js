'use strict';

/**
 * Pure Inventory Restore Decision Guard & Single-Product Stock Clamping (FND-01).
 *
 * CRITICAL CONCURRENCY BOUNDARY (Condition C06):
 * `evaluateInventoryRestoreDecision()` is a PURE IN-MEMORY DECISION FUNCTION ONLY.
 * It evaluates eligibility conditions given an already-read snapshot (`stockRestoredAt`,
 * `fromStatus`, `toStatus`, `physicalReturnVerified`).
 * Two concurrent requests can both observe `stockRestoredAt === null` in memory.
 * Therefore, this function DOES NOT AND CANNOT provide concurrent double-restore protection;
 * actual single-restore enforcement under concurrency MUST be performed in the database layer
 * (via `SELECT ... FOR UPDATE` row locking and conditional atomic `UPDATE ... WHERE stock_restored_at IS NULL`).
 */

const { ORDER_STATUSES, evaluateOrderTransition } = require('./orderStateMachine');

const INVENTORY_LOG_REASONS = Object.freeze({
  CHECKOUT: 'CHECKOUT',
  ORDER_CANCEL: 'ORDER_CANCEL',
  ORDER_REFUND: 'ORDER_REFUND',
  ADMIN_ADJUST: 'ADMIN_ADJUST',
});

const CONCURRENCY_DISCLAIMER =
  'PURE_DECISION_ONLY_REQUIRES_ATOMIC_DB_FOR_UPDATE_AND_NULL_CHECK';

function createInventoryError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Pure decision evaluator determining whether stock should be restored on an order transition.
 * Does NOT enforce mutual exclusion under concurrent requests (see file-level boundary).
 *
 * @param {{
 *   fromStatus: string,
 *   toStatus: string,
 *   paymentMethod: 'COD'|'PAYOS',
 *   trackingCode?: string|null,
 *   stockRestoredAt?: Date|string|null,
 *   isLateWebhook?: boolean,
 *   physicalReturnVerified?: boolean
 * }} params
 * @returns {{
 *   shouldRestoreStock: boolean,
 *   reason: string,
 *   inventoryLogReason: string|null,
 *   transitionId: string|null,
 *   concurrencyNotice: string
 * }}
 */
function evaluateInventoryRestoreDecision({
  fromStatus,
  toStatus,
  paymentMethod,
  trackingCode = null,
  stockRestoredAt = null,
  isLateWebhook = false,
  physicalReturnVerified = false,
}) {
  const transition = evaluateOrderTransition({
    fromStatus,
    toStatus,
    paymentMethod,
    trackingCode,
    isLateWebhook,
  });

  if (transition.idempotentNoop) {
    return Object.freeze({
      shouldRestoreStock: false,
      reason: transition.code,
      inventoryLogReason: null,
      transitionId: null,
      concurrencyNotice: CONCURRENCY_DISCLAIMER,
    });
  }

  if (stockRestoredAt !== null && stockRestoredAt !== undefined) {
    return Object.freeze({
      shouldRestoreStock: false,
      reason: 'ALREADY_RESTORED',
      inventoryLogReason: null,
      transitionId: transition.transitionId,
      concurrencyNotice: CONCURRENCY_DISCLAIMER,
    });
  }

  // T3: PENDING -> CANCELLED (pre-dispatch cancel / 15m cron timeout)
  if (fromStatus === ORDER_STATUSES.PENDING && toStatus === ORDER_STATUSES.CANCELLED) {
    return Object.freeze({
      shouldRestoreStock: true,
      reason: 'ELIGIBLE_PENDING_CANCEL',
      inventoryLogReason: INVENTORY_LOG_REASONS.ORDER_CANCEL,
      transitionId: transition.transitionId,
      concurrencyNotice: CONCURRENCY_DISCLAIMER,
    });
  }

  // T5: PAID -> REFUNDED (online order refunded before dispatch)
  if (fromStatus === ORDER_STATUSES.PAID && toStatus === ORDER_STATUSES.REFUNDED) {
    return Object.freeze({
      shouldRestoreStock: true,
      reason: 'ELIGIBLE_PAID_PRE_SHIP_REFUND',
      inventoryLogReason: INVENTORY_LOG_REASONS.ORDER_REFUND,
      transitionId: transition.transitionId,
      concurrencyNotice: CONCURRENCY_DISCLAIMER,
    });
  }

  // T7: SHIPPING -> REFUNDED (Condition C05: order status validity is decoupled from physical return verification;
  // defaults to false and never reads or assumes Pending CR-22 `stock_return_received_at` schema)
  if (fromStatus === ORDER_STATUSES.SHIPPING && toStatus === ORDER_STATUSES.REFUNDED) {
    if (physicalReturnVerified === true) {
      return Object.freeze({
        shouldRestoreStock: true,
        reason: 'ELIGIBLE_VERIFIED_SHIPPING_RETURN',
        inventoryLogReason: INVENTORY_LOG_REASONS.ORDER_REFUND,
        transitionId: transition.transitionId,
        concurrencyNotice: CONCURRENCY_DISCLAIMER,
      });
    }

    return Object.freeze({
      shouldRestoreStock: false,
      reason: 'PHYSICAL_RETURN_NOT_VERIFIED',
      inventoryLogReason: null,
      transitionId: transition.transitionId,
      concurrencyNotice: CONCURRENCY_DISCLAIMER,
    });
  }

  // T8: CANCELLED -> REFUNDED (PayOS Late Webhook — stock was already restored at cancellation, Checklist B09)
  if (fromStatus === ORDER_STATUSES.CANCELLED && toStatus === ORDER_STATUSES.REFUNDED) {
    return Object.freeze({
      shouldRestoreStock: false,
      reason: 'LATE_WEBHOOK_ON_CANCELLED_ORDER_NO_RESTORE',
      inventoryLogReason: null,
      transitionId: transition.transitionId,
      concurrencyNotice: CONCURRENCY_DISCLAIMER,
    });
  }

  // T1, T2, T4, T6 are forward progression transitions -> never restore stock
  return Object.freeze({
    shouldRestoreStock: false,
    reason: 'NOT_A_RESTORE_TRANSITION',
    inventoryLogReason: null,
    transitionId: transition.transitionId,
    concurrencyNotice: CONCURRENCY_DISCLAIMER,
  });
}

function assertPositiveInt(value, code, fieldName) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw createInventoryError(code, `${fieldName} must be an integer >= 1`);
  }
}

function assertNonNegativeInt(value, code, fieldName) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw createInventoryError(code, `${fieldName} must be an integer >= 0`);
  }
}

/**
 * Pure single-product stock ceiling clamping helper (FR-C-02, FR-C-03, Checklist D04, D05, Condition C08).
 * Does NOT cover multi-user/guest cart merge (deferred from FND-01 pending CR-06/CR-08).
 * Safely handles zero stock by returning `finalQty: 0` across all modes without forcing minimum 1.
 *
 * @param {{
 *   mode: 'add'|'update'|'increase'|'decrease',
 *   stockQuantity: number,
 *   currentInCart?: number,
 *   addedQty?: number,
 *   requestedTargetQty?: number
 * }} params
 */
function clampSingleProductQuantity({
  mode,
  stockQuantity,
  currentInCart = 0,
  addedQty = 0,
  requestedTargetQty = 0,
}) {
  if (typeof stockQuantity !== 'number' || !Number.isInteger(stockQuantity) || stockQuantity < 0) {
    throw createInventoryError(
      'INVALID_STOCK_QUANTITY',
      `stockQuantity must be a non-negative integer; received ${stockQuantity}`
    );
  }

  const validModes = ['add', 'update', 'increase', 'decrease'];
  if (!validModes.includes(mode)) {
    throw createInventoryError('INVALID_CLAMP_MODE', `Unknown mode: "${mode}"`);
  }

  if (mode === 'add') {
    assertNonNegativeInt(currentInCart, 'INVALID_CART_QUANTITY', 'currentInCart');
    assertPositiveInt(addedQty, 'INVALID_CART_QUANTITY', 'addedQty');
  } else if (mode === 'update') {
    assertPositiveInt(requestedTargetQty, 'INVALID_CART_QUANTITY', 'requestedTargetQty');
  } else {
    assertPositiveInt(currentInCart, 'INVALID_CART_QUANTITY', 'currentInCart');
  }

  // Condition C08: Never return minimum 1 when product is out of stock (stockQuantity === 0)
  if (stockQuantity === 0) {
    return Object.freeze({
      finalQty: 0,
      addedAllowedQty: 0,
      hasClamped: true,
      outOfStock: true,
      reason: 'OUT_OF_STOCK',
    });
  }

  if (mode === 'add') {
    const desiredQty = currentInCart + addedQty;
    if (desiredQty <= stockQuantity) {
      return Object.freeze({
        finalQty: desiredQty,
        addedAllowedQty: addedQty,
        hasClamped: false,
        outOfStock: false,
        reason: 'OK',
      });
    }

    const addedAllowedQty = Math.max(0, stockQuantity - currentInCart);
    return Object.freeze({
      finalQty: stockQuantity,
      addedAllowedQty,
      hasClamped: true,
      outOfStock: false,
      reason: 'CLAMPED_TO_STOCK_CEILING',
    });
  }

  if (mode === 'update') {
    if (requestedTargetQty <= stockQuantity) {
      return Object.freeze({
        finalQty: requestedTargetQty,
        addedAllowedQty: 0,
        hasClamped: false,
        outOfStock: false,
        reason: 'OK',
      });
    }

    return Object.freeze({
      finalQty: stockQuantity,
      addedAllowedQty: 0,
      hasClamped: true,
      outOfStock: false,
      reason: 'CLAMPED_TO_STOCK_CEILING',
    });
  }

  if (mode === 'increase') {
    if (currentInCart + 1 <= stockQuantity) {
      return Object.freeze({
        finalQty: currentInCart + 1,
        addedAllowedQty: 1,
        hasClamped: false,
        outOfStock: false,
        reason: 'OK',
      });
    }

    return Object.freeze({
      finalQty: stockQuantity,
      addedAllowedQty: 0,
      hasClamped: true,
      outOfStock: false,
      reason: 'CLAMPED_TO_STOCK_CEILING',
    });
  }

  // mode === 'decrease': stops at minimum 1 when stockQuantity >= 1, or clamps if stock dropped
  if (currentInCart === 1 && stockQuantity >= 1) {
    return Object.freeze({
      finalQty: 1,
      addedAllowedQty: 0,
      hasClamped: false,
      outOfStock: false,
      reason: 'MIN_QUANTITY_FLOOR_REACHED',
    });
  }

  const targetAfterDecrease = Math.max(1, currentInCart - 1);
  if (targetAfterDecrease <= stockQuantity) {
    return Object.freeze({
      finalQty: targetAfterDecrease,
      addedAllowedQty: 0,
      hasClamped: false,
      outOfStock: false,
      reason: 'OK',
    });
  }

  return Object.freeze({
    finalQty: stockQuantity,
    addedAllowedQty: 0,
    hasClamped: true,
    outOfStock: false,
    reason: 'CLAMPED_TO_STOCK_CEILING',
  });
}

module.exports = {
  INVENTORY_LOG_REASONS,
  CONCURRENCY_DISCLAIMER,
  evaluateInventoryRestoreDecision,
  clampSingleProductQuantity,
};
