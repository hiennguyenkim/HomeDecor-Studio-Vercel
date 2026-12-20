'use strict';

const { normalizeSearchText } = require('./validationAndSearch');
const { formatBigIntStr } = require('./money');

const FREE_SHIPPING_CITIES = Object.freeze([
  'ho chi minh',
  'tp ho chi minh',
  'tp hcm',
  'tphcm',
  'hcm',
  'sai gon',
  'ha noi',
  'tp ha noi',
  'hn',
]);

const TIER2_PROVINCES = Object.freeze([
  'binh duong',
  'dong nai',
  'long an',
  'tay ninh',
  'ba ria vung tau',
  'vung tau',
  'tien giang',
  'hai phong',
  'bac ninh',
  'hung yen',
  'hai duong',
  'vinh phuc',
  'can tho',
]);

const SHIPPING_TIER2_FEE_VND = 150000n;
const SHIPPING_TIER2_FREE_MIN_VND = 15000000n;
const SHIPPING_TIER3_FEE_VND = 250000n;
const SHIPPING_TIER3_FREE_MIN_VND = 20000000n;

function normalizeProvinceKey(rawProvince) {
  return normalizeSearchText(String(rawProvince || ''))
    .replace(/[.,/\\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function calculateShippingFeeVnd(province, netMerchandiseVnd) {
  const netBig = BigInt(netMerchandiseVnd || 0);
  const key = normalizeProvinceKey(province);
  if (!key) {
    return {
      zone: 'INNER_CITY',
      zoneLabel: 'Chưa xác định khu vực (tạm tính nội thành)',
      shippingFeeVnd: '0',
      isFree: true,
    };
  }
  const isInner = FREE_SHIPPING_CITIES.some((c) => key === c || key.includes(c));
  if (isInner) {
    return {
      zone: 'INNER_CITY',
      zoneLabel: 'Nội thành TP.HCM / Hà Nội (Miễn phí giao lắp)',
      shippingFeeVnd: '0',
      isFree: true,
    };
  }
  const isTier2 = TIER2_PROVINCES.some((c) => key === c || key.includes(c));
  if (isTier2) {
    const isFree = netBig >= SHIPPING_TIER2_FREE_MIN_VND;
    return {
      zone: 'NEAR_REGION',
      zoneLabel: isFree
        ? 'Tỉnh lân cận (Miễn phí đơn từ 15.000.000 ₫)'
        : 'Tỉnh lân cận (Phí demo khu vực)',
      shippingFeeVnd: isFree ? '0' : formatBigIntStr(SHIPPING_TIER2_FEE_VND),
      isFree,
    };
  }
  const isFree = netBig >= SHIPPING_TIER3_FREE_MIN_VND;
  return {
    zone: 'NATIONWIDE',
    zoneLabel: isFree
      ? 'Toàn quốc (Miễn phí đơn từ 20.000.000 ₫)'
      : 'Toàn quốc (Phí demo liên tỉnh)',
    shippingFeeVnd: isFree ? '0' : formatBigIntStr(SHIPPING_TIER3_FEE_VND),
    isFree,
  };
}

function normalizeCouponCode(rawCode) {
  return String(rawCode || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

const DEFAULT_DEMO_COUPONS = Object.freeze([
  Object.freeze({
    code: 'CHAO2026',
    title: 'Giảm 500.000 ₫ khách hàng mới',
    discountType: 'FIXED_VND',
    discountValue: '500000',
    maxDiscountVnd: '500000',
    minOrderVnd: '5000000',
    usageLimit: 500,
    usedCount: 12,
    expiresAt: '2027-12-31T23:59:59+07:00',
    isActive: true,
  }),
  Object.freeze({
    code: 'HOMEDECOR10',
    title: 'Giảm 10% tối đa 1.500.000 ₫',
    discountType: 'PERCENT',
    discountValue: '10',
    maxDiscountVnd: '1500000',
    minOrderVnd: '3000000',
    usageLimit: 500,
    usedCount: 28,
    expiresAt: '2027-12-31T23:59:59+07:00',
    isActive: true,
  }),
  Object.freeze({
    code: 'FREESHIP',
    title: 'Miễn phí vận chuyển tối đa 250.000 ₫',
    discountType: 'FREE_SHIPPING',
    discountValue: '250000',
    maxDiscountVnd: '250000',
    minOrderVnd: '1000000',
    usageLimit: 1000,
    usedCount: 41,
    expiresAt: '2027-12-31T23:59:59+07:00',
    isActive: true,
  }),
]);

function evaluateCouponApplication({ coupon, netMerchandiseVnd, shippingFeeVnd = '0', now = new Date() }) {
  const netBig = BigInt(netMerchandiseVnd || 0);
  const shipBig = BigInt(shippingFeeVnd || 0);

  if (!coupon) {
    return {
      valid: false,
      reasonCode: 'COUPON_NOT_FOUND',
      reasonVi: 'Mã giảm giá không tồn tại.',
      couponDiscountVnd: '0',
      shippingDiscountVnd: '0',
    };
  }
  if (!coupon.isActive) {
    return {
      valid: false,
      reasonCode: 'COUPON_INACTIVE',
      reasonVi: 'Mã giảm giá hiện đang tạm ngưng.',
      couponDiscountVnd: '0',
      shippingDiscountVnd: '0',
    };
  }
  if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() < now.getTime()) {
    return {
      valid: false,
      reasonCode: 'COUPON_EXPIRED',
      reasonVi: 'Mã giảm giá đã hết hạn sử dụng.',
      couponDiscountVnd: '0',
      shippingDiscountVnd: '0',
    };
  }
  if (Number.isInteger(coupon.usageLimit) && coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) {
    return {
      valid: false,
      reasonCode: 'COUPON_EXHAUSTED',
      reasonVi: 'Mã giảm giá đã hết lượt sử dụng.',
      couponDiscountVnd: '0',
      shippingDiscountVnd: '0',
    };
  }
  const minBig = BigInt(coupon.minOrderVnd || 0);
  if (netBig < minBig) {
    return {
      valid: false,
      reasonCode: 'COUPON_MIN_ORDER_NOT_MET',
      reasonVi: `Đơn hàng cần tối thiểu ${minBig.toLocaleString('vi-VN')} ₫ để áp dụng mã ${coupon.code}.`,
      couponDiscountVnd: '0',
      shippingDiscountVnd: '0',
    };
  }

  const maxCap = coupon.maxDiscountVnd ? BigInt(coupon.maxDiscountVnd) : null;
  let couponDiscount = 0n;
  let shippingDiscount = 0n;

  if (coupon.discountType === 'FIXED_VND') {
    couponDiscount = BigInt(coupon.discountValue || 0);
    if (maxCap !== null && couponDiscount > maxCap) couponDiscount = maxCap;
    if (couponDiscount >= netBig) couponDiscount = netBig > 1000n ? netBig - 1000n : 0n;
  } else if (coupon.discountType === 'PERCENT') {
    const pct = BigInt(coupon.discountValue || 0);
    couponDiscount = (netBig * pct) / 100n;
    if (maxCap !== null && couponDiscount > maxCap) couponDiscount = maxCap;
    if (couponDiscount >= netBig) couponDiscount = netBig > 1000n ? netBig - 1000n : 0n;
  } else if (coupon.discountType === 'FREE_SHIPPING') {
    const shipCap = maxCap !== null ? maxCap : BigInt(coupon.discountValue || 0);
    shippingDiscount = shipBig > shipCap ? shipCap : shipBig;
  }

  return {
    valid: true,
    reasonCode: null,
    reasonVi:
      coupon.discountType === 'FREE_SHIPPING'
        ? shipBig === 0n
          ? `Mã ${coupon.code} hợp lệ (đơn này vốn đã miễn phí vận chuyển).`
          : `Đã giảm ${shippingDiscount.toLocaleString('vi-VN')} ₫ phí vận chuyển.`
        : `Đã áp dụng mã ${coupon.code} (giảm ${couponDiscount.toLocaleString('vi-VN')} ₫).`,
    couponDiscountVnd: formatBigIntStr(couponDiscount),
    shippingDiscountVnd: formatBigIntStr(shippingDiscount),
  };
}

function validateReviewInput(input) {
  const rating = Number(input && input.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw Object.assign(new Error('Số sao đánh giá phải là số nguyên từ 1 đến 5.'), {
      statusCode: 400,
      code: 'INVALID_REVIEW_RATING',
    });
  }
  const comment = String((input && input.comment) || '').trim();
  if (comment.length < 5 || comment.length > 500) {
    throw Object.assign(new Error('Nội dung bình luận phải dài từ 5 đến 500 ký tự.'), {
      statusCode: 400,
      code: 'INVALID_REVIEW_COMMENT',
    });
  }
  return { rating, comment };
}

function computeReviewStats(reviews) {
  const list = Array.isArray(reviews) ? reviews : [];
  const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  if (list.length === 0) {
    return { count: 0, averageRating: 0, distribution: dist };
  }
  let sum = 0;
  for (const r of list) {
    const star = Math.min(5, Math.max(1, Number(r.rating) || 0));
    dist[star] += 1;
    sum += star;
  }
  return {
    count: list.length,
    averageRating: Math.round((sum / list.length) * 10) / 10,
    distribution: dist,
  };
}

module.exports = Object.freeze({
  DEFAULT_DEMO_COUPONS,
  calculateShippingFeeVnd,
  normalizeCouponCode,
  evaluateCouponApplication,
  validateReviewInput,
  computeReviewStats,
});
