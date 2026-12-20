-- DESTRUCTIVE ROLLBACK WARNING — docs/proposed_migrations/005_down.sql
--
-- THIS SCRIPT IS **DATA-DESTRUCTIVE**. IT IS **NOT** DATA-SAFE EVEN IF IT PASSES ON A CANARY DB.
-- Running this script permanently deletes:
--   1. ALL rows in `product_reviews` (synthetic + user-submitted reviews).
--   2. ALL rows in `coupons` (voucher definitions and `used_count` usage tracking).
--   3. Snapshot columns on `orders`: `coupon_code`, `coupon_discount_vnd`, `shipping_fee_vnd`, `shipping_zone`.
--
-- MANDATORY PRECONDITIONS BEFORE RUNNING ON ANY NON-CANARY DATABASE:
--   [ ] Explicit written PO/SA rollback authorization referencing target DB name and date.
--   [ ] Full verified backup/export stored OUTSIDE the repository with recorded SHA-256 checksums:
--         - `coupons`
--         - `product_reviews`
--         - `SELECT id, order_code, coupon_code, coupon_discount_vnd, shipping_fee_vnd, shipping_zone FROM orders`
--   [ ] Confirm application feature flag `FEATURE_EXTRAS_SQL_PERSISTENCE=false` is deployed BEFORE rollback.
--   [ ] Confirm temporary `DROP` privilege is granted ONLY for this rollback window and revoked immediately after.
--
-- Sequential single-action DDL statements (TiDB Serverless v8.5+ safe):

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

-- 1. Remove FK & index from orders first
ALTER TABLE orders DROP FOREIGN KEY fk_orders_coupon;
ALTER TABLE orders DROP INDEX idx_orders_coupon_code;

-- 2. Drop snapshot columns one at a time (reverse order)
ALTER TABLE orders DROP COLUMN shipping_zone;
ALTER TABLE orders DROP COLUMN shipping_fee_vnd;
ALTER TABLE orders DROP COLUMN coupon_discount_vnd;
ALTER TABLE orders DROP COLUMN coupon_code;

-- 3. Drop child/feature tables (DESTRUCTIVE)
DROP TABLE IF EXISTS product_reviews;
DROP TABLE IF EXISTS coupons;

-- 4. Remove migration marker ONLY after all reverse DDL steps succeed
DELETE FROM schema_migrations WHERE version = '005_coupons_and_product_reviews.sql';
