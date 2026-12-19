# Release Notes — HomeDecor Studio (`hds-prod-release-candidate`)

## `HDS-FINAL-07` — Final Project Closeout & Public Repository Consistency (2026-12-20)
- Resolved public repository documentation drift:
  - Updated `README.md` Project Structure, Quick Start, and Testing sections from `01..10` to **`01..11`** (`53` offline tests), explicitly listing `11_hds_final05_draft_v2_and_ui.test.js`, `npm run test:unit|integration|resilience`, `worker:once`, `migrate:dry-run`, `verify:odg06`, and dual `npm audit`.
  - Documented Live MySQL 8.4 qualification scope **`06.1..06.11`** (`11` tests).
  - Updated `README_RELEASE_CANDIDATE.md` pointer and labeled historical `HDS-FINAL-01` counts (`25/6`, `8/8`) explicitly.
  - Updated `docs/ARCHITECTURE.md` with `draftJson v1/v2` read-vs-PUT behavior and read-only stock display on Admin Edit SKU.
- Fixed 2 desktop `1280×800` layout wrap defects discovered during live 3-journey E2E:
  - Added `title` tooltip + ellipsis truncation on `.header-actions .badge` and `@media (min-width: 1025px)` single-row header layout (`header.ejs`, `studio.css`) so long names (e.g., `Quản Trị Hệ Thống HomeDecor (ADMIN)`) stay on 1 row (`45px`, `centerYSpread: 0px`).
  - Added `.studio-draft-form-grid` (`studio.ejs`, `studio.css`) giving edit-mode draft buttons full stage width so all 3 buttons (`Lưu bản phối mới`, `Cập nhật bản phối (PUT)`, `Hủy chế độ sửa`) sit on 1 horizontal row (`44px`, `centerYSpread: 0px`).
- Re-verified full offline regression (`01..11`), Live MySQL 8.4 (`06.1..06.11`), worker, audits, secret scan, 3-journey desktop/mobile E2E, public GitHub publication, independent clean clone, and 10-page Word report alignment.

## `HDS-FINAL-06` — Final Polish, Live MySQL `06.11` & Release Closure (2026-12-19)
- Fixed Admin `Edit SKU` stock input (`admin.ejs`, `app.js`): displays current `stockQuantity` as read-only (`disabled=true`) during edit so users cannot confuse it with `0`; resets cleanly on cancel.
- Aligned Studio draft action buttons horizontally (`.studio-draft-actions` row layout).
- Added **`Live MySQL 06.11`** in `tests/live_mysql84/06_live_mysql84_qualification.test.js` proving legacy `draftJson schemaVersion: 1` stays untouched on MySQL read and upgrades to `v2` (`33.25°`/`270.5°`, `zIndex: 0/1`) on explicit `PUT`, with safe TLS-R2 `finally` teardown verifying `0` leftover test rows.
- Cleaned 1 prior leftover `draft.v1.*@homedecor.test` row and synchronized exact verified files to `hds-github-release-export/`.

## `HDS-FINAL-05` — Draft Persistence v2, UI Closure & Independent GitHub Export (2026-12-19)
- Upgraded `canvasDraftSerializer.js` & `studio.js` to backward-compatible **`draftJson schemaVersion: 2`** (Zero-DDL on existing `room_drafts.draft_json`):
  - Keeps full `schemaVersion: 1` read compatibility (`rotationDeg = 0°`, array order).
  - Persists fractional `rotationDeg` (`0 <= value < 360`, up to `2` decimal places) and unique contiguous `zIndex` (`0..n-1`, max `99`, fixed room background excluded).
  - Preserves all security, prototype, PII, image/URI, unknown-key, `100`-item, and `65,536`-byte restrictions.
- Added `autocomplete="off"` on Admin `#cat-name` and `#prod-name` forms.
- Tightened desktop header spacing so authenticated 8-link navigation fits cleanly on a single row at `1280×800` while preserving `390×844` mobile layout.
- Added `tests/11_hds_final05_draft_v2_and_ui.test.js` inside `npm test` (`01..11`).
- Exported a clean, secret-free, non-Git copy for independent GitHub handover.

## `HDS-FINAL-04` — Full Product Completion & GitHub Handover Readiness (2026-12-19)
- Added GitHub handover package: `.gitignore`, `README.md`, `docs/ARCHITECTURE.md`, `docs/RELEASE_NOTES.md`.
- Added `/favicon.svg` + `GET /favicon.ico -> 204` (eliminates browser `404` console noise).
- Added standard HTML5 `autocomplete` attributes across `/auth/register`, `/account`, and `/checkout`.
- Documented frozen `draftJson schemaVersion: 1` persistence contract directly in `/studio` UI and `README.md` (explicitly noting `rotation` and z-order are session-canvas only in v1).
- Included `tests/08`, `tests/09`, and `tests/10` inside `npm test` for single-command clean verification.

## `HDS-FINAL-03` — End-to-End Feature Completion (2026-12-19)
- **Catalog:** Added `material` filter (with LIKE wildcard escaping + `<datalist>` facets) and `min/max` dimension filters (`length_cm`, `depth_cm`, `height_cm`) across service, memory & MySQL repositories, and SSR view.
- **Admin Products:** Added Create/Update SKU APIs & UI (`POST /api/v1/admin/products`, `PUT /api/v1/admin/products/:productId`) with duplicate `409` and FK `400` validation; preserved soft-delete/restore; no physical delete.
- **Admin Categories:** Added Create/Update APIs & UI with product/combo reference counts (`ON DELETE RESTRICT`, no physical delete).
- **Admin Customers:** Added safe read-only APIs & SSR pages (`/admin/customers`, `/admin/customers/:customerId`) excluding all secrets/session tokens.
- **SEO:** Added `meta description`, `canonical`, Open Graph tags, `robots` (`noindex, nofollow` on private routes), `/robots.txt`, and dynamic `/sitemap.xml`.
- **Static cache-busting:** Added SHA-256 `?v=` query strings for `/css/studio.css`, `/js/app.js`, and `/js/studio.js`.

## `HDS-SUBMIT-02` — Mobile Responsive CSS Patch (2026-12-19)
- Fixed horizontal overflow on `/studio` (`875px → 390px`, preserving `840px` Fabric canvas with internal horizontal scroll) and `/admin` (`589px → 390px`, dynamic Finance Reconciliation `430px → 390px`).

## `HDS-FINAL-02` — Defect Closure `DEF-01..DEF-10` & `DEF-03b` (2026-12-19)
- Closed 11 confirmed defects across combo soft-delete handling, ADR-06 concurrency/uniqueness, Fabric.js center-origin/scale metadata, customer timeline sanitization, session rotation on password change, production seeding guards, worker lock/exit-code handling, cart/reconciliation UI, Nginx/systemd hardening, and strict PNG chunk validation.

## Earlier Foundations
- **`HDS-FINAL-01`:** Integrated Fabric.js 7.4.0 Studio, `bcryptjs` migration, SQL catalog, Finance Reconciliation, Law 91/2025 DSAR export/withdrawal, PayOS v2 webhook conformance, background worker, and ops manifests.
- **`GOLD RC` / `TLS-01` / `DEP-01` / `Sprint 01`:** Pinned `mysql2@3.27.0`, enforced TLS `VERIFY_IDENTITY` + pinned CA, verified 20-table/2-trigger MySQL 8.4 schema, rollback/re-migrate, and runtime health/readiness/redaction.
