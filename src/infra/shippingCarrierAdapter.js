'use strict';

const { normalizeSearchText } = require('../domain/validationAndSearch');
const { calculateShippingFeeVnd } = require('../domain/couponAndShipping');
const { formatBigIntStr } = require('../domain/money');

const GHN_BASE_URL = 'https://online-gateway.ghn.vn/shiip/public-api/v2';
const GHTK_BASE_URL = 'https://services.giaohangtietkiem.vn';
const DEFAULT_HTTP_TIMEOUT_MS = 6000;

// Canonical GHN district/province IDs for major Vietnam hubs (expandable via API lookup in live ops)
const GHN_PROVINCE_MAP = Object.freeze([
  { keys: ['ho chi minh', 'tp hcm', 'tphcm', 'hcm', 'sai gon'], provinceName: 'TP. Hồ Chí Minh', districtId: 1442, wardCode: '20109' },
  { keys: ['ha noi', 'tp ha noi', 'hn'], provinceName: 'Hà Nội', districtId: 1482, wardCode: '1A0101' },
  { keys: ['da nang'], provinceName: 'Đà Nẵng', districtId: 1526, wardCode: '40101' },
  { keys: ['binh duong'], provinceName: 'Bình Dương', districtId: 1540, wardCode: '440101' },
  { keys: ['dong nai', 'bien hoa'], provinceName: 'Đồng Nai', districtId: 1536, wardCode: '470101' },
  { keys: ['can tho'], provinceName: 'Cần Thơ', districtId: 1572, wardCode: '550101' },
  { keys: ['hai phong'], provinceName: 'Hải Phòng', districtId: 1484, wardCode: '20201' },
]);

