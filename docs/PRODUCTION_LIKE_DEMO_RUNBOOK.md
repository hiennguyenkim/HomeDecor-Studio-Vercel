# Production-Like Capability Demo — Kịch Bản Trình Diễn & Nghiệm Thu

> **Phạm vi:** Chỉ áp dụng trên **`homedecor-studio-eval`** (`https://homedecor-studio-eval.vercel.app`, `VERCEL_ENV=preview`, SSO OFF).
> Không kích hoạt tiền thật (`PAYOS_LIVE_ENABLED=false`), không thay đổi Fallback (`homedecor-studio-demo`), Internal Preview (`homedecor-studio-tidb-preview`) hoặc dữ liệu Production.

---

## 1. Kịch bản trình diễn 5–7 phút cho giảng viên

1. **Storefront & Catalog (`~1 phút`)**
   - Mở `/` → `/catalog` → lọc chất liệu, kích thước, phong cách, tìm không dấu.
   - Chỉ rõ nhãn minh bạch Demo/minh họa và tách bạch cổng bản quyền thương mại `ODG-06: 0/47` (`/api/v1/assets/readiness`).
   - Ảnh studio tự host (`src/public/images/products/`, zero CDN, CSP `img-src 'self' data:`) được quản lý qua `src/config/productImageManifest.json` (`sourceType: DEMO_SYNTHETIC_GENERATED`). SKU chưa có file ảnh tự fallback mượt về minh họa vector Fusion.
2. **Chi tiết sản phẩm, Fit Check & Đánh giá (`~1 phút`)**
   - Mở `/san-pham/sofa-vai-bac-au-oslo-3-cho`.
   - Chạy **Kiểm tra độ vừa vặn với tường & lối đi** (căn hộ 2PN / tùy chỉnh).
   - Xem các đánh giá `(Mẫu)` (`verified_purchase=0`) và gửi đánh giá thật sau khi đăng nhập/mua hàng (gửi trùng → `409 DUPLICATE_REVIEW`).
3. **Preview Studio 2.5D (`~1 phút`)**
   - Mở `/studio?combo=COMBO-01` (Fabric.js 7.4.0 tự host, 0 CDN).
   - Kéo thả, xoay sản phẩm, lưu bản phối `draftJson schemaVersion: 2` vào TiDB `hds_public_eval`, tải lại trang vẫn còn nguyên.
   - Nhấn chuyển sản phẩm sang giỏ hàng.
4. **Giỏ hàng, Voucher, Shipping & Checkout (`~1.5 phút`)**
   - Thêm sản phẩm/combo, nhập mã `CHAO2026`, chọn tỉnh `Đà Nẵng` → xem báo giá trực tiếp từ server (BigInt VND).
   - Đặt hàng bằng **`BANK_TRANSFER_QR`** → mở trang chi tiết đơn hiển thị mã **VietQR SVG nội tuyến** có nhãn **`DEMO — KHÔNG CHUYỂN TIỀN THẬT`** (hoặc `PAYOS` Sandbox).
   - Đăng xuất rồi đăng nhập lại phiên mới → đơn hàng và `used_count` voucher vẫn tồn tại bền vững trên TiDB.
5. **Đối soát thanh toán mô phỏng & Quản trị (`~1 phút`)**
   - Đăng nhập tài khoản Admin riêng của Evaluation (`admin-eval@homedecor.local` — mật khẩu lưu cục bộ DPAPI, không công khai).
   - Gọi mô phỏng thông báo Gmail (`POST /api/v1/admin/payments/simulate-gmail-notification`) với đúng mã CK + số tiền → đơn chuyển sang `PAID`, gửi lặp → chống trùng (`DUPLICATE`), lệch tiền → đánh dấu ngoại lệ.
   - Xem KPI, kiểm toán (`audit_logs`), Outbox và xuất CSV an toàn.
