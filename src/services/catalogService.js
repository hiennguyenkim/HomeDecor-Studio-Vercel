'use strict';

const {
  normalizeSearchText,
  escapeSqlLikePattern,
  isValidProductType,
} = require('../domain/validationAndSearch');
const {
  CATALOG_STYLES,
  CATALOG_PRODUCT_TYPES,
} = require('../domain/catalogReferenceConstants');
const {
  evaluateCuratedCombosAvailability,
  analyzeCuratedCombosSharedSkus,
} = require('../domain/comboAvailabilityAndOverlap');
const { allocateComboProRataDiscountVnd, formatBigIntStr } = require('../domain/money');
const { AppError } = require('../middlewares/errorHandler');

function formatVndDisplay(vndStrOrBigInt) {
  const digits = typeof vndStrOrBigInt === 'bigint' ? vndStrOrBigInt.toString(10) : String(vndStrOrBigInt || '0');
  return `${digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.')} ₫`;
}

function parseDimensionBound(rawVal, fieldLabel) {
  if (rawVal === undefined || rawVal === null) return null;
  const trimmed = String(rawVal).trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) {
    throw new AppError(`Invalid ${fieldLabel} dimension filter`, {
      statusCode: 400,
      code: 'INVALID_DIMENSION_FILTER',
      publicMessage: `Bộ lọc kích thước (${fieldLabel}) phải là số nguyên không âm (cm).`,
    });
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0 || num > 10000) {
    throw new AppError(`Out-of-range ${fieldLabel} dimension filter`, {
      statusCode: 400,
      code: 'INVALID_DIMENSION_FILTER',
      publicMessage: `Bộ lọc kích thước (${fieldLabel}) phải nằm trong khoảng 0–10000 cm.`,
    });
  }
  return num;
}

function assertDimensionRange(minVal, maxVal, axisLabel) {
  if (minVal !== null && maxVal !== null && minVal > maxVal) {
    throw new AppError(`Invalid ${axisLabel} range: min > max`, {
      statusCode: 400,
      code: 'INVALID_DIMENSION_FILTER',
      publicMessage: `Giá trị ${axisLabel} tối thiểu không được lớn hơn giá trị tối đa.`,
    });
  }
}

