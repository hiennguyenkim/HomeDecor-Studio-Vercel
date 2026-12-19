'use strict';

const { formatUtcPlus7Iso } = require('../config/timezone');

const LOG_LEVEL_WEIGHT = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
});

const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERNS = [
  /pass(word|wd|phrase)?/i,
  /secret/i,
  /token/i,
  /api[-_]?key/i,
  /authorization/i,
  /^cookie$/i,
  /^set-cookie$/i,
  /private[-_]?key/i,
  /client[-_]?secret/i,
  /checksum[-_]?key/i,
  /connection[-_]?string/i,
  /^dsn$/i,
  /account[-_]?number/i,
  /bank[-_]?account/i,
  /iban/i,
  /card[-_]?number/i,
  /\bcvv\b/i,
  /email/i,
  /phone|mobile|tel(ephone)?/i,
  /address/i,
  /full[-_]?name|customer[-_]?name|recipient[-_]?name/i,
  /national[-_]?id|cccd|cmnd|tax[-_]?id/i,
];

function isSensitiveKey(key) {
  if (typeof key !== 'string') return false;
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function redactString(input) {
  if (typeof input !== 'string' || input.length === 0) return input;

  let out = input;

  // 1. Credentials embedded in connection URIs (e.g., mysql://user:pass@host) & MySQL auth denial user@host
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^@\s/]+)(@)/gi, `$1${REDACTED}$3`);
  out = out.replace(/Access denied for user '[^']*'@'[^']*'/gi, `Access denied for user '${REDACTED}'@'${REDACTED}'`);

  // 2. Bearer / Basic auth headers & JWT strings
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`);
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');

  // 3. Key=value secret assignments in query strings, headers, or log messages
  out = out.replace(
    /(\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|csrf[_-]?token|session[_-]?secret|db[_-]?password)\s*[:=]\s*)([^\s&;,)"']+)/gi,
    `$1${REDACTED}`
  );

  // 4. Email addresses (PII)
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');

  // 5. Vietnamese phone numbers (+84 / 84 / 0 + 9 digits, with optional spaces/dots/dashes)
  out = out.replace(/(?<!\d)(?:\+?84|0)(?:[\s.-]?)(?:3|5|7|8|9)(?:[\s.-]?\d){8}(?!\d)/g, '[REDACTED_PHONE]');

  // 6. Bank account / card / national ID numeric sequences (10-19 digits, allowing dashes/spaces)
  out = out.replace(/(?<!\d)(?:\d[\s-]?){10,19}(?!\d)/g, (match) => {
    const digitsOnly = match.replace(/\D/g, '');
    if (digitsOnly.length >= 10 && digitsOnly.length <= 19) {
      return '[REDACTED_NUMBER]';
    }
    return match;
  });

  return out;
}

const UUID_V4_LOG_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sanitizeCorrelationIdForLog(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const normalized = String(value).trim();
  if (!normalized) {
    return null;
  }
  // Preserve opaque RFC 4122 UUIDv4 intact even if a random hex segment consists solely of decimal digits
  if (UUID_V4_LOG_REGEX.test(normalized)) {
    return normalized.toLowerCase();
  }
  return redactString(normalized);
}

function redactValue(value, options = {}, seen = new WeakSet(), depth = 0) {
  const { includeStack = false, maxDepth = 6 } = options;

  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function') return '[Function]';

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : formatUtcPlus7Iso(value);
  }

  if (value instanceof Error) {
    const serialized = {
      name: value.name,
      message: redactString(value.message || ''),
    };
    if (value.code) serialized.code = String(value.code);
    if (value.statusCode) serialized.statusCode = value.statusCode;
    if (Array.isArray(value.issues)) {
      serialized.issues = redactValue(value.issues, options, seen, depth + 1);
    }
    if (includeStack && typeof value.stack === 'string') {
      serialized.stack = redactString(value.stack);
    }
    return serialized;
  }

  if (depth >= maxDepth) {
    return '[MAX_DEPTH_REACHED]';
  }

  if (typeof value === 'object') {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);

    if (Array.isArray(value)) {
      return value.slice(0, 50).map((item) => redactValue(item, options, seen, depth + 1));
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSensitiveKey(k)) {
        out[k] = REDACTED;
      } else {
        out[k] = redactValue(v, options, seen, depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

function createLogger(options = {}) {
  const {
    service = 'homedecor-studio-prod-foundation',
    level = 'info',
    nodeEnv = 'development',
    stdout = process.stdout,
    stderr = process.stderr,
    baseContext = {},
  } = options;

  const minWeight = LOG_LEVEL_WEIGHT[level] ?? LOG_LEVEL_WEIGHT.info;
  const includeStack = nodeEnv !== 'production';

  function write(logLevel, message, context = {}) {
    const weight = LOG_LEVEL_WEIGHT[logLevel] ?? LOG_LEVEL_WEIGHT.info;
    if (weight < minWeight) return null;

    const mergedContext = { ...baseContext, ...context };
    const correlationId = sanitizeCorrelationIdForLog(mergedContext.correlationId);
    delete mergedContext.correlationId;

    const record = {
      timestamp: formatUtcPlus7Iso(new Date()),
      level: logLevel,
      service,
      correlationId,
      message: redactString(String(message)),
      context: redactValue(mergedContext, { includeStack }),
    };

    const line = `${JSON.stringify(record)}\n`;
    const targetStream = logLevel === 'error' || logLevel === 'warn' ? stderr : stdout;
    if (targetStream && typeof targetStream.write === 'function') {
      targetStream.write(line);
    }
    return record;
  }

  return Object.freeze({
    debug: (msg, ctx) => write('debug', msg, ctx),
    info: (msg, ctx) => write('info', msg, ctx),
    warn: (msg, ctx) => write('warn', msg, ctx),
    error: (msg, ctx) => write('error', msg, ctx),
    child: (childContext = {}) =>
      createLogger({
        service,
        level,
        nodeEnv,
        stdout,
        stderr,
        baseContext: { ...baseContext, ...childContext },
      }),
  });
}

module.exports = Object.freeze({
  REDACTED,
  isSensitiveKey,
  redactString,
  sanitizeCorrelationIdForLog,
  redactValue,
  createLogger,
});
