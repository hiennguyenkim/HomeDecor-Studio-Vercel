# HomeDecor Studio — Vercel Deployment & PayOS Live Readiness (`HDS-VERCEL-01`)

> **Isolated Workspace:** `hds-vercel-deploy/` (derived from frozen academic release commit `73648e4`).
> **Current Gate:** **`VERCEL PREVIEW & REMOTE MYSQL PENDING CREDENTIALS`** · **`PAYOS LIVE BLOCKED (MERCHANT / LEGAL / DDL 004)`**.

---

## 1. Phase A — Vercel Compatibility Matrix

| Component | Baseline (`73648e4`) | Impact on Vercel | Status in `hds-vercel-deploy/` |
| :--- | :--- | :--- | :--- |
| Express entrypoint (`src/server.js`) | Exports `createRuntime()` only | Vercel needs a default/exported callable `(req, res)` handler without `server.listen()` | **Solved** (`api/index.js` lazy singleton warm reuse) |
| Static assets (`express.static()`) | Served from `src/public` & `/vendor/fabric.min.js` | Vercel Functions ignore `express.static()`; serve static assets from top-level `public/**` | **Solved** (`scripts/prepare-vercel-static.js` -> `npm run build`) |
| EJS views (`src/views/**`) | Dynamic `res.render()` | NFT tracer may miss templates | **Solved** (`vercel.json` `includeFiles: "src/views/**"`) |
| Node runtime | `engines.node >= 20` | Node 20 deprecated on Vercel (Oct 2026) | **Solved** (`engines.node >= 22.0.0`, Fluid Compute default) |
| MySQL TLS CA (`mysqlTls.js`) | File path `DB_SSL_CA_PATH` only | Serverless deployments pass CA via env var | **Solved** (`DB_SSL_CA_PEM` / `DB_SSL_CA_PEM_BASE64`, private keys rejected) |
| Proxy & cookies | `TRUST_PROXY=false` default | Behind Vercel edge proxy needs hop count `1` & HTTPS cookies | **Ready** (set `TRUST_PROXY=1`, `COOKIE_SECURE=true`, keep `TRUST_UPSTREAM_REQUEST_ID=false`) |
| DB pool size (`dbPool.js`) | `FIXED_CONNECTION_LIMIT=10` | Scale-out across `N` warm instances multiplies connections (`10 × N`) | **Tracked** — size managed MySQL `max_connections` accordingly (or add proxy/serverless limit before heavy traffic) |
| Request body cap | `UPLOAD_REQUEST_BODY_LIMIT=8mb` | Vercel Functions cap request/response bodies at `4.5 MB` | **Unaffected while `FEATURE_PRIVATE_ROOM_UPLOAD=false`** (use direct object-storage upload before enabling) |
| Background worker (`src/worker.js`) | Infinite `30s` `setInterval()` | Never run inside HTTP handlers on serverless | **Separated** (`worker/Dockerfile` — see Section 3) |
| PayOS Live (`paymentGatewayService.js`) | Fails closed `503 ZERO_DDL_PAYMENTS_SCHEMA_LIMITATION` | `payments` lacks `'PAYOS_LIVE'` ENUM & link columns; `returnUrl` defaulted to `example.vn` | **Draft ready** (`docs/proposed_migrations/004_*.sql` NOT applied; `APP_BASE_URL` supported) |

---

## 2. Phase C — Remote MySQL 8.4 Requirements (NO localhost)

1. Provision a **dedicated managed MySQL 8.4** instance (do NOT expose the local academic/RC DB to the internet).
2. Enforce **TLS with full CA verification** (`DB_SSL=true`, `DB_SSL_VERIFY_IDENTITY=true`, `DB_SSL_REJECT_UNAUTHORIZED=true`, `DB_ALLOW_PUBLIC_KEY_RETRIEVAL=false`). Supply the provider's public CA via **`DB_SSL_CA_PEM`** or **`DB_SSL_CA_PEM_BASE64`**.
3. Create **two separate accounts**:
   - `hds_migrator`: DDL/seed only (never placed in Vercel runtime env).
   - `hds_app`: least-privilege DML (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) with `REQUIRE SSL`.
