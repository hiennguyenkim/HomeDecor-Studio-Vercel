'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createRuntime } = require('../src/server');
const { computeHmacSha256Hex } = require('../src/infra/cryptoSecurity');
const {
  CORE_TIDB_FILES,
  loadCorePlan,
  assertAuthorizedTiDbCoreTarget,
} = require('../ops/scripts/apply_tidb_core_migrations');

const WEBHOOK_SECRET = 'hds-free03-bank-webhook-secret-32c!';
const BANK_BIN = '970436';
const ACCT_NUM = '0123456789';
const TRUSTED_SENDER = 'vcbalerts@synthetic-vcb.example';

function makeRuntime() {
  return createRuntime({
    env: {
      NODE_ENV: 'development',
      STORAGE_DRIVER: 'memory',
      DB_ENABLED: 'false',
      RATE_LIMIT_ENABLED: 'false',
      LOG_LEVEL: 'error',
      FEATURE_BANK_TRANSFER_QR: 'true',
      BANK_WEBHOOK_SECRET: WEBHOOK_SECRET,
      BANK_QR_BIN: BANK_BIN,
      BANK_QR_ACCOUNT_NUMBER: ACCT_NUM,
      BANK_EMAIL_TRUSTED_SENDERS: TRUSTED_SENDER,
      BANK_EMAIL_PARSER_ID: 'vietcombank@v1',
    },
  });
}

async function createBankQrOrder(rt, { userId, productId = 'p-01', quantity = 1, key }) {
  await rt.services.cartService.addRetailItem(userId, { productId, quantity });
  return rt.services.checkoutAndOrderService.checkout(
    userId,
    {
      paymentMethod: 'BANK_TRANSFER_QR',
      recipientName: 'Nguyen Minh Anh',
      phone: '0912345678',
      address: '123 Duong Le Loi, Quan 1',
      province: 'TP. Ho Chi Minh',
    },
    { idempotencyKey: key }
  );
}

function makeSignedBankEvent({ id, transferType = 'in', amount, content, txId, accountNumber = ACCT_NUM, bankBin = BANK_BIN }) {
  const rawBody = JSON.stringify({
    id,
    transferType,
    transferAmount: Number(amount),
    content,
    referenceCode: txId,
    accountNumber,
    bankBin,
  });
  return { rawBody, signatureHeader: computeHmacSha256Hex(rawBody, WEBHOOK_SECRET) };
}

function makeGmailMsg({ id, amountStr, ref, txId, from = TRUSTED_SENDER, auth = 'mx.google.com; dkim=pass; spf=pass; dmarc=pass' }) {
  return {
    id,
    snippet: `So du TK ${ACCT_NUM} +${amountStr} VND. ND: ${ref}. Ma GD: ${txId}.`,
    payload: {
      headers: [
        { name: 'From', value: `VCB <${from}>` },
        { name: 'Date', value: 'Sun, 20 Dec 2026 03:45:00 +0700' },
        { name: 'Authentication-Results', value: auth },
      ],
      body: { data: Buffer.from('<html>RAW_SECRET_HTML_DO_NOT_LOG</html>').toString('base64') },
    },
  };
}

