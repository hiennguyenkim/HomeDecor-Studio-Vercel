# Architecture Overview — HomeDecor Studio

## 1. Layered MVC + Domain Architecture

```text
HTTP Client (Browser / API)
    │
    ▼
Express App (src/app.js)
  ├─ Helmet CSP (strict 'self', zero inline scripts/styles)
  ├─ Correlation ID (internal UUIDv4; untrusted X-Request-Id ignored by default)
  ├─ Structured Request Logger (PII/secret redacted, no raw URL/query logging)
  ├─ Static Assets (content-hash ?v= cache-busting, local Fabric.js 7.4.0)
  ├─ Session (HttpOnly, SameSite=Lax, rotated on login & password change)
  ├─ CSRF Protection (per-session token; PayOS webhook routes HMAC-exempt)
  └─ Rate Limiter (auth, checkout, upload validation)
    │
    ▼
Router (src/routes/index.js) ──▶ Controllers (health / api / web)
    │
    ▼
Services (catalog, auth, cart, checkoutAndOrder, paymentGateway,
          previewStudio, reconciliation, admin, outboxWorker)
    │
    ▼
Pure Domain Layer (src/domain/*)
  ├─ money.js (whole-VND BigInt arithmetic & pro-rata combo allocation)
  ├─ orderStateMachine.js (T1..T8 enforced; T9 & CANCELLED->PAID locked 409)
  ├─ wallAndSpaceFit.js & canvasScaleLayout.js (pxPerCm = viewportWidth / roomWidthCm)
  ├─ canvasDraftSerializer.js (strict v1/v2 whitelists: v2 persists fractional rotationDeg & contiguous zIndex)
  └─ validationAndSearch.js (VN normalization, LIKE escaping, phone validation)
    │
    ▼
Repositories (src/repositories/*)
  ├─ memoryStoreRepository.js (FIFO async mutex + snapshot rollback for tests)
  └─ mysqlStoreRepository.js (parameterized `?` SQL, TLS-R2 identity guard)
    │
    ▼
MySQL 8.4 InnoDB (20 tables, 2 BEFORE triggers, utf8mb4_unicode_ci, +07:00)
```

## 2. Database Schema Summary (20 Tables, 2 Triggers)

- **Identity & Privacy (`001`):** `schema_migrations`, `users`, `user_sessions`, `consent_audit_logs`.
- **Catalog (`001`):** `categories`, `products`, `combos`, `combo_items`.
- **Commerce (`002`):** `cart_items`, `idempotency_keys`, `orders`, `order_items`, `payments`, `payment_webhook_events`, `inventory_logs`.
- **Studio, Reliability & Governance (`003`):** `room_drafts`, `uploaded_rooms` (with `2` BEFORE triggers enforcing single-principal XOR `user_id` vs `guest_token`), `core_outbox_events`, `audit_logs`, `asset_slots`.

Foreign keys avoid cascading deletes (`ON DELETE RESTRICT`) on core business records.

## 3. Critical Concurrency & Reliability Patterns

- **Oversell prevention:** `SELECT ... FROM products WHERE id IN (...) ORDER BY id ASC FOR UPDATE` + conditional `UPDATE products SET stock_quantity = stock_quantity - ? WHERE id = ? AND is_deleted = 0 AND stock_quantity >= ?`.
- **Checkout idempotency:** `idempotency_keys` (`user_id`, `idempotency_key`, `request_hash`) returns replayed order (`200`) on matching payload or `409` on payload mismatch.
- **Double-restore guard:** Conditional `UPDATE orders SET stock_restored_at = NOW(3) WHERE id = ? AND stock_restored_at IS NULL`.
- **PayOS Webhook (`RC-05`):** Decouples `webhook_event_id` (deduplication PK) from `payment_transaction_id`, verifies HMAC-SHA256 on raw JSON / canonical v2 `data` payload, ignores stale sequence numbers, flags amount mismatches & late webhooks (`T8`) for manual reconciliation.
- **Manual Payment Reconciliation (`ADR-06`):** Admin RBAC, mandatory reason (`>= 10` chars) & unique `providerEvidenceRef` (`FOR UPDATE` + `ER_DUP_ENTRY` → `409`), expected amount/order/payment ID verification, full audit trail.
- **Transactional Outbox (`RC-03`) & Worker (`ADR-05`):** `FOR UPDATE SKIP LOCKED` claim + incrementing `fencing_token` CAS publish/fail (`DEAD_LETTER` after max retries with Admin replay), schema-scoped MySQL `GET_LOCK` per worker job, crash-recoverable unlink-first upload TTL cleanup.

## 4. Security Boundaries

- **TLS-01:** Every managed pool connection verifies peer certificate chain against external pinned CA PEM + IP/DNS SAN identity (`rejectUnauthorized: true`) before executing SQL.
- **Safe Admin Customer Views:** Explicit column whitelist (`id`, `email`, `full_name`, `phone`, `role`, `privacy_notice_acknowledged_at`, `failed_login_attempts`, `locked_until`, `created_at`, `updated_at`). Password hashes, session IDs, CSRF tokens, and guest tokens are never queried or returned.
- **SEO Isolation:** Private/account/order/checkout/auth/admin/error routes emit `noindex, nofollow` and are excluded from `/robots.txt` and `/sitemap.xml`. Soft-deleted products are excluded from `/sitemap.xml`.
- **Preview Studio Draft Lifecycle (`v1`/`v2`):** Reading a legacy `schemaVersion: 1` draft from MySQL never auto-rewrites it (`rotationDeg` defaults to `0°`, layer order from array index). Explicit save/`PUT` upgrades the payload to `schemaVersion: 2` (finite fractional `rotationDeg`, unique contiguous `zIndex` `0..n-1` excluding background layers).
- **Safe Admin Product Updates:** Editing an SKU displays its current `stock_quantity` as read-only (stock changes go exclusively through audited +/- adjustment APIs) with zero physical delete routes.
- **Feature Gates (fail-closed OFF):** `PAYOS_LIVE_ENABLED`, `FEATURE_PRIVATE_ROOM_UPLOAD`, `FEATURE_AI_VISION`.
