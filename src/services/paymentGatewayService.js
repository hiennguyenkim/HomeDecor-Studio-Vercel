'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const { computeHmacSha256Hex, verifyHmacSha256Hex } = require('../infra/cryptoSecurity');
const {
  createPayOsLiveAdapter,
  signPayOsPaymentWebhookData,
  verifyPayOsWebhookEnvelope,
} = require('../infra/payosLiveAdapter');
const { createBankTransferPaymentIntent } = require('../domain/vietQrAndBankRef');
const { parseAndVerifyBankWebhook } = require('../infra/bankWebhookAdapter');
const { parseGmailBankNotification } = require('../infra/gmailReconciliationAdapter');
const { createUnifiedPaymentVerificationEngine, generateAutoTrackingCode } = require('./unifiedPaymentVerificationEngine');
const { ORDER_STATUSES, PAYMENT_METHODS, evaluateOrderTransition } = require('../domain/orderStateMachine');
const { INVENTORY_LOG_REASONS, evaluateInventoryRestoreDecision } = require('../domain/inventoryDecision');
const { formatUtcPlus7Iso } = require('../config/timezone');
const { AppError } = require('../middlewares/errorHandler');

const payOsWebhookSchema = z.object({
  webhookEventId: z.string().trim().min(6).max(128),
  paymentTransactionId: z.string().trim().min(6).max(128),
  orderId: z.string().trim().min(6).max(64),
  eventType: z.enum(['PAYMENT_PAID', 'PAYMENT_REFUNDED', 'PAYMENT_CANCELLED']),
  providerSequence: z.number().int().min(1),
  providerEventAt: z.string().trim().min(10).max(64),
  amountVnd: z.string().trim().regex(/^[1-9][0-9]*$/),
});

const payOsOfficialWebhookDataSchema = z.object({
  orderCode: z.union([z.number().int().positive(), z.string().trim().min(1).max(64)]),
  amount: z.union([
    z.number().int().positive(),
    z.string().trim().regex(/^[1-9][0-9]*$/).transform((s) => Number(s)),
  ]),
  description: z.string().trim().min(1).max(255),
  accountNumber: z.string().trim().min(1).max(64).optional(),
  reference: z.string().trim().min(4).max(128),
  transactionDateTime: z.string().trim().min(10).max(64),
  currency: z.string().trim().min(3).max(8),
  paymentLinkId: z.string().trim().min(4).max(128),
  code: z.string().trim().min(1).max(16),
  desc: z.string().trim().max(255).optional(),
  orderId: z.string().trim().min(6).max(64).optional(),
});

const MANUAL_EVIDENCE_REF_RE = /^[A-Za-z0-9._:-]{6,128}$/;

function derivePayOsNumericOrderCode(orderCode) {
  const hex = crypto.createHash('sha256').update(String(orderCode || '')).digest('hex').slice(0, 12);
  return Math.max(100000, Number.parseInt(hex, 16) % 900719925474099);
}

