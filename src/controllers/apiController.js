'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const { AppError } = require('../middlewares/errorHandler');
const { isSimulationEnvironmentAllowed } = require('../config/env');
const { validateGmailPubSubPush } = require('../infra/gmailReconciliationAdapter');
const { verifyGooglePubSubOidcJwt, createGoogleJwksCache } = require('../infra/gmailOidcAndApiClient');

const defaultGoogleJwksCache = createGoogleJwksCache();
let lastAutoGmailSyncMs = 0;
const AUTO_GMAIL_SYNC_COOLDOWN_MS = 12_000;

function hashGuestToken(sessionId) {
  if (!sessionId) return null;
  return crypto.createHash('sha256').update(`hds-guest-room:${String(sessionId)}`, 'utf8').digest('hex');
}

const boundedIdArraySchema = z.array(z.string().trim().min(1).max(64)).max(100);

function createApiController({
  authService,
  catalogService,
  cartService,
  checkoutAndOrderService,
  paymentGatewayService,
  outboxWorkerService,
  previewStudioService,
  reconciliationService,
  adminService,
  fulfillmentService = null,
  commerceExtrasService = null,
  shippingCarrierAdapter = null,
  streetSuggestAdapter = null,
  gmailSyncService = null,
  repository,
  config,
}) {
  return Object.freeze({
    // --- Auth ---
    async register(req, res, next) {
      try {
        const user = await authService.register(req.body, { correlationId: req.correlationId });
        const guestSid = req.session.sessionId;
        await req.regenerateSession({ userId: user.id });
        const mergeResult = await cartService.mergeGuestCartOnLogin(guestSid, user.id);
        return res.status(201).json({
          user,
          csrfToken: req.session.csrfToken,
          guestCartMerge: mergeResult,
        });
      } catch (err) {
        return next(err);
      }
    },

    async login(req, res, next) {
      try {
        const user = await authService.authenticate(req.body, { correlationId: req.correlationId });
        let effectiveUser = user;
        if (user && user.role === 'CUSTOMER' && fulfillmentService) {
          if (typeof fulfillmentService.resolveOperationalRole === 'function') {
            const opRole = await fulfillmentService.resolveOperationalRole(user.id);
            if (opRole) effectiveUser = { ...user, role: opRole };
          } else if (await fulfillmentService.isShipperUserId(user.id)) {
            effectiveUser = { ...user, role: 'SHIPPER' };
          }
        }
        const guestSid = req.session.sessionId;
        await req.regenerateSession({ userId: user.id });
        const mergeResult = await cartService.mergeGuestCartOnLogin(guestSid, user.id);
        return res.status(200).json({
          user: effectiveUser,
          csrfToken: req.session.csrfToken,
          guestCartMerge: mergeResult,
        });
      } catch (err) {
        return next(err);
      }
    },

    async logout(req, res, next) {
      try {
        await req.destroySession();
        return res.status(200).json({ loggedOut: true });
      } catch (err) {
        return next(err);
      }
    },

    getMe(req, res) {
      return res.status(200).json({
        authenticated: Boolean(req.user),
        user: req.user || null,
        csrfToken: req.session.csrfToken,
      });
    },

    async updateProfile(req, res, next) {
      try {
        const updated = await authService.updateProfile(req.user.id, req.body, { correlationId: req.correlationId });
        return res.status(200).json({ user: updated });
      } catch (err) {
        return next(err);
      }
    },

    async getDefaultAddress(req, res, next) {
      try {
        const address = authService && typeof authService.getDefaultAddress === 'function'
          ? await authService.getDefaultAddress(req.user.id)
          : null;
        return res.status(200).json({ defaultAddress: address });
      } catch (err) {
        return next(err);
      }
    },

    async saveDefaultAddress(req, res, next) {
      try {
        const address = await authService.saveDefaultAddress(req.user.id, req.body, {
          correlationId: req.correlationId,
        });
        return res.status(200).json({ defaultAddress: address });
      } catch (err) {
        return next(err);
      }
    },

    async sendPasswordChangeOtp(req, res, next) {
      try {
        const result = await authService.sendPasswordChangeOtp(req.user.id, {
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async changePassword(req, res, next) {
      try {
        const result = await authService.changePassword(req.user.id, req.body, {
          correlationId: req.correlationId,
          currentSessionId: req.session ? req.session.sessionId : null,
        });
        // DEF-05: Rotate active session & revoke all other sessions for this account
        let csrfToken = req.session ? req.session.csrfToken : null;
        if (typeof req.regenerateSession === 'function') {
          const rotated = await req.regenerateSession({ userId: req.user.id });
          csrfToken = rotated.csrfToken;
        }
        if (authService && typeof authService.revokeOtherSessions === 'function') {
          await authService.revokeOtherSessions(req.user.id, {
            exceptSessionId: req.session ? req.session.sessionId : null,
          });
        }
        return res.status(200).json({ ...result, csrfToken });
      } catch (err) {
        return next(err);
      }
    },

    async forgotPassword(req, res, next) {
      try {
        const result = await authService.requestPasswordReset(req.body, {
          baseUrl: config && config.server ? config.server.appBaseUrl : null,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async resetPassword(req, res, next) {
      try {
        const result = await authService.resetPasswordWithToken(req.body, {
          correlationId: req.correlationId,
        });
        return res.status(200).json({
          ...result,
          message: 'Đã đặt lại mật khẩu thành công. Mọi phiên đăng nhập cũ đã được thu hồi.',
        });
      } catch (err) {
        return next(err);
      }
    },

    // --- Catalog, Combos & ODG-06 Asset Readiness ---
    async listCategories(req, res, next) {
      try {
        return res.status(200).json({ categories: await catalogService.listCategories() });
      } catch (err) {
        return next(err);
      }
    },

    async searchProducts(req, res, next) {
      try {
        const result = await catalogService.searchProducts(req.query);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async getProduct(req, res, next) {
      try {
        const product = await catalogService.getProductById(req.params.id);
        return res.status(200).json({ product });
      } catch (err) {
        return next(err);
      }
    },

    async listCombos(req, res, next) {
      try {
        return res.status(200).json(await catalogService.listCuratedCombos({ style: req.query.style || '' }));
      } catch (err) {
        return next(err);
      }
    },

    async getAssetReadiness(req, res, next) {
      try {
        return res.status(200).json(await catalogService.getAssetReadinessSummary());
      } catch (err) {
        return next(err);
      }
    },

    // --- Cart ---
    async getCart(req, res, next) {
      try {
        return res.status(200).json({ cart: await cartService.buildCartSummary(req.user.id) });
      } catch (err) {
        return next(err);
      }
    },

    async addCartItem(req, res, next) {
      try {
        const result = await cartService.addRetailItem(req.user.id, {
          productId: req.body.productId,
          quantity: req.body.quantity ?? 1,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async addGuestCartItem(req, res, next) {
      try {
        const result = await cartService.addGuestCartItem(req.session.sessionId, {
          productId: req.body.productId,
          quantity: req.body.quantity ?? 1,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async updateCartItem(req, res, next) {
      try {
        const result = await cartService.updateRetailItemQuantity(req.user.id, req.params.itemId, {
          mode: req.body.mode || 'update',
          quantity: req.body.quantity,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async removeCartItem(req, res, next) {
      try {
        const result = await cartService.removeCartItem(req.user.id, req.params.itemId);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async addComboToCart(req, res, next) {
      try {
        const result = await cartService.addCuratedCombo(req.user.id, req.body.comboId);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async removeComboFromCart(req, res, next) {
      try {
        const result = await cartService.removeComboInstance(req.user.id, {
          comboInstanceId: req.params.comboInstanceId || req.body.comboInstanceId || null,
          comboId: req.body.comboId || null,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    // --- Checkout & Orders ---
    async checkout(req, res, next) {
      try {
        const idempotencyKey = req.get('idempotency-key') || (req.body && req.body.idempotencyKey) || '';
        const result = await checkoutAndOrderService.checkout(req.user.id, req.body, {
          idempotencyKey,
          correlationId: req.correlationId,
        });
        return res.status(result.replayed ? 200 : 201).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async listOrders(req, res, next) {
      try {
        if (typeof checkoutAndOrderService.maybeSweepOverdueOrdersThrottled === 'function') {
          await checkoutAndOrderService.maybeSweepOverdueOrdersThrottled({ correlationId: req.correlationId });
        }
        return res.status(200).json({ orders: await checkoutAndOrderService.listUserOrders(req.user.id) });
      } catch (err) {
        return next(err);
      }
    },

    async getOrder(req, res, next) {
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
        const bundle = await checkoutAndOrderService.getOrderForActor(req.params.id, actorForRead);
        const shipment = fulfillmentService ? await fulfillmentService.getShipmentForOrder(req.params.id) : null;
        return res.status(200).json({ ...bundle, shipment });
      } catch (err) {
        return next(err);
      }
    },

    async cancelMyOrder(req, res, next) {
      try {
        const result = await checkoutAndOrderService.transitionOrder(req.params.id, {
          toStatus: 'CANCELLED',
          cancellationReason: 'CUSTOMER_REQUEST',
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    // --- PayOS Webhook (Official v2 `data` envelope & Simulated Sandbox, HMAC-SHA256 verified, CSRF-exempt) ---
    async handlePayOsWebhook(req, res, next) {
      try {
        const signatureHeader = req.get('x-payos-signature') || '';
        const isOfficialEnvelope =
          !signatureHeader &&
          req.body &&
          typeof req.body === 'object' &&
          (Object.prototype.hasOwnProperty.call(req.body, 'data') ||
            Object.prototype.hasOwnProperty.call(req.body, 'signature'));
        if (isOfficialEnvelope) {
          const result = await paymentGatewayService.processPayOsOfficialWebhook({
            payload: req.body,
            correlationId: req.correlationId,
          });
          return res.status(200).json(result);
        }
        const result = await paymentGatewayService.processPayOsWebhook({
          rawBody: req.rawBody || JSON.stringify(req.body || {}),
          payload: req.body,
          signatureHeader,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async handlePayOsOfficialWebhook(req, res, next) {
      try {
        const result = await paymentGatewayService.processPayOsOfficialWebhook({
          payload: req.body,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    // --- Preview Your Space Studio ---
    getStudioPresets(req, res) {
      return res.status(200).json(previewStudioService.getStudioPresets());
    },

    runWallFitCheck(req, res, next) {
      try {
        const result = previewStudioService.runWallFitCheck(req.body);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    computeCanvasLayout(req, res, next) {
      try {
        if (req.body && Array.isArray(req.body.items) && req.body.items.length > 100) {
          throw new AppError('Max 100 canvas items allowed', { statusCode: 400, code: 'ARRAY_LIMIT_EXCEEDED', publicMessage: 'Tối đa 100 vật thể trên canvas.' });
        }
        const result = previewStudioService.computeLayout(req.body);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async listDrafts(req, res, next) {
      try {
        return res.status(200).json({ drafts: await previewStudioService.listUserDrafts(req.user.id) });
      } catch (err) {
        return next(err);
      }
    },

    async saveDraft(req, res, next) {
      try {
        const saved = await previewStudioService.saveDraft(
          req.user.id,
          { id: req.params.id || req.body.id || null, name: req.body.name, draft: req.body.draft },
          { correlationId: req.correlationId }
        );
        return res.status(req.params.id ? 200 : 201).json({ draft: saved });
      } catch (err) {
        return next(err);
      }
    },

    async deleteDraft(req, res, next) {
      try {
        const result = await previewStudioService.deleteDraft(req.user.id, req.params.id, {
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async handoffCanvas(req, res, next) {
      try {
        const items = req.body && req.body.items;
        if (Array.isArray(items) && items.length > 100) {
          throw new AppError('Max 100 canvas items allowed', { statusCode: 400, code: 'ARRAY_LIMIT_EXCEEDED', publicMessage: 'Tối đa 100 vật thể.' });
        }
        const addToCart = Boolean(req.body && req.body.addToCart);
        if (addToCart && !req.user) {
          throw new AppError('Login required to add handoff items to cart', {
            statusCode: 401,
            code: 'AUTH_REQUIRED',
            publicMessage: 'Vui lòng đăng nhập để thêm sản phẩm từ Studio vào giỏ hàng.',
          });
        }
        const result = await previewStudioService.handoffCanvasToCart(req.user ? req.user.id : null, items, {
          addToCart,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async validateRoomUpload(req, res, next) {
      try {
        const base64 = req.body && typeof req.body.imageBase64 === 'string' ? req.body.imageBase64 : '';
        if (!base64 || base64.length > 7_000_000) {
          throw new AppError('Invalid base64 upload payload', {
            statusCode: 400,
            code: 'INVALID_UPLOAD_PAYLOAD',
            publicMessage: 'Dữ liệu ảnh tải lên không hợp lệ hoặc vượt giới hạn 5,000,000 bytes.',
          });
        }
        const buffer = Buffer.from(base64, 'base64');
        const record = await previewStudioService.validateAndRegisterRoomUpload({
          userId: req.user ? req.user.id : null,
          guestToken: req.user ? null : hashGuestToken(req.session && req.session.sessionId),
          buffer,
          declaredMimeType: req.body.declaredMimeType || null,
          filename: req.body.filename || 'room.jpg',
          widthPx: req.body.widthPx,
          heightPx: req.body.heightPx,
          persistPrivateFile: false,
          correlationId: req.correlationId,
        });
        return res.status(201).json({ upload: record });
      } catch (err) {
        return next(err);
      }
    },

    async uploadPrivateRoom(req, res, next) {
      try {
        const base64 = req.body && typeof req.body.imageBase64 === 'string' ? req.body.imageBase64 : '';
        if (!base64 || base64.length > 7_000_000) {
          throw new AppError('Invalid base64 upload payload', {
            statusCode: 400,
            code: 'INVALID_UPLOAD_PAYLOAD',
            publicMessage: 'Dữ liệu ảnh tải lên không hợp lệ hoặc vượt giới hạn 5,000,000 bytes.',
          });
        }
        const buffer = Buffer.from(base64, 'base64');
        const record = await previewStudioService.validateAndRegisterRoomUpload({
          userId: req.user ? req.user.id : null,
          guestToken: req.user ? null : hashGuestToken(req.session && req.session.sessionId),
          buffer,
          declaredMimeType: req.body.declaredMimeType || null,
          filename: req.body.filename || 'room.jpg',
          widthPx: req.body.widthPx,
          heightPx: req.body.heightPx,
          persistPrivateFile: true,
          correlationId: req.correlationId,
        });
        return res.status(201).json({ upload: record });
      } catch (err) {
        return next(err);
      }
    },

    async previewPrivateRoom(req, res, next) {
      try {
        const { record, buffer } = await previewStudioService.readPrivateRoomUpload(req.params.id, {
          user: req.user || null,
          guestToken: req.session ? hashGuestToken(req.session.sessionId) : null,
        });
        res.setHeader('Content-Type', record.detectedMime || 'application/octet-stream');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.status(200).send(buffer);
      } catch (err) {
        return next(err);
      }
    },

    async deletePrivateRoom(req, res, next) {
      try {
        const result = await previewStudioService.deletePrivateRoomUpload(req.params.id, {
          user: req.user || null,
          guestToken: req.session ? hashGuestToken(req.session.sessionId) : null,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    // --- Admin Operations ---
    async getAdminDashboard(req, res, next) {
      try {
        return res.status(200).json(await adminService.getDashboardOverview());
      } catch (err) {
        return next(err);
      }
    },

    async adminCreateProduct(req, res, next) {
      try {
        const product = await adminService.createProduct(req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(201).json({ product });
      } catch (err) {
        return next(err);
      }
    },

    async adminUpdateProduct(req, res, next) {
      try {
        const product = await adminService.updateProduct(req.params.productId, req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json({ product });
      } catch (err) {
        return next(err);
      }
    },

    async adminListCategories(req, res, next) {
      try {
        const categories = await adminService.listCategoriesWithCounts();
        return res.status(200).json({ categories });
      } catch (err) {
        return next(err);
      }
    },

    async adminCreateCategory(req, res, next) {
      try {
        const category = await adminService.createCategory(req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(201).json({ category });
      } catch (err) {
        return next(err);
      }
    },

    async adminUpdateCategory(req, res, next) {
      try {
        const category = await adminService.updateCategory(req.params.categoryId, req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json({ category });
      } catch (err) {
        return next(err);
      }
    },

    async adminDeleteCategory(req, res, next) {
      try {
        const result = await adminService.deleteCategory(req.params.categoryId, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminListCombos(_req, res, next) {
      try {
        const combos = await adminService.listCombosAdmin();
        return res.status(200).json({ combos });
      } catch (err) {
        return next(err);
      }
    },

    async adminCreateCombo(req, res, next) {
      try {
        const combo = await adminService.createCombo(req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(201).json({ combo });
      } catch (err) {
        return next(err);
      }
    },

    async adminUpdateCombo(req, res, next) {
      try {
        const combo = await adminService.updateCombo(req.params.comboId, req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json({ combo });
      } catch (err) {
        return next(err);
      }
    },

    async adminDeleteCombo(req, res, next) {
      try {
        const result = await adminService.deleteCombo(req.params.comboId, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminSetProductImage(req, res, next) {
      try {
        const result = await adminService.setProductImage(req.params.productId, req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminResetProductImage(req, res, next) {
      try {
        const result = await adminService.resetProductImage(req.params.productId, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async serveProductImageMedia(req, res, next) {
      try {
        const bin = await adminService.getProductImageBinary(req.params.productId);
        if (!bin) {
          return res.status(404).end();
        }
        res.setHeader('Content-Type', bin.mime);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=300');
        return res.status(200).send(bin.buffer);
      } catch (err) {
        return next(err);
      }
    },

    async adminListCustomers(req, res, next) {
      try {
        const customers = await adminService.listCustomers({
          q: typeof req.query.q === 'string' ? req.query.q.trim() : '',
          role: typeof req.query.role === 'string' ? req.query.role.trim().toUpperCase() : '',
        });
        return res.status(200).json({ customers });
      } catch (err) {
        return next(err);
      }
    },

    async adminGetCustomer(req, res, next) {
      try {
        const detail = await adminService.getCustomerDetail(req.params.customerId);
        return res.status(200).json(detail);
      } catch (err) {
        return next(err);
      }
    },

    async adminAdjustStock(req, res, next) {
      try {
        const resAdj = await adminService.adjustProductInventory(
          {
            productId: req.params.productId,
            deltaQuantity: req.body.deltaQuantity,
            note: req.body.note,
          },
          { actor: req.user, correlationId: req.correlationId }
        );
        return res.status(200).json(resAdj);
      } catch (err) {
        return next(err);
      }
    },

    async adminToggleProductSoftDelete(req, res, next) {
      try {
        const isDeleted = req.body && (req.body.isDeleted === true || req.body.isDeleted === 'true');
        const product = await adminService.setProductSoftDeleted(req.params.productId, isDeleted, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json({ product });
      } catch (err) {
        return next(err);
      }
    },

    async adminManualPaymentReconcile(req, res, next) {
      try {
        const result = await paymentGatewayService.manualReconcilePayOsPayment(
          req.params.orderId,
          {
            reason: req.body && req.body.reason,
            providerEvidenceRef: req.body && req.body.providerEvidenceRef,
            expectedAmountVnd: req.body && req.body.expectedAmountVnd,
            expectedOrderCode: req.body && req.body.expectedOrderCode,
            expectedPaymentId: req.body && req.body.expectedPaymentId,
          },
          { actor: req.user, correlationId: req.correlationId }
        );
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminSimulateGmailNotification(req, res, next) {
      try {
        // Strict 4-layer fail-closed simulation gate (SA Decision HDS-MASTER-02):
        // 1. requireAdmin + CSRF enforced on route/middleware
        // 2. Environment strictly restricted to VERCEL_ENV=preview OR (local without VERCEL/VERCEL_ENV and NODE_ENV!=production)
        const runtimeVercelEnv =
          config && config.runtime ? config.runtime.vercelEnv : process.env.VERCEL_ENV || null;
        const runtimeIsVercel =
          config && config.runtime
            ? Boolean(config.runtime.isVercel)
            : process.env.VERCEL === '1' || process.env.VERCEL === 'true';
        if (
          !isSimulationEnvironmentAllowed({
            nodeEnv: config ? config.nodeEnv : process.env.NODE_ENV,
            vercelEnv: runtimeVercelEnv,
            isVercel: runtimeIsVercel,
          })
        ) {
          throw new AppError(
            'Gmail notification simulation is forbidden outside Preview or local non-production environments',
            {
              statusCode: 403,
              code: 'SIMULATION_FORBIDDEN_IN_PRODUCTION',
              publicMessage: 'Tính năng giả lập email ngân hàng bị khóa ở môi trường này.',
            }
          );
        }
        // 3. Explicit BANK_QR_SIMULATION_ENABLED=true AND FEATURE_BANK_TRANSFER_QR=true
        if (!config || !config.features || config.features.bankQrSimulationEnabled !== true) {
          throw new AppError('Gmail simulation disabled (BANK_QR_SIMULATION_ENABLED=false)', {
            statusCode: 403,
            code: 'BANK_QR_SIMULATION_DISABLED',
            publicMessage: 'Cờ giả lập đối soát Gmail đang tắt.',
          });
        }
        if (config.features.bankTransferQr !== true) {
          throw new AppError('BANK_TRANSFER_QR is disabled by feature flag', {
            statusCode: 503,
            code: 'BANK_TRANSFER_QR_DISABLED',
            publicMessage: 'Phương thức chuyển khoản VietQR hiện đang tắt.',
          });
        }
        // 4. Strictly disallowed when PayOS Live is enabled
        if (
          !config.payments ||
          config.payments.payosMode !== 'simulated' ||
          config.payments.payosLiveEnabled === true
        ) {
          throw new AppError('Simulation forbidden when PayOS Live is active', {
            statusCode: 403,
            code: 'SIMULATION_FORBIDDEN_WITH_LIVE_PAYMENTS',
            publicMessage: 'Không thể giả lập đối soát khi chế độ thanh toán thật đang bật.',
          });
        }
        const message = req.body && req.body.message;
        if (!message || typeof message !== 'object') {
          throw new AppError('Missing synthetic Gmail message fixture', {
            statusCode: 400,
            code: 'INVALID_SIMULATION_MESSAGE',
            publicMessage: 'Thiếu dữ liệu fixture thông báo email giả lập.',
          });
        }
        const result = await paymentGatewayService.processGmailNotificationMessage({
          message,
          parserId: req.body && typeof req.body.parserId === 'string' ? req.body.parserId.trim() : null,
          correlationId: req.correlationId,
          nowMs: req.body && req.body.simulateNowMs ? Number(req.body.simulateNowMs) : Date.now(),
        });
        if (req.user && repository && typeof repository.appendAuditLog === 'function') {
          // Record explicit simulated audit marker without raw email body/HTML/account number
          await repository.appendAuditLog({
            actorUserId: req.user.id,
            actorRole: req.user.role,
            action: 'ADMIN_GMAIL_NOTIFICATION_SIMULATED',
            entityType: 'BANK_PAYMENT_NOTIFICATION',
            entityId: String(result.sourceEventId || 'UNKNOWN').slice(0, 64),
            correlationId: req.correlationId,
            metadata: {
              simulated: true,
              environmentTag: 'TEST_SIMULATED',
              outcome: result.outcome || null,
              orderId: result.orderId || null,
            },
          });
        }
        return res.status(200).json({
          ...result,
          simulated: true,
          environmentTag: 'TEST_SIMULATED',
        });
      } catch (err) {
        return next(err);
      }
    },

    async adminVerifyProviderPaymentStatus(req, res, next) {
      try {
        const result = await reconciliationService.verifyProviderPaymentStatus(req.params.orderId);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminListAuditLogs(req, res, next) {
      try {
        const logs = await adminService.listAuditLogsFiltered({
          action: req.query.action || null,
          actorRole: req.query.actorRole || null,
          entityType: req.query.entityType || null,
          entityId: req.query.entityId || null,
          limit: req.query.limit || 60,
        });
        return res.status(200).json({ auditLogs: logs });
      } catch (err) {
        return next(err);
      }
    },

    async adminTransitionOrder(req, res, next) {
      try {
        const result = await adminService.transitionOrderAsAdmin(req.params.orderId, req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminExpirePayOsOrders(req, res, next) {
      try {
        const nowMs = req.body && req.body.simulateNowMs ? Number(req.body.simulateNowMs) : Date.now();
        const result = await checkoutAndOrderService.expireOverduePayOsOrders({
          nowMs,
          correlationId: req.correlationId,
        });
        if (repository && typeof repository.appendAuditLog === 'function') {
          await repository.appendAuditLog({
            actorUserId: req.user.id,
            actorRole: req.user.role,
            action: 'ADMIN_PAYOS_EXPIRY_SWEEP',
            entityType: 'SYSTEM',
            entityId: 'payos-expiry',
            correlationId: req.correlationId,
            metadata: { expiredCount: Number((result && result.expiredCount) || 0) },
          });
        }
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminDrainOutbox(req, res, next) {
      try {
        const results = await outboxWorkerService.drainPending({ maxEvents: 50 });
        if (repository && typeof repository.appendAuditLog === 'function') {
          await repository.appendAuditLog({
            actorUserId: req.user.id,
            actorRole: req.user.role,
            action: 'ADMIN_OUTBOX_DRAIN_TRIGGERED',
            entityType: 'SYSTEM',
            entityId: 'outbox',
            correlationId: req.correlationId,
            metadata: { processedCount: Array.isArray(results) ? results.length : 0 },
          });
        }
        return res.status(200).json({ processed: results });
      } catch (err) {
        return next(err);
      }
    },

    async adminReplayOutboxDlq(req, res, next) {
      try {
        const replayed = await adminService.replayDeadLetterOutbox(req.params.outboxId, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json({ outboxEvent: replayed });
      } catch (err) {
        return next(err);
      }
    },

    async adminBatchCheckProducts(req, res, next) {
      try {
        const parsed = boundedIdArraySchema.safeParse(req.body && req.body.productIds);
        if (!parsed.success) {
          throw new AppError('productIds must be an array of at most 100 valid IDs', {
            statusCode: 400,
            code: 'INVALID_BATCH_INPUT',
            publicMessage: 'Danh sách mã sản phẩm tối đa 100 phần tử.',
          });
        }
        return res.status(200).json({ count: parsed.data.length, configMode: config.storage.driver });
      } catch (err) {
        return next(err);
      }
    },

    async exportPrivacyData(req, res, next) {
      try {
        const exportDoc = await authService.exportPersonalData(req.user.id, {
          correlationId: req.correlationId,
        });
        return res.status(200).json(exportDoc);
      } catch (err) {
        return next(err);
      }
    },

    async withdrawPrivacyConsent(req, res, next) {
      try {
        const result = await authService.withdrawPrivacyConsent(req.user.id, {
          reason: req.body && req.body.reason,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminGetReconciliationReport(req, res, next) {
      try {
        const report = await reconciliationService.generateSettlementReport({
          fromIso: req.query.from || null,
          toIso: req.query.to || null,
        });
        if (String(req.query.format || '').toLowerCase() === 'csv') {
          if (repository && typeof repository.appendAuditLog === 'function') {
            await repository.appendAuditLog({
              actorUserId: req.user.id,
              actorRole: req.user.role,
              action: 'ADMIN_RECON_CSV_EXPORTED',
              entityType: 'FINANCE',
              entityId: 'reconciliation-csv',
              correlationId: req.correlationId,
              metadata: { from: req.query.from || null, to: req.query.to || null, orderCount: report.totals.orderCount },
            });
          }
          const csv = reconciliationService.formatSettlementReportAsCsv(report);
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', 'attachment; filename="homedecor-reconciliation-report.csv"');
          return res.status(200).send(csv);
        }
        return res.status(200).json(report);
      } catch (err) {
        return next(err);
      }
    },

    async adminResolveReconciliation(req, res, next) {
      try {
        const resolved = await reconciliationService.resolveReconciliationCase(req.params.orderId, {
          resolutionNote: req.body && req.body.resolutionNote,
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(resolved);
      } catch (err) {
        return next(err);
      }
    },

    async adminPurgeExpiredRoomUploads(req, res, next) {
      try {
        const result = await previewStudioService.purgeExpiredUploads({
          nowIso: req.body && req.body.simulateNowIso ? String(req.body.simulateNowIso) : undefined,
          actor: req.user,
          correlationId: req.correlationId,
        });
        if (repository && typeof repository.appendAuditLog === 'function') {
          await repository.appendAuditLog({
            actorUserId: req.user.id,
            actorRole: req.user.role,
            action: 'ADMIN_ROOM_UPLOADS_PURGED',
            entityType: 'SYSTEM',
            entityId: 'room-uploads',
            correlationId: req.correlationId,
            metadata: { purgedCount: Number((result && result.purgedCount) || 0) },
          });
        }
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    // --- Event-driven Bank Transfer QR Webhooks (fail-closed until configured & migration 004 approved) ---
    async handleBankWebhook(req, res, next) {
      try {
        const sig = req.get('x-bank-signature') || req.get('x-sepay-signature') || req.get('x-webhook-signature') || '';
        const rawBody = typeof req.rawBody === 'string' ? req.rawBody : '';
        const result = await paymentGatewayService.processBankWebhookEvent({
          rawBody,
          signatureHeader: sig,
          correlationId: req.correlationId,
        });
        const status = result && result.accepted === false ? 202 : 200;
        return res.status(status).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async handleGmailPubSubPush(req, res, next) {
      try {
        const paymentsCfg = (config && config.payments) || {};
        const expectedEmail = paymentsCfg.gmailPubSubExpectedEmail || null;
        if (!expectedEmail) {
          throw new AppError('Gmail Pub/Sub push endpoint is disabled (GMAIL_PUBSUB_EXPECTED_EMAIL not configured)', {
            statusCode: 503,
            code: 'GMAIL_PUBSUB_DISABLED',
            publicMessage: 'Kênh thông báo Gmail Pub/Sub chưa được cấu hình.',
          });
        }
        const mustVerifyOidc =
          Boolean(paymentsCfg.gmailPubSubVerifyOidc) || (config && config.nodeEnv === 'production');
        if (mustVerifyOidc) {
          const oidc = await verifyGooglePubSubOidcJwt({
            authorizationHeader: req.get('authorization') || '',
            expectedAudience: paymentsCfg.gmailPubSubOidcAudience || '',
            expectedServiceAccount: paymentsCfg.gmailPubSubOidcServiceAccount || '',
            jwksCache: defaultGoogleJwksCache,
          });
          if (!oidc.valid) {
            throw new AppError(`Invalid Gmail Pub/Sub OIDC token (${oidc.reason})`, {
              statusCode: oidc.statusCode || 401,
              code: oidc.reason,
              publicMessage: 'Xác thực OIDC của Gmail Pub/Sub không hợp lệ.',
            });
          }
        }
        const check = validateGmailPubSubPush({ body: req.body, expectedEmailAddress: expectedEmail });
        if (!check.valid) {
          const status = check.reason === 'PUBSUB_MAILBOX_MISMATCH' ? 403 : 400;
          throw new AppError(`Invalid Gmail Pub/Sub notification (${check.reason})`, {
            statusCode: status,
            code: check.reason,
            publicMessage: 'Thông báo Gmail Pub/Sub không hợp lệ.',
          });
        }
        return res.status(200).json({
          accepted: true,
          mode: 'EVENT_DRIVEN_READONLY_MAILBOX',
          oidcVerified: mustVerifyOidc,
          gmailApiSyncEnabled: Boolean(paymentsCfg.gmailApiSyncEnabled),
          historyId: check.historyId,
          messageId: check.messageId,
        });
      } catch (err) {
        return next(err);
      }
    },
    // --- E-Commerce Extras: Coupons, Shipping Quote & Product Reviews ---
    async listActiveCoupons(_req, res, next) {
      try {
        const coupons = commerceExtrasService ? await commerceExtrasService.listActiveCouponsPublic() : [];
        return res.status(200).json({ coupons });
      } catch (err) {
        return next(err);
      }
    },

    async quoteCheckout(req, res, next) {
      try {
        if (!req.user) {
          return res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Vui lòng đăng nhập.' } });
        }
        const cartSummary = await cartService.buildCartSummary(req.user.id);
        const estimatedWeightGrams = Math.max(
          1000,
          Math.min(200000, (Number(cartSummary.totalUnits) || 1) * 8000)
        );
        const quote = commerceExtrasService
          ? await commerceExtrasService.quoteCheckout({
              province: typeof req.query.province === 'string' ? req.query.province : '',
              address: typeof req.query.address === 'string' ? req.query.address : '',
              weightGrams: estimatedWeightGrams,
              subtotalVnd: cartSummary.subtotalVnd,
              comboDiscountVnd: cartSummary.discountVnd,
              couponCode: typeof req.query.couponCode === 'string' ? req.query.couponCode : '',
            })
          : {
              subtotalVnd: cartSummary.subtotalVnd,
              subtotalFormatted: cartSummary.subtotalFormatted,
              comboDiscountVnd: cartSummary.discountVnd,
              comboDiscountFormatted: cartSummary.discountFormatted,
              couponDiscountVnd: '0',
              couponDiscountFormatted: '0 ₫',
              shippingFeeVnd: '0',
              shippingFeeFormatted: '0 ₫',
              shippingZoneLabel: 'Nội thành TP.HCM / Hà Nội (Miễn phí)',
              totalDiscountVnd: cartSummary.discountVnd,
              totalDiscountFormatted: cartSummary.discountFormatted,
              finalTotalVnd: cartSummary.finalTotalVnd,
              finalTotalFormatted: cartSummary.finalTotalFormatted,
              couponValid: true,
              couponMessage: null,
            };
        return res.status(200).json({ quote });
      } catch (err) {
        return next(err);
      }
    },

    async listProductReviews(req, res, next) {
      try {
        await catalogService.getProductById(req.params.id);
        const data = commerceExtrasService
          ? await commerceExtrasService.listProductReviews(req.params.id)
          : { reviews: [], stats: { count: 0, averageRating: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } } };
        return res.status(200).json(data);
      } catch (err) {
        return next(err);
      }
    },

    async createProductReview(req, res, next) {
      try {
        const product = await catalogService.getProductById(req.params.id);
        const userOrders = await checkoutAndOrderService.listUserOrders(req.user.id);
        const hasPurchased = (userOrders || []).some(
          (b) =>
            b.order.status !== 'CANCELLED' &&
            Array.isArray(b.items) &&
            b.items.some((it) => it.productId === product.id)
        );
        const created = await commerceExtrasService.createProductReview({
          productId: product.id,
          user: req.user,
          input: req.body,
          hasPurchased,
        });
        return res.status(201).json(created);
      } catch (err) {
        return next(err);
      }
    },

    async adminListCoupons(_req, res, next) {
      try {
        const coupons = commerceExtrasService ? await commerceExtrasService.listAllCouponsAdmin() : [];
        return res.status(200).json({ coupons });
      } catch (err) {
        return next(err);
      }
    },

    async adminCreateCoupon(req, res, next) {
      try {
        const coupon = await commerceExtrasService.createCoupon(req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(201).json({ coupon });
      } catch (err) {
        return next(err);
      }
    },

    async adminUpdateCoupon(req, res, next) {
      try {
        const coupon = await commerceExtrasService.updateCoupon(req.params.code, req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json({ coupon });
      } catch (err) {
        return next(err);
      }
    },

    async adminToggleCoupon(req, res, next) {
      try {
        const coupon = await commerceExtrasService.toggleCouponActive(
          req.params.code,
          Boolean(req.body && req.body.isActive),
          { actor: req.user, correlationId: req.correlationId }
        );
        return res.status(200).json({ coupon });
      } catch (err) {
        return next(err);
      }
    },

    async adminDeleteCoupon(req, res, next) {
      try {
        const result = await commerceExtrasService.deleteCoupon(req.params.code, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminListReviews(_req, res, next) {
      try {
        const reviews = commerceExtrasService ? await commerceExtrasService.listAllReviewsAdmin() : [];
        return res.status(200).json({ reviews });
      } catch (err) {
        return next(err);
      }
    },

    async adminDeleteReview(req, res, next) {
      try {
        const result = await commerceExtrasService.deleteProductReview(req.params.reviewId, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async suggestStreets(req, res, next) {
      try {
        if (!streetSuggestAdapter || typeof streetSuggestAdapter.suggestStreets !== 'function') {
          return res.status(200).json({ suggestions: [], source: 'UNAVAILABLE' });
        }
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const province = typeof req.query.province === 'string' ? req.query.province : '';
        const data = await streetSuggestAdapter.suggestStreets({ q, province, limit: 5 });
        return res.status(200).json(data);
      } catch (err) {
        return next(err);
      }
    },

    async trackShipment(req, res, next) {
      try {
        const code = String(req.params.trackingCode || '').trim();
        if (!shippingCarrierAdapter || typeof shippingCarrierAdapter.trackShipment !== 'function') {
          return res.status(200).json({
            provider: 'DEMO_ZONE',
            isLiveCarrierTracking: false,
            trackingCode: code,
            status: 'DEMO_SIMULATED_ONLY',
          });
        }
        const result = await shippingCarrierAdapter.trackShipment(code);
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    adminGetPayOsLiveReadiness(_req, res) {
      const readiness =
        paymentGatewayService && typeof paymentGatewayService.getPayOsLiveReadinessStatus === 'function'
          ? paymentGatewayService.getPayOsLiveReadinessStatus()
          : { mode: 'simulated', liveActive: false, gates: {}, missingGates: ['READINESS_UNAVAILABLE'] };
      return res.status(200).json({ payosLiveReadiness: readiness });
    },

    async adminSyncGmail(req, res, next) {
      try {
        if (!gmailSyncService || !gmailSyncService.enabled) {
          throw new AppError('Gmail API sync is disabled (GMAIL_API_SYNC_ENABLED=false or OAuth credentials missing)', {
            statusCode: 503,
            code: 'GMAIL_API_SYNC_DISABLED',
            publicMessage: 'Đồng bộ Gmail API chưa được bật hoặc thiếu biến OAuth trên môi trường này.',
          });
        }
        const syncResult = await gmailSyncService.syncOnce({ correlationId: req.correlationId });
        if (repository && typeof repository.appendAuditLog === 'function') {
          await repository.appendAuditLog({
            actorUserId: req.user.id,
            actorRole: req.user.role,
            action: 'ADMIN_GMAIL_SYNC_TRIGGERED',
            entityType: 'FINANCE',
            entityId: 'gmail-sync',
            correlationId: req.correlationId,
            metadata: {
              fetched: Number((syncResult && syncResult.fetched) || 0),
              matchedCount: Number((syncResult && syncResult.matchedCount) || 0),
              skippedCount: Number((syncResult && syncResult.skippedCount) || 0),
            },
          });
        }
        return res.status(200).json({ ok: true, ...syncResult });
      } catch (err) {
        return next(err);
      }
    },

    async adminListShippers(_req, res, next) {
      try {
        const [shippers, drivers] = fulfillmentService
          ? await Promise.all([
              fulfillmentService.listShippersWithMetrics(),
              fulfillmentService.listDriversWithMetrics(),
            ])
          : [[], []];
        return res.status(200).json({ shippers, drivers, carriers: fulfillmentService ? fulfillmentService.PLATFORM_CARRIERS : [] });
      } catch (err) {
        return next(err);
      }
    },

    async adminListDrivers(_req, res, next) {
      try {
        const drivers = fulfillmentService ? await fulfillmentService.listDriversWithMetrics() : [];
        return res.status(200).json({ drivers });
      } catch (err) {
        return next(err);
      }
    },

    async adminCreateDriver(req, res, next) {
      try {
        const driver = await fulfillmentService.createDriverAccount(req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(201).json({ driver });
      } catch (err) {
        return next(err);
      }
    },

    async adminGrantDriver(req, res, next) {
      try {
        const driver = await fulfillmentService.grantDriverRole(req.params.userId, {
          vehicleNote: req.body && req.body.vehicleNote,
          vehiclePlate: req.body && req.body.vehiclePlate,
          payloadKg: req.body && req.body.payloadKg,
          assistantName: req.body && req.body.assistantName,
          zone: req.body && req.body.zone,
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json({ driver });
      } catch (err) {
        return next(err);
      }
    },

    async adminRevokeDriver(req, res, next) {
      try {
        const result = await fulfillmentService.revokeDriverRole(req.params.userId, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminCreateShipper(req, res, next) {
      try {
        const shipper = await fulfillmentService.createShipperAccount(req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(201).json({ shipper });
      } catch (err) {
        return next(err);
      }
    },

    async adminGrantShipper(req, res, next) {
      try {
        const shipper = await fulfillmentService.grantShipperRole(req.params.userId, {
          vehicleNote: req.body && req.body.vehicleNote,
          zone: req.body && req.body.zone,
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json({ shipper });
      } catch (err) {
        return next(err);
      }
    },

    async adminRevokeShipper(req, res, next) {
      try {
        const result = await fulfillmentService.revokeShipperRole(req.params.userId, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async adminDispatchShipment(req, res, next) {
      try {
        const shipment = await fulfillmentService.dispatchOrderShipment(req.params.orderId, req.body, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json({ shipment });
      } catch (err) {
        return next(err);
      }
    },

    async adminSettleShipperCod(req, res, next) {
      try {
        const settlement = await fulfillmentService.settleShipperCod(req.params.orderId, req.body || {}, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(settlement);
      } catch (err) {
        return next(err);
      }
    },

    async shipperGetDashboard(req, res, next) {
      try {
        const data = await fulfillmentService.listShipperPortalData(req.user.id);
        return res.status(200).json(data);
      } catch (err) {
        return next(err);
      }
    },

    async shipperPickUpOrder(req, res, next) {
      try {
        const result = await fulfillmentService.pickUpShipment(req.params.orderId, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async shipperAddTransit(req, res, next) {
      try {
        const result = await fulfillmentService.addTransitCheckpoint(req.params.orderId, req.body || {}, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async shipperCompleteOrder(req, res, next) {
      try {
        const result = await fulfillmentService.completeDelivery(req.params.orderId, req.body || {}, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async shipperReportFailed(req, res, next) {
      try {
        const result = await fulfillmentService.reportDeliveryFailed(req.params.orderId, req.body || {}, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async driverGetDashboard(req, res, next) {
      try {
        const data = await fulfillmentService.listDriverPortalData(req.user.id);
        return res.status(200).json(data);
      } catch (err) {
        return next(err);
      }
    },

    async driverDepartOrder(req, res, next) {
      try {
        const result = await fulfillmentService.departDriverShipment(req.params.orderId, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async driverAddTransit(req, res, next) {
      try {
        const result = await fulfillmentService.addDriverTransitCheckpoint(req.params.orderId, req.body || {}, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async driverCompleteOrder(req, res, next) {
      try {
        const result = await fulfillmentService.completeDriverDelivery(req.params.orderId, req.body || {}, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async driverReportFailed(req, res, next) {
      try {
        const result = await fulfillmentService.reportDriverDeliveryFailed(req.params.orderId, req.body || {}, {
          actor: req.user,
          correlationId: req.correlationId,
        });
        return res.status(200).json(result);
      } catch (err) {
        return next(err);
      }
    },

    async getOrderPaymentStatus(req, res, next) {
      try {
        let bundle = await checkoutAndOrderService.getOrderForActor(req.params.id, req.user);
        let autoCheckedGmail = false;
        const canAutoPollGmail =
          bundle.order.status === 'PENDING' &&
          bundle.order.paymentMethod === 'BANK_TRANSFER_QR' &&
          gmailSyncService &&
          gmailSyncService.enabled;
        if (canAutoPollGmail && Date.now() - lastAutoGmailSyncMs >= AUTO_GMAIL_SYNC_COOLDOWN_MS) {
          lastAutoGmailSyncMs = Date.now();
          autoCheckedGmail = true;
          try {
            await gmailSyncService.syncOnce({ correlationId: req.correlationId });
          } catch (_) {
            // Best-effort auto-check; never break status polling response
          }
          bundle = await checkoutAndOrderService.getOrderForActor(req.params.id, req.user);
        }
        if (
          bundle.order.status === 'PENDING' &&
          typeof checkoutAndOrderService.maybeAutoExpireSingleOrder === 'function'
        ) {
          const expOut = await checkoutAndOrderService.maybeAutoExpireSingleOrder(req.params.id, {
            correlationId: req.correlationId,
          });
          if (expOut === 'EXPIRED') {
            bundle = await checkoutAndOrderService.getOrderForActor(req.params.id, req.user);
          }
        }
        return res.status(200).json({
          orderId: bundle.order.id,
          orderCode: bundle.order.orderCode,
          status: bundle.order.status,
          paymentMethod: bundle.order.paymentMethod,
          paymentStatus: bundle.payment ? bundle.payment.status : null,
          reconciliationSource: bundle.payment ? bundle.payment.reconciliationSource || 'NONE' : 'NONE',
          trackingCode: bundle.order.trackingCode || null,
          expiresAt: bundle.order.expiresAt || null,
          cancellationReason: bundle.order.cancellationReason || null,
          paidAt: bundle.payment ? bundle.payment.paidAt || null : null,
          updatedAt: bundle.order.updatedAt || null,
          autoCheckedGmail,
        });
      } catch (err) {
        return next(err);
      }
    },
  });
}

module.exports = Object.freeze({
  createApiController,
});
