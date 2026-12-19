'use strict';

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

// ADR-LOCK-06 (PDR-03 / ODG-01): exact decimal 5,000,000 bytes, JPEG/PNG/WebP magic bytes
const MAX_ROOM_UPLOAD_BYTES = 5_000_000;
const ALLOWED_UPLOAD_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);

// ADR-02 / Frozen FR-C2.1: bcryptjs with 10 salt rounds for all new & rehashed passwords,
// while preserving legacy scrypt$ verification for seamless zero-reset migration.
const BCRYPT_SALT_ROUNDS = 10;
const BCRYPT_HASH_PREFIX_RE = /^\$2[aby]\$(\d{2})\$/;
const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });

function assertPasswordPolicy(plainPassword) {
  if (typeof plainPassword !== 'string' || plainPassword.length < 8 || plainPassword.length > 128) {
    const err = new Error('Password must be between 8 and 128 characters');
    err.code = 'INVALID_PASSWORD_POLICY';
    throw err;
  }
}

function hashPassword(plainPassword) {
  assertPasswordPolicy(plainPassword);
  return bcrypt.hashSync(plainPassword, BCRYPT_SALT_ROUNDS);
}

function hashLegacyScryptPassword(plainPassword) {
  assertPasswordPolicy(plainPassword);
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plainPassword, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt}$${derived}`;
}

function isBcryptHash(storedHash) {
  return typeof storedHash === 'string' && BCRYPT_HASH_PREFIX_RE.test(storedHash);
}

function isLegacyScryptHash(storedHash) {
  return typeof storedHash === 'string' && storedHash.startsWith('scrypt$');
}

function needsPasswordRehash(storedHash) {
  if (typeof storedHash !== 'string') return false;
  if (isLegacyScryptHash(storedHash)) return true;
  const m = storedHash.match(BCRYPT_HASH_PREFIX_RE);
  if (!m) return false;
  return Number(m[1]) < BCRYPT_SALT_ROUNDS;
}

function verifyPassword(plainPassword, storedHash) {
  if (typeof plainPassword !== 'string' || typeof storedHash !== 'string') return false;
  if (isBcryptHash(storedHash)) {
    try {
      return bcrypt.compareSync(plainPassword, storedHash);
    } catch (_) {
      return false;
    }
  }
  if (!isLegacyScryptHash(storedHash)) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const expectedHex = parts[5];
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || !salt || !expectedHex) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = crypto.scryptSync(plainPassword, salt, expectedBuf.length, { N, r, p });
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function generateOpaqueToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

function constantTimeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function computeHmacSha256Hex(payloadString, secret) {
  return crypto.createHmac('sha256', String(secret)).update(String(payloadString), 'utf8').digest('hex');
}

function verifyHmacSha256Hex(payloadString, providedHex, secret) {
  if (typeof providedHex !== 'string' || !/^[0-9a-f]{64}$/i.test(providedHex.trim())) {
    return false;
  }
  const expected = computeHmacSha256Hex(payloadString, secret);
  return constantTimeStringEqual(providedHex.trim().toLowerCase(), expected);
}

/**
 * Detects real image type from raw file magic bytes (never trusts Content-Type or filename extension).
 */
function detectImageMagicMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Validates room image upload per ADR-LOCK-06 (5,000,000 bytes decimal, JPEG/PNG/WebP magic bytes,
 * safe filename with zero path traversal, and quality signals instead of hard 400 aspect rejection).
 */
function validateRoomImageUpload({ buffer, declaredMimeType = null, filename = 'room.jpg', widthPx = null, heightPx = null }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, code: 'EMPTY_UPLOAD', message: 'Image payload is empty' };
  }
  if (buffer.length > MAX_ROOM_UPLOAD_BYTES) {
    return {
      ok: false,
      code: 'UPLOAD_TOO_LARGE',
      message: `Image size exceeds ${MAX_ROOM_UPLOAD_BYTES} bytes limit`,
    };
  }

  // Block path traversal & control characters in original filename
  const safeBaseName = String(filename || 'room')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 80);

  if (String(filename || '').includes('..')) {
    return { ok: false, code: 'INVALID_FILENAME_PATH_TRAVERSAL', message: 'Path traversal sequence rejected' };
  }

  const detectedMime = detectImageMagicMime(buffer);
  if (!detectedMime || !ALLOWED_UPLOAD_MIME_TYPES.includes(detectedMime)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_IMAGE_MAGIC_BYTES',
      message: 'File signature must be valid JPEG, PNG, or WebP',
    };
  }

  if (declaredMimeType && declaredMimeType.toLowerCase() !== detectedMime) {
    return {
      ok: false,
      code: 'MIME_SIGNATURE_MISMATCH',
      message: 'Declared MIME type does not match binary signature',
    };
  }

  // ADR-LOCK-06 (PDR-04 / ODG-02): emit quality signals for aspect ratio / resolution rather than HTTP 400 hard block
  const qualitySignals = [];
  if (typeof widthPx === 'number' && typeof heightPx === 'number' && widthPx > 0 && heightPx > 0) {
    if (widthPx / heightPx > 1.8) {
      qualitySignals.push('WIDE_ASPECT_RATIO_ABOVE_1_8');
    }
    if (widthPx < 1024 || heightPx < 768) {
      qualitySignals.push('LOW_RESOLUTION_BELOW_1024X768');
    }
  }

  return {
    ok: true,
    detectedMime,
    byteLength: buffer.length,
    sanitizedFilename: safeBaseName || 'room.bin',
    storageKey: `private_temp_room_${crypto.randomUUID()}.${detectedMime.split('/')[1]}`,
    qualitySignals,
    privacyBoundary: 'LOCAL_ONLY_NO_CLOUD_AI_TRANSFER',
  };
}

module.exports = Object.freeze({
  MAX_ROOM_UPLOAD_BYTES,
  ALLOWED_UPLOAD_MIME_TYPES,
  BCRYPT_SALT_ROUNDS,
  hashPassword,
  hashLegacyScryptPassword,
  isBcryptHash,
  isLegacyScryptHash,
  needsPasswordRehash,
  verifyPassword,
  generateOpaqueToken,
  constantTimeStringEqual,
  computeHmacSha256Hex,
  verifyHmacSha256Hex,
  detectImageMagicMime,
  validateRoomImageUpload,
});
