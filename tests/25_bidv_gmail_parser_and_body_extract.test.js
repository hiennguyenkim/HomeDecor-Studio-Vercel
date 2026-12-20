'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const {
  extractPlainTextFromGmailPayload,
  createGmailReadonlyClient,
} = require('../src/infra/gmailOidcAndApiClient');
const {
  listBankEmailParsers,
  parseGmailBankNotification,
} = require('../src/infra/gmailReconciliationAdapter');
const { hashRecipientAccount } = require('../src/domain/vietQrAndBankRef');

function makeHtmlPayload(html) {
  return {
    mimeType: 'text/html',
    body: { data: Buffer.from(html, 'utf8').toString('base64url') },
  };
}

function makeBidvReceiptHtml({
  txType = 'Chuyển tiền nhanh 24/7',
  refNo = 'FT26354000999',
  debitAcct = '999900001111',
  amountLine = '5,000 VND',
  beneficiaryAcct = '1234567890',
  remark = 'Thanh toan don HDS261221ABCDEFGH',
}) {
  return `
    <html><head><style>.hdr{color:#006b68}</style><script>alert(1)</script></head>
    <body><table>
      <tr><td>Loại giao dịch:</td><td>Transaction type:</td><td>${txType}</td></tr>
      <tr><td>Số tham chiếu:</td><td>Reference number:</td><td>${refNo}</td></tr>
      <tr><td>Tài khoản nguồn:</td><td>Debit account:</td><td>${debitAcct}</td></tr>
      <tr><td>Số tiền giao dịch:</td><td>Transaction amount:</td></tr>
      <tr><td>Số tiền thực tế KH nhập chưa tính thuế phí</td></tr>
      <tr><td>(The actual amount customer enters, not include fee and tax)</td></tr>
      <tr><td>${amountLine}</td></tr>
      <tr><td>Phí giao dịch:</td><td>Transaction fee:</td><td>0 VND</td></tr>
      <tr><td>Số tài khoản thụ hưởng:</td><td>Beneficiary account:</td><td>${beneficiaryAcct}</td></tr>
      <tr><td>Nội dung giao dịch:</td><td>Remark:</td><td>${remark}</td></tr>
    </table></body></html>
  `;
}

