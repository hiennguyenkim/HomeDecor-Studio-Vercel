'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../src/config/env');
const { createMysqlStoreRepository } = require('../src/repositories/mysqlStoreRepository');
const {
  listBankEmailParsers,
  registerBankEmailParser,
  parseGmailBankNotification,
} = require('../src/infra/gmailReconciliationAdapter');

const ROOT = path.resolve(__dirname, '..');

describe('14 — HDS-VERCEL-FREE-01 (TiDB Cloud Starter Adaptation, App-Layer XOR & Versioned Bank Email Parsers)', () => {
  it('14.1 TiDB schema has 0 uncommented CREATE TRIGGER statements and keeps core 20 tables + draft 004', () => {
    const tidbDir = path.join(ROOT, 'database/tidb');
    const files = fs.readdirSync(tidbDir).filter((f) => f.endsWith('.sql')).sort();
    assert.deepEqual(files, [
      '001_core_catalog_and_users.sql',
      '002_cart_orders_payments_inventory.sql',
      '003_preview_outbox_audit_assets.sql',
      '004_unified_payments_bank_qr_and_payos_live.sql',
      '005_coupons_and_product_reviews.sql',
    ]);

    let tableCount = 0;
    for (const f of files.slice(0, 3)) {
      const txt = fs.readFileSync(path.join(tidbDir, f), 'utf8');
      const codeLines = txt
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('--'));
      assert.equal(codeLines.some((l) => /CREATE\s+TRIGGER/i.test(l)), false, `Found CREATE TRIGGER in ${f}`);
      tableCount += codeLines.filter((l) => /^CREATE TABLE IF NOT EXISTS\s+/i.test(l.trim())).length;
    }
    assert.equal(tableCount, 20);

    const cfg = loadConfig({ DB_DIALECT: 'tidb' });
    assert.equal(cfg.db.dialect, 'tidb');
    assert.equal(loadConfig({}).db.dialect, 'mysql');
  });

  it('14.2 mysqlStoreRepository enforces uploaded_rooms XOR before SQL on BOTH create & update paths', async () => {
    const executed = [];
    const fakePool = {
      async query(sql, params) {
        executed.push({ sql, params });
        return [[], []];
      },
    };
    const repo = createMysqlStoreRepository({
      pool: fakePool,
      dbConfig: { dialect: 'tidb', database: 'hds_tidb_test' },
      allowUnmanagedPoolForUnitTests: true,
    });

    // Both null -> rejected BEFORE SQL
    await assert.rejects(
      () => repo.createUploadedRoomRecord({ userId: null, guestToken: null, storageKey: 'k1', detectedMime: 'image/png', byteLength: 100, expiresAt: '2026-12-20T04:00:00+07:00' }),
      (err) => err && err.code === 'SINGLE_PRINCIPAL_VIOLATION'
    );
    // Both non-null -> rejected BEFORE SQL
    await assert.rejects(
      () => repo.createUploadedRoomRecord({ userId: 'u-1', guestToken: 'g-1', storageKey: 'k2', detectedMime: 'image/png', byteLength: 100, expiresAt: '2026-12-20T04:00:00+07:00' }),
      (err) => err && err.code === 'SINGLE_PRINCIPAL_VIOLATION'
    );
    // Update both null / both set -> rejected BEFORE SQL
    await assert.rejects(
      () => repo.updateUploadedRoomPrincipals('r-1', { userId: null, guestToken: null }),
      (err) => err && err.code === 'SINGLE_PRINCIPAL_VIOLATION'
    );
    await assert.rejects(
      () => repo.updateUploadedRoomPrincipals('r-1', { userId: 'u-1', guestToken: 'g-1' }),
      (err) => err && err.code === 'SINGLE_PRINCIPAL_VIOLATION'
    );
    assert.equal(executed.length, 0, 'No SQL may execute on XOR violation');
  });

  it('14.3 TiDB dialect avoids SKIP LOCKED in outbox claim, retries CAS race, and leaves MySQL dialect intact', async () => {
    const tidbSqls = [];
    const tidbPool = {
      async query(sql, params) {
        tidbSqls.push(String(sql));
        if (String(sql).includes('FROM core_outbox_events WHERE status')) {
          return [[
            { id: 10, event_id: 'e1', aggregate_type: 'ORDER', aggregate_id: 'o1', event_type: 'X', idempotency_key: 'k1', payload_json: '{}', status: 'PENDING', fencing_token: 0, retry_count: 0, max_retries: 3 },
            { id: 11, event_id: 'e2', aggregate_type: 'ORDER', aggregate_id: 'o2', event_type: 'X', idempotency_key: 'k2', payload_json: '{}', status: 'PENDING', fencing_token: 2, retry_count: 0, max_retries: 3 },
          ]];
        }
        // Simulate losing CAS race on row 10, winning on row 11
        if (params && params[1] === 10) return [{ affectedRows: 0 }];
        if (params && params[1] === 11) return [{ affectedRows: 1 }];
        return [{ affectedRows: 0 }];
      },
    };
    const tidbRepo = createMysqlStoreRepository({
      pool: tidbPool,
      dbConfig: { dialect: 'tidb', database: 'hds_tidb_test' },
      allowUnmanagedPoolForUnitTests: true,
    });
    const claimed = await tidbRepo.claimNextPendingOutboxEvent('w-tidb-1');
    assert.ok(claimed);
    assert.equal(claimed.id, 11);
    assert.equal(claimed.fencingToken, 3);
    assert.equal(tidbSqls.some((s) => s.includes('SKIP LOCKED')), false, 'TiDB must not emit SKIP LOCKED');

    const mysqlSqls = [];
    const mysqlPool = {
      async query(sql) {
        mysqlSqls.push(String(sql));
        return [[], []];
      },
    };
    const mysqlRepo = createMysqlStoreRepository({
      pool: mysqlPool,
      dbConfig: { dialect: 'mysql', database: 'hds_mysql_test' },
      allowUnmanagedPoolForUnitTests: true,
    });
    await mysqlRepo.claimNextPendingOutboxEvent('w-mysql-1');
    assert.equal(mysqlSqls.some((s) => s.includes('SKIP LOCKED')), true, 'MySQL 8.4 keeps FOR UPDATE SKIP LOCKED');
  });

  it('14.4 Versioned Gmail bank email parser registry parses vietcombank@v1 and rejects unknown parsers', () => {
    assert.ok(listBankEmailParsers().includes('generic_vn_bank@v1'));
    assert.ok(listBankEmailParsers().includes('vietcombank@v1'));

    const vcbEv = parseGmailBankNotification({
      parserId: 'vietcombank@v1',
      trustedSenders: ['vcbdigibank@info.vietcombank.test'],
      expectedBankBin: '970436',
      expectedAccountNumber: '0123456789',
      message: {
        id: 'vcb-msg-1',
        snippet: 'TK 0123456789 +1,500,000 VND noi dung HDS261220K7M4P9XR ma VCB99887766',
        payload: {
          headers: [
            { name: 'From', value: 'VCB <vcbdigibank@info.vietcombank.test>' },
            { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass; spf=pass' },
            { name: 'Subject', value: 'Bien dong so du' },
          ],
        },
      },
    });
    assert.equal(vcbEv.parserVersion, 'vietcombank@v1');
    assert.equal(vcbEv.bankTransactionId, 'VCB99887766');
    assert.equal(vcbEv.amountVnd, '1500000');
    assert.equal(vcbEv.direction, 'INCOMING');
    assert.equal(vcbEv.senderTrusted, true);

    registerBankEmailParser('demo_bank@v1', () => ({
      paymentReference: null,
      bankTransactionId: null,
      direction: 'UNKNOWN',
      amountVnd: null,
      extractedAcct: null,
    }));
    const unknownFmt = parseGmailBankNotification({
      parserId: 'demo_bank@v1',
      trustedSenders: ['alerts@demo.test'],
      message: { id: 'dm-1', snippet: 'Unrecognized email text', payload: { headers: [] } },
    });
    assert.equal(unknownFmt.direction, 'UNKNOWN');
    assert.equal(unknownFmt.amountVnd, null);

    assert.throws(
      () => parseGmailBankNotification({ parserId: 'missing@v9', message: { id: 'x', payload: { headers: [] } } }),
      (err) => err && err.code === 'UNKNOWN_BANK_EMAIL_PARSER'
    );
  });
});
