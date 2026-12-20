-- HomeDecor Studio — Idempotent Synthetic Seed 002 (Public Evaluation Demo Extras)
-- Requires: migrations 001..005 and seed 001_canonical_catalog_seed.sql already applied.
-- All 10 reviews are SYNTHETIC sample content with user_id = NULL and verified_purchase = 0
-- (NEVER fake verified-buyer badges on synthetic seed rows).
-- All 3 voucher codes start cleanly at used_count = 0.

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

INSERT INTO coupons (code, title, discount_type, discount_value, max_discount_vnd, min_order_vnd, usage_limit, used_count, expires_at, is_active)
VALUES
  ('CHAO2026', 'Giảm 500.000 ₫ khách hàng mới', 'FIXED_VND', 500000, 500000, 5000000, 500, 0, '2027-12-31 23:59:59.000', 1),
  ('HOMEDECOR10', 'Giảm 10% tối đa 1.500.000 ₫', 'PERCENT', 10, 1500000, 3000000, 500, 0, '2027-12-31 23:59:59.000', 1),
  ('FREESHIP', 'Miễn phí vận chuyển tối đa 250.000 ₫', 'FREE_SHIPPING', 250000, 250000, 1000000, 1000, 0, '2027-12-31 23:59:59.000', 1)
ON DUPLICATE KEY UPDATE code = coupons.code;

INSERT INTO product_reviews (id, product_id, user_id, author_name, rating, comment, verified_purchase, created_at)
VALUES
  ('rev-01', 'p-01', NULL, 'Trần Hoàng Nam (Mẫu)', 5, 'Khung gỗ sồi chắc chắn, vải bố linen mát và rất hợp phòng khách 22m² nhà mình.', 0, '2026-12-10 09:15:00.000'),
  ('rev-02', 'p-01', NULL, 'Lê Thu Hà (Mẫu)', 5, 'Mình dùng Studio 2.5D đo thử trước khi đặt, giao hàng lắp xong vừa khít lối đi.', 0, '2026-12-14 14:22:00.000'),
  ('rev-03', 'p-02', NULL, 'Phạm Quốc Huy (Mẫu)', 4, 'Sofa gọn gàng cho chung cư 1PN, ngồi êm nhưng nên kèm gối tựa lưng thêm.', 0, '2026-12-12 18:05:00.000'),
  ('rev-04', 'p-03', NULL, 'Nguyễn Thảo Vy (Mẫu)', 5, 'Mặt gỗ bo tròn an toàn cho nhà có bé nhỏ, nước sơn mờ nhìn rất tự nhiên.', 0, '2026-12-11 10:30:00.000'),
  ('rev-05', 'p-04', NULL, 'Đỗ Minh Khoa (Mẫu)', 5, 'Mặt đá ceramic dễ lau chùi, không bị ố cà phê. Rất hài lòng với tầm giá.', 0, '2026-12-15 16:40:00.000'),
  ('rev-06', 'p-06', NULL, 'Võ Ngọc Hân (Mẫu)', 5, 'Ghế bouclé ngồi đọc sách rất thoải mái, tựa lưng ôm dáng.', 0, '2026-12-16 08:50:00.000'),
  ('rev-07', 'p-07', NULL, 'Bùi Đức Anh (Mẫu)', 5, 'Giường mộng gỗ kín, nằm không hề kêu cọt kẹt.', 0, '2026-12-13 11:20:00.000'),
  ('rev-08', 'p-13', NULL, 'Ngô Khánh Linh (Mẫu)', 4, 'Bàn ăn mặt đá sáng nhà, 6 ghế xếp gọn gàng.', 0, '2026-12-17 19:00:00.000'),
  ('rev-09', 'p-18', NULL, 'Phan Tuấn Kiệt (Mẫu)', 5, 'Ánh đèn vàng 3000K ấm áp, đế đá nặng nên đặt cạnh sofa rất vững.', 0, '2026-12-18 20:10:00.000'),
  ('rev-10', 'p-19', NULL, 'Hồ Bảo Trâm (Mẫu)', 5, 'Cây trang trí chậu gốm men mờ nhìn sang, không cần tưới nước mỗi ngày.', 0, '2026-12-19 09:05:00.000')
ON DUPLICATE KEY UPDATE id = product_reviews.id;
