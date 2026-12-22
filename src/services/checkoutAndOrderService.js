'use strict';

const crypto = require('node:crypto');
const { validateShippingInput } = require('../domain/validationAndSearch');
const { evaluateCheckoutStockPrecheck } = require('../domain/checkoutDemandAndPrecheck');
const {
  ORDER_STATUSES,
  PAYMENT_METHODS,
  evaluateOrderTransition,
} = require('../domain/orderStateMachine');
const {
  INVENTORY_LOG_REASONS,
  evaluateInventoryRestoreDecision,
} = require('../domain/inventoryDecision');
const { computeOrderExpiresAt, formatUtcPlus7Iso } = require('../config/timezone');
const { formatVndDisplay } = require('./catalogService');
const { AppError } = require('../middlewares/errorHandler');

function generateOrderCode() {
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  const stamp = formatUtcPlus7Iso(new Date()).slice(0, 10).replace(/-/g, '');
  return `HDS-${stamp}-${suffix}`;
}

function hashCheckoutRequest({ paymentMethod, shipping, couponCode = '' }) {
  const canonical = JSON.stringify({
    paymentMethod,
    recipientName: shipping.recipientName,
    phone: shipping.phone,
    address: shipping.address,
    province: shipping.province,
    couponCode: String(couponCode || '').trim().toUpperCase(),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function decorateOrderBundle(bundle) {
  if (!bundle) return null;
  return {
    order: {
      ...bundle.order,
      subtotalFormatted: formatVndDisplay(bundle.order.subtotalAmountVnd),
      discountFormatted: formatVndDisplay(bundle.order.discountAmountVnd),
      couponDiscountFormatted: formatVndDisplay(bundle.order.couponDiscountVnd || '0'),
      shippingFeeFormatted: formatVndDisplay(bundle.order.shippingFeeVnd || '0'),
      finalAmountFormatted: formatVndDisplay(bundle.order.finalAmountVnd),
    },
    items: bundle.items.map((it) => ({
      ...it,
      unitPriceFormatted: formatVndDisplay(it.unitPriceSnapshotVnd),
      discountFormatted: formatVndDisplay(it.discountAllocatedVnd),
      finalLineTotalFormatted: formatVndDisplay(it.finalLineTotalVnd),
    })),
    payment: bundle.payment
      ? {
          ...bundle.payment,
          amountFormatted: formatVndDisplay(bundle.payment.amountVnd),
          refundAmountFormatted: bundle.payment.refundAmountVnd
            ? formatVndDisplay(bundle.payment.refundAmountVnd)
            : null,
        }
      : null,
  };
}

function createCheckoutAndOrderService({ repository, cartService, paymentGatewayService, commerceExtrasService = null, config, logger, metrics }) {
  async function checkout(userId, input, { idempotencyKey, correlationId = null } = {}) {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 8 || idempotencyKey.trim().length > 128) {
      throw new AppError('Idempotency-Key header is required (8..128 chars)', {
        statusCode: 400,
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        publicMessage: 'Thiếu khóa chống trùng đơn (Idempotency-Key). Vui lòng tải lại trang thanh toán.',
      });
    }
    const cleanIdemKey = idempotencyKey.trim();

    const paymentMethod = String((input && input.paymentMethod) || 'COD').trim().toUpperCase();
    const bankQrEnabled = Boolean(config && config.features && config.features.bankTransferQr === true);
    if (
      paymentMethod !== PAYMENT_METHODS.COD &&
      paymentMethod !== PAYMENT_METHODS.PAYOS &&
      paymentMethod !== PAYMENT_METHODS.BANK_TRANSFER_QR
    ) {
      throw new AppError('Unsupported payment method', {
        statusCode: 400,
        code: 'INVALID_PAYMENT_METHOD',
        publicMessage: 'Phương thức thanh toán không được hỗ trợ.',
      });
    }
    if (paymentMethod === PAYMENT_METHODS.BANK_TRANSFER_QR && !bankQrEnabled) {
      throw new AppError('BANK_TRANSFER_QR is disabled by feature flag', {
        statusCode: 503,
        code: 'BANK_TRANSFER_QR_DISABLED',
        publicMessage: 'Phương thức chuyển khoản VietQR hiện đang tạm tắt.',
      });
    }

    let shipping;
    try {
      shipping = validateShippingInput({
        recipientName: input && input.recipientName,
        phone: input && input.phone,
        address: input && input.address,
        province: input && input.province,
      });
    } catch (err) {
      throw new AppError(err.message, {
        statusCode: 400,
        code: err.code || 'INVALID_SHIPPING_INPUT',
        publicMessage: err.message,
      });
    }

    const rawCouponCode = input && typeof input.couponCode === 'string' ? input.couponCode.trim().toUpperCase() : '';
    const requestHash = hashCheckoutRequest({ paymentMethod, shipping, couponCode: rawCouponCode });

    const txResult = await repository.withTransaction(async (tx) => {
      // Serialize same-user concurrent idempotency bursts cleanly on InnoDB without blocking other customers
      if (typeof tx.lockUserForUpdate === 'function') {
        await tx.lockUserForUpdate(userId);
      }

      // Layer 1/2 Idempotency check (EDR-112)
      const existingIdem = await tx.findIdempotencyKey(userId, cleanIdemKey);
      if (existingIdem) {
        if (existingIdem.requestHash !== requestHash) {
          throw new AppError('Idempotency key reused with different checkout payload', {
            statusCode: 409,
            code: 'IDEMPOTENCY_KEY_CONFLICT',
            publicMessage: 'Khóa thanh toán đã được dùng cho yêu cầu khác.',
          });
        }
        const existingOrder = await tx.findOrderById(existingIdem.orderId);
        if (metrics) metrics.increment('checkoutIdempotentReplayTotal');
        return { replayed: true, bundle: existingOrder };
      }

      // Read user's cart inside the atomic transaction
      const cartSummary = await cartService.buildCartSummary(userId, tx);
      if (!cartSummary.items || cartSummary.items.length === 0) {
        throw new AppError('Cannot checkout empty cart', {
          statusCode: 400,
          code: 'EMPTY_CART',
          publicMessage: 'Giỏ hàng của bạn đang trống.',
        });
      }

      // Compute shipping zone fee & optional manual coupon discount via BigInt VND (authoritative server-side)
      let appliedCouponCode = null;
      let couponDiscountVnd = '0';
      let shippingFeeVnd = '0';
      let shippingZone = 'INNER_CITY';
      let totalDiscountVnd = cartSummary.discountVnd;
      let finalTotalVnd = cartSummary.finalTotalVnd;

      if (commerceExtrasService) {
        const quote = await commerceExtrasService.quoteCheckout({
          province: shipping.province,
          subtotalVnd: cartSummary.subtotalVnd,
          comboDiscountVnd: cartSummary.discountVnd,
          couponCode: rawCouponCode,
        });
        if (rawCouponCode && !quote.couponValid) {
          throw new AppError(quote.couponReasonCode || 'INVALID_COUPON', {
            statusCode: quote.couponReasonCode === 'COUPON_EXHAUSTED' ? 409 : 400,
            code: quote.couponReasonCode || 'INVALID_COUPON',
            publicMessage: quote.couponMessage || 'Mã giảm giá không hợp lệ.',
          });
        }
        appliedCouponCode = quote.couponCode || null;
        couponDiscountVnd = quote.couponDiscountVnd || '0';
        shippingFeeVnd = quote.shippingFeeVnd || '0';
        shippingZone = quote.shippingZone || 'INNER_CITY';
        totalDiscountVnd = quote.totalDiscountVnd;
        finalTotalVnd = quote.finalTotalVnd;
      }

      const finalAmountBig = BigInt(finalTotalVnd);
      if (finalAmountBig <= 0n) {
        throw new AppError('Zero-VND order rejected by fail-closed policy', {
          statusCode: 400,
          code: 'ZERO_AMOUNT_ORDER_FORBIDDEN',
          publicMessage: 'Đơn hàng phải có tổng thanh toán lớn hơn 0 ₫.',
        });
      }
      if (finalAmountBig > config.payments.merchantContractLimitVnd) {
        throw new AppError('Order exceeds merchant transaction limit', {
          statusCode: 400,
          code: 'MERCHANT_LIMIT_EXCEEDED',
          publicMessage: 'Giá trị đơn hàng vượt hạn mức giao dịch tối đa.',
        });
      }

      // Deterministic SKU demand aggregation & lock order proposal (WP-GREEN-06B)
      const demandLines = cartSummary.items.map((item) => ({
        productId: item.productId,
        quantity: item.quantity,
      }));

      // Acquire locks in deterministic ASCII ASC order (`SELECT ... FOR UPDATE`)
      const distinctIds = Array.from(new Set(demandLines.map((d) => d.productId)));
      const lockedProductsMap = await tx.lockProductsByIdsAsc(distinctIds);

      const snapshotObj = {};
      for (const [pid, prod] of lockedProductsMap.entries()) {
        snapshotObj[pid] = {
          stockQuantity: prod.stockQuantity,
          isDeleted: Boolean(prod.isDeleted),
        };
      }

      const precheck = evaluateCheckoutStockPrecheck(demandLines, snapshotObj);
      if (!precheck.canProceedToTxVerification) {
        if (metrics) metrics.increment('checkoutOversellBlockedTotal');
        const reason = precheck.blockingReasonCodes[0] || 'OVERSELL_DETECTED';
        throw new AppError(`Checkout blocked by authoritative stock verification: ${reason}`, {
          statusCode: 409,
          code: reason === 'DISCONTINUED' ? 'PRODUCT_DISCONTINUED' : 'INSUFFICIENT_STOCK',
          publicMessage:
            reason === 'DISCONTINUED'
              ? 'Một số sản phẩm trong giỏ đã ngừng kinh doanh.'
              : 'Tồn kho sản phẩm đã thay đổi và không đủ cho số lượng bạn chọn.',
        });
      }

      const orderId = crypto.randomUUID();
      const orderCode = generateOrderCode();
      const now = new Date();
      const nowIso = formatUtcPlus7Iso(now);
      const expiresAt = formatUtcPlus7Iso(computeOrderExpiresAt(now));

      // Authoritative conditional deduction in locked ASC order (`stock_quantity >= ?`)
      // Collect ledger records and persist them immediately AFTER `orders` parent row exists (FK fk_inv_logs_order).
      const pendingInventoryLogs = [];
      for (const skuEval of precheck.skuEvaluations) {
        const deduct = await tx.deductProductStockConditional(skuEval.productId, skuEval.totalDemand);
        if (!deduct || deduct.affectedRows !== 1) {
          if (metrics) metrics.increment('checkoutOversellBlockedTotal');
          throw new AppError(`Conditional stock deduction failed for ${skuEval.productId}`, {
            statusCode: 409,
            code: 'INSUFFICIENT_STOCK',
            publicMessage: 'Tồn kho vừa được khách hàng khác đặt hết. Vui lòng kiểm tra lại giỏ hàng.',
          });
        }
        pendingInventoryLogs.push({
          productId: skuEval.productId,
          orderId,
          actorUserId: userId,
          deltaQuantity: -skuEval.totalDemand,
          stockAfter: deduct.stockAfter,
          reason: INVENTORY_LOG_REASONS.CHECKOUT,
          note: `Order ${orderCode}`,
        });
      }

      // Persist order + 6 immutable BIGINT VND snapshots (ADR-LOCK-05)
      const orderRecord = {
        id: orderId,
        orderCode,
        userId,
        status: ORDER_STATUSES.PENDING,
        paymentMethod,
        subtotalAmountVnd: cartSummary.subtotalVnd,
        discountAmountVnd: totalDiscountVnd,
        couponCode: appliedCouponCode,
        couponDiscountVnd,
        shippingFeeVnd,
        shippingZone,
        finalAmountVnd: finalTotalVnd,
        shippingRecipientName: shipping.recipientName,
        shippingPhone: shipping.phone,
        shippingAddress: shipping.address,
        shippingProvince: shipping.province,
        trackingCode: null,
        cancellationReason: null,
        reconciliationStatus: 'NONE',
        isLatePayment: false,
        stockRestoredAt: null,
        expiresAt,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const orderItemsRecords = cartSummary.items.map((line) => ({
        id: crypto.randomUUID(),
        orderId,
        productId: line.productId,
        productNameSnapshot: line.productName,
        comboId: line.comboId || null,
        comboInstanceId: line.comboInstanceId || null,
        quantity: line.quantity,
        unitPriceSnapshotVnd: line.unitPriceVnd,
        discountAllocatedVnd: line.discountAllocatedVnd,
        finalLineTotalVnd: line.finalLineTotalVnd,
        createdAt: nowIso,
      }));

      const paymentIntent =
        typeof paymentGatewayService.prepareCheckoutPayment === 'function'
          ? await paymentGatewayService.prepareCheckoutPayment({
              orderId,
              orderCode,
              paymentMethod,
              amountVnd: finalTotalVnd,
              expiresAt,
            })
          : paymentGatewayService.createInitialPaymentRecord({
              orderId,
              orderCode,
              paymentMethod,
              amountVnd: finalTotalVnd,
              expiresAt,
            });

      const bundle = await tx.createOrderWithItemsAndPayment({
        order: orderRecord,
        items: orderItemsRecords,
        payment: paymentIntent,
      });

      for (const invLog of pendingInventoryLogs) {
        await tx.appendInventoryLog(invLog);
      }

      await tx.createIdempotencyKey({
        userId,
        idempotencyKey: cleanIdemKey,
        requestHash,
        orderId,
        status: 'COMPLETED',
      });

      await tx.clearUserCart(userId);

      // Transactional Outbox event emitted atomically with order creation (RC-03)
      await tx.insertOutboxEvent({
        aggregateType: 'ORDER',
        aggregateId: orderId,
        eventType: 'ORDER_CREATED',
        idempotencyKey: `ORDER_CREATED:${orderId}`,
        payload: {
          orderId,
          orderCode,
          paymentMethod,
          finalAmountVnd: orderRecord.finalAmountVnd,
        },
      });

      await tx.appendAuditLog({
        actorUserId: userId,
        actorRole: 'CUSTOMER',
        action: 'ORDER_CREATED',
        entityType: 'ORDER',
        entityId: orderId,
        correlationId,
        metadata: {
          orderCode,
          paymentMethod,
          finalAmountVnd: orderRecord.finalAmountVnd,
          itemCount: orderItemsRecords.length,
        },
      });

      if (appliedCouponCode && commerceExtrasService && typeof commerceExtrasService.consumeCouponUsageAtomic === 'function') {
        await commerceExtrasService.consumeCouponUsageAtomic(appliedCouponCode, { tx });
      }

      if (metrics) metrics.increment('checkoutSuccessTotal');
      return { replayed: false, bundle };
    });

    if (logger) {
      logger.info(txResult.replayed ? 'checkout_idempotent_replay' : 'checkout_order_created', {
        correlationId,
        userId,
        orderId: txResult.bundle.order.id,
        orderCode: txResult.bundle.order.orderCode,
        paymentMethod: txResult.bundle.order.paymentMethod,
      });
    }

    return {
      replayed: txResult.replayed,
      ...decorateOrderBundle(txResult.bundle),
    };
  }

  async function listUserOrders(userId) {
    const bundles = await repository.listOrdersByUser(userId);
    return bundles.map(decorateOrderBundle);
  }

  async function getOrderForActor(orderId, actor) {
    const bundle = await repository.findOrderById(orderId);
    if (!bundle) {
      throw new AppError('Order not found', { statusCode: 404, code: 'ORDER_NOT_FOUND', publicMessage: 'Không tìm thấy đơn hàng.' });
    }
    if (actor.role !== 'ADMIN' && bundle.order.userId !== actor.id) {
      throw new AppError('Forbidden order access', {
        statusCode: 403,
        code: 'FORBIDDEN_ORDER_ACCESS',
        publicMessage: 'Bạn không có quyền xem đơn hàng này.',
      });
    }
    return decorateOrderBundle(bundle);
  }

  /**
   * Executes a governed state transition (T1..T8) using accepted FND-01 orderStateMachine & inventoryDecision
   * with atomic `WHERE stock_restored_at IS NULL` single-restore enforcement.
   */
  async function transitionOrder(
    orderId,
    {
      toStatus,
      trackingCode = null,
      cancellationReason = null,
      physicalReturnVerified = false,
      isLateWebhook = false,
      actor = { id: null, role: 'SYSTEM' },
      correlationId = null,
    }
  ) {
    const result = await repository.withTransaction(async (tx) => {
      const bundle = await tx.findOrderById(orderId);
      if (!bundle) {
        throw new AppError('Order not found', { statusCode: 404, code: 'ORDER_NOT_FOUND', publicMessage: 'Không tìm thấy đơn hàng.' });
      }

      if (actor.role === 'CUSTOMER') {
        if (bundle.order.userId !== actor.id) {
          throw new AppError('Forbidden order access', { statusCode: 403, code: 'FORBIDDEN_ORDER_ACCESS', publicMessage: 'Không có quyền cập nhật đơn hàng này.' });
        }
        if (toStatus !== ORDER_STATUSES.CANCELLED) {
          throw new AppError('Customers may only cancel PENDING orders', {
            statusCode: 403,
            code: 'CUSTOMER_TRANSITION_FORBIDDEN',
            publicMessage: 'Khách hàng chỉ được hủy đơn hàng đang ở trạng thái chờ xử lý.',
          });
        }
      }

      let transition;
      let restoreDecision;
      try {
        transition = evaluateOrderTransition({
          fromStatus: bundle.order.status,
          toStatus,
          paymentMethod: bundle.order.paymentMethod,
          trackingCode,
          isLateWebhook,
        });

        restoreDecision = evaluateInventoryRestoreDecision({
          fromStatus: bundle.order.status,
          toStatus,
          paymentMethod: bundle.order.paymentMethod,
          trackingCode,
          stockRestoredAt: bundle.order.stockRestoredAt,
          isLateWebhook,
          physicalReturnVerified,
        });
      } catch (err) {
        const statusCode =
          err.code === 'TRACKING_CODE_REQUIRED'
            ? 400
            : err.code === 'TRANSITION_9_UNRESOLVED_PHASE1' ||
                err.code === 'PROPOSED_TRANSITION_NOT_APPROVED' ||
                err.code === 'ILLEGAL_TRANSITION'
              ? 409
              : 400;
        throw new AppError(err.message, {
          statusCode,
          code: err.code || 'ILLEGAL_TRANSITION',
          publicMessage: err.message,
        });
      }

      if (transition.idempotentNoop) {
        return { transition, restoredStock: false, bundle };
      }

      const orderPatch = {
        status: toStatus,
      };
      if (trackingCode) orderPatch.trackingCode = String(trackingCode).trim();
      if (toStatus === ORDER_STATUSES.CANCELLED) {
        orderPatch.cancellationReason =
          cancellationReason || (actor.role === 'CUSTOMER' ? 'CUSTOMER_REQUEST' : 'ADMIN_CANCEL');
      }
      if (toStatus === ORDER_STATUSES.REFUNDED && isLateWebhook) {
        orderPatch.isLatePayment = true;
        orderPatch.reconciliationStatus = 'MANUAL_REVIEW';
      }

      await tx.updateOrder(orderId, orderPatch);

      // Update payment status consistently
      if (toStatus === ORDER_STATUSES.COMPLETED && bundle.order.paymentMethod === PAYMENT_METHODS.COD) {
        await tx.updatePaymentByOrderId(orderId, {
          status: 'PAID',
          paidAt: formatUtcPlus7Iso(new Date()),
        });
      } else if (toStatus === ORDER_STATUSES.CANCELLED) {
        await tx.updatePaymentByOrderId(orderId, { status: 'CANCELLED' });
      } else if (toStatus === ORDER_STATUSES.REFUNDED) {
        await tx.updatePaymentByOrderId(orderId, {
          status: 'REFUNDED',
          refundAmountVnd: bundle.order.finalAmountVnd,
        });
      }

      // Atomic double-restore guard (`WHERE stock_restored_at IS NULL`)
      let restoredStock = false;
      if (restoreDecision.shouldRestoreStock) {
        const guard = await tx.markOrderStockRestoredConditional(orderId);
        if (guard.affectedRows === 1) {
          restoredStock = true;
          const sortedItems = [...bundle.items].sort((a, b) =>
            a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0
          );
          for (const item of sortedItems) {
            const stockAfter = await tx.restoreProductStock(item.productId, item.quantity);
            await tx.appendInventoryLog({
              productId: item.productId,
              orderId,
              actorUserId: actor.id,
              deltaQuantity: item.quantity,
              stockAfter,
              reason: restoreDecision.inventoryLogReason,
              note: `Transition ${transition.transitionId} (${bundle.order.status} -> ${toStatus})`,
            });
          }
        }
      }

      await tx.insertOutboxEvent({
        aggregateType: 'ORDER',
        aggregateId: orderId,
        eventType: `ORDER_${toStatus}`,
        idempotencyKey: `ORDER_TRANSITION:${orderId}:${bundle.order.status}:${toStatus}:${transition.transitionId}`,
        payload: {
          orderId,
          orderCode: bundle.order.orderCode,
          fromStatus: bundle.order.status,
          toStatus,
          transitionId: transition.transitionId,
          restoredStock,
        },
      });

      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: `ORDER_TRANSITION_${transition.transitionId}`,
        entityType: 'ORDER',
        entityId: orderId,
        correlationId,
        metadata: {
          fromStatus: bundle.order.status,
          toStatus,
          trackingCode: orderPatch.trackingCode || null,
          restoredStock,
          restoreReason: restoreDecision.reason,
        },
      });

      const refreshed = await tx.findOrderById(orderId);
      return { transition, restoredStock, bundle: refreshed };
    });

    return {
      transition: result.transition,
      restoredStock: result.restoredStock,
      ...decorateOrderBundle(result.bundle),
    };
  }

  const PENDING_TTL_MS = 15 * 60 * 1000;
  let lastAutoSweepMs = 0;

  function resolveOrderExpiryMs(order) {
    if (!order || order.status !== ORDER_STATUSES.PENDING) return null;
    if (order.paymentMethod === PAYMENT_METHODS.COD && order.trackingCode) return null;
    if (order.expiresAt) {
      const parsed = Date.parse(order.expiresAt);
      if (Number.isFinite(parsed)) return parsed;
    }
    if (order.createdAt) {
      const created = Date.parse(order.createdAt);
      if (Number.isFinite(created)) return created + PENDING_TTL_MS;
    }
    return null;
  }

  function isOrderPendingOverdue(order, nowMs = Date.now()) {
    const expMs = resolveOrderExpiryMs(order);
    return expMs !== null && expMs <= nowMs;
  }

  async function expireSingleOrderIfOverdue(o, { nowMs = Date.now(), correlationId = null } = {}) {
    if (!isOrderPendingOverdue(o, nowMs)) return 'NOT_OVERDUE';
    if (
      o.paymentMethod === PAYMENT_METHODS.BANK_TRANSFER_QR &&
      (o.reconciliationStatus === 'MANUAL_REVIEW' || o.reconciliationStatus === 'MISMATCH_AMOUNT')
    ) {
      await repository.appendAuditLog({
        actorUserId: null,
        actorRole: 'SYSTEM_CRON',
        action: 'BANK_QR_EXPIRY_DEFERRED_MANUAL_REVIEW',
        entityType: 'ORDER',
        entityId: o.id,
        correlationId,
        metadata: { orderCode: o.orderCode, reconciliationStatus: o.reconciliationStatus },
      });
      return 'DEFERRED';
    }
    if (
      o.paymentMethod === PAYMENT_METHODS.PAYOS &&
      config &&
      config.payments &&
      config.payments.payosMode === 'live' &&
      typeof paymentGatewayService.verifyOrderPaymentStatusWithProvider === 'function'
    ) {
      let providerCheck = null;
      try {
        providerCheck = await paymentGatewayService.verifyOrderPaymentStatusWithProvider(o);
      } catch (_) {
        providerCheck = { checked: false, reason: 'PROVIDER_QUERY_ERROR' };
      }
      const provStatus = providerCheck && providerCheck.providerStatus
        ? String(providerCheck.providerStatus).toUpperCase()
        : null;
      if (!providerCheck.checked || provStatus === 'PAID' || (provStatus !== 'CANCELLED' && provStatus !== 'EXPIRED')) {
        await repository.updateOrder(o.id, { reconciliationStatus: 'MANUAL_REVIEW' });
        await repository.appendAuditLog({
          actorUserId: null,
          actorRole: 'SYSTEM_CRON',
          action: 'PAYOS_EXPIRY_DEFERRED_PROVIDER_CHECK',
          entityType: 'ORDER',
          entityId: o.id,
          correlationId,
          metadata: { orderCode: o.orderCode, providerStatus: provStatus, reason: providerCheck.reason || null },
        });
        return 'DEFERRED';
      }
    }
    try {
      await transitionOrder(o.id, {
        toStatus: ORDER_STATUSES.CANCELLED,
        cancellationReason: 'CRON_TIMEOUT_15M',
        actor: { id: null, role: 'SYSTEM_CRON' },
        correlationId,
      });
      return 'EXPIRED';
    } catch (err) {
      if (err && err.code === 'ILLEGAL_TRANSITION') return 'DEFERRED';
      throw err;
    }
  }

  /**
   * Expires ALL overdue undispatched PENDING orders (COD without trackingCode, PAYOS, BANK_TRANSFER_QR)
   * past their 15m TTL via T3 (PENDING -> CANCELLED, cancellationReason='CRON_TIMEOUT_15M').
   */
  async function expireOverduePayOsOrders({ nowMs = Date.now(), correlationId = null } = {}) {
    const allOrders = await repository.listAllOrders();
    const expiredIds = [];
    const deferredForManualReviewIds = [];
    for (const bundle of allOrders) {
      const o = bundle.order;
      const outcome = await expireSingleOrderIfOverdue(o, { nowMs, correlationId });
      if (outcome === 'EXPIRED') expiredIds.push(o.id);
      else if (outcome === 'DEFERRED') deferredForManualReviewIds.push(o.id);
    }
    return {
      expiredCount: expiredIds.length,
      expiredOrderIds: expiredIds,
      deferredForManualReviewCount: deferredForManualReviewIds.length,
      deferredForManualReviewIds,
    };
  }

  async function maybeAutoExpireSingleOrder(orderId, { nowMs = Date.now(), correlationId = null } = {}) {
    try {
      const bundle = await repository.findOrderById(orderId);
      if (!bundle) return 'NOT_FOUND';
      return await expireSingleOrderIfOverdue(bundle.order, { nowMs, correlationId });
    } catch (err) {
      if (logger) logger.warn('auto_expire_single_order_failed', { correlationId, orderId, error: err && err.message });
      return 'ERROR';
    }
  }

  async function maybeSweepOverdueOrdersThrottled({ minIntervalMs = 30000, correlationId = null } = {}) {
    const nowMs = Date.now();
    if (nowMs - lastAutoSweepMs < minIntervalMs) return null;
    lastAutoSweepMs = nowMs;
    try {
      return await expireOverduePayOsOrders({ nowMs, correlationId });
    } catch (err) {
      if (logger) logger.warn('auto_expire_sweep_failed', { correlationId, error: err && err.message });
      return null;
    }
  }

  return Object.freeze({
    checkout,
    listUserOrders,
    getOrderForActor,
    transitionOrder,
    expireOverduePayOsOrders,
    maybeAutoExpireSingleOrder,
    maybeSweepOverdueOrdersThrottled,
    isOrderPendingOverdue,
    resolveOrderExpiryMs,
  });
}

module.exports = Object.freeze({
  createCheckoutAndOrderService,
});
