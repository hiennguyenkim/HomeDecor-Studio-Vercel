'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const { hashPassword } = require('../infra/cryptoSecurity');
const { validateVietnamPhone } = require('../domain/validationAndSearch');
const { formatUtcPlus7Iso } = require('../config/timezone');
const { formatBigIntStr } = require('../domain/money');
const { formatVndDisplay } = require('./catalogService');
const { AppError } = require('../middlewares/errorHandler');

const ROLE_GRANTED_ACTION = 'USER_SHIPPER_ROLE_GRANTED';
const ROLE_REVOKED_ACTION = 'USER_SHIPPER_ROLE_REVOKED';
const SHIPMENT_DISPATCHED_ACTION = 'ORDER_SHIPMENT_DISPATCHED';
const SHIPPER_PICKED_UP_ACTION = 'SHIPPER_PICKED_UP';
const SHIPPER_TRANSIT_ACTION = 'SHIPPER_TRANSIT_UPDATE';
const SHIPPER_DELIVERED_ACTION = 'SHIPPER_DELIVERY_COMPLETED';
const SHIPPER_FAILED_ACTION = 'SHIPPER_DELIVERY_FAILED';
const COD_COLLECTED_ACTION = 'COD_COLLECTED_BY_SHIPPER';
const COD_SETTLED_ACTION = 'ADMIN_COD_SETTLED';

const PLATFORM_CARRIERS = Object.freeze([
  Object.freeze({ code: 'HDS_EXPRESS', label: 'HDS Express (Vận chuyển của sàn)', isPlatform: true }),
  Object.freeze({ code: 'GHN', label: 'Giao Hàng Nhanh (GHN)', isPlatform: false }),
  Object.freeze({ code: 'GHTK', label: 'Giao Hàng Tiết Kiệm (GHTK)', isPlatform: false }),
  Object.freeze({ code: 'SELF_TRUCK', label: 'Xe tải lắp đặt nội bộ / Chành xe', isPlatform: false }),
]);

const CARRIER_BY_CODE = new Map(PLATFORM_CARRIERS.map((c) => [c.code, c]));

const createShipperSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(8).max(128),
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().optional().default(''),
  vehicleNote: z.string().trim().max(120).optional().default('Xe máy / Xe tải giao nội thành'),
  zone: z.string().trim().max(100).optional().default('TP. Hồ Chí Minh'),
});

const dispatchShipmentSchema = z.object({
  carrierCode: z.enum(['HDS_EXPRESS', 'GHN', 'GHTK', 'SELF_TRUCK']).default('HDS_EXPRESS'),
  shipperId: z.string().trim().max(64).optional().default(''),
  trackingCode: z.string().trim().max(64).optional().default(''),
  note: z.string().trim().max(200).optional().default(''),
  markHandedOver: z.boolean().optional().default(false),
});

