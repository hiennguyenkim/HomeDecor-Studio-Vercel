-- Proposed Migration 005 — Reference Mirror (DRAFT — NOT APPLIED TO CORE 20-TABLE BASELINE OR hds_vercel_preview)
-- Canonical TiDB-split DDL: database/tidb/005_coupons_and_product_reviews.sql
-- Destructive rollback script: docs/proposed_migrations/005_down.sql
-- Synthetic seed script: database/seeds/002_public_eval_extras_seed.sql
-- Resume-safe runner: ops/scripts/apply_tidb_mig005.js
--
-- NOTE: Previous draft chained 4 ALTER TABLE orders ADD COLUMN clauses into one statement and
-- lacked fk_reviews_user / uq_reviews_product_user / fk_orders_coupon / BIGINT signed VND alignment.
-- This mirror now strictly points to the canonical 10-statement split definition so drafts cannot drift.

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

CREATE TABLE IF NOT EXISTS coupons (
  code VARCHAR(32) NOT NULL,
  title VARCHAR(140) NOT NULL,
  discount_type ENUM('FIXED_VND', 'PERCENT', 'FREE_SHIPPING') NOT NULL,
  discount_value BIGINT NOT NULL,
  max_discount_vnd BIGINT NULL,
  min_order_vnd BIGINT NOT NULL DEFAULT 0,
  usage_limit INT UNSIGNED NOT NULL DEFAULT 200,
  used_count INT UNSIGNED NOT NULL DEFAULT 0,
  expires_at DATETIME(3) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (code),
  KEY idx_coupons_active_expires (is_active, expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS product_reviews (
  id VARCHAR(36) NOT NULL,
  product_id VARCHAR(32) NOT NULL,
  user_id VARCHAR(36) NULL,
  author_name VARCHAR(120) NOT NULL,
  rating TINYINT UNSIGNED NOT NULL,
  comment VARCHAR(500) NOT NULL,
  verified_purchase TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_reviews_product_user (product_id, user_id),
  KEY idx_reviews_product_created (product_id, created_at),
  KEY idx_reviews_user_id (user_id),
  CONSTRAINT fk_reviews_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT,
  CONSTRAINT fk_reviews_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE orders ADD COLUMN coupon_code VARCHAR(32) NULL AFTER discount_amount_vnd;
ALTER TABLE orders ADD COLUMN coupon_discount_vnd BIGINT NOT NULL DEFAULT 0 AFTER coupon_code;
ALTER TABLE orders ADD COLUMN shipping_fee_vnd BIGINT NOT NULL DEFAULT 0 AFTER coupon_discount_vnd;
ALTER TABLE orders ADD COLUMN shipping_zone VARCHAR(32) NULL AFTER shipping_fee_vnd;
ALTER TABLE orders ADD KEY idx_orders_coupon_code (coupon_code);
ALTER TABLE orders ADD CONSTRAINT fk_orders_coupon FOREIGN KEY (coupon_code) REFERENCES coupons (code) ON DELETE RESTRICT;
