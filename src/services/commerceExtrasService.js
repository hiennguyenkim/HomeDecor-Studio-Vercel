'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const {
  DEFAULT_DEMO_COUPONS,
  SEED_DEMO_REVIEWS,
  calculateShippingFeeVnd,
  normalizeCouponCode,
  evaluateCouponApplication,
  validateReviewInput,
  computeReviewStats,
} = require('../domain/couponAndShipping');
const { formatBigIntStr } = require('../domain/money');
const { formatUtcPlus7Iso } = require('../config/timezone');
const { formatVndDisplay } = require('./catalogService');
const { AppError } = require('../middlewares/errorHandler');

const createCouponSchema = z.object({
  code: z.string().trim().min(3).max(32).regex(/^[A-Za-z0-9_-]+$/),
  title: z.string().trim().min(3).max(140),
  discountType: z.enum(['FIXED_VND', 'PERCENT', 'FREE_SHIPPING']),
  discountValue: z.string().trim().regex(/^[1-9]\d{0,11}$/),
  maxDiscountVnd: z.string().trim().regex(/^[1-9]\d{0,11}$/).optional(),
  minOrderVnd: z.string().trim().regex(/^\d{1,12}$/).default('0'),
  usageLimit: z.coerce.number().int().min(1).max(1000000).default(200),
  expiresAt: z.string().trim().optional(),
});

const updateCouponSchema = z.object({
  title: z.string().trim().min(3).max(140),
  discountType: z.enum(['FIXED_VND', 'PERCENT', 'FREE_SHIPPING']),
  discountValue: z.string().trim().regex(/^[1-9]\d{0,11}$/),
  maxDiscountVnd: z.string().trim().regex(/^[1-9]\d{0,11}$/).optional(),
  minOrderVnd: z.string().trim().regex(/^\d{1,12}$/).default('0'),
  usageLimit: z.coerce.number().int().min(1).max(1000000),
  expiresAt: z.string().trim().optional(),
  isActive: z.boolean().optional(),
});

