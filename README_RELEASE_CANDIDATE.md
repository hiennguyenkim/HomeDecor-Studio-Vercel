# HomeDecor Studio — Production Release Candidate (`hds-prod-release-candidate`)

> **Updated Handover Entry Point:** See [README.md](./README.md), [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), and [docs/RELEASE_NOTES.md](./docs/RELEASE_NOTES.md) for current `HDS-FINAL-07` setup, test commands (`npm test` runs suites `01..11`, `53` tests; `npm run test:live-mysql` runs `06.1..06.11`, `11` tests), and handover documentation. The sections below retain the historical `GOLD RC` + `HDS-FINAL-01` snapshot record.


> **GOLD RC Status:** `GOLD RC — ACCEPTED / DEMO READY` (Real MySQL 8.4.13 qualified over TLSv1.3)
> **HDS-FINAL-01 Status:** `ENGINEERING DELIVERABLES COMPLETE IN ISOLATED RC — PRODUCTION RELEASE BLOCKED ON EXTERNAL INPUTS`
> **Workspace Path:** `E:\HocTapNam3\Thương Mại Điện Tử\hds-prod-release-candidate\` (strictly isolated outside `HomeDecor-Studio/`)
> **Dependency Pin Baseline:** `ejs@3.1.10`, `express@4.22.3`, `helmet@7.2.0`, `mysql2@3.27.0`, `zod@4.6.7`

---

## 1. Quickstart (Reproducible Local Verification)

```powershell
Set-Location -LiteralPath 'E:\HocTapNam3\Thương Mại Điện Tử\hds-prod-release-candidate'

# 1. Clean dependency installation from lockfile
npm ci --omit=optional

# 2. Verify MySQL 8.4 DDL migrations, rollbacks & schema invariants
npm run migrate:dry-run

# 3. Run full automated offline test suites (historical HDS-FINAL-01: 25 tests / 6 suites; current: 53/53 across suites 01..11)
npm test

# 4. Run ODG-06 commercial asset gate verifier (reports honest 0/47 BLOCKED until licensed assets exist)
npm run verify:odg06

# 5. Run dual security audits
npm audit
npm audit --omit=optional
```

### Running Against Live Disposable MySQL 8.4 (`hds_rc_disposable_test`, TLSv1.3 + DPAPI)

```powershell
# Load least-privilege hds_rc_app DPAPI credential into current process only, then run:
#   npm run test:live-mysql   (historical HDS-FINAL-01: 8/8; current: 11/11 covering 06.1..06.11 over TLSv1.3)
#   npm start                 (live storefront + Preview Studio 2.5D + Admin on STORAGE_DRIVER=mysql)
```

---

## 2. Implemented Engineering Deliverables (`GOLD RC` + `HDS-FINAL-01`)

| Workstream | Delivered Artifacts | Status |
| :--- | :--- | :--- |
| **Runtime, TLS-01, DEP-01 (`mysql2@3.27.0`)** | `src/config/env.js`, `mysqlTls.js` (RFC 8446 TLS 1.3 PSK verified pool identity), `dbPool.js`, `dbTransaction.js`, `mysqlReadinessService.js` | **VERIFIED** (`TLSv1.3`, pinned CA, `verifyIdentity=true`) |
| **Database & Real MySQL 8.4 Persistence** | `database/migrations/001..003`, `rollbacks/001..003_down.sql`, `seeds/001_canonical_catalog_seed.sql`, `database/migrate.js`, `src/repositories/mysqlStoreRepository.js` | **VERIFIED ON MYSQL 8.4.13** (`20` tables, `2` XOR triggers, rollback `0` leftover + re-migrate) |
| **Commerce, Concurrency & State Machine** | Catalog (20 SKUs + LIKE escape), 6 Curated Combos, Cart/Combo dissolve/LIFO, COD & PayOS Checkout, 10/3 Oversell Race, 10-way Idempotency Burst, 5-way Cancel Double-Restore Guard, Outbox RC-03 CAS + DLQ, Webhooks RC-05 | **VERIFIED ON MYSQL 8.4.13 + LIVE CHROMIUM E2E** (`8/8` E2E, `0` console/CSP/HTTP errors) |
| **Preview Your Space 2.5D Studio** | HTML5 `<canvas>`, Wall Fit Check, Draft CRUD in MySQL `room_drafts`, Preset-filtered Purchase Handoff, ADR-LOCK-06 upload validator, `uploaded_rooms` XOR triggers + Admin TTL purge | **VERIFIED ON MYSQL 8.4.13** (`AR/VR`, `GLB`, `Cloud AI Vision` strictly excluded) |
| **PayOS Live Adapter & Finance Reconciliation** | `src/infra/payosLiveAdapter.js` (fail-closed until `PAYOS_LIVE_ENABLED=true` + Finance signoff + credentials), `src/services/reconciliationService.js` (whole-VND BigInt settlement report, formula-safe CSV, Admin resolve) | **CODE & LIVE MYSQL VERIFIED** (**Live PayOS activation BLOCKED on credentials & Finance signoff**) |
| **Law 91/2025 Privacy Controls** | `consent_audit_logs`, `GET /api/v1/auth/privacy-export` (secret-free DSAR), `POST /api/v1/auth/consent/withdraw` | **CODE & LIVE MYSQL VERIFIED** (**Formal Legal signoff BLOCKED**) |
| **ODG-06 Commercial Asset Verifier** | `ops/scripts/verify_odg06_assets.js` (enforces 47 slots, PNG alpha on T04 cutouts, rejects academic/placeholder substitutes) | **TOOL VERIFIED** (**0/47 Commercial Assets — BLOCKED**) |
| **Production Security, Ops & Release Manifest** | `Dockerfile` (non-root, exec-form `SIGTERM`), `ops/nginx/homedecor-studio.conf` (Condition A strip/overwrite `X-Request-Id`), `ops/systemd/homedecor-studio.service`, `ops/monitoring/alerts.yml`, `/api/v1/metrics?format=prometheus`, `ops/scripts/backup_mysql.{ps1,sh}`, `restore_mysql.{ps1,sh}`, `ops/PRODUCTION_CANDIDATE_MANIFEST.json` | **ARTIFACTS & LIVE MYSQL BACKUP VERIFIED** (**Live Linux host / Reverse Proxy verification BLOCKED**) |

---

## 3. External Blockers Preventing `PRODUCTION READY`

See `ops/PRODUCTION_CANDIDATE_MANIFEST.json` for the canonical blocker list:
1. **`ODG-06` (`0/47`):** Commercial licensed 2.5D assets and provenance evidence not yet supplied.
2. **PayOS Live & Finance Reconciliation:** Live merchant credentials, webhook setup, and Finance signoff pending.
3. **PO Business Decisions:** `PO-PROD-01..10`, `T9` (`COMPLETED -> REFUNDED`, kept locked `409`), and `CANCELLED -> PAID` (kept locked `409`).
4. **Legal Signoff:** Formal legal approval for Law `91/2025/QH15` & Decree `356/2025/NĐ-CP`.
5. **Production Infrastructure & Promotion:** Linux host real `SIGTERM` test, live Reverse Proxy test, Final Production DDL approval, and explicit promotion authorization outside isolated RC.
