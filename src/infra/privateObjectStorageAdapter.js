'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SAFE_STORAGE_KEY_RE = /^(?:(?:temp_rooms|private)\/)?[A-Za-z0-9._-]{4,128}$/;

function assertSafeStorageKey(storageKey) {
  const rawKey = String(storageKey || '');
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
  return path.basename(rawKey);
}

function createLocalPrivateObjectStorage({ rootDir }) {
  const resolvedRoot = path.resolve(rootDir);

  function resolvePath(storageKey) {
    const baseName = assertSafeStorageKey(storageKey);
    const resolved = path.resolve(resolvedRoot, baseName);
    if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
      const err = new Error('Path traversal rejected for private room storage');
      err.code = 'PATH_TRAVERSAL_REJECTED';
      throw err;
    }
    return resolved;
  }

  return Object.freeze({
    driverName: 'local',
    async putObject({ storageKey, buffer }) {
      const resolved = resolvePath(storageKey);
      await fs.promises.mkdir(resolvedRoot, { recursive: true });
      await fs.promises.writeFile(resolved, buffer, { mode: 0o600 });
      return { stored: true, driver: 'local' };
    },
    async getObject({ storageKey }) {
      const resolved = resolvePath(storageKey);
      return fs.promises.readFile(resolved);
    },
    async deleteObject({ storageKey }) {
      const resolved = resolvePath(storageKey);
      try {
        await fs.promises.unlink(resolved);
        return { deleted: true, notFound: false };
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return { deleted: false, notFound: true };
        }
        throw err;
      }
    },
  });
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
}

function buildAwsSigV4Headers({
  method,
  url,
  body = Buffer.alloc(0),
  contentType = null,
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  service = 's3',
  nowDate = new Date(),
}) {
  const parsed = new URL(url);
  const amzDate = nowDate.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);

  const canonicalHeadersMap = {
    host: parsed.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (contentType) canonicalHeadersMap['content-type'] = contentType;

  const sortedNames = Object.keys(canonicalHeadersMap).sort();
  const canonicalHeaders = sortedNames.map((k) => `${k}:${canonicalHeadersMap[k]}\n`).join('');
  const signedHeaders = sortedNames.join(';');
  const canonicalRequest = [
    method.toUpperCase(),
    parsed.pathname,
    parsed.search ? parsed.search.slice(1) : '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const headers = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (contentType) headers['content-type'] = contentType;
  return headers;
}

/**
 * Multi-instance Private Object Storage adapter (AWS SigV4 HTTP compatible with S3 / Cloudflare R2 / MinIO).
 * Zero external npm dependencies; feature-gated OFF behind FEATURE_PRIVATE_ROOM_UPLOAD=false.
 */
function createHttpSignedObjectStorageAdapter({
  endpoint,
  bucket,
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  keyPrefix = 'private_rooms',
  fetchImpl = global.fetch,
  timeoutMs = 8000,
}) {
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw Object.assign(new Error('Object storage configuration incomplete (values redacted)'), {
      code: 'OBJECT_STORAGE_CONFIG_MISSING',
    });
  }
  const baseEndpoint = String(endpoint).replace(/\/+$/, '');
  const cleanBucket = encodeURIComponent(String(bucket).trim());
  const cleanPrefix = String(keyPrefix || '').replace(/^\/+|\/+$/g, '');

  function objectUrl(storageKey) {
    const baseName = assertSafeStorageKey(storageKey);
    const keyPath = cleanPrefix ? `${cleanPrefix}/${baseName}` : baseName;
    return `${baseEndpoint}/${cleanBucket}/${keyPath}`;
  }

  async function request(method, url, { body = null, contentType = null } = {}) {
    const bodyBuf = body ? (Buffer.isBuffer(body) ? body : Buffer.from(body)) : Buffer.alloc(0);
    const headers = buildAwsSigV4Headers({
      method,
      url,
      body: bodyBuf,
      contentType,
      accessKeyId,
      secretAccessKey,
      region,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      return await fetchImpl(url, {
        method,
        headers,
        body: method === 'PUT' ? bodyBuf : undefined,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    driverName: 's3_presigned_http',
    async putObject({ storageKey, buffer, contentType = 'application/octet-stream' }) {
      const res = await request('PUT', objectUrl(storageKey), { body: buffer, contentType });
      if (!res.ok) {
        throw Object.assign(new Error(`Private object PUT failed with HTTP ${res.status}`), {
          code: 'OBJECT_STORAGE_PUT_FAILED',
        });
      }
      return { stored: true, driver: 's3_presigned_http' };
    },
    async getObject({ storageKey }) {
      const res = await request('GET', objectUrl(storageKey));
      if (res.status === 404) {
        const err = new Error('Private room object not found');
        err.code = 'ENOENT';
        throw err;
      }
      if (!res.ok) {
        throw Object.assign(new Error(`Private object GET failed with HTTP ${res.status}`), {
          code: 'OBJECT_STORAGE_GET_FAILED',
        });
      }
      const arr = await res.arrayBuffer();
      return Buffer.from(arr);
    },
    async deleteObject({ storageKey }) {
      const res = await request('DELETE', objectUrl(storageKey));
      if (res.status === 404) {
        return { deleted: false, notFound: true };
      }
      if (!res.ok) {
        throw Object.assign(new Error(`Private object DELETE failed with HTTP ${res.status}`), {
          code: 'OBJECT_STORAGE_DELETE_FAILED',
        });
      }
      return { deleted: true, notFound: false };
    },
  });
}

module.exports = Object.freeze({
  assertSafeStorageKey,
  createLocalPrivateObjectStorage,
  buildAwsSigV4Headers,
  createHttpSignedObjectStorageAdapter,
});