4. Run `001..003` + `seeds/001_canonical_catalog_seed.sql` ONLY after separate DB approval; verify `20` tables, `2` XOR triggers on `uploaded_rooms`, `+07:00`.
5. Plan automated daily backups + point-in-time restore drill before accepting live traffic.

---

## 3. Phase D — Background Worker Options

| Option | Cadence | Preview Support | Notes |
| :--- | :--- | :--- | :--- |
| **Independent Managed Node Worker** (`docker build -f worker/Dockerfile .`) | Exact `30s` | **Yes** | Recommended for full parity with `src/worker.js` + `GET_LOCK` |
| **Vercel Daemons** (*Public Beta*) | Continuous `30s` | **No (Prod only)** | Declare under top-level `daemons` with `"root": "."`, `"entrypoint": "worker/Dockerfile"`. Hobby counts running hours against monthly quotas |
| **Vercel Schedules** (*Public Beta*) | `>= 15m` Hobby / `>= 1m` Pro | Opt-in per branch | Wraps `worker.runCycle()` (`--once`) in a private `schedule/v1beta` function (no public URL) |

---

## 4. Vercel Preview Demo Environment Variables (Phase F — Simulated PayOS)

```ini
NODE_ENV=production
APP_BASE_URL=https://<your-vercel-domain>
TRUST_PROXY=1
TRUST_UPSTREAM_REQUEST_ID=false
COOKIE_SECURE=true
SESSION_SECRET=<32+ random bytes>
STORAGE_DRIVER=mysql
DB_ENABLED=true
DB_REQUIRE_SCHEMA=true
DB_HOST=<managed-mysql-host>
DB_PORT=3306
DB_NAME=<dedicated-mysql-schema>
DB_USER=<least-privilege-app-user>
DB_PASSWORD=<secret>
DB_SSL=true
DB_SSL_CA_PEM_BASE64=<base64-public-ca-pem>
DB_SSL_VERIFY_IDENTITY=true
PAYOS_MODE=simulated
PAYOS_LIVE_ENABLED=false
PAYOS_WEBHOOK_SECRET=<random-secret>
FEATURE_PRIVATE_ROOM_UPLOAD=false
FEATURE_AI_VISION=false
```

---

## 5. Phase E & G — PayOS Live Activation Gate (NOT ENABLED)

PayOS does **not** offer a separate staging/sandbox API: test calls on verified accounts execute against **real production money**. Before setting `PAYOS_MODE=live` / `PAYOS_LIVE_ENABLED=true`:

1. Authorized adult / registered business entity completes PayOS KYC, receiving bank account, and merchant approval.
2. Finance & Legal sign-off documented (`FINANCE_LIVE_SIGNOFF_REF`), plus refund/reconciliation SOP and Law `91/2025/QH15` compliance review.
3. DBA approves & tests the **single unified migration** `docs/proposed_migrations/004_unified_payments_bank_qr_and_payos_live.sql` (and `004_down.sql` rollback) covering **both** `PAYOS_LIVE` and `BANK_TRANSFER_QR` (`payment_reference`, `payment_link_id`, `payos_order_code`, `checkout_url`, `qr_code`, `bank_bin`, `beneficiary_account_masked`, `reconciliation_source`, `expires_at`, plus `bank_payment_notifications` for cross-source Gmail + Webhook deduplication).
4. Wire repository persistence & checkout route selection for `BANK_TRANSFER_QR` (and the 5 PayOS Live columns) alongside `004` approval.
5. For `BANK_TRANSFER_QR`: prefer HMAC-verified bank webhook (`src/infra/bankWebhookAdapter.js`) where bank account/QR type is eligible (verify SePay/VietQR limitations on static NAPAS QR / VA terminals!), and configure dedicated Gmail notification mailbox (`src/infra/gmailReconciliationAdapter.js`, read-only OAuth scope `gmail.readonly`, Pub/Sub push + polling fallback). Both sources enter `src/services/unifiedPaymentVerificationEngine.js`.
6. Configure PayOS webhook endpoint `https://<domain>/api/v1/webhooks/payos/v2` and verify signed HMAC `data` check, exact BigInt amount match, duplicate event NOOP, and that `returnUrl` NEVER auto-marks `PAID`.
7. Execute authorized low-value real-money E2E test with the legally responsible account holder, then reconcile and verify refund workflow.
