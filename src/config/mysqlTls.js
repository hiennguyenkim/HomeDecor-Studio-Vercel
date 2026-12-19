'use strict';

const fs = require('node:fs');
const tls = require('node:tls');

const CERT_BEGIN_MARKER = '-----BEGIN CERTIFICATE-----';
const CERT_END_MARKER = '-----END CERTIFICATE-----';
const PRIVATE_KEY_MARKER = 'PRIVATE KEY';

function createTlsConfigError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Reads and validates a public CA PEM certificate from an external file path.
 * Hard-rejects private key material (`PRIVATE KEY`), empty files, directories, and non-PEM content.
 */
function loadPublicCaPemFromFile(caPath) {
  if (typeof caPath !== 'string' || caPath.trim().length === 0) {
    throw createTlsConfigError('INVALID_TLS_CA_PATH', 'DB_SSL_CA_PATH must be a non-empty file path');
  }
  const normalizedPath = caPath.trim();

  let stat;
  try {
    stat = fs.statSync(normalizedPath);
  } catch (err) {
    throw createTlsConfigError(
      'TLS_CA_FILE_UNREADABLE',
      `DB_SSL_CA_PATH cannot be accessed (${err && err.code ? err.code : 'IO_ERROR'})`
    );
  }

  if (!stat.isFile()) {
    throw createTlsConfigError('INVALID_TLS_CA_PATH', 'DB_SSL_CA_PATH must point to a regular file');
  }
  if (stat.size === 0 || stat.size > 1024 * 1024) {
    throw createTlsConfigError('INVALID_TLS_CA_PEM', 'DB_SSL_CA_PATH file size must be between 1 byte and 1 MB');
  }

  let pem;
  try {
    pem = fs.readFileSync(normalizedPath, 'utf8');
  } catch (err) {
    throw createTlsConfigError(
      'TLS_CA_FILE_UNREADABLE',
      `DB_SSL_CA_PATH cannot be read (${err && err.code ? err.code : 'IO_ERROR'})`
    );
  }

  return validatePublicCaPemContent(pem);
}

function validatePublicCaPemContent(pem) {
  const text = Buffer.isBuffer(pem) ? pem.toString('utf8') : String(pem || '');
  if (text.toUpperCase().includes(PRIVATE_KEY_MARKER)) {
    throw createTlsConfigError(
      'TLS_PRIVATE_KEY_FORBIDDEN_IN_CA',
      'DB_SSL_CA_PATH must contain ONLY public CA certificate(s), never private key material'
    );
  }
  if (!text.includes(CERT_BEGIN_MARKER) || !text.includes(CERT_END_MARKER)) {
    throw createTlsConfigError(
      'INVALID_TLS_CA_PEM',
      'DB_SSL_CA_PATH must contain valid PEM X.509 certificate content (BEGIN/END CERTIFICATE)'
    );
  }
  return text;
}

/**
 * Builds hardened mysql2@3.27.0 SSL options per SA Decision (TLS-01 / Phương án 1):
 * - Always forces `rejectUnauthorized: true`
 * - Defaults `verifyIdentity: true` (explicitly configurable only outside production)
 * - Reads CA certificate content (never passes file path string as certificate body)
 * - Strictly forbids `allowPublicKeyRetrieval` and `rejectUnauthorized: false`
 */
function buildMysqlSslOptions(dbConfig) {
  if (!dbConfig || typeof dbConfig !== 'object') {
    return undefined;
  }

  if (dbConfig.allowPublicKeyRetrieval === true) {
    throw createTlsConfigError(
      'INSECURE_TLS_CONFIG_FORBIDDEN',
      'allowPublicKeyRetrieval=true is strictly forbidden by TLS-01 / GHSA-cc6q-ch5m-cffx'
    );
  }

  if (dbConfig.ssl && typeof dbConfig.ssl === 'object' && dbConfig.ssl.rejectUnauthorized === false) {
    throw createTlsConfigError(
      'INSECURE_TLS_CONFIG_FORBIDDEN',
      'ssl.rejectUnauthorized=false is strictly forbidden by TLS-01'
    );
  }

  if (!dbConfig.ssl) {
    return undefined;
  }

  let caContent = null;
  if (dbConfig.sslCaPem) {
    caContent = validatePublicCaPemContent(dbConfig.sslCaPem);
  } else if (dbConfig.sslCaPath) {
    caContent = loadPublicCaPemFromFile(dbConfig.sslCaPath);
  } else if (typeof dbConfig.ssl === 'object' && dbConfig.ssl.ca) {
    caContent = validatePublicCaPemContent(dbConfig.ssl.ca);
  }

  const verifyIdentity =
    dbConfig.sslVerifyIdentity !== undefined
      ? Boolean(dbConfig.sslVerifyIdentity)
      : typeof dbConfig.ssl === 'object' && dbConfig.ssl.verifyIdentity !== undefined
        ? Boolean(dbConfig.ssl.verifyIdentity)
        : true;

  const sslOpts = {
    rejectUnauthorized: true,
    verifyIdentity,
  };

  if (caContent) {
    sslOpts.ca = caContent;
  }

  return sslOpts;
}