function createPaymentGatewayService({ repository, config, logger, metrics, payosFetchFn = null }) {
  const providerQualificationTag = 'SIMULATED_SANDBOX_ADAPTER_LIVE_PAYOS_PENDING_PO_FINANCE';

  function buildLiveAdapterIfConfigured() {
    if (!config || !config.payments || config.payments.payosMode !== 'live') {
      return null;
    }
    return createPayOsLiveAdapter({
      clientId: config.payments.payosClientId,
      apiKey: config.payments.payosApiKey,
      checksumKey: config.payments.payosChecksumKey,
      baseUrl: config.payments.payosApiBaseUrl,
      financeSignoffRef: config.payments.financeLiveSignoffRef,
      fetchFn: payosFetchFn || undefined,
    });
  }

  function createInitialPaymentRecord({ orderId, orderCode, paymentMethod, amountVnd, expiresAt }) {
    const now = formatUtcPlus7Iso(new Date());
    const isPayOs = paymentMethod === PAYMENT_METHODS.PAYOS;
    return {
      id: crypto.randomUUID(),
      orderId,
      method: paymentMethod,
      providerMode: isPayOs ? 'SIMULATED_SANDBOX' : 'COD_LOCAL',
      status: 'PENDING',
      amountVnd: String(amountVnd),
      refundAmountVnd: null,
      transactionId: null,
      refundTransactionId: null,
      providerSequence: 0,
      providerEventAt: null,
      paidAt: null,
      checkoutUrl: isPayOs ? `/orders/${orderId}?sandboxPayos=${encodeURIComponent(orderCode)}` : null,
      expiresAt: expiresAt || null,
      qualificationNotice: isPayOs ? providerQualificationTag : 'COD_LOCAL_NATIVE',
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * ADR-03: Wires payosLiveAdapter.createPaymentLink() into checkout under strict fail-closed gates.
   * Zero-DDL safety rule: MySQL `payments` table currently lacks PAYOS_LIVE ENUM & payment link columns (BLK-06),
   * so PAYOS_MODE=live + STORAGE_DRIVER=mysql fails closed with ZERO_DDL_PAYMENTS_SCHEMA_LIMITATION.
   */
  function buildBankVerificationEngine() {
    const bankQrBin = config && config.payments ? config.payments.bankQrBin : null;
    const bankQrAccountNumber = config && config.payments ? config.payments.bankQrAccountNumber : null;
    if (!bankQrBin || !bankQrAccountNumber) {
      throw new AppError('BANK_QR_BIN and BANK_QR_ACCOUNT_NUMBER are required (fail-closed)', {
        statusCode: 503,
        code: 'BANK_QR_NOT_CONFIGURED',
        publicMessage: 'Thông tin tài khoản nhận VietQR chưa được cấu hình.',
      });
    }
    return createUnifiedPaymentVerificationEngine({
      store: repository,
      expectedBankBin: bankQrBin,
      expectedAccountNumber: bankQrAccountNumber,
      logger,
    });
  }

  async function prepareCheckoutPayment({
    orderId,
    orderCode,
    paymentMethod,
    amountVnd,
    expiresAt,
    returnUrl = null,
    cancelUrl = null,
  }) {
    if (paymentMethod === PAYMENT_METHODS.BANK_TRANSFER_QR) {
      if (!config || !config.features || config.features.bankTransferQr !== true) {
        throw new AppError('BANK_TRANSFER_QR is disabled by feature flag', {
          statusCode: 503,
          code: 'BANK_TRANSFER_QR_DISABLED',
          publicMessage: 'Phương thức chuyển khoản VietQR hiện đang tắt.',
        });
      }
      const bankQrBin = config.payments && config.payments.bankQrBin;
      const bankQrAccountNumber = config.payments && config.payments.bankQrAccountNumber;
      if (!bankQrBin || !bankQrAccountNumber) {
        throw new AppError('BANK_QR_BIN and BANK_QR_ACCOUNT_NUMBER are required (fail-closed)', {
          statusCode: 503,
          code: 'BANK_QR_NOT_CONFIGURED',
          publicMessage: 'Tài khoản nhận chuyển khoản VietQR chưa được cấu hình.',
        });
      }
      const now = formatUtcPlus7Iso(new Date());
      const expiresMs = expiresAt ? Date.parse(expiresAt) : Date.now() + 15 * 60 * 1000;
      const intent = createBankTransferPaymentIntent({
        orderId,
        amountVnd,
        bankBin: bankQrBin,
        accountNumber: bankQrAccountNumber,
        ttlMs: Math.max(60 * 1000, expiresMs - Date.now()),
      });
      return {
        id: crypto.randomUUID(),
        orderId,
        method: PAYMENT_METHODS.BANK_TRANSFER_QR,
        providerMode: 'BANK_QR_AUTO',
        status: 'PENDING',
        amountVnd: String(amountVnd),
        expectedAmountVnd: String(amountVnd),
        refundAmountVnd: null,
        transactionId: null,
        refundTransactionId: null,
        paymentReference: intent.paymentReference,
        qrCode: intent.qrPayload,
        qrPayload: intent.qrPayload,
        bankBin: intent.bankBin,
        beneficiaryAccountMasked: intent.beneficiaryAccountMasked,
        reconciliationSource: 'NONE',
        providerSequence: 0,
        providerEventAt: null,
        paidAt: null,
        checkoutUrl: null,
        expiresAt: expiresAt || intent.expiresAtIso,
        expiresAtMs: expiresAt ? Date.parse(expiresAt) : intent.expiresAtMs,
        qualificationNotice:
          config.features && config.features.bankQrSimulationEnabled === true
            ? 'BANK_QR_TEST_SIMULATED_ONLY'
            : config.nodeEnv === 'production'
              ? 'BANK_QR_PENDING_AUTHORIZED_OWNER_VERIFICATION'
              : 'BANK_QR_DEMO_SYNTHETIC_ONLY',
        createdAt: now,
        updatedAt: now,
      };
    }

    const baseRecord = createInitialPaymentRecord({
      orderId,
      orderCode,
      paymentMethod,
      amountVnd,
      expiresAt,
    });
    if (paymentMethod !== PAYMENT_METHODS.PAYOS || config.payments.payosMode !== 'live') {
      return baseRecord;
    }

    if (config.storage && config.storage.driver === 'mysql') {
      if (!(config.payments && config.payments.payosLiveSchema004Verified === true)) {
        throw new AppError(
          'BLOCKED — ZERO-DDL SCHEMA LIMITATION: MySQL payments table requires verified migration 004 and explicit kill-switch opt-in (PAYOS_LIVE_SCHEMA_004_VERIFIED=true)',
          {
            statusCode: 503,
            code: 'ZERO_DDL_PAYMENTS_SCHEMA_LIMITATION',
            publicMessage:
              'Chế độ PayOS Live đang khóa do chưa xác nhận migration 004 trên database đích.',
          }
        );
      }
      if (!repository || typeof repository.verifyPayOsLiveSchema004 !== 'function') {
        throw new AppError(
          'BLOCKED — PayOS Live schema verifier unavailable; PAYOS_LIVE_SCHEMA_004_VERIFIED env flag is NOT accepted as sole proof',
          {
            statusCode: 503,
            code: 'PAYOS_LIVE_SCHEMA_VERIFIER_UNAVAILABLE',
            publicMessage:
              'Chế độ PayOS Live bị khóa do thiếu bộ kiểm tra schema thực tế trên database.',
          }
        );
      }
      let schemaCheck;
      try {
        schemaCheck = await repository.verifyPayOsLiveSchema004();
      } catch (err) {
        throw new AppError(
          `BLOCKED — PayOS Live schema verification error (${(err && err.code) || 'SCHEMA_QUERY_ERROR'})`,
          {
            statusCode: 503,
            code: 'PAYOS_LIVE_SCHEMA_VERIFICATION_FAILED',
            publicMessage:
              'Không thể xác minh schema migration 004 trên database đích; PayOS Live vẫn bị khóa.',
          }
        );
      }
      if (!schemaCheck || schemaCheck.ok !== true) {
        const summary = Array.isArray(schemaCheck && schemaCheck.reasons)
          ? schemaCheck.reasons.join(', ')
          : (schemaCheck && schemaCheck.code) || 'UNKNOWN_SCHEMA_MISMATCH';
        throw new AppError(
          `BLOCKED — PayOS Live schema mismatch (${summary})`,
          {
            statusCode: 503,
            code: 'PAYOS_LIVE_SCHEMA_MISMATCH',
            publicMessage:
              'Schema database không khớp migration 004 cho PayOS Live; giao dịch live đã bị chặn fail-closed.',
          }
        );
      }
    }

    const adapter = buildLiveAdapterIfConfigured();
    if (!adapter) {
      throw new AppError('PayOS Live adapter unavailable (fail-closed)', {
        statusCode: 503,
        code: 'PAYOS_LIVE_NOT_CONFIGURED',
        publicMessage: 'Cổng thanh toán PayOS Live chưa được cấu hình hợp lệ.',
      });
    }

    const baseUrl = (config.server && config.server.appBaseUrl) || 'https://homedecor.example.vn';
    const numericOrderCode = derivePayOsNumericOrderCode(orderCode);
    const link = await adapter.createPaymentLink({
      orderCodeInt: numericOrderCode,
      amountVnd,
      description: String(orderCode).slice(0, 25),
      returnUrl: returnUrl || `${baseUrl}/payos/return?orderCode=${encodeURIComponent(orderCode)}`,
      cancelUrl: cancelUrl || `${baseUrl}/payos/cancel?orderCode=${encodeURIComponent(orderCode)}`,
    });

    return {
      ...baseRecord,
      providerMode: 'PAYOS_LIVE',
      checkoutUrl: link.checkoutUrl,
      paymentLinkId: link.paymentLinkId,
      qrCode: link.qrCode,
      payosOrderCode: numericOrderCode,
      qualificationNotice: `PAYOS_LIVE_ADAPTER_VERIFIED_MOCK_OR_CONFIGURED:${adapter.financeSignoffRef}`,
    };
  }

  /**
   * ADR-03: Queries PayOS provider status via payosLiveAdapter.getPaymentStatus() for reconciliation & expiry verification.
   */
  async function verifyOrderPaymentStatusWithProvider(order) {
    if (!order || order.paymentMethod !== PAYMENT_METHODS.PAYOS) {
      return { checked: false, reason: 'NOT_PAYOS_ORDER' };
    }
    if (config.payments.payosMode !== 'live') {
      return { checked: false, reason: 'PAYOS_LIVE_DISABLED_SIMULATED_MODE' };
    }
    const adapter = buildLiveAdapterIfConfigured();
    if (!adapter) {
      return { checked: false, reason: 'PAYOS_LIVE_NOT_CONFIGURED' };
    }
    const numericOrderCode = derivePayOsNumericOrderCode(order.orderCode);
    const providerResult = await adapter.getPaymentStatus(numericOrderCode);
    return {
      checked: true,
      orderCode: order.orderCode,
      numericOrderCode,
      providerStatus: providerResult && providerResult.data ? providerResult.data.status : null,
      raw: providerResult,
    };
  }

  /**
   * ADR-06 (FR-C7.4): Secure Admin Manual Payment Reconciliation.
   * Enforces Admin RBAC, mandatory reason & provider evidence ref, exact amount/order/payment identity checks,
   * duplicate/idempotency protection, strict FND-01 state machine (NEVER bypasses transitions), and full audit logging.
   */
  async function manualReconcilePayOsPayment(
    orderId,
    { reason, providerEvidenceRef, expectedAmountVnd, expectedOrderCode, expectedPaymentId = null },
    { actor, correlationId = null }
  ) {
    if (!actor || actor.role !== 'ADMIN') {
      throw new AppError('Admin role required for manual payment reconciliation', {
        statusCode: 403,
        code: 'FORBIDDEN_ADMIN_ONLY',
        publicMessage: 'Chỉ quản trị viên mới được phép thực hiện đối soát thanh toán thủ công.',
      });
    }

    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 10 || cleanReason.length > 300) {
      throw new AppError('Manual payment reconciliation reason must be 10..300 characters', {
        statusCode: 400,
        code: 'INVALID_RECONCILIATION_REASON',
        publicMessage: 'Lý do đối soát thanh toán thủ công phải từ 10 đến 300 ký tự.',
      });
    }

    const cleanEvidenceRef = String(providerEvidenceRef || '').trim();
    if (!MANUAL_EVIDENCE_REF_RE.test(cleanEvidenceRef)) {
      throw new AppError('providerEvidenceRef must be 6..128 alphanumeric/._:- characters', {
        statusCode: 400,
        code: 'INVALID_PROVIDER_EVIDENCE_REF',
        publicMessage: 'Mã bằng chứng sao kê / PayOS không hợp lệ (6–128 ký tự).',
      });
    }

    const cleanOrderCode = String(expectedOrderCode || '').trim();
    const cleanAmountStr = String(expectedAmountVnd || '').trim();
    if (!cleanOrderCode || !/^[1-9][0-9]*$/.test(cleanAmountStr)) {
      throw new AppError('expectedOrderCode and positive whole-VND expectedAmountVnd are required', {
        statusCode: 400,
        code: 'INVALID_RECONCILIATION_IDENTITY',
        publicMessage: 'Cần xác nhận chính xác mã đơn hàng và số tiền nguyên đồng VND.',
      });
    }

    return repository.withTransaction(async (tx) => {
      const bundle = await tx.findOrderById(orderId);
      if (!bundle || !bundle.payment) {
        throw new AppError('Order or payment record not found', {
          statusCode: 404,
          code: 'ORDER_NOT_FOUND',
          publicMessage: 'Không tìm thấy đơn hàng cần đối soát.',
        });
      }

      const { order, payment } = bundle;
      if (order.paymentMethod !== PAYMENT_METHODS.PAYOS) {
        throw new AppError('Manual PayOS payment reconciliation only applies to PAYOS orders', {
          statusCode: 409,
          code: 'ONLY_PAYOS_SUPPORTED',
          publicMessage: 'Đối soát thanh toán thủ công chỉ áp dụng cho đơn PayOS.',
        });
      }

      if (order.orderCode !== cleanOrderCode) {
        throw new AppError('Expected orderCode does not match persisted order', {
          statusCode: 409,
          code: 'ORDER_IDENTITY_MISMATCH',
          publicMessage: 'Mã đơn hàng xác nhận không khớp với đơn hàng trong hệ thống.',
        });
      }

      if (expectedPaymentId !== null && expectedPaymentId !== undefined && String(expectedPaymentId).trim() !== '') {
        if (payment.id !== String(expectedPaymentId).trim()) {
          throw new AppError('Expected paymentId does not match persisted payment', {
            statusCode: 409,
            code: 'PAYMENT_IDENTITY_MISMATCH',
            publicMessage: 'Mã bản ghi thanh toán không khớp với đơn hàng.',
          });
        }
      }

      if (BigInt(order.finalAmountVnd) !== BigInt(cleanAmountStr) || BigInt(payment.amountVnd) !== BigInt(cleanAmountStr)) {
        throw new AppError('Expected amountVnd does not match persisted order/payment amount', {
          statusCode: 409,
          code: 'AMOUNT_IDENTITY_MISMATCH',
          publicMessage: 'Số tiền đối soát không khớp với số tiền của đơn hàng.',
        });
      }

      // Idempotency guard: exact same evidence ref on already PAID order -> safe idempotent replay
      if (order.status === ORDER_STATUSES.PAID && payment.status === 'PAID') {
        if (payment.transactionId === cleanEvidenceRef) {
          return {
            idempotent: true,
            outcome: 'IDEMPOTENT_REPLAY',
            orderId: order.id,
            orderCode: order.orderCode,
            paymentId: payment.id,
            status: order.status,
            paymentStatus: payment.status,
            providerEvidenceRef: cleanEvidenceRef,
          };
        }
        throw new AppError('Order is already PAID under a different provider transaction reference', {
          statusCode: 409,
          code: 'PAYMENT_EVIDENCE_CONFLICT',
          publicMessage: 'Đơn hàng đã được thanh toán với mã giao dịch khác.',
        });
      }

      // DEF-02: Explicit guard against non-PENDING payment rows (e.g. REFUNDED, FAILED, CANCELLED)
      if (payment.status !== 'PENDING') {
        throw new AppError(`Payment status ${payment.status} is not eligible for manual PAID reconciliation`, {
          statusCode: 409,
          code: 'PAYMENT_STATUS_NOT_PENDING',
          publicMessage: `Trạng thái thanh toán hiện tại (${payment.status}) không cho phép đối soát sang PAID.`,
        });
      }

      // Strict FND-01 state machine check (never bypasses CANCELLED/SHIPPING/COMPLETED/REFUNDED)
      let transition;
      try {
        transition = evaluateOrderTransition({
          fromStatus: order.status,
          toStatus: ORDER_STATUSES.PAID,
          paymentMethod: PAYMENT_METHODS.PAYOS,
        });
      } catch (err) {
        throw new AppError(err.message, {
          statusCode: 409,
          code: err.code || 'ILLEGAL_TRANSITION',
          publicMessage: err.message,
        });
      }

      // Prevent reusing same provider evidence reference across two different orders (indexed lookup + DB UNIQUE constraint)
      let duplicateEvidenceOwner = null;
      if (typeof tx.findPaymentByTransactionId === 'function') {
        const existingPayment = await tx.findPaymentByTransactionId(cleanEvidenceRef);
        if (existingPayment && existingPayment.orderId !== order.id) {
          duplicateEvidenceOwner = existingPayment;
        }
      } else {
        const allOrders = await tx.listAllOrders();
        duplicateEvidenceOwner = allOrders.find(
          (b) => b.order.id !== order.id && b.payment && b.payment.transactionId === cleanEvidenceRef
        );
      }
      if (duplicateEvidenceOwner) {
        throw new AppError('providerEvidenceRef already linked to another order', {
          statusCode: 409,
          code: 'DUPLICATE_PROVIDER_EVIDENCE_REF',
          publicMessage: 'Mã bằng chứng giao dịch này đã được sử dụng cho đơn hàng khác.',
        });
      }

      const nowIso = formatUtcPlus7Iso(new Date());
      const autoTracking = order.trackingCode || generateAutoTrackingCode(order.orderCode);
      await tx.updateOrder(order.id, {
        status: ORDER_STATUSES.PAID,
        reconciliationStatus: 'RESOLVED',
        trackingCode: autoTracking,
      });
      try {
        await tx.updatePaymentByOrderId(order.id, {
          status: 'PAID',
          transactionId: cleanEvidenceRef,
          providerSequence: (payment.providerSequence || 0) + 1,
          providerEventAt: nowIso,
          paidAt: nowIso,
        });
      } catch (err) {
        if (
          err &&
          (err.code === 'DUPLICATE_PROVIDER_EVIDENCE_REF' ||
            err.code === 'ER_DUP_ENTRY' ||
            err.errno === 1062)
        ) {
          throw new AppError('providerEvidenceRef already linked to another order', {
            statusCode: 409,
            code: 'DUPLICATE_PROVIDER_EVIDENCE_REF',
            publicMessage: 'Mã bằng chứng giao dịch này đã được sử dụng cho đơn hàng khác.',
          });
        }
        throw err;
      }
      await tx.insertOutboxEvent({
        aggregateType: 'ORDER',
        aggregateId: order.id,
        eventType: 'ORDER_PAID_MANUAL_RECONCILED',
        idempotencyKey: `MANUAL_RECON_PAID:${order.id}:${cleanEvidenceRef}`,
        payload: {
          orderId: order.id,
          orderCode: order.orderCode,
          paymentId: payment.id,
          amountVnd: order.finalAmountVnd,
          providerEvidenceRef: cleanEvidenceRef,
          actorUserId: actor.id,
        },
      });
      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: 'ADMIN_MANUAL_PAYMENT_RECONCILE',
        entityType: 'ORDER',
        entityId: order.id,
        correlationId,
        metadata: {
          orderCode: order.orderCode,
          paymentId: payment.id,
          previousStatus: order.status,
          newStatus: ORDER_STATUSES.PAID,
          transitionId: transition.transitionId,
          amountVnd: order.finalAmountVnd,
          providerEvidenceRef: cleanEvidenceRef,
          reason: cleanReason,
          reconciledAtUtc7: nowIso,
        },
      });

      if (logger) {
        logger.info('admin_manual_payment_reconciled', {
          correlationId,
          orderId: order.id,
          actorUserId: actor.id,
        });
      }

      return {
        idempotent: false,
        outcome: 'RECONCILED_PAID',
        orderId: order.id,
        orderCode: order.orderCode,
        paymentId: payment.id,
        status: ORDER_STATUSES.PAID,
        paymentStatus: 'PAID',
        reconciliationStatus: 'RESOLVED',
        providerEvidenceRef: cleanEvidenceRef,
      };
    });
  }

  function signWebhookPayload(rawBodyString) {
    return computeHmacSha256Hex(rawBodyString, config.payments.payosWebhookSecret);
  }

  /**
   * Processes PayOS webhook strictly following RC-05:
   * - HMAC-SHA256 signature verification against raw canonical payload.
   * - Separates Webhook Event Identity (`webhookEventId` UNIQUE -> duplicate retry returns durable ACK NOOP)
   *   from Payment Transaction Identity (`paymentTransactionId` -> allows valid state progression).
   * - Never infers ordering merely from "higher" state; enforces monotonic `providerSequence` + reconciliation on ambiguity.
   * - Handles Late Webhook on CANCELLED orders via T8 (CANCELLED -> REFUNDED, zero double stock restore, manual reconciliation).
   */
  async function processPayOsWebhook({ rawBody, payload, signatureHeader, correlationId = null }) {
    const canonicalBody = typeof rawBody === 'string' ? rawBody : JSON.stringify(payload || {});
    const sigOk = verifyHmacSha256Hex(canonicalBody, signatureHeader || '', config.payments.payosWebhookSecret);
    if (!sigOk) {
      if (metrics) metrics.increment('webhookSignatureRejectedTotal');
      if (logger) {
        logger.warn('payos_webhook_invalid_signature', { correlationId });
      }
      throw new AppError('Invalid PayOS webhook HMAC signature', {
        statusCode: 401,
        code: 'WEBHOOK_SIGNATURE_INVALID',
        publicMessage: 'Invalid webhook signature',
      });
    }

    const parsed = payOsWebhookSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError('Invalid PayOS webhook schema', {
        statusCode: 400,
        code: 'WEBHOOK_PAYLOAD_INVALID',
        publicMessage: parsed.error.issues[0].message,
      });
    }

    const ev = parsed.data;
    const payloadHash = crypto.createHash('sha256').update(canonicalBody, 'utf8').digest('hex');

    return repository.withTransaction(async (tx) => {
      // 1. Webhook Event Identity deduplication (RC-05 Layer 1)
      const existingEvent = await tx.findWebhookEventById(ev.webhookEventId);
      if (existingEvent) {
        if (metrics) metrics.increment('webhookDuplicateTotal');
        return {
          ack: true,
          outcome: 'DUPLICATE_EVENT_NOOP',
          webhookEventId: ev.webhookEventId,
          orderId: existingEvent.orderId,
          providerMode: 'SIMULATED_SANDBOX',
        };
      }

      const bundle = await tx.findOrderById(ev.orderId);
      if (!bundle || !bundle.payment || bundle.order.paymentMethod !== PAYMENT_METHODS.PAYOS) {
        throw new AppError('Referenced PAYOS order not found', {
          statusCode: 404,
          code: 'ORDER_NOT_FOUND',
          publicMessage: 'Order not found',
        });
      }

      const { order, payment } = bundle;

      // 2. Amount integrity guard (BigInt VND exact equality)
      if (BigInt(ev.amountVnd) !== BigInt(order.finalAmountVnd)) {
        await tx.updateOrder(order.id, { reconciliationStatus: 'MISMATCH_AMOUNT' });
        await tx.recordWebhookEvent({
          ...ev,
          outcome: 'MANUAL_RECONCILIATION',
          payloadHash,
        });
        await tx.insertOutboxEvent({
          aggregateType: 'PAYMENT',
          aggregateId: order.id,
          eventType: 'PAYMENT_AMOUNT_MISMATCH_ALERT',
          idempotencyKey: `WEBHOOK_MISMATCH:${ev.webhookEventId}`,
          payload: { orderId: order.id, webhookEventId: ev.webhookEventId, expectedVnd: order.finalAmountVnd, actualVnd: ev.amountVnd },
        });
        if (metrics) metrics.increment('webhookAcceptedTotal');
        return {
          ack: true,
          outcome: 'MANUAL_RECONCILIATION',
          reason: 'AMOUNT_MISMATCH',
          orderId: order.id,
          providerMode: 'SIMULATED_SANDBOX',
        };
      }

      // 3. Stale event ordering guard (RC-05: rely on providerSequence, never state-rank guessing)
      if (ev.providerSequence <= (payment.providerSequence || 0)) {
        await tx.recordWebhookEvent({
          ...ev,
          outcome: 'STALE_EVENT_IGNORED',
          payloadHash,
        });
        if (metrics) metrics.increment('webhookAcceptedTotal');
        return {
          ack: true,
          outcome: 'STALE_EVENT_IGNORED',
          orderId: order.id,
          providerMode: 'SIMULATED_SANDBOX',
        };
      }

      // 4. Payment Transaction Identity conflict check on distinct transaction IDs
      if (payment.transactionId && payment.transactionId !== ev.paymentTransactionId && ev.eventType === 'PAYMENT_PAID') {
        await tx.updateOrder(order.id, { reconciliationStatus: 'MANUAL_REVIEW' });
        await tx.recordWebhookEvent({
          ...ev,
          outcome: 'MANUAL_RECONCILIATION',
          payloadHash,
        });
        await tx.insertOutboxEvent({
          aggregateType: 'PAYMENT',
          aggregateId: order.id,
          eventType: 'DUPLICATE_PAYMENT_CONFLICT_ALERT',
          idempotencyKey: `WEBHOOK_DUP_TX:${ev.webhookEventId}`,
          payload: { orderId: order.id, existingTx: payment.transactionId, incomingTx: ev.paymentTransactionId },
        });
        if (metrics) metrics.increment('webhookAcceptedTotal');
        return {
          ack: true,
          outcome: 'MANUAL_RECONCILIATION',
          reason: 'DISTINCT_PAYMENT_TRANSACTION_CONFLICT',
          orderId: order.id,
          providerMode: 'SIMULATED_SANDBOX',
        };
      }

      // 5. Evaluate transition per FND-01 closed order state machine
      if (ev.eventType === 'PAYMENT_PAID') {
        // Late Webhook on already-CANCELLED order -> T8 (CANCELLED -> REFUNDED, zero double stock restore!)
        if (order.status === ORDER_STATUSES.CANCELLED) {
          evaluateOrderTransition({
            fromStatus: order.status,
            toStatus: ORDER_STATUSES.REFUNDED,
            paymentMethod: PAYMENT_METHODS.PAYOS,
            isLateWebhook: true,
          });

          await tx.updateOrder(order.id, {
            status: ORDER_STATUSES.REFUNDED,
            isLatePayment: true,
            reconciliationStatus: 'MANUAL_REVIEW',
          });
          await tx.updatePaymentByOrderId(order.id, {
            status: 'REFUNDED',
            transactionId: ev.paymentTransactionId,
            refundAmountVnd: order.finalAmountVnd,
            providerSequence: ev.providerSequence,
            providerEventAt: ev.providerEventAt,
          });
          await tx.recordWebhookEvent({
            ...ev,
            outcome: 'LATE_WEBHOOK_REFUND_T8',
            payloadHash,
          });
          await tx.insertOutboxEvent({
            aggregateType: 'PAYMENT',
            aggregateId: order.id,
            eventType: 'LATE_WEBHOOK_REFUND_T8_TRIGGERED',
            idempotencyKey: `LATE_WEBHOOK_T8:${ev.webhookEventId}`,
            payload: { orderId: order.id, paymentTransactionId: ev.paymentTransactionId, refundAmountVnd: order.finalAmountVnd },
          });
          await tx.appendAuditLog({
            actorUserId: null,
            actorRole: 'PAYOS_WEBHOOK_SANDBOX',
            action: 'PAYOS_LATE_WEBHOOK_T8',
            entityType: 'ORDER',
            entityId: order.id,
            correlationId,
            metadata: { webhookEventId: ev.webhookEventId, paymentTransactionId: ev.paymentTransactionId },
          });
          if (metrics) metrics.increment('webhookAcceptedTotal');
          return {
            ack: true,
            outcome: 'LATE_WEBHOOK_REFUND_T8',
            orderId: order.id,
            newStatus: ORDER_STATUSES.REFUNDED,
            providerMode: 'SIMULATED_SANDBOX',
          };
        }

        // Normal T1: PENDING -> PAID (or idempotent PAID -> PAID)
        const tr = evaluateOrderTransition({
          fromStatus: order.status,
          toStatus: ORDER_STATUSES.PAID,
          paymentMethod: PAYMENT_METHODS.PAYOS,
        });

        const autoTracking = order.trackingCode || generateAutoTrackingCode(order.orderCode);
        await tx.updateOrder(order.id, {
          status: ORDER_STATUSES.PAID,
          reconciliationStatus: 'AUTO_MATCHED',
          trackingCode: autoTracking,
        });
        await tx.updatePaymentByOrderId(order.id, {
          status: 'PAID',
          transactionId: ev.paymentTransactionId,
          providerSequence: ev.providerSequence,
          providerEventAt: ev.providerEventAt,
          paidAt: ev.providerEventAt,
        });
        await tx.recordWebhookEvent({
          ...ev,
          outcome: tr.idempotentNoop ? 'DUPLICATE_EVENT_NOOP' : 'APPLIED',
          payloadHash,
        });
        await tx.insertOutboxEvent({
          aggregateType: 'ORDER',
          aggregateId: order.id,
          eventType: 'ORDER_PAID_CONFIRMED',
          idempotencyKey: `ORDER_PAID:${ev.webhookEventId}`,
          payload: { orderId: order.id, paymentTransactionId: ev.paymentTransactionId, amountVnd: ev.amountVnd },
        });
        await tx.appendAuditLog({
          actorUserId: null,
          actorRole: 'PAYOS_WEBHOOK_SANDBOX',
          action: 'PAYOS_PAYMENT_PAID_T1',
          entityType: 'ORDER',
          entityId: order.id,
          correlationId,
          metadata: { webhookEventId: ev.webhookEventId, paymentTransactionId: ev.paymentTransactionId },
        });
        if (metrics) metrics.increment('webhookAcceptedTotal');
        return {
          ack: true,
          outcome: tr.idempotentNoop ? 'DUPLICATE_EVENT_NOOP' : 'APPLIED',
          orderId: order.id,
          newStatus: ORDER_STATUSES.PAID,
          providerMode: 'SIMULATED_SANDBOX',
        };
      }

      if (ev.eventType === 'PAYMENT_REFUNDED') {
        // Allows same Payment Transaction Identity to progress PAID -> REFUNDED via new webhookEventId (RC-05!)
        if (order.status === ORDER_STATUSES.PAID) {
          evaluateOrderTransition({
            fromStatus: order.status,
            toStatus: ORDER_STATUSES.REFUNDED,
            paymentMethod: PAYMENT_METHODS.PAYOS,
          });
          const restoreDecision = evaluateInventoryRestoreDecision({
            fromStatus: order.status,
            toStatus: ORDER_STATUSES.REFUNDED,
            paymentMethod: PAYMENT_METHODS.PAYOS,
            stockRestoredAt: order.stockRestoredAt,
          });
          await tx.updateOrder(order.id, {
            status: ORDER_STATUSES.REFUNDED,
            reconciliationStatus: 'RESOLVED',
          });
          let restoredStock = false;
          if (restoreDecision.shouldRestoreStock) {
            const guard = await tx.markOrderStockRestoredConditional(order.id);
            if (guard.affectedRows === 1) {
              restoredStock = true;
              const sortedItems = [...bundle.items].sort((a, b) =>
                a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0
              );
              for (const item of sortedItems) {
                const stockAfter = await tx.restoreProductStock(item.productId, item.quantity);
                await tx.appendInventoryLog({
                  productId: item.productId,
                  orderId: order.id,
                  actorUserId: null,
                  deltaQuantity: item.quantity,
                  stockAfter,
                  reason: INVENTORY_LOG_REASONS.ORDER_REFUND,
                  note: `Webhook T5 refund (${ev.webhookEventId})`,
                });
              }
            }
          }
          await tx.updatePaymentByOrderId(order.id, {
            status: 'REFUNDED',
            refundAmountVnd: ev.amountVnd,
            refundTransactionId: `REF-${ev.webhookEventId}`,
            providerSequence: ev.providerSequence,
            providerEventAt: ev.providerEventAt,
          });
          await tx.recordWebhookEvent({
            ...ev,
            outcome: 'APPLIED',
            payloadHash,
          });
          await tx.appendAuditLog({
            actorUserId: null,
            actorRole: 'PAYOS_WEBHOOK_SANDBOX',
            action: 'PAYOS_PAYMENT_REFUNDED_T5',
            entityType: 'ORDER',
            entityId: order.id,
            correlationId,
            metadata: { webhookEventId: ev.webhookEventId, paymentTransactionId: ev.paymentTransactionId, restoredStock },
          });
          if (metrics) metrics.increment('webhookAcceptedTotal');
          return {
            ack: true,
            outcome: 'APPLIED',
            orderId: order.id,
            newStatus: ORDER_STATUSES.REFUNDED,
            restoredStock,
            providerMode: 'SIMULATED_SANDBOX',
          };
        }

        // Any ambiguous state (e.g. COMPLETED where T9 is locked) routes safely to manual reconciliation
        await tx.updateOrder(order.id, { reconciliationStatus: 'MANUAL_REVIEW' });
        await tx.recordWebhookEvent({
          ...ev,
          outcome: 'MANUAL_RECONCILIATION',
          payloadHash,
        });
        if (metrics) metrics.increment('webhookAcceptedTotal');
        return {
          ack: true,
          outcome: 'MANUAL_RECONCILIATION',
          reason: `ORDER_IN_${order.status}_STATE`,
          orderId: order.id,
          providerMode: 'SIMULATED_SANDBOX',
        };
      }

      // PAYMENT_CANCELLED
      await tx.recordWebhookEvent({
        ...ev,
        outcome: 'APPLIED',
        payloadHash,
      });
      if (metrics) metrics.increment('webhookAcceptedTotal');
      return {
        ack: true,
        outcome: 'APPLIED',
        orderId: order.id,
        newStatus: order.status,
        providerMode: 'SIMULATED_SANDBOX',
      };
    });
  }

  function getOfficialWebhookChecksumKey() {
    return config.payments.payosMode === 'live'
      ? config.payments.payosChecksumKey
      : config.payments.payosWebhookSecret;
  }

  function signOfficialWebhookData(dataObj) {
    return signPayOsPaymentWebhookData(dataObj, getOfficialWebhookChecksumKey());
  }

  /**
   * Processes an official PayOS v2 payment webhook envelope (`{ code, desc, success, data, signature }`).
   * - Verifies HMAC-SHA256 strictly on canonicalized `payload.data` (NEVER outer envelope, NEVER payout algo).
   * - Valid signature NEVER auto-marks PAID: validates required fields, currency === 'VND', provider code === '00',
   *   order existence, exact BigInt amount match, reference deduplication, and FND-01 order state transitions.
   */
  async function processPayOsOfficialWebhook({ payload, correlationId = null }) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new AppError('PayOS webhook payload must be a JSON object', {
        statusCode: 400,
        code: 'WEBHOOK_DATA_INVALID',
        publicMessage: 'Invalid webhook envelope',
      });
    }

    if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) {
      throw new AppError('PayOS webhook payload.data object is required', {
        statusCode: 400,
        code: 'WEBHOOK_DATA_INVALID',
        publicMessage: 'Missing required webhook data object',
      });
    }

    const checksumKey = getOfficialWebhookChecksumKey();
    const sigCheck = verifyPayOsWebhookEnvelope(payload, checksumKey);
    if (!sigCheck.valid) {
      if (metrics) metrics.increment('webhookSignatureRejectedTotal');
      if (logger) {
        logger.warn('payos_official_webhook_invalid_signature', {
          correlationId,
          reason: sigCheck.reason,
        });
      }
      throw new AppError(`Invalid PayOS webhook data signature (${sigCheck.reason})`, {
        statusCode: 401,
        code: 'WEBHOOK_SIGNATURE_INVALID',
        publicMessage: 'Invalid webhook signature',
      });
    }

    const parsedData = payOsOfficialWebhookDataSchema.safeParse(payload.data);
    if (!parsedData.success) {
      throw new AppError('Missing or invalid required fields in PayOS webhook data', {
        statusCode: 400,
        code: 'WEBHOOK_DATA_INVALID',
        publicMessage: parsedData.error.issues[0].message,
      });
    }

    const d = parsedData.data;
    const providerModeLabel = config.payments.payosMode === 'live' ? 'PAYOS_LIVE' : 'SIMULATED_SANDBOX';
    const webhookEventId = `payos-v2:${d.reference}:${d.code}`;
    const paymentTransactionId = d.reference;
    const amountVndStr = String(d.amount);
    const payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(payload.data), 'utf8')
      .digest('hex');

    const parseProviderTimestamp = (rawTs) => {
      const s = String(rawTs || '').trim();
      if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
        return `${s.replace(' ', 'T')}.000+07:00`;
      }
      const parsedDate = new Date(s);
      return Number.isNaN(parsedDate.getTime()) ? formatUtcPlus7Iso(new Date()) : formatUtcPlus7Iso(parsedDate);
    };
    const providerEventAtIso = parseProviderTimestamp(d.transactionDateTime);

    return repository.withTransaction(async (tx) => {
      // 1. Deduplication on webhookEventId (transactional, unique PK)
      const existingEvent = await tx.findWebhookEventById(webhookEventId);
      if (existingEvent) {
        if (metrics) metrics.increment('webhookDuplicateTotal');
        return {
          ack: true,
          outcome: 'DUPLICATE_EVENT_NOOP',
          webhookEventId,
          orderId: existingEvent.orderId,
          providerMode: providerModeLabel,
        };
      }

      // 2. Resolve order strictly by orderId, orderCode, or HDS order code embedded in description
      let bundle = null;
      if (d.orderId) {
        bundle = await tx.findOrderById(d.orderId);
      }
      if (!bundle && typeof tx.findOrderByOrderCode === 'function') {
        bundle = await tx.findOrderByOrderCode(String(d.orderCode));
      }
      if (!bundle && typeof tx.findOrderByOrderCode === 'function') {
        const matchCode = String(d.description || '').match(/HDS-\d{8}-[A-F0-9]{6}/i);
        if (matchCode) {
          bundle = await tx.findOrderByOrderCode(matchCode[0].toUpperCase());
        }
      }

      if (!bundle || !bundle.payment || bundle.order.paymentMethod !== PAYMENT_METHODS.PAYOS) {
        throw new AppError('Referenced PAYOS order not found', {
          statusCode: 404,
          code: 'ORDER_NOT_FOUND',
          publicMessage: 'Order not found',
        });
      }

      const { order, payment } = bundle;
      const nextSeq = (payment.providerSequence || 0) + 1;

      const recordManualRecon = async (reason, orderPatch = { reconciliationStatus: 'MANUAL_REVIEW' }) => {
        await tx.updateOrder(order.id, orderPatch);
        await tx.recordWebhookEvent({
          webhookEventId,
          paymentTransactionId,
          orderId: order.id,
          eventType: 'PAYOS_V2_PAYMENT',
          providerSequence: nextSeq,
          providerEventAt: providerEventAtIso,
          amountVnd: amountVndStr,
          outcome: 'MANUAL_RECONCILIATION',
          payloadHash,
        });
        await tx.insertOutboxEvent({
          aggregateType: 'PAYMENT',
          aggregateId: order.id,
          eventType: `PAYOS_V2_${reason}_ALERT`,
          idempotencyKey: `PAYOS_V2_RECON:${webhookEventId}`,
          payload: { orderId: order.id, webhookEventId, reason, amountVnd: amountVndStr, currency: d.currency },
        });
        if (metrics) metrics.increment('webhookAcceptedTotal');
        return {
          ack: true,
          outcome: 'MANUAL_RECONCILIATION',
          reason,
          orderId: order.id,
          orderStatus: order.status,
          providerMode: providerModeLabel,
        };
      };

      // 3. Currency guard (strict VND only)
      if (String(d.currency).toUpperCase() !== 'VND') {
        return recordManualRecon('UNSUPPORTED_CURRENCY');
      }

      // 4. Provider success/code guard (valid signature with failed code MUST NOT mark PAID)
      if (payload.success !== true || String(payload.code) !== '00' || String(d.code) !== '00') {
        return recordManualRecon('PROVIDER_NON_SUCCESS_CODE');
      }

      // 5. Exact whole-VND BigInt amount equality guard
      if (BigInt(amountVndStr) !== BigInt(order.finalAmountVnd)) {
        return recordManualRecon('AMOUNT_MISMATCH', { reconciliationStatus: 'MISMATCH_AMOUNT' });
      }

      // 6. Distinct payment transaction identity conflict guard
      if (payment.transactionId && payment.transactionId !== paymentTransactionId) {
        return recordManualRecon('DISTINCT_PAYMENT_TRANSACTION_CONFLICT');
      }

      // 7. Late Webhook on CANCELLED order -> T8 (CANCELLED -> REFUNDED, zero double stock restore)
      if (order.status === ORDER_STATUSES.CANCELLED) {
        evaluateOrderTransition({
          fromStatus: order.status,
          toStatus: ORDER_STATUSES.REFUNDED,
          paymentMethod: PAYMENT_METHODS.PAYOS,
          isLateWebhook: true,
        });
        await tx.updateOrder(order.id, {
          status: ORDER_STATUSES.REFUNDED,
          isLatePayment: true,
          reconciliationStatus: 'MANUAL_REVIEW',
        });
        await tx.updatePaymentByOrderId(order.id, {
          status: 'REFUNDED',
          transactionId: paymentTransactionId,
          refundAmountVnd: order.finalAmountVnd,
          providerSequence: nextSeq,
          providerEventAt: providerEventAtIso,
        });
        await tx.recordWebhookEvent({
          webhookEventId,
          paymentTransactionId,
          orderId: order.id,
          eventType: 'PAYOS_V2_LATE_PAYMENT',
          providerSequence: nextSeq,
          providerEventAt: providerEventAtIso,
          amountVnd: amountVndStr,
          outcome: 'LATE_WEBHOOK_REFUND_T8',
          payloadHash,
        });
        await tx.appendAuditLog({
          actorUserId: null,
          actorRole: 'PAYOS_V2_WEBHOOK',
          action: 'PAYOS_V2_LATE_WEBHOOK_T8',
          entityType: 'ORDER',
          entityId: order.id,
          correlationId,
          metadata: { webhookEventId, paymentLinkId: d.paymentLinkId },
        });
        if (metrics) metrics.increment('webhookAcceptedTotal');
        return {
          ack: true,
          outcome: 'LATE_WEBHOOK_REFUND_T8',
          orderId: order.id,
          newStatus: ORDER_STATUSES.REFUNDED,
          providerMode: providerModeLabel,
        };
      }

      // 8. Enforce FND-01 Order State Machine (rejects invalid transitions like SHIPPING/COMPLETED/REFUNDED -> PAID)
      let tr;
      try {
        tr = evaluateOrderTransition({
          fromStatus: order.status,
          toStatus: ORDER_STATUSES.PAID,
          paymentMethod: PAYMENT_METHODS.PAYOS,
        });
      } catch (err) {
        throw new AppError(err.message, {
          statusCode: 409,
          code: err.code || 'ILLEGAL_TRANSITION',
          publicMessage: err.message,
        });
      }

      const autoTracking = order.trackingCode || generateAutoTrackingCode(order.orderCode);
      await tx.updateOrder(order.id, {
        status: ORDER_STATUSES.PAID,
        reconciliationStatus: 'AUTO_MATCHED',
        trackingCode: autoTracking,
      });
      await tx.updatePaymentByOrderId(order.id, {
        status: 'PAID',
        transactionId: paymentTransactionId,
        providerSequence: nextSeq,
        providerEventAt: providerEventAtIso,
        paidAt: providerEventAtIso,
      });
      await tx.recordWebhookEvent({
        webhookEventId,
        paymentTransactionId,
        orderId: order.id,
        eventType: 'PAYOS_V2_PAYMENT_PAID',
        providerSequence: nextSeq,
        providerEventAt: providerEventAtIso,
        amountVnd: amountVndStr,
        outcome: tr.idempotentNoop ? 'DUPLICATE_EVENT_NOOP' : 'APPLIED',
        payloadHash,
      });
      await tx.insertOutboxEvent({
        aggregateType: 'ORDER',
        aggregateId: order.id,
        eventType: 'ORDER_PAID_CONFIRMED',
        idempotencyKey: `ORDER_PAID:${webhookEventId}`,
        payload: { orderId: order.id, paymentTransactionId, paymentLinkId: d.paymentLinkId, amountVnd: amountVndStr },
      });
      await tx.appendAuditLog({
        actorUserId: null,
        actorRole: 'PAYOS_V2_WEBHOOK',
        action: 'PAYOS_V2_PAYMENT_PAID_T1',
        entityType: 'ORDER',
        entityId: order.id,
        correlationId,
        metadata: { webhookEventId, paymentLinkId: d.paymentLinkId },
      });
      if (metrics) metrics.increment('webhookAcceptedTotal');
      return {
        ack: true,
        outcome: tr.idempotentNoop ? 'DUPLICATE_EVENT_NOOP' : 'APPLIED',
        orderId: order.id,
        newStatus: ORDER_STATUSES.PAID,
        providerMode: providerModeLabel,
      };
    });
  }

  async function processBankWebhookEvent({ rawBody, signatureHeader, correlationId = null, nowMs = Date.now() }) {
    const webhookSecret = config && config.payments ? config.payments.bankWebhookSecret : null;
    if (!webhookSecret) {
      throw new AppError('Bank webhook endpoint is disabled (BANK_WEBHOOK_SECRET not configured)', {
        statusCode: 503,
        code: 'BANK_WEBHOOK_DISABLED',
        publicMessage: 'Kênh nhận biến động ngân hàng chưa được cấu hình.',
      });
    }
    let normalized;
    try {
      normalized = parseAndVerifyBankWebhook({
        rawBody,
        signatureHeader,
        webhookSecret,
        expectedBankBin: (config.payments && config.payments.bankQrBin) || '',
      });
    } catch (err) {
      throw new AppError(err.message, {
        statusCode: err.statusCode || 400,
        code: err.code || 'BANK_WEBHOOK_ERROR',
        publicMessage: err.message,
      });
    }

    if (!config.features || config.features.bankTransferQr !== true) {
      return {
        accepted: false,
        queued: false,
        reason: 'FEATURE_BANK_TRANSFER_QR_OFF_PENDING_MIGRATION_004',
        sourceEventId: normalized.sourceEventId,
        direction: normalized.direction,
      };
    }

    const engine = buildBankVerificationEngine();
    const res = await engine.processNormalizedEvent(normalized, { nowMs, correlationId });
    if (metrics && res && typeof res.outcome === 'string') {
      if (res.outcome === 'UNTRUSTED_SOURCE') metrics.increment('bankNotifUntrustedTotal');
      else if (res.outcome === 'AMOUNT_MISMATCH') metrics.increment('bankNotifAmountMismatchTotal');
      else if (res.outcome === 'DUPLICATE_SOURCE_EVENT' || res.outcome === 'DUPLICATE_BANK_TX') {
        metrics.increment('bankNotifDuplicateTotal');
      }
    }
    return res;
  }

  async function processGmailNotificationMessage({
    message,
    parserId = null,
    trustedSenders = null,
    correlationId = null,
    nowMs = Date.now(),
  }) {
    if (!config.features || config.features.bankTransferQr !== true) {
      throw new AppError('BANK_TRANSFER_QR is disabled by feature flag', {
        statusCode: 503,
        code: 'BANK_TRANSFER_QR_DISABLED',
        publicMessage: 'Đối soát email ngân hàng đang tắt.',
      });
    }
    const engine = buildBankVerificationEngine();
    const effectiveSenders = Array.isArray(trustedSenders)
      ? trustedSenders
      : (config.payments && config.payments.bankEmailTrustedSenders) || [];
    const effectiveParser =
      parserId || (config.payments && config.payments.bankEmailParserId) || 'generic_vn_bank@v1';

    let normalized;
    try {
      normalized = parseGmailBankNotification({
        message,
        trustedSenders: effectiveSenders,
        expectedBankBin: config.payments.bankQrBin,
        expectedAccountNumber: config.payments.bankQrAccountNumber,
        parserId: effectiveParser,
      });
    } catch (err) {
      throw new AppError(err.message, {
        statusCode: 400,
        code: err.code || 'GMAIL_NOTIFICATION_INVALID',
        publicMessage: err.message,
      });
    }
    const res = await engine.processNormalizedEvent(normalized, { nowMs, correlationId });
    if (metrics && res && typeof res.outcome === 'string') {
      if (res.outcome === 'UNTRUSTED_SOURCE') metrics.increment('bankNotifUntrustedTotal');
      else if (res.outcome === 'AMOUNT_MISMATCH') metrics.increment('bankNotifAmountMismatchTotal');
      else if (res.outcome === 'DUPLICATE_SOURCE_EVENT' || res.outcome === 'DUPLICATE_BANK_TX') {
        metrics.increment('bankNotifDuplicateTotal');
      }
    }
    return res;
  }

  function getPayOsLiveReadinessStatus() {
    const p = (config && config.payments) || {};
    const gates = {
      payosModeIsLive: p.payosMode === 'live',
      payosLiveEnabledFlag: Boolean(p.payosLiveEnabled),
      credentialsConfigured: Boolean(p.payosClientId && p.payosApiKey && p.payosChecksumKey),
      financeSignoffConfigured: Boolean(p.financeLiveSignoffRef),
      schema004VerifiedFlag: Boolean(p.payosLiveSchema004Verified),
    };
    const missingGates = Object.entries(gates)
      .filter(([, ok]) => !ok)
      .map(([name]) => name);
    return {
      mode: p.payosMode || 'simulated',
      liveActive: missingGates.length === 0,
      gates,
      missingGates,
      note:
        missingGates.length === 0
          ? 'All config gates enabled; runtime still verifies information_schema migration 004 before live charges.'
          : 'Fail-closed in SIMULATED mode until real merchant credentials, Finance sign-off ref, and migration 004 verification are provided.',
    };
  }

  return Object.freeze({
    providerQualificationTag,
    getPayOsLiveReadinessStatus,
    derivePayOsNumericOrderCode,
    createInitialPaymentRecord,
    prepareCheckoutPayment,
    verifyOrderPaymentStatusWithProvider,
    manualReconcilePayOsPayment,
    signWebhookPayload,
    signOfficialWebhookData,
    processPayOsWebhook,
    processPayOsOfficialWebhook,
    processBankWebhookEvent,
    processGmailNotificationMessage,
  });
}

module.exports = Object.freeze({
  createPaymentGatewayService,
});
