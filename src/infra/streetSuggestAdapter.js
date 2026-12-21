'use strict';

const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_CACHE_ENTRIES = 200;
const DEFAULT_TIMEOUT_MS = 3500;
const USER_AGENT = 'HomeDecorStudioDemo/1.0 (https://homedecor-studio-eval.vercel.app)';

function normalizeProvinceOut(rawProvince) {
  const s = String(rawProvince || '').trim();
  if (/^(?:Thành phố\s+)?Hồ Chí Minh$/i.test(s)) return 'TP. Hồ Chí Minh';
  return s.replace(/^(?:Thành phố|Tỉnh)\s+/i, '').trim();
}

function mapNominatimItem(item) {
  if (!item || typeof item !== 'object') return null;
  const addr = item.address && typeof item.address === 'object' ? item.address : {};
  const houseNumber = String(addr.house_number || '').trim();
  const road = String(addr.road || addr.pedestrian || addr.residential || addr.footway || '').trim();
  const namePart = String(item.name || '').trim();
  const street = [houseNumber, road].filter(Boolean).join(' ') || (namePart && namePart.length <= 80 ? namePart : '');
  const ward = String(addr.suburb || addr.quarter || addr.village || addr.neighbourhood || addr.ward || '').trim();
  const district = String(addr.city_district || addr.county || addr.district || addr.town || '').trim();
  const province = normalizeProvinceOut(addr.city || addr.state || addr.province || '');
  const rawLabel = String(item.display_name || '')
    .replace(/,\s*Việt Nam\s*$/i, '')
    .trim();
  if (!rawLabel) return null;
  return {
    label: rawLabel.slice(0, 180),
    street: street.slice(0, 120),
    ward: ward.slice(0, 100),
    district: district.slice(0, 100),
    province: province.slice(0, 100),
  };
}

/**
 * Same-origin backend proxy for Vietnam street/address autocomplete using OpenStreetMap Nominatim.
 * Strict CSP friendly (browser calls 'self'), zero paid API key required, LRU cached, fails gracefully to [].
 */
function createStreetSuggestAdapter({
  fetchImpl = global.fetch,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const cache = new Map();

  function getCached(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      cache.delete(key);
      return null;
    }
    return entry.value;
  }

  function setCached(key, value) {
    if (cache.size >= maxCacheEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, { value, expiresAt: Date.now() + cacheTtlMs });
  }

  async function suggestStreets({ q = '', province = '', limit = 5 } = {}) {
    const cleanQ = String(q || '').trim().slice(0, 120);
    const cleanProv = String(province || '').trim().slice(0, 80);
    if (cleanQ.length < 3) {
      return { suggestions: [], source: 'NOMINATIM_VN', cached: false };
    }
    const safeLimit = Math.min(8, Math.max(1, Number(limit) || 5));
    const searchText = cleanProv && !cleanQ.toLowerCase().includes(cleanProv.toLowerCase())
      ? `${cleanQ}, ${cleanProv}`
      : cleanQ;
    const cacheKey = `${safeLimit}|${searchText.toLowerCase()}`;
    const hit = getCached(cacheKey);
    if (hit) {
      return { suggestions: hit, source: 'NOMINATIM_VN', cached: true };
    }

    if (typeof fetchImpl !== 'function') {
      return { suggestions: [], source: 'NOMINATIM_VN', cached: false, unavailable: true };
    }

    const qs = new URLSearchParams({
      format: 'jsonv2',
      countrycodes: 'vn',
      addressdetails: '1',
      limit: String(safeLimit),
      'accept-language': 'vi',
      q: searchText,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetchImpl(`${NOMINATIM_SEARCH_URL}?${qs.toString()}`, {
        method: 'GET',
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        return { suggestions: [], source: 'NOMINATIM_VN', cached: false, unavailable: true };
      }
      const raw = await res.json();
      const mapped = Array.isArray(raw) ? raw.map(mapNominatimItem).filter(Boolean).slice(0, safeLimit) : [];
      setCached(cacheKey, mapped);
      return { suggestions: mapped, source: 'NOMINATIM_VN', cached: false };
    } catch (_) {
      return { suggestions: [], source: 'NOMINATIM_VN', cached: false, unavailable: true };
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({ suggestStreets });
}

module.exports = Object.freeze({
  NOMINATIM_SEARCH_URL,
  mapNominatimItem,
  createStreetSuggestAdapter,
});
