'use strict';

const crypto = require('node:crypto');
const { acquirePoolConnection, closePoolGracefully } = require('../config/dbPool');
const { verifyTlsSocketIdentity } = require('../config/mysqlTls');
const { withTransaction: withFnd02Transaction } = require('../infra/dbTransaction');
const { verifyPayOsLiveSchema004 } = require('../infra/payosSchemaVerifier');
const { MYSQL_INIT_TIMEZONE_SQL, formatUtcPlus7Iso } = require('../config/timezone');

/**
 * Parameterized MySQL 8.4 InnoDB SQL Statements & Complete Repository Implementation.
 * Enforces:
 * - Zero string interpolation in SQL (strict `?` placeholders, multipleStatements: false).
 * - Centralized TLS-R2 peer & IP SAN identity verification via managed createDatabasePool().
 * - Deterministic `SELECT ... FOR UPDATE` ascending SKU locking (WP-GREEN-06B).
 * - Conditional atomic stock deduction (`WHERE id = ? AND is_deleted = 0 AND stock_quantity >= ?`).
 * - Conditional atomic single-restore guard (`WHERE id = ? AND stock_restored_at IS NULL`).
 * - RC-03 Outbox atomic CAS claim (`FOR UPDATE SKIP LOCKED`) & fenced completion.
 * - RC-05 Webhook Event Identity (`PRIMARY KEY (webhook_event_id)`) decoupled from Payment Transaction Identity.
 * - ADR-PROD-05 uploaded_rooms single-principal XOR enforced directly by MySQL 8.4 BEFORE triggers.
 */
const MYSQL_SQL_CONTRACTS = Object.freeze({
  LOCK_PRODUCTS_FOR_UPDATE_BASE:
    'SELECT id, sku, name, price_vnd, stock_quantity, is_deleted FROM products WHERE id IN (PLACEHOLDERS) ORDER BY id ASC FOR UPDATE',
  DEDUCT_STOCK_CONDITIONAL:
    'UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ? AND is_deleted = 0 AND stock_quantity >= ?',
  RESTORE_STOCK:
    'UPDATE products SET stock_quantity = stock_quantity + ? WHERE id = ?',
  MARK_ORDER_STOCK_RESTORED_CONDITIONAL:
    'UPDATE orders SET stock_restored_at = NOW(3), updated_at = NOW(3) WHERE id = ? AND stock_restored_at IS NULL',
  INSERT_IDEMPOTENCY_KEY:
    'INSERT INTO idempotency_keys (user_id, idempotency_key, request_hash, order_id, status) VALUES (?, ?, ?, ?, ?)',
  INSERT_WEBHOOK_EVENT:
    'INSERT INTO payment_webhook_events (webhook_event_id, payment_transaction_id, order_id, event_type, provider_sequence, provider_event_at, amount_vnd, outcome, payload_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  CLAIM_OUTBOX_FOR_UPDATE:
    "SELECT id, event_id, aggregate_type, aggregate_id, event_type, idempotency_key, payload_json, status, fencing_token, retry_count, max_retries FROM core_outbox_events WHERE status = 'PENDING' AND available_at <= NOW(3) ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED",
  CLAIM_OUTBOX_TIDB_SELECT:
    "SELECT id, event_id, aggregate_type, aggregate_id, event_type, idempotency_key, payload_json, status, fencing_token, retry_count, max_retries FROM core_outbox_events WHERE status = 'PENDING' AND available_at <= NOW(3) ORDER BY id ASC LIMIT 5",
  CLAIM_OUTBOX_UPDATE_CAS:
    "UPDATE core_outbox_events SET status = 'PROCESSING', fencing_token = fencing_token + 1, claimed_by = ?, updated_at = NOW(3) WHERE id = ? AND status = 'PENDING' AND fencing_token = ?",
  PUBLISH_OUTBOX_FENCED_CAS:
    "UPDATE core_outbox_events SET status = 'PUBLISHED', published_at = NOW(3), updated_at = NOW(3) WHERE id = ? AND status = 'PROCESSING' AND fencing_token = ?",
  FAIL_OUTBOX_FENCED_CAS:
    "UPDATE core_outbox_events SET status = CASE WHEN retry_count + 1 >= max_retries THEN 'DEAD_LETTER' ELSE 'PENDING' END, retry_count = retry_count + 1, last_error = ?, updated_at = NOW(3) WHERE id = ? AND status = 'PROCESSING' AND fencing_token = ?",
  SEARCH_PRODUCTS_LIKE:
    "SELECT * FROM products WHERE is_deleted = 0 AND search_text LIKE ? ESCAPE '\\\\' ORDER BY id ASC LIMIT ? OFFSET ?",
  CONSUME_COUPON_USAGE_ATOMIC:
    'UPDATE coupons SET used_count = used_count + 1, updated_at = NOW(3) WHERE code = ? AND is_active = 1 AND used_count < usage_limit AND (expires_at IS NULL OR expires_at >= CURRENT_TIMESTAMP(3))',
  INSERT_PRODUCT_REVIEW:
    'INSERT INTO product_reviews (id, product_id, user_id, author_name, rating, comment, verified_purchase, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
});

const PAYOS_SANDBOX_TAG = 'SIMULATED_SANDBOX_ADAPTER_LIVE_PAYOS_PENDING_PO_FINANCE';

function assertUploadedRoomXor(userId, guestToken) {
  const hasUser = userId !== null && userId !== undefined && String(userId).trim() !== '';
  const hasGuest = guestToken !== null && guestToken !== undefined && String(guestToken).trim() !== '';
  if (hasUser === hasGuest) {
    const xorErr = new Error('uploaded_rooms requires exactly one principal: user_id XOR guest_token');
    xorErr.code = 'SINGLE_PRINCIPAL_VIOLATION';
    throw xorErr;
  }
}

function buildLockProductsSql(count) {
  if (!Number.isInteger(count) || count < 1 || count > 200) {
    const err = new Error('count must be an integer between 1 and 200');
    err.code = 'INVALID_LOCK_BATCH_SIZE';
    throw err;
  }
  const placeholders = Array(count).fill('?').join(', ');
  return MYSQL_SQL_CONTRACTS.LOCK_PRODUCTS_FOR_UPDATE_BASE.replace('PLACEHOLDERS', placeholders);
}

function buildInPlaceholders(count) {
  return Array(count).fill('?').join(', ');
}

function toMysqlDatetime3(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(value.trim())) {
    return value.trim();
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) {
    const err = new Error(`Invalid datetime value: ${String(value)}`);
    err.code = 'INVALID_DATETIME_VALUE';
    throw err;
  }
  // formatUtcPlus7Iso returns YYYY-MM-DDTHH:mm:ss.SSS+07:00
  return formatUtcPlus7Iso(d).slice(0, 23).replace('T', ' ');
}

function fromMysqlDatetime3(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return formatUtcPlus7Iso(value);
  }
  const s = String(value).trim();
  if (!s) return null;
  if (/[+-]\d{2}:\d{2}$/.test(s) || s.endsWith('Z')) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? s : formatUtcPlus7Iso(d);
  }
  // MySQL DATETIME(3) string in +07:00 session
  const normalized = s.replace(' ', 'T');
  const withMs = /\.\d{3}$/.test(normalized)
    ? normalized
    : /\.\d+$/.test(normalized)
      ? `${normalized.split('.')[0]}.${normalized.split('.')[1].padEnd(3, '0').slice(0, 3)}`
      : `${normalized}.000`;
  return `${withMs}+07:00`;
}

function parseJsonColumn(val, fallback = {}) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch (_) {
      return fallback;
    }
  }
  return val;
}

function mapUserRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    lockSeq: r.lock_seq !== undefined && r.lock_seq !== null ? String(r.lock_seq) : '0',
    email: r.email,
    passwordHash: r.password_hash,
    fullName: r.full_name,
    phone: r.phone || null,
    role: r.role,
    privacyNoticeAcknowledgedAt: fromMysqlDatetime3(r.privacy_notice_acknowledged_at),
    failedLoginAttempts: Number(r.failed_login_attempts || 0),
    lockedUntil: fromMysqlDatetime3(r.locked_until),
    createdAt: fromMysqlDatetime3(r.created_at),
    updatedAt: fromMysqlDatetime3(r.updated_at),
  };
}

function mapUserSafeRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    email: r.email,
    fullName: r.full_name,
    phone: r.phone || null,
    role: r.role,
    privacyNoticeAcknowledgedAt: fromMysqlDatetime3(r.privacy_notice_acknowledged_at),
    failedLoginAttempts: Number(r.failed_login_attempts || 0),
    lockedUntil: fromMysqlDatetime3(r.locked_until),
    createdAt: fromMysqlDatetime3(r.created_at),
    updatedAt: fromMysqlDatetime3(r.updated_at),
  };
}

function mapSessionRow(r) {
  if (!r) return null;
  return {
    sessionId: r.session_id,
    userId: r.user_id || null,
    csrfToken: r.csrf_token,
    payload: parseJsonColumn(r.payload_json, {}),
    revokedAt: fromMysqlDatetime3(r.revoked_at),
    expiresAt: fromMysqlDatetime3(r.expires_at),
    createdAt: fromMysqlDatetime3(r.created_at),
    updatedAt: fromMysqlDatetime3(r.updated_at),
  };
}

function mapCategoryRow(r) {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    createdAt: fromMysqlDatetime3(r.created_at),
  };
}

function mapProductRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    sku: r.sku,
    categoryId: r.category_id,
    productType: r.product_type,
    style: r.style,
    name: r.name,
    slug: r.slug,
    description: r.description,
    priceVnd: String(r.price_vnd),
    stockQuantity: Number(r.stock_quantity),
    lengthCm: Number(r.length_cm),
    depthCm: Number(r.depth_cm),
    heightCm: Number(r.height_cm),
    colorHex: r.color_hex,
    material: r.material,
    searchText: r.search_text,
    isDeleted: Boolean(r.is_deleted),
    createdAt: fromMysqlDatetime3(r.created_at),
    updatedAt: fromMysqlDatetime3(r.updated_at),
  };
}

function mapCartItemRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    userId: r.user_id,
    productId: r.product_id,
    quantity: Number(r.quantity),
    comboId: r.combo_id || null,
    comboInstanceId: r.combo_instance_id || null,
    createdAt: fromMysqlDatetime3(r.created_at),
    updatedAt: fromMysqlDatetime3(r.updated_at),
  };
}

function mapOrderRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    orderCode: r.order_code,
    userId: r.user_id,
    status: r.status,
    paymentMethod: r.payment_method,
    subtotalAmountVnd: String(r.subtotal_amount_vnd),
    discountAmountVnd: String(r.discount_amount_vnd),
    finalAmountVnd: String(r.final_amount_vnd),
    shippingRecipientName: r.shipping_recipient_name,
    shippingPhone: r.shipping_phone,
    shippingAddress: r.shipping_address,
    shippingProvince: r.shipping_province,
    trackingCode: r.tracking_code || null,
    cancellationReason: r.cancellation_reason || null,
    reconciliationStatus: r.reconciliation_status,
    isLatePayment: Boolean(r.is_late_payment),
    stockRestoredAt: fromMysqlDatetime3(r.stock_restored_at),
    expiresAt: fromMysqlDatetime3(r.expires_at),
    createdAt: fromMysqlDatetime3(r.created_at),
    updatedAt: fromMysqlDatetime3(r.updated_at),
    ...(r.coupon_code !== undefined ? { couponCode: r.coupon_code || null } : {}),
    ...(r.coupon_discount_vnd !== undefined ? { couponDiscountVnd: String(r.coupon_discount_vnd) } : {}),
    ...(r.shipping_fee_vnd !== undefined ? { shippingFeeVnd: String(r.shipping_fee_vnd) } : {}),
    ...(r.shipping_zone !== undefined ? { shippingZone: r.shipping_zone || null } : {}),
  };
}

