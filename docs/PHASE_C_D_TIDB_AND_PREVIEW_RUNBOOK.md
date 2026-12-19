# Runbook — Phase B..F (`HDS-VERCEL-FREE-03`: TiDB Cloud Starter + Vercel Preview)

> **Security Rule:** NEVER paste DB passwords, connection strings, CA private keys, or OAuth tokens into chat or Git. Enter secrets ONLY in local shell env vars (ephemeral) or Vercel Dashboard **Preview** environment variables.

## 1. Create TiDB Cloud Starter Cluster (`$0/month`)
1. Open https://tidbcloud.com/ → Create **Starter** (free tier: `5 GiB` row + `5 GiB` columnar + `50M RU/month`).
2. Create an isolated empty database (e.g. `hds_vercel_preview`) and a least-privilege application user (do NOT reuse `root`).
3. Download the TiDB Cloud public CA PEM (`ISRG Root X1` / cluster CA) — encode as base64 if pasting into `DB_SSL_CA_PEM_BASE64`.
4. Notify operator: **`TiDB Cluster Created`**.

## 2. Phase B — Compatibility Verification (Before Any Migration)
1. **Strict Read-Only Probe (default):**
   - Set `DB_HOST`, `DB_PORT` (`4000`), `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_DIALECT=tidb`, `DB_SSL=true`, `DB_SSL_CA_PATH` (or `DB_SSL_CA_PEM_BASE64`).
   - Run: `npm run probe:tidb`
   - Checks: `VERSION()`, `@@session.time_zone`, `@@tidb_enable_check_constraint`, `@@transaction_isolation`, `@@tidb_txn_mode`, `uploaded_rooms` FK referential actions.
2. **Disposable Table Probe (separate authorization):**
   - Run: `node ops/scripts/verify_tidb_compatibility.js --allow-disposable-probe`
   - Verifies on temporary `_hds_probe_<hex>_*` tables (dropped in `finally`): `CHECK` XOR `INSERT`/`UPDATE` enforcement, `UNIQUE`, `FK ON DELETE RESTRICT`, `BIGINT` precision (`9007199254740993`), `JSON` UTF-8/float v2 round-trip, **2-connection `GET_LOCK(?, 1)` mutex contention**, and **2-connection `SELECT ... FOR UPDATE` + rollback isolation**.
   - **Decision Gate:** If `tidb_enable_check_constraint` is `OFF` (TiDB default), do NOT force global vars without explicit cluster config approval; keep `assertUploadedRoomXor()` mandatory in `mysqlStoreRepository.js`.

## 3. Phase C & D — Mốc 1: Persistent Product (TiDB `001..003`, NO `004`, Preserving `main` `322db54`)
- Preview plan (zero DB connection): `npm run migrate:tidb:core`
- Apply ONLY after explicit DDL approval on a newly created dedicated TiDB database (`004` is **hard-excluded** by the script!):
  - Set `ALLOW_TIDB_CORE_MIGRATIONS=true` + TiDB TLS env vars (`DB_SSL_CA_PATH` or `DB_SSL_CA_PEM_BASE64`).
  - Run: `node ops/scripts/apply_tidb_core_migrations.js --allow-tidb-core-apply --seed`
  - Confirms exact `20` tables, `0` triggers, `categories=4`, `products=20`, `combos=6`, `asset_slots=47`.
- Set **Preview-scoped** Vercel env vars ONLY on branch `feat/tidb-and-bankqr`:
  - `NODE_ENV=production`
  - `STORAGE_DRIVER=mysql`, `DB_ENABLED=true`, `DB_REQUIRE_SCHEMA=true`, `DB_DIALECT=tidb`
  - `DB_HOST`, `DB_PORT=4000`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_CONNECTION_LIMIT=2`, `DB_SSL=true`, `DB_SSL_VERIFY_IDENTITY=true`, `DB_SSL_CA_PEM_BASE64`
  - `TRUST_PROXY=1`, `SESSION_SECRET` (new random >= 32 bytes, rotated from demo), `COOKIE_SECURE=true`
  - `PAYOS_MODE=simulated`, `PAYOS_LIVE_ENABLED=false`
  - `FEATURE_BANK_TRANSFER_QR=false`, `FEATURE_PRIVATE_ROOM_UPLOAD=false`, `FEATURE_AI_VISION=false`
- **Connection Pool Note:** Each warm Vercel Function instance creates **two** pools: `repository` (`dbPool.js` `FIXED_CONNECTION_LIMIT=10`) + `mysqlReadinessService` (`DB_CONNECTION_LIMIT`, recommended `2` on Preview). Worst-case = `12` connections per warm instance (`20` if left at default `10`) — monitor active connections on TiDB Starter under concurrent bursts.
- **Verified Pre-Cloud Audit (commit `875aab7`+):** `mysqlTls.js` handles DNS SAN (`*.prod.aws.tidbcloud.com`) & TLS 1.3 resumption; `csrfMiddleware.js` exempts `/api/v1/webhooks/*` (both `bank` & `gmail-pubsub`); `dbPool.js` enforces `SET SESSION time_zone = '+07:00'` on every acquired connection; `0` unguarded `FULLTEXT`, `SKIP LOCKED`, `CREATE TRIGGER`, or `GET_LOCK(..., 0)` remain outside `DB_DIALECT=mysql`.
- Keep `https://homedecor-studio-demo.vercel.app` (`main` `322db54`) untouched as fallback until Preview passes Phase F persistent E2E (cold start + reload + Customer/Preview v1-v2/Admin).

## 4. Mốc 2 — Bank Transfer QR & Draft Migration `004` (Separately Gated)
- Only AFTER Mốc 1 persistent E2E passes AND separate PO/DBA approval of `004_unified_payments_bank_qr_and_payos_live.sql` + `004_down.sql`.
- Keep real bank credentials, personal Gmail OAuth, and `PAYOS_MODE=live` OFF until authorized adult/merchant owner approval.
