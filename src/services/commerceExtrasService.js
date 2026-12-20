'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const {
  DEFAULT_DEMO_COUPONS,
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

const SEED_DEMO_REVIEWS = Object.freeze([
  { id: 'rev-01', productId: 'p-01', authorName: 'Trần Hoàng Nam', rating: 5, comment: 'Khung gỗ sồi chắc chắn, vải bố linen mát và rất hợp phòng khách 22m² nhà mình.', verifiedPurchase: true, createdAt: '2026-12-10T09:15:00+07:00' },
  { id: 'rev-02', productId: 'p-01', authorName: 'Lê Thu Hà', rating: 5, comment: 'Mình dùng Studio 2.5D đo thử trước khi đặt, giao hàng lắp xong vừa khít lối đi.', verifiedPurchase: true, createdAt: '2026-12-14T14:22:00+07:00' },
  { id: 'rev-03', productId: 'p-02', authorName: 'Phạm Quốc Huy', rating: 4, comment: 'Sofa gọn gàng cho chung cư 1PN, ngồi êm nhưng nên kèm gối tựa lưng thêm.', verifiedPurchase: true, createdAt: '2026-12-12T18:05:00+07:00' },
  { id: 'rev-04', productId: 'p-03', authorName: 'Nguyễn Thảo Vy', rating: 5, comment: 'Mặt gỗ bo tròn an toàn cho nhà có bé nhỏ, nước sơn mờ nhìn rất tự nhiên.', verifiedPurchase: true, createdAt: '2026-12-11T10:30:00+07:00' },
  { id: 'rev-05', productId: 'p-04', authorName: 'Đỗ Minh Khoa', rating: 5, comment: 'Mặt đá ceramic dễ lau chùi, không bị ố cà phê. Rất hài lòng với tầm giá.', verifiedPurchase: true, createdAt: '2026-12-15T16:40:00+07:00' },
  { id: 'rev-06', productId: 'p-06', authorName: 'Võ Ngọc Hân', rating: 5, comment: 'Ghế bouclé ngồi đọc sách rất thoải mái, tựa lưng ôm dáng.', verifiedPurchase: true, createdAt: '2026-12-16T08:50:00+07:00' },
  { id: 'rev-07', productId: 'p-07', authorName: 'Bùi Đức Anh', rating: 5, comment: 'Giường mộng gỗ kín, nằm không hề kêu cọt kẹt.', verifiedPurchase: true, createdAt: '2026-12-13T11:20:00+07:00' },
  { id: 'rev-08', productId: 'p-13', authorName: 'Ngô Khánh Linh', rating: 4, comment: 'Bàn ăn mặt đá sáng nhà, 6 ghế xếp gọn gàng.', verifiedPurchase: true, createdAt: '2026-12-17T19:00:00+07:00' },
  { id: 'rev-09', productId: 'p-18', authorName: 'Phan Tuấn Kiệt', rating: 5, comment: 'Ánh đèn vàng 3000K ấm áp, đế đá nặng nên đặt cạnh sofa rất vững.', verifiedPurchase: true, createdAt: '2026-12-18T20:10:00+07:00' },
  { id: 'rev-10', productId: 'p-19', authorName: 'Hồ Bảo Trâm', rating: 5, comment: 'Cây trang trí chậu gốm men mờ nhìn sang, không cần tưới nước mỗi ngày.', verifiedPurchase: false, createdAt: '2026-12-19T09:05:00+07:00' },
]);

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

function createCommerceExtrasService() {
  const coupons = new Map();
  for (const c of DEFAULT_DEMO_COUPONS) {
    coupons.set(c.code, { ...c });
  }

  const reviewsByProduct = new Map();
  for (const r of SEED_DEMO_REVIEWS) {
    if (!reviewsByProduct.has(r.productId)) reviewsByProduct.set(r.productId, []);
    reviewsByProduct.get(r.productId).push({ ...r });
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

  function listActiveCouponsPublic() {
    const now = Date.now();
    return Array.from(coupons.values())
      .filter((c) => c.isActive && (!c.expiresAt || new Date(c.expiresAt).getTime() >= now))
      .map(decorateCoupon);
  }

  function listAllCouponsAdmin() {
    return Array.from(coupons.values())
      .sort((a, b) => a.code.localeCompare(b.code))
      .map(decorateCoupon);
  }

  function createCoupon(rawInput) {
    const parsed = createCouponSchema.safeParse({
      ...rawInput,
      discountValue: rawInput && rawInput.discountValue !== undefined ? String(rawInput.discountValue).trim() : '',
      minOrderVnd: rawInput && rawInput.minOrderVnd !== undefined && String(rawInput.minOrderVnd).trim() !== '' ? String(rawInput.minOrderVnd).trim() : '0',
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
    if (coupons.has(code)) {
      throw new AppError('Duplicate coupon code', {
        statusCode: 409,
        code: 'COUPON_ALREADY_EXISTS',
        publicMessage: `Mã giảm giá ${code} đã tồn tại.`,
      });
    }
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
    coupons.set(code, record);
    return decorateCoupon(record);
  }

  function toggleCouponActive(rawCode, isActive) {
    const code = normalizeCouponCode(rawCode);
    const existing = coupons.get(code);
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

  function consumeCouponUsage(rawCode) {
    const code = normalizeCouponCode(rawCode);
    if (!code) return;
    const existing = coupons.get(code);
    if (existing) existing.usedCount += 1;
  }

  function quoteCheckout({ province = '', subtotalVnd = '0', comboDiscountVnd = '0', couponCode = '' } = {}) {
    const subBig = BigInt(subtotalVnd || 0);
    const comboDiscBig = BigInt(comboDiscountVnd || 0);
    const netMerchBig = subBig > comboDiscBig ? subBig - comboDiscBig : 0n;

    const shipping = calculateShippingFeeVnd(province, netMerchBig);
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
      const coupon = coupons.get(normalizedCode) || null;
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

  function listProductReviews(productId) {
    const list = (reviewsByProduct.get(productId) || [])
      .slice()
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return {
      reviews: list,
      stats: computeReviewStats(list),
    };
  }

  function getReviewSummariesMap() {
    const map = {};
    for (const [productId, list] of reviewsByProduct.entries()) {
      map[productId] = computeReviewStats(list);
    }
    return map;
  }

  function createProductReview({ productId, user, input, hasPurchased = false }) {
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
    if (!reviewsByProduct.has(productId)) reviewsByProduct.set(productId, []);
    reviewsByProduct.get(productId).push(record);
    return {
      review: record,
      stats: computeReviewStats(reviewsByProduct.get(productId)),
    };
  }

  return Object.freeze({
    listActiveCouponsPublic,
    listAllCouponsAdmin,
    createCoupon,
    toggleCouponActive,
    consumeCouponUsage,
    quoteCheckout,
    listProductReviews,
    getReviewSummariesMap,
    createProductReview,
  });
}

module.exports = Object.freeze({
  createCommerceExtrasService,
});