function createCatalogService({ repository }) {
  async function listCategories() {
    return repository.listCategories();
  }

  async function searchProducts(filters = {}) {
    const {
      q = '',
      categoryId = '',
      style = '',
      productType = '',
      material = '',
      minLengthCm = '',
      maxLengthCm = '',
      minDepthCm = '',
      maxDepthCm = '',
      minHeightCm = '',
      maxHeightCm = '',
      minPriceVnd = '',
      maxPriceVnd = '',
      inStockOnly = false,
      sort = 'featured',
      page = 1,
      pageSize = 12,
    } = filters;

    const safePage = Math.max(1, Number.parseInt(String(page), 10) || 1);
    const safePageSize = Math.min(50, Math.max(1, Number.parseInt(String(pageSize), 10) || 12));

    let normalizedQuery = '';
    let escapedLikePattern = null;
    if (typeof q === 'string' && q.trim().length > 0) {
      normalizedQuery = normalizeSearchText(q);
      escapedLikePattern = `%${escapeSqlLikePattern(normalizedQuery, '\\')}%`;
    }

    const materialRaw = typeof material === 'string' ? material.trim().slice(0, 160) : '';
    const normalizedMaterial = materialRaw ? normalizeSearchText(materialRaw) : '';
    const escapedMaterialLikePattern = materialRaw
      ? `%${escapeSqlLikePattern(materialRaw, '\\')}%`
      : null;

    const parsedMinLengthCm = parseDimensionBound(minLengthCm, 'chiều dài tối thiểu');
    const parsedMaxLengthCm = parseDimensionBound(maxLengthCm, 'chiều dài tối đa');
    const parsedMinDepthCm = parseDimensionBound(minDepthCm, 'chiều sâu tối thiểu');
    const parsedMaxDepthCm = parseDimensionBound(maxDepthCm, 'chiều sâu tối đa');
    const parsedMinHeightCm = parseDimensionBound(minHeightCm, 'chiều cao tối thiểu');
    const parsedMaxHeightCm = parseDimensionBound(maxHeightCm, 'chiều cao tối đa');
    assertDimensionRange(parsedMinLengthCm, parsedMaxLengthCm, 'chiều dài');
    assertDimensionRange(parsedMinDepthCm, parsedMaxDepthCm, 'chiều sâu');
    assertDimensionRange(parsedMinHeightCm, parsedMaxHeightCm, 'chiều cao');

    let upperStyle = null;
    if (style) {
      upperStyle = String(style).trim().toUpperCase();
      if (!CATALOG_STYLES.includes(upperStyle)) {
        throw new AppError('Invalid style filter', {
          statusCode: 400,
          code: 'INVALID_STYLE_FILTER',
          publicMessage: `Style phải thuộc ${CATALOG_STYLES.join(', ')}`,
        });
      }
    }

    if (productType && !isValidProductType(productType)) {
      throw new AppError('Invalid productType filter', {
        statusCode: 400,
        code: 'INVALID_PRODUCT_TYPE',
        publicMessage: 'Loại sản phẩm không hợp lệ.',
      });
    }

    const parsedMinPrice = minPriceVnd !== '' && /^\d+$/.test(String(minPriceVnd)) ? String(minPriceVnd) : null;
    const parsedMaxPrice = maxPriceVnd !== '' && /^\d+$/.test(String(maxPriceVnd)) ? String(maxPriceVnd) : null;
    const stockFilter = Boolean(inStockOnly === true || inStockOnly === 'true' || inStockOnly === '1');
    const safeSort = sort === 'price_asc' || sort === 'price_desc' ? sort : 'featured';

    let itemsRaw;
    let totalItems;
    let clampedPage;
    let totalPages;

    if (typeof repository.queryProductsSql === 'function') {
      const sqlResult = await repository.queryProductsSql({
        escapedLikePattern,
        normalizedQuery,
        categoryId: categoryId || null,
        style: upperStyle,
        productType: productType || null,
        material: materialRaw || null,
        normalizedMaterial,
        escapedMaterialLikePattern,
        minLengthCm: parsedMinLengthCm,
        maxLengthCm: parsedMaxLengthCm,
        minDepthCm: parsedMinDepthCm,
        maxDepthCm: parsedMaxDepthCm,
        minHeightCm: parsedMinHeightCm,
        maxHeightCm: parsedMaxHeightCm,
        minPriceVnd: parsedMinPrice,
        maxPriceVnd: parsedMaxPrice,
        inStockOnly: stockFilter,
        sort: safeSort,
        page: safePage,
        pageSize: safePageSize,
      });
      totalItems = sqlResult.totalItems;
      totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
      clampedPage = sqlResult.page;
      itemsRaw = sqlResult.items;
    } else {
      let products = await repository.listProducts({ includeDeleted: false });
      if (normalizedQuery) {
        products = products.filter((p) => p.searchText.includes(normalizedQuery));
      }
      if (categoryId) {
        products = products.filter((p) => p.categoryId === categoryId);
      }
      if (upperStyle) {
        products = products.filter((p) => p.style === upperStyle);
      }
      if (productType) {
        products = products.filter((p) => p.productType === productType);
      }
      if (normalizedMaterial) {
        products = products.filter((p) => normalizeSearchText(p.material || '').includes(normalizedMaterial));
      }
      if (parsedMinLengthCm !== null) {
        products = products.filter((p) => p.lengthCm >= parsedMinLengthCm);
      }
      if (parsedMaxLengthCm !== null) {
        products = products.filter((p) => p.lengthCm <= parsedMaxLengthCm);
      }
      if (parsedMinDepthCm !== null) {
        products = products.filter((p) => p.depthCm >= parsedMinDepthCm);
      }
      if (parsedMaxDepthCm !== null) {
        products = products.filter((p) => p.depthCm <= parsedMaxDepthCm);
      }
      if (parsedMinHeightCm !== null) {
        products = products.filter((p) => p.heightCm >= parsedMinHeightCm);
      }
      if (parsedMaxHeightCm !== null) {
        products = products.filter((p) => p.heightCm <= parsedMaxHeightCm);
      }
      if (parsedMinPrice !== null) {
        const minBig = BigInt(parsedMinPrice);
        products = products.filter((p) => BigInt(p.priceVnd) >= minBig);
      }
      if (parsedMaxPrice !== null) {
        const maxBig = BigInt(parsedMaxPrice);
        products = products.filter((p) => BigInt(p.priceVnd) <= maxBig);
      }
      if (stockFilter) {
        products = products.filter((p) => p.stockQuantity > 0);
      }
      if (safeSort === 'price_asc') {
        products.sort((a, b) => (BigInt(a.priceVnd) < BigInt(b.priceVnd) ? -1 : BigInt(a.priceVnd) > BigInt(b.priceVnd) ? 1 : 0));
      } else if (safeSort === 'price_desc') {
        products.sort((a, b) => (BigInt(a.priceVnd) > BigInt(b.priceVnd) ? -1 : BigInt(a.priceVnd) < BigInt(b.priceVnd) ? 1 : 0));
      } else {
        products.sort((a, b) => a.id.localeCompare(b.id));
      }
      totalItems = products.length;
      totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
      clampedPage = Math.min(safePage, totalPages);
      const offset = (clampedPage - 1) * safePageSize;
      itemsRaw = products.slice(offset, offset + safePageSize);
    }

    const activeForFacets = await repository.listProducts({ includeDeleted: false });
    const materialFacetSet = new Set();
    for (const prod of activeForFacets) {
      if (prod && typeof prod.material === 'string' && prod.material.trim()) {
        materialFacetSet.add(prod.material.trim());
      }
    }
    const materialFacets = Array.from(materialFacetSet).sort((a, b) => a.localeCompare(b, 'vi'));

    const items = itemsRaw.map((p) => ({
      ...p,
      priceFormatted: formatVndDisplay(p.priceVnd),
    }));

    return {
      items,
      pagination: {
        page: clampedPage,
        pageSize: safePageSize,
        totalItems,
        totalPages,
      },
      appliedFilters: {
        q: normalizedQuery,
        escapedLikePattern,
        categoryId: categoryId || null,
        style: upperStyle,
        productType: productType || null,
        material: materialRaw || null,
        escapedMaterialLikePattern,
        minLengthCm: parsedMinLengthCm,
        maxLengthCm: parsedMaxLengthCm,
        minDepthCm: parsedMinDepthCm,
        maxDepthCm: parsedMaxDepthCm,
        minHeightCm: parsedMinHeightCm,
        maxHeightCm: parsedMaxHeightCm,
        minPriceVnd: parsedMinPrice,
        maxPriceVnd: parsedMaxPrice,
        inStockOnly: stockFilter,
        sort: safeSort,
      },
      facets: {
        styles: CATALOG_STYLES,
        productTypes: CATALOG_PRODUCT_TYPES,
        materials: materialFacets,
      },
    };
  }

  async function getProductById(productId) {
    const product = await repository.findProductById(productId);
    if (!product || product.isDeleted) {
      throw new AppError('Product not found', {
        statusCode: 404,
        code: 'PRODUCT_NOT_FOUND',
        publicMessage: 'Không tìm thấy sản phẩm.',
      });
    }
    const categories = await repository.listCategories();
    const category = categories.find((c) => c.id === product.categoryId) || null;
    return {
      ...product,
      priceFormatted: formatVndDisplay(product.priceVnd),
      category,
    };
  }

  async function listCuratedCombos({ style = '' } = {}) {
    let upperStyle = null;
    if (style) {
      upperStyle = String(style).trim().toUpperCase();
      if (!CATALOG_STYLES.includes(upperStyle)) {
        throw new AppError('Invalid style filter', {
          statusCode: 400,
          code: 'INVALID_STYLE_FILTER',
          publicMessage: `Style phải thuộc ${CATALOG_STYLES.join(', ')}`,
        });
      }
    }

    const [combos, products] = await Promise.all([
      repository.listCombos(),
      repository.listProducts({ includeDeleted: true }),
    ]);

    const filteredCombos = upperStyle ? combos.filter((c) => c.style === upperStyle) : combos;
    const productById = new Map(products.map((p) => [p.id, p]));
    const stockSnapshot = {};
    for (const p of products) {
      // DEF-01: Soft-deleted SKUs count as 0 available stock without breaking combo pricing/rendering
      stockSnapshot[p.id] = p.isDeleted ? 0 : p.stockQuantity;
    }

    const availabilityReport = evaluateCuratedCombosAvailability(stockSnapshot);
    const availabilityById = new Map(availabilityReport.combos.map((c) => [c.comboId, c]));
    const sharedSkuReport = analyzeCuratedCombosSharedSkus();

    const enrichedCombos = filteredCombos.map((combo) => {
      const avail = availabilityById.get(combo.id);
      const lines = combo.items.map((item) => {
        const prod = productById.get(item.productId);
        return {
          productId: item.productId,
          quantity: item.quantity,
          unitPriceVnd: prod ? BigInt(prod.priceVnd) : 0n,
        };
      });

      const allocation = allocateComboProRataDiscountVnd({
        lines,
        comboDiscountVnd: BigInt(combo.discountVnd),
      });

      return {
        ...combo,
        originalSubtotalVnd: formatBigIntStr(allocation.originalSubtotalVnd),
        originalSubtotalFormatted: formatVndDisplay(allocation.originalSubtotalVnd),
        comboDiscountVnd: formatBigIntStr(allocation.comboDiscountVnd),
        comboDiscountFormatted: formatVndDisplay(allocation.comboDiscountVnd),
        finalComboPriceVnd: formatBigIntStr(allocation.netMerchandiseSubtotalVnd),
        finalComboPriceFormatted: formatVndDisplay(allocation.netMerchandiseSubtotalVnd),
        availability: avail,
        detailedItems: combo.items.map((it) => {
          const prod = productById.get(it.productId);
          const unavailable = !prod || prod.isDeleted;
          return {
            productId: it.productId,
            quantity: it.quantity,
            name: prod ? prod.name : it.productId,
            sku: prod ? prod.sku : '',
            priceVnd: prod ? prod.priceVnd : '0',
            priceFormatted: prod ? formatVndDisplay(prod.priceVnd) : '0 ₫',
            stockQuantity: unavailable ? 0 : prod.stockQuantity,
            isDeleted: unavailable,
            lengthCm: prod ? prod.lengthCm : 0,
            depthCm: prod ? prod.depthCm : 0,
            heightCm: prod ? prod.heightCm : 0,
          };
        }),
      };
    });

    return {
      combos: enrichedCombos,
      sharedSkuTransparency: sharedSkuReport,
      appliedFilters: { style: upperStyle },
      styles: CATALOG_STYLES,
    };
  }

  async function getAssetReadinessSummary() {
    const slots = await repository.listAssetSlots();
    const readyCount = slots.filter((s) => s.status === 'COMMERCIAL_READY').length;
    const placeholderCount = slots.filter((s) => s.status === 'UNQUALIFIED_PLACEHOLDER').length;
    return {
      gate: 'ODG-06 / D6.2b',
      mandatoryCoreSlots: slots.length,
      commercialReadyCount: readyCount,
      unqualifiedPlaceholderCount: placeholderCount,
      deferredG5Slots: 10,
      glb3dStatus: 'N/A — NOT SELECTED (D7.2)',
      commercialGatePassed: readyCount === 47 && slots.length === 47,
      qualificationNotice:
        readyCount < 47
          ? 'BLOCKED_EXTERNAL_ODG06: 0/47 commercial licensed assets present; UI uses unqualified placeholders.'
          : 'ODG-06 CORE READY',
      slots,
    };
  }

  return Object.freeze({
    formatVndDisplay,
    listCategories,
    searchProducts,
    getProductById,
    listCuratedCombos,
    getAssetReadinessSummary,
  });
}

module.exports = Object.freeze({
  formatVndDisplay,
  createCatalogService,
});