describe('17 — HDS-VERCEL-FREE-03 (Payment State Matrix, Cancel-vs-Pay Race, Expiry & Atomic Audit/Outbox)', () => {
  const activeRuntimes = [];
  afterEach(async () => {
    while (activeRuntimes.length > 0) {
      const rt = activeRuntimes.pop();
      await rt.shutdown('TEST_CLEANUP').catch(() => {});
    }
  });

  it('17.1 Concurrent cancel vs bank payment NEVER yields both PAID and restored stock (10 interleaved races)', async () => {
    const rt = makeRuntime();
    activeRuntimes.push(rt);
    const cust = await rt.repository.findUserByEmail('customer@homedecor.local');

    let paymentWins = 0;
    let cancelWins = 0;

    for (let i = 0; i < 10; i += 1) {
      const stockBefore = (await rt.repository.findProductById('p-01')).stockQuantity;
      const ord = await createBankQrOrder(rt, { userId: cust.id, quantity: 1, key: `idem-race-cancel-${i}` });
      assert.equal((await rt.repository.findProductById('p-01')).stockQuantity, stockBefore - 1);

      const ev = makeSignedBankEvent({
        id: `wh-race-${i}`,
        amount: ord.order.finalAmountVnd,
        content: `TT ${ord.payment.paymentReference}`,
        txId: `FTRACE17${String(i).padStart(3, '0')}`,
      });

      const cancelTask = () =>
        rt.services.checkoutAndOrderService.transitionOrder(ord.order.id, {
          toStatus: 'CANCELLED',
          cancellationReason: 'CUSTOMER_REQUEST',
          actor: cust,
        });
      const payTask = () => rt.services.paymentGatewayService.processBankWebhookEvent(ev);

      // Alternate dispatch order across iterations to exercise both winner paths
      const [r1, r2] =
        i % 2 === 0
          ? await Promise.allSettled([cancelTask(), payTask()])
          : await Promise.allSettled([payTask(), cancelTask()]);
      const cancelRes = i % 2 === 0 ? r1 : r2;
      const payRes = i % 2 === 0 ? r2 : r1;

      const finalBundle = await rt.repository.findOrderById(ord.order.id);
      const stockAfter = (await rt.repository.findProductById('p-01')).stockQuantity;

      if (finalBundle.order.status === 'PAID') {
        paymentWins += 1;
        assert.equal(payRes.status, 'fulfilled');
        assert.equal(payRes.value.outcome, 'APPLIED');
        assert.equal(cancelRes.status, 'rejected');
        assert.equal(cancelRes.reason.code, 'ILLEGAL_TRANSITION');
        assert.equal(finalBundle.order.reconciliationStatus, 'AUTO_MATCHED');
        assert.equal(finalBundle.order.stockRestoredAt, null);
        assert.equal(stockAfter, stockBefore - 1, 'PAID order must keep stock deducted');
      } else {
        cancelWins += 1;
        assert.equal(finalBundle.order.status, 'CANCELLED');
        assert.equal(cancelRes.status, 'fulfilled');
        assert.equal(payRes.status, 'fulfilled');
        assert.equal(payRes.value.outcome, 'ORDER_NOT_ELIGIBLE');
        assert.equal(finalBundle.order.reconciliationStatus, 'MANUAL_REVIEW');
        assert.ok(finalBundle.order.stockRestoredAt);
        assert.equal(stockAfter, stockBefore, 'CANCELLED order must restore stock exact 1 time');
      }
    }

    assert.equal(paymentWins + cancelWins, 10);
    assert.ok(paymentWins >= 1 && cancelWins >= 1, 'both payment-first and cancel-first race branches must be verified');
  });

  it('17.2 Late bank payment after 15m TTL marks MANUAL_REVIEW (NOT PAID) and expiry cron defers auto-cancel/restore', async () => {
    const rt = makeRuntime();
    activeRuntimes.push(rt);
    const cust = await rt.repository.findUserByEmail('customer@homedecor.local');
    const stockBefore = (await rt.repository.findProductById('p-02')).stockQuantity;
    const ord = await createBankQrOrder(rt, { userId: cust.id, productId: 'p-02', quantity: 1, key: 'idem-late-exp-17' });

    const pastExpiryMs = Date.parse(ord.order.expiresAt) + 60_000;
    const lateEv = makeSignedBankEvent({
      id: 'wh-late-exp-17',
      amount: ord.order.finalAmountVnd,
      content: ord.payment.paymentReference,
      txId: 'FT17LATEEXP1',
    });
    const res = await rt.services.paymentGatewayService.processBankWebhookEvent({ ...lateEv, nowMs: pastExpiryMs });
    assert.equal(res.outcome, 'PAYMENT_EXPIRED');

    const afterLate = await rt.repository.findOrderById(ord.order.id);
    assert.equal(afterLate.order.status, 'PENDING');
    assert.equal(afterLate.order.reconciliationStatus, 'MANUAL_REVIEW');

    // Expiry cron MUST NOT cancel & restore stock while MANUAL_REVIEW awaits Admin resolution
    const expRes = await rt.services.checkoutAndOrderService.expireOverduePayOsOrders({ nowMs: pastExpiryMs + 5000 });
    assert.equal(expRes.expiredCount, 0);
    assert.equal(expRes.deferredForManualReviewCount, 1);
    assert.equal(expRes.deferredForManualReviewIds[0], ord.order.id);
    assert.equal((await rt.repository.findProductById('p-02')).stockQuantity, stockBefore - 1);

    const audits = await rt.repository.listAuditLogsFiltered({ entityId: ord.order.id });
    assert.equal(audits.some((a) => a.action === 'BANK_QR_EXPIRY_DEFERRED_MANUAL_REVIEW'), true);
  });

  it('17.3 Partial payment & Overpayment set MISMATCH_AMOUNT, keep PENDING, and defer expiry cron', async () => {
    const rt = makeRuntime();
    activeRuntimes.push(rt);
    const cust = await rt.repository.findUserByEmail('customer@homedecor.local');
    const ord1 = await createBankQrOrder(rt, { userId: cust.id, key: 'idem-partial-17' });
    const ord2 = await createBankQrOrder(rt, { userId: cust.id, key: 'idem-overpay-17' });

    const partialRes = await rt.services.paymentGatewayService.processBankWebhookEvent(
      makeSignedBankEvent({
        id: 'wh-partial-17',
        amount: BigInt(ord1.order.finalAmountVnd) - 5000n,
        content: ord1.payment.paymentReference,
        txId: 'FT17PARTIAL1',
      })
    );
    assert.equal(partialRes.outcome, 'AMOUNT_MISMATCH');
    assert.equal((await rt.repository.findOrderById(ord1.order.id)).order.reconciliationStatus, 'MISMATCH_AMOUNT');
    assert.equal((await rt.repository.findOrderById(ord1.order.id)).order.status, 'PENDING');

    const overRes = await rt.services.paymentGatewayService.processBankWebhookEvent(
      makeSignedBankEvent({
        id: 'wh-overpay-17',
        amount: BigInt(ord2.order.finalAmountVnd) + 5000n,
        content: ord2.payment.paymentReference,
        txId: 'FT17OVERPAY1',
      })
    );
    assert.equal(overRes.outcome, 'AMOUNT_MISMATCH');
    assert.equal((await rt.repository.findOrderById(ord2.order.id)).order.reconciliationStatus, 'MISMATCH_AMOUNT');
    assert.equal((await rt.repository.findOrderById(ord2.order.id)).order.status, 'PENDING');

    const expRes = await rt.services.checkoutAndOrderService.expireOverduePayOsOrders({
      nowMs: Date.parse(ord2.order.expiresAt) + 60_000,
    });
    assert.equal(expRes.expiredCount, 0);
    assert.equal(expRes.deferredForManualReviewCount, 2);
  });

  it('17.4 Cross-order UNIQUE bankTransactionId collision, duplicate Gmail retries, unmatched ref & atomic audit/outbox', async () => {
    const rt = makeRuntime();
    activeRuntimes.push(rt);
    const cust = await rt.repository.findUserByEmail('customer@homedecor.local');
    const ord1 = await createBankQrOrder(rt, { userId: cust.id, key: 'idem-col-1' });
    const ord2 = await createBankQrOrder(rt, { userId: cust.id, key: 'idem-col-2' });

    // Unmatched ref mutates zero orders & emits zero PAID outbox events
    const unmatched = await rt.services.paymentGatewayService.processBankWebhookEvent(
      makeSignedBankEvent({
        id: 'wh-unmatched-17',
        amount: ord1.order.finalAmountVnd,
        content: 'Chuyen khoan khong ro ma HDS261220ZZZZZZZZ',
        txId: 'FT17UNMATCH1',
      })
    );
    assert.equal(unmatched.outcome, 'UNMATCHED_REFERENCE');

    // Settle Order #1 via Gmail
    const commaAmt = ord1.order.finalAmountVnd.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const gmail1 = makeGmailMsg({
      id: 'gmail-17-col-1',
      amountStr: commaAmt,
      ref: ord1.payment.paymentReference,
      txId: 'FT17COLLIDE99',
    });
    const settled = await rt.services.paymentGatewayService.processGmailNotificationMessage({ message: gmail1 });
    assert.equal(settled.outcome, 'APPLIED');

    // Duplicate Gmail delivery (same message.id) -> DUPLICATE_SOURCE_EVENT
    const dupGmail = await rt.services.paymentGatewayService.processGmailNotificationMessage({ message: gmail1 });
    assert.equal(dupGmail.outcome, 'DUPLICATE_SOURCE_EVENT');

    // Order #2 receives SAME bankTransactionId from Bank Webhook -> DUPLICATE_BANK_TX (Order #2 stays PENDING)
    const crossOrder = await rt.services.paymentGatewayService.processBankWebhookEvent(
      makeSignedBankEvent({
        id: 'wh-col-order2',
        amount: ord2.order.finalAmountVnd,
        content: ord2.payment.paymentReference,
        txId: 'FT17COLLIDE99',
      })
    );
    assert.equal(crossOrder.outcome, 'DUPLICATE_BANK_TX');
    assert.equal((await rt.repository.findOrderById(ord2.order.id)).order.status, 'PENDING');
    assert.equal((await rt.repository.findOrderById(ord1.order.id)).order.reconciliationStatus, 'AUTO_MATCHED');

    // Atomic audit + outbox counts: exact 1 PAID audit & 1 ORDER_PAID_CONFIRMED outbox across entire run
    const paidAudits = await rt.repository.listAuditLogsFiltered({ action: 'BANK_TRANSFER_QR_VERIFIED_PAID' });
    assert.equal(paidAudits.length, 1);
    assert.equal(JSON.stringify(paidAudits).includes(ACCT_NUM), false, 'audit logs must not leak raw bank account');
    assert.equal(JSON.stringify(paidAudits).includes('RAW_SECRET_HTML'), false, 'audit logs must not leak raw email HTML');
    const outbox = await rt.repository.listOutboxEvents();
    const paidOutbox = outbox.filter((e) => e.eventType === 'ORDER_PAID_CONFIRMED');
    assert.equal(paidOutbox.length, 1);
  });

  it('17.5 Memory repository rejects non-PENDING applyBankTransferPayment and expiry cron tolerates concurrent ILLEGAL_TRANSITION', async () => {
    const rt = makeRuntime();
    activeRuntimes.push(rt);
    const cust = await rt.repository.findUserByEmail('customer@homedecor.local');
    const ordA = await createBankQrOrder(rt, { userId: cust.id, key: 'idem-exp-conc-a' });
    const ordB = await createBankQrOrder(rt, { userId: cust.id, key: 'idem-exp-conc-b' });

    // Settle Order A first so memory repo rejects a second applyBankTransferPayment on non-PENDING order
    await rt.services.paymentGatewayService.processBankWebhookEvent(
      makeSignedBankEvent({
        id: 'wh-conc-a-17',
        amount: ordA.order.finalAmountVnd,
        content: ordA.payment.paymentReference,
        txId: 'FT17CONCA1',
      })
    );
    await assert.rejects(
      () =>
        rt.repository.applyBankTransferPayment({
          orderId: ordA.order.id,
          paymentId: ordA.payment.id,
          bankTransactionId: 'FT17CONCA2',
          reconciliationSource: 'BANK_WEBHOOK',
          occurredAtIso: '2026-12-20T03:45:00.000+07:00',
        }),
      (err) => err && err.code === 'CONCURRENT_PAYMENT_CONFLICT'
    );

    // Simulate stale listAllOrders snapshot in expireOverduePayOsOrders while Order A is already PAID
    const origList = rt.repository.listAllOrders.bind(rt.repository);
    const staleBundles = await origList();
    const patchedBundles = staleBundles.map((b) =>
      b.order.id === ordA.order.id ? { ...b, order: { ...b.order, status: 'PENDING' } } : b
    );
    const patchedService = createRuntime({
      env: {
        NODE_ENV: 'development',
        STORAGE_DRIVER: 'memory',
        DB_ENABLED: 'false',
        RATE_LIMIT_ENABLED: 'false',
        LOG_LEVEL: 'error',
        FEATURE_BANK_TRANSFER_QR: 'true',
        BANK_QR_BIN: BANK_BIN,
        BANK_QR_ACCOUNT_NUMBER: ACCT_NUM,
      },
      repository: Object.freeze({
        ...rt.repository,
        listAllOrders: async () => patchedBundles,
      }),
    });
    activeRuntimes.push(patchedService);
    const expRes = await patchedService.services.checkoutAndOrderService.expireOverduePayOsOrders({
      nowMs: Date.parse(ordB.order.expiresAt) + 60_000,
    });
    assert.equal(expRes.expiredCount, 1);
    assert.equal(expRes.expiredOrderIds[0], ordB.order.id);
    assert.equal(expRes.deferredForManualReviewCount, 1);
    assert.equal(expRes.deferredForManualReviewIds[0], ordA.order.id);
    assert.equal((await rt.repository.findOrderById(ordA.order.id)).order.status, 'PAID');
  });

  it('17.6 Mốc 1 TiDB core migrator strictly includes 001..003, hard-excludes 004, and blocks unauthorized/existing schemas', () => {
    const plan = loadCorePlan();
    assert.equal(plan.ok, true);
    assert.deepEqual(
      plan.coreMigrations.map((m) => m.file),
      [...CORE_TIDB_FILES]
    );
    assert.equal(plan.excluded.includes('004_unified_payments_bank_qr_and_payos_live.sql'), true);
    assert.ok(plan.seed.statementCount >= 70, 'seed must include categories, products, combos, and 47 asset slots');

    assert.throws(
      () => assertAuthorizedTiDbCoreTarget({ DB_NAME: 'hds_vercel_preview', ALLOW_TIDB_CORE_MIGRATIONS: 'true' }, false),
      (err) => err && err.code === 'TIDB_CORE_APPLY_NOT_ALLOWED'
    );
    assert.throws(
      () => assertAuthorizedTiDbCoreTarget({ DB_NAME: 'hds_rc_disposable_test', ALLOW_TIDB_CORE_MIGRATIONS: 'true', DB_SSL: 'true' }, true),
      (err) => err && err.code === 'TIDB_CORE_SCHEMA_FORBIDDEN'
    );
    assert.throws(
      () => assertAuthorizedTiDbCoreTarget({ DB_NAME: 'homedecor_academic_demo', ALLOW_TIDB_CORE_MIGRATIONS: 'true', DB_SSL: 'true' }, true),
      (err) => err && err.code === 'TIDB_CORE_SCHEMA_FORBIDDEN'
    );
    assert.throws(
      () => assertAuthorizedTiDbCoreTarget({ DB_NAME: 'hds_vercel_preview', ALLOW_TIDB_CORE_MIGRATIONS: 'true', DB_SSL: 'false' }, true),
      (err) => err && err.code === 'TIDB_CORE_TLS_REQUIRED'
    );
  });
});
