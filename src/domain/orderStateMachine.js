'use strict';

/**
 * Closed Order State Machine (EDR-111, SRS FR-C5.1..C5.3, Revised Section 4 FR-F-01).
 *
 * Enforces Transitions T1-T8 exactly as specified:
 * - T1: PENDING -> PAID (PAYOS only)
 * - T2: PENDING -> SHIPPING (COD only, requires tracking_code)
 * - T3: PENDING -> CANCELLED (COD or PAYOS)
 * - T4: PAID -> SHIPPING (PAYOS only per Condition C04, requires tracking_code)
 * - T5: PAID -> REFUNDED (PAYOS only)
 * - T6: SHIPPING -> COMPLETED (COD or PAYOS)
 * - T7: SHIPPING -> REFUNDED (COD or PAYOS; transition validity is separate from restore decision)
 * - T8: CANCELLED -> REFUNDED (PAYOS Late Webhook only)
 *
 * Explicit Phase 1 Governance Locks:
 * - Transition 9 (`COMPLETED -> REFUNDED`): UNRESOLVED — PO DECISION REQUIRED (`TRANSITION_9_UNRESOLVED_PHASE1`)
 * - Proposed Delayed Webhook recovery (`CANCELLED -> PAID`): PROPOSED — NOT APPROVED (`PROPOSED_TRANSITION_NOT_APPROVED`)
 */

const ORDER_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  PAID: 'PAID',
  SHIPPING: 'SHIPPING',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
});

const PAYMENT_METHODS = Object.freeze({
  COD: 'COD',
  PAYOS: 'PAYOS',
  BANK_TRANSFER_QR: 'BANK_TRANSFER_QR',
});

const PREPAID_METHODS = Object.freeze([PAYMENT_METHODS.PAYOS, PAYMENT_METHODS.BANK_TRANSFER_QR]);

const TERMINAL_ORDER_STATUSES = Object.freeze([
  ORDER_STATUSES.COMPLETED,
  ORDER_STATUSES.REFUNDED,
]);

const TRANSITION_MATRIX = Object.freeze([
  Object.freeze({
    id: 'T1',
    fromStatus: ORDER_STATUSES.PENDING,
    toStatus: ORDER_STATUSES.PAID,
    allowedPaymentMethods: PREPAID_METHODS,
    requiresTrackingCode: false,
    requiresLateWebhookFlag: false,
  }),
  Object.freeze({
    id: 'T2',
    fromStatus: ORDER_STATUSES.PENDING,
    toStatus: ORDER_STATUSES.SHIPPING,
    allowedPaymentMethods: Object.freeze([PAYMENT_METHODS.COD]),
    requiresTrackingCode: true,
    requiresLateWebhookFlag: false,
  }),
  Object.freeze({
    id: 'T3',
    fromStatus: ORDER_STATUSES.PENDING,
    toStatus: ORDER_STATUSES.CANCELLED,
    allowedPaymentMethods: Object.freeze([PAYMENT_METHODS.COD, PAYMENT_METHODS.PAYOS, PAYMENT_METHODS.BANK_TRANSFER_QR]),
    requiresTrackingCode: false,
    requiresLateWebhookFlag: false,
  }),
  Object.freeze({
    id: 'T4',
    fromStatus: ORDER_STATUSES.PAID,
    toStatus: ORDER_STATUSES.SHIPPING,
    allowedPaymentMethods: PREPAID_METHODS,
    requiresTrackingCode: true,
    requiresLateWebhookFlag: false,
  }),
  Object.freeze({
    id: 'T5',
    fromStatus: ORDER_STATUSES.PAID,
    toStatus: ORDER_STATUSES.REFUNDED,
    allowedPaymentMethods: PREPAID_METHODS,
    requiresTrackingCode: false,
    requiresLateWebhookFlag: false,
  }),
  Object.freeze({
    id: 'T6',
    fromStatus: ORDER_STATUSES.SHIPPING,
    toStatus: ORDER_STATUSES.COMPLETED,
    allowedPaymentMethods: Object.freeze([PAYMENT_METHODS.COD, PAYMENT_METHODS.PAYOS, PAYMENT_METHODS.BANK_TRANSFER_QR]),
    requiresTrackingCode: false,
    requiresLateWebhookFlag: false,
  }),
  Object.freeze({
    id: 'T7',
    fromStatus: ORDER_STATUSES.SHIPPING,
    toStatus: ORDER_STATUSES.REFUNDED,
    allowedPaymentMethods: Object.freeze([PAYMENT_METHODS.COD, PAYMENT_METHODS.PAYOS, PAYMENT_METHODS.BANK_TRANSFER_QR]),
    requiresTrackingCode: false,
    requiresLateWebhookFlag: false,
  }),
  Object.freeze({
    id: 'T8',
    fromStatus: ORDER_STATUSES.CANCELLED,
    toStatus: ORDER_STATUSES.REFUNDED,
    allowedPaymentMethods: PREPAID_METHODS,
    requiresTrackingCode: false,
    requiresLateWebhookFlag: true,
  }),
]);