describe('25 — BIDV SmartBanking Gmail Body Extractor & bidv@v1 Parser', () => {
  it('25.1 extractPlainTextFromGmailPayload strips scripts/styles/tags, prefers text/plain & bounds length', () => {
    const htmlOnly = makeHtmlPayload(makeBidvReceiptHtml({}));
    const out = extractPlainTextFromGmailPayload(htmlOnly, 8000);
    assert.ok(out.includes('5,000 VND'));
    assert.ok(out.includes('FT26354000999'));
    assert.ok(!out.includes('<script'));
    assert.ok(!out.includes('alert(1)'));
    assert.ok(!out.includes('<table'));
    assert.ok(!out.includes('color:#006b68'));

    const multipart = {
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from('PLAIN_WINS 5,000 VND', 'utf8').toString('base64url') } },
        makeHtmlPayload('<p>HTML_IGNORED</p>'),
      ],
    };
    const chosen = extractPlainTextFromGmailPayload(multipart, 8000);
    assert.ok(chosen.includes('PLAIN_WINS'));
    assert.ok(!chosen.includes('HTML_IGNORED'));

    const capped = extractPlainTextFromGmailPayload(
      { mimeType: 'text/plain', body: { data: Buffer.from('A'.repeat(1500), 'utf8').toString('base64url') } },
      250
    );
    assert.equal(capped.length, 250);
  });

  it('25.2 bidv@v1 parses bilingual INCOMING BIDV receipt with 2 sub-label lines & exact recipient hash', () => {
    assert.ok(listBankEmailParsers().includes('bidv@v1'));
    const minimalText = extractPlainTextFromGmailPayload(
      makeHtmlPayload(
        makeBidvReceiptHtml({
          debitAcct: '999900001111',
          beneficiaryAcct: '1234567890',
          amountLine: '5,000 VND',
          refNo: 'FT26354000999',
          remark: 'HDS261221ABCDEFGH test 5k',
        })
      )
    );
    const parsed = parseGmailBankNotification({
      message: {
        id: 'bidv-msg-in-1',
        snippet: 'Kinh chao quy khach...',
        minimalText,
        payload: {
          headers: [
            { name: 'From', value: 'BIDV SmartBanking <bidvsmartbanking@bidv.com.vn>' },
            { name: 'Subject', value: 'Thông báo giao dịch thành công' },
            { name: 'Date', value: 'Mon, 21 Dec 2026 00:55:00 +0700' },
            { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=bidv.com.vn; spf=pass; dmarc=pass' },
          ],
        },
      },
      trustedSenders: ['bidvsmartbanking@bidv.com.vn'],
      expectedBankBin: '970418',
      expectedAccountNumber: '1234567890',
      parserId: 'bidv@v1',
    });

    assert.equal(parsed.parserVersion, 'bidv@v1');
    assert.equal(parsed.senderTrusted, true);
    assert.equal(parsed.direction, 'INCOMING');
    assert.equal(parsed.amountVnd, '5000');
    assert.equal(parsed.bankTransactionId, 'FT26354000999');
    assert.equal(parsed.paymentReference, 'HDS261221ABCDEFGH');
    assert.equal(parsed.recipientAccountHash, hashRecipientAccount('970418', '1234567890'));
  });

  it('25.3 bidv@v1 marks OUTGOING when debitAcct matches our account & beneficiary is different (fail-closed)', () => {
    const minimalText = extractPlainTextFromGmailPayload(
      makeHtmlPayload(
        makeBidvReceiptHtml({
          debitAcct: '1234567890',
          beneficiaryAcct: '5555666677',
          amountLine: '125,000 VND',
          refNo: 'FT26354000888',
          remark: 'HDS261221ABCDEFGH',
        })
      )
    );
    const parsed = parseGmailBankNotification({
      message: {
        id: 'bidv-msg-out-1',
        minimalText,
        payload: {
          headers: [
            { name: 'From', value: 'bidvsmartbanking@bidv.com.vn' },
            { name: 'Authentication-Results', value: 'dkim=pass; spf=pass; dmarc=pass' },
          ],
        },
      },
      trustedSenders: ['bidvsmartbanking@bidv.com.vn'],
      expectedBankBin: '970418',
      expectedAccountNumber: '1234567890',
      parserId: 'bidv@v1',
    });

    assert.equal(parsed.direction, 'OUTGOING');
    assert.equal(parsed.amountVnd, '125000');
    assert.equal(parsed.bankTransactionId, 'FT26354000888');
  });

  it('25.4 bidv@v1 handles classic +/- VND format, rejects fractional VND & untrusted/failed DKIM', () => {
    const classic = parseGmailBankNotification({
      message: {
        id: 'bidv-classic-1',
        minimalText: 'TK 1234567890 +5,000 VND. ND: HDS261221ABCDEFGH. Ma GD: FT99887766',
        payload: {
          headers: [
            { name: 'From', value: 'bidvsmartbanking@bidv.com.vn' },
            { name: 'Authentication-Results', value: 'dkim=fail; spf=pass' },
          ],
        },
      },
      trustedSenders: ['bidvsmartbanking@bidv.com.vn'],
      expectedBankBin: '970418',
      expectedAccountNumber: '1234567890',
      parserId: 'bidv@v1',
    });
    assert.equal(classic.senderTrusted, false, 'DKIM fail must never be trusted');
    assert.equal(classic.direction, 'INCOMING');
    assert.equal(classic.amountVnd, '5000');

    const fractional = parseGmailBankNotification({
      message: {
        id: 'bidv-frac-1',
        minimalText: 'So tien giao dich:\n5,000.50 VND',
        payload: {
          headers: [
            { name: 'From', value: 'bidvsmartbanking@bidv.com.vn' },
            { name: 'Authentication-Results', value: 'dkim=pass; spf=pass' },
          ],
        },
      },
      trustedSenders: ['bidvsmartbanking@bidv.com.vn'],
      expectedBankBin: '970418',
      expectedAccountNumber: '1234567890',
      parserId: 'bidv@v1',
    });
    assert.equal(fractional.amountVnd, null, 'Fractional VND amounts must be rejected');
  });

  it('25.5 createGmailReadonlyClient.getMessageBodyText fetches format=full & returns minimalText only (no raw HTML)', async () => {
    const calls = [];
    const mockFetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes('/token')) {
        return { ok: true, json: async () => ({ access_token: 'mock-tok', expires_in: 3600 }) };
      }
      return {
        ok: true,
        json: async () => ({
          id: 'gm-body-1',
          threadId: 'th-1',
          snippet: 'Greeting snippet...',
          payload: {
            headers: [
              { name: 'From', value: 'bidvsmartbanking@bidv.com.vn' },
              { name: 'X-Internal-Noise', value: 'should-be-filtered' },
              { name: 'Authentication-Results', value: 'dkim=pass; spf=pass' },
            ],
            ...makeHtmlPayload(makeBidvReceiptHtml({ amountLine: '5,000 VND' })),
          },
        }),
      };
    };

    const client = createGmailReadonlyClient({
      clientId: 'cid',
      clientSecret: 'csec',
      refreshToken: 'rtok',
      fetchImpl: mockFetch,
    });
    const res = await client.getMessageBodyText({ messageId: 'gm-body-1' });
    assert.ok(calls.some((u) => u.includes('format=full')));
    assert.ok(res.minimalText.includes('5,000 VND'));
    assert.ok(!res.minimalText.includes('<html>'));
    assert.equal(res.payload.headers.some((h) => h.name === 'X-Internal-Noise'), false);
    assert.equal(res.payload.body, undefined, 'Raw body/HTML must not be exposed on returned object');
  });
});
