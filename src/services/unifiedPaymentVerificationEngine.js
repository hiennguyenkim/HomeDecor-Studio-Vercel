'use strict';

const crypto = require('node:crypto');
const { hashRecipientAccount } = require('../domain/vietQrAndBankRef');

function generateAutoTrackingCode(orderCode) {
  const clean = String(orderCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const suffix = clean.slice(-6) || crypto.randomBytes(3).toString('hex').toUpperCase();
  const rnd = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `HDS-VN-${suffix}-${rnd}`;
}

const RECONCILIATION_OUTCOMES = Object.freeze({
  APPLIED: 'APPLIED',
  DUPLICATE_SOURCE_EVENT: 'DUPLICATE_SOURCE_EVENT',
  DUPLICATE_BANK_TX: 'DUPLICATE_BANK_TX',
  UNTRUSTED_SOURCE: 'UNTRUSTED_SOURCE',
  IGNORED_OUTGOING: 'IGNORED_OUTGOING',
  WRONG_BENEFICIARY: 'WRONG_BENEFICIARY',
  UNMATCHED_REFERENCE: 'UNMATCHED_REFERENCE',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  PAYMENT_EXPIRED: 'PAYMENT_EXPIRED',
  ORDER_NOT_ELIGIBLE: 'ORDER_NOT_ELIGIBLE',
  MANUAL_REVIEW: 'MANUAL_REVIEW',
});

/**
 * Unified Payment Verification Engine shared by BOTH Gmail API and Bank Webhook adapters.
 *
 * Enforces ALL 8 gates atomically inside `store.withTransaction()`:
 * 1. Trusted source verification (`senderTrusted === true`)
 * 2. Incoming transfer direction (`INCOMING`)
 * 3. Source event deduplication (`sourceEventId`, e.g., `gmail:<id>` / `webhook:<id>`)
 * 4. Cross-source bank transaction deduplication (`bankTransactionId` across Gmail + Webhook)
 * 5. Exact receiving account hash match (`bankBin` + `accountNumber`)
 * 6. Exact unique `paymentReference` match (never substring-guesses an order)
 * 7. Exact BigInt whole-VND `amountVnd` equality (partial / overpayment -> MANUAL_REVIEW)
 * 8. Unexpired `PENDING` payment intent & eligible `PENDING` order
 *
 * Never stores raw email bodies; never exposes OAuth tokens or raw account numbers in audit metadata.
 */
function createUnifiedPaymentVerificationEngine({ store, expectedBankBin, expectedAccountNumber, logger = null }) {
  const expectedRecipientHash = hashRecipientAccount(expectedBankBin, expectedAccountNumber);

  async function processNormalizedEvent(event, { nowMs = Date.now(), correlationId = null } = {}) {
    if (!event || !event.sourceEventId || !event.source) {
      throw Object.assign(new Error('Invalid normalized bank event'), { code: 'INVALID_BANK_EVENT' });
    }

    return store.withTransaction(async (tx) => {
      const recordAndReturn = async (outcome, extra = {}) => {
        // Explicit field whitelist: NEVER stores raw email body or full account numbers
        await tx.recordBankNotification({
          sourceEventId: event.sourceEventId,
          source: event.source,
          bankTransactionId: event.bankTransactionId || null,
          direction: event.direction || 'UNKNOWN',
          amountVnd: event.amountVnd || null,
          paymentReference: event.paymentReference || null,
          recipientAccountHash: event.recipientAccountHash || null,
          senderTrusted: Boolean(event.senderTrusted),
          payloadHash: event.payloadHash || null,
          outcome,
          orderId: extra.orderId || null,
          occurredAtIso: event.occurredAtIso || null,
        });
        return { ack: true, outcome, source: event.source, sourceEventId: event.sourceEventId, ...extra };
      };

      // Gate 3: Source-level idempotency first so retries return safe NOOP
      const existingSourceEvent = await tx.findBankNotificationBySourceEventId(event.sourceEventId);
      if (existingSourceEvent) {
        return {
          ack: true,
          outcome: RECONCILIATION_OUTCOMES.DUPLICATE_SOURCE_EVENT,
          source: event.source,
          sourceEventId: event.sourceEventId,
          orderId: existingSourceEvent.orderId || null,
        };
      }

      // Gate 1: Reject untrusted/unauthenticated sender BEFORE inspecting order data
      if (event.senderTrusted !== true) {
        return recordAndReturn(RECONCILIATION_OUTCOMES.UNTRUSTED_SOURCE);
      }

      // Gate 2: Ignore non-incoming transactions
      if (event.direction !== 'INCOMING') {
        return recordAndReturn(RECONCILIATION_OUTCOMES.IGNORED_OUTGOING);
      }

      // Gate 4: Cross-source bank transaction deduplication (Gmail vs Bank Webhook)
      if (!event.bankTransactionId) {
        return recordAndReturn(RECONCILIATION_OUTCOMES.MANUAL_REVIEW, { reason: 'MISSING_BANK_TRANSACTION_ID' });
      }
      const existingBankTx = await tx.findAppliedBankTransactionById(event.bankTransactionId);
      if (existingBankTx) {
        return recordAndReturn(RECONCILIATION_OUTCOMES.DUPLICATE_BANK_TX, {
          orderId: existingBankTx.orderId || null,
          bankTransactionId: event.bankTransactionId,
        });
      }

      // Gate 5: Exact receiving account hash match
      if (!event.recipientAccountHash || event.recipientAccountHash !== expectedRecipientHash) {
        return recordAndReturn(RECONCILIATION_OUTCOMES.WRONG_BENEFICIARY);
      }

      // Gate 6: Exact unique payment reference match
      if (!event.paymentReference) {
        return recordAndReturn(RECONCILIATION_OUTCOMES.UNMATCHED_REFERENCE);
      }
      const bundle = await tx.findPaymentIntentByReference(event.paymentReference);
      if (!bundle || !bundle.order || !bundle.payment) {
        return recordAndReturn(RECONCILIATION_OUTCOMES.UNMATCHED_REFERENCE);
      }

      const { order, payment } = bundle;

      // Cross-source concurrent duplicate guard: if another source already settled THIS exact
      // payment with THIS exact bankTransactionId before our lock wait completed, return
      // DUPLICATE_BANK_TX cleanly without overwriting AUTO_MATCHED -> MANUAL_REVIEW.
      if (
        payment.status === 'PAID' &&
        payment.transactionId &&
        String(payment.transactionId).trim().toUpperCase() === String(event.bankTransactionId).trim().toUpperCase()
      ) {
        return recordAndReturn(RECONCILIATION_OUTCOMES.DUPLICATE_BANK_TX, {
          orderId: order.id,
          bankTransactionId: String(event.bankTransactionId).trim().toUpperCase(),
        });
      }

      // Gate 7: Exact BigInt whole-VND amount match (partial or overpayment -> manual review)
      if (!event.amountVnd || !/^[1-9][0-9]*$/.test(String(event.amountVnd))) {
        await tx.markOrderManualReview(order.id, 'MANUAL_REVIEW');
        return recordAndReturn(RECONCILIATION_OUTCOMES.AMOUNT_MISMATCH, { orderId: order.id, reason: 'INVALID_AMOUNT' });
      }
      if (BigInt(event.amountVnd) !== BigInt(payment.expectedAmountVnd || payment.amountVnd)) {
        await tx.markOrderManualReview(order.id, 'MISMATCH_AMOUNT');
        return recordAndReturn(RECONCILIATION_OUTCOMES.AMOUNT_MISMATCH, {
          orderId: order.id,
          expectedAmountVnd: String(payment.expectedAmountVnd || payment.amountVnd),
          receivedAmountVnd: String(event.amountVnd),
        });
      }

      // Gate 8: Eligible PENDING unexpired payment intent & PENDING order
      if (order.status !== 'PENDING' || payment.status !== 'PENDING' || payment.method !== 'BANK_TRANSFER_QR') {
        await tx.markOrderManualReview(order.id, 'MANUAL_REVIEW');
        return recordAndReturn(RECONCILIATION_OUTCOMES.ORDER_NOT_ELIGIBLE, {
          orderId: order.id,
          orderStatus: order.status,
          paymentStatus: payment.status,
        });
      }
      if (payment.expiresAtMs && nowMs > payment.expiresAtMs) {
        await tx.markOrderManualReview(order.id, 'MANUAL_REVIEW');
        return recordAndReturn(RECONCILIATION_OUTCOMES.PAYMENT_EXPIRED, { orderId: order.id });
      }

      // Atomic settlement inside the same DB transaction (auto-issues persistent trackingCode if absent)
      const reconciliationSource = event.source === 'GMAIL_API' ? 'GMAIL_API' : 'BANK_WEBHOOK';
      const trackingCode = order.trackingCode || generateAutoTrackingCode(order.orderCode);
      await tx.applyBankTransferPayment({
        orderId: order.id,
        paymentId: payment.id,
        bankTransactionId: event.bankTransactionId,
        reconciliationSource,
        occurredAtIso: event.occurredAtIso,
        trackingCode,
      });
      await tx.appendAuditEvent({
        action: 'BANK_TRANSFER_QR_VERIFIED_PAID',
        entityType: 'ORDER',
        entityId: order.id,
        actorRole: reconciliationSource,
        correlationId,
        metadata: {
          paymentReference: event.paymentReference,
          bankTransactionId: event.bankTransactionId,
          amountVnd: String(event.amountVnd),
          sourceEventId: event.sourceEventId,
          reconciliationSource,
          trackingCode,
        },
      });
      await tx.enqueueOutboxEvent({
        eventType: 'ORDER_PAID_CONFIRMED',
        aggregateId: order.id,
        idempotencyKey: `BANK_QR_PAID:${event.bankTransactionId}`,
        payload: {
          orderId: order.id,
          bankTransactionId: event.bankTransactionId,
          reconciliationSource,
          amountVnd: String(event.amountVnd),
          trackingCode,
        },
      });

      if (logger) {
        logger.info('bank_transfer_qr_verified_paid', {
          correlationId,
          orderId: order.id,
          reconciliationSource,
          trackingCode,
        });
      }

      return recordAndReturn(RECONCILIATION_OUTCOMES.APPLIED, {
        orderId: order.id,
        newStatus: 'PAID',
        bankTransactionId: event.bankTransactionId,
        reconciliationSource,
        trackingCode,
      });
    });
  }

  return Object.freeze({
    expectedRecipientHash,
    processNormalizedEvent,
  });
}

module.exports = Object.freeze({
  RECONCILIATION_OUTCOMES,
  generateAutoTrackingCode,
  createUnifiedPaymentVerificationEngine,
});
