'use strict';

const express = require('express');
const { requireAuth, requireAdmin, requireShipper, requireDriver } = require('../middlewares/authMiddleware');
const { createRateLimitMiddleware } = require('../middlewares/rateLimitMiddleware');
const { createUpstashRedisRateLimitStore } = require('../infra/distributedRateLimitStore');

function createRouter({ healthController, apiController, webController, config, metrics }) {
  const router = express.Router();

  const requiresDistributedRateLimit = Boolean(
    config.server && config.server.requiresDistributedRateLimit
  );
  const sharedRateLimitStore =
    config.server &&
    config.server.rateLimitStore === 'upstash_redis' &&
    config.server.upstashRedisRestUrl &&
    config.server.upstashRedisRestToken
      ? createUpstashRedisRateLimitStore({
          restUrl: config.server.upstashRedisRestUrl,
          restToken: config.server.upstashRedisRestToken,
          keyNamespace: config.server.rateLimitKeyNamespace || 'hds:rl',
          failClosed: true,
        })
      : null;
  if (requiresDistributedRateLimit && !sharedRateLimitStore) {
    throw Object.assign(
      new Error(
        'Distributed Upstash Redis rate-limit store is mandatory in Production or when REQUIRE_DISTRIBUTED_RATE_LIMIT=true'
      ),
      { code: 'DISTRIBUTED_RATE_LIMIT_REQUIRED' }
    );
  }

  const authRateLimit = createRateLimitMiddleware({
    enabled: config.server.rateLimitEnabled,
    windowMs: 15 * 60 * 1000,
    maxRequests: 20,
    keyPrefix: 'auth',
    metrics,
    store: sharedRateLimitStore,
  });

  const checkoutUploadRateLimit = createRateLimitMiddleware({
    enabled: config.server.rateLimitEnabled,
    windowMs: 60 * 1000,
    maxRequests: 10,
    keyPrefix: 'checkout_upload',
    metrics,
    store: sharedRateLimitStore,
  });

  const addressSuggestRateLimit = createRateLimitMiddleware({
    enabled: config.server.rateLimitEnabled,
    windowMs: 60 * 1000,
    maxRequests: 30,
    keyPrefix: 'addr_suggest',
    metrics,
    store: sharedRateLimitStore,
  });

  // --- Health & Observability ---
  router.get('/health/live', healthController.getLiveness);
  router.get('/health/ready', healthController.getReadiness);
  router.get('/api/v1/metrics', healthController.getMetrics);

  // --- Storefront SSR Web Pages ---
  router.get('/', webController.renderHome);
  router.get('/catalog', webController.renderCatalog);
  router.get('/san-pham', webController.renderCatalog);
  router.get('/products/:id', webController.renderProductDetail);
  router.get('/san-pham/:slug', webController.renderProductDetailBySlug);
  router.get('/combos', webController.renderCombos);
  router.get('/bo-phoi', webController.renderCombos);
  router.get('/studio', webController.renderStudio);
  router.get('/phong-thu', webController.renderStudio);

  router.get('/auth/login', webController.renderLogin);
  router.post('/auth/login', authRateLimit, webController.handleWebLogin);
  router.get('/dang-nhap', webController.renderLogin);
  router.post('/dang-nhap', authRateLimit, webController.handleWebLogin);
  router.get('/auth/register', webController.renderRegister);
  router.post('/auth/register', authRateLimit, webController.handleWebRegister);
  router.get('/dang-ky', webController.renderRegister);
  router.post('/dang-ky', authRateLimit, webController.handleWebRegister);
  router.get('/auth/forgot-password', webController.renderForgotPassword);
  router.post('/auth/forgot-password', authRateLimit, webController.handleWebForgotPassword);
  router.get('/quen-mat-khau', webController.renderForgotPassword);
  router.post('/quen-mat-khau', authRateLimit, webController.handleWebForgotPassword);
  router.get('/auth/reset-password', webController.renderResetPassword);
  router.post('/auth/reset-password', authRateLimit, webController.handleWebResetPassword);
  router.get('/dat-lai-mat-khau', webController.renderResetPassword);
  router.post('/dat-lai-mat-khau', authRateLimit, webController.handleWebResetPassword);
  router.get('/auth/google', authRateLimit, webController.handleGoogleOAuthStart);
  router.get('/dang-nhap/google', authRateLimit, webController.handleGoogleOAuthStart);
  router.get('/auth/google/callback', authRateLimit, webController.handleGoogleOAuthCallback);
  router.post('/auth/logout', webController.handleWebLogout);

  router.get('/cart', requireAuth, webController.renderCart);
  router.get('/gio-hang', requireAuth, webController.renderCart);
  router.get('/checkout', requireAuth, webController.renderCheckout);
  router.post('/checkout', requireAuth, checkoutUploadRateLimit, webController.handleWebCheckout);
  router.get('/thanh-toan', requireAuth, webController.renderCheckout);
  router.post('/thanh-toan', requireAuth, checkoutUploadRateLimit, webController.handleWebCheckout);
  router.get('/orders', requireAuth, webController.renderOrders);
  router.get('/don-hang', requireAuth, webController.renderOrders);
  router.get('/tai-khoan/don-hang', requireAuth, webController.renderOrders);
  router.get('/orders/:id', requireAuth, webController.renderOrderDetail);
  router.get('/don-hang/:id', requireAuth, webController.renderOrderDetail);
  router.get('/account', requireAuth, webController.renderAccount);
  router.get('/tai-khoan', requireAuth, webController.renderAccount);
  router.get('/tra-cuu-don-hang', webController.renderOrderLookup);
  router.get('/privacy', webController.renderPrivacy);
  router.get('/chinh-sach-bao-mat', webController.renderPrivacy);
  router.get('/terms', webController.renderTerms);
  router.get('/dieu-khoan', webController.renderTerms);
  router.get('/payos/return', webController.renderPayOsCallback);
  router.get('/payos/cancel', webController.renderPayOsCallback);

  router.get('/robots.txt', webController.renderRobotsTxt);
  router.get('/sitemap.xml', webController.renderSitemapXml);

  router.get('/admin', requireAdmin, webController.renderAdmin);
  router.get('/admin/customers', requireAdmin, webController.renderAdminCustomers);
  router.get('/admin/customers/:customerId', requireAdmin, webController.renderAdminCustomerDetail);
  router.get('/shipper', requireShipper, webController.renderShipperPortal);
  router.get('/driver', requireDriver, webController.renderDriverPortal);

  // --- REST API v1 ---
  // Auth
  router.post('/api/v1/auth/register', authRateLimit, apiController.register);
  router.post('/api/v1/auth/login', authRateLimit, apiController.login);
  router.post('/api/v1/auth/logout', apiController.logout);
  router.get('/api/v1/auth/me', apiController.getMe);
  router.patch('/api/v1/auth/profile', requireAuth, apiController.updateProfile);
  router.get('/api/v1/auth/address', requireAuth, apiController.getDefaultAddress);
  router.put('/api/v1/auth/address', requireAuth, apiController.saveDefaultAddress);
  router.post('/api/v1/auth/password/send-otp', requireAuth, authRateLimit, apiController.sendPasswordChangeOtp);
  router.post('/api/v1/auth/password', requireAuth, authRateLimit, apiController.changePassword);
  router.post('/api/v1/auth/forgot-password', authRateLimit, apiController.forgotPassword);
  router.post('/api/v1/auth/reset-password', authRateLimit, apiController.resetPassword);
  router.get('/api/v1/auth/privacy-export', requireAuth, apiController.exportPrivacyData);
  router.post('/api/v1/auth/consent/withdraw', requireAuth, apiController.withdrawPrivacyConsent);

  // Catalog, Combos & ODG-06 Asset Readiness
  router.get('/api/v1/categories', apiController.listCategories);
  router.get('/api/v1/media/products/:productId', apiController.serveProductImageMedia);
  router.get('/api/v1/products', apiController.searchProducts);
  router.get('/api/v1/products/:id', apiController.getProduct);
  router.get('/api/v1/products/:id/reviews', apiController.listProductReviews);
  router.post('/api/v1/products/:id/reviews', requireAuth, apiController.createProductReview);
  router.get('/api/v1/coupons/active', apiController.listActiveCoupons);
  router.get('/api/v1/checkout/quote', requireAuth, apiController.quoteCheckout);
  router.get('/api/v1/address/suggest-streets', addressSuggestRateLimit, apiController.suggestStreets);
  router.get('/api/v1/shipping/track/:trackingCode', requireAuth, apiController.trackShipment);
  router.get('/api/v1/combos', apiController.listCombos);
  router.get('/api/v1/assets/readiness', apiController.getAssetReadiness);

  // Cart
  router.get('/api/v1/cart', requireAuth, apiController.getCart);
  router.post('/api/v1/cart/items', requireAuth, apiController.addCartItem);
  router.post('/api/v1/cart/guest-items', apiController.addGuestCartItem);
  router.patch('/api/v1/cart/items/:itemId', requireAuth, apiController.updateCartItem);
  router.delete('/api/v1/cart/items/:itemId', requireAuth, apiController.removeCartItem);
  router.post('/api/v1/cart/combos', requireAuth, apiController.addComboToCart);
  router.delete('/api/v1/cart/combos/:comboInstanceId', requireAuth, apiController.removeComboFromCart);
  router.post('/api/v1/cart/combos/remove-lifo', requireAuth, apiController.removeComboFromCart);

  // Checkout & Orders
  router.post('/api/v1/checkout', requireAuth, checkoutUploadRateLimit, apiController.checkout);
  router.get('/api/v1/orders', requireAuth, apiController.listOrders);
  router.get('/api/v1/orders/:id', requireAuth, apiController.getOrder);
  router.get('/api/v1/orders/:id/payment-status', requireAuth, apiController.getOrderPaymentStatus);
  router.post('/api/v1/orders/:id/cancel', requireAuth, apiController.cancelMyOrder);

  // PayOS Webhook (Official v2 `data` envelope & Simulated Sandbox, HMAC-SHA256 verified, CSRF-exempt)
  router.post('/api/v1/webhooks/payos', apiController.handlePayOsWebhook);
  router.post('/api/v1/webhooks/payos/v2', apiController.handlePayOsOfficialWebhook);

  // Event-driven Bank Transfer QR & Gmail Pub/Sub endpoints (fail-closed OFF until configured; CSRF-exempt, rawBody preserved)
  router.post('/api/v1/webhooks/bank', apiController.handleBankWebhook);
  router.post('/api/v1/webhooks/gmail-pubsub', apiController.handleGmailPubSubPush);

  // Preview Your Space Studio
  router.get('/api/v1/studio/presets', apiController.getStudioPresets);
  router.post('/api/v1/studio/fit-check', apiController.runWallFitCheck);
  router.post('/api/v1/studio/scale-layout', apiController.computeCanvasLayout);
  router.get('/api/v1/studio/drafts', requireAuth, apiController.listDrafts);
  router.post('/api/v1/studio/drafts', requireAuth, apiController.saveDraft);
  router.put('/api/v1/studio/drafts/:id', requireAuth, apiController.saveDraft);
  router.delete('/api/v1/studio/drafts/:id', requireAuth, apiController.deleteDraft);
  router.post('/api/v1/studio/handoff', apiController.handoffCanvas);
  router.post('/api/v1/studio/upload-validate', checkoutUploadRateLimit, apiController.validateRoomUpload);
  // ADR-04: Private Room Storage endpoints (feature-gated OFF by default pending P1-02 & Legal BLK-03)
  router.post('/api/v1/studio/rooms/upload', checkoutUploadRateLimit, apiController.uploadPrivateRoom);
  router.get('/api/v1/studio/rooms/preview/:id', apiController.previewPrivateRoom);
  router.delete('/api/v1/studio/rooms/:id', apiController.deletePrivateRoom);

  // Admin Operations
  router.get('/api/v1/admin/dashboard', requireAdmin, apiController.getAdminDashboard);
  router.get('/api/v1/admin/categories', requireAdmin, apiController.adminListCategories);
  router.post('/api/v1/admin/categories', requireAdmin, apiController.adminCreateCategory);
  router.put('/api/v1/admin/categories/:categoryId', requireAdmin, apiController.adminUpdateCategory);
  router.delete('/api/v1/admin/categories/:categoryId', requireAdmin, apiController.adminDeleteCategory);
  router.get('/api/v1/admin/combos', requireAdmin, apiController.adminListCombos);
  router.post('/api/v1/admin/combos', requireAdmin, apiController.adminCreateCombo);
  router.put('/api/v1/admin/combos/:comboId', requireAdmin, apiController.adminUpdateCombo);
  router.delete('/api/v1/admin/combos/:comboId', requireAdmin, apiController.adminDeleteCombo);
  router.put('/api/v1/admin/products/:productId/image', requireAdmin, apiController.adminSetProductImage);
  router.delete('/api/v1/admin/products/:productId/image', requireAdmin, apiController.adminResetProductImage);
  router.get('/api/v1/admin/customers', requireAdmin, apiController.adminListCustomers);
  router.get('/api/v1/admin/customers/:customerId', requireAdmin, apiController.adminGetCustomer);
  router.post('/api/v1/admin/products', requireAdmin, apiController.adminCreateProduct);
  router.put('/api/v1/admin/products/:productId', requireAdmin, apiController.adminUpdateProduct);
  router.get('/api/v1/admin/audit-logs', requireAdmin, apiController.adminListAuditLogs);
  router.post('/api/v1/admin/products/:productId/stock', requireAdmin, apiController.adminAdjustStock);
  router.post('/api/v1/admin/products/:productId/soft-delete', requireAdmin, apiController.adminToggleProductSoftDelete);
  router.post('/api/v1/admin/orders/:orderId/transition', requireAdmin, apiController.adminTransitionOrder);
  router.post(
    '/api/v1/admin/orders/:orderId/manual-payment-reconcile',
    requireAdmin,
    apiController.adminManualPaymentReconcile
  );
  router.post(
    '/api/v1/admin/payments/simulate-gmail-notification',
    requireAdmin,
    apiController.adminSimulateGmailNotification
  );
  router.post(
    '/api/v1/admin/payments/sync-gmail',
    requireAdmin,
    apiController.adminSyncGmail
  );
  router.post('/api/v1/admin/orders/expire-payos', requireAdmin, apiController.adminExpirePayOsOrders);
  router.post('/api/v1/admin/outbox/drain', requireAdmin, apiController.adminDrainOutbox);
  router.post('/api/v1/admin/outbox/:outboxId/replay', requireAdmin, apiController.adminReplayOutboxDlq);
  router.post('/api/v1/admin/products/batch-check', requireAdmin, apiController.adminBatchCheckProducts);
  router.get('/api/v1/admin/reconciliation/report', requireAdmin, apiController.adminGetReconciliationReport);
  router.get(
    '/api/v1/admin/reconciliation/:orderId/provider-status',
    requireAdmin,
    apiController.adminVerifyProviderPaymentStatus
  );
  router.post('/api/v1/admin/reconciliation/:orderId/resolve', requireAdmin, apiController.adminResolveReconciliation);
  router.post('/api/v1/admin/studio/purge-expired-uploads', requireAdmin, apiController.adminPurgeExpiredRoomUploads);
  router.get('/api/v1/admin/coupons', requireAdmin, apiController.adminListCoupons);
  router.post('/api/v1/admin/coupons', requireAdmin, apiController.adminCreateCoupon);
  router.put('/api/v1/admin/coupons/:code', requireAdmin, apiController.adminUpdateCoupon);
  router.patch('/api/v1/admin/coupons/:code', requireAdmin, apiController.adminToggleCoupon);
  router.delete('/api/v1/admin/coupons/:code', requireAdmin, apiController.adminDeleteCoupon);
  router.get('/api/v1/admin/reviews', requireAdmin, apiController.adminListReviews);
  router.delete('/api/v1/admin/reviews/:reviewId', requireAdmin, apiController.adminDeleteReview);
  router.get('/api/v1/admin/payments/live-readiness', requireAdmin, apiController.adminGetPayOsLiveReadiness);
  router.get('/api/v1/admin/shippers', requireAdmin, apiController.adminListShippers);
  router.post('/api/v1/admin/shippers', requireAdmin, apiController.adminCreateShipper);
  router.post('/api/v1/admin/shippers/:userId/grant', requireAdmin, apiController.adminGrantShipper);
  router.post('/api/v1/admin/shippers/:userId/revoke', requireAdmin, apiController.adminRevokeShipper);
  router.get('/api/v1/admin/drivers', requireAdmin, apiController.adminListDrivers);
  router.post('/api/v1/admin/drivers', requireAdmin, apiController.adminCreateDriver);
  router.post('/api/v1/admin/drivers/:userId/grant', requireAdmin, apiController.adminGrantDriver);
  router.post('/api/v1/admin/drivers/:userId/revoke', requireAdmin, apiController.adminRevokeDriver);
  router.post('/api/v1/admin/orders/:orderId/dispatch', requireAdmin, apiController.adminDispatchShipment);
  router.post('/api/v1/admin/orders/:orderId/cod-settle', requireAdmin, apiController.adminSettleShipperCod);

  // Shipper Portal (HDS Express — Platform Shipping Channel)
  router.get('/api/v1/shipper/dashboard', requireShipper, apiController.shipperGetDashboard);
  router.post('/api/v1/shipper/orders/:orderId/pickup', requireShipper, apiController.shipperPickUpOrder);
  router.post('/api/v1/shipper/orders/:orderId/transit', requireShipper, apiController.shipperAddTransit);
  router.post('/api/v1/shipper/orders/:orderId/complete', requireShipper, apiController.shipperCompleteOrder);
  router.post('/api/v1/shipper/orders/:orderId/fail', requireShipper, apiController.shipperReportFailed);

  // Driver Portal (HDS Truck — Bulky Furniture Delivery & Installation Fleet)
  router.get('/api/v1/driver/dashboard', requireDriver, apiController.driverGetDashboard);
  router.post('/api/v1/driver/orders/:orderId/pickup', requireDriver, apiController.driverDepartOrder);
  router.post('/api/v1/driver/orders/:orderId/transit', requireDriver, apiController.driverAddTransit);
  router.post('/api/v1/driver/orders/:orderId/complete', requireDriver, apiController.driverCompleteOrder);
  router.post('/api/v1/driver/orders/:orderId/fail', requireDriver, apiController.driverReportFailed);

  return router;
}

module.exports = Object.freeze({
  createRouter,
});
