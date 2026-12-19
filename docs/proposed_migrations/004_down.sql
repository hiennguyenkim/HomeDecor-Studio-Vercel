-- DRAFT ROLLBACK ONLY — Run ONLY if zero rows use BANK_TRANSFER_QR, PAYOS_LIVE, or BANK_QR_AUTO.
-- Verify first:
--   SELECT COUNT(*) FROM orders WHERE payment_method = 'BANK_TRANSFER_QR';
--   SELECT COUNT(*) FROM payments WHERE method = 'BANK_TRANSFER_QR' OR provider_mode IN ('PAYOS_LIVE', 'BANK_QR_AUTO');
--   SELECT COUNT(*) FROM bank_payment_notifications;

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

DROP TABLE IF EXISTS bank_payment_notifications;

ALTER TABLE payments
  DROP INDEX uq_payments_payos_order_code,
  DROP INDEX uq_payments_payment_link_id,
  DROP INDEX uq_payments_payment_reference,
  DROP COLUMN expires_at,
  DROP COLUMN reconciliation_source,
  DROP COLUMN beneficiary_account_masked,
  DROP COLUMN bank_bin,
  DROP COLUMN qr_code,
  DROP COLUMN checkout_url,
  DROP COLUMN payos_order_code,
  DROP COLUMN payment_link_id,
  DROP COLUMN payment_reference,
  MODIFY COLUMN provider_mode ENUM('COD_LOCAL', 'SIMULATED_SANDBOX') NOT NULL,
  MODIFY COLUMN method ENUM('COD', 'PAYOS') NOT NULL;

ALTER TABLE orders
  MODIFY COLUMN payment_method ENUM('COD', 'PAYOS') NOT NULL;