function mapCouponRow(r) {
  if (!r) return null;
  return {
    code: r.code,
    title: r.title,
    discountType: r.discount_type,
    discountValue: String(r.discount_value),
    maxDiscountVnd: r.max_discount_vnd === null || r.max_discount_vnd === undefined ? null : String(r.max_discount_vnd),
    minOrderVnd: String(r.min_order_vnd || 0),
    usageLimit: Number(r.usage_limit),
    usedCount: Number(r.used_count),
    expiresAt: fromMysqlDatetime3(r.expires_at),
    isActive: Boolean(r.is_active),
  };
}

function mapReviewRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    productId: r.product_id,
    userId: r.user_id || null,
    authorName: r.user_id === null && !String(r.author_name || '').includes('(Mẫu)') ? 'Khách hàng đã ẩn danh' : r.author_name,
    rating: Number(r.rating),
    comment: r.comment,
    verifiedPurchase: Boolean(r.verified_purchase),
    createdAt: fromMysqlDatetime3(r.created_at),
  };
}

function mapOrderItemRow(r) {
  return {
    id: r.id,
    orderId: r.order_id,
    productId: r.product_id,
    productNameSnapshot: r.product_name_snapshot,
    comboId: r.combo_id || null,
    comboInstanceId: r.combo_instance_id || null,
    quantity: Number(r.quantity),
    unitPriceSnapshotVnd: String(r.unit_price_snapshot_vnd),
    discountAllocatedVnd: String(r.discount_allocated_vnd),
    finalLineTotalVnd: String(r.final_line_total_vnd),
    createdAt: fromMysqlDatetime3(r.created_at),
  };
}

function mapPaymentRow(r, order = null, bankQrSimulationEnabled = false) {
  if (!r) return null;
  const isPayOs = r.method === 'PAYOS';
  const isBankQr = r.method === 'BANK_TRANSFER_QR';
  const rawExpires = r.expires_at ? fromMysqlDatetime3(r.expires_at) : null;
  const expiresAt = rawExpires || (order ? order.expiresAt : null);
  return {
    id: r.id,
    orderId: r.order_id,
    method: r.method,
    providerMode: r.provider_mode,
    status: r.status,
    amountVnd: String(r.amount_vnd),
    refundAmountVnd: r.refund_amount_vnd !== null && r.refund_amount_vnd !== undefined ? String(r.refund_amount_vnd) : null,
    transactionId: r.transaction_id || null,
    refundTransactionId: r.refund_transaction_id || null,
    paymentReference: r.payment_reference || null,
    paymentLinkId: r.payment_link_id || null,
    payosOrderCode:
      r.payos_order_code !== null && r.payos_order_code !== undefined ? Number(r.payos_order_code) : null,
    qrCode: r.qr_code || null,
    qrPayload: r.qr_code || null,
    bankBin: r.bank_bin || null,
    beneficiaryAccountMasked: r.beneficiary_account_masked || null,
    reconciliationSource: r.reconciliation_source || 'NONE',
    providerSequence: Number(r.provider_sequence || 0),
    providerEventAt: fromMysqlDatetime3(r.provider_event_at),
    paidAt: fromMysqlDatetime3(r.paid_at),
    checkoutUrl:
      r.checkout_url ||
      (isPayOs && r.provider_mode !== 'PAYOS_LIVE' && order
        ? `/orders/${order.id}?sandboxPayos=${encodeURIComponent(order.orderCode)}`
        : null),
    expiresAt,
    expiresAtMs: expiresAt ? Date.parse(expiresAt) : null,
    expectedAmountVnd: String(r.amount_vnd),
    qualificationNotice: isPayOs
      ? r.provider_mode === 'PAYOS_LIVE'
        ? 'PAYOS_LIVE'
        : PAYOS_SANDBOX_TAG
      : isBankQr
        ? bankQrSimulationEnabled
          ? 'BANK_QR_TEST_SIMULATED_ONLY'
          : 'BANK_QR_AUTO_PENDING_OWNER_VERIFICATION'
        : 'COD_LOCAL_NATIVE',
    createdAt: fromMysqlDatetime3(r.created_at),
    updatedAt: fromMysqlDatetime3(r.updated_at),
  };
}

function mapWebhookRow(r) {
  if (!r) return null;
  return {
    webhookEventId: r.webhook_event_id,
    paymentTransactionId: r.payment_transaction_id,
    orderId: r.order_id,
    eventType: r.event_type,
    providerSequence: Number(r.provider_sequence || 0),
    providerEventAt: fromMysqlDatetime3(r.provider_event_at),
    amountVnd: String(r.amount_vnd),
    outcome: r.outcome,
    payloadHash: r.payload_hash,
    receivedAt: fromMysqlDatetime3(r.received_at),
  };
}

function mapInventoryLogRow(r) {
  return {
    id: Number(r.id),
    productId: r.product_id,
    orderId: r.order_id || null,
    actorUserId: r.actor_user_id || null,
    deltaQuantity: Number(r.delta_quantity),
    stockAfter: Number(r.stock_after),
    reason: r.reason,
    note: r.note || null,
    createdAt: fromMysqlDatetime3(r.created_at),
  };
}

function mapAuditLogRow(r) {
  return {
    id: Number(r.id),
    actorUserId: r.actor_user_id || null,
    actorRole: r.actor_role,
    action: r.action,
    entityType: r.entity_type,
    entityId: r.entity_id,
    correlationId: r.correlation_id || null,
    metadata: parseJsonColumn(r.metadata_json, {}),
    createdAt: fromMysqlDatetime3(r.created_at),
  };
}

function mapRoomDraftRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    roomPresetId: r.room_preset_id,
    roomWidthCm: Number(r.room_width_cm),
    draftJson: parseJsonColumn(r.draft_json, {}),
    createdAt: fromMysqlDatetime3(r.created_at),
    updatedAt: fromMysqlDatetime3(r.updated_at),
  };
}

function mapUploadedRoomRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    userId: r.user_id || null,
    guestToken: r.guest_token || null,
    storageKey: r.storage_key,
    detectedMime: r.detected_mime,
    byteLength: Number(r.byte_length),
    expiresAt: fromMysqlDatetime3(r.expires_at),
    createdAt: fromMysqlDatetime3(r.created_at),
  };
}

function mapOutboxRow(r) {
  if (!r) return null;
  return {
    id: Number(r.id),
    eventId: r.event_id,
    aggregateType: r.aggregate_type,
    aggregateId: r.aggregate_id,
    eventType: r.event_type,
    idempotencyKey: r.idempotency_key,
    payload: parseJsonColumn(r.payload_json, {}),
    status: r.status,
    fencingToken: Number(r.fencing_token || 0),
    claimedBy: r.claimed_by || null,
    retryCount: Number(r.retry_count || 0),
    maxRetries: Number(r.max_retries || 3),
    lastError: r.last_error || null,
    availableAt: fromMysqlDatetime3(r.available_at),
    publishedAt: fromMysqlDatetime3(r.published_at),
    createdAt: fromMysqlDatetime3(r.created_at),
    updatedAt: fromMysqlDatetime3(r.updated_at),
  };
}

function mapAssetSlotRow(r) {
  return {
    slotId: r.slot_id,
    slotGroup: r.slot_group,
    targetRef: r.target_ref,
    assetType: r.asset_type,
    status: r.status,
    licenseStatus: r.license_status,
    provenanceRef: r.provenance_ref || null,
    updatedAt: fromMysqlDatetime3(r.updated_at),
  };
}

