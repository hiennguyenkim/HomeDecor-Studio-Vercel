# Bank Transfer QR — Payment & Order State Matrix (`HDS-VERCEL-FREE-03` Phase C)

> **Governance Locks (Preserved — No Exceptions Without Separate PO Decision):**
> - `T2` (`PENDING -> SHIPPING`) is **COD only** (blocked for `PAYOS` & `BANK_TRANSFER_QR`).
> - `T9` (`COMPLETED -> REFUNDED`) remains **LOCKED** (`TRANSITION_9_UNRESOLVED_PHASE1`).
> - `CANCELLED -> PAID` remains **LOCKED** (`PROPOSED_TRANSITION_NOT_APPROVED`).
> - Ambiguous, unauthenticated, mismatched, expired, or cancelled transfers are **NEVER** auto-marked `PAID`.

| # | Scenario | Verification Outcome | Order Status | Payment Status | Reconciliation Status | Stock Action |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `PENDING` + incoming exact VND + trusted sender + exact beneficiary & ref + unexpired | `APPLIED` | `PAID` | `PAID` | `AUTO_MATCHED` | Remains deducted (`0` change); emits Audit + Outbox atomically |
| 2 | Duplicate source event (`gmail:<id>` / `webhook:<id>`) | `DUPLICATE_SOURCE_EVENT` | Unchanged | Unchanged | Unchanged | None |
| 3 | Cross-source duplicate (`Gmail` + `Bank Webhook` same `bankTransactionId`, same or different order) | `DUPLICATE_BANK_TX` | Unchanged (`PAID` order stays `AUTO_MATCHED`; other order stays `PENDING`) | Unchanged | Unchanged | None |
| 4 | Late incoming exact payment **after 15m TTL expiry** (order still `PENDING` before cron) | `PAYMENT_EXPIRED` | `PENDING` | `PENDING` | `MANUAL_REVIEW` | Reserved; `expireOverduePayOsOrders()` **defers** auto-cancel & stock restore while `MANUAL_REVIEW` |
| 5 | Incoming payment **after cancellation** (`T3` already restored stock once) | `ORDER_NOT_ELIGIBLE` | `CANCELLED` (never `PAID`) | `CANCELLED` | `MANUAL_REVIEW` | None (`stock_restored_at IS NOT NULL` prevents double restore) |
| 6 | Partial payment (`received < expected`) | `AMOUNT_MISMATCH` | `PENDING` | `PENDING` | `MISMATCH_AMOUNT` | Reserved; expiry deferred until Admin resolves |
| 7 | Overpayment (`received > expected`) | `AMOUNT_MISMATCH` | `PENDING` | `PENDING` | `MISMATCH_AMOUNT` | Reserved; expiry deferred until Admin resolves |
| 8 | Wrong / missing `paymentReference` | `UNMATCHED_REFERENCE` | No order mutated | No payment mutated | — | None |
| 9 | Wrong beneficiary account (or masked-only `****6789` in email) | `WRONG_BENEFICIARY` | Unchanged | Unchanged | Unchanged | None |
| 10 | Outgoing transfer (`OUTGOING` / debit `-`) | `IGNORED_OUTGOING` | Unchanged | Unchanged | Unchanged | None |
| 11 | Untrusted sender or failing SPF/DKIM/DMARC | `UNTRUSTED_SOURCE` | Unchanged | Unchanged | Unchanged | None |
| 12 | **Concurrent cancel vs bank payment** | Canonical lock order `orders -> payments` serializes both: (a) if **payment wins**, cancel gets `409 ILLEGAL_TRANSITION` (`PAID -> CANCELLED` forbidden) & stock stays deducted; (b) if **cancel wins**, payment gets `ORDER_NOT_ELIGIBLE` + `MANUAL_REVIEW` & stock stays restored **exact 1 time** | Single consistent winner | Matches order | `AUTO_MATCHED` or `MANUAL_REVIEW` | **Never** both `PAID` and stock restored! |

## Atomic Persistence Guarantee
- `mysqlStoreRepository.applyBankTransferPayment()` executes **`UPDATE payments` FIRST** (enforcing `UNIQUE transaction_id`) and **`UPDATE orders` SECOND**, both checking `affectedRows === 1` inside the same transaction.
- `expireOverduePayOsOrders()` defers `BANK_TRANSFER_QR` orders marked `MANUAL_REVIEW` / `MISMATCH_AMOUNT` and gracefully skips orders concurrently transitioned (`ILLEGAL_TRANSITION`) without aborting the batch.
- Data minimization: `bank_payment_notifications` stores only normalized hashes and non-body metadata (never raw email HTML, OAuth tokens, or unmasked account numbers in audit logs).