/**
 * Enforces TLS peer certificate identity verification (including IP literal SANs such as 127.0.0.1).
 *
 * Background: mysql2@3.27.0 omits SNI `servername` for IP literal hosts (per RFC 6066) and therefore
 * skips `Tls.checkServerIdentity(servername, cert)` when `Net.isIP(host) !== 0`. Checking the live
 * TLSSocket peer certificate explicitly closes that gap for IP-addressed MySQL servers.
 */
function verifyTlsSocketIdentity(
  conn,
  expectedHost,
  { verifyIdentity = true, verifiedResumedIdentity = null } = {}
) {
  const coreConn = conn && conn.connection ? conn.connection : conn;
  const stream = coreConn && coreConn.stream ? coreConn.stream : null;

  // TLS-R1: Strictly fail-closed when TLS is active — missing stream or non-TLS socket MUST be rejected BEFORE any SQL executes.
  if (!stream || typeof stream.getPeerCertificate !== 'function') {
    throw createTlsConfigError(
      'MYSQL_TLS_NOT_ACTIVE',
      'MySQL TLS socket is missing or underlying connection is not encrypted with TLS'
    );
  }

  if (stream.authorized !== true) {
    throw createTlsConfigError(
      'MYSQL_TLS_UNAUTHORIZED',
      `MySQL TLS peer certificate not authorized (${stream.authorizationError || 'UNKNOWN'})`
    );
  }

  const protocol = typeof stream.getProtocol === 'function' ? stream.getProtocol() : null;
  const sessionReused = typeof stream.isSessionReused === 'function' && stream.isSessionReused() === true;
  const peerCert = stream.getPeerCertificate(true);

  if (!peerCert || Object.keys(peerCert).length === 0) {
    // RFC 8446 (TLS 1.3): OpenSSL omits the peer Certificate message on PSK-resumed sessions.
    // Allow ONLY when THIS exact pool's TLS context has already passed full X.509 + SAN verification
    // for the same expectedHost and verifyIdentity contract; otherwise fail closed.
    const hostStr = String(expectedHost || '');
    const resumedMatchesVerified =
      sessionReused &&
      Boolean(protocol) &&
      verifiedResumedIdentity &&
      verifiedResumedIdentity.checked === true &&
      verifiedResumedIdentity.authorized === true &&
      verifiedResumedIdentity.host === hostStr &&
      (!verifyIdentity || verifiedResumedIdentity.verifyIdentity === true);

    if (resumedMatchesVerified) {
      return {
        checked: true,
        authorized: true,
        sessionReused: true,
        subjectCN: verifiedResumedIdentity.subjectCN || null,
        issuerCN: verifiedResumedIdentity.issuerCN || null,
        subjectAltName: verifiedResumedIdentity.subjectAltName || null,
        protocol,
      };
    }

    throw createTlsConfigError('MYSQL_TLS_UNAUTHORIZED', 'MySQL TLS peer certificate is missing');
  }

  if (verifyIdentity) {
    const idErr = tls.checkServerIdentity(String(expectedHost || ''), peerCert);
    if (idErr) {
      const wrapped = createTlsConfigError(
        'MYSQL_TLS_IDENTITY_MISMATCH',
        `MySQL TLS server identity check failed for host "${expectedHost}": ${idErr.message}`
      );
      wrapped.cause = idErr;
      throw wrapped;
    }
  }

  return {
    checked: true,
    authorized: true,
    sessionReused: false,
    subjectCN: peerCert.subject ? peerCert.subject.CN || null : null,
    issuerCN: peerCert.issuer ? peerCert.issuer.CN || null : null,
    subjectAltName: peerCert.subjectaltname || null,
    protocol,
  };
}

module.exports = Object.freeze({
  loadPublicCaPemFromFile,
  validatePublicCaPemContent,
  buildMysqlSslOptions,
  verifyTlsSocketIdentity,
});
