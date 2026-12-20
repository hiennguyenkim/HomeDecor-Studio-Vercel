# Hướng Dẫn An Toàn: Gmail OAuth `gmail.readonly` & QR Ngân Hàng (Môi Trường Riêng Tư)

> **Quy tắc bảo mật bắt buộc:**
> - **KHÔNG** đặt mã QR nhận tiền thật trên link công khai (`homedecor-studio-eval.vercel.app`) nếu bạn không muốn lộ số tài khoản ngân hàng — chuẩn **EMVCo/VietQR** luôn mã hóa `BIN + số tài khoản` trực tiếp bên trong ảnh QR.
> - **KHÔNG** gửi mật khẩu Gmail chính, mật khẩu ngân hàng, OTP, PIN hay token OAuth qua chat/Git.
> - **Public Evaluation Demo (`homedecor-studio-eval`)** luôn giữ **QR synthetic** (`970436` / `000011112222`) + **Gmail simulation** để giảng viên trải nghiệm an toàn.

---

## 1. Khi muốn tự test nhận tiền thật + đọc Gmail thật (môi trường riêng tư SSO ON)

Chỉ cấu hình trên **môi trường riêng tư** (`homedecor-studio-tidb-preview` có bật Vercel SSO, hoặc chạy cục bộ trên máy cá nhân) với **tài khoản ngân hàng phụ ít tiền**.

### Bước A — Tạo Google OAuth 2.0 `gmail.readonly` (không dùng mật khẩu)
1. Dùng một **Gmail phụ riêng** chỉ nhận email biến động số dư ngân hàng.
2. Vào Google Cloud Console → tạo project test → bật **Gmail API**.
3. Cấu hình **OAuth consent screen** (External / Testing, thêm Gmail phụ vào **Test users**).
4. Tạo **OAuth Client ID** (Web application) với scope hẹp duy nhất:
   ```
   https://www.googleapis.com/auth/gmail.readonly
   ```
5. Lấy `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`, và `GMAIL_OAUTH_REFRESH_TOKEN` (thông qua OAuth Playground hoặc script cục bộ).

### Bước B — Cấu hình biến môi trường **`Sensitive`** trên Vercel (SSO ON)
Không lưu trong `.env` Git hay gửi plaintext qua chat — nhập trực tiếp ở **Settings → Environment Variables → Type: `Secret / Sensitive`**:
- `FEATURE_BANK_TRANSFER_QR=true`
- `BANK_QR_SIMULATION_ENABLED=false` (khi test thật)
- `BANK_QR_BIN=<6 số BIN ngân hàng phụ>`
- `BANK_QR_ACCOUNT_NUMBER=<số tài khoản phụ>`
- `BANK_EMAIL_TRUSTED_SENDERS=<email gửi biến động số dư của ngân hàng>`
- `GMAIL_API_SYNC_ENABLED=true`
- `GMAIL_OAUTH_CLIENT_ID=<client-id>`
- `GMAIL_OAUTH_CLIENT_SECRET=<client-secret>`
- `GMAIL_OAUTH_REFRESH_TOKEN=<refresh-token>`

Adapter [gmailOidcAndApiClient.js](../src/infra/gmailOidcAndApiClient.js) chỉ đọc metadata/snippet tối thiểu của email từ sender đáng tin cậy và đối soát qua `bankWebhookAdapter` / `paymentReconciliation` (chống trùng `txId`, khớp đúng `amount` + `paymentReference`).