6. **Bằng chứng hạ tầng kiểu Production (`~1 phút`)**
   - `/health/ready` → `driver: "mysql"`, `dialect: "tidb"`, `mysql: UP`.
   - `/api/v1/metrics` (không token → `403`; kèm `X-Metrics-Token` → JSON + Prometheus `format=prometheus`) hiển thị `capabilities`, `hds_worker_last_heartbeat_epoch_sec` (đọc bền vững từ `audit_logs` `WORKER_CYCLE_HEARTBEAT`, Zero-DDL!).
   - Khi hoàn tất `GO-B`: trình diễn Redis `429` (`hds-eval:rl`), bucket riêng R2/S3 (upload + `403` trái phép + xóa/TTL), và `node src/worker.js --once`.

---

## 2. Danh sách bằng chứng 8 thành phần (`GO-B` checklist)

| # | Thành phần | Biến môi trường cần bật trên `homedecor-studio-eval` | Lệnh / Tiêu chí PASS |
| --- | --- | --- | --- |
| 1 | TiDB persistence | Đã cấu hình (`hds_public_eval`, 23 bảng `001–005`) | Cold start vẫn đọc đúng SKU/đơn/draft |
| 2 | Upstash Redis riêng | `RATE_LIMIT_STORE=upstash_redis`, `RATE_LIMIT_KEY_NAMESPACE=hds-eval:rl`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (`Sensitive`) | `EVAL_TEST_REDIS_RATE_LIMIT=true` → `429` |
| 3 | S3 / Cloudflare R2 riêng | `PRIVATE_UPLOAD_STORAGE_DRIVER=s3_presigned_http`, `OBJECT_STORAGE_ENDPOINT`, `OBJECT_STORAGE_BUCKET`, `OBJECT_STORAGE_ACCESS_KEY_ID`, `OBJECT_STORAGE_SECRET_ACCESS_KEY` (`Sensitive`), `FEATURE_PRIVATE_ROOM_UPLOAD=true` | Upload ảnh synthetic `≤ 2.5 MB` OK, user khác bị `403`, xóa/purge OK |
| 4 | Secrets riêng | `SESSION_SECRET`, `PAYOS_WEBHOOK_SECRET`, `BANK_WEBHOOK_SECRET`, `METRICS_TOKEN` | Lưu dạng **`Sensitive`** trên Vercel, tách biệt hoàn toàn khỏi Fallback/Preview |
| 5 | PayOS Sandbox | `PAYOS_MODE=simulated`, `PAYOS_LIVE_ENABLED=false` | Chữ ký sai bị từ chối (`401`/`403`), callback hợp lệ cập nhật 1 lần |
| 6 | VietQR + Gmail simulation | `FEATURE_BANK_TRANSFER_QR=true`, `BANK_QR_SIMULATION_ENABLED=true` | QR SVG nội tuyến + Admin simulate → `PAID` đúng 1 lần |
| 7 | Worker & Heartbeat | `node src/worker.js --once` (Zero-DDL qua `audit_logs`) | Exit `0`, ghi `WORKER_CYCLE_HEARTBEAT`, Web Function đọc được epochSec > 0 |
| 8 | Monitoring | `METRICS_TOKEN` (`Sensitive`) | `/api/v1/metrics` chặn `403` khi thiếu token, trả JSON & Prometheus `200` khi hợp lệ |

Chạy bộ kiểm tra nhanh:
```bash
EVAL_BASE_URL=https://homedecor-studio-eval.vercel.app \
EVAL_METRICS_TOKEN="<metrics-token>" \
EVAL_TEST_REDIS_RATE_LIMIT=true \
node ops/scripts/verify_production_like_demo.js
```

> **Lưu ý giới hạn payload serverless:** JSON base64 qua Vercel Function bị giới hạn khoảng `4.5 MB`. Với ảnh phòng test trên Demo qua endpoint JSON hiện tại, nên dùng tệp `≤ 2.5 MB`; luồng Production sẽ nâng cấp sang presigned PUT trực tiếp lên R2/S3.
>
> **AI Vision:** Giữ tắt (`FEATURE_AI_VISION=false`) — không giả lập tính năng AI chưa tích hợp model thật.
