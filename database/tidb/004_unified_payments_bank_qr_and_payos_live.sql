-- DRAFT ONLY — NOT APPLIED, NOT IN database/migrations/
-- Unified Migration 004 (TiDB Cloud Starter Adaptation): mirrors docs/proposed_migrations/004_*.sql
-- so BOTH PayOS Live AND Bank Transfer QR share one coherent, normalized persistence schema.
-- Rollback script: docs/proposed_migrations/004_down.sql (verify zero BANK_TRANSFER_QR/PAYOS_LIVE rows first).
--
-- Approval required BEFORE running:
--   1. DBA / PO / Finance sign-off
--   2. Authorized adult / registered business entity for real-money merchant/receiving bank account
--   3. Verified rollback drill (`004_down.sql`) on disposable MySQL 8.4

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

-- 1. Expand order payment_method enum once (keeps existing COD & PAYOS intact)
ALTER TABLE orders
  MODIFY COLUMN payment_method ENUM('COD', 'PAYOS', 'BANK_TRANSFER_QR') NOT NULL;

-- 2. Expand payments table once for BOTH PayOS Live AND Bank Transfer QR
ALTER TABLE payments
  MODIFY COLUMN method ENUM('COD', 'PAYOS', 'BANK_TRANSFER_QR') NOT NULL,
  MODIFY COLUMN provider_mode ENUM('COD_LOCAL', 'SIMULATED_SANDBOX', 'PAYOS_LIVE', 'BANK_QR_AUTO') NOT NULL,
  ADD COLUMN payment_reference VARCHAR(64) NULL AFTER refund_transaction_id,
  ADD COLUMN payment_link_id VARCHAR(128) NULL AFTER payment_reference,
  ADD COLUMN payos_order_code BIGINT UNSIGNED NULL AFTER payment_link_id,
  ADD COLUMN checkout_url VARCHAR(512) NULL AFTER payos_order_code,
  ADD COLUMN qr_code TEXT NULL AFTER checkout_url,
  ADD COLUMN bank_bin VARCHAR(16) NULL AFTER qr_code,
  ADD COLUMN beneficiary_account_masked VARCHAR(32) NULL AFTER bank_bin,
  ADD COLUMN reconciliation_source ENUM('NONE', 'PAYOS_WEBHOOK', 'BANK_WEBHOOK', 'GMAIL_API', 'ADMIN_MANUAL') NOT NULL DEFAULT 'NONE' AFTER provider_sequence,
  ADD COLUMN expires_at DATETIME(3) NULL AFTER paid_at,
  ADD UNIQUE KEY uq_payments_payment_reference (payment_reference),
  ADD UNIQUE KEY uq_payments_payment_link_id (payment_link_id),
  ADD UNIQUE KEY uq_payments_payos_order_code (payos_order_code);

-- 3. Normalized cross-source bank notification ledger (shared by Bank Webhook AND Gmail API).
-- Data minimization: NEVER stores full email HTML/bodies, OAuth tokens, or raw bank account numbers.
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