const VALID_STATUS_SET = new Set(Object.values(ORDER_STATUSES));
const VALID_PAYMENT_SET = new Set(Object.values(PAYMENT_METHODS));

function createStateMachineError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Evaluates and validates a requested order state transition against T1-T8 and Phase 1 governance gates.
 *
 * @param {{
 *   fromStatus: string,
 *   toStatus: string,
 *   paymentMethod: 'COD'|'PAYOS',
 *   trackingCode?: string|null,
 *   isLateWebhook?: boolean
 * }} params
 * @returns {{
 *   valid: true,
 *   idempotentNoop: boolean,
 *   code: string,
 *   transitionId: string|null,
 *   fromStatus: string,
 *   toStatus: string,
 *   paymentMethod: string
 * }}
 */
function evaluateOrderTransition({
  fromStatus,
  toStatus,
  paymentMethod,
  trackingCode = null,
  isLateWebhook = false,
}) {
  if (!VALID_STATUS_SET.has(fromStatus)) {
    throw createStateMachineError('INVALID_ORDER_STATUS', `Unknown fromStatus: "${fromStatus}"`);
  }
  if (!VALID_STATUS_SET.has(toStatus)) {
    throw createStateMachineError('INVALID_ORDER_STATUS', `Unknown toStatus: "${toStatus}"`);
  }
  if (!VALID_PAYMENT_SET.has(paymentMethod)) {
    throw createStateMachineError('INVALID_PAYMENT_METHOD', `Unknown paymentMethod: "${paymentMethod}"`);
  }

  // Explicit Governance Lock 1: Transition 9 remains UNRESOLVED outside Phase 1
  if (fromStatus === ORDER_STATUSES.COMPLETED && toStatus === ORDER_STATUSES.REFUNDED) {
    throw createStateMachineError(
      'TRANSITION_9_UNRESOLVED_PHASE1',
      'Transition 9 (COMPLETED -> REFUNDED) is UNRESOLVED and locked outside Phase 1 awaiting PO decision'
    );
  }

  // Explicit Governance Lock 2: Proposed Delayed Webhook recovery CANCELLED -> PAID not approved
  if (fromStatus === ORDER_STATUSES.CANCELLED && toStatus === ORDER_STATUSES.PAID) {
    throw createStateMachineError(
      'PROPOSED_TRANSITION_NOT_APPROVED',
      'CANCELLED -> PAID recovery transition is PROPOSED and not approved in baseline state machine'
    );
  }

  // Idempotent Webhook retries (Checklist B04 & B10, EDR-111 L38)
  if (
    fromStatus === ORDER_STATUSES.REFUNDED &&
    toStatus === ORDER_STATUSES.REFUNDED &&
    PREPAID_METHODS.includes(paymentMethod) &&
    isLateWebhook === true
  ) {
    return Object.freeze({
      valid: true,
      idempotentNoop: true,
      code: 'IDEMPOTENT_LATE_WEBHOOK_RETRY',
      transitionId: null,
      fromStatus,
      toStatus,
      paymentMethod,
    });
  }

  if (
    fromStatus === ORDER_STATUSES.PAID &&
    toStatus === ORDER_STATUSES.PAID &&
    PREPAID_METHODS.includes(paymentMethod)
  ) {
    return Object.freeze({
      valid: true,
      idempotentNoop: true,
      code: 'IDEMPOTENT_NOOP',
      transitionId: null,
      fromStatus,
      toStatus,
      paymentMethod,
    });
  }

  const rule = TRANSITION_MATRIX.find(
    (entry) => entry.fromStatus === fromStatus && entry.toStatus === toStatus
  );

  if (!rule) {
    throw createStateMachineError(
      'ILLEGAL_TRANSITION',
      `Illegal state transition ${fromStatus} -> ${toStatus}`
    );
  }

  if (!rule.allowedPaymentMethods.includes(paymentMethod)) {
    throw createStateMachineError(
      'ILLEGAL_TRANSITION',
      `Transition ${rule.id} (${fromStatus} -> ${toStatus}) is not permitted for paymentMethod=${paymentMethod}`
    );
  }

  if (rule.requiresLateWebhookFlag && isLateWebhook !== true) {
    throw createStateMachineError(
      'ILLEGAL_TRANSITION',
      `Transition ${rule.id} (${fromStatus} -> ${toStatus}) is exclusive to PayOS Late Webhook`
    );
  }

  if (rule.requiresTrackingCode) {
    if (typeof trackingCode !== 'string' || trackingCode.trim().length === 0) {
      throw createStateMachineError(
        'TRACKING_CODE_REQUIRED',
        `Transition ${rule.id} (${fromStatus} -> ${toStatus}) requires a non-empty trackingCode`
      );
    }
  }

  return Object.freeze({
    valid: true,
    idempotentNoop: false,
    code: 'TRANSITION_ALLOWED',
    transitionId: rule.id,
    fromStatus,
    toStatus,
    paymentMethod,
  });
}

module.exports = {
  ORDER_STATUSES,
  PAYMENT_METHODS,
  TERMINAL_ORDER_STATUSES,
  TRANSITION_MATRIX,
  evaluateOrderTransition,
};
