'use strict';

const { formatBigIntStr } = require('../domain/money');
const { formatUtcPlus7Iso } = require('../config/timezone');
const { AppError } = require('../middlewares/errorHandler');

/**
 * Neutralizes CSV spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`) per OWASP CSV guidance
 * and RFC 4180 quotes every field cleanly.
 */
function escapeCsvCell(rawValue) {
  let str = rawValue === null || rawValue === undefined ? '' : String(rawValue);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Finance Settlement & Reconciliation Service (HDS-FINAL-01 / WP-F).
 * Computes exact whole-VND BigInt financial settlement totals across COD & PayOS orders,
 * identifies manual review exceptions (Late Webhook T8, Amount Mismatch, Distinct Tx Conflict),
 * exports RFC 4180 formula-safe CSV statements, and supports audited Admin resolution.
 */
function createReconciliationService({ repository, config, paymentGatewayService = null }) {
  async function loadBankNotificationsSafe() {
    if (typeof repository.listBankNotifications !== 'function') {
      return { available: false, rows: [] };
    }
    try {
      const rows = await repository.listBankNotifications({});
      return { available: true, rows: Array.isArray(rows) ? rows : [] };
    } catch (err) {
      if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146)) {
        return { available: false, rows: [] };
      }
      throw err;
    }
  }

  async function generateSettlementReport({ fromIso = null, toIso = null } = {}) {
    const [orderBundles, webhookEvents, bankNotifState] = await Promise.all([
      repository.listAllOrders(),
      repository.listWebhookEvents(),
      loadBankNotificationsSafe(),
    ]);

    const fromMs = fromIso ? new Date(fromIso).getTime() : null;
    const toMs = toIso ? new Date(toIso).getTime() : null;

    const filteredOrders = orderBundles.filter((b) => {
      const createdMs = new Date(b.order.createdAt).getTime();
      if (fromMs !== null && Number.isFinite(fromMs) && createdMs < fromMs) return false;
      if (toMs !== null && Number.isFinite(toMs) && createdMs > toMs) return false;
      return true;
    });

    let grossOrderVolumeVnd = 0n;
    let totalDiscountVnd = 0n;
    let codCollectedVnd = 0n;
    let codPendingVnd = 0n;
    let payosSettledVnd = 0n;
    let payosPendingVnd = 0n;
    let bankQrSettledVnd = 0n;
    let bankQrPendingVnd = 0n;
    let totalRefundedVnd = 0n;

    const exceptions = [];
    const ledgerRows = [];

    for (const bundle of filteredOrders) {
      const { order, payment } = bundle;
      const finalVnd = BigInt(order.finalAmountVnd);
      const discountVnd = BigInt(order.discountAmountVnd || '0');
      const refundVnd =
        payment && payment.refundAmountVnd ? BigInt(payment.refundAmountVnd) : 0n;

      grossOrderVolumeVnd += finalVnd;
      totalDiscountVnd += discountVnd;

      if (order.paymentMethod === 'COD') {
        if (payment && payment.status === 'PAID') {
          codCollectedVnd += finalVnd;
        } else if (order.status === 'PENDING' || order.status === 'SHIPPING') {
          codPendingVnd += finalVnd;
        }
      } else if (order.paymentMethod === 'PAYOS') {
        if (payment && payment.status === 'PAID') {
          payosSettledVnd += finalVnd;
        } else if (order.status === 'PENDING') {
          payosPendingVnd += finalVnd;
        } else if (order.status === 'REFUNDED') {
          totalRefundedVnd += refundVnd > 0n ? refundVnd : finalVnd;
        }
      } else if (order.paymentMethod === 'BANK_TRANSFER_QR') {
        if (payment && payment.status === 'PAID') {
          bankQrSettledVnd += finalVnd;
        } else if (order.status === 'PENDING') {
          bankQrPendingVnd += finalVnd;
        } else if (order.status === 'REFUNDED') {
          totalRefundedVnd += refundVnd > 0n ? refundVnd : finalVnd;
        }
      }

      if (
        order.reconciliationStatus === 'MANUAL_REVIEW' ||
        order.reconciliationStatus === 'MISMATCH_AMOUNT' ||
        order.isLatePayment
      ) {
        exceptions.push({
          orderId: order.id,
          orderCode: order.orderCode,
          orderStatus: order.status,
          paymentMethod: order.paymentMethod,
          paymentStatus: payment ? payment.status : null,
          reconciliationStatus: order.reconciliationStatus,
          isLatePayment: Boolean(order.isLatePayment),
          finalAmountVnd: order.finalAmountVnd,
          refundAmountVnd: payment ? payment.refundAmountVnd : null,
          transactionId: payment ? payment.transactionId : null,
          createdAt: order.createdAt,
        });
      }

      ledgerRows.push({
        orderId: order.id,
        orderCode: order.orderCode,
        createdAt: order.createdAt,
        orderStatus: order.status,
        paymentMethod: order.paymentMethod,
        providerMode: payment ? payment.providerMode : null,
        paymentStatus: payment ? payment.status : null,
        reconciliationStatus: order.reconciliationStatus,
        isLatePayment: Boolean(order.isLatePayment),
        subtotalAmountVnd: order.subtotalAmountVnd,
        discountAmountVnd: order.discountAmountVnd,
        finalAmountVnd: order.finalAmountVnd,
        refundAmountVnd: payment && payment.refundAmountVnd ? payment.refundAmountVnd : '0',
        transactionId: payment ? payment.transactionId || '' : '',
        refundTransactionId: payment ? payment.refundTransactionId || '' : '',
      });
    }

    const netSettledRevenueVnd = codCollectedVnd + payosSettledVnd + bankQrSettledVnd;
    const webhookSummary = {
      totalEvents: webhookEvents.length,
      applied: webhookEvents.filter((e) => e.outcome === 'APPLIED').length,
      duplicateNoop: webhookEvents.filter((e) => e.outcome === 'DUPLICATE_EVENT_NOOP').length,
      staleIgnored: webhookEvents.filter((e) => e.outcome === 'STALE_EVENT_IGNORED').length,
      lateWebhookT8: webhookEvents.filter((e) => e.outcome === 'LATE_WEBHOOK_REFUND_T8').length,
      manualReconciliation: webhookEvents.filter((e) => e.outcome === 'MANUAL_RECONCILIATION').length,
    };

    const bankNotificationSummary = {
      available: bankNotifState.available,
      totalEvents: bankNotifState.rows.length,
      applied: bankNotifState.rows.filter((e) => e.outcome === 'APPLIED').length,
      duplicateSourceEvent: bankNotifState.rows.filter((e) => e.outcome === 'DUPLICATE_SOURCE_EVENT').length,
      duplicateBankTx: bankNotifState.rows.filter((e) => e.outcome === 'DUPLICATE_BANK_TX').length,
      untrustedSource: bankNotifState.rows.filter((e) => e.outcome === 'UNTRUSTED_SOURCE').length,
      ignoredOutgoing: bankNotifState.rows.filter((e) => e.outcome === 'IGNORED_OUTGOING').length,
      wrongBeneficiary: bankNotifState.rows.filter((e) => e.outcome === 'WRONG_BENEFICIARY').length,
      unmatchedReference: bankNotifState.rows.filter((e) => e.outcome === 'UNMATCHED_REFERENCE').length,
      amountMismatch: bankNotifState.rows.filter((e) => e.outcome === 'AMOUNT_MISMATCH').length,
      paymentExpired: bankNotifState.rows.filter((e) => e.outcome === 'PAYMENT_EXPIRED').length,
      manualReview: bankNotifState.rows.filter((e) => e.outcome === 'MANUAL_REVIEW').length,
    };

    const bankQrSimulationEnabled = Boolean(
      config && config.features && config.features.bankQrSimulationEnabled === true
    );

    return {
      generatedAt: formatUtcPlus7Iso(new Date()),
      currency: 'VND',
      payosMode: config.payments.payosMode,
      bankQrSimulationEnabled,
      environmentTag: bankQrSimulationEnabled ? 'TEST_SIMULATED' : null,
      financeLiveQualificationStatus:
        config.payments.payosMode === 'live'
          ? `LIVE_ENABLED:${config.payments.financeLiveSignoffRef}`
          : 'BLOCKED_PENDING_PAYOS_LIVE_AND_FINANCE_SIGNOFF',
      totals: {
        orderCount: filteredOrders.length,
        grossOrderVolumeVnd: formatBigIntStr(grossOrderVolumeVnd),
        totalDiscountVnd: formatBigIntStr(totalDiscountVnd),
        codCollectedVnd: formatBigIntStr(codCollectedVnd),
        codPendingVnd: formatBigIntStr(codPendingVnd),
        payosSettledVnd: formatBigIntStr(payosSettledVnd),
        payosPendingVnd: formatBigIntStr(payosPendingVnd),
        bankQrSettledVnd: formatBigIntStr(bankQrSettledVnd),
        bankQrPendingVnd: formatBigIntStr(bankQrPendingVnd),
        totalRefundedVnd: formatBigIntStr(totalRefundedVnd),
        netSettledRevenueVnd: formatBigIntStr(netSettledRevenueVnd),
        unresolvedExceptionCount: exceptions.filter((e) => e.reconciliationStatus !== 'RESOLVED').length,
      },
      webhookSummary,
      bankNotificationSummary,
      bankNotifications: bankNotifState.rows.slice(0, 100),
      exceptions,
      ledgerRows,
    };
  }

  function formatSettlementReportAsCsv(report) {
    const headers = [
      'order_code',
      'created_at_utc7',
      'order_status',
      'payment_method',
      'provider_mode',
      'payment_status',
      'reconciliation_status',
      'is_late_payment',
      'subtotal_vnd',
      'discount_vnd',
      'final_amount_vnd',
      'refund_amount_vnd',
      'transaction_id',
      'refund_transaction_id',
    ];
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const row of report.ledgerRows || []) {
      lines.push(
        [
          row.orderCode,
          row.createdAt,
          row.orderStatus,
          row.paymentMethod,
          row.providerMode,
          row.paymentStatus,
          row.reconciliationStatus,
          row.isLatePayment ? '1' : '0',
          row.subtotalAmountVnd,
          row.discountAmountVnd,
          row.finalAmountVnd,
          row.refundAmountVnd,
          row.transactionId,
          row.refundTransactionId,
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
    return `\uFEFF${lines.join('\r\n')}\r\n`;
  }

  async function resolveReconciliationCase(orderId, { resolutionNote, actor, correlationId = null }) {
    const cleanNote = String(resolutionNote || '').trim();
    if (cleanNote.length < 5 || cleanNote.length > 300) {
      throw new AppError('Reconciliation resolutionNote must be 5..300 characters', {
        statusCode: 400,
        code: 'INVALID_RECONCILIATION_NOTE',
        publicMessage: 'Ghi chú đối soát tài chính phải từ 5 đến 300 ký tự.',
      });
    }

    return repository.withTransaction(async (tx) => {
      const bundle = await tx.findOrderById(orderId);
      if (!bundle) {
        throw new AppError('Order not found', {
          statusCode: 404,
          code: 'ORDER_NOT_FOUND',
          publicMessage: 'Không tìm thấy đơn hàng để đối soát.',
        });
      }

      const prevStatus = bundle.order.reconciliationStatus;
      if (prevStatus !== 'MANUAL_REVIEW' && prevStatus !== 'MISMATCH_AMOUNT' && prevStatus !== 'PENDING') {
        throw new AppError(`Order reconciliationStatus "${prevStatus}" is not pending manual resolution`, {
          statusCode: 409,
          code: 'RECONCILIATION_NOT_PENDING',
          publicMessage: 'Đơn hàng này không ở trạng thái chờ đối soát thủ công.',
        });
      }

      const updatedOrder = await tx.updateOrder(orderId, { reconciliationStatus: 'RESOLVED' });
      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'FINANCE_RECONCILIATION_RESOLVED',
        entityType: 'ORDER',
        entityId: orderId,
        correlationId,
        metadata: {
          orderCode: bundle.order.orderCode,
          previousReconciliationStatus: prevStatus,
          newReconciliationStatus: 'RESOLVED',
          resolutionNote: cleanNote,
        },
      });

      return {
        orderId,
        orderCode: bundle.order.orderCode,
        previousReconciliationStatus: prevStatus,
        reconciliationStatus: updatedOrder.reconciliationStatus,
      };
    });
  }

  async function verifyProviderPaymentStatus(orderId) {
    const bundle = await repository.findOrderById(orderId);
    if (!bundle) {
      throw new AppError('Order not found', {
        statusCode: 404,
        code: 'ORDER_NOT_FOUND',
        publicMessage: 'Không tìm thấy đơn hàng.',
      });
    }
    if (!paymentGatewayService || typeof paymentGatewayService.verifyOrderPaymentStatusWithProvider !== 'function') {
      return { checked: false, orderId, reason: 'PAYMENT_GATEWAY_SERVICE_UNAVAILABLE' };
    }
    return paymentGatewayService.verifyOrderPaymentStatusWithProvider(bundle.order);
  }

  return Object.freeze({
    generateSettlementReport,
    formatSettlementReportAsCsv,
    resolveReconciliationCase,
    verifyProviderPaymentStatus,
  });
}

module.exports = Object.freeze({
  escapeCsvCell,
  createReconciliationService,
});
