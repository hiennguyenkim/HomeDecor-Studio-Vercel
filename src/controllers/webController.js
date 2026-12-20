'use strict';

const crypto = require('node:crypto');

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

function buildSeo(req, config, { description, robots = 'index, follow', ogType = 'website', canonicalPath = null }) {
  const origin = resolvePublicOrigin(req, config);
  const pathPart = canonicalPath || req.path || '/';
  return {
    description: String(description || '').trim().slice(0, 160),
    robots,
    ogType,
    canonicalUrl: `${origin}${pathPart}`,
  };
}

function createWebController({
  repository,
  catalogService,
  cartService,
  checkoutAndOrderService,
  previewStudioService,
  adminService,
  authService,
  config,
}) {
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
          catalogService.searchProducts({ page: 1, pageSize: 8 }),
          catalogService.listCuratedCombos(),
          catalogService.getAssetReadinessSummary(),
          loadCartCount(req),
        ]);
        return res.status(200).render('home', {
          title: 'HomeDecor Studio — Nội Thất & Preview Your Space',
          seo: buildSeo(req, config, {
            description: 'Khám phá nội thất phong cách Bắc Âu, Tối giản, Hiện đại kèm công cụ bố trí phòng Preview Your Space 2.5D tại HomeDecor Studio.',
            canonicalPath: '/',
          }),
          categories,
          featuredProducts: catalogPage.items,
          combos: comboData.combos.slice(0, 3),
          assetSummary,
          cartCount,
          storageDriver: config.storage.driver,
          payosMode: config.payments.payosMode,
          bankQrSimulationEnabled: Boolean(config.features && config.features.bankQrSimulationEnabled),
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
          result,
          query: req.query,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderProductDetail(req, res, next) {
      try {
        const [product, cartCount] = await Promise.all([
          catalogService.getProductById(req.params.id),
          loadCartCount(req),
        ]);
        const defaultFit = previewStudioService.runWallFitCheck({
          productLengthCm: product.lengthCm,
          productDepthCm: product.depthCm,
          room: { preset: 'STANDARD_2BR' },
        });
        return res.status(200).render('product_detail', {
          title: `${product.name} — HomeDecor Studio`,
          seo: buildSeo(req, config, {
            description: `${product.name} (${product.lengthCm}×${product.depthCm}×${product.heightCm}cm, ${product.material}) — ${product.priceFormatted}. Kiểm tra độ vừa tường trực tuyến.`,
            ogType: 'product',
            canonicalPath: `/products/${encodeURIComponent(product.id)}`,
          }),
          product,
          defaultFit,
          roomPresets: previewStudioService.getStudioPresets().wallFitRoomPresets,
          cartCount,
        });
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
        const [catalogPage, drafts, cartCount] = await Promise.all([
          catalogService.searchProducts({ page: 1, pageSize: 20 }),
          req.user ? previewStudioService.listUserDrafts(req.user.id) : Promise.resolve([]),
          loadCartCount(req),
        ]);
        const presets = previewStudioService.getStudioPresets();
        const rawCombo = typeof req.query.combo === 'string' ? req.query.combo.trim().toUpperCase() : '';
        const preloadComboId = /^COMBO-0[1-6]$/.test(rawCombo) ? rawCombo : '';
        return res.status(200).render('studio', {
          title: 'Preview Your Space 2.5D Studio — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Công cụ bố trí nội thất 2.5D tương tác Fabric.js theo đúng tỷ lệ tường thực (cm), lưu bản phối phòng và chuyển thẳng sang giỏ hàng.',
            canonicalPath: '/studio',
          }),
          products: catalogPage.items,
          presets,
          drafts,
          preloadComboId,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderCart(req, res, next) {
      try {
        const cart = await cartService.buildCartSummary(req.user.id);
        return res.status(200).render('cart', {
          title: 'Giỏ Hàng — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Quản lý sản phẩm và combo trong giỏ hàng cá nhân HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/cart',
          }),
          cart,
          cartCount: cart.totalUnits,
          flash: req.query.msg || null,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderCheckout(req, res, next) {
      try {
        const cart = await cartService.buildCartSummary(req.user.id);
        if (cart.items.length === 0) {
          return res.redirect('/cart');
        }
        return res.status(200).render('checkout', {
          title: 'Thanh Toán — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Hoàn tất đơn hàng COD hoặc PayOS Sandbox tại HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/checkout',
          }),
          cart,
          cartCount: cart.totalUnits,
          idempotencyKey: `chk-${crypto.randomUUID()}`,
          payosMode: config.payments.payosMode,
          bankTransferQrEnabled: Boolean(config.features && config.features.bankTransferQr),
          errorMessage: null,
        });
      } catch (err) {
        return next(err);
      }
    },

    async handleWebCheckout(req, res, next) {
      try {
        const result = await checkoutAndOrderService.checkout(req.user.id, req.body, {
          idempotencyKey: req.body.idempotencyKey || '',
          correlationId: req.correlationId,
        });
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
            cartCount: cart.totalUnits,
            idempotencyKey: `chk-${crypto.randomUUID()}`,
            payosMode: config.payments.payosMode,
            bankTransferQrEnabled: Boolean(config.features && config.features.bankTransferQr),
            errorMessage: err.publicMessage || 'Không thể hoàn tất đơn hàng.',
          });
        } catch (nestedErr) {
          return next(nestedErr);
        }
      }
    },

    async renderOrders(req, res, next) {
      try {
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
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderOrderDetail(req, res, next) {
      try {
        const [bundle, cartCount] = await Promise.all([
          checkoutAndOrderService.getOrderForActor(req.params.id, req.user),
          loadCartCount(req),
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
        return res.status(200).render('order_detail', {
          title: `Đơn Hàng ${bundle.order.orderCode} — HomeDecor Studio`,
          seo: buildSeo(req, config, {
            description: 'Chi tiết trạng thái và vận đơn của đơn hàng HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: `/orders/${encodeURIComponent(bundle.order.id)}`,
          }),
          bundle,
          orderTimeline,
          cartCount,
        });
      } catch (err) {
        return next(err);
      }
    },

    async renderAccount(req, res, next) {
      try {
        const [userRecord, cartCount] = await Promise.all([
          repository.findUserById(req.user.id),
          loadCartCount(req),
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
        return res.status(200).render('login', {
          title: 'Đăng Nhập — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đăng nhập tài khoản HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/auth/login',
          }),
          errorMessage: null,
          cartCount: await loadCartCount(req),
        });
      } catch (err) {
        return next(err);
      }
    },

    async handleWebLogin(req, res, next) {
      try {
        const user = await authService.authenticate(req.body, { correlationId: req.correlationId });
        const guestSid = req.session.sessionId;
        await req.regenerateSession({ userId: user.id });
        await cartService.mergeGuestCartOnLogin(guestSid, user.id);
        return res.redirect(303, user.role === 'ADMIN' ? '/admin' : '/');
      } catch (err) {
        return res.status(err.statusCode || 401).render('login', {
          title: 'Đăng Nhập — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Đăng nhập tài khoản HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/auth/login',
          }),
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
          path: `/products/${encodeURIComponent(p.id)}`,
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
        const auditFilters = {
          auditAction: typeof req.query.auditAction === 'string' ? req.query.auditAction.trim() : '',
          auditRole: typeof req.query.auditRole === 'string' ? req.query.auditRole.trim() : '',
          auditEntityType: typeof req.query.auditEntityType === 'string' ? req.query.auditEntityType.trim() : '',
        };
        const [dashboard, cartCount] = await Promise.all([
          adminService.getDashboardOverview(auditFilters),
          loadCartCount(req),
        ]);
        return res.status(200).render('admin', {
          title: 'Quản Trị Vận Hành — HomeDecor Studio',
          seo: buildSeo(req, config, {
            description: 'Trang quản trị nội bộ HomeDecor Studio.',
            robots: 'noindex, nofollow',
            canonicalPath: '/admin',
          }),
          dashboard,
          auditFilters,
          catalogStyles: adminService.CATALOG_STYLES,
          catalogProductTypes: adminService.CATALOG_PRODUCT_TYPES,
          cartCount,
          storageDriver: config.storage.driver,
          payosMode: config.payments.payosMode,
          bankQrSimulationEnabled: Boolean(config.features && config.features.bankQrSimulationEnabled),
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
