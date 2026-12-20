# HomeDecor Studio — Full-Stack B2C E-Commerce & Preview Your Space 2.5D

[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933)](#prerequisites)
[![MySQL 8.4 / TiDB](https://img.shields.io/badge/DB-MySQL%208.4%20%2F%20TiDB-00758F)](#mysql-84-setup-and-migrations)
[![Tests](https://img.shields.io/badge/Tests-110%2F110%20PASS-2f5d46)](#testing-and-verification)
[![Dependencies](https://img.shields.io/badge/npm%20audit-0%20vulnerabilities-2f5d46)](#testing-and-verification)

> **Status:** `FULL PRODUCT — PUBLIC EVALUATION DEMO LIVE (110/110 TESTS PASS)` *(Public Evaluation: [homedecor-studio-eval.vercel.app](https://homedecor-studio-eval.vercel.app) · Fallback: [homedecor-studio-demo.vercel.app](https://homedecor-studio-demo.vercel.app))*
> **Not Production-Released:** External commercial blockers (`ODG-06` 0/47 licensed assets, `PayOS Live`, real merchant VietQR, `Private Room Upload` server flag, `AI Vision`, formal Legal sign-off, and Linux Reverse Proxy/SIGTERM verification) remain explicitly **`BLOCKED`** — see [Known Limitations & External Blockers](#known-limitations-and-external-blockers).

HomeDecor Studio is a Node.js (Express + EJS + MySQL 8.4 / TiDB Cloud Serverless) B2C furniture e-commerce application with the **Fusion Editorial Design System** (self-hosted Vietnamese `.woff2` fonts, zero external CDNs), integrated **Preview Your Space 2.5D Studio** (**Fabric.js 7.4.0**), **VietQR Demo** (zero-dependency pure-JS inline SVG QR), **manual Voucher coupons**, **Product Reviews & Ratings**, and **zone-based Demo Shipping Fee calculation**.

---

## Core Capabilities

- **Customer Storefront (Fusion UI):** Editorial hero, live Material Studio synced with Bento 7/5/5/7 cards, self-hosted `Be Vietnam Pro` & `Cormorant Garamond` `.woff2` fonts, friendly slug URLs (`/san-pham/:slug`), diacritic-insensitive Vietnamese search (`LIKE ... ESCAPE '\\'`), horizontal desktop filter bar (category, style, 16 localized product types, **material**, **length/depth/height cm**, price range VND, in-stock), sort, pagination, Product Detail + matching color swatch & variant preview + Wall Fit Check + **Product Reviews & Ratings** (1–5★, verified buyer badge, XSS-safe), Curated Combos (6 combos with pro-rata whole-VND discount transparency).
- **Account & Privacy:** Registration with Law `91/2025/QH15` consent ledger, login lockout, session rotation on login & password change, `bcryptjs` hashing + transparent legacy `scrypt` rehash, profile & password management, DSAR JSON export, consent withdrawal.
- **Cart, Vouchers, Shipping, Checkout & Orders:** Authenticated cart CRUD + matching `productType` SVG thumbnails + stock clamping, combo add/dissolve/LIFO, **manual Voucher coupons (`CHAO2026`, `HOMEDECOR10`, `FREESHIP`)** with live `/checkout` quote preview, **zone-based Demo Shipping Fee** (`TP.HCM / Hà Nội` free, near provinces `150.000 ₫`, nationwide `250.000 ₫`), whole-VND `BigInt` pricing, Checkout idempotency (`Idempotency-Key`), **COD**, **PayOS Simulated Sandbox** (`15m` TTL), and **VietQR Demo** (pure-JS inline QR SVG, copy ref/payload, Bank Webhook/Gmail Parser simulation), order history/detail, Vietnamese status timeline (Customer hides Admin JSON), strict state machine `T1..T8` (`T9` locked `409`).
- **Preview Your Space 2.5D Studio (`Fabric.js 7.4.0`):** Preload from PDP (`?productId=`) or Curated Combo (`?combo=COMBO-XX`), room presets, wall-scale calculation (`pxPerCm = viewportWidth / roomWidthCm`), distinct color tones per furniture type, drag/rotate/scale/z-order, keyboard shortcuts, local room image magic-byte validation (`<= 5,000,000` bytes), autosave cleared on logout, `draftJson schemaVersion: 2` (v1 compatible), and preset-stripped handoff to cart.
- **Administration (`/admin`, `/admin/customers`):** RBAC-protected KPIs (`4×2` grid), **Product SKU & Category CRUD/Soft-Delete**, **Voucher / Coupon CRUD & toggle**, **Read-Only Customer List & Detail**, inventory adjustments with flash toast & audit log, order transitions, manual PayOS reconciliation (`ADR-06`), Bank QR & Gmail simulation ledger (`TEST / SIMULATED`), Finance settlement report (JSON & formula-safe CSV), Webhook/Outbox DLQ monitoring, and filtered Audit Logs.
- **SEO & Responsive UI:** Friendly slug URLs (`/san-pham/:slug` + backward-compatible `/products/:id`), per-page `<title>`, `<meta name="description">`, `<link rel="canonical">`, Open Graph (`og:*` + local `og:image` `/og-homedecor.svg`), `noindex, nofollow` on private routes, `/robots.txt`, `/sitemap.xml` (active slug URLs only), SVG favicon, `?v=` cache-busting, mobile hamburger menu (`67px`), and verified `0px` horizontal overflow at `1280×800` & `390×844`.
- **Security & Operations:** Helmet strict CSP (zero inline script/style/onclick), CSRF protection, rate limiting (Upstash Redis fail-closed in Production), secret/PII-redacted structured logging, UUIDv4 correlation IDs, MySQL/TiDB TLS `VERIFY_IDENTITY` + pinned CA, `SELECT ... FOR UPDATE` ascending SKU locking, Transactional Outbox (`FOR UPDATE SKIP LOCKED` + CAS fencing token), dedicated background worker (`src/worker.js`), Prometheus metrics endpoint (`/api/v1/metrics`), Dockerfile (`node:24-slim`), Nginx, systemd, and TiDB backup/migration scripts (`001..004` + proposed `005`).

---

## Tech Stack

- **Runtime:** Node.js `>= 22` (CommonJS)
- **Pinned dependencies (`package-lock.json`):** `express@4.22.3`, `ejs@3.1.10`, `helmet@7.2.0`, `mysql2@3.27.0`, `bcryptjs@3.0.3`, `fabric@7.4.0`, `zod@4.6.7`
- **Database:** MySQL `8.4+` InnoDB / TiDB Cloud Serverless, `utf8mb4_unicode_ci`, session timezone `+07:00` (`Asia/Ho_Chi_Minh`)
- **Test runner:** Built-in `node:test` + `node:assert/strict` (zero extra dev dependencies)

---

## Project Structure

```text
.
├── database/
│   ├── migrate.js                      # Migration validator / --dry-run / checksum runner
│   ├── migrations/001..003_*.sql       # 20 InnoDB tables & 2 BEFORE triggers (uploaded_rooms XOR)
│   ├── rollbacks/001..003_down.sql     # Reverse rollback scripts
│   └── seeds/001_canonical_catalog_seed.sql
├── docs/
│   ├── ARCHITECTURE.md                 # System design, schema, state machine, security & contracts
│   └── RELEASE_NOTES.md                # Milestone history & handover checklist
├── ops/
│   ├── nginx/homedecor-studio.conf     # Reverse proxy hardening (Condition A)
│   ├── systemd/                        # App & worker service units (SIGTERM)
│   ├── monitoring/alerts.yml
│   ├── scripts/                        # Backup/restore (.ps1/.sh) & ODG-06 asset verifier
│   └── PRODUCTION_CANDIDATE_MANIFEST.json
├── src/
│   ├── app.js, server.js, worker.js
│   ├── config/                         # env validation, TLS, dbPool, timezone, seed data
│   ├── controllers/                    # healthController, apiController, webController
│   ├── domain/                         # money, state machine, fit check, serializer, couponAndShipping, simpleQrSvg, vietQrAndBankRef
│   ├── infra/                          # cryptoSecurity, dbTransaction, advisoryLock, payosLiveAdapter, distributedRateLimitStore, gmail/bank adapters
│   ├── middlewares/                    # auth, csrf, session, rateLimit, correlationId, errorHandler
│   ├── public/                         # css/(fonts,studio).css, fonts/*.woff2, js/(app,studio,fusion).js, favicon.svg, og-homedecor.svg
│   ├── repositories/                   # memoryStoreRepository.js & mysqlStoreRepository.js
│   ├── routes/index.js
│   ├── services/                       # catalog, cart, checkout, payment, studio, admin, reconciliation, commerceExtras
│   ├── views/                          # SSR EJS views & partials (Fusion Editorial UI)
│   └── workers/backgroundWorker.js
├── tests/
│   ├── 01..11_*.test.js                # Core runtime, SQL contracts, integrations, concurrency, ops, Wave A/B, DEF-01..10, FINAL-03/04/05 (53 tests)
│   ├── 12..19_*.test.js                # Vercel adapter, VietQR, TiDB compatibility, Bank QR E2E, race matrix, mig004 runner, prod hardening (49 tests)
│   ├── 20_ecommerce_extras_and_seo.test.js  # Vouchers, reviews, zone shipping, SEO slugs & og:image (2 tests)
│   ├── _helpers.js
│   └── live_mysql84/06_live_mysql84_qualification.test.js  # Live MySQL 8.4 tests (06.1..06.11)
├── api/index.js                        # Vercel serverless entry (Fluid Compute)
├── scripts/prepare-vercel-static.js    # Populates public/ + vendor/fabric.min.js
├── vercel.json
├── .env.example
├── .gitignore
├── Dockerfile
└── package.json
```

---

## Prerequisites

- Node.js `>= 22.0.0` and npm
- Optional (for persistent SQL mode & live qualification): **MySQL `8.4+`** or **TiDB Cloud Serverless** with TLS enabled and a pinned public CA PEM stored **outside** the repository

---

## Quick Start (Clean Install — In-Memory Mode)

Runs immediately without MySQL using the isolated transactional in-memory adapter (`STORAGE_DRIVER=memory`):

```bash
# 1. Install pinned dependencies cleanly
npm ci --omit=optional

# 2. Validate SQL migrations, rollbacks & schema invariants (offline)
npm run migrate:dry-run

# 3. Run ALL 21 offline test suites (01..21 — 110 tests)
npm test

# 4. Start storefront locally on http://127.0.0.1:3100
npm start
```

> **Note:** Default non-production test accounts seeded **only** when `NODE_ENV !== 'production'` and `STORAGE_DRIVER=memory` are shown on `/auth/login` (`customer@homedecor.local` / `CustomerRC#2026!` and `admin@homedecor.local` / `AdminRC#2026!`). Production mode disables default account seeding.

---

## MySQL 8.4 Setup and Migrations

Copy `.env.example` to `.env` (gitignored) and provide runtime values **without** committing secrets:

```ini
NODE_ENV=development
HOST=127.0.0.1
PORT=3100
STORAGE_DRIVER=mysql
DB_ENABLED=true
DB_REQUIRE_SCHEMA=true
DB_HOST=127.0.0.1
DB_PORT=3306
DB_NAME=hds_rc_disposable_test
DB_USER=hds_rc_app
DB_PASSWORD=<load-at-runtime-from-secret-manager-or-dpapi>
DB_SSL=true
DB_SSL_CA_PATH=<absolute-path-outside-repo-to-ca-pem>
DB_SSL_VERIFY_IDENTITY=true
SESSION_SECRET=<random-32-plus-char-secret>
PAYOS_MODE=simulated
PAYOS_WEBHOOK_SECRET=<sandbox-webhook-secret>
FEATURE_PRIVATE_ROOM_UPLOAD=false
FEATURE_AI_VISION=false
```

### Database Provisioning & Migration Rules
1. Create a dedicated disposable/target database with `utf8mb4` / `utf8mb4_unicode_ci`.
2. Create separate least-privilege accounts (`hds_rc_migrator` for DDL/seed, `hds_rc_app` for DML only — `REQUIRE SSL`, no `SUPER`).
3. Apply `database/migrations/001..003_*.sql` in order using `database/migrate.js`, then `database/seeds/001_canonical_catalog_seed.sql`.
4. Verify `20` InnoDB tables, `2` BEFORE triggers on `uploaded_rooms`, and session timezone `+07:00`.
5. Keep `log_bin_trust_function_creators = OFF` after migration completes (on binary-logged MySQL 8.4 instances, create triggers under approved DBA procedure).

### Running Server & Background Worker (MySQL Mode)

```bash
# Start HTTP server (with graceful shutdown)
npm start

# Run background worker once (outbox drain, PayOS 15m expiry, upload TTL purge, expired session cleanup)
npm run worker:once

# Run background worker continuously
npm run worker
```

Health & observability endpoints:
- `GET /health/live` — process liveness (independent of MySQL)
- `GET /health/ready` — verifies runtime timezone and authenticated MySQL readiness
- `GET /api/v1/metrics` — runtime & worker counters (supports `?format=prometheus`, gated by `METRICS_TOKEN` when configured)

---

## Testing and Verification

```bash
# Offline test suites 01..21 (110 tests: runtime/security, SQL contracts, integrations, concurrency, ops, Wave A/B, DEF-01..10, draftJson v2, Vercel/TiDB/Bank QR/hardening, vouchers, reviews, shipping zones, SEO slugs, migration 005 & Redis namespace)
npm test

# Targeted offline subsets defined in package.json
npm run test:unit          # suites 01, 02, 06
npm run test:integration   # suites 03, 04, 07
npm run test:resilience    # suite 05

# Dependency security audits (runtime dependencies and full lockfile without optional deps)
npm audit --omit=dev
npm audit --omit=optional

# Migration SQL checksum, rollback & schema invariant dry-run (offline, no DB writes)
npm run migrate:dry-run

# Single-pass background worker (outbox drain, PayOS 15m expiry, upload TTL purge, expired session cleanup)
npm run worker:once

# Commercial asset gate verifier (reports honest 0/47 BLOCKED until licensed assets are supplied)
npm run verify:odg06

# Live MySQL 8.4 integration & concurrency qualification (06.1..06.11 — 11 tests; requires RUN_LIVE_MYSQL84_TESTS=true + MySQL TLS env vars)
npm run test:live-mysql
```

Live MySQL 8.4 qualification (`tests/live_mysql84/06_live_mysql84_qualification.test.js`) covers `06.1..06.11`: parameterized SQL runtime & TLS readiness (`06.1`), commerce CRUD & ACID (`06.2`), `10/3` oversell race (`06.3`), 10-way idempotency & 5-way cancel double-restore guard (`06.4`), PayOS sandbox webhooks `RC-05` (`06.5`), Outbox `CAS` fencing & DLQ replay (`06.6`), Studio drafts & `uploaded_rooms` XOR triggers (`06.7`), Finance Reconciliation, DSAR & TTL purge (`06.8`), official PayOS v2 `data` conformance (`06.9`), Wave A/B Zero-DDL, `scrypt -> bcryptjs` rehash, `ADR-06` manual reconcile & `GET_LOCK` worker (`06.10`), and legacy `draftJson v1` read invariance → explicit `PUT` upgrade to `v2` with safe teardown (`06.11`).

---

## Demo Walkthrough

1. **Customer Journey:** `/auth/register` (with privacy consent) → `/catalog` (search Vietnamese keywords + filter `material`, `minLengthCm`/`maxLengthCm`, price, sort) → `/san-pham/sofa-vai-bac-au-oslo-3-cho` (color swatches, Wall Fit Check & Reviews) → `/combos` → `/cart` (update qty + apply voucher `CHAO2026` / `HOMEDECOR10` / `FREESHIP`) → `/checkout` (zone shipping fee quote + COD, PayOS Simulated Sandbox, or VietQR Demo when enabled) → `/orders` & Order Detail (sanitized Vietnamese timeline, `noindex`).
2. **Preview Studio Journey:** `/studio?combo=COMBO-01` → place `p-01` (`220×82cm`) → rotate `+15°` ×2 → scale up (`242×90cm`) → layer up/down → save draft → reload (persisted) → update draft (`PUT`) → reload → handoff commercial SKUs to cart.
3. **Admin Journey:** `/auth/login` (Admin) → `/admin` (KPIs, Category & Product CRUD/soft-delete/restore, **Voucher** CRUD/toggle, Stock adjustment, Order transitions `T1..T8`, Finance Reconciliation JSON/CSV, Webhook/Outbox DLQ, Audit filters) → `/admin/customers` & Customer Detail (read-only safe fields).

---

## Preview Studio Draft Persistence Contract (`draftJson schemaVersion: 1` & `2`)

To enforce privacy and prevent arbitrary payloads, `src/domain/canvasDraftSerializer.js` applies strict whitelists (max `100` items, max `65,536` bytes; prototype, PII, image/URI, and unknown keys rejected fail-closed):
- **Legacy `schemaVersion: 1` (read-compatible):** `roomPresetId`, `roomWidthCm`, and per item: `isPreset`, `productId` (or `presetObjectCode`), `xRatio`, `yRatio`, `widthCm`, `heightCm`. Opening a `v1` draft never auto-overwrites it; defaults `rotationDeg = 0°` and layer order from array order.
- **Current `schemaVersion: 2` (written on save/update/autosave):** all `v1` fields plus:
  - `rotationDeg`: finite number, `0 <= value < 360`, up to `2` decimal places (fractional angles preserved; `NaN`/`Infinity`/out-of-range/`>2` decimals rejected).
  - `zIndex`: unique contiguous integer sequence `0..n-1` (max `99`); `0` is lowest persisted object, `n-1` is highest. Fixed room background/decor layers are excluded and always render beneath persisted objects.
- **Never persisted:** uploaded room images, base64 data URLs, labels, PII, or session/money fields.

---

## Known Limitations and External Blockers

The following items are **intentionally fail-closed or out of scope** and prevent declaring `PRODUCTION READY`:

1. **`ODG-06` Commercial Assets (`0/47`):** UI uses unqualified schematic SVG/canvas placeholders until licensed commercial artwork and provenance records are supplied.
2. **PayOS Live (`OFF`):** `PAYOS_MODE=simulated` only; live merchant credentials, live webhook routing, and Finance sign-off are pending.
3. **Private Room Upload (`OFF`):** `FEATURE_PRIVATE_ROOM_UPLOAD=false`; server-side room image storage remains gated pending Security & Legal sign-off.
4. **AI Vision (`OFF`):** `FEATURE_AI_VISION=false` (deferred per `ADR-PROD-06`).
5. **Business & Legal Approvals:** Pending formal Legal sign-off (Law `91/2025/QH15`, Decree `356/2025/NĐ-CP`) and PO decisions on `T9` (`COMPLETED -> REFUNDED`, locked `409`) and `CANCELLED -> PAID` (locked `409`).
6. **Production Infrastructure:** Live Linux host `SIGTERM` test, live Reverse Proxy strip/overwrite `X-Request-Id` test, and final Production deployment authorization are external operational tasks.
7. **Demo persistence for extras (proposed migration `005`):** Manual voucher codes (`CHAO2026`, `HOMEDECOR10`, `FREESHIP`), product reviews, and zone-based shipping fees are implemented and tested end-to-end; newly created vouchers/reviews run in-process (`commerceExtrasService.js`) while SQL tables stay on frozen migrations `001..004` (`docs/proposed_migrations/005_coupons_reviews_and_shipping.sql` is ready for DBA approval).