function createMysqlStoreRepository({
  pool,
  dbConfig = null,
  bankQrSimulationEnabled = false,
  extrasSqlPersistence = false,
  allowUnmanagedPoolForUnitTests = false,
}) {
  if (!pool) {
    const err = new Error('MySQL repository requires an active managed createDatabasePool() instance');
    err.code = 'MYSQL_POOL_REQUIRED';
    throw err;
  }

  const isManagedDatabasePool =
    typeof pool.getPoolConfigSnapshot === 'function' && typeof pool.getRuntimeMetrics === 'function';

  // TLS-R2-FB: Production composition root MUST pass a managed createDatabasePool() enforcing TLS-R2.
  // Unmanaged raw mysql2 pools are rejected fail-closed by default and unconditionally forbidden in production.
  if (!isManagedDatabasePool) {
    if (!allowUnmanagedPoolForUnitTests || process.env.NODE_ENV === 'production') {
      const err = new Error(
        'Unmanaged MySQL pool is forbidden; pass a managed createDatabasePool() instance enforcing TLS-R2'
      );
      err.code = 'UNMANAGED_MYSQL_POOL_FORBIDDEN';
      throw err;
    }
  }

  // Centralized non-transactional executor: managed createDatabasePool() ALWAYS goes through acquirePoolConnection()
  // so every query passes TLS-R2 peer & IP SAN verification before any SQL executes.
  const rootExecutor = isManagedDatabasePool
    ? {
        async query(sql, params = []) {
          const lease = await acquirePoolConnection(pool);
          try {
            const res = await lease.querySql(sql, params);
            lease.releaseOnce();
            return res;
          } catch (err) {
            if (!lease.isClosed()) {
              try {
                lease.destroyOnce('MYSQL_REPO_QUERY_ERROR');
              } catch (_) {}
            }
            throw err;
          }
        },
      }
    : pool;

  function makeDao(executor, { inTransaction = false } = {}) {
    const exec = async (sql, params = []) => {
      const [result] = await executor.query(sql, params);
      return result;
    };

    const hydrateOrderBundles = async (orderRows) => {
      if (!Array.isArray(orderRows) || orderRows.length === 0) return [];
      const orders = orderRows.map(mapOrderRow);
      const orderIds = orders.map((o) => o.id);
      const placeholders = buildInPlaceholders(orderIds.length);
      const paymentLockClause = inTransaction ? ' FOR UPDATE' : '';
      const itemRows = await exec(
        `SELECT * FROM order_items WHERE order_id IN (${placeholders}) ORDER BY id ASC`,
        orderIds
      );
      const paymentRows = await exec(
        `SELECT * FROM payments WHERE order_id IN (${placeholders})${paymentLockClause}`,
        orderIds
      );

      const itemsByOrder = new Map();
      for (const ir of itemRows || []) {
        const mapped = mapOrderItemRow(ir);
        if (!itemsByOrder.has(mapped.orderId)) itemsByOrder.set(mapped.orderId, []);
        itemsByOrder.get(mapped.orderId).push(mapped);
      }

      const paymentRowByOrder = new Map();
      for (const pr of paymentRows || []) {
        paymentRowByOrder.set(pr.order_id, pr);
      }

      return orders.map((order) => ({
        order,
        items: itemsByOrder.get(order.id) || [],
        payment: mapPaymentRow(paymentRowByOrder.get(order.id) || null, order, bankQrSimulationEnabled),
      }));
    };

    const dao = {
      // --- Users & Consent ---
      async findUserByEmail(email) {
        const lower = String(email || '').trim().toLowerCase();
        const rows = await exec('SELECT * FROM users WHERE email = ? LIMIT 1', [lower]);
        return Array.isArray(rows) && rows[0] ? mapUserRow(rows[0]) : null;
      },

      async findUserById(id) {
        const rows = await exec('SELECT * FROM users WHERE id = ? LIMIT 1', [id]);
        return Array.isArray(rows) && rows[0] ? mapUserRow(rows[0]) : null;
      },

      async lockUserForUpdate(id) {
        const rows = await exec('SELECT id FROM users WHERE id = ? FOR UPDATE', [id]);
        return Array.isArray(rows) && rows[0] ? rows[0].id : null;
      },

      async createUser({ id = null, email, passwordHash, fullName, phone = null, role = 'CUSTOMER', privacyNoticeAcknowledgedAt = null }) {
        const lower = String(email).trim().toLowerCase();
        const userId = id || crypto.randomUUID();
        const ackAt = toMysqlDatetime3(privacyNoticeAcknowledgedAt || new Date());
        try {
          await exec(
            'INSERT INTO users (id, email, password_hash, full_name, phone, role, privacy_notice_acknowledged_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [userId, lower, passwordHash, String(fullName).trim(), phone || null, role, ackAt]
          );
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const dup = new Error('Email already registered');
            dup.code = 'EMAIL_ALREADY_EXISTS';
            throw dup;
          }
          throw err;
        }
        return dao.findUserById(userId);
      },

      async updateUser(id, patch) {
        const sets = [];
        const params = [];
        const columnMap = {
          fullName: 'full_name',
          phone: 'phone',
          passwordHash: 'password_hash',
          role: 'role',
          failedLoginAttempts: 'failed_login_attempts',
        };
        for (const [jsKey, col] of Object.entries(columnMap)) {
          if (Object.prototype.hasOwnProperty.call(patch, jsKey)) {
            sets.push(`${col} = ?`);
            params.push(patch[jsKey]);
          }
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'privacyNoticeAcknowledgedAt')) {
          sets.push('privacy_notice_acknowledged_at = ?');
          params.push(toMysqlDatetime3(patch.privacyNoticeAcknowledgedAt));
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'lockedUntil')) {
          sets.push('locked_until = ?');
          params.push(toMysqlDatetime3(patch.lockedUntil));
        }
        if (sets.length === 0) return dao.findUserById(id);
        sets.push('updated_at = NOW(3)');
        params.push(id);
        await exec(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, params);
        return dao.findUserById(id);
      },

      async listUsersSafe({ q = null, role = null, limit = 100 } = {}) {
        const maxRows = Math.min(200, Math.max(1, Number.parseInt(String(limit), 10) || 100));
        const where = [];
        const params = [];
        if (role === 'CUSTOMER' || role === 'ADMIN') {
          where.push('role = ?');
          params.push(role);
        }
        if (q && String(q).trim()) {
          const escaped = `%${String(q).trim().replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
          where.push("(full_name LIKE ? ESCAPE '\\\\' OR email LIKE ? ESCAPE '\\\\' OR phone LIKE ? ESCAPE '\\\\')");
          params.push(escaped, escaped, escaped);
        }
        const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const rows = await exec(
          `SELECT id, email, full_name, phone, role, privacy_notice_acknowledged_at, failed_login_attempts, locked_until, created_at, updated_at FROM users ${whereClause} ORDER BY created_at DESC, id ASC LIMIT ?`,
          [...params, maxRows]
        );
        return (rows || []).map(mapUserSafeRow);
      },

      async findUserSafeById(id) {
        const rows = await exec(
          'SELECT id, email, full_name, phone, role, privacy_notice_acknowledged_at, failed_login_attempts, locked_until, created_at, updated_at FROM users WHERE id = ? LIMIT 1',
          [id]
        );
        return Array.isArray(rows) && rows[0] ? mapUserSafeRow(rows[0]) : null;
      },

      async appendConsentLog({ userId, noticeVersion, action, correlationId = null }) {
        const res = await exec(
          'INSERT INTO consent_audit_logs (user_id, notice_version, action, correlation_id) VALUES (?, ?, ?, ?)',
          [userId, noticeVersion, action, correlationId]
        );
        return {
          id: Number(res && res.insertId ? res.insertId : 0),
          userId,
          noticeVersion,
          action,
          correlationId,
          createdAt: formatUtcPlus7Iso(new Date()),
        };
      },

      async listConsentLogsByUser(userId) {
        const rows = await exec(
          'SELECT * FROM consent_audit_logs WHERE user_id = ? ORDER BY id DESC',
          [userId]
        );
        return (rows || []).map((r) => ({
          id: Number(r.id),
          userId: r.user_id,
          noticeVersion: r.notice_version,
          action: r.action,
          correlationId: r.correlation_id || null,
          createdAt: fromMysqlDatetime3(r.created_at),
        }));
      },

      // --- Sessions ---
      async getSession(sessionId) {
        const rows = await exec(
          'SELECT * FROM user_sessions WHERE session_id = ? AND revoked_at IS NULL AND expires_at > NOW(3) LIMIT 1',
          [sessionId]
        );
        return Array.isArray(rows) && rows[0] ? mapSessionRow(rows[0]) : null;
      },

      async saveSession(session) {
        const payloadStr = JSON.stringify(session.payload || {});
        const revokedAt = toMysqlDatetime3(session.revokedAt);
        const expiresAt = toMysqlDatetime3(session.expiresAt);
        await exec(
          'INSERT INTO user_sessions (session_id, user_id, csrf_token, payload_json, revoked_at, expires_at) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), csrf_token = VALUES(csrf_token), payload_json = VALUES(payload_json), revoked_at = VALUES(revoked_at), expires_at = VALUES(expires_at), updated_at = NOW(3)',
          [session.sessionId, session.userId || null, session.csrfToken, payloadStr, revokedAt, expiresAt]
        );
        return { ...session };
      },

      async revokeSession(sessionId) {
        await exec(
          'UPDATE user_sessions SET revoked_at = NOW(3), updated_at = NOW(3) WHERE session_id = ? AND revoked_at IS NULL',
          [sessionId]
        );
      },

      async revokeUserSessions(userId, { exceptSessionId = null } = {}) {
        const res = exceptSessionId
          ? await exec(
              'UPDATE user_sessions SET revoked_at = NOW(3), updated_at = NOW(3) WHERE user_id = ? AND session_id <> ? AND revoked_at IS NULL',
              [userId, exceptSessionId]
            )
          : await exec(
              'UPDATE user_sessions SET revoked_at = NOW(3), updated_at = NOW(3) WHERE user_id = ? AND revoked_at IS NULL',
              [userId]
            );
        return { revokedCount: Number((res && res.affectedRows) || 0) };
      },

      async deleteExpiredSessions(nowIso = formatUtcPlus7Iso(new Date())) {
        const res = await exec(
          'DELETE FROM user_sessions WHERE revoked_at IS NOT NULL OR expires_at <= ?',
          [toMysqlDatetime3(nowIso)]
        );
        return { deletedCount: Number((res && res.affectedRows) || 0) };
      },

      // --- Catalog & Combos ---
      async listCategories() {
        const rows = await exec('SELECT * FROM categories ORDER BY id ASC');
        return (rows || []).map(mapCategoryRow);
      },

      async findCategoryById(id) {
        const rows = await exec('SELECT * FROM categories WHERE id = ? LIMIT 1', [id]);
        return Array.isArray(rows) && rows[0] ? mapCategoryRow(rows[0]) : null;
      },

      async createCategory({ id, slug, name, description }) {
        try {
          await exec(
            'INSERT INTO categories (id, slug, name, description) VALUES (?, ?, ?, ?)',
            [id, String(slug).trim().toLowerCase(), String(name).trim(), String(description).trim()]
          );
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const dup = new Error('Category ID or slug already exists');
            dup.code = 'CATEGORY_DUPLICATE_KEY';
            throw dup;
          }
          throw err;
        }
        return dao.findCategoryById(id);
      },

      async updateCategory(categoryId, { slug, name, description }) {
        let res;
        try {
          res = await exec(
            'UPDATE categories SET slug = ?, name = ?, description = ? WHERE id = ?',
            [String(slug).trim().toLowerCase(), String(name).trim(), String(description).trim(), categoryId]
          );
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const dup = new Error('Category slug already exists');
            dup.code = 'CATEGORY_DUPLICATE_KEY';
            throw dup;
          }
          throw err;
        }
        if (!res || Number(res.affectedRows) === 0) return null;
        return dao.findCategoryById(categoryId);
      },

      async deleteCategory(categoryId) {
        const existing = await dao.findCategoryById(categoryId);
        if (!existing) return null;
        const prodRows = await exec('SELECT COUNT(*) AS cnt FROM products WHERE category_id = ?', [categoryId]);
        const comboRows = await exec('SELECT COUNT(*) AS cnt FROM combos WHERE category_id = ?', [categoryId]);
        const prodCnt = Number((prodRows && prodRows[0] && prodRows[0].cnt) || 0);
        const comboCnt = Number((comboRows && comboRows[0] && comboRows[0].cnt) || 0);
        if (prodCnt > 0 || comboCnt > 0) {
          const err = new Error('Category still referenced by products or combos');
          err.code = 'CATEGORY_IN_USE';
          throw err;
        }
        const res = await exec('DELETE FROM categories WHERE id = ?', [categoryId]);
        if (!res || Number(res.affectedRows) === 0) return null;
        return existing;
      },

      async createProduct(productInput) {
        try {
          await exec(
            'INSERT INTO products (id, sku, category_id, product_type, style, name, slug, description, price_vnd, stock_quantity, length_cm, depth_cm, height_cm, color_hex, material, search_text, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
            [
              productInput.id,
              String(productInput.sku).trim(),
              productInput.categoryId,
              productInput.productType,
              productInput.style,
              String(productInput.name).trim(),
              String(productInput.slug).trim().toLowerCase(),
              String(productInput.description).trim(),
              String(productInput.priceVnd),
              Number(productInput.stockQuantity || 0),
              Number(productInput.lengthCm),
              Number(productInput.depthCm),
              Number(productInput.heightCm),
              String(productInput.colorHex).trim(),
              String(productInput.material).trim(),
              productInput.searchText,
            ]
          );
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const dup = new Error('Product ID, SKU, or slug already exists');
            dup.code = 'PRODUCT_DUPLICATE_KEY';
            throw dup;
          }
          if (err && (err.code === 'ER_NO_REFERENCED_ROW_2' || err.code === 'ER_NO_REFERENCED_ROW')) {
            const fkErr = new Error('Referenced category does not exist');
            fkErr.code = 'CATEGORY_NOT_FOUND';
            throw fkErr;
          }
          throw err;
        }
        return dao.findProductById(productInput.id);
      },

      async updateProduct(productId, patch) {
        let res;
        try {
          res = await exec(
            'UPDATE products SET sku = ?, category_id = ?, product_type = ?, style = ?, name = ?, slug = ?, description = ?, price_vnd = ?, length_cm = ?, depth_cm = ?, height_cm = ?, color_hex = ?, material = ?, search_text = ?, updated_at = NOW(3) WHERE id = ?',
            [
              String(patch.sku).trim(),
              patch.categoryId,
              patch.productType,
              patch.style,
              String(patch.name).trim(),
              String(patch.slug).trim().toLowerCase(),
              String(patch.description).trim(),
              String(patch.priceVnd),
              Number(patch.lengthCm),
              Number(patch.depthCm),
              Number(patch.heightCm),
              String(patch.colorHex).trim(),
              String(patch.material).trim(),
              patch.searchText,
              productId,
            ]
          );
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const dup = new Error('Product SKU or slug already exists');
            dup.code = 'PRODUCT_DUPLICATE_KEY';
            throw dup;
          }
          if (err && (err.code === 'ER_NO_REFERENCED_ROW_2' || err.code === 'ER_NO_REFERENCED_ROW')) {
            const fkErr = new Error('Referenced category does not exist');
            fkErr.code = 'CATEGORY_NOT_FOUND';
            throw fkErr;
          }
          throw err;
        }
        if (!res || Number(res.affectedRows) === 0) return null;
        return dao.findProductById(productId);
      },

      async listProducts({ includeDeleted = false } = {}) {
        const sql = includeDeleted
          ? 'SELECT * FROM products ORDER BY id ASC'
          : 'SELECT * FROM products WHERE is_deleted = 0 ORDER BY id ASC';
        const rows = await exec(sql);
        return (rows || []).map(mapProductRow);
      },

      async queryProductsSql({
        escapedLikePattern = null,
        categoryId = null,
        style = null,
        productType = null,
        escapedMaterialLikePattern = null,
        minLengthCm = null,
        maxLengthCm = null,
        minDepthCm = null,
        maxDepthCm = null,
        minHeightCm = null,
        maxHeightCm = null,
        minPriceVnd = null,
        maxPriceVnd = null,
        inStockOnly = false,
        sort = 'featured',
        page = 1,
        pageSize = 12,
      } = {}) {
        const where = ['is_deleted = 0'];
        const params = [];
        if (escapedLikePattern) {
          where.push("search_text LIKE ? ESCAPE '\\\\'");
          params.push(escapedLikePattern);
        }
        if (categoryId) {
          where.push('category_id = ?');
          params.push(categoryId);
        }
        if (style) {
          where.push('style = ?');
          params.push(style);
        }
        if (productType) {
          where.push('product_type = ?');
          params.push(productType);
        }
        if (escapedMaterialLikePattern) {
          where.push("material LIKE ? ESCAPE '\\\\'");
          params.push(escapedMaterialLikePattern);
        }
        if (minLengthCm !== null && minLengthCm !== undefined) {
          where.push('length_cm >= ?');
          params.push(Number(minLengthCm));
        }
        if (maxLengthCm !== null && maxLengthCm !== undefined) {
          where.push('length_cm <= ?');
          params.push(Number(maxLengthCm));
        }
        if (minDepthCm !== null && minDepthCm !== undefined) {
          where.push('depth_cm >= ?');
          params.push(Number(minDepthCm));
        }
        if (maxDepthCm !== null && maxDepthCm !== undefined) {
          where.push('depth_cm <= ?');
          params.push(Number(maxDepthCm));
        }
        if (minHeightCm !== null && minHeightCm !== undefined) {
          where.push('height_cm >= ?');
          params.push(Number(minHeightCm));
        }
        if (maxHeightCm !== null && maxHeightCm !== undefined) {
          where.push('height_cm <= ?');
          params.push(Number(maxHeightCm));
        }
        if (minPriceVnd !== null && minPriceVnd !== undefined) {
          where.push('price_vnd >= ?');
          params.push(String(minPriceVnd));
        }
        if (maxPriceVnd !== null && maxPriceVnd !== undefined) {
          where.push('price_vnd <= ?');
          params.push(String(maxPriceVnd));
        }
        if (inStockOnly) {
          where.push('stock_quantity > 0');
        }
        const whereClause = where.join(' AND ');
        const countRows = await exec(`SELECT COUNT(*) AS total FROM products WHERE ${whereClause}`, params);
        const totalItems = Number((Array.isArray(countRows) && countRows[0] && countRows[0].total) || 0);
        const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
        const clampedPage = Math.min(Math.max(1, page), totalPages);
        const offset = (clampedPage - 1) * pageSize;

        let orderBy = 'id ASC';
        if (sort === 'price_asc') orderBy = 'price_vnd ASC, id ASC';
        else if (sort === 'price_desc') orderBy = 'price_vnd DESC, id ASC';

        const rows = await exec(
          `SELECT * FROM products WHERE ${whereClause} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
          [...params, Number(pageSize), Number(offset)]
        );
        return {
          items: (rows || []).map(mapProductRow),
          totalItems,
          page: clampedPage,
        };
      },

      async setProductDeleted(productId, isDeleted) {
        const flag = isDeleted ? 1 : 0;
        const res = await exec('UPDATE products SET is_deleted = ?, updated_at = NOW(3) WHERE id = ?', [
          flag,
          productId,
        ]);
        if (!res || Number(res.affectedRows) === 0) {
          return null;
        }
        return dao.findProductById(productId);
      },

      async findProductById(id) {
        const rows = await exec('SELECT * FROM products WHERE id = ? LIMIT 1', [id]);
        return Array.isArray(rows) && rows[0] ? mapProductRow(rows[0]) : null;
      },

      async lockProductsByIdsAsc(productIds) {
        const uniqueSorted = Array.from(new Set(productIds)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        if (uniqueSorted.length === 0) return new Map();
        const rows = await exec(buildLockProductsSql(uniqueSorted.length), uniqueSorted);
        const map = new Map();
        for (const r of rows || []) {
          map.set(r.id, {
            id: r.id,
            sku: r.sku,
            name: r.name,
            priceVnd: String(r.price_vnd),
            stockQuantity: Number(r.stock_quantity),
            isDeleted: Boolean(r.is_deleted),
          });
        }
        return map;
      },

      async deductProductStockConditional(productId, quantity) {
        const res = await exec(MYSQL_SQL_CONTRACTS.DEDUCT_STOCK_CONDITIONAL, [quantity, productId, quantity]);
        const affectedRows = Number((res && res.affectedRows) || 0);
        let stockAfter = null;
        if (affectedRows === 1) {
          const rows = await exec('SELECT stock_quantity FROM products WHERE id = ? LIMIT 1', [productId]);
          if (Array.isArray(rows) && rows[0] && rows[0].stock_quantity !== undefined) {
            stockAfter = Number(rows[0].stock_quantity);
          }
        }
        return { affectedRows, stockAfter };
      },

      async restoreProductStock(productId, quantity) {
        await exec(MYSQL_SQL_CONTRACTS.RESTORE_STOCK, [quantity, productId]);
        const rows = await exec('SELECT stock_quantity FROM products WHERE id = ? LIMIT 1', [productId]);
        if (Array.isArray(rows) && rows[0] && rows[0].stock_quantity !== undefined) {
          return Number(rows[0].stock_quantity);
        }
        return null;
      },

      async adjustProductStock(productId, deltaQuantity) {
        const rows = await exec('SELECT * FROM products WHERE id = ? LIMIT 1 FOR UPDATE', [productId]);
        if (!Array.isArray(rows) || !rows[0]) {
          const err = new Error('Product not found');
          err.code = 'PRODUCT_NOT_FOUND';
          throw err;
        }
        const currentStock = Number(rows[0].stock_quantity);
        const nextStock = currentStock + deltaQuantity;
        if (nextStock < 0) {
          const err = new Error('Resulting stock cannot be negative');
          err.code = 'NEGATIVE_STOCK_FORBIDDEN';
          throw err;
        }
        await exec('UPDATE products SET stock_quantity = ?, updated_at = NOW(3) WHERE id = ?', [nextStock, productId]);
        return dao.findProductById(productId);
      },

      async listCombos() {
        const [comboRows, itemRows] = await Promise.all([
          exec('SELECT * FROM combos ORDER BY id ASC'),
          exec('SELECT combo_id, product_id, quantity FROM combo_items ORDER BY combo_id ASC, product_id ASC'),
        ]);
        const itemsByCombo = new Map();
        for (const it of itemRows || []) {
          if (!itemsByCombo.has(it.combo_id)) itemsByCombo.set(it.combo_id, []);
          itemsByCombo.get(it.combo_id).push({
            productId: it.product_id,
            quantity: Number(it.quantity),
          });
        }
        return (comboRows || []).map((c) => ({
          id: c.id,
          categoryId: c.category_id,
          style: c.style,
          name: c.name,
          description: c.description,
          discountVnd: String(c.discount_vnd),
          isActive: Boolean(c.is_active),
          items: itemsByCombo.get(c.id) || [],
          createdAt: fromMysqlDatetime3(c.created_at),
        }));
      },

      async findComboById(id) {
        const [comboRows, itemRows] = await Promise.all([
          exec('SELECT * FROM combos WHERE id = ? LIMIT 1', [id]),
          exec('SELECT product_id, quantity FROM combo_items WHERE combo_id = ? ORDER BY product_id ASC', [id]),
        ]);
        if (!Array.isArray(comboRows) || !comboRows[0]) return null;
        const c = comboRows[0];
        return {
          id: c.id,
          categoryId: c.category_id,
          style: c.style,
          name: c.name,
          description: c.description,
          discountVnd: String(c.discount_vnd),
          isActive: Boolean(c.is_active),
          items: (itemRows || []).map((it) => ({
            productId: it.product_id,
            quantity: Number(it.quantity),
          })),
          createdAt: fromMysqlDatetime3(c.created_at),
        };
      },

      async createCombo({ id, categoryId, style, name, description, discountVnd, isActive = true, items = [] }) {
        try {
          await exec(
            'INSERT INTO combos (id, category_id, style, name, description, discount_vnd, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [id, categoryId, style, name, description, String(discountVnd || '0'), isActive ? 1 : 0]
          );
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const dup = new Error('Combo ID already exists');
            dup.code = 'COMBO_DUPLICATE_KEY';
            throw dup;
          }
          if (err && err.code === 'ER_NO_REFERENCED_ROW_2') {
            const fk = new Error('Referenced category does not exist');
            fk.code = 'CATEGORY_NOT_FOUND';
            throw fk;
          }
          throw err;
        }
        for (const it of items) {
          try {
            await exec(
              'INSERT INTO combo_items (combo_id, product_id, quantity) VALUES (?, ?, ?)',
              [id, it.productId, Number(it.quantity)]
            );
          } catch (err) {
            if (err && err.code === 'ER_NO_REFERENCED_ROW_2') {
              const fk = new Error(`Referenced product not found: ${it.productId}`);
              fk.code = 'PRODUCT_NOT_FOUND';
              throw fk;
            }
            throw err;
          }
        }
        return dao.findComboById(id);
      },

      async updateCombo(comboId, { categoryId, style, name, description, discountVnd, isActive = true, items = [] }) {
        const existing = await dao.findComboById(comboId);
        if (!existing) return null;
        try {
          await exec(
            'UPDATE combos SET category_id = ?, style = ?, name = ?, description = ?, discount_vnd = ?, is_active = ? WHERE id = ?',
            [categoryId, style, name, description, String(discountVnd || '0'), isActive ? 1 : 0, comboId]
          );
        } catch (err) {
          if (err && err.code === 'ER_NO_REFERENCED_ROW_2') {
            const fk = new Error('Referenced category does not exist');
            fk.code = 'CATEGORY_NOT_FOUND';
            throw fk;
          }
          throw err;
        }
        await exec('DELETE FROM combo_items WHERE combo_id = ?', [comboId]);
        for (const it of items) {
          try {
            await exec(
              'INSERT INTO combo_items (combo_id, product_id, quantity) VALUES (?, ?, ?)',
              [comboId, it.productId, Number(it.quantity)]
            );
          } catch (err) {
            if (err && err.code === 'ER_NO_REFERENCED_ROW_2') {
              const fk = new Error(`Referenced product not found: ${it.productId}`);
              fk.code = 'PRODUCT_NOT_FOUND';
              throw fk;
            }
            throw err;
          }
        }
        return dao.findComboById(comboId);
      },

      async deleteCombo(comboId) {
        const existing = await dao.findComboById(comboId);
        if (!existing) return null;
        await exec('DELETE FROM combo_items WHERE combo_id = ?', [comboId]);
        await exec('DELETE FROM combos WHERE id = ?', [comboId]);
        return existing;
      },

      async searchProductsByEscapedLike(escapedPattern, limit = 20, offset = 0) {
        const rows = await exec(MYSQL_SQL_CONTRACTS.SEARCH_PRODUCTS_LIKE, [
          escapedPattern,
          Number(limit),
          Number(offset),
        ]);
        return Array.isArray(rows) ? rows.map((r) => (r && r.price_vnd !== undefined ? mapProductRow(r) : r)) : rows;
      },

      // --- Carts ---
      async listCartItemsByUser(userId) {
        const rows = await exec(
          'SELECT * FROM cart_items WHERE user_id = ? ORDER BY created_at ASC, id ASC',
          [userId]
        );
        return (rows || []).map(mapCartItemRow);
      },

      async upsertRetailCartItem({ userId, productId, quantity }) {
        const existing = await exec(
          'SELECT * FROM cart_items WHERE user_id = ? AND product_id = ? AND combo_instance_id IS NULL LIMIT 1 FOR UPDATE',
          [userId, productId]
        );
        if (Array.isArray(existing) && existing[0]) {
          await exec('UPDATE cart_items SET quantity = ?, updated_at = NOW(3) WHERE id = ?', [
            quantity,
            existing[0].id,
          ]);
          return dao.findCartItemById(existing[0].id);
        }
        const id = crypto.randomUUID();
        await exec(
          'INSERT INTO cart_items (id, user_id, product_id, quantity, combo_id, combo_instance_id) VALUES (?, ?, ?, ?, NULL, NULL)',
          [id, userId, productId, quantity]
        );
        return dao.findCartItemById(id);
      },

      async insertComboCartItems({ userId, comboId, comboInstanceId, items }) {
        const insertedIds = [];
        for (const line of items) {
          const id = crypto.randomUUID();
          await exec(
            'INSERT INTO cart_items (id, user_id, product_id, quantity, combo_id, combo_instance_id) VALUES (?, ?, ?, ?, ?, ?)',
            [id, userId, line.productId, line.quantity, comboId, comboInstanceId]
          );
          insertedIds.push(id);
        }
        const result = [];
        for (const id of insertedIds) {
          const item = await dao.findCartItemById(id);
          if (item) result.push(item);
        }
        return result;
      },

      async findCartItemById(id) {
        const rows = await exec('SELECT * FROM cart_items WHERE id = ? LIMIT 1', [id]);
        return Array.isArray(rows) && rows[0] ? mapCartItemRow(rows[0]) : null;
      },

      async deleteCartItemById(id) {
        const res = await exec('DELETE FROM cart_items WHERE id = ?', [id]);
        return Number((res && res.affectedRows) || 0) > 0;
      },

      async deleteCartItemsByComboInstance(userId, comboInstanceId) {
        const res = await exec('DELETE FROM cart_items WHERE user_id = ? AND combo_instance_id = ?', [
          userId,
          comboInstanceId,
        ]);
        return Number((res && res.affectedRows) || 0);
      },

      async clearUserCart(userId) {
        await exec('DELETE FROM cart_items WHERE user_id = ?', [userId]);
      },

      async listGuestCartItems(guestSessionId) {
        const session = await dao.getSession(guestSessionId);
        if (!session || !session.payload || !Array.isArray(session.payload.guestCartItems)) return [];
        return session.payload.guestCartItems;
      },

      async saveGuestCartItems(guestSessionId, items) {
        const session = await dao.getSession(guestSessionId);
        if (!session) return;
        session.payload = { ...(session.payload || {}), guestCartItems: items };
        await dao.saveSession(session);
      },

      async clearGuestCart(guestSessionId) {
        const session = await dao.getSession(guestSessionId);
        if (!session) return;
        const nextPayload = { ...(session.payload || {}) };
        delete nextPayload.guestCartItems;
        session.payload = nextPayload;
        await dao.saveSession(session);
      },

      // --- Idempotency, Orders, Payments & Webhooks ---
      async findIdempotencyKey(userId, idempotencyKey) {
        // Plain SELECT (no FOR UPDATE) avoids InnoDB supremum gap-lock deadlocks across different users;
        // same-user burst serialization is enforced by lockUserForUpdate(userId) on the existing PK row first.
        const rows = await exec(
          'SELECT * FROM idempotency_keys WHERE user_id = ? AND idempotency_key = ? LIMIT 1',
          [userId, idempotencyKey]
        );
        if (!Array.isArray(rows) || !rows[0]) return null;
        const r = rows[0];
        return {
          userId: r.user_id,
          idempotencyKey: r.idempotency_key,
          requestHash: r.request_hash,
          orderId: r.order_id || null,
          status: r.status,
          createdAt: fromMysqlDatetime3(r.created_at),
        };
      },

      async createIdempotencyKey({ userId, idempotencyKey, requestHash, orderId, status = 'COMPLETED' }) {
        try {
          await exec(MYSQL_SQL_CONTRACTS.INSERT_IDEMPOTENCY_KEY, [
            userId,
            idempotencyKey,
            requestHash,
            orderId,
            status,
          ]);
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const dup = new Error('Duplicate idempotency key');
            dup.code = 'IDEMPOTENCY_KEY_EXISTS';
            throw dup;
          }
          throw err;
        }
      },

      async createOrderWithItemsAndPayment({ order, items, payment }) {
        if (extrasSqlPersistence) {
          await exec(
            'INSERT INTO orders (id, order_code, user_id, status, payment_method, subtotal_amount_vnd, discount_amount_vnd, coupon_code, coupon_discount_vnd, shipping_fee_vnd, shipping_zone, final_amount_vnd, shipping_recipient_name, shipping_phone, shipping_address, shipping_province, tracking_code, cancellation_reason, reconciliation_status, is_late_payment, stock_restored_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
              order.id,
              order.orderCode,
              order.userId,
              order.status,
              order.paymentMethod,
              String(order.subtotalAmountVnd),
              String(order.discountAmountVnd),
              order.couponCode || null,
              String(order.couponDiscountVnd || '0'),
              String(order.shippingFeeVnd || '0'),
              order.shippingZone || null,
              String(order.finalAmountVnd),
              order.shippingRecipientName,
              order.shippingPhone,
              order.shippingAddress,
              order.shippingProvince,
              order.trackingCode || null,
              order.cancellationReason || null,
              order.reconciliationStatus || 'NONE',
              order.isLatePayment ? 1 : 0,
              toMysqlDatetime3(order.stockRestoredAt),
              toMysqlDatetime3(order.expiresAt),
            ]
          );
        } else {
          await exec(
            'INSERT INTO orders (id, order_code, user_id, status, payment_method, subtotal_amount_vnd, discount_amount_vnd, final_amount_vnd, shipping_recipient_name, shipping_phone, shipping_address, shipping_province, tracking_code, cancellation_reason, reconciliation_status, is_late_payment, stock_restored_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
              order.id,
              order.orderCode,
              order.userId,
              order.status,
              order.paymentMethod,
              String(order.subtotalAmountVnd),
              String(order.discountAmountVnd),
              String(order.finalAmountVnd),
              order.shippingRecipientName,
              order.shippingPhone,
              order.shippingAddress,
              order.shippingProvince,
              order.trackingCode || null,
              order.cancellationReason || null,
              order.reconciliationStatus || 'NONE',
              order.isLatePayment ? 1 : 0,
              toMysqlDatetime3(order.stockRestoredAt),
              toMysqlDatetime3(order.expiresAt),
            ]
          );
        }

        for (const it of items) {
          await exec(
            'INSERT INTO order_items (id, order_id, product_id, product_name_snapshot, combo_id, combo_instance_id, quantity, unit_price_snapshot_vnd, discount_allocated_vnd, final_line_total_vnd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
              it.id,
              order.id,
              it.productId,
              it.productNameSnapshot,
              it.comboId || null,
              it.comboInstanceId || null,
              it.quantity,
              String(it.unitPriceSnapshotVnd),
              String(it.discountAllocatedVnd),
              String(it.finalLineTotalVnd),
            ]
          );
        }

        const needsMig004Columns =
          payment.method === 'BANK_TRANSFER_QR' ||
          Boolean(payment.paymentReference) ||
          payment.providerMode === 'PAYOS_LIVE' ||
          Boolean(payment.paymentLinkId) ||
          (payment.payosOrderCode !== null && payment.payosOrderCode !== undefined) ||
          Boolean(payment.checkoutUrl);

        if (needsMig004Columns) {
          // Requires migration 004 applied on target DB (zero impact on legacy COD/PAYOS simulated 20-table schema)
          await exec(
            'INSERT INTO payments (id, order_id, method, provider_mode, status, amount_vnd, refund_amount_vnd, transaction_id, refund_transaction_id, payment_reference, payment_link_id, payos_order_code, checkout_url, qr_code, bank_bin, beneficiary_account_masked, reconciliation_source, provider_sequence, provider_event_at, paid_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
              payment.id,
              order.id,
              payment.method,
              payment.providerMode,
              payment.status,
              String(payment.amountVnd),
              payment.refundAmountVnd !== null && payment.refundAmountVnd !== undefined ? String(payment.refundAmountVnd) : null,
              payment.transactionId || null,
              payment.refundTransactionId || null,
              payment.paymentReference || null,
              payment.paymentLinkId || null,
              payment.payosOrderCode !== null && payment.payosOrderCode !== undefined ? String(payment.payosOrderCode) : null,
              payment.checkoutUrl || null,
              payment.qrCode || payment.qrPayload || null,
              payment.bankBin || null,
              payment.beneficiaryAccountMasked || null,
              payment.reconciliationSource || 'NONE',
              Number(payment.providerSequence || 0),
              toMysqlDatetime3(payment.providerEventAt),
              toMysqlDatetime3(payment.paidAt),
              toMysqlDatetime3(payment.expiresAt),
            ]
          );
        } else {
          await exec(
            'INSERT INTO payments (id, order_id, method, provider_mode, status, amount_vnd, refund_amount_vnd, transaction_id, refund_transaction_id, provider_sequence, provider_event_at, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
              payment.id,
              order.id,
              payment.method,
              payment.providerMode,
              payment.status,
              String(payment.amountVnd),
              payment.refundAmountVnd !== null && payment.refundAmountVnd !== undefined ? String(payment.refundAmountVnd) : null,
              payment.transactionId || null,
              payment.refundTransactionId || null,
              Number(payment.providerSequence || 0),
              toMysqlDatetime3(payment.providerEventAt),
              toMysqlDatetime3(payment.paidAt),
            ]
          );
        }

        return dao.findOrderById(order.id);
      },

      async findOrderById(orderId) {
        const sql = inTransaction
          ? 'SELECT * FROM orders WHERE id = ? LIMIT 1 FOR UPDATE'
          : 'SELECT * FROM orders WHERE id = ? LIMIT 1';
        const rows = await exec(sql, [orderId]);
        if (!Array.isArray(rows) || !rows[0]) return null;
        const bundles = await hydrateOrderBundles(rows);
        return bundles[0] || null;
      },

      async findOrderByOrderCode(orderCode) {
        const sql = inTransaction
          ? 'SELECT * FROM orders WHERE order_code = ? LIMIT 1 FOR UPDATE'
          : 'SELECT * FROM orders WHERE order_code = ? LIMIT 1';
        const rows = await exec(sql, [String(orderCode || '').trim()]);
        if (!Array.isArray(rows) || !rows[0]) return null;
        const bundles = await hydrateOrderBundles(rows);
        return bundles[0] || null;
      },

      async listOrdersByUser(userId) {
        const rows = await exec('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC, id DESC', [userId]);
        return hydrateOrderBundles(rows);
      },

      async listAllOrders() {
        const rows = await exec('SELECT * FROM orders ORDER BY created_at DESC, id DESC');
        return hydrateOrderBundles(rows);
      },

      async updateOrder(orderId, patch) {
        const sets = [];
        const params = [];
        const directCols = {
          status: 'status',
          trackingCode: 'tracking_code',
          cancellationReason: 'cancellation_reason',
          reconciliationStatus: 'reconciliation_status',
        };
        for (const [jsKey, col] of Object.entries(directCols)) {
          if (Object.prototype.hasOwnProperty.call(patch, jsKey)) {
            sets.push(`${col} = ?`);
            params.push(patch[jsKey]);
          }
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'isLatePayment')) {
          sets.push('is_late_payment = ?');
          params.push(patch.isLatePayment ? 1 : 0);
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'stockRestoredAt')) {
          sets.push('stock_restored_at = ?');
          params.push(toMysqlDatetime3(patch.stockRestoredAt));
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'expiresAt')) {
          sets.push('expires_at = ?');
          params.push(toMysqlDatetime3(patch.expiresAt));
        }
        if (sets.length === 0) {
          const b = await dao.findOrderById(orderId);
          return b ? b.order : null;
        }
        sets.push('updated_at = NOW(3)');
        params.push(orderId);
        await exec(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`, params);
        const rows = await exec('SELECT * FROM orders WHERE id = ? LIMIT 1', [orderId]);
        return Array.isArray(rows) && rows[0] ? mapOrderRow(rows[0]) : null;
      },

      async markOrderStockRestoredConditional(orderId) {
        const res = await exec(MYSQL_SQL_CONTRACTS.MARK_ORDER_STOCK_RESTORED_CONDITIONAL, [orderId]);
        return { affectedRows: Number((res && res.affectedRows) || 0) };
      },

      async findPaymentByTransactionId(transactionId) {
        const clean = String(transactionId || '').trim();
        if (!clean) return null;
        const rows = await exec('SELECT * FROM payments WHERE transaction_id = ? LIMIT 1', [clean]);
        return Array.isArray(rows) && rows[0] ? mapPaymentRow(rows[0], null, bankQrSimulationEnabled) : null;
      },

      async updatePaymentByOrderId(orderId, patch) {
        const sets = [];
        const params = [];
        const directCols = {
          status: 'status',
          transactionId: 'transaction_id',
          refundTransactionId: 'refund_transaction_id',
          paymentLinkId: 'payment_link_id',
          payosOrderCode: 'payos_order_code',
          checkoutUrl: 'checkout_url',
          qrCode: 'qr_code',
          reconciliationSource: 'reconciliation_source',
          providerSequence: 'provider_sequence',
        };
        for (const [jsKey, col] of Object.entries(directCols)) {
          if (Object.prototype.hasOwnProperty.call(patch, jsKey)) {
            sets.push(`${col} = ?`);
            params.push(patch[jsKey]);
          }
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'refundAmountVnd')) {
          sets.push('refund_amount_vnd = ?');
          params.push(patch.refundAmountVnd !== null && patch.refundAmountVnd !== undefined ? String(patch.refundAmountVnd) : null);
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'providerEventAt')) {
          sets.push('provider_event_at = ?');
          params.push(toMysqlDatetime3(patch.providerEventAt));
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'paidAt')) {
          sets.push('paid_at = ?');
          params.push(toMysqlDatetime3(patch.paidAt));
        }
        if (sets.length === 0) {
          const rows = await exec('SELECT * FROM payments WHERE order_id = ? LIMIT 1', [orderId]);
          return Array.isArray(rows) && rows[0] ? mapPaymentRow(rows[0], null, bankQrSimulationEnabled) : null;
        }
        sets.push('updated_at = NOW(3)');
        params.push(orderId);
        try {
          await exec(`UPDATE payments SET ${sets.join(', ')} WHERE order_id = ?`, params);
        } catch (err) {
          if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
            const dup = new Error('Duplicate payment transaction_id');
            dup.code = 'DUPLICATE_PROVIDER_EVIDENCE_REF';
            dup.statusCode = 409;
            dup.mysqlErrno = err.errno;
            throw dup;
          }
          throw err;
        }
        const rows = await exec('SELECT * FROM payments WHERE order_id = ? LIMIT 1', [orderId]);
        return Array.isArray(rows) && rows[0] ? mapPaymentRow(rows[0], null, bankQrSimulationEnabled) : null;
      },

      async findWebhookEventById(webhookEventId) {
        const rows = await exec('SELECT * FROM payment_webhook_events WHERE webhook_event_id = ? LIMIT 1', [
          webhookEventId,
        ]);
        return Array.isArray(rows) && rows[0] ? mapWebhookRow(rows[0]) : null;
      },

      async recordWebhookEvent(ev) {
        try {
          await exec(MYSQL_SQL_CONTRACTS.INSERT_WEBHOOK_EVENT, [
            ev.webhookEventId,
            ev.paymentTransactionId,
            ev.orderId,
            ev.eventType,
            ev.providerSequence,
            toMysqlDatetime3(ev.providerEventAt),
            String(ev.amountVnd),
            ev.outcome,
            ev.payloadHash,
          ]);
          const record = await dao.findWebhookEventById(ev.webhookEventId);
          return { inserted: true, record };
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const existing = await dao.findWebhookEventById(ev.webhookEventId);
            return { inserted: false, existing };
          }
          throw err;
        }
      },

      async listWebhookEvents({ outcome = null } = {}) {
        const rows = outcome
          ? await exec(
              'SELECT * FROM payment_webhook_events WHERE outcome = ? ORDER BY received_at DESC, webhook_event_id DESC',
              [outcome]
            )
          : await exec('SELECT * FROM payment_webhook_events ORDER BY received_at DESC, webhook_event_id DESC');
        return (rows || []).map(mapWebhookRow);
      },

      // --- Bank Transfer QR & Unified Payment Verification Engine Contract (Draft Migration 004 — NOT applied yet) ---
      async findBankNotificationBySourceEventId(sourceEventId) {
        const rows = await exec(
          'SELECT * FROM bank_payment_notifications WHERE source_event_id = ? LIMIT 1',
          [String(sourceEventId || '')]
        );
        if (!Array.isArray(rows) || !rows[0]) return null;
        const r = rows[0];
        return {
          sourceEventId: r.source_event_id,
          source: r.source,
          bankTransactionId: r.bank_transaction_id || null,
          direction: r.direction,
          amountVnd: r.amount_vnd !== null && r.amount_vnd !== undefined ? String(r.amount_vnd) : null,
          paymentReference: r.payment_reference || null,
          recipientAccountHash: r.recipient_account_hash || null,
          senderTrusted: Boolean(r.sender_trusted),
          payloadHash: r.payload_hash,
          outcome: r.outcome,
          orderId: r.order_id || null,
          occurredAtIso: fromMysqlDatetime3(r.occurred_at),
          receivedAt: fromMysqlDatetime3(r.received_at),
        };
      },

      async findAppliedBankTransactionById(bankTransactionId) {
        const clean = String(bankTransactionId || '').trim().toUpperCase();
        if (!clean) return null;
        const lockClause = inTransaction ? ' FOR UPDATE' : '';
        const rows = await exec(
          `SELECT * FROM bank_payment_notifications WHERE bank_transaction_id = ? AND outcome = 'APPLIED' LIMIT 1${lockClause}`,
          [clean]
        );
        if (!Array.isArray(rows) || !rows[0]) return null;
        return {
          sourceEventId: rows[0].source_event_id,
          source: rows[0].source,
          bankTransactionId: rows[0].bank_transaction_id,
          orderId: rows[0].order_id || null,
          outcome: rows[0].outcome,
        };
      },

      async findPaymentIntentByReference(paymentReference) {
        const clean = String(paymentReference || '').trim().toUpperCase();
        if (!clean) return null;
        // Canonical lock order: ALWAYS lock `orders` FIRST, then `payments` SECOND
        // to match transitionOrder() (cancel/refund) and eliminate AB/BA deadlocks.
        const refLookup = await exec(
          'SELECT order_id FROM payments WHERE payment_reference = ? LIMIT 1',
          [clean]
        );
        if (!Array.isArray(refLookup) || !refLookup[0]) return null;
        const orderId = refLookup[0].order_id;
        const bundle = await dao.findOrderById(orderId);
        if (!bundle) return null;
        const lockClause = inTransaction ? ' FOR UPDATE' : '';
        const pRows = await exec(
          `SELECT * FROM payments WHERE order_id = ? LIMIT 1${lockClause}`,
          [orderId]
        );
        if (
          !Array.isArray(pRows) ||
          !pRows[0] ||
          !pRows[0].payment_reference ||
          String(pRows[0].payment_reference).trim().toUpperCase() !== clean
        ) {
          return null;
        }
        return {
          order: bundle.order,
          payment: mapPaymentRow(pRows[0], bundle.order, bankQrSimulationEnabled),
        };
      },

      async recordBankNotification(n) {
        try {
          await exec(
            'INSERT INTO bank_payment_notifications (source_event_id, source, bank_transaction_id, direction, amount_vnd, payment_reference, recipient_account_hash, sender_trusted, payload_hash, outcome, order_id, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
              String(n.sourceEventId),
              n.source,
              n.bankTransactionId ? String(n.bankTransactionId).trim().toUpperCase() : null,
              n.direction || 'UNKNOWN',
              n.amountVnd !== null && n.amountVnd !== undefined ? String(n.amountVnd) : null,
              n.paymentReference ? String(n.paymentReference).trim().toUpperCase() : null,
              n.recipientAccountHash || null,
              n.senderTrusted ? 1 : 0,
              n.payloadHash || '',
              n.outcome,
              n.orderId || null,
              toMysqlDatetime3(n.occurredAtIso),
            ]
          );
          return { inserted: true };
        } catch (err) {
          if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
            const existing = await dao.findBankNotificationBySourceEventId(n.sourceEventId);
            return { inserted: false, existing };
          }
          throw err;
        }
      },

      async listBankNotifications({ outcome = null } = {}) {
        const rows = outcome
          ? await exec('SELECT * FROM bank_payment_notifications WHERE outcome = ? ORDER BY received_at DESC LIMIT 100', [outcome])
          : await exec('SELECT * FROM bank_payment_notifications ORDER BY received_at DESC LIMIT 100');
        return (rows || []).map((r) => ({
          sourceEventId: r.source_event_id,
          source: r.source,
          bankTransactionId: r.bank_transaction_id || null,
          direction: r.direction,
          amountVnd: r.amount_vnd !== null && r.amount_vnd !== undefined ? String(r.amount_vnd) : null,
          paymentReference: r.payment_reference || null,
          outcome: r.outcome,
          orderId: r.order_id || null,
          receivedAt: fromMysqlDatetime3(r.received_at),
        }));
      },

      async markOrderManualReview(orderId, reconciliationStatus = 'MANUAL_REVIEW') {
        await exec(
          'UPDATE orders SET reconciliation_status = ?, updated_at = NOW(3) WHERE id = ?',
          [reconciliationStatus, orderId]
        );
        const rows = await exec('SELECT * FROM orders WHERE id = ? LIMIT 1', [orderId]);
        return Array.isArray(rows) && rows[0] ? mapOrderRow(rows[0]) : null;
      },

      async applyBankTransferPayment({ orderId, paymentId, bankTransactionId, reconciliationSource, occurredAtIso, trackingCode = null }) {
        const cleanTx = String(bankTransactionId || '').trim().toUpperCase();
        // Update `payments` FIRST (holds UNIQUE transaction_id index) so a duplicate tx error
        // NEVER leaves `orders.status='PAID'` paired with `payments.status='PENDING'`.
        try {
          const payRes = await exec(
            "UPDATE payments SET status = 'PAID', transaction_id = ?, reconciliation_source = ?, provider_sequence = provider_sequence + 1, provider_event_at = ?, paid_at = ?, updated_at = NOW(3) WHERE id = ? AND order_id = ? AND status = 'PENDING'",
            [
              cleanTx,
              reconciliationSource,
              toMysqlDatetime3(occurredAtIso),
              toMysqlDatetime3(occurredAtIso),
              paymentId,
              orderId,
            ]
          );
          if (Number((payRes && payRes.affectedRows) || 0) !== 1) {
            const conflict = new Error('Payment intent is no longer PENDING for bank transfer settlement');
            conflict.code = 'CONCURRENT_PAYMENT_CONFLICT';
            conflict.statusCode = 409;
            throw conflict;
          }
        } catch (err) {
          if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
            const dup = new Error('Duplicate bank transaction_id');
            dup.code = 'DUPLICATE_PROVIDER_EVIDENCE_REF';
            dup.statusCode = 409;
            throw dup;
          }
          throw err;
        }
        const orderRes = await exec(
          "UPDATE orders SET status = 'PAID', reconciliation_status = 'AUTO_MATCHED', tracking_code = COALESCE(NULLIF(tracking_code, ''), ?), updated_at = NOW(3) WHERE id = ? AND status = 'PENDING'",
          [trackingCode ? String(trackingCode).trim().slice(0, 80) : null, orderId]
        );
        if (Number((orderRes && orderRes.affectedRows) || 0) !== 1) {
          const conflict = new Error('Order is no longer PENDING for bank transfer settlement');
          conflict.code = 'CONCURRENT_PAYMENT_CONFLICT';
          conflict.statusCode = 409;
          throw conflict;
        }
        return dao.findOrderById(orderId);
      },

      async appendAuditEvent({ action, entityType, entityId, actorRole = 'SYSTEM', actorUserId = null, correlationId = null, metadata = {} }) {
        return dao.appendAuditLog({ actorUserId, actorRole, action, entityType, entityId, correlationId, metadata });
      },

      async enqueueOutboxEvent({ eventType, aggregateType = 'ORDER', aggregateId, idempotencyKey, payload = {} }) {
        return dao.insertOutboxEvent({ aggregateType, aggregateId, eventType, idempotencyKey, payload });
      },

      // --- Inventory & Audit Ledgers ---
      async appendInventoryLog({ productId, orderId = null, actorUserId = null, deltaQuantity, stockAfter, reason, note = null }) {
        const res = await exec(
          'INSERT INTO inventory_logs (product_id, order_id, actor_user_id, delta_quantity, stock_after, reason, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [productId, orderId, actorUserId, deltaQuantity, stockAfter, reason, note]
        );
        return {
          id: Number(res && res.insertId ? res.insertId : 0),
          productId,
          orderId,
          actorUserId,
          deltaQuantity,
          stockAfter,
          reason,
          note,
          createdAt: formatUtcPlus7Iso(new Date()),
        };
      },

      async listInventoryLogs({ limit = 100 } = {}) {
        const safeLimit = Math.min(500, Math.max(1, Number.parseInt(String(limit), 10) || 100));
        const rows = await exec('SELECT * FROM inventory_logs ORDER BY id DESC LIMIT ?', [safeLimit]);
        return (rows || []).map(mapInventoryLogRow);
      },

      async appendAuditLog({ actorUserId = null, actorRole = 'SYSTEM', action, entityType, entityId, correlationId = null, metadata = {} }) {
        const res = await exec(
          'INSERT INTO audit_logs (actor_user_id, actor_role, action, entity_type, entity_id, correlation_id, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [actorUserId, actorRole, action, entityType, entityId, correlationId, JSON.stringify(metadata || {})]
        );
        return {
          id: Number(res && res.insertId ? res.insertId : 0),
          actorUserId,
          actorRole,
          action,
          entityType,
          entityId,
          correlationId,
          metadata,
          createdAt: formatUtcPlus7Iso(new Date()),
        };
      },

      async listAuditLogs({ limit = 100 } = {}) {
        const safeLimit = Math.min(500, Math.max(1, Number.parseInt(String(limit), 10) || 100));
        const rows = await exec('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?', [safeLimit]);
        return (rows || []).map(mapAuditLogRow);
      },

      async listAuditLogsFiltered({ action = null, actions = null, actorRole = null, entityType = null, entityId = null, limit = 100 } = {}) {
        const safeLimit = Math.min(500, Math.max(1, Number.parseInt(String(limit), 10) || 100));
        const where = [];
        const params = [];
        const actionList = Array.isArray(actions)
          ? Array.from(new Set(actions.map((a) => String(a || '').trim()).filter(Boolean)))
          : [];
        if (actionList.length > 0) {
          where.push(`action IN (${buildInPlaceholders(actionList.length)})`);
          params.push(...actionList);
        } else if (action) {
          where.push('action = ?');
          params.push(String(action));
        }
        if (actorRole) {
          where.push('actor_role = ?');
          params.push(String(actorRole));
        }
        if (entityType) {
          where.push('entity_type = ?');
          params.push(String(entityType));
        }
        if (entityId) {
          where.push('entity_id = ?');
          params.push(String(entityId));
        }
        const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
        const rows = await exec(
          `SELECT * FROM audit_logs ${whereClause} ORDER BY id DESC LIMIT ?`,
          [...params, safeLimit]
        );
        return (rows || []).map(mapAuditLogRow);
      },

      // --- Preview Studio Drafts & Uploaded Rooms ---
      async listRoomDraftsByUser(userId) {
        const rows = await exec('SELECT * FROM room_drafts WHERE user_id = ? ORDER BY updated_at DESC, id DESC', [
          userId,
        ]);
        return (rows || []).map(mapRoomDraftRow);
      },

      async findRoomDraftById(id) {
        const rows = await exec('SELECT * FROM room_drafts WHERE id = ? LIMIT 1', [id]);
        return Array.isArray(rows) && rows[0] ? mapRoomDraftRow(rows[0]) : null;
      },

      async saveRoomDraft({ id = null, userId, name, roomPresetId, roomWidthCm, draftJson }) {
        const draftId = id || crypto.randomUUID();
        await exec(
          'INSERT INTO room_drafts (id, user_id, name, room_preset_id, room_width_cm, draft_json) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), room_preset_id = VALUES(room_preset_id), room_width_cm = VALUES(room_width_cm), draft_json = VALUES(draft_json), updated_at = NOW(3)',
          [draftId, userId, String(name).trim(), roomPresetId, Number(roomWidthCm), JSON.stringify(draftJson)]
        );
        return dao.findRoomDraftById(draftId);
      },

      async deleteRoomDraft(id) {
        const res = await exec('DELETE FROM room_drafts WHERE id = ?', [id]);
        return Number((res && res.affectedRows) || 0) > 0;
      },

      async createUploadedRoomRecord(rec) {
        assertUploadedRoomXor(rec && rec.userId, rec && rec.guestToken);
        const id = rec.id || crypto.randomUUID();
        try {
          await exec(
            'INSERT INTO uploaded_rooms (id, user_id, guest_token, storage_key, detected_mime, byte_length, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [
              id,
              rec.userId || null,
              rec.guestToken || null,
              rec.storageKey,
              rec.detectedMime,
              Number(rec.byteLength),
              toMysqlDatetime3(rec.expiresAt),
            ]
          );
        } catch (err) {
          if (err && (err.errno === 1644 || err.sqlState === '45000')) {
            const xorErr = new Error(err.sqlMessage || err.message || 'uploaded_rooms XOR violation');
            xorErr.code = 'SINGLE_PRINCIPAL_VIOLATION';
            xorErr.mysqlErrno = err.errno;
            xorErr.sqlState = err.sqlState;
            throw xorErr;
          }
          throw err;
        }
        const rows = await exec('SELECT * FROM uploaded_rooms WHERE id = ? LIMIT 1', [id]);
        return Array.isArray(rows) && rows[0] ? mapUploadedRoomRow(rows[0]) : null;
      },

      async updateUploadedRoomPrincipals(id, { userId = null, guestToken = null }) {
        assertUploadedRoomXor(userId, guestToken);
        try {
          await exec('UPDATE uploaded_rooms SET user_id = ?, guest_token = ? WHERE id = ?', [
            userId,
            guestToken,
            id,
          ]);
        } catch (err) {
          if (err && (err.errno === 1644 || err.sqlState === '45000')) {
            const xorErr = new Error(err.sqlMessage || err.message || 'uploaded_rooms XOR violation');
            xorErr.code = 'SINGLE_PRINCIPAL_VIOLATION';
            xorErr.mysqlErrno = err.errno;
            xorErr.sqlState = err.sqlState;
            throw xorErr;
          }
          throw err;
        }
        const rows = await exec('SELECT * FROM uploaded_rooms WHERE id = ? LIMIT 1', [id]);
        return Array.isArray(rows) && rows[0] ? mapUploadedRoomRow(rows[0]) : null;
      },

      async findUploadedRoomById(id) {
        const rows = await exec('SELECT * FROM uploaded_rooms WHERE id = ? LIMIT 1', [id]);
        return Array.isArray(rows) && rows[0] ? mapUploadedRoomRow(rows[0]) : null;
      },

      async listUploadedRoomsByUser(userId) {
        const rows = await exec(
          'SELECT * FROM uploaded_rooms WHERE user_id = ? ORDER BY created_at DESC',
          [userId]
        );
        return (rows || []).map(mapUploadedRoomRow);
      },

      async deleteUploadedRoomById(id) {
        const existing = await dao.findUploadedRoomById(id);
        if (!existing) return null;
        await exec('DELETE FROM uploaded_rooms WHERE id = ?', [id]);
        return existing;
      },

      async listExpiredUploadedRooms(nowIso = formatUtcPlus7Iso(new Date())) {
        const cutoff = toMysqlDatetime3(nowIso);
        const rows = await exec('SELECT id, storage_key, expires_at FROM uploaded_rooms WHERE expires_at <= ? ORDER BY expires_at ASC', [cutoff]);
        return (rows || []).map((r) => ({
          id: r.id,
          storageKey: r.storage_key,
          expiresAt: fromMysqlDatetime3(r.expires_at),
        }));
      },

      async purgeExpiredUploadedRooms(nowIso = formatUtcPlus7Iso(new Date())) {
        const expiredRows = await dao.listExpiredUploadedRooms(nowIso);
        const keys = expiredRows.map((r) => r.storageKey).filter(Boolean);
        let purgedCount = 0;
        if (expiredRows.length > 0) {
          const ids = expiredRows.map((r) => r.id);
          const placeholders = buildInPlaceholders(ids.length);
          const res = await exec(`DELETE FROM uploaded_rooms WHERE id IN (${placeholders})`, ids);
          purgedCount = Number((res && res.affectedRows) || 0);
        }
        return { purgedCount, purgedStorageKeys: keys };
      },

      async withWorkerAdvisoryLock(lockName, workFn) {
        const dbNs = dbConfig && dbConfig.database ? String(dbConfig.database).slice(0, 24) : 'default';
        const safeLock = `hds_w:${dbNs}:${String(lockName).slice(0, 30)}`.slice(0, 64);
        if (!isManagedDatabasePool) {
          const result = await workFn();
          return { acquired: true, result };
        }
        const lockTimeoutSec = dbConfig && dbConfig.dialect === 'tidb' ? 1 : 0;
        const lease = await acquirePoolConnection(pool);
        let lockAcquired = false;
        try {
          const [rows] = await lease.querySql('SELECT GET_LOCK(?, ?) AS locked', [safeLock, lockTimeoutSec]);
          lockAcquired = Number(rows && rows[0] && rows[0].locked) === 1;
          if (!lockAcquired) {
            lease.releaseOnce();
            return { acquired: false, result: null };
          }
          const result = await workFn();
          return { acquired: true, result };
        } finally {
          if (lockAcquired) {
            try {
              await lease.querySql('SELECT RELEASE_LOCK(?) AS released', [safeLock]);
            } catch (_) {
              try {
                lease.destroyOnce('WORKER_LOCK_RELEASE_FAILED');
              } catch (_e) {}
            }
          }
          if (!lease.isClosed()) {
            lease.releaseOnce();
          }
        }
      },

      // --- Transactional Outbox (RC-03 Option B: CAS fencing + DEAD_LETTER) ---
      async insertOutboxEvent({ aggregateType, aggregateId, eventType, idempotencyKey, payload, maxRetries = 3 }) {
        const eventId = crypto.randomUUID();
        await exec(
          'INSERT IGNORE INTO core_outbox_events (event_id, aggregate_type, aggregate_id, event_type, idempotency_key, payload_json, max_retries) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [eventId, aggregateType, aggregateId, eventType, idempotencyKey, JSON.stringify(payload || {}), maxRetries]
        );
        const rows = await exec('SELECT * FROM core_outbox_events WHERE idempotency_key = ? LIMIT 1', [idempotencyKey]);
        if (Array.isArray(rows) && rows[0] && rows[0].id !== undefined) {
          return mapOutboxRow(rows[0]);
        }
        return { eventId, aggregateType, aggregateId, eventType, idempotencyKey, createdAt: formatUtcPlus7Iso(new Date()) };
      },

      async claimNextPendingOutboxEvent(workerId) {
        const isTidb = Boolean(dbConfig && dbConfig.dialect === 'tidb');
        const runClaim = async (claimExec) => {
          const selectSql = isTidb
            ? MYSQL_SQL_CONTRACTS.CLAIM_OUTBOX_TIDB_SELECT
            : MYSQL_SQL_CONTRACTS.CLAIM_OUTBOX_FOR_UPDATE;
          const [rows] = await claimExec.query(selectSql, []);
          if (!Array.isArray(rows) || rows.length === 0) return null;

          // On TiDB (no SKIP LOCKED), attempt optimistic CAS across up to 5 oldest PENDING rows.
          const candidates = isTidb ? rows : [rows[0]];
          for (const row of candidates) {
            const expectedFence = Number(row.fencing_token);
            const [upd] = await claimExec.query(MYSQL_SQL_CONTRACTS.CLAIM_OUTBOX_UPDATE_CAS, [
              workerId,
              row.id,
              expectedFence,
            ]);
            if (upd && Number(upd.affectedRows) === 1) {
              return {
                id: Number(row.id),
                eventId: row.event_id,
                aggregateType: row.aggregate_type,
                aggregateId: row.aggregate_id,
                eventType: row.event_type,
                idempotencyKey: row.idempotency_key,
                payload: parseJsonColumn(row.payload_json, {}),
                status: 'PROCESSING',
                fencingToken: expectedFence + 1,
                claimedBy: workerId,
                retryCount: Number(row.retry_count),
                maxRetries: Number(row.max_retries),
              };
            }
          }
          return null;
        };

        // On a managed real MySQL pool outside an active tx, wrap SELECT ... FOR UPDATE SKIP LOCKED + CAS UPDATE in a transaction
        if (!inTransaction && isManagedDatabasePool) {
          return withFnd02Transaction(pool, async (tx) => runClaim(tx));
        }
        return runClaim(executor);
      },

      async markOutboxPublishedWithFence(id, expectedFencingToken) {
        const res = await exec(MYSQL_SQL_CONTRACTS.PUBLISH_OUTBOX_FENCED_CAS, [id, expectedFencingToken]);
        const affectedRows = Number((res && res.affectedRows) || 0);
        let event = null;
        if (affectedRows === 1) {
          const rows = await exec('SELECT * FROM core_outbox_events WHERE id = ? LIMIT 1', [id]);
          if (Array.isArray(rows) && rows[0] && rows[0].id !== undefined) {
            event = mapOutboxRow(rows[0]);
          }
        }
        return { affectedRows, event };
      },

      async markOutboxFailureWithFence(id, expectedFencingToken, errorMessage) {
        const res = await exec(MYSQL_SQL_CONTRACTS.FAIL_OUTBOX_FENCED_CAS, [
          String(errorMessage || 'Outbox error').slice(0, 250),
          id,
          expectedFencingToken,
        ]);
        const affectedRows = Number((res && res.affectedRows) || 0);
        let event = null;
        if (affectedRows === 1) {
          const rows = await exec('SELECT * FROM core_outbox_events WHERE id = ? LIMIT 1', [id]);
          if (Array.isArray(rows) && rows[0] && rows[0].id !== undefined) {
            event = mapOutboxRow(rows[0]);
          }
        }
        return { affectedRows, event };
      },

      async replayDeadLetterOutboxEvent(id) {
        const res = await exec(
          "UPDATE core_outbox_events SET status = 'PENDING', retry_count = 0, last_error = NULL, available_at = NOW(3), updated_at = NOW(3) WHERE id = ? AND status = 'DEAD_LETTER'",
          [Number(id)]
        );
        if (!res || Number(res.affectedRows) !== 1) return null;
        const rows = await exec('SELECT * FROM core_outbox_events WHERE id = ? LIMIT 1', [Number(id)]);
        return Array.isArray(rows) && rows[0] ? mapOutboxRow(rows[0]) : null;
      },

      async listOutboxEvents({ status = null } = {}) {
        const rows = status
          ? await exec('SELECT * FROM core_outbox_events WHERE status = ? ORDER BY id DESC', [status])
          : await exec('SELECT * FROM core_outbox_events ORDER BY id DESC');
        return (rows || []).map(mapOutboxRow);
      },

      // --- ODG-06 Asset Readiness Registry ---
      async listAssetSlots() {
        const rows = await exec('SELECT * FROM asset_readiness_registry ORDER BY slot_id ASC');
        return (rows || []).map(mapAssetSlotRow);
      },

      // --- Migration 005 extras: Persistent Coupons & Product Reviews (requires 005 applied) ---
      async listCoupons({ activeOnly = false } = {}) {
        const rows = activeOnly
          ? await exec(
              'SELECT * FROM coupons WHERE is_active = 1 AND (expires_at IS NULL OR expires_at >= CURRENT_TIMESTAMP(3)) ORDER BY code ASC'
            )
          : await exec('SELECT * FROM coupons ORDER BY code ASC');
        return (rows || []).map(mapCouponRow);
      },

      async findCouponByCode(rawCode) {
        const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
        if (!code) return null;
        const rows = await exec('SELECT * FROM coupons WHERE code = ? LIMIT 1', [code]);
        return mapCouponRow(rows && rows[0]);
      },

      async createCoupon(record) {
        try {
          await exec(
            'INSERT INTO coupons (code, title, discount_type, discount_value, max_discount_vnd, min_order_vnd, usage_limit, used_count, expires_at, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
            [
              String(record.code || '').trim().toUpperCase(),
              record.title,
              record.discountType,
              String(record.discountValue),
              record.maxDiscountVnd ? String(record.maxDiscountVnd) : null,
              String(record.minOrderVnd || '0'),
              Number(record.usageLimit || 200),
              toMysqlDatetime3(record.expiresAt),
              record.isActive === false ? 0 : 1,
            ]
          );
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const dup = new Error('Duplicate coupon code');
            dup.code = 'COUPON_ALREADY_EXISTS';
            throw dup;
          }
          throw err;
        }
        return dao.findCouponByCode(record.code);
      },

      async updateCouponActive(rawCode, isActive) {
        const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
        const res = await exec(
          'UPDATE coupons SET is_active = ?, updated_at = NOW(3) WHERE code = ?',
          [isActive ? 1 : 0, code]
        );
        if (!res || res.affectedRows === 0) return null;
        return dao.findCouponByCode(code);
      },

      async updateCoupon(rawCode, patch) {
        const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
        const existing = await dao.findCouponByCode(code);
        if (!existing) return null;
        const nextUsageLimit = patch.usageLimit !== undefined ? Number(patch.usageLimit) : Number(existing.usageLimit);
        if (nextUsageLimit < Number(existing.usedCount || 0)) {
          const err = new Error('usageLimit cannot be lower than usedCount');
          err.code = 'COUPON_USAGE_LIMIT_BELOW_USED';
          throw err;
        }
        const res = await exec(
          'UPDATE coupons SET title = ?, discount_type = ?, discount_value = ?, max_discount_vnd = ?, min_order_vnd = ?, usage_limit = ?, expires_at = ?, is_active = ?, updated_at = NOW(3) WHERE code = ? AND used_count <= ?',
          [
            patch.title !== undefined ? String(patch.title) : existing.title,
            patch.discountType !== undefined ? patch.discountType : existing.discountType,
            patch.discountValue !== undefined ? String(patch.discountValue) : String(existing.discountValue),
            patch.maxDiscountVnd !== undefined
              ? (patch.maxDiscountVnd ? String(patch.maxDiscountVnd) : null)
              : existing.maxDiscountVnd,
            patch.minOrderVnd !== undefined ? String(patch.minOrderVnd || '0') : String(existing.minOrderVnd || '0'),
            nextUsageLimit,
            patch.expiresAt !== undefined ? toMysqlDatetime3(patch.expiresAt) : toMysqlDatetime3(existing.expiresAt),
            (patch.isActive !== undefined ? Boolean(patch.isActive) : Boolean(existing.isActive)) ? 1 : 0,
            code,
            nextUsageLimit,
          ]
        );
        if (!res || Number(res.affectedRows) === 0) {
          const err = new Error('usageLimit cannot be lower than usedCount');
          err.code = 'COUPON_USAGE_LIMIT_BELOW_USED';
          throw err;
        }
        return dao.findCouponByCode(code);
      },

      async deleteCoupon(rawCode) {
        const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
        const existing = await dao.findCouponByCode(code);
        if (!existing) return null;
        if (Number(existing.usedCount || 0) > 0) {
          const err = new Error('Cannot hard-delete a coupon that has already been used');
          err.code = 'COUPON_IN_USE';
          throw err;
        }
        const res = await exec('DELETE FROM coupons WHERE code = ? AND used_count = 0', [code]);
        if (!res || Number(res.affectedRows) === 0) {
          const err = new Error('Coupon became in use during delete');
          err.code = 'COUPON_IN_USE';
          throw err;
        }
        return existing;
      },

      async consumeCouponUsageAtomic(rawCode) {
        const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
        if (!code) return false;
        const res = await exec(MYSQL_SQL_CONTRACTS.CONSUME_COUPON_USAGE_ATOMIC, [code]);
        return Boolean(res && res.affectedRows === 1);
      },

      async listProductReviews(productId) {
        const rows = await exec(
          'SELECT * FROM product_reviews WHERE product_id = ? ORDER BY created_at DESC',
          [productId]
        );
        return (rows || []).map(mapReviewRow);
      },

      async listAllProductReviews() {
        const rows = await exec('SELECT * FROM product_reviews ORDER BY created_at DESC');
        return (rows || []).map(mapReviewRow);
      },

      async createProductReview(record) {
        try {
          await exec(MYSQL_SQL_CONTRACTS.INSERT_PRODUCT_REVIEW, [
            record.id,
            record.productId,
            record.userId || null,
            record.authorName,
            Number(record.rating),
            record.comment,
            record.verifiedPurchase ? 1 : 0,
            toMysqlDatetime3(record.createdAt || new Date()),
          ]);
        } catch (err) {
          if (err && err.code === 'ER_DUP_ENTRY') {
            const dup = new Error('Duplicate review for product and user');
            dup.code = 'DUPLICATE_REVIEW';
            throw dup;
          }
          throw err;
        }
        const rows = await exec('SELECT * FROM product_reviews WHERE id = ? LIMIT 1', [record.id]);
        return mapReviewRow(rows && rows[0]);
      },

      async deleteProductReview(reviewId) {
        const rows = await exec('SELECT * FROM product_reviews WHERE id = ? LIMIT 1', [reviewId]);
        const existing = mapReviewRow(rows && rows[0]);
        if (!existing) return null;
        const res = await exec('DELETE FROM product_reviews WHERE id = ?', [reviewId]);
        if (!res || Number(res.affectedRows) === 0) return null;
        return existing;
      },
    };

    return dao;
  }

  async function withTransaction(workFn) {
    // Prefer FND-02 createDatabasePool() transactional wrapper (which enforces TLS-R2 in acquirePoolConnection).
    if (isManagedDatabasePool) {
      return withFnd02Transaction(pool, async (tx) => {
        return workFn(makeDao(tx, { inTransaction: true }));
      });
    }

    const conn = await pool.getConnection();
    let destroyOnClose = false;
    try {
      if (dbConfig && dbConfig.ssl) {
        verifyTlsSocketIdentity(conn, dbConfig.host, {
          verifyIdentity: dbConfig.sslVerifyIdentity !== false,
        });
      }
      await conn.query(MYSQL_INIT_TIMEZONE_SQL);
      await conn.query('START TRANSACTION');
      const result = await workFn(makeDao(conn, { inTransaction: true }));
      await conn.query('COMMIT');
      return result;
    } catch (err) {
      if (
        err &&
        (err.code === 'MYSQL_TLS_NOT_ACTIVE' ||
          err.code === 'MYSQL_TLS_UNAUTHORIZED' ||
          err.code === 'MYSQL_TLS_IDENTITY_MISMATCH')
      ) {
        destroyOnClose = true;
      } else {
        try {
          await conn.query('ROLLBACK');
        } catch (_) {
          // ignore secondary rollback failure
        }
      }
      throw err;
    } finally {
      if (destroyOnClose && typeof conn.destroy === 'function') {
        conn.destroy();
      } else if (typeof conn.release === 'function') {
        conn.release();
      }
    }
  }

  return Object.freeze({
    driver: 'mysql',
    qualificationTag: 'MYSQL_8_4_PARAMETERIZED_SQL_REPOSITORY',
    withTransaction,
    verifyPayOsLiveSchema004: () => verifyPayOsLiveSchema004(pool),
    ...makeDao(rootExecutor, { inTransaction: false }),
    async close() {
      if (isManagedDatabasePool) {
        await closePoolGracefully(pool);
      } else if (typeof pool.end === 'function') {
        await pool.end();
      }
    },
  });
}

module.exports = Object.freeze({
  MYSQL_SQL_CONTRACTS,
  buildLockProductsSql,
  toMysqlDatetime3,
  fromMysqlDatetime3,
  createMysqlStoreRepository,
});
