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

function createCommerceExtrasService({ repository = null, config = null, shippingCarrierAdapter = null } = {}) {
  const extrasSqlEnabled = Boolean(
    config && config.features && config.features.extrasSqlPersistence
  );
  const useRepository = Boolean(
    repository &&
      typeof repository.listCoupons === 'function' &&
      (repository.driver === 'memory' || (repository.driver === 'mysql' && extrasSqlEnabled))
  );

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

  async function createCoupon(rawInput) {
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
      try {
        const saved = await store.createCoupon(record);
        return decorateCoupon(saved);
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
    }

    if (fallbackCoupons.has(code)) {
      throw new AppError('Duplicate coupon code', {
        statusCode: 409,
        code: 'COUPON_ALREADY_EXISTS',
        publicMessage: `Mã giảm giá ${code} đã tồn tại.`,
      });
    }
    fallbackCoupons.set(code, record);
    return decorateCoupon(record);
  }

  async function toggleCouponActive(rawCode, isActive) {
    const code = normalizeCouponCode(rawCode);
    const store = resolveStore();
    if (store) {
      const updated = await store.updateCouponActive(code, isActive);
      if (!updated) {
        throw new AppError('Coupon not found', {
          statusCode: 404,
          code: 'COUPON_NOT_FOUND',
          publicMessage: `Không tìm thấy mã giảm giá ${code}.`,
        });
      }
      return decorateCoupon(updated);
    }

    const existing = fallbackCoupons.get(code);
    if (!existing) {
      throw new AppError('Coupon not found', {
        statusCode: 404,
        code: 'COUPON_NOT_FOUND',
        publicMessage: `Không tìm thấy mã giảm giá ${code}.`,
      });
    }
    existing.isActive = Boolean(isActive);
    return decorateCoupon(existing);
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

  return Object.freeze({
    persistenceMode: useRepository ? (repository.driver === 'mysql' ? 'SQL_PERSISTENT' : 'MEMORY_TRANSACTIONAL') : 'IN_MEMORY_FALLBACK_PRE_005',
    listActiveCouponsPublic,
    listAllCouponsAdmin,
    createCoupon,
    toggleCouponActive,
    consumeCouponUsage: consumeCouponUsageAtomic,
    consumeCouponUsageAtomic,
    quoteCheckout,
    listProductReviews,
    getReviewSummariesMap,
    createProductReview,
  });
}

module.exports = Object.freeze({
  createCommerceExtrasService,
});
