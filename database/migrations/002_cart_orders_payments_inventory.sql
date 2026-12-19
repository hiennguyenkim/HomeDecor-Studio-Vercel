-- HomeDecor Studio — Production Release Candidate Migration 002
-- Carts (with G5 combo_instance_id), Orders (ADR-LOCK-05 ON DELETE RESTRICT + 6 immutable BIGINT VND snapshots),
-- Payments, RC-05 Webhook Event Identity vs Payment Transaction Identity, Idempotency Keys, Inventory Ledger.

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

CREATE TABLE IF NOT EXISTS cart_items (
  id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  product_id VARCHAR(32) NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  combo_id VARCHAR(32) NULL,
  combo_instance_id VARCHAR(36) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  -- U2 unique identity: standalone retail lines share combo_instance_id='' sentinel or separate NULL handling at service/TX layer
  KEY idx_cart_items_user_product (user_id, product_id),
  KEY idx_cart_items_combo_instance (user_id, combo_instance_id),
  CONSTRAINT chk_cart_items_qty_positive CHECK (quantity >= 1),
  CONSTRAINT fk_cart_items_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT fk_cart_items_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT,
  CONSTRAINT fk_cart_items_combo FOREIGN KEY (combo_id) REFERENCES combos (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id VARCHAR(36) NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  order_id VARCHAR(36) NULL,
  status ENUM('IN_PROGRESS', 'COMPLETED') NOT NULL DEFAULT 'IN_PROGRESS',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, idempotency_key),
  CONSTRAINT fk_idempotency_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orders (
  id VARCHAR(36) NOT NULL,
  order_code VARCHAR(32) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  status ENUM('PENDING', 'PAID', 'SHIPPING', 'COMPLETED', 'CANCELLED', 'REFUNDED') NOT NULL DEFAULT 'PENDING',
  payment_method ENUM('COD', 'PAYOS') NOT NULL,
  -- 3 of 6 immutable financial snapshots (ADR-LOCK-01 & ADR-LOCK-05: signed BIGINT whole-VND)
  subtotal_amount_vnd BIGINT NOT NULL,
  discount_amount_vnd BIGINT NOT NULL DEFAULT 0,
  final_amount_vnd BIGINT NOT NULL,
  shipping_recipient_name VARCHAR(120) NOT NULL,
  shipping_phone VARCHAR(16) NOT NULL,
  shipping_address VARCHAR(300) NOT NULL,
  shipping_province VARCHAR(100) NOT NULL,
  tracking_code VARCHAR(80) NULL,
  cancellation_reason ENUM('CUSTOMER_REQUEST', 'ADMIN_CANCEL', 'CRON_TIMEOUT_15M', 'PAYMENT_FAILED') NULL,
  reconciliation_status ENUM('NONE', 'PENDING', 'AUTO_MATCHED', 'MANUAL_REVIEW', 'MISMATCH_AMOUNT', 'RESOLVED') NOT NULL DEFAULT 'NONE',
  is_late_payment TINYINT(1) NOT NULL DEFAULT 0,
  stock_restored_at DATETIME(3) NULL,
  expires_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_orders_code (order_code),
  KEY idx_orders_user_created (user_id, created_at),
  KEY idx_orders_status_expires (status, expires_at),
  CONSTRAINT chk_orders_final_positive CHECK (final_amount_vnd > 0),
  CONSTRAINT chk_orders_subtotal_positive CHECK (subtotal_amount_vnd > 0),
  CONSTRAINT chk_orders_discount_non_negative CHECK (discount_amount_vnd >= 0),
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS order_items (
  id VARCHAR(36) NOT NULL,
  order_id VARCHAR(36) NOT NULL,
  product_id VARCHAR(32) NOT NULL,
  product_name_snapshot VARCHAR(200) NOT NULL,
  combo_id VARCHAR(32) NULL,
  combo_instance_id VARCHAR(36) NULL,
  quantity INT UNSIGNED NOT NULL,
  -- 3 of 6 immutable financial snapshots (ADR-LOCK-01 & ADR-LOCK-05: signed BIGINT whole-VND)
  unit_price_snapshot_vnd BIGINT NOT NULL,
  discount_allocated_vnd BIGINT NOT NULL DEFAULT 0,
  final_line_total_vnd BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_order_items_order (order_id),
  CONSTRAINT chk_order_items_qty_positive CHECK (quantity >= 1),
  CONSTRAINT chk_order_items_unit_positive CHECK (unit_price_snapshot_vnd > 0),
  CONSTRAINT chk_order_items_discount_non_negative CHECK (discount_allocated_vnd >= 0),
  CONSTRAINT chk_order_items_final_non_negative CHECK (final_line_total_vnd >= 0),
  CONSTRAINT fk_order_items_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT,
  CONSTRAINT fk_order_items_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payments (
  id VARCHAR(36) NOT NULL,
  order_id VARCHAR(36) NOT NULL,
  method ENUM('COD', 'PAYOS') NOT NULL,
  provider_mode ENUM('COD_LOCAL', 'SIMULATED_SANDBOX') NOT NULL,
  status ENUM('PENDING', 'PAID', 'FAILED', 'CANCELLED', 'REFUNDED') NOT NULL DEFAULT 'PENDING',
  amount_vnd BIGINT NOT NULL,
  refund_amount_vnd BIGINT NULL,
  transaction_id VARCHAR(128) NULL,
  refund_transaction_id VARCHAR(128) NULL,
  provider_sequence BIGINT UNSIGNED NOT NULL DEFAULT 0,
  provider_event_at DATETIME(3) NULL,
  paid_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_payments_order (order_id),
  UNIQUE KEY uq_payments_tx_id (transaction_id),
  UNIQUE KEY uq_payments_refund_tx_id (refund_transaction_id),
  CONSTRAINT chk_payments_amount_positive CHECK (amount_vnd > 0),
  CONSTRAINT chk_payments_refund_non_negative CHECK (refund_amount_vnd IS NULL OR refund_amount_vnd >= 0),
  CONSTRAINT fk_payments_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- RC-05: Strict separation between Webhook Event Identity (webhook_event_id UNIQUE)
-- and Payment Transaction Identity (payment_transaction_id) to allow valid state progression while deduplicating retries.
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  webhook_event_id VARCHAR(128) NOT NULL,
  payment_transaction_id VARCHAR(128) NOT NULL,
  order_id VARCHAR(36) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  provider_sequence BIGINT UNSIGNED NOT NULL DEFAULT 0,
  provider_event_at DATETIME(3) NOT NULL,
  amount_vnd BIGINT NOT NULL,
  outcome ENUM('APPLIED', 'DUPLICATE_EVENT_NOOP', 'STALE_EVENT_IGNORED', 'LATE_WEBHOOK_REFUND_T8', 'MANUAL_RECONCILIATION') NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (webhook_event_id),
  KEY idx_webhook_tx_id (payment_transaction_id),
  KEY idx_webhook_order_id (order_id),
  CONSTRAINT fk_webhook_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS inventory_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  product_id VARCHAR(32) NOT NULL,
  order_id VARCHAR(36) NULL,
  actor_user_id VARCHAR(36) NULL,
  delta_quantity INT NOT NULL,
  stock_after INT UNSIGNED NOT NULL,
  -- Exact 4 canonical reasons from FND-01 inventoryDecision.js
  reason ENUM('CHECKOUT', 'ORDER_CANCEL', 'ORDER_REFUND', 'ADMIN_ADJUST') NOT NULL,
  note VARCHAR(255) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_inv_logs_product_created (product_id, created_at),
  KEY idx_inv_logs_order (order_id),
  CONSTRAINT fk_inv_logs_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT,
  CONSTRAINT fk_inv_logs_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
