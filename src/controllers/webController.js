'use strict';

const crypto = require('node:crypto');
const { renderQrSvg } = require('../domain/simpleQrSvg');

function sanitizeRelativeNextUrl(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s.length > 200) return '';
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\') || /[\r\n]/.test(s)) return '';
  if (s.startsWith('/auth/')) return '';
  return s;
}

function formatViDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const pick = (type) => (parts.find((p) => p.type === type) || {}).value || '';
  return `${pick('day')}/${pick('month')}/${pick('year')} ${pick('hour')}:${pick('minute')}`;
}

function localizeCheckoutError(err) {
  const raw = String((err && (err.publicMessage || err.message)) || '');
  if (/phone number must be a valid 10-digit/i.test(raw)) {
    return 'Số điện thoại phải gồm 10 chữ số Việt Nam bắt đầu bằng 03, 05, 07, 08 hoặc 09.';
  }
  if (/recipientname|recipient name/i.test(raw)) {
    return 'Vui lòng nhập họ tên người nhận hợp lệ (tối thiểu 2 ký tự).';
  }
  if (/address/i.test(raw) && /too small|minimum|character|length/i.test(raw)) {
    return 'Vui lòng nhập địa chỉ nhận hàng chi tiết hơn (tối thiểu 5 ký tự).';
  }
  if (/province/i.test(raw)) {
    return 'Vui lòng nhập Tỉnh / Thành phố hợp lệ.';
  }
  if (/insufficient stock|out of stock/i.test(raw)) {
    return 'Sản phẩm trong giỏ hiện không đủ tồn kho. Vui lòng cập nhật số lượng.';
  }
  return raw || 'Không thể hoàn tất đơn hàng.';
}

const CUSTOMER_ALLOWED_AUDIT_METADATA_KEYS = Object.freeze([
  'orderCode',
  'fromStatus',
  'toStatus',
  'previousStatus',
  'newStatus',
  'trackingCode',
  'cancellationReason',
  'paymentMethod',
]);

function sanitizeTimelineForActor(auditLogs, actor) {
  const isAdmin = Boolean(actor && actor.role === 'ADMIN');
  return (auditLogs || []).map((ev) => {
    if (isAdmin) return ev;
    const safeMeta = {};
    if (ev && ev.metadata && typeof ev.metadata === 'object') {
      for (const k of CUSTOMER_ALLOWED_AUDIT_METADATA_KEYS) {
        if (Object.prototype.hasOwnProperty.call(ev.metadata, k) && ev.metadata[k] !== undefined) {
          safeMeta[k] = ev.metadata[k];
        }
      }
    }
    const safeActorRole =
      ev.actorRole === 'CUSTOMER' || ev.actorRole === 'ADMIN' ? ev.actorRole : 'SYSTEM';
    return {
      createdAt: ev.createdAt,
      action: ev.action,
      actorRole: safeActorRole,
      metadata: Object.keys(safeMeta).length > 0 ? safeMeta : null,
    };
  });
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function resolvePublicOrigin(req, config) {
  if (config && config.server && config.server.appBaseUrl) {
    return config.server.appBaseUrl;
  }
  const hostHeader = String(req.get('host') || '').trim();
  if (/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(hostHeader)) {
    const proto = req.protocol === 'https' ? 'https' : 'http';
    return `${proto}://${hostHeader}`;
  }
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.vercel\.app$/i.test(hostHeader)) {
    return `https://${hostHeader}`;
  }
  const port = config && config.server && config.server.port ? config.server.port : 3000;
  return `http://127.0.0.1:${port}`;
}

function buildSeo(req, config, { description, robots = 'index, follow', ogType = 'website', canonicalPath = null, ogImagePath = '/og-homedecor.svg' }) {
  const origin = resolvePublicOrigin(req, config);
  const pathPart = canonicalPath || req.path || '/';
  return {
    description: String(description || '').trim().slice(0, 160),
    robots,
    ogType,
    canonicalUrl: `${origin}${pathPart}`,
    ogImage: `${origin}${ogImagePath}`,
  };
}