function createCommerceExtrasService({ repository = null, config = null, shippingCarrierAdapter = null } = {}) {
  const extrasSqlEnabled = Boolean(
    config && config.features && config.features.extrasSqlPersistence
  );
  const useRepository = Boolean(
    repository &&
      typeof repository.listCoupons === 'function' &&
      (repository.driver === 'memory' || (repository.driver === 'mysql' && extrasSqlEnabled))
  );

  async function appendAudit(txOrRepo, { actor = null, action, entityType, entityId, correlationId = null, metadata = {} }) {
    const target = txOrRepo && typeof txOrRepo.appendAuditLog === 'function' ? txOrRepo : repository;
    if (!target || typeof target.appendAuditLog !== 'function') return;
    await target.appendAuditLog({
      actorUserId: actor ? actor.id : null,
      actorRole: actor ? actor.role : 'ADMIN',
      action,
      entityType,
      entityId: String(entityId),
      correlationId,
      metadata,
    });
  }

  // Fallback in-process store ONLY for pre-005 MySQL/TiDB databases (FEATURE_EXTRAS_SQL_PERSISTENCE=false)
  // or standalone unit calls without a repository.
  const fallbackCoupons = new Map(DEFAULT_DEMO_COUPONS.map((c) => [c.code, { ...c }]));
  const fallbackReviews = new Map();
  for (const r of SEED_DEMO_REVIEWS) {
    if (!fallbackReviews.has(r.productId)) fallbackReviews.set(r.productId, []);
    fallbackReviews.get(r.productId).push({ ...r });
  }

  function decorateCoupon(c) {
    return {
      ...c,
      minOrderFormatted: formatVndDisplay(c.minOrderVnd || '0'),
      discountValueFormatted:
        c.discountType === 'PERCENT' ? `${c.discountValue}%` : formatVndDisplay(c.discountValue || '0'),
      maxDiscountFormatted: c.maxDiscountVnd ? formatVndDisplay(c.maxDiscountVnd) : null,
    };
  }

  function resolveStore(tx = null) {
    if (tx && typeof tx.listCoupons === 'function' && useRepository) return tx;
    return useRepository ? repository : null;
  }

  async function listActiveCouponsPublic({ tx = null } = {}) {
    const store = resolveStore(tx);
    if (store) {
      const list = await store.listCoupons({ activeOnly: true });
      return list.map(decorateCoupon);
    }
    const now = Date.now();
    return Array.from(fallbackCoupons.values())
      .filter((c) => c.isActive && (!c.expiresAt || new Date(c.expiresAt).getTime() >= now))
      .map(decorateCoupon);
  }

  async function listAllCouponsAdmin({ tx = null } = {}) {
    const store = resolveStore(tx);
    if (store) {
      const list = await store.listCoupons({ activeOnly: false });
      return list.map(decorateCoupon);
    }
    return Array.from(fallbackCoupons.values())
      .sort((a, b) => a.code.localeCompare(b.code))
      .map(decorateCoupon);
  }

  async function createCoupon(rawInput, { actor = null, correlationId = null } = {}) {
    const parsed = createCouponSchema.safeParse({
      ...rawInput,
      discountValue: rawInput && rawInput.discountValue !== undefined ? String(rawInput.discountValue).trim() : '',
      minOrderVnd:
        rawInput && rawInput.minOrderVnd !== undefined && String(rawInput.minOrderVnd).trim() !== ''
          ? String(rawInput.minOrderVnd).trim()
          : '0',
      maxDiscountVnd:
        rawInput && rawInput.maxDiscountVnd !== undefined && String(rawInput.maxDiscountVnd).trim() !== ''
          ? String(rawInput.maxDiscountVnd).trim()
          : undefined,
    });
    if (!parsed.success) {
      throw new AppError('Invalid coupon payload', {
        statusCode: 400,
        code: 'INVALID_COUPON_INPUT',
        publicMessage: 'Thông tin mã giảm giá chưa hợp lệ (mã 3–32 ký tự chữ/số, giá trị dương).',
      });
    }
    const data = parsed.data;
    const code = normalizeCouponCode(data.code);
    if (data.discountType === 'PERCENT' && Number(data.discountValue) > 90) {
      throw new AppError('Percent coupon cap exceeded', {
        statusCode: 400,
        code: 'INVALID_COUPON_PERCENT',
        publicMessage: 'Mã giảm giá phần trăm không vượt quá 90%.',
      });
    }
    const record = {
      code,
      title: data.title,
      discountType: data.discountType,
      discountValue: data.discountValue,
      maxDiscountVnd: data.maxDiscountVnd || (data.discountType === 'PERCENT' ? '2000000' : data.discountValue),
      minOrderVnd: data.minOrderVnd,
      usageLimit: data.usageLimit,
      usedCount: 0,
      expiresAt: data.expiresAt || '2027-12-31T23:59:59+07:00',
      isActive: true,
    };

    const store = resolveStore();
    if (store) {
      const work = async (tx) => {
        let saved;
        try {
          saved = await tx.createCoupon(record);
        } catch (err) {
          if (err && err.code === 'COUPON_ALREADY_EXISTS') {
            throw new AppError('Duplicate coupon code', {
              statusCode: 409,
              code: 'COUPON_ALREADY_EXISTS',
              publicMessage: `Mã giảm giá ${code} đã tồn tại.`,
            });
          }
          throw err;
        }
        await appendAudit(tx, {
          actor,
          action: 'ADMIN_COUPON_CREATED',
          entityType: 'COUPON',
          entityId: saved.code,
          correlationId,
          metadata: {
            title: saved.title,
            discountType: saved.discountType,
            discountValue: saved.discountValue,
            maxDiscountVnd: saved.maxDiscountVnd,
            minOrderVnd: saved.minOrderVnd,
            usageLimit: saved.usageLimit,
            expiresAt: saved.expiresAt,
          },
        });
        return decorateCoupon(saved);
      };
      return typeof repository.withTransaction === 'function' ? repository.withTransaction(work) : work(store);
    }

    if (fallbackCoupons.has(code)) {
      throw new AppError('Duplicate coupon code', {
        statusCode: 409,
        code: 'COUPON_ALREADY_EXISTS',
        publicMessage: `Mã giảm giá ${code} đã tồn tại.`,
      });
    }
    fallbackCoupons.set(code, record);
    await appendAudit(repository, {
      actor,
      action: 'ADMIN_COUPON_CREATED',
      entityType: 'COUPON',
      entityId: code,
      correlationId,
      metadata: {
        title: record.title,
        discountType: record.discountType,
        discountValue: record.discountValue,
        minOrderVnd: record.minOrderVnd,
        usageLimit: record.usageLimit,
      },
    });
    return decorateCoupon(record);
  }

  async function updateCoupon(rawCode, rawInput, { actor = null, correlationId = null } = {}) {
    const code = normalizeCouponCode(rawCode);
    const parsed = updateCouponSchema.safeParse({
      ...rawInput,
      discountValue: rawInput && rawInput.discountValue !== undefined ? String(rawInput.discountValue).trim() : '',
      minOrderVnd:
        rawInput && rawInput.minOrderVnd !== undefined && String(rawInput.minOrderVnd).trim() !== ''
          ? String(rawInput.minOrderVnd).trim()
          : '0',
      maxDiscountVnd:
        rawInput && rawInput.maxDiscountVnd !== undefined && String(rawInput.maxDiscountVnd).trim() !== ''
          ? String(rawInput.maxDiscountVnd).trim()
          : undefined,
    });
    if (!parsed.success) {
      throw new AppError('Invalid coupon update payload', {
        statusCode: 400,
        code: 'INVALID_COUPON_INPUT',
        publicMessage: 'Thông tin cập nhật mã giảm giá chưa hợp lệ.',
      });
    }
    const data = parsed.data;
    if (data.discountType === 'PERCENT' && Number(data.discountValue) > 90) {
      throw new AppError('Percent coupon cap exceeded', {
        statusCode: 400,
        code: 'INVALID_COUPON_PERCENT',
        publicMessage: 'Mã giảm giá phần trăm không vượt quá 90%.',
      });
    }
    const patch = {
      title: data.title,
      discountType: data.discountType,
      discountValue: data.discountValue,
      maxDiscountVnd: data.maxDiscountVnd || (data.discountType === 'PERCENT' ? '2000000' : data.discountValue),
      minOrderVnd: data.minOrderVnd,
      usageLimit: data.usageLimit,
      expiresAt: data.expiresAt || undefined,
      isActive: data.isActive,
    };

    const store = resolveStore();
    if (store && typeof store.updateCoupon === 'function') {
      const work = async (tx) => {
        const before = await tx.findCouponByCode(code);
        if (!before) {
          throw new AppError('Coupon not found', {
            statusCode: 404,
            code: 'COUPON_NOT_FOUND',
            publicMessage: `Không tìm thấy mã giảm giá ${code}.`,
          });
        }
        let updated;
        try {
          updated = await tx.updateCoupon(code, patch);
        } catch (err) {
          if (err && err.code === 'COUPON_USAGE_LIMIT_BELOW_USED') {
            throw new AppError('usageLimit below usedCount', {
              statusCode: 409,
              code: 'COUPON_USAGE_LIMIT_BELOW_USED',
              publicMessage: `Giới hạn lượt không được nhỏ hơn số lượt đã dùng (${before.usedCount}).`,
            });
          }
          throw err;
        }
        await appendAudit(tx, {
          actor,
          action: 'ADMIN_COUPON_UPDATED',
          entityType: 'COUPON',
          entityId: code,
          correlationId,
          metadata: {
            before: {
              title: before.title,
              discountType: before.discountType,
              discountValue: before.discountValue,
              minOrderVnd: before.minOrderVnd,
              usageLimit: before.usageLimit,
              isActive: before.isActive,
            },
            after: {
              title: updated.title,
              discountType: updated.discountType,
              discountValue: updated.discountValue,
              minOrderVnd: updated.minOrderVnd,
              usageLimit: updated.usageLimit,
              isActive: updated.isActive,
            },
          },
        });
        return decorateCoupon(updated);
      };
      return typeof repository.withTransaction === 'function' ? repository.withTransaction(work) : work(store);
    }

    const existing = fallbackCoupons.get(code);
    if (!existing) {
      throw new AppError('Coupon not found', {
        statusCode: 404,
        code: 'COUPON_NOT_FOUND',
        publicMessage: `Không tìm thấy mã giảm giá ${code}.`,
      });
    }
    if (patch.usageLimit < existing.usedCount) {
      throw new AppError('usageLimit below usedCount', {
        statusCode: 409,
        code: 'COUPON_USAGE_LIMIT_BELOW_USED',
        publicMessage: `Giới hạn lượt không được nhỏ hơn số lượt đã dùng (${existing.usedCount}).`,
      });
    }
    const before = { ...existing };
    Object.assign(existing, {
      title: patch.title,
      discountType: patch.discountType,
      discountValue: patch.discountValue,
      maxDiscountVnd: patch.maxDiscountVnd,
      minOrderVnd: patch.minOrderVnd,
      usageLimit: patch.usageLimit,
      expiresAt: patch.expiresAt || existing.expiresAt,
      isActive: patch.isActive !== undefined ? patch.isActive : existing.isActive,
    });
    await appendAudit(repository, {
      actor,
      action: 'ADMIN_COUPON_UPDATED',
      entityType: 'COUPON',
      entityId: code,
      correlationId,
      metadata: {
        before: { discountValue: before.discountValue, usageLimit: before.usageLimit, isActive: before.isActive },
        after: { discountValue: existing.discountValue, usageLimit: existing.usageLimit, isActive: existing.isActive },
      },
    });
    return decorateCoupon(existing);
  }

  async function toggleCouponActive(rawCode, isActive, { actor = null, correlationId = null } = {}) {
    const code = normalizeCouponCode(rawCode);
    const nextActive = Boolean(isActive);
    const store = resolveStore();
    if (store) {
      const work = async (tx) => {
        const before = await tx.findCouponByCode(code);
        const updated = await tx.updateCouponActive(code, nextActive);
        if (!updated) {
          throw new AppError('Coupon not found', {
            statusCode: 404,
            code: 'COUPON_NOT_FOUND',
            publicMessage: `Không tìm thấy mã giảm giá ${code}.`,
          });
        }
        await appendAudit(tx, {
          actor,
          action: nextActive ? 'ADMIN_COUPON_ACTIVATED' : 'ADMIN_COUPON_DEACTIVATED',
          entityType: 'COUPON',
          entityId: code,
          correlationId,
          metadata: {
            beforeActive: before ? Boolean(before.isActive) : null,
            afterActive: nextActive,
          },
        });
        return decorateCoupon(updated);
      };
      return typeof repository.withTransaction === 'function' ? repository.withTransaction(work) : work(store);
    }

    const existing = fallbackCoupons.get(code);
    if (!existing) {
      throw new AppError('Coupon not found', {
        statusCode: 404,
        code: 'COUPON_NOT_FOUND',
        publicMessage: `Không tìm thấy mã giảm giá ${code}.`,
      });
    }
    const beforeActive = Boolean(existing.isActive);
    existing.isActive = nextActive;
    await appendAudit(repository, {
      actor,
      action: nextActive ? 'ADMIN_COUPON_ACTIVATED' : 'ADMIN_COUPON_DEACTIVATED',
      entityType: 'COUPON',
      entityId: code,
      correlationId,
      metadata: { beforeActive, afterActive: nextActive },
    });
    return decorateCoupon(existing);
  }

  async function deleteCoupon(rawCode, { actor = null, correlationId = null } = {}) {
    const code = normalizeCouponCode(rawCode);
    const store = resolveStore();
    if (store && typeof store.deleteCoupon === 'function') {
      const work = async (tx) => {
        let deleted;
        try {
          deleted = await tx.deleteCoupon(code);
        } catch (err) {
          if (err && err.code === 'COUPON_IN_USE') {
            throw new AppError('Coupon already used in orders', {
              statusCode: 409,
              code: 'COUPON_IN_USE',
              publicMessage: `Mã ${code} đã được sử dụng trong đơn hàng nên không thể xóa vĩnh viễn. Hãy bấm "Tạm ngưng" để bảo toàn lịch sử tài chính.`,
            });
          }
          throw err;
        }
        if (!deleted) {
          throw new AppError('Coupon not found', {
            statusCode: 404,
            code: 'COUPON_NOT_FOUND',
            publicMessage: `Không tìm thấy mã giảm giá ${code}.`,
          });
        }
        await appendAudit(tx, {
          actor,
          action: 'ADMIN_COUPON_DELETED',
          entityType: 'COUPON',
          entityId: code,
          correlationId,
          metadata: {
            deletedSnapshot: {
              title: deleted.title,
              discountType: deleted.discountType,
              discountValue: deleted.discountValue,
              minOrderVnd: deleted.minOrderVnd,
              usageLimit: deleted.usageLimit,
              usedCount: deleted.usedCount,
            },
          },
        });
        return { deleted: true, code };
      };
      return typeof repository.withTransaction === 'function' ? repository.withTransaction(work) : work(store);
    }

    const existing = fallbackCoupons.get(code);
    if (!existing) {
      throw new AppError('Coupon not found', {
        statusCode: 404,
        code: 'COUPON_NOT_FOUND',
        publicMessage: `Không tìm thấy mã giảm giá ${code}.`,
      });
    }
    if (Number(existing.usedCount || 0) > 0) {
      throw new AppError('Coupon already used in orders', {
        statusCode: 409,
        code: 'COUPON_IN_USE',
        publicMessage: `Mã ${code} đã được sử dụng trong đơn hàng nên không thể xóa vĩnh viễn. Hãy bấm "Tạm ngưng" để bảo toàn lịch sử tài chính.`,
      });
    }
    fallbackCoupons.delete(code);
    await appendAudit(repository, {
      actor,
      action: 'ADMIN_COUPON_DELETED',
      entityType: 'COUPON',
      entityId: code,
      correlationId,
      metadata: {
        deletedSnapshot: {
          title: existing.title,
          discountType: existing.discountType,
          discountValue: existing.discountValue,
        },
      },
    });
    return { deleted: true, code };
  }

  /**
   * Atomically increments used_count ONLY when coupon is active, unexpired, and used_count < usage_limit.
   * Throws 409 COUPON_EXHAUSTED so the caller's checkout transaction rolls back cleanly.
   */
  async function consumeCouponUsageAtomic(rawCode, { tx = null } = {}) {
    const code = normalizeCouponCode(rawCode);
    if (!code) return false;
    const store = resolveStore(tx);
    if (store) {
      const ok = await store.consumeCouponUsageAtomic(code);
      if (!ok) {
        throw new AppError('Coupon exhausted or inactive during concurrent checkout', {
          statusCode: 409,
          code: 'COUPON_EXHAUSTED',
          publicMessage: `Mã giảm giá ${code} đã hết lượt hoặc không còn hiệu lực.`,
        });
      }
      return true;
    }

    const existing = fallbackCoupons.get(code);
    if (
      !existing ||
      !existing.isActive ||
      (existing.expiresAt && new Date(existing.expiresAt).getTime() < Date.now()) ||
      existing.usedCount >= existing.usageLimit
    ) {
      throw new AppError('Coupon exhausted or inactive during concurrent checkout', {
        statusCode: 409,
        code: 'COUPON_EXHAUSTED',
        publicMessage: `Mã giảm giá ${code} đã hết lượt hoặc không còn hiệu lực.`,
      });
    }
    existing.usedCount += 1;
    return true;
  }

  async function quoteCheckout({ province = '', address = '', weightGrams = 15000, subtotalVnd = '0', comboDiscountVnd = '0', couponCode = '', tx = null } = {}) {
    const subBig = BigInt(subtotalVnd || 0);
    const comboDiscBig = BigInt(comboDiscountVnd || 0);
    const netMerchBig = subBig > comboDiscBig ? subBig - comboDiscBig : 0n;

    const shipping = shippingCarrierAdapter && typeof shippingCarrierAdapter.quoteShipping === 'function'
      ? await shippingCarrierAdapter.quoteShipping({
          province,
          address,
          netMerchandiseVnd: netMerchBig,
          weightGrams,
        })
      : {
          ...calculateShippingFeeVnd(province, netMerchBig),
          provider: 'DEMO_ZONE',
          isLiveCarrierQuote: false,
          carrierFallbackReason: null,
          carrierNotice: 'Ước tính vùng (Demo) — chưa bật API GHN/GHTK thật.',
        };
    const shipBig = BigInt(shipping.shippingFeeVnd);

    const normalizedCode = normalizeCouponCode(couponCode);
    let couponResult = {
      applied: false,
      code: null,
      valid: true,
      reasonCode: null,
      reasonVi: null,
      couponDiscountVnd: '0',
      shippingDiscountVnd: '0',
    };

    if (normalizedCode) {
      const store = resolveStore(tx);
      const coupon = store
        ? await store.findCouponByCode(normalizedCode)
        : fallbackCoupons.get(normalizedCode) || null;
      const evalRes = evaluateCouponApplication({
        coupon,
        netMerchandiseVnd: netMerchBig,
        shippingFeeVnd: shipBig,
      });
      couponResult = {
        applied: evalRes.valid,
        code: evalRes.valid ? normalizedCode : null,
        requestedCode: normalizedCode,
        ...evalRes,
      };
    }

    const couponDiscBig = BigInt(couponResult.couponDiscountVnd || 0);
    const shipDiscBig = BigInt(couponResult.shippingDiscountVnd || 0);
    const effectiveShippingBig = shipBig > shipDiscBig ? shipBig - shipDiscBig : 0n;
    const totalDiscountBig = comboDiscBig + couponDiscBig;
    const finalTotalBig = (netMerchBig > couponDiscBig ? netMerchBig - couponDiscBig : 0n) + effectiveShippingBig;

    return {
      subtotalVnd: formatBigIntStr(subBig),
      subtotalFormatted: formatVndDisplay(subBig),
      comboDiscountVnd: formatBigIntStr(comboDiscBig),
      comboDiscountFormatted: formatVndDisplay(comboDiscBig),
      couponCode: couponResult.code,
      couponApplied: couponResult.applied,
      couponValid: couponResult.valid,
      couponReasonCode: couponResult.reasonCode,
      couponMessage: couponResult.reasonVi,
      couponDiscountVnd: formatBigIntStr(couponDiscBig),
      couponDiscountFormatted: formatVndDisplay(couponDiscBig),
      shippingZone: shipping.zone,
      shippingZoneLabel: shipping.zoneLabel,
      shippingProvider: shipping.provider || 'DEMO_ZONE',
      isLiveCarrierQuote: Boolean(shipping.isLiveCarrierQuote),
      shippingCarrierNotice: shipping.carrierNotice || null,
      shippingFeeRawVnd: formatBigIntStr(shipBig),
      shippingDiscountVnd: formatBigIntStr(shipDiscBig),
      shippingFeeVnd: formatBigIntStr(effectiveShippingBig),
      shippingFeeFormatted: formatVndDisplay(effectiveShippingBig),
      totalDiscountVnd: formatBigIntStr(totalDiscountBig),
      totalDiscountFormatted: formatVndDisplay(totalDiscountBig),
      finalTotalVnd: formatBigIntStr(finalTotalBig),
      finalTotalFormatted: formatVndDisplay(finalTotalBig),
    };
  }

  async function listProductReviews(productId) {
    const store = resolveStore();
    if (store) {
      const list = await store.listProductReviews(productId);
      return {
        reviews: list,
        stats: computeReviewStats(list),
      };
    }
    const list = (fallbackReviews.get(productId) || [])
      .slice()
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return {
      reviews: list,
      stats: computeReviewStats(list),
    };
  }

  async function getReviewSummariesMap() {
    const store = resolveStore();
    if (store) {
      const all = await store.listAllProductReviews();
      const grouped = new Map();
      for (const r of all) {
        if (!grouped.has(r.productId)) grouped.set(r.productId, []);
        grouped.get(r.productId).push(r);
      }
      const map = {};
      for (const [productId, list] of grouped.entries()) {
        map[productId] = computeReviewStats(list);
      }
      return map;
    }
    const map = {};
    for (const [productId, list] of fallbackReviews.entries()) {
      map[productId] = computeReviewStats(list);
    }
    return map;
  }

  async function createProductReview({ productId, user, input, hasPurchased = false }) {
    if (!user || !user.id) {
      throw new AppError('Authentication required to review', {
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        publicMessage: 'Vui lòng đăng nhập để gửi đánh giá sản phẩm.',
      });
    }
    let validated;
    try {
      validated = validateReviewInput(input);
    } catch (err) {
      throw new AppError(err.message, {
        statusCode: err.statusCode || 400,
        code: err.code || 'INVALID_REVIEW',
        publicMessage: err.message,
      });
    }
    const record = {
      id: `rev-${crypto.randomUUID().slice(0, 8)}`,
      productId,
      userId: user.id,
      authorName: user.fullName || 'Khách hàng',
      rating: validated.rating,
      comment: validated.comment,
      verifiedPurchase: Boolean(hasPurchased),
      createdAt: formatUtcPlus7Iso(new Date()),
    };

    const store = resolveStore();
    if (store) {
      try {
        const saved = await store.createProductReview(record);
        const list = await store.listProductReviews(productId);
        return {
          review: saved,
          stats: computeReviewStats(list),
        };
      } catch (err) {
        if (err && err.code === 'DUPLICATE_REVIEW') {
          throw new AppError('Duplicate review for product and user', {
            statusCode: 409,
            code: 'DUPLICATE_REVIEW',
            publicMessage: 'Bạn đã gửi đánh giá cho sản phẩm này rồi.',
          });
        }
        throw err;
      }
    }

    const list = fallbackReviews.get(productId) || [];
    if (list.some((r) => r.userId && r.userId === user.id)) {
      throw new AppError('Duplicate review for product and user', {
        statusCode: 409,
        code: 'DUPLICATE_REVIEW',
        publicMessage: 'Bạn đã gửi đánh giá cho sản phẩm này rồi.',
      });
    }
    list.push(record);
    fallbackReviews.set(productId, list);
    return {
      review: record,
      stats: computeReviewStats(list),
    };
  }

  async function listAllReviewsAdmin() {
    const store = resolveStore();
    if (store && typeof store.listAllProductReviews === 'function') {
      const all = await store.listAllProductReviews();
      return all
        .slice()
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    }
    const merged = [];
    for (const list of fallbackReviews.values()) {
      merged.push(...list);
    }
    return merged.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  async function deleteProductReview(reviewId, { actor = null, correlationId = null } = {}) {
    const id = String(reviewId || '').trim();
    if (!id) {
      throw new AppError('Review ID required', { statusCode: 400, code: 'INVALID_REVIEW_ID', publicMessage: 'Mã đánh giá không hợp lệ.' });
    }
    const store = resolveStore();
    if (store && typeof store.deleteProductReview === 'function') {
      const work = async (tx) => {
        const deleted = await tx.deleteProductReview(id);
        if (!deleted) {
          throw new AppError('Review not found', { statusCode: 404, code: 'REVIEW_NOT_FOUND', publicMessage: 'Không tìm thấy đánh giá.' });
        }
        await appendAudit(tx, {
          actor,
          action: 'ADMIN_REVIEW_DELETED',
          entityType: 'REVIEW',
          entityId: id,
          correlationId,
          metadata: {
            productId: deleted.productId,
            authorName: deleted.authorName,
            rating: deleted.rating,
            commentSnippet: String(deleted.comment || '').slice(0, 80),
          },
        });
        return { deleted: true, reviewId: id };
      };
      return typeof repository.withTransaction === 'function' ? repository.withTransaction(work) : work(store);
    }
    for (const [productId, list] of fallbackReviews.entries()) {
      const idx = list.findIndex((r) => r.id === id);
      if (idx !== -1) {
        const [deleted] = list.splice(idx, 1);
        await appendAudit(repository, {
          actor,
          action: 'ADMIN_REVIEW_DELETED',
          entityType: 'REVIEW',
          entityId: id,
          correlationId,
          metadata: { productId, authorName: deleted.authorName, rating: deleted.rating },
        });
        return { deleted: true, reviewId: id };
      }
    }
    throw new AppError('Review not found', { statusCode: 404, code: 'REVIEW_NOT_FOUND', publicMessage: 'Không tìm thấy đánh giá.' });
  }

  return Object.freeze({
    persistenceMode: useRepository ? (repository.driver === 'mysql' ? 'SQL_PERSISTENT' : 'MEMORY_TRANSACTIONAL') : 'IN_MEMORY_FALLBACK_PRE_005',
    listActiveCouponsPublic,
    listAllCouponsAdmin,
    createCoupon,
    updateCoupon,
    toggleCouponActive,
    deleteCoupon,
    consumeCouponUsage: consumeCouponUsageAtomic,
    consumeCouponUsageAtomic,
    quoteCheckout,
    listProductReviews,
    listAllReviewsAdmin,
    deleteProductReview,
    getReviewSummariesMap,
    createProductReview,
  });
}

module.exports = Object.freeze({
  createCommerceExtrasService,
});
