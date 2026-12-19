'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ODG06_ASSET_SLOTS_47 } = require('../../src/config/catalogSeedData');
const { detectImageMagicMime } = require('../../src/infra/cryptoSecurity');

const MAX_COMMERCIAL_ASSET_BYTES = 5 * 1024 * 1024;
const ALLOWED_COMMERCIAL_LICENSES = new Set([
  'COMMERCIAL_OWNED',
  'COMMERCIAL_PAID_LICENSE',
  'COMMERCIAL_CC0_VERIFIED',
  'COMMERCIAL_ROYALTY_FREE_VERIFIED',
]);

/**
 * DEF-10: Parses real PNG chunk structure (`length[4] + type[4] + data[length] + crc[4]`)
 * to verify alpha/transparency support (IHDR colorType 4/6 OR an actual `tRNS` chunk).
 * Eliminates false positives from raw byte substrings inside IDAT/text chunks.
 */
function pngSupportsTransparency(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return false;
  // Verify exact 8-byte PNG signature
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(pngSig)) return false;

  let offset = 8;
  let seenIhdr = false;
  let hasAlpha = false;

  while (offset + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    const nextOffset = dataEnd + 4; // skip 4-byte CRC

    if (nextOffset > buf.length) {
      // Truncated/corrupt PNG chunk structure
      return false;
    }

    if (!seenIhdr) {
      if (chunkType !== 'IHDR' || chunkLen < 13) return false;
      seenIhdr = true;
      const colorType = buf[dataStart + 9];
      if (colorType === 4 || colorType === 6) {
        hasAlpha = true;
      }
    } else if (chunkType === 'tRNS') {
      hasAlpha = true;
    } else if (chunkType === 'IEND') {
      break;
    }

    offset = nextOffset;
  }

  return seenIhdr && hasAlpha;
}

/**
 * Evaluates ODG-06 / D6.2b 47 mandatory commercial 2.5D asset slots strictly and honestly.
 * Never fabricates or promotes academic/placeholder assets to COMMERCIAL_READY.
 */
function evaluateOdg06AssetReadiness(manifestSlots = ODG06_ASSET_SLOTS_47, { assetRootDir = null } = {}) {
  const bySlotId = new Map((manifestSlots || []).map((s) => [s.slotId, s]));
  const results = [];
  let commercialReadyCount = 0;

  for (const canonical of ODG06_ASSET_SLOTS_47) {
    const slotGroup = canonical.slotGroup || canonical.group;
    const candidate = bySlotId.get(canonical.slotId) || canonical;
    const issues = [];

    if (candidate.status !== 'COMMERCIAL_READY') {
      issues.push(`STATUS_NOT_COMMERCIAL_READY:${candidate.status || 'MISSING'}`);
    }
    if (!ALLOWED_COMMERCIAL_LICENSES.has(String(candidate.licenseStatus || ''))) {
      issues.push(`UNVERIFIED_COMMERCIAL_LICENSE:${candidate.licenseStatus || 'MISSING'}`);
    }
    if (!candidate.provenanceRef || String(candidate.provenanceRef).trim().length < 8) {
      issues.push('MISSING_PROVENANCE_REF');
    }
    if (/academic-demo|placeholder|schematic/i.test(String(candidate.provenanceRef || '') + String(candidate.filePath || ''))) {
      issues.push('FORBIDDEN_ACADEMIC_OR_PLACEHOLDER_SUBSTITUTE');
    }

    if (assetRootDir && candidate.filePath) {
      const rootResolved = path.resolve(assetRootDir);
      const resolved = path.resolve(rootResolved, candidate.filePath);
      if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
        issues.push('PATH_TRAVERSAL_REJECTED');
      } else if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        issues.push('ASSET_FILE_MISSING');
      } else {
        const buf = fs.readFileSync(resolved);
        if (buf.length === 0 || buf.length > MAX_COMMERCIAL_ASSET_BYTES) {
          issues.push('INVALID_ASSET_BYTE_SIZE');
        }
        const detectedMime = detectImageMagicMime(buf);
        if (!detectedMime) {
          issues.push('UNSUPPORTED_OR_CORRUPT_IMAGE_MAGIC_BYTES');
        }
        if (slotGroup === 'G1_G2_PRODUCT_T04_CUTOUT') {
          if (detectedMime !== 'image/png') {
            issues.push('T04_CUTOUT_MUST_BE_PNG');
          } else if (!pngSupportsTransparency(buf)) {
            issues.push('T04_CUTOUT_MISSING_ALPHA_TRANSPARENCY');
          }
        }
      }
    } else if (candidate.status === 'COMMERCIAL_READY') {
      issues.push('MISSING_VERIFIED_FILE_PATH');
    }

    const slotPassed = issues.length === 0;
    if (slotPassed) commercialReadyCount += 1;

    results.push({
      slotId: canonical.slotId,
      slotGroup,
      targetRef: canonical.targetRef,
      passed: slotPassed,
      issues,
    });
  }

  return {
    gate: 'ODG-06 / D6.2b',
    mandatoryCoreSlots: ODG06_ASSET_SLOTS_47.length,
    commercialReadyCount,
    blockedSlotCount: ODG06_ASSET_SLOTS_47.length - commercialReadyCount,
    commercialGatePassed: commercialReadyCount === ODG06_ASSET_SLOTS_47.length,
    status:
      commercialReadyCount === ODG06_ASSET_SLOTS_47.length
        ? 'COMMERCIAL_READY'
        : 'BLOCKED_EXTERNAL_ODG06',
    slots: results,
  };
}

if (require.main === module) {
  const report = evaluateOdg06AssetReadiness(ODG06_ASSET_SLOTS_47);
  console.log(
    JSON.stringify(
      {
        gate: report.gate,
        status: report.status,
        mandatoryCoreSlots: report.mandatoryCoreSlots,
        commercialReadyCount: report.commercialReadyCount,
        blockedSlotCount: report.blockedSlotCount,
        commercialGatePassed: report.commercialGatePassed,
      },
      null,
      2
    )
  );
  process.exit(report.commercialGatePassed ? 0 : 10);
}

module.exports = Object.freeze({
  ALLOWED_COMMERCIAL_LICENSES,
  pngSupportsTransparency,
  evaluateOdg06AssetReadiness,
});
