-- Proposed Migration 005 (DRAFT — NOT YET APPLIED TO CORE 20-TABLE BASELINE OR TIDB 001..004)
-- Adds persistent tables for manual voucher coupons, product reviews, and shipping/coupon snapshot columns on orders.

CREATE TABLE IF NOT EXISTS coupons (
  code VARCHAR(32) NOT NULL PRIMARY KEY,
  title VARCHAR(140) NOT NULL,
  discount_type ENUM('FIXED_VND', 'PERCENT', 'FREE_SHIPPING') NOT NULL,
  discount_value BIGINT UNSIGNED NOT NULL,
  max_discount_vnd BIGINT UNSIGNED NULL,
  min_order_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0,
  usage_limit INT UNSIGNED NOT NULL DEFAULT 200,
  used_count INT UNSIGNED NOT NULL DEFAULT 0,
  expires_at DATETIME(3) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS product_reviews (
  id VARCHAR(36) NOT NULL PRIMARY KEY,
  product_id VARCHAR(32) NOT NULL,
  user_id VARCHAR(36) NULL,
  author_name VARCHAR(120) NOT NULL,
  rating TINYINT UNSIGNED NOT NULL,
  comment VARCHAR(500) NOT NULL,
  verified_purchase TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_reviews_product_created (product_id, created_at),
  CONSTRAINT fk_reviews_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE orders
  ADD COLUMN coupon_code VARCHAR(32) NULL AFTER discount_amount_vnd,
  ADD COLUMN coupon_discount_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER coupon_code,
  ADD COLUMN shipping_fee_vnd BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER coupon_discount_vnd,
  ADD COLUMN shipping_zone VARCHAR(32) NULL AFTER shipping_fee_vnd;
