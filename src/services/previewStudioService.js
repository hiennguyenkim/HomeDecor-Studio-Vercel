'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { evaluateWallAndSpaceFit, ROOM_PRESETS_CM } = require('../domain/wallAndSpaceFit');
const { computeCanvasScaledLayout } = require('../domain/canvasScaleLayout');
const {
  validateCanvasDraft,
  serializeCanvasDraft,
  deserializeCanvasDraft,
} = require('../domain/canvasDraftSerializer');
const { buildCanvasPurchaseHandoff } = require('../domain/canvasPurchaseHandoff');
const { validateRoomImageUpload, constantTimeStringEqual } = require('../infra/cryptoSecurity');
const {
  createLocalPrivateObjectStorage,
  createHttpSignedObjectStorageAdapter,
} = require('../infra/privateObjectStorageAdapter');
const { STUDIO_PRESET_ROOMS, STUDIO_PRESET_OBJECTS } = require('../config/catalogSeedData');
const { formatUtcPlus7Iso } = require('../config/timezone');
const { AppError } = require('../middlewares/errorHandler');

const SAFE_STORAGE_KEY_RE = /^(?:(?:temp_rooms|private)\/)?[A-Za-z0-9._-]{4,128}$/;

function createPreviewStudioService({ repository, cartService, config, logger = null, storageAdapter = null }) {
  const privateUploadRootDir = path.resolve(
    (config && config.server && config.server.privateUploadDir) ||
      path.resolve(__dirname, '..', '..', 'storage', 'temp_rooms')
  );
  const activeStorageAdapter =
    storageAdapter ||
    (config &&
    config.server &&
    config.server.privateUploadStorageDriver === 's3_presigned_http' &&
    config.server.objectStorageEndpoint
      ? createHttpSignedObjectStorageAdapter({
          endpoint: config.server.objectStorageEndpoint,
          bucket: config.server.objectStorageBucket,
          accessKeyId: config.server.objectStorageAccessKeyId,
          secretAccessKey: config.server.objectStorageSecretAccessKey,
        })
      : createLocalPrivateObjectStorage({ rootDir: privateUploadRootDir }));

  function resolveCanonicalPrivateFilePath(storageKey) {
    const rawKey = String(storageKey || '');
    // DEF-06: Reject any path traversal sequence, backslash, absolute path, or unexpected prefix fail-closed
    if (
      !rawKey ||
      rawKey.includes('..') ||
      rawKey.includes('\\') ||
      rawKey.includes('\0') ||
      rawKey.startsWith('/') ||
      !SAFE_STORAGE_KEY_RE.test(rawKey)
    ) {
      const err = new Error('Invalid or unsafe storage key');
      err.code = 'INVALID_STORAGE_KEY';
      throw err;
    }
    const baseName = path.basename(rawKey);
    const resolved = path.resolve(privateUploadRootDir, baseName);
    if (resolved !== privateUploadRootDir && !resolved.startsWith(privateUploadRootDir + path.sep)) {
      const err = new Error('Path traversal rejected for private room storage');
      err.code = 'PATH_TRAVERSAL_REJECTED';
      throw err;
    }
    return { baseName, resolved };
  }

  function assertPrivateRoomUploadEnabled() {
    if (!config || !config.features || !config.features.privateRoomUpload) {
      throw new AppError(
        'Private room upload storage is feature-gated OFF pending P1-02 Security & Legal sign-off (BLK-03)',
        {
          statusCode: 403,
          code: 'PRIVATE_ROOM_UPLOAD_GATE_CLOSED',
          publicMessage:
            'Lưu trữ ảnh phòng riêng tư đang bị khóa theo cổng Pháp lý/Bảo mật (P1-02 / BLK-03).',
        }
      );
    }
  }

  function assertRoomPrincipalAuthorized(record, { user = null, guestToken = null } = {}) {
    if (user && user.role === 'ADMIN') return;
    if (record.userId && user && constantTimeStringEqual(String(record.userId), String(user.id))) return;
    if (record.guestToken && guestToken && constantTimeStringEqual(String(record.guestToken), String(guestToken))) return;
    throw new AppError('Forbidden access to private room upload', {
      statusCode: 403,
      code: 'FORBIDDEN_ROOM_ACCESS',
      publicMessage: 'Bạn không có quyền truy cập ảnh phòng riêng tư này.',
    });
  }

  function getStudioPresets() {
    return {
      rooms: STUDIO_PRESET_ROOMS,
      presetObjects: STUDIO_PRESET_OBJECTS,
      wallFitRoomPresets: ROOM_PRESETS_CM,
      renderer: 'fabric@7.4.0',
      privateRoomUploadEnabled: Boolean(config && config.features && config.features.privateRoomUpload),
      aiVisionEnabled: false,
      aiVisionStatus: 'DEFERRED_RELEASE_1_ADR_PROD_06',
    };
  }

  function runWallFitCheck(input) {
    try {
      return evaluateWallAndSpaceFit(input);
    } catch (err) {
      throw new AppError(err.message, {
        statusCode: 400,
        code: err.code || 'INVALID_WALL_FIT_INPUT',
        publicMessage: err.message,
      });
    }
  }

  function computeLayout(input) {
    try {
      return computeCanvasScaledLayout(input);
    } catch (err) {
      throw new AppError(err.message, {
        statusCode: 400,
        code: err.code || 'INVALID_LAYOUT_INPUT',
        publicMessage: err.message,
      });
    }
  }

  async function saveDraft(userId, { id = null, name, draft }, { correlationId = null } = {}) {
    if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 120) {
      throw new AppError('Draft name must be 2..120 characters', {
        statusCode: 400,
        code: 'INVALID_DRAFT_NAME',
        publicMessage: 'Tên bản phối phòng phải từ 2 đến 120 ký tự.',
      });
    }

    let validated;
    let serialized;
    try {
      validated = validateCanvasDraft(draft);
      serialized = serializeCanvasDraft(validated);
      // Round-trip sanity check via frozen deserializer
      deserializeCanvasDraft(serialized);
    } catch (err) {
      throw new AppError(err.message, {
        statusCode: 400,
        code: err.code || 'INVALID_CANVAS_DRAFT',
        publicMessage: err.message,
      });
    }

    if (id) {
      const existing = await repository.findRoomDraftById(id);
      if (existing && existing.userId !== userId) {
        throw new AppError('Forbidden draft ownership', {
          statusCode: 403,
          code: 'FORBIDDEN_DRAFT_ACCESS',
          publicMessage: 'Bạn không có quyền chỉnh sửa bản phối phòng này.',
        });
      }
    }

    const saved = await repository.saveRoomDraft({
      id,
      userId,
      name: name.trim(),
      roomPresetId: validated.roomPresetId,
      roomWidthCm: validated.roomWidthCm,
      draftJson: validated,
    });

    await repository.appendAuditLog({
      actorUserId: userId,
      actorRole: 'CUSTOMER',
      action: id ? 'STUDIO_DRAFT_UPDATED' : 'STUDIO_DRAFT_CREATED',
      entityType: 'ROOM_DRAFT',
      entityId: saved.id,
      correlationId,
      metadata: {
        roomPresetId: saved.roomPresetId,
        itemCount: validated.items.length,
      },
    });

    return saved;
  }

  async function listUserDrafts(userId) {
    return repository.listRoomDraftsByUser(userId);
  }

  async function deleteDraft(userId, draftId, { correlationId = null } = {}) {
    const existing = await repository.findRoomDraftById(draftId);
    if (!existing) {
      throw new AppError('Draft not found', { statusCode: 404, code: 'DRAFT_NOT_FOUND', publicMessage: 'Không tìm thấy bản phối phòng.' });
    }
    if (existing.userId !== userId) {
      throw new AppError('Forbidden draft ownership', { statusCode: 403, code: 'FORBIDDEN_DRAFT_ACCESS', publicMessage: 'Bạn không có quyền xóa bản phối này.' });
    }
    await repository.deleteRoomDraft(draftId);
    await repository.appendAuditLog({
      actorUserId: userId,
      actorRole: 'CUSTOMER',
      action: 'STUDIO_DRAFT_DELETED',
      entityType: 'ROOM_DRAFT',
      entityId: draftId,
      correlationId,
      metadata: {},
    });
    return { deleted: true, id: draftId };
  }

  /**
   * Filters commercial items out of a canvas (stripping isPreset === true objects via WP-GREEN-05B-2)
   * and optionally adds every commercial item directly to the authenticated customer's cart.
   */
  async function handoffCanvasToCart(userId, canvasItems, { addToCart = false } = {}) {
    let handoff;
    try {
      const rawHandoff = buildCanvasPurchaseHandoff(canvasItems);
      const commercialCount = rawHandoff.items.reduce((sum, it) => sum + it.quantity, 0);
      handoff = {
        ...rawHandoff,
        excludedPresetCount: Math.max(0, canvasItems.length - commercialCount),
      };
    } catch (err) {
      throw new AppError(err.message, {
        statusCode: 400,
        code: err.code || 'INVALID_CANVAS_HANDOFF',
        publicMessage: err.message,
      });
    }

    if (!addToCart || !handoff.hasCommercialItems) {
      return { handoff, addedResults: [], cart: userId ? await cartService.buildCartSummary(userId) : null };
    }

    const addedResults = [];
    for (const item of handoff.items) {
      const res = await cartService.addRetailItem(userId, {
        productId: item.productId,
        quantity: item.quantity,
      });
      addedResults.push({ productId: item.productId, requestedQty: item.quantity, clamped: res.clamped });
    }

    return {
      handoff,
      addedResults,
      cart: await cartService.buildCartSummary(userId),
    };
  }

  async function validateAndRegisterRoomUpload({
    userId = null,
    guestToken = null,
    buffer,
    declaredMimeType,
    filename,
    widthPx,
    heightPx,
    persistPrivateFile = false,
    correlationId = null,
  }) {
    if (!config.features.roomUploadValidation) {
      throw new AppError('Room upload disabled by config', { statusCode: 403, code: 'ROOM_UPLOAD_DISABLED', publicMessage: 'Tải ảnh phòng đang tắt.' });
    }
    if (persistPrivateFile) {
      assertPrivateRoomUploadEnabled();
    }
    const validation = validateRoomImageUpload({ buffer, declaredMimeType, filename, widthPx, heightPx });
    if (!validation.ok) {
      throw new AppError(validation.message, {
        statusCode: 400,
        code: validation.code,
        publicMessage: validation.message,
      });
    }

    const shouldWriteDisk = Boolean(persistPrivateFile && config.features.privateRoomUpload);
    let storedPhysically = false;
    if (shouldWriteDisk) {
      resolveCanonicalPrivateFilePath(validation.storageKey);
      await activeStorageAdapter.putObject({
        storageKey: validation.storageKey,
        buffer,
        contentType: validation.detectedMime,
      });
      storedPhysically = true;
    }

    const expiresAt = formatUtcPlus7Iso(new Date(Date.now() + 24 * 3600 * 1000));
    let record;
    try {
      record = await repository.createUploadedRoomRecord({
        userId,
        guestToken: userId ? null : guestToken,
        storageKey: validation.storageKey,
        detectedMime: validation.detectedMime,
        byteLength: validation.byteLength,
        expiresAt,
        qualitySignals: validation.qualitySignals,
        privacyBoundary: validation.privacyBoundary,
      });
    } catch (dbErr) {
      if (storedPhysically) {
        try {
          await activeStorageAdapter.deleteObject({ storageKey: validation.storageKey });
        } catch (_) {}
      }
      throw dbErr;
    }

    await repository.appendAuditLog({
      actorUserId: userId,
      actorRole: userId ? 'CUSTOMER' : 'GUEST',
      action: storedPhysically ? 'PRIVATE_ROOM_UPLOADED' : 'ROOM_UPLOAD_VALIDATED',
      entityType: 'UPLOADED_ROOM',
      entityId: record.id,
      correlationId,
      metadata: {
        detectedMime: validation.detectedMime,
        byteLength: validation.byteLength,
        storedPhysically,
        privateGateEnabled: Boolean(config.features.privateRoomUpload),
      },
    });

    return {
      ...record,
      storedPhysically,
      privateUploadGateEnabled: Boolean(config.features.privateRoomUpload),
      qualitySignals: validation.qualitySignals,
      privacyBoundary: validation.privacyBoundary,
    };
  }

  async function readPrivateRoomUpload(roomId, { user = null, guestToken = null } = {}) {
    assertPrivateRoomUploadEnabled();
    const record = await repository.findUploadedRoomById(roomId);
    if (!record) {
      throw new AppError('Uploaded room not found', {
        statusCode: 404,
        code: 'UPLOADED_ROOM_NOT_FOUND',
        publicMessage: 'Không tìm thấy ảnh phòng.',
      });
    }
    assertRoomPrincipalAuthorized(record, { user, guestToken });
    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
      throw new AppError('Uploaded room expired', {
        statusCode: 410,
        code: 'UPLOADED_ROOM_EXPIRED',
        publicMessage: 'Ảnh phòng đã hết hạn lưu trữ 24 giờ.',
      });
    }
    resolveCanonicalPrivateFilePath(record.storageKey);
    let buffer;
    try {
      buffer = await activeStorageAdapter.getObject({ storageKey: record.storageKey });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new AppError('Private room file missing on disk', {
          statusCode: 404,
          code: 'UPLOADED_ROOM_FILE_MISSING',
          publicMessage: 'Tệp ảnh phòng không còn tồn tại.',
        });
      }
      throw err;
    }
    return { record, buffer };
  }

  async function deletePrivateRoomUpload(roomId, { user = null, guestToken = null, correlationId = null } = {}) {
    const record = await repository.findUploadedRoomById(roomId);
    if (!record) {
      throw new AppError('Uploaded room not found', {
        statusCode: 404,
        code: 'UPLOADED_ROOM_NOT_FOUND',
        publicMessage: 'Không tìm thấy ảnh phòng.',
      });
    }
    assertRoomPrincipalAuthorized(record, { user, guestToken });

    let fileUnlinked = false;
    let unlinkError = null;
    if (record.storageKey) {
      try {
        resolveCanonicalPrivateFilePath(record.storageKey);
        const delRes = await activeStorageAdapter.deleteObject({ storageKey: record.storageKey });
        fileUnlinked = Boolean(delRes && delRes.deleted);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          unlinkError = err ? err.code || err.message : 'UNLINK_FAILED';
          if (logger) {
            logger.warn('private_room_unlink_failed', { correlationId, roomId, errorCode: unlinkError });
          }
          // DEF-07: Do NOT delete DB record while physical file failed to unlink (prevents permanent orphan!)
          throw new AppError('Failed to unlink private room file; DB record retained for safe retry', {
            statusCode: 500,
            code: 'PRIVATE_ROOM_FILE_UNLINK_FAILED',
            publicMessage: 'Không thể xóa tệp ảnh phòng vật lý; vui lòng thử lại sau.',
          });
        }
      }
    }

    await repository.deleteUploadedRoomById(roomId);
    await repository.appendAuditLog({
      actorUserId: user ? user.id : null,
      actorRole: user ? user.role : 'GUEST',
      action: 'PRIVATE_ROOM_DELETED',
      entityType: 'UPLOADED_ROOM',
      entityId: roomId,
      correlationId,
      metadata: { fileUnlinked, unlinkError },
    });
    return { deleted: true, id: roomId, fileUnlinked, unlinkError };
  }

  /**
   * DEF-07: Crash-recoverable, idempotent TTL purge.
   * Always unlinks physical file FIRST (treating ENOENT as safely gone), and ONLY deletes
   * the DB row after physical removal succeeds. If unlink fails (EACCES/EBUSY/etc.),
   * the DB row is intentionally retained so the next worker cycle retries cleanly.
   */
  async function purgeExpiredUploads({ nowIso = formatUtcPlus7Iso(new Date()), actor = { id: null, role: 'SYSTEM' }, correlationId = null } = {}) {
    let candidates = [];
    if (typeof repository.listExpiredUploadedRooms === 'function') {
      candidates = await repository.listExpiredUploadedRooms(nowIso);
    } else {
      const legacy = await repository.purgeExpiredUploadedRooms(nowIso);
      const keys = Array.isArray(legacy.purgedStorageKeys) ? legacy.purgedStorageKeys : [];
      let filesUnlinkedCount = 0;
      const fileUnlinkErrors = [];
      for (const key of keys) {
        try {
          resolveCanonicalPrivateFilePath(key);
          const delRes = await activeStorageAdapter.deleteObject({ storageKey: key });
          if (delRes && delRes.deleted) filesUnlinkedCount += 1;
        } catch (err) {
          if (err && err.code !== 'ENOENT') {
            fileUnlinkErrors.push({ key: path.basename(String(key)), code: err.code || 'UNLINK_ERROR' });
          }
        }
      }
      return {
        purgedCount: legacy.purgedCount,
        filesUnlinkedCount,
        fileUnlinkErrors,
        retainedForRetryCount: fileUnlinkErrors.length,
        cutoffIso: nowIso,
      };
    }

    let purgedCount = 0;
    let filesUnlinkedCount = 0;
    const fileUnlinkErrors = [];

    for (const rec of candidates) {
      let safeToDeleteDb = true;
      if (rec.storageKey) {
        try {
          resolveCanonicalPrivateFilePath(rec.storageKey);
          const delRes = await activeStorageAdapter.deleteObject({ storageKey: rec.storageKey });
          if (delRes && delRes.deleted) filesUnlinkedCount += 1;
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            // File already absent (or metadata-only validation record) -> safe to remove DB row
            safeToDeleteDb = true;
          } else {
            safeToDeleteDb = false;
            const errCode = (err && err.code) || 'UNLINK_ERROR';
            fileUnlinkErrors.push({ id: rec.id, key: path.basename(String(rec.storageKey)), code: errCode });
            if (logger) {
              logger.warn('expired_room_file_unlink_failed', { correlationId, roomId: rec.id, errorCode: errCode });
            }
          }
        }
      }

      if (safeToDeleteDb) {
        const deleted = await repository.deleteUploadedRoomById(rec.id);
        if (deleted) purgedCount += 1;
      }
    }

    await repository.appendAuditLog({
      actorUserId: actor.id,
      actorRole: actor.role,
      action: 'UPLOADED_ROOMS_TTL_PURGED',
      entityType: 'UPLOADED_ROOM',
      entityId: 'TTL_SWEEP',
      correlationId,
      metadata: {
        purgedCount,
        filesUnlinkedCount,
        fileUnlinkErrorCount: fileUnlinkErrors.length,
        retainedForRetryCount: fileUnlinkErrors.length,
        cutoffIso: nowIso,
      },
    });
    return {
      purgedCount,
      filesUnlinkedCount,
      fileUnlinkErrors,
      retainedForRetryCount: fileUnlinkErrors.length,
      cutoffIso: nowIso,
    };
  }

  return Object.freeze({
    privateUploadRootDir,
    getStudioPresets,
    runWallFitCheck,
    computeLayout,
    saveDraft,
    listUserDrafts,
    deleteDraft,
    handoffCanvasToCart,
    validateAndRegisterRoomUpload,
    readPrivateRoomUpload,
    deletePrivateRoomUpload,
    purgeExpiredUploads,
  });
}

module.exports = Object.freeze({
  createPreviewStudioService,
});
