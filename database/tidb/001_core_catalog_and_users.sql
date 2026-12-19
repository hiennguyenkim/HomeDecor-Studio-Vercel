-- HomeDecor Studio — Production Release Candidate Migration 001
-- Core Users (ADR-LOCK-02 O2 UUIDv4 + lock_seq), Sessions, Privacy Consent Ledger (Law 91/2025), Catalog & Combos
-- Target: MySQL 8.4+ InnoDB utf8mb4_unicode_ci (UTC+7 session locked)
-- Governance Note: Authoritative schema candidate; NOT executed against MySQL84 without disposable test DB provisioning.

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(64) NOT NULL,
  checksum_sha256 CHAR(64) NOT NULL,
  applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(36) NOT NULL,
  lock_seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  email VARCHAR(255) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  full_name VARCHAR(120) NOT NULL,
  phone VARCHAR(16) NULL,
  role ENUM('CUSTOMER', 'ADMIN') NOT NULL DEFAULT 'CUSTOMER',
  privacy_notice_acknowledged_at DATETIME(3) NULL,
  failed_login_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  locked_until DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_lock_seq (lock_seq),
  UNIQUE KEY uq_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_sessions (
  session_id VARCHAR(128) NOT NULL,
  user_id VARCHAR(36) NULL,
  csrf_token VARCHAR(128) NOT NULL,
  payload_json JSON NOT NULL,
  revoked_at DATETIME(3) NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (session_id),
  KEY idx_user_sessions_user_id (user_id),
  KEY idx_user_sessions_expires_at (expires_at),
  CONSTRAINT fk_user_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS consent_audit_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id VARCHAR(36) NOT NULL,
  notice_version VARCHAR(32) NOT NULL,
  action ENUM('ACCEPTED', 'WITHDRAWN') NOT NULL,
  correlation_id VARCHAR(64) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_consent_user_created (user_id, created_at),
  CONSTRAINT fk_consent_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS categories (
  id VARCHAR(32) NOT NULL,
  slug VARCHAR(64) NOT NULL,
  name VARCHAR(120) NOT NULL,
  description TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_categories_slug (slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS products (
  id VARCHAR(32) NOT NULL,
  sku VARCHAR(64) NOT NULL,
  category_id VARCHAR(32) NOT NULL,
  product_type ENUM(
    'sofa','coffee_table','tv_shelf','chair','bed','nightstand','wardrobe','vanity',
    'mattress','dining_table','kitchen_shelf','wine_cabinet','rug','lamp','plant','mirror'
  ) NOT NULL,
  style ENUM('SCANDINAVIAN', 'MINIMALIST', 'MODERN') NOT NULL,
  name VARCHAR(200) NOT NULL,
  slug VARCHAR(200) NOT NULL,
  description TEXT NOT NULL,
  price_vnd BIGINT NOT NULL,
  stock_quantity INT UNSIGNED NOT NULL DEFAULT 0,
  length_cm INT UNSIGNED NOT NULL,
  depth_cm INT UNSIGNED NOT NULL,
  height_cm INT UNSIGNED NOT NULL,
  color_hex VARCHAR(16) NOT NULL,
  material VARCHAR(160) NOT NULL,
  search_text VARCHAR(512) NOT NULL,
  is_deleted TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_products_sku (sku),
  UNIQUE KEY uq_products_slug (slug),
  KEY idx_products_category_style (category_id, style, is_deleted),
  KEY idx_products_type (product_type),
  KEY idx_products_search_text (search_text(191)),
  CONSTRAINT chk_products_price_positive CHECK (price_vnd > 0),
  CONSTRAINT fk_products_category FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS combos (
  id VARCHAR(32) NOT NULL,
  category_id VARCHAR(32) NOT NULL,
  style ENUM('SCANDINAVIAN', 'MINIMALIST', 'MODERN') NOT NULL,
  name VARCHAR(200) NOT NULL,
  description TEXT NOT NULL,
  discount_vnd BIGINT NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  CONSTRAINT chk_combos_discount_non_negative CHECK (discount_vnd >= 0),
  CONSTRAINT fk_combos_category FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS combo_items (
  combo_id VARCHAR(32) NOT NULL,
  product_id VARCHAR(32) NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  PRIMARY KEY (combo_id, product_id),
  CONSTRAINT chk_combo_items_qty_positive CHECK (quantity >= 1),
  CONSTRAINT fk_combo_items_combo FOREIGN KEY (combo_id) REFERENCES combos (id) ON DELETE RESTRICT,
  CONSTRAINT fk_combo_items_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