function createWebController({
  repository,
  catalogService,
  cartService,
  checkoutAndOrderService,
  previewStudioService,
  adminService,
  fulfillmentService = null,
  commerceExtrasService = null,
  authService,
  googleOAuthClient = null,
  paymentGatewayService = null,
  config,
}) {
  async function attachReviewSummaries(items) {
    if (!commerceExtrasService || !Array.isArray(items)) return items;
    const summaryMap = await commerceExtrasService.getReviewSummariesMap();
    return items.map((item) => ({
      ...item,
      reviewSummary: summaryMap[item.id] || null,
    }));
  }

  async function renderProductDetailCore(req, res, next, productId, canonicalMode = 'slug') {
    try {
      const [product, cartCount] = await Promise.all([
        catalogService.getProductById(productId),
        loadCartCount(req),
      ]);
      const relatedPage = await catalogService.searchProducts({
        categoryId: product.categoryId,
        page: 1,
        pageSize: 8,
      });
      const relatedProducts = await attachReviewSummaries(
        (relatedPage.items || []).filter((item) => item.id !== product.id).slice(0, 4)
      );
      const defaultFit = previewStudioService.runWallFitCheck({
        productLengthCm: product.lengthCm,
        productDepthCm: product.depthCm,
        room: { preset: 'STANDARD_2BR' },
      });
      const reviewsData = commerceExtrasService
        ? await commerceExtrasService.listProductReviews(product.id)
        : { reviews: [], stats: { count: 0, averageRating: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } } };
      return res.status(200).render('product_detail', {
        title: `${product.name} — HomeDecor Studio`,
        seo: buildSeo(req, config, {
          description: `${product.name} (${product.lengthCm}×${product.depthCm}×${product.heightCm}cm, ${product.material}) — ${product.priceFormatted}. Kiểm tra độ vừa tường trực tuyến.`,
          ogType: 'product',
          canonicalPath:
            canonicalMode === 'id'
              ? `/products/${encodeURIComponent(product.id)}`
              : `/san-pham/${encodeURIComponent(product.slug || product.id)}`,
        }),
        product,
        relatedProducts,
        defaultFit,
        reviewsData,
        formatViDateTime,
        roomPresets: previewStudioService.getStudioPresets().wallFitRoomPresets,
        cartCount,
      });
    } catch (err) {
      return next(err);
    }
  }
  async function loadCartCount(req) {
    if (!req.user) return 0;
    const summary = await cartService.buildCartSummary(req.user.id);
    return summary.totalUnits;
  }

  return Object.freeze({
    async renderHome(req, res, next) {
      try {
        const [categories, catalogPage, comboData, assetSummary, cartCount] = await Promise.all([
          catalogService.listCategories(),
          catalogService.searchProducts({ page: 1, pageSize: 20 }),
          catalogService.listCuratedCombos(),
          catalogService.getAssetReadinessSummary(),
          loadCartCount(req),
        ]);
        const enrichedItems = await attachReviewSummaries(catalogPage.items || []);
        const byId = new Map(enrichedItems.map((item) => [item.id, item]));
        const bentoIds = ['p-01', 'p-06', 'p-04', 'p-18'];
        const bentoProducts = bentoIds.map((id) => byId.get(id)).filter(Boolean);
        return res.status(200).render('home', {
          title: 'HomeDecor Studio — Nội Thất Cho Cuộc Sống Chậm',
          seo: buildSeo(req, config, {
            description: 'Khám phá nội thất phong cách Bắc Âu, Tối giản, Hiện đại kèm công cụ bố trí phòng Preview Your Space 2.5D tại HomeDecor Studio.',
            canonicalPath: '/',
          }),
          bodyClass: 'page-home',
          categories,
          featuredProducts: enrichedItems.slice(0, 8),
          bentoProducts: bentoProducts.length === 4 ? bentoProducts : enrichedItems.slice(0, 4),
          osloSofa: byId.get('p-01') || enrichedItems[0] || null,
          combos: comboData.combos.slice(0, 3),
          assetSummary,
          cartCount,
          storageDriver: config.storage.driver,
          payosMode: config.payments.payosMode,
          payosLiveReadiness:
            paymentGatewayService && typeof paymentGatewayService.getPayOsLiveReadinessStatus === 'function'
              ? paymentGatewayService.getPayOsLiveReadinessStatus()
              : { mode: config.payments.payosMode, liveActive: false, gates: {}, missingGates: [] },
          bankQrSimulationEnabled: Boolean(config.features && config.features.bankQrSimulationEnabled),
          gmailApiSyncEnabled: Boolean(
            config.features &&
              config.features.bankTransferQr &&
              config.payments &&
              config.payments.gmailApiSyncEnabled &&
              config.payments.gmailOauthClientId &&
              config.payments.gmailOauthClientSecret &&
              config.payments.gmailOauthRefreshToken
          ),
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderCatalog(req, res, next) {
      try {
        const [categories, result, cartCount] = await Promise.all([
          catalogService.listCategories(),
          catalogService.searchProducts(req.query),
          loadCartCount(req),
        ]);
        return res.status(200).render('catalog', {
          title: 'Danh Mục Sản Phẩm — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Tìm kiếm và lọc nội thất theo không gian, phong cách, chất liệu, kích thước thực (cm) và khoảng giá nguyên đồng VND.',
            canonicalPath: '/catalog',
          }),
          categories,
          result: { ...result, items: await attachReviewSummaries(result.items || []) },
          query: req.query,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderProductDetail(req, res, next) {
      return renderProductDetailCore(req, res, next, req.params.id, 'id');
    },

    async renderProductDetailBySlug(req, res, next) {
      try {
        const rawSlug = String(req.params.slug || '').trim().toLowerCase();
        const products = await repository.listProducts({ includeDeleted: false });
        const found = products.find((p) => (p.slug && p.slug.toLowerCase() === rawSlug) || p.id.toLowerCase() === rawSlug);
        return renderProductDetailCore(req, res, next, found ? found.id : rawSlug);
      } catch (err) {
        return next(err);
      }
    },

    async renderCombos(req, res, next) {
      try {
        const [comboData, cartCount] = await Promise.all([
          catalogService.listCuratedCombos({ style: req.query.style || '' }),
          loadCartCount(req),
        ]);
        return res.status(200).render('combos', {
          title: 'Curated Combos — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Các bộ combo nội thất phối sẵn theo phong cách Scandinavian, Minimalist và Modern với chiết khấu nguyên đồng VND.',
            canonicalPath: '/combos',
          }),
          combos: comboData.combos,
          sharedSkuTransparency: comboData.sharedSkuTransparency,
          activeStyle: comboData.appliedFilters ? comboData.appliedFilters.style : null,
          styles: comboData.styles || ['SCANDINAVIAN', 'MINIMALIST', 'MODERN'],
          comboCartEnabled: config.features.comboCart,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderStudio(req, res, next) {
      try {
        const [categories, catalogPage, drafts, cartCount] = await Promise.all([
          catalogService.listCategories(),
          catalogService.searchProducts({ page: 1, pageSize: 20 }),
          req.user ? previewStudioService.listUserDrafts(req.user.id) : Promise.resolve([]),
          loadCartCount(req),
        ]);
        const presets = previewStudioService.getStudioPresets();
        const rawCombo = typeof req.query.combo === 'string' ? req.query.combo.trim().toUpperCase() : '';
        const preloadComboId = /^COMBO-0[1-6]$/.test(rawCombo) ? rawCombo : '';
        const rawProductId = typeof req.query.productId === 'string' ? req.query.productId.trim() : '';
        const preloadProductId = /^[a-z0-9_-]{1,32}$/i.test(rawProductId) ? rawProductId : '';
        return res.status(200).render('studio', {
          title: 'Preview Your Space 2.5D Studio — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Công cụ bố trí nội thất 2.5D tương tác Fabric.js theo đúng tỷ lệ tường thực (cm), lưu bản phối phòng và chuyển thẳng sang giỏ hàng.',
            canonicalPath: '/studio',
          }),
          categories,
          products: catalogPage.items,
          presets,
          drafts,
          preloadComboId,
          preloadProductId,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderCart(req, res, next) {
      try {
        if (req.user && req.user.role === 'ADMIN') return res.redirect(303, '/admin');
        if (req.user && req.user.role === 'SHIPPER') return res.redirect(303, '/shipper');
        if (req.user && req.user.role === 'DRIVER') return res.redirect(303, '/driver');
        const cart = await cartService.buildCartSummary(req.user.id);
        let lastPlacedOrder = null;
        if (
          req.query.from === 'checkout' &&
          req.session &&
          req.session.payload &&
          req.session.payload.lastPlacedOrder
        ) {
          lastPlacedOrder = req.session.payload.lastPlacedOrder;
          const nextPayload = { ...req.session.payload };
          delete nextPayload.lastPlacedOrder;
          req.session.payload = nextPayload;
          await repository.saveSession(req.session);
        }
        return res.status(200).render('cart', {
          title: 'Giỏ Hàng — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Quản lý sản phẩm và combo trong giỏ hàng cá nhân HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/cart',
          }),
          cart,
          activeCoupons: commerceExtrasService ? await commerceExtrasService.listActiveCouponsPublic() : [],
          cartCount: cart.totalUnits,
          flash: req.query.msg || null,
          lastPlacedOrder,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderCheckout(req, res, next) {
      try {
        if (req.user && req.user.role === 'ADMIN') return res.redirect(303, '/admin');
        if (req.user && req.user.role === 'SHIPPER') return res.redirect(303, '/shipper');
        if (req.user && req.user.role === 'DRIVER') return res.redirect(303, '/driver');
        const [cart, savedAddress, userOrders] = await Promise.all([
          cartService.buildCartSummary(req.user.id),
          authService && typeof authService.getDefaultAddress === 'function'
            ? authService.getDefaultAddress(req.user.id)
            : Promise.resolve(null),
          checkoutAndOrderService.listUserOrders(req.user.id),
        ]);
        if (cart.items.length === 0) {
          const hasLast = Boolean(req.session && req.session.payload && req.session.payload.lastPlacedOrder);
          return res.redirect(303, hasLast ? '/cart?from=checkout' : '/cart');
        }
        const latestOrder = Array.isArray(userOrders) && userOrders[0] ? userOrders[0].order : null;
        const lastOrderAddress = latestOrder && latestOrder.shippingAddress && latestOrder.shippingProvince
          ? {
              province: latestOrder.shippingProvince,
              district: '',
              ward: '',
              street: latestOrder.shippingAddress,
              fullLine: latestOrder.shippingAddress,
            }
          : null;
        const prefillAddr = savedAddress || lastOrderAddress;
        const rawCoupon = typeof req.query.coupon === 'string' ? req.query.coupon.trim().toUpperCase() : '';
        const prefillCoupon = /^[A-Z0-9_-]{3,32}$/.test(rawCoupon) ? rawCoupon : '';
        return res.status(200).render('checkout', {
          title: 'Thanh Toán — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Hoàn tất đơn hàng COD hoặc PayOS Sandbox tại HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/checkout',
          }),
          cart,
          activeCoupons: commerceExtrasService ? await commerceExtrasService.listActiveCouponsPublic() : [],
          cartCount: cart.totalUnits,
          idempotencyKey: `chk-${crypto.randomUUID()}`,
          payosMode: config.payments.payosMode,
          bankTransferQrEnabled: Boolean(config.features && config.features.bankTransferQr),
          bankQrSimulationEnabled: Boolean(config.features && config.features.bankQrSimulationEnabled),
          savedAddress,
          lastOrderAddress,
          formValues: {
            recipientName: req.user ? req.user.fullName : '',
            phone: req.user && req.user.phone ? req.user.phone : '',
            province: prefillAddr ? prefillAddr.province : '',
            district: prefillAddr ? (prefillAddr.district || '') : '',
            ward: prefillAddr ? (prefillAddr.ward || '') : '',
            street: prefillAddr ? (prefillAddr.street || '') : '',
            address: prefillAddr ? (prefillAddr.fullLine || prefillAddr.street || '') : '',
            paymentMethod: 'COD',
            couponCode: prefillCoupon,
          },
          errorMessage: null,
        });
      } catch (err) {
        return next(err);
      }
    },

    async handleWebCheckout(req, res, next) {
      const baseStreet =
        typeof req.body.street === 'string' && req.body.street.trim()
          ? req.body.street.trim()
          : typeof req.body.address === 'string'
            ? req.body.address.trim()
            : '';
      const wardVal = typeof req.body.ward === 'string' ? req.body.ward.trim() : '';
      const districtVal = typeof req.body.district === 'string' ? req.body.district.trim() : '';
      const lowerBase = baseStreet.toLowerCase();
      const extraParts = [
        wardVal && !lowerBase.includes(wardVal.toLowerCase()) ? wardVal : '',
        districtVal && !lowerBase.includes(districtVal.toLowerCase()) ? districtVal : '',
      ].filter(Boolean);
      const effectiveAddress = [baseStreet, ...extraParts].filter(Boolean).join(', ');
      const checkoutBody = {
        ...req.body,
        address: effectiveAddress,
      };
      try {
        const result = await checkoutAndOrderService.checkout(req.user.id, checkoutBody, {
          idempotencyKey: req.body.idempotencyKey || '',
          correlationId: req.correlationId,
        });
        if (req.session) {
          req.session.payload = {
            ...(req.session.payload || {}),
            lastPlacedOrder: { id: result.order.id, orderCode: result.order.orderCode },
          };
          await repository.saveSession(req.session);
        }
        return res.redirect(303, `/orders/${result.order.id}`);
      } catch (err) {
        try {
          const cart = await cartService.buildCartSummary(req.user.id);
          return res.status(err.statusCode || 400).render('checkout', {
            title: 'Thanh Toán — HomeDecor Studio',
            seo: buildSeo(req, config, {
              description: 'Hoàn tất đơn hàng COD hoặc PayOS Sandbox tại HomeDecor Studio.',
              robots: 'noindex, nofollow',
              canonicalPath: '/checkout',
            }),
            cart,
            activeCoupons: commerceExtrasService ? await commerceExtrasService.listActiveCouponsPublic() : [],
            cartCount: cart.totalUnits,
            idempotencyKey: `chk-${crypto.randomUUID()}`,
            payosMode: config.payments.payosMode,
            bankTransferQrEnabled: Boolean(config.features && config.features.bankTransferQr),
            savedAddress: null,
            lastOrderAddress: null,
            formValues: {
              recipientName: typeof req.body.recipientName === 'string' ? req.body.recipientName : '',
              phone: typeof req.body.phone === 'string' ? req.body.phone : '',
              province: typeof req.body.province === 'string' ? req.body.province : '',
              district: typeof req.body.district === 'string' ? req.body.district : '',
              ward: typeof req.body.ward === 'string' ? req.body.ward : '',
              street: typeof req.body.street === 'string' ? req.body.street : '',
              address: effectiveAddress,
              paymentMethod: typeof req.body.paymentMethod === 'string' ? req.body.paymentMethod : 'COD',
              couponCode: typeof req.body.couponCode === 'string' ? req.body.couponCode : '',
            },
            errorMessage: localizeCheckoutError(err),
          });
        } catch (nestedErr) {
          return next(nestedErr);
        }
      }
    },

    async renderOrders(req, res, next) {
      try {
        if (req.user && req.user.role === 'ADMIN') return res.redirect(303, '/admin');
        if (req.user && req.user.role === 'SHIPPER') return res.redirect(303, '/shipper');
        if (req.user && req.user.role === 'DRIVER') return res.redirect(303, '/driver');
        if (typeof checkoutAndOrderService.maybeSweepOverdueOrdersThrottled === 'function') {
          await checkoutAndOrderService.maybeSweepOverdueOrdersThrottled({ correlationId: req.correlationId });
        }
        const [orders, cartCount] = await Promise.all([
          checkoutAndOrderService.listUserOrders(req.user.id),
          loadCartCount(req),
        ]);
        return res.status(200).render('orders', {
          title: 'Đơn Hàng Của Tôi — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Lịch sử đơn hàng cá nhân tại HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/orders',
          }),
          orders,
          formatViDateTime,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderOrderDetail(req, res, next) {
      try {
        if (typeof checkoutAndOrderService.maybeAutoExpireSingleOrder === 'function') {
          await checkoutAndOrderService.maybeAutoExpireSingleOrder(req.params.id, { correlationId: req.correlationId });
        }
        let actorForRead = req.user;
        if (req.user.role === 'SHIPPER' && fulfillmentService) {
          const allowed = await fulfillmentService.canShipperAccessOrder(req.user.id, req.params.id);
          if (allowed) actorForRead = { ...req.user, role: 'ADMIN' };
        } else if (req.user.role === 'DRIVER' && fulfillmentService) {
          const allowed = await fulfillmentService.canDriverAccessOrder(req.user.id, req.params.id);
          if (allowed) actorForRead = { ...req.user, role: 'ADMIN' };
        }
        const [bundle, cartCount, shipment] = await Promise.all([
          checkoutAndOrderService.getOrderForActor(req.params.id, actorForRead),
          loadCartCount(req),
          fulfillmentService ? fulfillmentService.getShipmentForOrder(req.params.id) : Promise.resolve(null),
        ]);
        const rawTimeline =
          repository && typeof repository.listAuditLogsFiltered === 'function'
            ? await repository.listAuditLogsFiltered({
                entityType: 'ORDER',
                entityId: bundle.order.id,
                limit: 30,
              })
            : [];
        const orderTimeline = sanitizeTimelineForActor(rawTimeline, req.user);
        const shouldShowQr =
          bundle.order.status === 'PENDING' &&
          bundle.order.paymentMethod === 'BANK_TRANSFER_QR' &&
          bundle.payment &&
          bundle.payment.status === 'PENDING' &&
          Boolean(bundle.payment.qrCode);
        const qrSvg = shouldShowQr ? renderQrSvg(bundle.payment.qrCode) : null;
        return res.status(200).render('order_detail', {
          title: `Đơn Hàng ${bundle.order.orderCode} — HomeDecor Studio`,
          seo: buildSeo(req, config, {
            description: 'Chi tiết trạng thái và vận đơn của đơn hàng HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: `/orders/${encodeURIComponent(bundle.order.id)}`,
          }),
          bundle,
          shipment,
          orderTimeline,
          qrSvg,
          bankQrSimulationEnabled: Boolean(config.features && config.features.bankQrSimulationEnabled),
          formatViDateTime,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderAccount(req, res, next) {
      try {
        if (req.user && req.user.role === 'ADMIN') return res.redirect(303, '/admin');
        if (req.user && req.user.role === 'SHIPPER') return res.redirect(303, '/shipper');
        if (req.user && req.user.role === 'DRIVER') return res.redirect(303, '/driver');
        const [userRecord, cartCount, needsInitialPassword, defaultAddress] = await Promise.all([
          repository.findUserById(req.user.id),
          loadCartCount(req),
          authService && typeof authService.needsInitialPassword === 'function'
            ? authService.needsInitialPassword(req.user.id)
            : Promise.resolve(false),
          authService && typeof authService.getDefaultAddress === 'function'
            ? authService.getDefaultAddress(req.user.id)
            : Promise.resolve(null),
        ]);
        const profile = userRecord
          ? {
              id: userRecord.id,
              email: userRecord.email,
              fullName: userRecord.fullName,
              phone: userRecord.phone,
              role: userRecord.role,
              privacyNoticeAcknowledgedAt: userRecord.privacyNoticeAcknowledgedAt,
            }
          : req.user;
        return res.status(200).render('account', {
          title: 'Tài Khoản Của Tôi — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Quản lý hồ sơ, mật khẩu và quyền riêng tư tài khoản HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/account',
          }),
          profile,
          defaultAddress,
          needsInitialPassword: Boolean(needsInitialPassword),
          passwordOtpRequired: Boolean(authService && typeof authService.isPasswordOtpRequired === 'function' && authService.isPasswordOtpRequired()),
          maskedEmail: authService && typeof authService.getMaskedOtpEmail === 'function' ? authService.getMaskedOtpEmail(profile.email) : (authService && typeof authService.maskEmailAddress === 'function' ? authService.maskEmailAddress(profile.email) : ''),
          formatViDateTime,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderOrderLookup(req, res, next) {
      try {
        const cartCount = await loadCartCount(req);
        const lookupQuery = typeof req.query.orderCode === 'string' ? req.query.orderCode.trim().toUpperCase() : '';
        let foundBundle = null;
        let lookupError = null;
        if (req.user && lookupQuery) {
          const userOrders = await checkoutAndOrderService.listUserOrders(req.user.id);
          foundBundle = userOrders.find((b) => b.order.orderCode.toUpperCase() === lookupQuery) || null;
          if (!foundBundle) {
            lookupError = `Không tìm thấy đơn hàng "${lookupQuery}" thuộc tài khoản của bạn.`;
          }
        }
        return res.status(200).render('order_lookup', {
          title: 'Tra Cứu Đơn Hàng — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Tra cứu mã đơn hàng thuộc tài khoản HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/tra-cuu-don-hang',
          }),
          lookupQuery,
          foundBundle,
          lookupError,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderPrivacy(req, res, next) {
      try {
        return res.status(200).render('privacy', {
          title: 'Chính Sách Bảo Vệ Dữ Liệu Cá Nhân — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Chính sách bảo vệ dữ liệu cá nhân, đồng thuận và quyền DSAR của khách hàng tại HomeDecor Studio.',
            canonicalPath: '/privacy',
          }),
          cartCount: await loadCartCount(req),
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderTerms(req, res, next) {
      try {
        return res.status(200).render('terms', {
          title: 'Điều Khoản Sử Dụng — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Điều khoản sử dụng, đặt hàng, thanh toán và miễn trừ ước lượng ±15% của HomeDecor Studio.',
            canonicalPath: '/terms',
          }),
          cartCount: await loadCartCount(req),
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderPayOsCallback(req, res, next) {
      try {
        // ADR-03: Return/Cancel callbacks NEVER mutate order status to PAID!
        const outcome = req.path.includes('cancel') ? 'cancelled' : 'return';
        const orderCode = typeof req.query.orderCode === 'string' ? req.query.orderCode.trim().slice(0, 64) : '';
        let matchedOrderId = null;
        if (req.user && orderCode) {
          const userOrders = await checkoutAndOrderService.listUserOrders(req.user.id);
          const match = userOrders.find((b) => b.order.orderCode === orderCode);
          if (match) matchedOrderId = match.order.id;
        }
        return res.status(200).render('payos_return', {
          title: outcome === 'cancelled' ? 'Hủy Thanh Toán PayOS — HomeDecor Studio' : 'Phản Hồi PayOS — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Trang phản hồi phiên thanh toán PayOS Sandbox tại HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: outcome === 'cancelled' ? '/payos/cancel' : '/payos/return',
          }),
          outcome,
          orderCode,
          matchedOrderId,
          cartCount: await loadCartCount(req),
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderLogin(req, res, next) {
      try {
        const nextUrl = sanitizeRelativeNextUrl(req.query.next);
        return res.status(200).render('login', {
          title: 'Đăng Nhập — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đăng nhập tài khoản HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/auth/login',
          }),
          nextUrl,
          errorMessage: null,
          cartCount: await loadCartCount(req),
        });
      } catch (err) {
        return next(err);
      }
    },

    async handleWebLogin(req, res, next) {
      const nextUrl = sanitizeRelativeNextUrl(req.body.next || req.query.next);
      try {
        const user = await authService.authenticate(req.body, { correlationId: req.correlationId });
        const guestSid = req.session.sessionId;
        await req.regenerateSession({ userId: user.id });
        await cartService.mergeGuestCartOnLogin(guestSid, user.id);
        if (nextUrl) {
          return res.redirect(303, nextUrl);
        }
        let targetRole = user.role;
        if (user.role === 'CUSTOMER' && fulfillmentService) {
          if (typeof fulfillmentService.resolveOperationalRole === 'function') {
            const opRole = await fulfillmentService.resolveOperationalRole(user.id);
            if (opRole) targetRole = opRole;
          } else if (await fulfillmentService.isShipperUserId(user.id)) {
            targetRole = 'SHIPPER';
          }
        }
        return res.redirect(303, targetRole === 'ADMIN' ? '/admin' : targetRole === 'DRIVER' ? '/driver' : targetRole === 'SHIPPER' ? '/shipper' : '/');
      } catch (err) {
        return res.status(err.statusCode || 401).render('login', {
          title: 'Đăng Nhập — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đăng nhập tài khoản HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/auth/login',
          }),
          nextUrl,
          errorMessage: err.publicMessage || 'Đăng nhập thất bại.',
          cartCount: 0,
        });
      }
    },

    async renderRegister(req, res, next) {
      try {
        return res.status(200).render('register', {
          title: 'Đăng Ký — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đăng ký tài khoản mua sắm HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/auth/register',
          }),
          errorMessage: null,
          cartCount: await loadCartCount(req),
        });
      } catch (err) {
        return next(err);
      }
    },

    async handleWebRegister(req, res, next) {
      try {
        const user = await authService.register(
          {
            ...req.body,
            privacyNoticeAccepted: req.body.privacyNoticeAccepted === 'on' || req.body.privacyNoticeAccepted === true,
          },
          { correlationId: req.correlationId }
        );
        const guestSid = req.session.sessionId;
        await req.regenerateSession({ userId: user.id });
        await cartService.mergeGuestCartOnLogin(guestSid, user.id);
        return res.redirect(303, '/');
      } catch (err) {
        return res.status(err.statusCode || 400).render('register', {
          title: 'Đăng Ký — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đăng ký tài khoản mua sắm HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/auth/register',
          }),
          errorMessage: err.publicMessage || 'Đăng ký thất bại.',
          cartCount: 0,
        });
      }
    },

    async handleWebLogout(req, res, next) {
      try {
        await req.destroySession();
        return res.redirect(303, '/');
      } catch (err) {
        return next(err);
      }
    },

    async renderForgotPassword(req, res, next) {
      try {
        return res.status(200).render('forgot_password', {
          title: 'Quên Mật Khẩu — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Khôi phục mật khẩu tài khoản HomeDecor Studio qua email xác thực một lần.',
            robots: 'noindex, nofollow',
            canonicalPath: '/quen-mat-khau',
          }),
          errorMessage: null,
          successMessage: null,
          emailConfigured: Boolean(config.email && config.email.provider && config.email.provider !== 'disabled'),
          cartCount: await loadCartCount(req),
        });
      } catch (err) {
        return next(err);
      }
    },

    async handleWebForgotPassword(req, res, next) {
      try {
        const origin = resolvePublicOrigin(req, config);
        const result = await authService.requestPasswordReset(
          { email: req.body && req.body.email },
          { baseUrl: origin, correlationId: req.correlationId }
        );
        return res.status(200).render('forgot_password', {
          title: 'Quên Mật Khẩu — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Khôi phục mật khẩu tài khoản HomeDecor Studio qua email xác thực một lần.',
            robots: 'noindex, nofollow',
            canonicalPath: '/quen-mat-khau',
          }),
          errorMessage: null,
          successMessage: result.message,
          emailConfigured: Boolean(result.emailConfigured),
          cartCount: await loadCartCount(req),
        });
      } catch (err) {
        return res.status(err.statusCode || 400).render('forgot_password', {
          title: 'Quên Mật Khẩu — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Khôi phục mật khẩu tài khoản HomeDecor Studio qua email xác thực một lần.',
            robots: 'noindex, nofollow',
            canonicalPath: '/quen-mat-khau',
          }),
          errorMessage: err.publicMessage || 'Không thể xử lý yêu cầu quên mật khẩu.',
          successMessage: null,
          emailConfigured: Boolean(config.email && config.email.provider && config.email.provider !== 'disabled'),
          cartCount: 0,
        });
      }
    },

    async renderResetPassword(req, res, next) {
      try {
        const token = typeof req.query.token === 'string' ? req.query.token.trim().slice(0, 200) : '';
        return res.status(200).render('reset_password', {
          title: 'Đặt Lại Mật Khẩu — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đặt lại mật khẩu mới bằng liên kết xác thực một lần.',
            robots: 'noindex, nofollow',
            canonicalPath: '/dat-lai-mat-khau',
          }),
          token,
          errorMessage: null,
          successMessage: null,
          cartCount: await loadCartCount(req),
        });
      } catch (err) {
        return next(err);
      }
    },

    async handleWebResetPassword(req, res, next) {
      const token = typeof (req.body && req.body.token) === 'string' ? req.body.token.trim().slice(0, 200) : '';
      try {
        await authService.resetPasswordWithToken(
          {
            token,
            newPassword: req.body && req.body.newPassword,
          },
          { correlationId: req.correlationId }
        );
        return res.status(200).render('reset_password', {
          title: 'Đặt Lại Mật Khẩu — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đặt lại mật khẩu mới bằng liên kết xác thực một lần.',
            robots: 'noindex, nofollow',
            canonicalPath: '/dat-lai-mat-khau',
          }),
          token: '',
          errorMessage: null,
          successMessage: 'Mật khẩu đã được cập nhật và toàn bộ phiên cũ đã được đăng xuất. Bạn có thể đăng nhập lại ngay.',
          cartCount: 0,
        });
      } catch (err) {
        return res.status(err.statusCode || 400).render('reset_password', {
          title: 'Đặt Lại Mật Khẩu — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đặt lại mật khẩu mới bằng liên kết xác thực một lần.',
            robots: 'noindex, nofollow',
            canonicalPath: '/dat-lai-mat-khau',
          }),
          token,
          errorMessage: err.publicMessage || 'Không thể đặt lại mật khẩu.',
          successMessage: null,
          cartCount: 0,
        });
      }
    },

    async handleGoogleOAuthStart(req, res, next) {
      try {
        const nextUrl = sanitizeRelativeNextUrl(req.query.next);
        if (!googleOAuthClient || !googleOAuthClient.enabled) {
          return res.status(503).render('login', {
            title: 'Đăng Nhập — HomeDecor Studio',
            seo: buildSeo(req, config, {
              description: 'Đăng nhập tài khoản HomeDecor Studio.',
              robots: 'noindex, nofollow',
              canonicalPath: '/auth/login',
            }),
            nextUrl,
            errorMessage: 'Đăng nhập Google chưa được cấu hình trên môi trường này (cần Web OAuth Client ID / Secret và bật FEATURE_GOOGLE_OAUTH=true).',
            cartCount: await loadCartCount(req),
          });
        }
        const pkce = googleOAuthClient.generatePkcePair();
        req.session.payload = {
          ...(req.session.payload || {}),
          googleOAuth: {
            state: pkce.state,
            nonce: pkce.nonce,
            codeVerifier: pkce.codeVerifier,
            nextUrl,
            createdAtMs: Date.now(),
          },
        };
        await repository.saveSession(req.session);
        const redirectUrl = googleOAuthClient.buildAuthorizationUrl({
          codeChallenge: pkce.codeChallenge,
          state: pkce.state,
          nonce: pkce.nonce,
        });
        return res.redirect(302, redirectUrl);
      } catch (err) {
        return next(err);
      }
    },

    async handleGoogleOAuthCallback(req, res, _next) {
      const renderLoginErr = async (message, statusCode = 401) =>
        res.status(statusCode).render('login', {
          title: 'Đăng Nhập — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đăng nhập tài khoản HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/auth/login',
          }),
          nextUrl: '',
          errorMessage: message,
          cartCount: 0,
        });

      try {
        if (!googleOAuthClient || !googleOAuthClient.enabled) {
          return renderLoginErr('Đăng nhập Google hiện đang tắt trên môi trường này.', 503);
        }
        const saved = req.session && req.session.payload && req.session.payload.googleOAuth;
        // Consume one-time PKCE/state immediately
        if (req.session && req.session.payload && req.session.payload.googleOAuth) {
          const rest = { ...req.session.payload };
          delete rest.googleOAuth;
          req.session.payload = rest;
          await repository.saveSession(req.session);
        }
        if (req.query.error) {
          return renderLoginErr('Bạn đã hủy hoặc từ chối đăng nhập bằng Google.', 401);
        }
        const providedState = typeof req.query.state === 'string' ? req.query.state : '';
        const providedCode = typeof req.query.code === 'string' ? req.query.code : '';
        if (
          !saved ||
          !saved.state ||
          !saved.codeVerifier ||
          Date.now() - Number(saved.createdAtMs || 0) > 10 * 60 * 1000 ||
          !googleOAuthClient.constantTimeTokenEqual(providedState, saved.state)
        ) {
          return renderLoginErr('Phiên xác thực Google không hợp lệ hoặc đã hết hạn (lỗi state/CSRF).', 401);
        }

        const profile = await googleOAuthClient.exchangeCodeAndVerify({
          code: providedCode,
          codeVerifier: saved.codeVerifier,
          expectedNonce: saved.nonce,
        });
        const user = await authService.authenticateOrRegisterGoogleUser(profile, {
          correlationId: req.correlationId,
        });
        const guestSid = req.session.sessionId;
        await req.regenerateSession({ userId: user.id });
        await cartService.mergeGuestCartOnLogin(guestSid, user.id);
        return res.redirect(303, saved.nextUrl || '/');
      } catch (err) {
        return renderLoginErr(err.publicMessage || 'Đăng nhập bằng Google thất bại.', err.statusCode || 401);
      }
    },

    renderRobotsTxt(req, res) {
      const origin = resolvePublicOrigin(req, config);
      const lines = [
        'User-agent: *',
        'Allow: /',
        'Disallow: /admin',
        'Disallow: /account',
        'Disallow: /tai-khoan',
        'Disallow: /orders',
        'Disallow: /cart',
        'Disallow: /checkout',
        'Disallow: /auth',
        'Disallow: /tra-cuu-don-hang',
        'Disallow: /payos',
        'Disallow: /api',
        `Sitemap: ${origin}/sitemap.xml`,
      ];
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send(`${lines.join('\n')}\n`);
    },

    async renderSitemapXml(req, res, next) {
      try {
        const origin = resolvePublicOrigin(req, config);
        const products = await repository.listProducts({ includeDeleted: false });
        const staticEntries = [
          { path: '/', priority: '1.0', changefreq: 'daily' },
          { path: '/catalog', priority: '0.9', changefreq: 'daily' },
          { path: '/combos', priority: '0.8', changefreq: 'weekly' },
          { path: '/studio', priority: '0.8', changefreq: 'weekly' },
          { path: '/chinh-sach-bao-mat', priority: '0.3', changefreq: 'monthly' },
          { path: '/dieu-khoan', priority: '0.3', changefreq: 'monthly' },
        ];
        const productEntries = products.map((p) => ({
          path: `/san-pham/${encodeURIComponent(p.slug || p.id)}`,
          priority: '0.7',
          changefreq: 'weekly',
        }));
        const urlsXml = [...staticEntries, ...productEntries]
          .map(
            (e) =>
              `  <url>\n    <loc>${escapeXml(`${origin}${e.path}`)}</loc>\n    <changefreq>${e.changefreq}</changefreq>\n    <priority>${e.priority}</priority>\n  </url>`
          )
          .join('\n');
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlsXml}\n</urlset>\n`;
        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        return res.status(200).send(xml);
      } catch (err) {
        return next(err);
      }
    },

    async renderAdmin(req, res, next) {
      try {
        if (typeof checkoutAndOrderService.maybeSweepOverdueOrdersThrottled === 'function') {
          await checkoutAndOrderService.maybeSweepOverdueOrdersThrottled({ correlationId: req.correlationId });
        }
        const auditFilters = {
          auditAction: typeof req.query.auditAction === 'string' ? req.query.auditAction.trim() : '',
          auditRole: typeof req.query.auditRole === 'string' ? req.query.auditRole.trim() : '',
          auditEntityType: typeof req.query.auditEntityType === 'string' ? req.query.auditEntityType.trim() : '',
        };
        // Load shared operational maps once & avoid saturating TiDB Serverless's 2-connection pool waiter queue
        const roleMaps =
          fulfillmentService && typeof fulfillmentService.loadOperationalRoleMaps === 'function'
            ? await fulfillmentService.loadOperationalRoleMaps({ forceRefresh: true })
            : { shippers: new Map(), drivers: new Map() };
        const [dashboard, shipmentMap] = await Promise.all([
          adminService.getDashboardOverview({ ...auditFilters, roleMaps }),
          fulfillmentService ? fulfillmentService.loadShipmentEventsMap() : Promise.resolve(new Map()),
        ]);
        const cartCount = await loadCartCount(req);
        const allUsersSafe = Array.isArray(dashboard.usersSafe)
          ? dashboard.usersSafe
          : typeof repository.listUsersSafe === 'function'
            ? await repository.listUsersSafe({ limit: 200 })
            : [];
        const usersById = new Map(allUsersSafe.map((u) => [String(u.id), u]));
        const shippers = fulfillmentService
          ? await fulfillmentService.listShippersWithMetrics({
              roleMap: roleMaps.shippers,
              shipMap: shipmentMap,
              allOrders: dashboard.orders,
              usersById,
            })
          : [];
        const drivers =
          fulfillmentService && typeof fulfillmentService.listDriversWithMetrics === 'function'
            ? await fulfillmentService.listDriversWithMetrics({
                roleMap: roleMaps.drivers,
                shipMap: shipmentMap,
                allOrders: dashboard.orders,
                usersById,
              })
            : [];
        const assignedOpIds = new Set([...(shippers || []).map((s) => s.id), ...(drivers || []).map((d) => d.id)]);
        const eligibleCustomersForShipper = allUsersSafe.filter((u) => u.role === 'CUSTOMER' && !assignedOpIds.has(u.id));
        const shipmentsByOrderId = {};
        if (shipmentMap && typeof shipmentMap.entries === 'function') {
          for (const [k, v] of shipmentMap.entries()) shipmentsByOrderId[k] = v;
        }
        const productsById = new Map((dashboard.products || []).map((p) => [p.id, p]));
        const orderBulkinessById = {};
        if (fulfillmentService && typeof fulfillmentService.classifyOrderBulkiness === 'function') {
          for (const b of dashboard.orders || []) {
            orderBulkinessById[b.order.id] = fulfillmentService.classifyOrderBulkiness(b, productsById);
          }
        }
        return res.status(200).render('admin', {
          title: 'Quản Trị Vận Hành — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Trang quản trị nội bộ HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/admin',
          }),
          dashboard,
          shippers,
          drivers,
          orderBulkinessById,
          eligibleCustomersForShipper,
          shipmentsByOrderId,
          carriers: fulfillmentService ? fulfillmentService.PLATFORM_CARRIERS : [],
          coupons: commerceExtrasService ? await commerceExtrasService.listAllCouponsAdmin() : [],
          reviews: commerceExtrasService && typeof commerceExtrasService.listAllReviewsAdmin === 'function' ? await commerceExtrasService.listAllReviewsAdmin() : [],
          auditFilters,
          catalogStyles: adminService.CATALOG_STYLES,
          catalogProductTypes: adminService.CATALOG_PRODUCT_TYPES,
          formatViDateTime,
          cartCount,
          passwordOtpRequired: Boolean(authService && typeof authService.isPasswordOtpRequired === 'function' && authService.isPasswordOtpRequired()),
          maskedEmail: authService && typeof authService.getMaskedOtpEmail === 'function' ? authService.getMaskedOtpEmail(req.user.email) : (authService && typeof authService.maskEmailAddress === 'function' ? authService.maskEmailAddress(req.user.email) : ''),
          shippingProviderLabel: config.shipping && config.shipping.providerMode ? String(config.shipping.providerMode).toUpperCase() : 'DEMO_ZONE',
          storageDriver: config.storage.driver,
          payosMode: config.payments.payosMode,
          payosLiveReadiness:
            paymentGatewayService && typeof paymentGatewayService.getPayOsLiveReadinessStatus === 'function'
              ? paymentGatewayService.getPayOsLiveReadinessStatus()
              : { mode: config.payments.payosMode, liveActive: false, gates: {}, missingGates: [] },
          bankQrSimulationEnabled: Boolean(config.features && config.features.bankQrSimulationEnabled),
          gmailApiSyncEnabled: Boolean(
            config.features &&
              config.features.bankTransferQr &&
              config.payments &&
              config.payments.gmailApiSyncEnabled &&
              config.payments.gmailOauthClientId &&
              config.payments.gmailOauthClientSecret &&
              config.payments.gmailOauthRefreshToken
          ),
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderShipperPortal(req, res, next) {
      try {
        const [portal, cartCount] = await Promise.all([
          fulfillmentService.listShipperPortalData(req.user.id),
          loadCartCount(req),
        ]);
        return res.status(200).render('shipper', {
          title: 'Cổng Vận Chuyển HDS Express — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Cổng quản lý lấy hàng, giao vận và đối soát COD dành cho Shipper.',
            robots: 'noindex, nofollow',
            canonicalPath: '/shipper',
          }),
          portal,
          passwordOtpRequired: Boolean(authService && typeof authService.isPasswordOtpRequired === 'function' && authService.isPasswordOtpRequired()),
          maskedEmail: authService && typeof authService.getMaskedOtpEmail === 'function' ? authService.getMaskedOtpEmail(req.user.email) : (authService && typeof authService.maskEmailAddress === 'function' ? authService.maskEmailAddress(req.user.email) : ''),
          formatViDateTime,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderDriverPortal(req, res, next) {
      try {
        const [portal, cartCount] = await Promise.all([
          fulfillmentService.listDriverPortalData(req.user.id),
          loadCartCount(req),
        ]);
        return res.status(200).render('driver', {
          title: 'Cổng Tài Xế Xe Tải & Giao Lắp — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Cổng quản lý xuất bến, giao lắp nội thất cồng kềnh và đối soát COD dành cho Tài xế xe tải.',
            robots: 'noindex, nofollow',
            canonicalPath: '/driver',
          }),
          portal,
          passwordOtpRequired: Boolean(authService && typeof authService.isPasswordOtpRequired === 'function' && authService.isPasswordOtpRequired()),
          maskedEmail: authService && typeof authService.getMaskedOtpEmail === 'function' ? authService.getMaskedOtpEmail(req.user.email) : (authService && typeof authService.maskEmailAddress === 'function' ? authService.maskEmailAddress(req.user.email) : ''),
          formatViDateTime,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderAdminCustomers(req, res, next) {
      try {
        const filters = {
          q: typeof req.query.q === 'string' ? req.query.q.trim() : '',
          role: typeof req.query.role === 'string' ? req.query.role.trim().toUpperCase() : '',
        };
        const [customers, cartCount] = await Promise.all([
          adminService.listCustomers(filters),
          loadCartCount(req),
        ]);
        return res.status(200).render('admin_customers', {
          title: 'Quản Lý Khách Hàng — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Danh sách tài khoản khách hàng chỉ đọc trong trang quản trị nội bộ.',
            robots: 'noindex, nofollow',
            canonicalPath: '/admin/customers',
          }),
          customers,
          filters,
          formatViDateTime,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderAdminCustomerDetail(req, res, next) {
      try {
        const [detail, cartCount] = await Promise.all([
          adminService.getCustomerDetail(req.params.customerId),
          loadCartCount(req),
        ]);
        return res.status(200).render('admin_customer_detail', {
          title: `Tài Khoản ${detail.customer.fullName} — Quản Trị HomeDecor Studio`,
          seo: buildSeo(req, config, {
            description: 'Thông tin tài khoản khách hàng chỉ đọc trong trang quản trị nội bộ.',
            robots: 'noindex, nofollow',
            canonicalPath: `/admin/customers/${encodeURIComponent(detail.customer.id)}`,
          }),
          detail,
          formatViDateTime,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },
  });
}

module.exports = Object.freeze({
  createWebController,
});
