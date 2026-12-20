-- HomeDecor Studio — Canonical Migration 005 (TiDB Cloud Serverless v8.5+ Adaptation)
-- Public Evaluation Demo Persistence: Coupons (with atomic usage tracking) & Product Reviews.
-- Shipping zone rules remain application-configured (src/domain/couponAndShipping.js).
--
-- IMPORTANT (TiDB v8.5+ compatibility):
--   Every DDL action is split into 10 sequential single-action statements:
--     - 2 SET statements
--     - 1 CREATE TABLE IF NOT EXISTS coupons
--     - 1 CREATE TABLE IF NOT EXISTS product_reviews
--     - 4 ALTER TABLE orders ADD COLUMN (one per statement)
--     - 1 ALTER TABLE orders ADD KEY
--     - 1 ALTER TABLE orders ADD CONSTRAINT fk_orders_coupon
--
-- RBAC Decision: ZERO-DDL (keeps users.role ENUM('CUSTOMER', 'ADMIN'); no DEMO_EVALUATOR role).
-- Check Constraint Note: TiDB defaults tidb_enable_check_constraint=OFF; rating (1..5),
--   discount percentage caps, and used_count <= usage_limit are enforced at BOTH Zod/service layer
--   and atomic conditional SQL UPDATE (WHERE used_count < usage_limit).
-- User Deletion Policy: product_reviews.user_id is nullable with ON DELETE SET NULL so deleting
--   or anonymizing an account keeps review content intact under author_name = 'Khách hàng đã ẩn danh'
--   (zero orphan foreign keys, zero ON DELETE CASCADE per ADR-LOCK-05).
-- Duplicate Review Policy: UNIQUE KEY uq_reviews_product_user (product_id, user_id) enforces at most
--   1 review per authenticated user per product while allowing multiple synthetic seed rows (user_id = NULL).
--
-- Apply ONLY via the resume-safe runner: ops/scripts/apply_tidb_mig005.js (after Canary verification).
-- Rollback script: docs/proposed_migrations/005_down.sql (DESTRUCTIVE — requires backup/export first).

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

-- 1. Persistent manual voucher coupons (signed BIGINT whole-VND per ADR-LOCK-01)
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

-- 2. Persistent product reviews (FK to products RESTRICT, FK to users SET NULL for anonymization)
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

-- 3. Order coupon & shipping snapshot columns (one DDL action per statement for TiDB v8.5+ safety)
ALTER TABLE orders ADD COLUMN coupon_code VARCHAR(32) NULL AFTER discount_amount_vnd;
ALTER TABLE orders ADD COLUMN coupon_discount_vnd BIGINT NOT NULL DEFAULT 0 AFTER coupon_code;
ALTER TABLE orders ADD COLUMN shipping_fee_vnd BIGINT NOT NULL DEFAULT 0 AFTER coupon_discount_vnd;
ALTER TABLE orders ADD COLUMN shipping_zone VARCHAR(32) NULL AFTER shipping_fee_vnd;
ALTER TABLE orders ADD KEY idx_orders_coupon_code (coupon_code);
ALTER TABLE orders ADD CONSTRAINT fk_orders_coupon FOREIGN KEY (coupon_code) REFERENCES coupons (code) ON DELETE RESTRICT;