function resolveProvinceMapping(rawProvince) {
  const key = normalizeSearchText(String(rawProvince || ''))
    .replace(/[.,/\\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const entry of GHN_PROVINCE_MAP) {
    if (entry.keys.some((k) => key === k || key.includes(k))) {
      return entry;
    }
  }
  return {
    provinceName: String(rawProvince || 'TP. Hồ Chí Minh').trim() || 'TP. Hồ Chí Minh',
    districtId: 1442,
    wardCode: '20109',
  };
}

/**
 * Zero-dependency shipping carrier adapter supporting GHN v2, GHTK v2, and explicit `demo_zone` mode.
 * Never fabricates live carrier responses: when credentials are absent or mode is `demo_zone`,
 * returns deterministic zone pricing tagged `isLiveCarrierQuote: false`.
 */
function createShippingCarrierAdapter({
  mode = 'demo_zone',
  ghnApiToken = '',
  ghnShopId = '',
  ghnFromDistrictId = 1442,
  ghtkApiToken = '',
  ghtkPickProvince = 'TP. Hồ Chí Minh',
  ghtkPickDistrict = 'Quận 1',
  fetchImpl = global.fetch,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  logger = null,
} = {}) {
  const normalizedMode = String(mode || 'demo_zone').trim().toLowerCase();
  const ghnReady = normalizedMode === 'ghn' && Boolean(ghnApiToken && ghnShopId);
  const ghtkReady = normalizedMode === 'ghtk' && Boolean(ghtkApiToken);

  async function fetchWithTimeout(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function demoFallbackQuote({ province, netMerchandiseVnd, reason = null }) {
    const base = calculateShippingFeeVnd(province, netMerchandiseVnd);
    return {
      ...base,
      provider: 'DEMO_ZONE',
      isLiveCarrierQuote: false,
      carrierFallbackReason: reason,
      carrierNotice: reason
        ? 'Tạm ước tính vùng (Demo) do API vận chuyển chưa phản hồi.'
        : 'Ước tính vùng (Demo) — chưa bật API GHN/GHTK thật.',
    };
  }

  async function quoteShipping({ province = '', address = '', netMerchandiseVnd = '0', weightGrams = 15000 } = {}) {
    const netBig = BigInt(netMerchandiseVnd || 0);
    const safeWeight = Math.max(500, Math.min(200000, Math.round(Number(weightGrams) || 15000)));
    const mapping = resolveProvinceMapping(province);

    if (ghnReady && typeof fetchImpl === 'function') {
      try {
        const res = await fetchWithTimeout(`${GHN_BASE_URL}/shipping-order/fee`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Token: ghnApiToken,
            ShopId: String(ghnShopId),
          },
          body: JSON.stringify({
            service_type_id: 2,
            from_district_id: Number(ghnFromDistrictId) || 1442,
            to_district_id: mapping.districtId,
            to_ward_code: mapping.wardCode,
            weight: safeWeight,
            insurance_value: Number(netBig > 5000000n ? 5000000n : netBig),
          }),
        });
        if (!res.ok) {
          throw Object.assign(new Error(`GHN fee API HTTP ${res.status}`), { code: 'GHN_HTTP_ERROR' });
        }
        const json = await res.json();
        const rawTotal = json && json.data && Number(json.data.total);
        if (!json || json.code !== 200 || !Number.isFinite(rawTotal) || rawTotal < 0) {
          throw Object.assign(new Error('GHN fee API invalid payload'), { code: 'GHN_INVALID_PAYLOAD' });
        }
        const feeBig = BigInt(Math.round(rawTotal));
        return {
          zone: 'GHN_LIVE',
          zoneLabel: `Giao Hàng Nhanh (GHN · ${mapping.provinceName})`,
          shippingFeeVnd: formatBigIntStr(feeBig),
          isFree: feeBig === 0n,
          provider: 'GHN',
          isLiveCarrierQuote: true,
          carrierFallbackReason: null,
          carrierNotice: 'Báo giá trực tiếp từ GHN API.',
        };
      } catch (err) {
        if (logger) {
          logger.warn('shipping_carrier_quote_fallback', {
            provider: 'GHN',
            errorCode: (err && err.code) || 'GHN_ERROR',
          });
        }
        return demoFallbackQuote({ province, netMerchandiseVnd: netBig, reason: 'CARRIER_API_ERROR' });
      }
    }

    if (ghtkReady && typeof fetchImpl === 'function') {
      try {
        const qs = new URLSearchParams({
          pick_province: ghtkPickProvince,
          pick_district: ghtkPickDistrict,
          province: mapping.provinceName,
          district: address ? String(address).slice(0, 60) : mapping.provinceName,
          weight: String(safeWeight),
          value: String(netBig),
          transport: 'road',
        });
        const res = await fetchWithTimeout(`${GHTK_BASE_URL}/services/shipment/fee?${qs.toString()}`, {
          method: 'GET',
          headers: { Token: ghtkApiToken },
        });
        if (!res.ok) {
          throw Object.assign(new Error(`GHTK fee API HTTP ${res.status}`), { code: 'GHTK_HTTP_ERROR' });
        }
        const json = await res.json();
        const rawFee = json && json.fee && Number(json.fee.fee);
        if (!json || json.success !== true || !Number.isFinite(rawFee) || rawFee < 0) {
          throw Object.assign(new Error('GHTK fee API invalid payload'), { code: 'GHTK_INVALID_PAYLOAD' });
        }
        const feeBig = BigInt(Math.round(rawFee));
        return {
          zone: 'GHTK_LIVE',
          zoneLabel: `Giao Hàng Tiết Kiệm (GHTK · ${mapping.provinceName})`,
          shippingFeeVnd: formatBigIntStr(feeBig),
          isFree: feeBig === 0n,
          provider: 'GHTK',
          isLiveCarrierQuote: true,
          carrierFallbackReason: null,
          carrierNotice: 'Báo giá trực tiếp từ GHTK API.',
        };
      } catch (err) {
        if (logger) {
          logger.warn('shipping_carrier_quote_fallback', {
            provider: 'GHTK',
            errorCode: (err && err.code) || 'GHTK_ERROR',
          });
        }
        return demoFallbackQuote({ province, netMerchandiseVnd: netBig, reason: 'CARRIER_API_ERROR' });
      }
    }

    return demoFallbackQuote({ province, netMerchandiseVnd: netBig, reason: null });
  }

  async function trackShipment(trackingCode) {
    const cleanCode = String(trackingCode || '').trim();
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(cleanCode)) {
      throw Object.assign(new Error('Invalid tracking code format'), {
        statusCode: 400,
        code: 'INVALID_TRACKING_CODE',
      });
    }

    if (ghnReady && typeof fetchImpl === 'function') {
      const res = await fetchWithTimeout(`${GHN_BASE_URL}/shipping-order/detail`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Token: ghnApiToken,
          ShopId: String(ghnShopId),
        },
        body: JSON.stringify({ order_code: cleanCode }),
      });
      if (!res.ok) {
        throw Object.assign(new Error(`GHN tracking HTTP ${res.status}`), {
          statusCode: 502,
          code: 'GHN_TRACKING_ERROR',
        });
      }
      const json = await res.json();
      if (!json || json.code !== 200 || !json.data) {
        throw Object.assign(new Error('GHN tracking record not found'), {
          statusCode: 404,
          code: 'TRACKING_NOT_FOUND',
        });
      }
      return {
        provider: 'GHN',
        isLiveCarrierTracking: true,
        trackingCode: cleanCode,
        status: json.data.status || 'unknown',
        updatedAt: json.data.updated_date || null,
        expectedDeliveryTime: json.data.leadtime || null,
      };
    }

    if (ghtkReady && typeof fetchImpl === 'function') {
      const res = await fetchWithTimeout(`${GHTK_BASE_URL}/services/shipment/v2/${encodeURIComponent(cleanCode)}`, {
        method: 'GET',
        headers: { Token: ghtkApiToken },
      });
      if (!res.ok) {
        throw Object.assign(new Error(`GHTK tracking HTTP ${res.status}`), {
          statusCode: 502,
          code: 'GHTK_TRACKING_ERROR',
        });
      }
      const json = await res.json();
      if (!json || json.success !== true || !json.order) {
        throw Object.assign(new Error('GHTK tracking record not found'), {
          statusCode: 404,
          code: 'TRACKING_NOT_FOUND',
        });
      }
      return {
        provider: 'GHTK',
        isLiveCarrierTracking: true,
        trackingCode: cleanCode,
        status: json.order.status_text || String(json.order.status || 'unknown'),
        updatedAt: json.order.modified || null,
        expectedDeliveryTime: json.order.deliver_date || null,
      };
    }

    return {
      provider: 'DEMO_ZONE',
      isLiveCarrierTracking: false,
      trackingCode: cleanCode,
      status: 'DEMO_SIMULATED_ONLY',
      notice: 'Chưa kết nối API vận chuyển thật (GHN/GHTK) — dùng mô phỏng hành trình trên trang chi tiết đơn hàng.',
    };
  }

  return Object.freeze({
    mode: normalizedMode,
    isLiveConfigured: ghnReady || ghtkReady,
    providerLabel: ghnReady ? 'GHN' : ghtkReady ? 'GHTK' : 'DEMO_ZONE',
    quoteShipping,
    trackShipment,
  });
}

module.exports = Object.freeze({
  GHN_BASE_URL,
  GHTK_BASE_URL,
  resolveProvinceMapping,
  createShippingCarrierAdapter,
});
