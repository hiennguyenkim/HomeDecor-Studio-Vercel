# MySQL 8.4 vs TiDB Cloud Starter Compatibility Matrix (`HDS-VERCEL-FREE-01`)

> **Target:** `$0/month` academic/personal demo on **Vercel Hobby + TiDB Cloud Starter** (isolated workspace `hds-vercel-deploy/`).
> **Notice:** Vercel Hobby is strictly for personal / non-commercial use. Do NOT treat Hobby + free tier as a commercial Production store.

| Feature / Artifact | MySQL 8.4 (Frozen RC) | TiDB Cloud Starter | Action Taken in `hds-vercel-deploy/` |
| :--- | :--- | :--- | :--- |
| **20 core tables (`001..003`)** | Supported | Supported (`InnoDB`, `utf8mb4_unicode_ci`, `DATETIME(3)`, `AUTO_INCREMENT`, `JSON`) | Copied cleanly to `database/tidb/001..003_*.sql` |
| **2 `BEFORE INSERT/UPDATE` triggers (`uploaded_rooms` XOR)** | Supported (`MySQL 8.4` forbids `CHECK` constraints specifically on columns used in FK referential actions `ON UPDATE`/`ON DELETE`, NOT unconditionally on every FK column — inspect `uploaded_rooms.user_id` DDL directly on target DB) | **NOT Supported** | **Removed BOTH triggers from `database/tidb/003_*.sql`** (also cleaned a residual literal `\r\n` bug that had left `trg_uploaded_rooms_bu_xor` on a commented line). Kept candidate DB-level `CONSTRAINT chk_uploaded_rooms_xor CHECK ((user_id IS NULL) <> (guest_token IS NULL))` **plus** `assertUploadedRoomXor()` in `mysqlStoreRepository.js` as mandatory defense in depth |
| **`CHECK` constraints & `tidb_enable_check_constraint`** | Enforced (subject to MySQL 8.4 FK referential-action restriction above) | **OFF by default** per current official TiDB docs (`tidb_enable_check_constraint` must be explicitly verified; do NOT assume Starter enforces `CHECK`) | Do **NOT** change global variables without separate cluster approval. Run `ops/scripts/verify_tidb_compatibility.js` on a newly created cluster to inspect `SELECT @@tidb_enable_check_constraint` and prove invalid `INSERT`/`UPDATE` behavior on an isolated disposable table; keep service/domain validators and `assertUploadedRoomXor()` active regardless |
| **`SELECT ... FOR UPDATE SKIP LOCKED` (Outbox)** | Supported | **NOT Supported** | Added `DB_DIALECT=tidb`: optimistic `SELECT ... LIMIT 5` + atomic CAS `UPDATE ... WHERE id = ? AND status = 'PENDING' AND fencing_token = ?` |
| **`GET_LOCK(?, 0)` (Worker advisory lock)** | Timeout `0` supported | Timeout **`1..3600`** required (`0` rejected) | `DB_DIALECT=tidb` uses `SELECT GET_LOCK(?, 1) AS locked` (no deadlock auto-detection on advisory locks; keep lock names schema-scoped and single-lock per job) |
| **`SELECT ... FOR UPDATE` (oversell / idempotency / orders)** | Supported | Supported (pessimistic transactions default on TiDB Cloud) | Preserved unchanged; ascending `ORDER BY id ASC FOR UPDATE` avoids deadlocks |
| **Foreign keys (`ON DELETE RESTRICT`)** | Supported | Supported on TiDB v6.6+ / Starter | Preserved in `database/tidb/*.sql` — must still verify live during remote DB provisioning |
| **`CHECK` domain rules (`price > 0`, `qty >= 1`, `byte_length <= 5MB`)** | Enforced | Only enforced when `tidb_enable_check_constraint` is `ON` | Kept in SQL **and** enforced in domain/service validators (`price > 0`, `qty >= 1`, `byte_length <= 5MB`) |
| **`JSON` (`draft_json` v1/v2, `payload_json`)** | Supported | Supported | Preserved unchanged |
| **TLS 1.2/1.3 + CA verification** | External CA file `DB_SSL_CA_PATH` | Enforced TLS 1.2/1.3 (public CA) | `DB_SSL=true`, `DB_SSL_VERIFY_IDENTITY=true`, `DB_SSL_CA_PEM` / `DB_SSL_CA_PEM_BASE64` |
| **Unified Migration `004`** | Draft only | Draft only (`database/tidb/004_*.sql`) | **NOT executed** — awaits explicit DB/PO approval before running on new remote cluster |
| **Gmail OAuth (`gmail.readonly`)** | Restricted scope | Restricted scope | Testing mode caps at `100` test users & refresh tokens expire every **`7 days`** — live Gmail uses synthetic fixtures until dedicated mailbox & OAuth consent are explicitly authorized |
| **Vercel Static Egress IP** | N/A | Pro/Enterprise only (`$100/mo`) | Not used under `$0/mo`; rely on TLS + strong least-privilege credentials on TiDB Cloud Starter |

| **TiDB Cloud Starter Free Quota** | N/A | `5 GiB` row + `5 GiB` columnar + `50M RU/month` | Requests are throttled/rejected if free quota is exhausted; track usage before any real traffic |

> **Verification Tool:** Run `node ops/scripts/verify_tidb_compatibility.js` (read-only metadata + isolated disposable probe table dropped in `finally`, zero global variable mutations) once a TiDB Cloud Starter cluster is provisioned.
>
> **Important:** `database/migrations/001..003` (MySQL 8.4) remain untouched and valid for MySQL 8.4 instances. Use `database/tidb/` **only** when targeting TiDB Cloud Starter (`DB_DIALECT=tidb`).
