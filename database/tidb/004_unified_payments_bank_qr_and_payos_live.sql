-- HomeDecor Studio — Canonical Migration 004 (TiDB Cloud Serverless v8.5+ Adaptation)
-- Unified schema for BOTH Bank Transfer QR AND PayOS Live (zero impact on existing COD / PAYOS rows).
--
-- IMPORTANT (TiDB v8.5.3 compatibility fix):
--   Original single-statement chained ALTER TABLE payments failed on TiDB Cloud Serverless v8.5.3
--   with ER_BAD_FIELD_ERROR (1054): "Unknown column 'payment_reference' in 'payments'".
--   This canonical TiDB file splits every DDL action into 18 sequential single-action statements:
--     - 2 SET statements
--     - 1 ALTER TABLE orders MODIFY COLUMN
--     - 2 ALTER TABLE payments MODIFY COLUMN
--     - 9 ALTER TABLE payments ADD COLUMN
--     - 3 ALTER TABLE payments ADD UNIQUE KEY
--     - 1 CREATE TABLE IF NOT EXISTS bank_payment_notifications
--
-- Apply ONLY via the resume-safe runner: ops/scripts/apply_tidb_mig004.js
--   - Introspects information_schema before & after every DDL action.
--   - Skips exact-matching actions, fails closed on definition drift.
--   - Records migration 004 in schema_migrations ONLY after all 16 DDL steps verify PASS.
-- Rollback script: docs/proposed_migrations/004_down.sql (verified PASS on TiDB v8.5.3 canary;
--   run ONLY when zero BANK_TRANSFER_QR / PAYOS_LIVE / BANK_QR_AUTO rows exist).

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

-- 1. Expand orders.payment_method ENUM (appends BANK_TRANSFER_QR; existing COD & PAYOS preserved)
ALTER TABLE orders MODIFY COLUMN payment_method ENUM('COD', 'PAYOS', 'BANK_TRANSFER_QR') NOT NULL;

-- 2. Expand payments.method and payments.provider_mode ENUMs
ALTER TABLE payments MODIFY COLUMN method ENUM('COD', 'PAYOS', 'BANK_TRANSFER_QR') NOT NULL;
ALTER TABLE payments MODIFY COLUMN provider_mode ENUM('COD_LOCAL', 'SIMULATED_SANDBOX', 'PAYOS_LIVE', 'BANK_QR_AUTO') NOT NULL;

-- 3. Add nullable / defaulted columns on payments one at a time (TiDB-safe ordering)
ALTER TABLE payments ADD COLUMN payment_reference VARCHAR(64) NULL AFTER refund_transaction_id;
ALTER TABLE payments ADD COLUMN payment_link_id VARCHAR(128) NULL AFTER payment_reference;
ALTER TABLE payments ADD COLUMN payos_order_code BIGINT UNSIGNED NULL AFTER payment_link_id;
ALTER TABLE payments ADD COLUMN checkout_url VARCHAR(512) NULL AFTER payos_order_code;
ALTER TABLE payments ADD COLUMN qr_code TEXT NULL AFTER checkout_url;
ALTER TABLE payments ADD COLUMN bank_bin VARCHAR(16) NULL AFTER qr_code;
ALTER TABLE payments ADD COLUMN beneficiary_account_masked VARCHAR(32) NULL AFTER bank_bin;
ALTER TABLE payments ADD COLUMN reconciliation_source ENUM('NONE', 'PAYOS_WEBHOOK', 'BANK_WEBHOOK', 'GMAIL_API', 'ADMIN_MANUAL') NOT NULL DEFAULT 'NONE' AFTER provider_sequence;
ALTER TABLE payments ADD COLUMN expires_at DATETIME(3) NULL AFTER paid_at;

-- 4. Add NULL-safe UNIQUE indexes one at a time
ALTER TABLE payments ADD UNIQUE KEY uq_payments_payment_reference (payment_reference);
ALTER TABLE payments ADD UNIQUE KEY uq_payments_payment_link_id (payment_link_id);
ALTER TABLE payments ADD UNIQUE KEY uq_payments_payos_order_code (payos_order_code);

-- 5. Normalized cross-source bank notification ledger (shared by Bank Webhook AND Gmail API).
-- Data minimization: NEVER stores raw email HTML/bodies, OAuth tokens, or raw bank account numbers.
CREATE TABLE IF NOT EXISTS bank_payment_notifications (
  source_event_id VARCHAR(160) NOT NULL,
  source ENUM('BANK_WEBHOOK', 'GMAIL_API') NOT NULL,
  bank_transaction_id VARCHAR(128) NULL,
  direction ENUM('INCOMING', 'OUTGOING', 'UNKNOWN') NOT NULL DEFAULT 'UNKNOWN',
  amount_vnd BIGINT NULL,
  payment_reference VARCHAR(64) NULL,
  recipient_account_hash CHAR(64) NULL,
  sender_trusted TINYINT(1) NOT NULL DEFAULT 0,
  payload_hash CHAR(64) NOT NULL,
  outcome ENUM(
    'APPLIED',
    'DUPLICATE_SOURCE_EVENT',
    'DUPLICATE_BANK_TX',
    'UNTRUSTED_SOURCE',
    'IGNORED_OUTGOING',
    'WRONG_BENEFICIARY',
    'UNMATCHED_REFERENCE',
    'AMOUNT_MISMATCH',
    'PAYMENT_EXPIRED',
    'ORDER_NOT_ELIGIBLE',
    'MANUAL_REVIEW'
  ) NOT NULL,
  order_id VARCHAR(36) NULL,
  occurred_at DATETIME(3) NULL,
  received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (source_event_id),
  KEY idx_bpn_bank_tx (bank_transaction_id, outcome),
  KEY idx_bpn_payment_ref (payment_reference),
  KEY idx_bpn_order_id (order_id),
  CONSTRAINT fk_bpn_order FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