function buildCarrierTrackingCode(carrierCode, orderCode) {
  const prefix =
    carrierCode === 'HDS_EXPRESS'
      ? 'HDS-EXP'
      : carrierCode === 'GHN'
        ? 'GHN-REF'
        : carrierCode === 'GHTK'
          ? 'GHTK-REF'
          : 'HDS-TRK';
  const suffix = String(orderCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(-6) || 'ORDER';
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `${prefix}-${suffix}-${rand}`;
}

function createFulfillmentService({ repository, checkoutAndOrderService = null, logger = null }) {
  let roleCache = { loadedAtMs: 0, map: new Map() };
  const ROLE_CACHE_TTL_MS = 5000;

  function invalidateRoleCache() {
    roleCache = { loadedAtMs: 0, map: new Map() };
  }

  async function loadActiveShipperRoleMap({ forceRefresh = false } = {}) {
    if (!forceRefresh && Date.now() - roleCache.loadedAtMs < ROLE_CACHE_TTL_MS) {
      return roleCache.map;
    }
    const next = new Map();
    if (typeof repository.listAuditLogsFiltered === 'function') {
      const [grants, revokes] = await Promise.all([
        repository.listAuditLogsFiltered({ action: ROLE_GRANTED_ACTION, entityType: 'USER', limit: 200 }),
        repository.listAuditLogsFiltered({ action: ROLE_REVOKED_ACTION, entityType: 'USER', limit: 200 }),
      ]);
      const merged = [];
      for (const lg of grants || []) merged.push({ kind: 'GRANT', lg });
      for (const lg of revokes || []) merged.push({ kind: 'REVOKE', lg });
      merged.sort((a, b) => new Date(a.lg.createdAt || 0).getTime() - new Date(b.lg.createdAt || 0).getTime());
      for (const row of merged) {
        const uid = String(row.lg.entityId || '');
        if (!uid) continue;
        if (row.kind === 'REVOKE') {
          next.delete(uid);
        } else {
          const meta = row.lg.metadata || {};
          next.set(uid, {
            userId: uid,
            vehicleNote: meta.vehicleNote || 'Đội giao vận HDS Express',
            zone: meta.zone || 'TP. Hồ Chí Minh',
            grantedAt: row.lg.createdAt || null,
          });
        }
      }
    }
    roleCache = { loadedAtMs: Date.now(), map: next };
    return next;
  }

  async function isShipperUserId(userId) {
    if (!userId) return false;
    const map = await loadActiveShipperRoleMap();
    return map.has(String(userId));
  }

  async function grantShipperRole(userId, { vehicleNote = '', zone = '', actor, correlationId = null }) {
    const user = await repository.findUserById(userId);
    if (!user) {
      throw new AppError('User not found', { statusCode: 404, code: 'USER_NOT_FOUND', publicMessage: 'Không tìm thấy tài khoản.' });
    }
    if (user.role === 'ADMIN') {
      throw new AppError('Cannot assign SHIPPER role to ADMIN account', {
        statusCode: 400,
        code: 'CANNOT_DEMOTE_ADMIN',
        publicMessage: 'Không gán quyền Shipper cho tài khoản Quản trị viên.',
      });
    }
    const cleanVehicle = String(vehicleNote || 'Đội giao vận HDS Express').trim().slice(0, 120);
    const cleanZone = String(zone || 'TP. Hồ Chí Minh').trim().slice(0, 100);
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: actor.role,
      action: ROLE_GRANTED_ACTION,
      entityType: 'USER',
      entityId: user.id,
      correlationId,
      metadata: {
        email: user.email,
        fullName: user.fullName,
        vehicleNote: cleanVehicle,
        zone: cleanZone,
        carrierCode: 'HDS_EXPRESS',
      },
    });
    invalidateRoleCache();
    return {
      userId: user.id,
      email: user.email,
      fullName: user.fullName,
      role: 'SHIPPER',
      vehicleNote: cleanVehicle,
      zone: cleanZone,
    };
  }

  async function revokeShipperRole(userId, { actor, correlationId = null }) {
    const user = await repository.findUserById(userId);
    if (!user) {
      throw new AppError('User not found', { statusCode: 404, code: 'USER_NOT_FOUND', publicMessage: 'Không tìm thấy tài khoản.' });
    }
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: actor.role,
      action: ROLE_REVOKED_ACTION,
      entityType: 'USER',
      entityId: user.id,
      correlationId,
      metadata: { email: user.email, fullName: user.fullName },
    });
    invalidateRoleCache();
    return { userId: user.id, role: 'CUSTOMER', revoked: true };
  }

  async function createShipperAccount(payload, { actor, correlationId = null }) {
    const parsed = createShipperSchema.safeParse(payload || {});
    if (!parsed.success) {
      throw new AppError('Invalid shipper account payload', {
        statusCode: 400,
        code: 'INVALID_SHIPPER_INPUT',
        publicMessage: 'Thông tin tài khoản Shipper chưa hợp lệ (email, mật khẩu >= 8 ký tự, họ tên >= 2 ký tự).',
      });
    }
    const data = parsed.data;
    const email = data.email.toLowerCase();
    const existing = await repository.findUserByEmail(email);
    if (existing) {
      throw new AppError('Email already exists', {
        statusCode: 409,
        code: 'EMAIL_ALREADY_EXISTS',
        publicMessage: 'Email này đã tồn tại. Bạn có thể cấp quyền Shipper trực tiếp cho tài khoản đó.',
      });
    }
    let normalizedPhone = null;
    if (data.phone) {
      const check = validateVietnamPhone(data.phone);
      if (!check.valid) {
        throw new AppError('Invalid Vietnam phone number', {
          statusCode: 400,
          code: 'INVALID_VN_PHONE',
          publicMessage: 'Số điện thoại Việt Nam phải có đúng 10 chữ số (03/05/07/08/09).',
        });
      }
      normalizedPhone = check.normalized;
    }
    const created = await repository.createUser({
      email,
      passwordHash: hashPassword(data.password),
      fullName: data.fullName,
      phone: normalizedPhone,
      role: 'CUSTOMER', // Zero-DDL compatibility; effective role resolved to SHIPPER via audit_logs
      privacyNoticeAcknowledgedAt: formatUtcPlus7Iso(new Date()),
    });
    const granted = await grantShipperRole(created.id, {
      vehicleNote: data.vehicleNote,
      zone: data.zone,
      actor,
      correlationId,
    });
    if (logger) {
      logger.info('shipper_account_created', { correlationId, shipperUserId: created.id });
    }
    return { ...granted, phone: normalizedPhone };
  }

  async function loadShipmentEventsMap() {
    const map = new Map();
    if (typeof repository.listAuditLogsFiltered !== 'function') return map;
    const actions = [
      SHIPMENT_DISPATCHED_ACTION,
      SHIPPER_PICKED_UP_ACTION,
      SHIPPER_TRANSIT_ACTION,
      SHIPPER_DELIVERED_ACTION,
      SHIPPER_FAILED_ACTION,
      COD_COLLECTED_ACTION,
      COD_SETTLED_ACTION,
    ];
    const groups = await Promise.all(
      actions.map((action) => repository.listAuditLogsFiltered({ action, entityType: 'ORDER', limit: 200 }))
    );
    const all = [];
    for (let i = 0; i < actions.length; i += 1) {
      for (const lg of groups[i] || []) {
        all.push({ action: actions[i], lg });
      }
    }
    all.sort((a, b) => new Date(a.lg.createdAt || 0).getTime() - new Date(b.lg.createdAt || 0).getTime());

    for (const { action, lg } of all) {
      const orderId = String(lg.entityId || '');
      if (!orderId) continue;
      if (!map.has(orderId)) {
        map.set(orderId, {
          orderId,
          dispatched: false,
          carrierCode: null,
          carrierLabel: null,
          shipperId: null,
          shipperName: null,
          trackingCode: null,
          dispatchNote: '',
          dispatchedAt: null,
          pickedUpAt: null,
          deliveredAt: null,
          recipientNote: '',
          deliveryFailed: false,
          failureReason: '',
          failureAt: null,
          codCollected: false,
          codCollectedAmountVnd: '0',
          codCollectedAt: null,
          codSettled: false,
          codSettledAt: null,
          codSettlementRef: '',
          checkpoints: [],
        });
      }
      const s = map.get(orderId);
      const m = lg.metadata || {};
      if (action === SHIPMENT_DISPATCHED_ACTION) {
        s.dispatched = true;
        s.carrierCode = m.carrierCode || 'HDS_EXPRESS';
        s.carrierLabel = m.carrierLabel || (CARRIER_BY_CODE.get(s.carrierCode) || {}).label || s.carrierCode;
        s.shipperId = m.shipperId || null;
        s.shipperName = m.shipperName || null;
        s.trackingCode = m.trackingCode || s.trackingCode;
        s.dispatchNote = m.note || '';
        s.dispatchedAt = lg.createdAt || null;
        s.deliveryFailed = false;
        s.checkpoints.push({ stage: 'DISPATCHED', label: `Đã tạo vận đơn (${s.carrierLabel})`, note: m.note || '', at: lg.createdAt || null });
      } else if (action === SHIPPER_PICKED_UP_ACTION) {
        s.pickedUpAt = lg.createdAt || null;
        s.deliveryFailed = false;
        s.checkpoints.push({ stage: 'PICKED_UP', label: 'Shipper đã lấy hàng tại kho', note: m.note || '', at: lg.createdAt || null });
      } else if (action === SHIPPER_TRANSIT_ACTION) {
        const label = m.stage === 'OUT_FOR_DELIVERY' ? 'Shipper đang trên đường giao' : 'Đang trung chuyển tại kho';
        s.checkpoints.push({ stage: m.stage || 'AT_HUB', label, note: m.note || '', at: lg.createdAt || null });
      } else if (action === SHIPPER_DELIVERED_ACTION) {
        s.deliveredAt = lg.createdAt || null;
        s.deliveryFailed = false;
        s.recipientNote = m.recipientNote || '';
        s.checkpoints.push({ stage: 'DELIVERED', label: 'Giao hàng thành công', note: m.recipientNote || '', at: lg.createdAt || null });
      } else if (action === SHIPPER_FAILED_ACTION) {
        s.deliveryFailed = true;
        s.failureReason = m.reason || '';
        s.failureAt = lg.createdAt || null;
        s.checkpoints.push({ stage: 'FAILED', label: 'Giao thất bại / Đề nghị hoàn hàng', note: m.reason || '', at: lg.createdAt || null });
      } else if (action === COD_COLLECTED_ACTION) {
        s.codCollected = true;
        s.codCollectedAmountVnd = String(m.amountVnd || '0');
        s.codCollectedAt = lg.createdAt || null;
      } else if (action === COD_SETTLED_ACTION) {
        s.codSettled = true;
        s.codSettledAt = lg.createdAt || null;
        s.codSettlementRef = m.evidenceRef || '';
      }
    }
    return map;
  }

  async function getShipmentForOrder(orderId) {
    const map = await loadShipmentEventsMap();
    return map.get(String(orderId)) || null;
  }

  async function canShipperAccessOrder(shipperUserId, orderId) {
    if (!shipperUserId || !orderId) return false;
    const s = await getShipmentForOrder(orderId);
    return Boolean(s && s.carrierCode === 'HDS_EXPRESS' && s.shipperId === String(shipperUserId));
  }

  async function listShippersWithMetrics() {
    const [roleMap, shipMap, allOrders] = await Promise.all([
      loadActiveShipperRoleMap({ forceRefresh: true }),
      loadShipmentEventsMap(),
      repository.listAllOrders(),
    ]);
    const orderById = new Map((allOrders || []).map((b) => [b.order.id, b.order]));
    const rows = [];
    for (const [uid, info] of roleMap.entries()) {
      const user = await repository.findUserSafeById(uid);
      if (!user || user.role === 'ADMIN') continue;
      let readyCount = 0;
      let shippingCount = 0;
      let completedCount = 0;
      let codHeldVnd = 0n;
      let codSettledVnd = 0n;
      for (const s of shipMap.values()) {
        if (s.shipperId !== uid) continue;
        const ord = orderById.get(s.orderId);
        if (!ord) continue;
        if (ord.status === 'SHIPPING') shippingCount += 1;
        else if (ord.status === 'COMPLETED') completedCount += 1;
        else if (ord.status === 'PAID' || (ord.status === 'PENDING' && ord.paymentMethod === 'COD')) readyCount += 1;
        if (s.codCollected) {
          if (s.codSettled) codSettledVnd += BigInt(s.codCollectedAmountVnd || '0');
          else codHeldVnd += BigInt(s.codCollectedAmountVnd || '0');
        }
      }
      rows.push({
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        phone: user.phone || null,
        vehicleNote: info.vehicleNote,
        zone: info.zone,
        grantedAt: info.grantedAt,
        readyCount,
        shippingCount,
        completedCount,
        codHeldVnd: formatBigIntStr(codHeldVnd),
        codHeldFormatted: formatVndDisplay(codHeldVnd),
        codSettledVnd: formatBigIntStr(codSettledVnd),
        codSettledFormatted: formatVndDisplay(codSettledVnd),
      });
    }
    return rows;
  }

  async function dispatchOrderShipment(orderId, payload, { actor, correlationId = null }) {
    const parsed = dispatchShipmentSchema.safeParse(payload || {});
    if (!parsed.success) {
      throw new AppError('Invalid shipment dispatch payload', {
        statusCode: 400,
        code: 'INVALID_DISPATCH_INPUT',
        publicMessage: 'Thông tin tạo vận đơn không hợp lệ.',
      });
    }
    const data = parsed.data;
    const bundle = await repository.findOrderById(orderId);
    if (!bundle) {
      throw new AppError('Order not found', { statusCode: 404, code: 'ORDER_NOT_FOUND', publicMessage: 'Không tìm thấy đơn hàng.' });
    }
    const ord = bundle.order;
    const eligible = ord.status === 'PAID' || (ord.status === 'PENDING' && ord.paymentMethod === 'COD');
    if (!eligible) {
      throw new AppError('Order not eligible for shipment dispatch', {
        statusCode: 409,
        code: ord.status === 'PENDING' ? 'ONLINE_PAYMENT_REQUIRED' : 'ORDER_NOT_DISPATCHABLE',
        publicMessage:
          ord.status === 'PENDING'
            ? 'Đơn thanh toán online chưa nhận tiền nên chưa thể tạo vận đơn.'
            : `Đơn đang ở trạng thái ${ord.status} nên không thể tạo vận đơn mới.`,
      });
    }

    const carrier = CARRIER_BY_CODE.get(data.carrierCode);
    let shipperUser = null;
    if (carrier.isPlatform) {
      if (!data.shipperId) {
        throw new AppError('Shipper assignment required for HDS Express', {
          statusCode: 400,
          code: 'SHIPPER_REQUIRED',
          publicMessage: 'Vui lòng chọn Shipper phụ trách khi điều phối qua HDS Express.',
        });
      }
      const isShipper = await isShipperUserId(data.shipperId);
      if (!isShipper) {
        throw new AppError('Target user is not an active shipper', {
          statusCode: 400,
          code: 'INVALID_SHIPPER_ID',
          publicMessage: 'Tài khoản được chọn chưa được cấp quyền Shipper.',
        });
      }
      shipperUser = await repository.findUserSafeById(data.shipperId);
    }

    const trackingCode = data.trackingCode || ord.trackingCode || buildCarrierTrackingCode(carrier.code, ord.orderCode);
    await repository.withTransaction(async (tx) => {
      await tx.updateOrder(orderId, { trackingCode });
      await tx.appendAuditLog({
        actorUserId: actor.id,
        actorRole: actor.role,
        action: SHIPMENT_DISPATCHED_ACTION,
        entityType: 'ORDER',
        entityId: orderId,
        correlationId,
        metadata: {
          orderCode: ord.orderCode,
          carrierCode: carrier.code,
          carrierLabel: carrier.label,
          shipperId: shipperUser ? shipperUser.id : null,
          shipperName: shipperUser ? shipperUser.fullName : null,
          trackingCode,
          note: data.note,
        },
      });
    });

    // External 3PL: Admin can optionally mark immediately handed over -> SHIPPING
    if (!carrier.isPlatform && data.markHandedOver && checkoutAndOrderService) {
      await checkoutAndOrderService.transitionOrder(orderId, {
        toStatus: 'SHIPPING',
        trackingCode,
        actor,
        correlationId,
      });
    }

    return {
      orderId,
      orderCode: ord.orderCode,
      carrierCode: carrier.code,
      carrierLabel: carrier.label,
      shipperId: shipperUser ? shipperUser.id : null,
      shipperName: shipperUser ? shipperUser.fullName : null,
      trackingCode,
      handedOver: !carrier.isPlatform && data.markHandedOver,
    };
  }

  async function listShipperPortalData(shipperUserId) {
    const [shipMap, allOrders] = await Promise.all([
      loadShipmentEventsMap(),
      repository.listAllOrders(),
    ]);
    const orderById = new Map((allOrders || []).map((b) => [b.order.id, b]));
    const readyToPickup = [];
    const inTransit = [];
    const completed = [];
    let codHeldVnd = 0n;
    let codSettledVnd = 0n;

    for (const s of shipMap.values()) {
      if (s.carrierCode !== 'HDS_EXPRESS' || s.shipperId !== String(shipperUserId)) continue;
      const b = orderById.get(s.orderId);
      if (!b) continue;
      const isCod = b.order.paymentMethod === 'COD';
      const entry = {
        orderId: b.order.id,
        orderCode: b.order.orderCode,
        status: b.order.status,
        paymentMethod: b.order.paymentMethod,
        paymentStatus: b.payment ? b.payment.status : 'N/A',
        finalAmountVnd: b.order.finalAmountVnd,
        finalAmountFormatted: formatVndDisplay(b.order.finalAmountVnd),
        codToCollectFormatted: isCod ? formatVndDisplay(b.order.finalAmountVnd) : '0 ₫ (Đã thanh toán)',
        isCod,
        recipientName: b.order.shippingRecipientName,
        phone: b.order.shippingPhone,
        address: `${b.order.shippingAddress}, ${b.order.shippingProvince}`,
        trackingCode: s.trackingCode || b.order.trackingCode || '—',
        dispatchNote: s.dispatchNote,
        dispatchedAt: s.dispatchedAt,
        pickedUpAt: s.pickedUpAt,
        deliveredAt: s.deliveredAt,
        deliveryFailed: s.deliveryFailed,
        failureReason: s.failureReason,
        codCollected: s.codCollected,
        codSettled: s.codSettled,
        codSettlementRef: s.codSettlementRef,
        checkpoints: s.checkpoints,
      };
      if (b.order.status === 'SHIPPING') inTransit.push(entry);
      else if (b.order.status === 'COMPLETED' || b.order.status === 'REFUNDED' || b.order.status === 'CANCELLED') {
        completed.push(entry);
      } else if (b.order.status === 'PAID' || (b.order.status === 'PENDING' && isCod)) {
        readyToPickup.push(entry);
      }
      if (s.codCollected) {
        if (s.codSettled) codSettledVnd += BigInt(s.codCollectedAmountVnd || '0');
        else codHeldVnd += BigInt(s.codCollectedAmountVnd || '0');
      }
    }

    return {
      kpis: {
        readyCount: readyToPickup.length,
        shippingCount: inTransit.length,
        completedCount: completed.length,
        codHeldVnd: formatBigIntStr(codHeldVnd),
        codHeldFormatted: formatVndDisplay(codHeldVnd),
        codSettledVnd: formatBigIntStr(codSettledVnd),
        codSettledFormatted: formatVndDisplay(codSettledVnd),
      },
      readyToPickup,
      inTransit,
      completed,
    };
  }

  async function assertAssignedShipper(orderId, actor) {
    const shipment = await getShipmentForOrder(orderId);
    if (!shipment || !shipment.dispatched || shipment.carrierCode !== 'HDS_EXPRESS') {
      throw new AppError('Shipment not found or not on HDS Express', {
        statusCode: 404,
        code: 'SHIPMENT_NOT_FOUND',
        publicMessage: 'Không tìm thấy vận đơn HDS Express cho đơn hàng này.',
      });
    }
    if (shipment.shipperId !== String(actor.id)) {
      throw new AppError('Order assigned to a different shipper', {
        statusCode: 403,
        code: 'FORBIDDEN_NOT_ASSIGNED_SHIPPER',
        publicMessage: 'Bạn không được phân công phụ trách vận đơn này.',
      });
    }
    return shipment;
  }

  async function pickUpShipment(orderId, { actor, correlationId = null }) {
    const shipment = await assertAssignedShipper(orderId, actor);
    const bundle = await repository.findOrderById(orderId);
    if (!bundle) {
      throw new AppError('Order not found', { statusCode: 404, code: 'ORDER_NOT_FOUND', publicMessage: 'Không tìm thấy đơn hàng.' });
    }
    const eligible = bundle.order.status === 'PAID' || (bundle.order.status === 'PENDING' && bundle.order.paymentMethod === 'COD');
    if (!eligible) {
      throw new AppError('Order cannot be picked up in current status', {
        statusCode: 409,
        code: 'INVALID_PICKUP_STATE',
        publicMessage: `Không thể lấy hàng khi đơn ở trạng thái ${bundle.order.status}.`,
      });
    }
    await checkoutAndOrderService.transitionOrder(orderId, {
      toStatus: 'SHIPPING',
      trackingCode: shipment.trackingCode || bundle.order.trackingCode,
      actor: { id: actor.id, role: 'SYSTEM' },
      correlationId,
    });
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: 'SHIPPER',
      action: SHIPPER_PICKED_UP_ACTION,
      entityType: 'ORDER',
      entityId: orderId,
      correlationId,
      metadata: {
        orderCode: bundle.order.orderCode,
        trackingCode: shipment.trackingCode,
        shipperId: actor.id,
        shipperName: actor.fullName,
      },
    });
    return { orderId, status: 'SHIPPING', trackingCode: shipment.trackingCode };
  }

  async function addTransitCheckpoint(orderId, { stage = 'OUT_FOR_DELIVERY', note = '' }, { actor, correlationId = null }) {
    await assertAssignedShipper(orderId, actor);
    const bundle = await repository.findOrderById(orderId);
    if (!bundle || bundle.order.status !== 'SHIPPING') {
      throw new AppError('Order must be SHIPPING to log transit update', {
        statusCode: 409,
        code: 'INVALID_TRANSIT_STATE',
        publicMessage: 'Chỉ cập nhật chặng giao khi đơn đang ở trạng thái Đang giao hàng.',
      });
    }
    const cleanStage = stage === 'AT_HUB' ? 'AT_HUB' : 'OUT_FOR_DELIVERY';
    const cleanNote = String(note || '').trim().slice(0, 200);
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: 'SHIPPER',
      action: SHIPPER_TRANSIT_ACTION,
      entityType: 'ORDER',
      entityId: orderId,
      correlationId,
      metadata: { stage: cleanStage, note: cleanNote, shipperName: actor.fullName },
    });
    return { orderId, stage: cleanStage, note: cleanNote };
  }

  async function completeDelivery(orderId, { recipientNote = '', codCollected = false }, { actor, correlationId = null }) {
    const shipment = await assertAssignedShipper(orderId, actor);
    const bundle = await repository.findOrderById(orderId);
    if (!bundle || bundle.order.status !== 'SHIPPING') {
      throw new AppError('Order must be SHIPPING before completing delivery', {
        statusCode: 409,
        code: 'INVALID_COMPLETE_STATE',
        publicMessage: 'Chỉ xác nhận giao thành công khi đơn đang ở trạng thái Đang giao hàng.',
      });
    }
    const isCod = bundle.order.paymentMethod === 'COD';
    if (isCod && codCollected !== true) {
      throw new AppError('COD cash collection confirmation required', {
        statusCode: 400,
        code: 'COD_COLLECTION_REQUIRED',
        publicMessage: 'Đơn COD bắt buộc xác nhận đã thu đủ tiền mặt từ khách trước khi hoàn tất giao hàng.',
      });
    }
    const cleanNote = String(recipientNote || 'Giao tận tay người nhận').trim().slice(0, 200);
    await checkoutAndOrderService.transitionOrder(orderId, {
      toStatus: 'COMPLETED',
      actor: { id: actor.id, role: 'SYSTEM' },
      correlationId,
    });
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: 'SHIPPER',
      action: SHIPPER_DELIVERED_ACTION,
      entityType: 'ORDER',
      entityId: orderId,
      correlationId,
      metadata: {
        orderCode: bundle.order.orderCode,
        trackingCode: shipment.trackingCode,
        recipientNote: cleanNote,
        shipperId: actor.id,
        shipperName: actor.fullName,
      },
    });
    if (isCod) {
      await repository.appendAuditLog({
        actorUserId: actor.id,
        actorRole: 'SHIPPER',
        action: COD_COLLECTED_ACTION,
        entityType: 'ORDER',
        entityId: orderId,
        correlationId,
        metadata: {
          orderCode: bundle.order.orderCode,
          shipperId: actor.id,
          shipperName: actor.fullName,
          amountVnd: String(bundle.order.finalAmountVnd),
        },
      });
    }
    return { orderId, status: 'COMPLETED', codCollected: isCod };
  }

  async function reportDeliveryFailed(orderId, { reason = '' }, { actor, correlationId = null }) {
    const shipment = await assertAssignedShipper(orderId, actor);
    const bundle = await repository.findOrderById(orderId);
    if (!bundle || bundle.order.status !== 'SHIPPING') {
      throw new AppError('Order must be SHIPPING to report delivery failure', {
        statusCode: 409,
        code: 'INVALID_FAIL_STATE',
        publicMessage: 'Chỉ báo giao thất bại khi đơn đang ở trạng thái Đang giao hàng.',
      });
    }
    const cleanReason = String(reason || '').trim().slice(0, 200);
    if (cleanReason.length < 5) {
      throw new AppError('Failure reason too short', {
        statusCode: 400,
        code: 'FAILURE_REASON_REQUIRED',
        publicMessage: 'Vui lòng nhập lý do giao thất bại (tối thiểu 5 ký tự).',
      });
    }
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: 'SHIPPER',
      action: SHIPPER_FAILED_ACTION,
      entityType: 'ORDER',
      entityId: orderId,
      correlationId,
      metadata: {
        orderCode: bundle.order.orderCode,
        trackingCode: shipment.trackingCode,
        reason: cleanReason,
        shipperId: actor.id,
        shipperName: actor.fullName,
      },
    });
    return { orderId, deliveryFailed: true, reason: cleanReason };
  }

  async function settleShipperCod(orderId, { evidenceRef = '', note = '' }, { actor, correlationId = null }) {
    const shipment = await getShipmentForOrder(orderId);
    if (!shipment || !shipment.codCollected) {
      throw new AppError('COD has not been collected by shipper for this order', {
        statusCode: 409,
        code: 'COD_NOT_COLLECTED',
        publicMessage: 'Đơn này chưa được Shipper xác nhận thu tiền COD.',
      });
    }
    if (shipment.codSettled) {
      throw new AppError('COD already settled', {
        statusCode: 409,
        code: 'COD_ALREADY_SETTLED',
        publicMessage: 'Khoản COD này đã được đối soát nộp quỹ trước đó.',
      });
    }
    const cleanRef = String(evidenceRef || `COD-${orderId.slice(0, 8).toUpperCase()}`).trim().slice(0, 80);
    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: actor.role,
      action: COD_SETTLED_ACTION,
      entityType: 'ORDER',
      entityId: orderId,
      correlationId,
      metadata: {
        shipperId: shipment.shipperId,
        shipperName: shipment.shipperName,
        amountVnd: shipment.codCollectedAmountVnd,
        evidenceRef: cleanRef,
        note: String(note || 'Admin xác nhận Shipper đã nộp đủ tiền COD').trim().slice(0, 200),
      },
    });
    return { orderId, codSettled: true, evidenceRef: cleanRef, amountVnd: shipment.codCollectedAmountVnd };
  }

  return Object.freeze({
    PLATFORM_CARRIERS,
    isShipperUserId,
    invalidateRoleCache,
    grantShipperRole,
    revokeShipperRole,
    createShipperAccount,
    listShippersWithMetrics,
    loadShipmentEventsMap,
    getShipmentForOrder,
    canShipperAccessOrder,
    dispatchOrderShipment,
    listShipperPortalData,
    pickUpShipment,
    addTransitCheckpoint,
    completeDelivery,
    reportDeliveryFailed,
    settleShipperCod,
  });
}

module.exports = Object.freeze({
  PLATFORM_CARRIERS,
  buildCarrierTrackingCode,
  createFulfillmentService,
});
