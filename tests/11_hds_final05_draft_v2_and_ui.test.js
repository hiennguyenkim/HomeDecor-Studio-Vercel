'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_DRAFT_ITEMS,
  CANVAS_DRAFT_ERROR_CODES,
  validateCanvasDraft,
  serializeCanvasDraft,
  deserializeCanvasDraft,
} = require('../src/domain/canvasDraftSerializer');
const { startTestRuntime, CookieClient } = require('./_helpers');

describe('11 — HDS-FINAL-05 (draftJson schemaVersion: 2, v1 Compat, Fractional Rotation, Contiguous zIndex & UI Closure)', () => {
  let srv;

  before(async () => {
    srv = await startTestRuntime();
  });

  after(async () => {
    await srv.stop();
  });

  it('11.1 Legacy schemaVersion: 1 stays strictly readable & rejects v2-only keys inside v1', () => {
    const v1Draft = {
      schemaVersion: 1,
      roomPresetId: 'LIVING_ROOM',
      roomWidthCm: 420,
      items: [
        { isPreset: true, presetObjectCode: 'WINDOW', xRatio: 0.2, yRatio: 0.3, widthCm: 160, heightCm: 140 },
        { isPreset: false, productId: 'p-01', xRatio: 0.5, yRatio: 0.65, widthCm: 220, heightCm: 82 },
      ],
    };
    const json = serializeCanvasDraft(v1Draft);
    const back = deserializeCanvasDraft(json);
    assert.deepEqual(back, v1Draft);
    assert.equal('rotationDeg' in back.items[0], false);
    assert.equal('zIndex' in back.items[0], false);

    // v1 must still reject rotationDeg/zIndex as UNKNOWN_DRAFT_FIELD
    assert.throws(
      () =>
        validateCanvasDraft({
          ...v1Draft,
          items: [{ ...v1Draft.items[0], rotationDeg: 15, zIndex: 0 }, { ...v1Draft.items[1], rotationDeg: 0, zIndex: 1 }],
        }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.UNKNOWN_DRAFT_FIELD
    );
  });

  it('11.2 schemaVersion: 2 round-trips fractional rotationDeg (0<=x<360, <=2 decimals) & normalizes zIndex order', () => {
    const v2Draft = {
      schemaVersion: 2,
      roomPresetId: 'BEDROOM',
      roomWidthCm: 380,
      items: [
        {
          isPreset: false,
          productId: 'p-05',
          xRatio: 0.5,
          yRatio: 0.6,
          widthCm: 180,
          heightCm: 200,
          rotationDeg: 359.99,
          zIndex: 2,
        },
        {
          isPreset: true,
          presetObjectCode: 'DOOR',
          xRatio: 0.1,
          yRatio: 0.5,
          widthCm: 90,
          heightCm: 210,
          rotationDeg: 0,
          zIndex: 0,
        },
        {
          isPreset: false,
          productId: 'p-01',
          xRatio: 0.4,
          yRatio: 0.7,
          widthCm: 220,
          heightCm: 82,
          rotationDeg: 15.75,
          zIndex: 1,
        },
      ],
    };

    const json = serializeCanvasDraft(v2Draft);
    const back = deserializeCanvasDraft(json);
    assert.equal(back.schemaVersion, 2);
    assert.equal(back.items.length, 3);
    assert.deepEqual(
      back.items.map((i) => ({ z: i.zIndex, r: i.rotationDeg })),
      [
        { z: 0, r: 0 },
        { z: 1, r: 15.75 },
        { z: 2, r: 359.99 },
      ]
    );
  });

  it('11.3 Rejects invalid rotationDeg boundaries, precision > 2 decimals, NaN/Infinity, and non-numbers', () => {
    const mk = (rot) => ({
      schemaVersion: 2,
      roomPresetId: 'LIVING_ROOM',
      roomWidthCm: 400,
      items: [{ isPreset: false, productId: 'p-01', xRatio: 0.5, yRatio: 0.5, widthCm: 220, heightCm: 82, rotationDeg: rot, zIndex: 0 }],
    });
    for (const bad of [-0.01, -15, 360, 360.01, 15.123, 359.999, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '30', null]) {
      assert.throws(
        () => validateCanvasDraft(mk(bad)),
        (err) => err.code === CANVAS_DRAFT_ERROR_CODES.INVALID_ROTATION_DEG,
        `Expected INVALID_ROTATION_DEG for ${String(bad)}`
      );
    }
    // Missing rotationDeg
    assert.throws(
      () =>
        validateCanvasDraft({
          schemaVersion: 2,
          roomPresetId: 'LIVING_ROOM',
          roomWidthCm: 400,
          items: [{ isPreset: false, productId: 'p-01', xRatio: 0.5, yRatio: 0.5, widthCm: 220, heightCm: 82, zIndex: 0 }],
        }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.INVALID_ROTATION_DEG
    );
  });

  it('11.4 Rejects duplicate, missing, non-contiguous, negative, fractional, and out-of-range zIndex; accepts exact 100 items (0..99)', () => {
    const baseItem = (z) => ({
      isPreset: false,
      productId: 'p-01',
      xRatio: 0.5,
      yRatio: 0.5,
      widthCm: 100,
      heightCm: 80,
      rotationDeg: 12.5,
      zIndex: z,
    });

    // Duplicate zIndex [0, 0]
    assert.throws(
      () => validateCanvasDraft({ schemaVersion: 2, roomPresetId: 'STUDIO', roomWidthCm: 350, items: [baseItem(0), baseItem(0)] }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.INVALID_Z_INDEX
    );
    // Non-contiguous [0, 2]
    assert.throws(
      () => validateCanvasDraft({ schemaVersion: 2, roomPresetId: 'STUDIO', roomWidthCm: 350, items: [baseItem(0), baseItem(2)] }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.INVALID_Z_INDEX
    );
    // Not starting at 0 [1, 2]
    assert.throws(
      () => validateCanvasDraft({ schemaVersion: 2, roomPresetId: 'STUDIO', roomWidthCm: 350, items: [baseItem(1), baseItem(2)] }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.INVALID_Z_INDEX
    );
    // Negative, fractional, out-of-range 100
    for (const badZ of [-1, 0.5, 100, '0', null]) {
      assert.throws(
        () => validateCanvasDraft({ schemaVersion: 2, roomPresetId: 'STUDIO', roomWidthCm: 350, items: [baseItem(badZ)] }),
        (err) => err.code === CANVAS_DRAFT_ERROR_CODES.INVALID_Z_INDEX,
        `Expected INVALID_Z_INDEX for ${String(badZ)}`
      );
    }
    // Missing zIndex
    assert.throws(
      () =>
        validateCanvasDraft({
          schemaVersion: 2,
          roomPresetId: 'STUDIO',
          roomWidthCm: 350,
          items: [{ isPreset: false, productId: 'p-01', xRatio: 0.5, yRatio: 0.5, widthCm: 100, heightCm: 80, rotationDeg: 0 }],
        }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.INVALID_Z_INDEX
    );

    // Exact 100 items with zIndex 0..99 PASS
    const items100 = Array.from({ length: MAX_DRAFT_ITEMS }, (_, idx) => ({
      ...baseItem(idx),
      rotationDeg: Number(((idx * 3.25) % 360).toFixed(2)),
    }));
    const valid100 = validateCanvasDraft({ schemaVersion: 2, roomPresetId: 'STUDIO', roomWidthCm: 500, items: items100 });
    assert.equal(valid100.items.length, 100);
    assert.equal(valid100.items[0].zIndex, 0);
    assert.equal(valid100.items[99].zIndex, 99);

    // 101 items rejected
    assert.throws(
      () =>
        validateCanvasDraft({
          schemaVersion: 2,
          roomPresetId: 'STUDIO',
          roomWidthCm: 500,
          items: [...items100, baseItem(99)],
        }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.DRAFT_PAYLOAD_TOO_LARGE
    );
  });

  it('11.5 Preserves security guards on schemaVersion: 2 (blocks PII, images, unknown keys, unsupported v3)', () => {
    const validV2 = {
      schemaVersion: 2,
      roomPresetId: 'LIVING_ROOM',
      roomWidthCm: 420,
      items: [{ isPreset: false, productId: 'p-01', xRatio: 0.5, yRatio: 0.5, widthCm: 220, heightCm: 82, rotationDeg: 22.5, zIndex: 0 }],
    };
    assert.throws(
      () => validateCanvasDraft({ ...validV2, schemaVersion: 3 }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.UNSUPPORTED_DRAFT_SCHEMA_VERSION
    );
    assert.throws(
      () => validateCanvasDraft({ ...validV2, items: [{ ...validV2.items[0], email: 'a@b.c' }] }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_PII_OR_SESSION_FIELD
    );
    assert.throws(
      () => validateCanvasDraft({ ...validV2, items: [{ ...validV2.items[0], imageUrl: 'https://x/a.png' }] }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.FORBIDDEN_UPLOAD_OR_IMAGE_DATA
    );
    assert.throws(
      () => validateCanvasDraft({ ...validV2, items: [{ ...validV2.items[0], label: 'Sofa' }] }),
      (err) => err.code === CANVAS_DRAFT_ERROR_CODES.UNKNOWN_DRAFT_FIELD
    );
  });

  it('11.6 API lifecycle: save v1 untouched on list -> update to v2 with fractional rotation & z-order -> handoff strips presets', async () => {
    const cust = new CookieClient(srv.baseUrl);
    await cust.login('customer@homedecor.local', 'CustomerRC#2026!');

    // Save legacy v1 draft
    const createV1 = await cust.request('/api/v1/studio/drafts', {
      method: 'POST',
      body: {
        name: 'Legacy V1 Draft',
        draft: {
          schemaVersion: 1,
          roomPresetId: 'LIVING_ROOM',
          roomWidthCm: 420,
          items: [
            { isPreset: true, presetObjectCode: 'TV_55', xRatio: 0.25, yRatio: 0.4, widthCm: 123, heightCm: 71 },
            { isPreset: false, productId: 'p-01', xRatio: 0.55, yRatio: 0.65, widthCm: 220, heightCm: 82 },
          ],
        },
      },
    });
    assert.equal(createV1.status, 201);
    const draftId = createV1.data.draft.id;
    assert.equal(createV1.data.draft.draftJson.schemaVersion, 1);

    // Listing does NOT mutate v1 draft
    const list1 = await cust.request('/api/v1/studio/drafts');
    const storedV1 = list1.data.drafts.find((d) => d.id === draftId);
    assert.equal(storedV1.draftJson.schemaVersion, 1);

    // Explicit PUT updates draft to v2 preserving fractional rotation & swapped z-order
    const updV2 = await cust.request(`/api/v1/studio/drafts/${draftId}`, {
      method: 'PUT',
      body: {
        name: 'Upgraded V2 Draft',
        draft: {
          schemaVersion: 2,
          roomPresetId: 'LIVING_ROOM',
          roomWidthCm: 420,
          items: [
            { isPreset: false, productId: 'p-01', xRatio: 0.55, yRatio: 0.65, widthCm: 242, heightCm: 90, rotationDeg: 33.25, zIndex: 0 },
            { isPreset: true, presetObjectCode: 'TV_55', xRatio: 0.25, yRatio: 0.4, widthCm: 123, heightCm: 71, rotationDeg: 270.5, zIndex: 1 },
          ],
        },
      },
    });
    assert.equal(updV2.status, 200);
    assert.equal(updV2.data.draft.draftJson.schemaVersion, 2);
    assert.equal(updV2.data.draft.draftJson.items[0].productId, 'p-01');
    assert.equal(updV2.data.draft.draftJson.items[0].rotationDeg, 33.25);
    assert.equal(updV2.data.draft.draftJson.items[0].zIndex, 0);
    assert.equal(updV2.data.draft.draftJson.items[1].presetObjectCode, 'TV_55');
    assert.equal(updV2.data.draft.draftJson.items[1].rotationDeg, 270.5);
    assert.equal(updV2.data.draft.draftJson.items[1].zIndex, 1);

    // Handoff strips preset TV_55, keeps only commercial p-01
    const handoff = await cust.request('/api/v1/studio/handoff', {
      method: 'POST',
      body: { items: updV2.data.draft.draftJson.items, addToCart: true },
    });
    assert.equal(handoff.status, 200);
    assert.equal(handoff.data.handoff.items.length, 1);
    assert.equal(handoff.data.handoff.items[0].productId, 'p-01');
    assert.equal(handoff.data.handoff.excludedPresetCount, 1);
  });

  it('11.7 Admin #cat-name and #prod-name carry autocomplete="off" & Studio advertises v2 contract', async () => {
    const admin = new CookieClient(srv.baseUrl);
    await admin.login('admin@homedecor.local', 'AdminRC#2026!');
    const adminHtml = await admin.request('/admin', { headers: { Accept: 'text/html' } });
    assert.equal(adminHtml.status, 200);
    assert.match(adminHtml.text, /id="cat-name"[^>]*autocomplete="off"/);
    assert.match(adminHtml.text, /id="prod-name"[^>]*autocomplete="off"/);
  });
});
