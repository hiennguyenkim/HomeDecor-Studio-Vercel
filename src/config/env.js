'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const { z } = require('zod');
const { APP_TIMEZONE, MYSQL_SESSION_TIMEZONE } = require('./timezone');
const { loadPublicCaPemFromFile, validatePublicCaPemContent } = require('./mysqlTls');

function secretsEqualConstantTime(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isWeakOrPlaceholderSecret(val, defaultLiteral = '') {
  const raw = String(val || '');
  if (raw.length < 16) return true;
  if (defaultLiteral && secretsEqualConstantTime(raw, defaultLiteral)) return true;
  if (/^(?:replace[-_]?with|change[-_]?me|placeholder|dummy|example|sandbox[-_]|local[-_]?only|dev[-_]?only|test[-_])/i.test(raw)) {
    return true;
  }
  if (/(?:local[-_]?only|placeholder|changeme|replace[-_]?with|default[-_]?secret)/i.test(raw)) {
    return true;
  }
  if (new Set(raw).size < 8) return true;
  return false;
}

function isDistributedRateLimitRequired({ nodeEnv, vercelEnv = null, requireDistributedFlag = false } = {}) {
  const cleanVercelEnv =
    typeof vercelEnv === 'string' && vercelEnv.trim() !== '' ? vercelEnv.trim().toLowerCase() : null;
  return (
    requireDistributedFlag === true ||
    cleanVercelEnv === 'production' ||
    (String(nodeEnv || '').toLowerCase() === 'production' && cleanVercelEnv !== 'preview')
  );
}

const FORBIDDEN_DB_NAMES = new Set([
  'mysql',
  'information_schema',
  'performance_schema',
  'sys',
  'homedecor_academic_demo',
]);

const DEFAULT_DEV_SESSION_SECRET = 'dev-only-session-secret-change-in-production-32chars';
const DEFAULT_DEV_PAYOS_WEBHOOK_SECRET = 'sandbox-payos-webhook-secret-local-only';

const SENSITIVE_ENV_KEYS = new Set([
  'DB_PASSWORD',
  'SESSION_SECRET',
  'CSRF_SECRET',
  'PAYOS_CLIENT_ID',
  'PAYOS_API_KEY',
  'PAYOS_CHECKSUM_KEY',
  'PAYOS_WEBHOOK_SECRET',
  'BANK_WEBHOOK_SECRET',
  'BANK_QR_ACCOUNT_NUMBER',
  'GMAIL_OAUTH_CLIENT_SECRET',
  'GMAIL_OAUTH_REFRESH_TOKEN',
  'UPSTASH_REDIS_REST_TOKEN',
  'KV_REST_API_TOKEN',
  'KV_REST_API_READ_ONLY_TOKEN',
  'KV_URL',
  'REDIS_URL',
  'OBJECT_STORAGE_ACCESS_KEY_ID',
  'OBJECT_STORAGE_SECRET_ACCESS_KEY',
  'ENCRYPTION_KEY',
  'METRICS_TOKEN',
  'ADMIN_BOOTSTRAP_PASSWORD',
  'RESEND_API_KEY',
  'EMAIL_WEBHOOK_TOKEN',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'GHN_API_TOKEN',
  'GHTK_API_TOKEN',
]);

function createBooleanSchema(defaultValue) {
  return z.preprocess(
    (val) => {
      if (val === undefined || val === '') return defaultValue;
      if (typeof val === 'boolean') return val;
      if (typeof val === 'string') {
        const lower = val.trim().toLowerCase();
        if (lower === 'true' || lower === '1') return true;
        if (lower === 'false' || lower === '0') return false;
      }
      return val;
    },
    z.boolean()
  );
}

function createIntSchema(min, max, defaultValue) {
  return z.preprocess(
    (val) => {
      if (val === undefined || val === '') return defaultValue;
      if (typeof val === 'string' && !/^-?\d+$/.test(val.trim())) {
        return Number.NaN;
      }
      return Number(val);
    },
    z.number().int().min(min).max(max)
  );
}

function isValidExplicitProxyTarget(entry) {
  if (!entry) return false;
  if (entry === 'loopback') return true;

  const slashIdx = entry.indexOf('/');
  if (slashIdx === -1) {
    return net.isIP(entry) !== 0;
  }

  const ipPart = entry.slice(0, slashIdx);
  const prefixPart = entry.slice(slashIdx + 1);
  if (!/^\d+$/.test(prefixPart)) return false;

  const ipVersion = net.isIP(ipPart);
  const prefix = Number(prefixPart);
  if (ipVersion === 4) return prefix >= 1 && prefix <= 32;
  if (ipVersion === 6) return prefix >= 1 && prefix <= 128;
  return false;
}

function parseTrustProxyValue(rawVal) {
  if (rawVal === undefined || rawVal === '' || rawVal === false) {
    return { ok: true, value: false };
  }
  if (rawVal === true) {
    return {
      ok: false,
      message: 'TRUST_PROXY=true is forbidden; use false, hop count 1..5, loopback, or explicit IP/CIDR allowlist',
    };
  }
  if (typeof rawVal === 'number') {
    if (Number.isInteger(rawVal) && rawVal >= 1 && rawVal <= 5) {
      return { ok: true, value: rawVal };
    }
    return { ok: false, message: 'Numeric TRUST_PROXY hop count must be an integer between 1 and 5' };
  }
  if (typeof rawVal !== 'string') {
    return { ok: false, message: 'Invalid TRUST_PROXY value type' };
  }

  const trimmed = rawVal.trim();
  const lower = trimmed.toLowerCase();

  if (lower === 'false' || lower === '0') return { ok: true, value: false };
  if (lower === 'true' || lower === '*' || lower === 'all') {
    return {
      ok: false,
      message: 'TRUST_PROXY=true or wildcard is forbidden; use false, hop count 1..5, loopback, or explicit IP/CIDR allowlist',
    };
  }
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (hops >= 1 && hops <= 5) return { ok: true, value: hops };
    return { ok: false, message: 'TRUST_PROXY hop count must be between 1 and 5' };
  }

  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0 || parts.length > 20) {
    return { ok: false, message: 'TRUST_PROXY allowlist must contain between 1 and 20 valid entries' };
  }

  for (const part of parts) {
    if (!isValidExplicitProxyTarget(part.toLowerCase() === 'loopback' ? 'loopback' : part)) {
      return {
        ok: false,
        message: 'TRUST_PROXY contains an invalid or wildcard proxy target (must be loopback or valid non-/0 IP/CIDR)',
      };
    }
  }

  const normalized = parts.map((p) => (p.toLowerCase() === 'loopback' ? 'loopback' : p));
  return { ok: true, value: normalized.length === 1 ? normalized[0] : normalized };
}

const rawEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_NAME: z.string().trim().min(1).max(80).default('homedecor-studio-prod-rc'),
    HOST: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[A-Za-z0-9.:-]+$/, 'HOST must be a valid hostname or IP address')
      .default('127.0.0.1'),
    APP_BASE_URL: z.string().trim().optional().default(''),
    PORT: createIntSchema(0, 65535, 3100),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    TRUST_PROXY: z.any().optional(),
    TRUST_UPSTREAM_REQUEST_ID: createBooleanSchema(false),
    SHUTDOWN_TIMEOUT_MS: createIntSchema(500, 60000, 10000),
    REQUEST_BODY_LIMIT: z
      .string()
      .trim()
      .regex(/^\d+(?:b|kb|mb)$/i, 'REQUEST_BODY_LIMIT must look like 100kb or 1mb')
      .default('256kb'),
    UPLOAD_REQUEST_BODY_LIMIT: z
      .string()
      .trim()
      .regex(/^\d+(?:b|kb|mb)$/i, 'UPLOAD_REQUEST_BODY_LIMIT must look like 6mb or 8mb')
      .default('8mb'),
    PRIVATE_UPLOAD_DIR: z.string().trim().optional().default(''),

    // Security & Session
    SESSION_SECRET: z.string().min(32).default(DEFAULT_DEV_SESSION_SECRET),
    SESSION_TTL_MS: createIntSchema(60000, 30 * 24 * 3600 * 1000, 24 * 3600 * 1000),
    COOKIE_SECURE: createBooleanSchema(false),
    RATE_LIMIT_ENABLED: createBooleanSchema(true),
    REQUIRE_DISTRIBUTED_RATE_LIMIT: createBooleanSchema(false),
    RATE_LIMIT_STORE: z.enum(['memory', 'upstash_redis']).default('memory'),
    RATE_LIMIT_KEY_NAMESPACE: z
      .string()
      .trim()
      .regex(
        /^[a-z0-9][a-z0-9:_-]{1,46}[a-z0-9]$/,
        'RATE_LIMIT_KEY_NAMESPACE must be 3-48 lowercase chars [a-z0-9:_-], starting/ending alphanumeric (e.g. hds-eval:rl)'
      )
      .default('hds:rl'),
    UPSTASH_REDIS_REST_URL: z.string().trim().optional().default(''),
    UPSTASH_REDIS_REST_TOKEN: z.string().trim().optional().default(''),
    METRICS_TOKEN: z.string().optional().default(''),
    WORKER_HEARTBEAT_STALE_SECONDS: createIntSchema(30, 3600, 180),

    // Storage Driver: 'memory' (isolated automated/E2E adapter) or 'mysql' (MySQL 8.4 production repository)
    STORAGE_DRIVER: z.enum(['memory', 'mysql']).default('memory'),
    DB_ENABLED: createBooleanSchema(false),
    DB_HOST: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9.:-]+$/, 'DB_HOST must be a valid hostname or IP address')
      .default('127.0.0.1'),
    DB_PORT: createIntSchema(1, 65535, 3306),
    DB_DIALECT: z.enum(['mysql', 'tidb']).default('mysql'),
    DB_USER: z.string().trim().optional().default(''),
    DB_PASSWORD: z.string().optional().default(''),
    DB_REQUIRE_SCHEMA: createBooleanSchema(false),
    DB_NAME: z.string().trim().optional().default(''),
    DB_CONNECTION_LIMIT: createIntSchema(1, 50, 10),
    DB_CONNECTION_LIMIT_EXPLICIT: z.boolean().optional().default(false),
    DB_READINESS_CONNECTION_LIMIT: createIntSchema(1, 10, 2),
    DB_READINESS_CONNECTION_LIMIT_EXPLICIT: z.boolean().optional().default(false),
    DB_QUEUE_LIMIT: createIntSchema(1, 100, 10),
    DB_CONNECT_TIMEOUT_MS: createIntSchema(500, 30000, 3000),
    DB_READINESS_TIMEOUT_MS: createIntSchema(200, 15000, 2000),
    DB_SSL: createBooleanSchema(false),
    DB_SSL_CA_PATH: z.string().trim().optional().default(''),
    DB_SSL_CA_PEM: z.string().optional().default(''),
    DB_SSL_CA_PEM_BASE64: z.string().trim().optional().default(''),
    DB_SSL_VERIFY_IDENTITY: createBooleanSchema(true),
    DB_SSL_REJECT_UNAUTHORIZED: createBooleanSchema(true),
    DB_ALLOW_PUBLIC_KEY_RETRIEVAL: createBooleanSchema(false),

    // Payment Gateway — defaults to 'simulated'; 'live' is fail-closed until PO/Finance signoff & live credentials exist
    PAYOS_MODE: z.enum(['simulated', 'live']).default('simulated'),
    PAYOS_LIVE_ENABLED: createBooleanSchema(false),
    PAYOS_LIVE_SCHEMA_004_VERIFIED: createBooleanSchema(false),
    PAYOS_CLIENT_ID: z.string().trim().optional().default(''),
    PAYOS_API_KEY: z.string().trim().optional().default(''),
    PAYOS_CHECKSUM_KEY: z.string().trim().optional().default(''),
    PAYOS_API_BASE_URL: z.string().trim().default('https://api-merchant.payos.vn'),
    FINANCE_LIVE_SIGNOFF_REF: z.string().trim().optional().default(''),
    PAYOS_WEBHOOK_SECRET: z.string().min(16).default(DEFAULT_DEV_PAYOS_WEBHOOK_SECRET),
    MERCHANT_CONTRACT_LIMIT_VND: z
      .string()
      .trim()
      .regex(/^[1-9][0-9]*$/, 'MERCHANT_CONTRACT_LIMIT_VND must be a positive integer string')
      .default('500000000'),

    // Reversible Governance Feature Flags (isolating unresolved PO decisions)
    FEATURE_COMBO_CART: createBooleanSchema(true),
    FEATURE_GUEST_CART_MERGE: createBooleanSchema(false),
    FEATURE_BANK_TRANSFER_QR: createBooleanSchema(false),
    FEATURE_EXTRAS_SQL_PERSISTENCE: createBooleanSchema(false),
    BANK_QR_SIMULATION_ENABLED: createBooleanSchema(false),
    VERCEL_ENV_RAW: z.string().trim().optional().default(''),
    IS_VERCEL_RUNTIME: z.boolean().optional().default(false),
    BANK_WEBHOOK_SECRET: z.string().trim().optional().default(''),
    BANK_QR_BIN: z.string().trim().optional().default(''),
    BANK_QR_ACCOUNT_NUMBER: z.string().trim().optional().default(''),
    BANK_EMAIL_TRUSTED_SENDERS: z.string().trim().optional().default(''),
    BANK_EMAIL_PARSER_ID: z
      .string()
      .trim()
      .regex(/^[a-z0-9_-]+@v[0-9]+$/i, 'BANK_EMAIL_PARSER_ID must look like <bank>@v1')
      .default('generic_vn_bank@v1'),
    GMAIL_PUBSUB_EXPECTED_EMAIL: z.string().trim().optional().default(''),
    GMAIL_PUBSUB_VERIFY_OIDC: createBooleanSchema(false),
    GMAIL_PUBSUB_OIDC_AUDIENCE: z.string().trim().optional().default(''),
    GMAIL_PUBSUB_OIDC_SERVICE_ACCOUNT: z.string().trim().optional().default(''),
    GMAIL_API_SYNC_ENABLED: createBooleanSchema(false),
    GMAIL_OAUTH_CLIENT_ID: z.string().trim().optional().default(''),
    GMAIL_OAUTH_CLIENT_SECRET: z.string().trim().optional().default(''),
    GMAIL_OAUTH_REFRESH_TOKEN: z.string().trim().optional().default(''),
    // Transactional email & Password Reset (Zero-DDL)
    EMAIL_PROVIDER: z.enum(['disabled', 'resend', 'webhook', 'memory_sink']).default('disabled'),
    EMAIL_FROM_ADDRESS: z.string().trim().optional().default(''),
    RESEND_API_KEY: z.string().trim().optional().default(''),
    EMAIL_WEBHOOK_URL: z.string().trim().optional().default(''),
    EMAIL_WEBHOOK_TOKEN: z.string().trim().optional().default(''),
    STAFF_OTP_FALLBACK_EMAIL: z.string().trim().optional().default(''),
    // Google OAuth 2.0 Sign-In (PKCE + JWKS RS256, strictly OFF by default)
    FEATURE_GOOGLE_OAUTH: createBooleanSchema(false),
    GOOGLE_OAUTH_CLIENT_ID: z.string().trim().optional().default(''),
    GOOGLE_OAUTH_CLIENT_SECRET: z.string().trim().optional().default(''),
    GOOGLE_OAUTH_REDIRECT_URI: z.string().trim().optional().default(''),
    // Shipping Carrier API (GHN / GHTK, default honest demo_zone)
    SHIPPING_PROVIDER_MODE: z.enum(['demo_zone', 'ghn', 'ghtk']).default('demo_zone'),
    GHN_API_TOKEN: z.string().trim().optional().default(''),
    GHN_SHOP_ID: z.string().trim().optional().default(''),
    GHN_FROM_DISTRICT_ID: createIntSchema(1, 99999, 1442),
    GHTK_API_TOKEN: z.string().trim().optional().default(''),
    GHTK_PICK_PROVINCE: z.string().trim().optional().default('TP. Hồ Chí Minh'),
    GHTK_PICK_DISTRICT: z.string().trim().optional().default('Quận 1'),
    FEATURE_ROOM_UPLOAD_VALIDATION: createBooleanSchema(true),
    // ADR-04 / P1-02: Private room upload storage & preview stay strictly OFF by default until Legal/Security gate closes
    FEATURE_PRIVATE_ROOM_UPLOAD: createBooleanSchema(false),
    PRIVATE_UPLOAD_STORAGE_DRIVER: z.enum(['local', 's3_presigned_http']).default('local'),
    OBJECT_STORAGE_ENDPOINT: z.string().trim().optional().default(''),
    OBJECT_STORAGE_BUCKET: z.string().trim().optional().default(''),
    OBJECT_STORAGE_ACCESS_KEY_ID: z.string().trim().optional().default(''),
    OBJECT_STORAGE_SECRET_ACCESS_KEY: z.string().trim().optional().default(''),
    // ADR-PROD-06: Cloud AI Vision stays strictly deferred in Release 1
    FEATURE_AI_VISION: z.literal(false).default(false),
  })
  .superRefine((data, ctx) => {
    const tp = parseTrustProxyValue(data.TRUST_PROXY);
    if (!tp.ok) {
      ctx.addIssue({ code: 'custom', path: ['TRUST_PROXY'], message: tp.message });
    } else if (data.TRUST_UPSTREAM_REQUEST_ID) {
      const hasExplicitProxyAllowlist =
        typeof tp.value === 'string' || (Array.isArray(tp.value) && tp.value.length > 0);
      if (!hasExplicitProxyAllowlist) {
        ctx.addIssue({
          code: 'custom',
          path: ['TRUST_UPSTREAM_REQUEST_ID'],
          message:
            'TRUST_UPSTREAM_REQUEST_ID=true requires TRUST_PROXY to be an explicit loopback or IP/CIDR proxy allowlist',
        });
      }
    }

    if (data.BANK_WEBHOOK_SECRET) {
      if (data.BANK_WEBHOOK_SECRET.length < 16) {
        ctx.addIssue({
          code: 'custom',
          path: ['BANK_WEBHOOK_SECRET'],
          message: 'BANK_WEBHOOK_SECRET must be at least 16 characters when configured',
        });
      }
      if (secretsEqualConstantTime(data.BANK_WEBHOOK_SECRET, data.PAYOS_WEBHOOK_SECRET)) {
        ctx.addIssue({
          code: 'custom',
          path: ['BANK_WEBHOOK_SECRET'],
          message: 'BANK_WEBHOOK_SECRET and PAYOS_WEBHOOK_SECRET must be independent (distinct values required)',
        });
      }
    }

    const requiresDistributedRateLimit = isDistributedRateLimitRequired({
      nodeEnv: data.NODE_ENV,
      vercelEnv: data.VERCEL_ENV_RAW || null,
      requireDistributedFlag: data.REQUIRE_DISTRIBUTED_RATE_LIMIT,
    });
    if (requiresDistributedRateLimit && data.RATE_LIMIT_STORE !== 'upstash_redis') {
      ctx.addIssue({
        code: 'custom',
        path: ['RATE_LIMIT_STORE'],
        message:
          'RATE_LIMIT_STORE=upstash_redis is mandatory in Production or when REQUIRE_DISTRIBUTED_RATE_LIMIT=true (memory forbidden)',
      });
    }

    if (data.NODE_ENV === 'production') {
      if (data.PORT === 0) {
        ctx.addIssue({ code: 'custom', path: ['PORT'], message: 'PORT must be >= 1 in production' });
      }
      if (data.SESSION_SECRET === DEFAULT_DEV_SESSION_SECRET) {
        ctx.addIssue({
          code: 'custom',
          path: ['SESSION_SECRET'],
          message: 'SESSION_SECRET must be explicitly provisioned in production',
        });
      }
      if (isWeakOrPlaceholderSecret(data.PAYOS_WEBHOOK_SECRET, DEFAULT_DEV_PAYOS_WEBHOOK_SECRET)) {
        ctx.addIssue({
          code: 'custom',
          path: ['PAYOS_WEBHOOK_SECRET'],
          message: 'PAYOS_WEBHOOK_SECRET must be a strong non-default secret in production',
        });
      }
      if (data.BANK_WEBHOOK_SECRET && isWeakOrPlaceholderSecret(data.BANK_WEBHOOK_SECRET)) {
        ctx.addIssue({
          code: 'custom',
          path: ['BANK_WEBHOOK_SECRET'],
          message: 'BANK_WEBHOOK_SECRET must be a strong non-placeholder secret in production',
        });
      }
      if (!data.COOKIE_SECURE) {
        ctx.addIssue({
          code: 'custom',
          path: ['COOKIE_SECURE'],
          message: 'COOKIE_SECURE=true is mandatory in production',
        });
      }
    }

    if (data.DB_ALLOW_PUBLIC_KEY_RETRIEVAL) {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_ALLOW_PUBLIC_KEY_RETRIEVAL'],
        message: 'DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true is strictly forbidden (TLS-01 / GHSA-cc6q-ch5m-cffx)',
      });
    }

    if (!data.DB_SSL_REJECT_UNAUTHORIZED) {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_SSL_REJECT_UNAUTHORIZED'],
        message: 'DB_SSL_REJECT_UNAUTHORIZED=false is strictly forbidden (TLS-01)',
      });
    }

    const dbRequired = data.DB_ENABLED || data.STORAGE_DRIVER === 'mysql';
    if (dbRequired) {
      if (!data.DB_USER) {
        ctx.addIssue({ code: 'custom', path: ['DB_USER'], message: 'DB_USER is required when DB is enabled' });
      }
      if (!data.DB_PASSWORD) {
        ctx.addIssue({ code: 'custom', path: ['DB_PASSWORD'], message: 'DB_PASSWORD is required when DB is enabled' });
      }
      if ((data.DB_REQUIRE_SCHEMA || data.STORAGE_DRIVER === 'mysql') && !data.DB_NAME) {
        ctx.addIssue({
          code: 'custom',
          path: ['DB_NAME'],
          message: 'DB_NAME is required when DB_REQUIRE_SCHEMA=true or STORAGE_DRIVER=mysql',
        });
      }

      if (data.NODE_ENV === 'production') {
        if (!data.DB_SSL) {
          ctx.addIssue({
            code: 'custom',
            path: ['DB_SSL'],
            message: 'DB_SSL=true is required in production when DB is enabled',
          });
        }
        if (!data.DB_SSL_CA_PATH && !data.DB_SSL_CA_PEM && !data.DB_SSL_CA_PEM_BASE64) {
          ctx.addIssue({
            code: 'custom',
            path: ['DB_SSL_CA_PATH'],
            message:
              'DB_SSL_CA_PATH, DB_SSL_CA_PEM, or DB_SSL_CA_PEM_BASE64 (public CA PEM) is required in production when DB is enabled',
          });
        }
        if (!data.DB_SSL_VERIFY_IDENTITY) {
          ctx.addIssue({
            code: 'custom',
            path: ['DB_SSL_VERIFY_IDENTITY'],
            message: 'DB_SSL_VERIFY_IDENTITY=true is required in production',
          });
        }
      }

      if (data.DB_SSL_CA_PATH) {
        try {
          loadPublicCaPemFromFile(data.DB_SSL_CA_PATH);
        } catch (err) {
          ctx.addIssue({
            code: 'custom',
            path: ['DB_SSL_CA_PATH'],
            message: err.message,
          });
        }
      }
      if (data.DB_SSL_CA_PEM) {
        try {
          validatePublicCaPemContent(data.DB_SSL_CA_PEM.replace(/\\n/g, '\n'));
        } catch (err) {
          ctx.addIssue({
            code: 'custom',
            path: ['DB_SSL_CA_PEM'],
            message: err.message,
          });
        }
      }
      if (data.DB_SSL_CA_PEM_BASE64) {
        try {
          const decoded = Buffer.from(data.DB_SSL_CA_PEM_BASE64, 'base64').toString('utf8');
          validatePublicCaPemContent(decoded);
        } catch (err) {
          ctx.addIssue({
            code: 'custom',
            path: ['DB_SSL_CA_PEM_BASE64'],
            message: err.message,
          });
        }
      }
    }

    if (data.APP_BASE_URL) {
      let parsedBase;
      try {
        parsedBase = new URL(data.APP_BASE_URL);
      } catch (_) {
        parsedBase = null;
      }
      if (!parsedBase || (data.NODE_ENV === 'production' && parsedBase.protocol !== 'https:')) {
        ctx.addIssue({
          code: 'custom',
          path: ['APP_BASE_URL'],
          message: 'APP_BASE_URL must be a valid URL (and HTTPS in production)',
        });
      }
    }

    if (data.PAYOS_MODE === 'live') {
      if (
        !data.PAYOS_LIVE_ENABLED ||
        !data.FINANCE_LIVE_SIGNOFF_REF ||
        !data.PAYOS_CLIENT_ID ||
        !data.PAYOS_API_KEY ||
        !data.PAYOS_CHECKSUM_KEY
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['PAYOS_MODE'],
          message:
            'PAYOS_MODE=live is fail-closed until PAYOS_LIVE_ENABLED=true, FINANCE_LIVE_SIGNOFF_REF, and merchant credentials (PAYOS_CLIENT_ID, PAYOS_API_KEY, PAYOS_CHECKSUM_KEY) are provisioned',
        });
      }
      if (data.PAYOS_API_BASE_URL !== 'https://api-merchant.payos.vn') {
        ctx.addIssue({
          code: 'custom',
          path: ['PAYOS_API_BASE_URL'],
          message: 'PAYOS_API_BASE_URL must strictly match https://api-merchant.payos.vn',
        });
      }
    }

    if (data.FEATURE_BANK_TRANSFER_QR) {
      if (!/^[0-9]{6}$/.test(data.BANK_QR_BIN)) {
        ctx.addIssue({
          code: 'custom',
          path: ['BANK_QR_BIN'],
          message: 'BANK_QR_BIN (6-digit NAPAS BIN) is required when FEATURE_BANK_TRANSFER_QR=true',
        });
      }
      if (!/^[A-Za-z0-9]{6,24}$/.test(data.BANK_QR_ACCOUNT_NUMBER)) {
        ctx.addIssue({
          code: 'custom',
          path: ['BANK_QR_ACCOUNT_NUMBER'],
          message: 'BANK_QR_ACCOUNT_NUMBER is required when FEATURE_BANK_TRANSFER_QR=true (value redacted)',
        });
      }
      if (data.NODE_ENV === 'production' && !data.BANK_QR_SIMULATION_ENABLED) {
        const hasBankWebhook = data.BANK_WEBHOOK_SECRET.length >= 16;
        const hasGmailChannel =
          Boolean(data.GMAIL_PUBSUB_EXPECTED_EMAIL) && data.BANK_EMAIL_TRUSTED_SENDERS.trim().length > 0;
        if (!hasBankWebhook && !hasGmailChannel) {
          ctx.addIssue({
            code: 'custom',
            path: ['BANK_WEBHOOK_SECRET'],
            message:
              'Production Bank QR mode requires BANK_WEBHOOK_SECRET (>=16 chars) or (GMAIL_PUBSUB_EXPECTED_EMAIL + BANK_EMAIL_TRUSTED_SENDERS)',
          });
        }
      }
    }

    if (data.NODE_ENV === 'production' && data.GMAIL_PUBSUB_EXPECTED_EMAIL) {
      if (!data.GMAIL_PUBSUB_VERIFY_OIDC) {
        ctx.addIssue({
          code: 'custom',
          path: ['GMAIL_PUBSUB_VERIFY_OIDC'],
          message: 'GMAIL_PUBSUB_VERIFY_OIDC=true is mandatory in production when GMAIL_PUBSUB_EXPECTED_EMAIL is set',
        });
      }
      if (!data.GMAIL_PUBSUB_OIDC_AUDIENCE) {
        ctx.addIssue({
          code: 'custom',
          path: ['GMAIL_PUBSUB_OIDC_AUDIENCE'],
          message: 'GMAIL_PUBSUB_OIDC_AUDIENCE is required in production for Pub/Sub OIDC verification',
        });
      }
      if (!data.GMAIL_PUBSUB_OIDC_SERVICE_ACCOUNT) {
        ctx.addIssue({
          code: 'custom',
          path: ['GMAIL_PUBSUB_OIDC_SERVICE_ACCOUNT'],
          message: 'GMAIL_PUBSUB_OIDC_SERVICE_ACCOUNT is required in production for Pub/Sub OIDC verification',
        });
      }
    }

    if (data.GMAIL_API_SYNC_ENABLED) {
      if (!data.GMAIL_OAUTH_CLIENT_ID || !data.GMAIL_OAUTH_CLIENT_SECRET || !data.GMAIL_OAUTH_REFRESH_TOKEN) {
        ctx.addIssue({
          code: 'custom',
          path: ['GMAIL_API_SYNC_ENABLED'],
          message:
            'GMAIL_API_SYNC_ENABLED=true requires GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET, and GMAIL_OAUTH_REFRESH_TOKEN',
        });
      }
    }

    if (data.EMAIL_PROVIDER === 'memory_sink' && data.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_PROVIDER'],
        message: 'EMAIL_PROVIDER=memory_sink is forbidden in production',
      });
    }
    if (data.EMAIL_PROVIDER === 'resend' && (!data.RESEND_API_KEY || !data.EMAIL_FROM_ADDRESS)) {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_PROVIDER'],
        message: 'EMAIL_PROVIDER=resend requires RESEND_API_KEY and EMAIL_FROM_ADDRESS',
      });
    }
    if (data.EMAIL_PROVIDER === 'webhook') {
      let parsedMailUrl = null;
      try {
        parsedMailUrl = new URL(data.EMAIL_WEBHOOK_URL);
      } catch (_) {
        parsedMailUrl = null;
      }
      if (!parsedMailUrl || (data.NODE_ENV === 'production' && parsedMailUrl.protocol !== 'https:')) {
        ctx.addIssue({
          code: 'custom',
          path: ['EMAIL_WEBHOOK_URL'],
          message: 'EMAIL_WEBHOOK_URL must be a valid URL (HTTPS in production) when EMAIL_PROVIDER=webhook',
        });
      }
      if (!data.EMAIL_FROM_ADDRESS) {
        ctx.addIssue({
          code: 'custom',
          path: ['EMAIL_FROM_ADDRESS'],
          message: 'EMAIL_FROM_ADDRESS is required when EMAIL_PROVIDER=webhook',
        });
      }
    }

    if (data.STAFF_OTP_FALLBACK_EMAIL) {
      const parsedFallback = z.string().email().safeParse(data.STAFF_OTP_FALLBACK_EMAIL);
      if (!parsedFallback.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['STAFF_OTP_FALLBACK_EMAIL'],
          message: 'STAFF_OTP_FALLBACK_EMAIL must be a valid email address',
        });
      } else if (/@[^@\s]+\.local$/i.test(data.STAFF_OTP_FALLBACK_EMAIL)) {
        ctx.addIssue({
          code: 'custom',
          path: ['STAFF_OTP_FALLBACK_EMAIL'],
          message: 'STAFF_OTP_FALLBACK_EMAIL must be a real deliverable email address, not a .local address',
        });
      }
    }

    if (data.FEATURE_GOOGLE_OAUTH) {
      if (!data.GOOGLE_OAUTH_CLIENT_ID || !data.GOOGLE_OAUTH_CLIENT_SECRET) {
        ctx.addIssue({
          code: 'custom',
          path: ['FEATURE_GOOGLE_OAUTH'],
          message: 'FEATURE_GOOGLE_OAUTH=true requires GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET',
        });
      }
      const effectiveRedirect =
        data.GOOGLE_OAUTH_REDIRECT_URI ||
        (data.APP_BASE_URL ? `${data.APP_BASE_URL.replace(/\/+$/, '')}/auth/google/callback` : '');
      let parsedRedirect = null;
      try {
        parsedRedirect = effectiveRedirect ? new URL(effectiveRedirect) : null;
      } catch (_) {
        parsedRedirect = null;
      }
      if (!parsedRedirect || (data.NODE_ENV === 'production' && parsedRedirect.protocol !== 'https:')) {
        ctx.addIssue({
          code: 'custom',
          path: ['GOOGLE_OAUTH_REDIRECT_URI'],
          message: 'GOOGLE_OAUTH_REDIRECT_URI (or APP_BASE_URL) must be a valid URL (HTTPS in production) when FEATURE_GOOGLE_OAUTH=true',
        });
      }
    }

    if (data.SHIPPING_PROVIDER_MODE === 'ghn' && (!data.GHN_API_TOKEN || !/^\d+$/.test(data.GHN_SHOP_ID))) {
      ctx.addIssue({
        code: 'custom',
        path: ['SHIPPING_PROVIDER_MODE'],
        message: 'SHIPPING_PROVIDER_MODE=ghn requires GHN_API_TOKEN and numeric GHN_SHOP_ID',
      });
    }
    if (data.SHIPPING_PROVIDER_MODE === 'ghtk' && !data.GHTK_API_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['SHIPPING_PROVIDER_MODE'],
        message: 'SHIPPING_PROVIDER_MODE=ghtk requires GHTK_API_TOKEN',
      });
    }

    if (data.RATE_LIMIT_STORE === 'upstash_redis') {
      let parsedRedisUrl = null;
      try {
        parsedRedisUrl = new URL(data.UPSTASH_REDIS_REST_URL);
      } catch (_) {
        parsedRedisUrl = null;
      }
      if (!parsedRedisUrl || parsedRedisUrl.protocol !== 'https:') {
        ctx.addIssue({
          code: 'custom',
          path: ['UPSTASH_REDIS_REST_URL'],
          message: 'UPSTASH_REDIS_REST_URL must be a valid HTTPS URL when RATE_LIMIT_STORE=upstash_redis',
        });
      }
      if (!data.UPSTASH_REDIS_REST_TOKEN) {
        ctx.addIssue({
          code: 'custom',
          path: ['UPSTASH_REDIS_REST_TOKEN'],
          message: 'UPSTASH_REDIS_REST_TOKEN is required when RATE_LIMIT_STORE=upstash_redis',
        });
      }
    }

    if (data.PRIVATE_UPLOAD_STORAGE_DRIVER === 's3_presigned_http') {
      let parsedEndpoint = null;
      try {
        parsedEndpoint = new URL(data.OBJECT_STORAGE_ENDPOINT);
      } catch (_) {
        parsedEndpoint = null;
      }
      if (!parsedEndpoint || (data.NODE_ENV === 'production' && parsedEndpoint.protocol !== 'https:')) {
        ctx.addIssue({
          code: 'custom',
          path: ['OBJECT_STORAGE_ENDPOINT'],
          message:
            'OBJECT_STORAGE_ENDPOINT must be a valid URL (HTTPS in production) when PRIVATE_UPLOAD_STORAGE_DRIVER=s3_presigned_http',
        });
      }
      if (!data.OBJECT_STORAGE_BUCKET || !data.OBJECT_STORAGE_ACCESS_KEY_ID || !data.OBJECT_STORAGE_SECRET_ACCESS_KEY) {
        ctx.addIssue({
          code: 'custom',
          path: ['PRIVATE_UPLOAD_STORAGE_DRIVER'],
          message:
            'OBJECT_STORAGE_BUCKET, OBJECT_STORAGE_ACCESS_KEY_ID, and OBJECT_STORAGE_SECRET_ACCESS_KEY are required when PRIVATE_UPLOAD_STORAGE_DRIVER=s3_presigned_http',
        });
      }
    }

    if (data.DB_DIALECT === 'tidb') {
      const effectiveRepoLimit = data.DB_CONNECTION_LIMIT_EXPLICIT ? data.DB_CONNECTION_LIMIT : 2;
      const effectiveReadinessLimit = data.DB_READINESS_CONNECTION_LIMIT_EXPLICIT
        ? data.DB_READINESS_CONNECTION_LIMIT
        : 1;
      if (effectiveRepoLimit > 5) {
        ctx.addIssue({
          code: 'custom',
          path: ['DB_CONNECTION_LIMIT'],
          message: 'DB_CONNECTION_LIMIT must be 1..5 when DB_DIALECT=tidb (default 2)',
        });
      }
      if (effectiveReadinessLimit > 2) {
        ctx.addIssue({
          code: 'custom',
          path: ['DB_READINESS_CONNECTION_LIMIT'],
          message: 'DB_READINESS_CONNECTION_LIMIT must be 1..2 when DB_DIALECT=tidb (default 1)',
        });
      }
    }

    if (
      data.BANK_QR_SIMULATION_ENABLED &&
      !isSimulationEnvironmentAllowed({
        nodeEnv: data.NODE_ENV,
        vercelEnv: data.VERCEL_ENV_RAW || null,
        isVercel: data.IS_VERCEL_RUNTIME,
      })
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['BANK_QR_SIMULATION_ENABLED'],
        message:
          'BANK_QR_SIMULATION_ENABLED=true is allowed strictly when VERCEL_ENV=preview OR (local without VERCEL/VERCEL_ENV and NODE_ENV!=production)',
      });
    }

    if (data.DB_NAME) {
      if (!/^[A-Za-z0-9_]{1,64}$/.test(data.DB_NAME)) {
        ctx.addIssue({ code: 'custom', path: ['DB_NAME'], message: 'DB_NAME must match /^[A-Za-z0-9_]{1,64}$/' });
      } else if (FORBIDDEN_DB_NAMES.has(data.DB_NAME.toLowerCase())) {
        ctx.addIssue({
          code: 'custom',
          path: ['DB_NAME'],
          message: 'DB_NAME references a forbidden system or non-production schema',
        });
      }
    }
  });

/**
 * Strict fail-closed simulation environment guard (SA Decision in HDS-MASTER-02):
 * - On Vercel: allowed ONLY when VERCEL_ENV === 'preview' (missing/empty/production all rejected).
 * - Local: allowed ONLY when VERCEL_ENV is absent/empty, VERCEL is not set, and NODE_ENV !== 'production'.
 */
function isSimulationEnvironmentAllowed({ nodeEnv, vercelEnv = null, isVercel = false } = {}) {
  const cleanVercelEnv =
    typeof vercelEnv === 'string' && vercelEnv.trim() !== '' ? vercelEnv.trim().toLowerCase() : null;
  if (cleanVercelEnv !== null) {
    return cleanVercelEnv === 'preview';
  }
  if (isVercel) {
    return false;
  }
  return String(nodeEnv || '').toLowerCase() !== 'production';
}

function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

class ConfigValidationError extends Error {
  constructor(issues) {
    const summary = issues.map((i) => `${i.field}: ${i.message}`).join('; ');
    super(`Environment configuration validation failed: ${summary}`);
    this.name = 'ConfigValidationError';
    this.code = 'ENV_VALIDATION_FAILED';
    this.issues = Object.freeze(issues.map((i) => Object.freeze({ ...i })));
  }
}

function loadConfig(rawEnv = process.env) {
  const input = {
    NODE_ENV: rawEnv.NODE_ENV === '' ? undefined : rawEnv.NODE_ENV,
    APP_NAME: rawEnv.APP_NAME === '' ? undefined : rawEnv.APP_NAME,
    APP_BASE_URL: rawEnv.APP_BASE_URL,
    HOST: rawEnv.HOST === '' ? undefined : rawEnv.HOST,
    PORT: rawEnv.PORT,
    LOG_LEVEL: rawEnv.LOG_LEVEL === '' ? undefined : rawEnv.LOG_LEVEL,
    TRUST_PROXY: rawEnv.TRUST_PROXY,
    TRUST_UPSTREAM_REQUEST_ID: rawEnv.TRUST_UPSTREAM_REQUEST_ID,
    SHUTDOWN_TIMEOUT_MS: rawEnv.SHUTDOWN_TIMEOUT_MS,
    REQUEST_BODY_LIMIT: rawEnv.REQUEST_BODY_LIMIT === '' ? undefined : rawEnv.REQUEST_BODY_LIMIT,
    UPLOAD_REQUEST_BODY_LIMIT:
      rawEnv.UPLOAD_REQUEST_BODY_LIMIT === '' ? undefined : rawEnv.UPLOAD_REQUEST_BODY_LIMIT,
    PRIVATE_UPLOAD_DIR: rawEnv.PRIVATE_UPLOAD_DIR,
    SESSION_SECRET: rawEnv.SESSION_SECRET === '' ? undefined : rawEnv.SESSION_SECRET,
    SESSION_TTL_MS: rawEnv.SESSION_TTL_MS,
    COOKIE_SECURE: rawEnv.COOKIE_SECURE,
    RATE_LIMIT_ENABLED: rawEnv.RATE_LIMIT_ENABLED,
    REQUIRE_DISTRIBUTED_RATE_LIMIT: rawEnv.REQUIRE_DISTRIBUTED_RATE_LIMIT,
    RATE_LIMIT_STORE: rawEnv.RATE_LIMIT_STORE === '' ? undefined : rawEnv.RATE_LIMIT_STORE,
    RATE_LIMIT_KEY_NAMESPACE:
      rawEnv.RATE_LIMIT_KEY_NAMESPACE === '' ? undefined : rawEnv.RATE_LIMIT_KEY_NAMESPACE,
    UPSTASH_REDIS_REST_URL: rawEnv.UPSTASH_REDIS_REST_URL || rawEnv.KV_REST_API_URL,
    UPSTASH_REDIS_REST_TOKEN: rawEnv.UPSTASH_REDIS_REST_TOKEN || rawEnv.KV_REST_API_TOKEN,
    METRICS_TOKEN: rawEnv.METRICS_TOKEN,
    WORKER_HEARTBEAT_STALE_SECONDS: rawEnv.WORKER_HEARTBEAT_STALE_SECONDS,
    STORAGE_DRIVER: rawEnv.STORAGE_DRIVER === '' ? undefined : rawEnv.STORAGE_DRIVER,
    DB_ENABLED: rawEnv.DB_ENABLED,
    DB_HOST: rawEnv.DB_HOST === '' ? undefined : rawEnv.DB_HOST,
    DB_PORT: rawEnv.DB_PORT,
    DB_DIALECT: rawEnv.DB_DIALECT === '' ? undefined : rawEnv.DB_DIALECT,
    DB_USER: rawEnv.DB_USER,
    DB_PASSWORD: rawEnv.DB_PASSWORD,
    DB_REQUIRE_SCHEMA: rawEnv.DB_REQUIRE_SCHEMA,
    DB_NAME: rawEnv.DB_NAME,
    DB_CONNECTION_LIMIT: rawEnv.DB_CONNECTION_LIMIT,
    DB_CONNECTION_LIMIT_EXPLICIT: rawEnv.DB_CONNECTION_LIMIT !== undefined && rawEnv.DB_CONNECTION_LIMIT !== '',
    DB_READINESS_CONNECTION_LIMIT: rawEnv.DB_READINESS_CONNECTION_LIMIT,
    DB_READINESS_CONNECTION_LIMIT_EXPLICIT:
      rawEnv.DB_READINESS_CONNECTION_LIMIT !== undefined && rawEnv.DB_READINESS_CONNECTION_LIMIT !== '',
    DB_QUEUE_LIMIT: rawEnv.DB_QUEUE_LIMIT,
    DB_CONNECT_TIMEOUT_MS: rawEnv.DB_CONNECT_TIMEOUT_MS,
    DB_READINESS_TIMEOUT_MS: rawEnv.DB_READINESS_TIMEOUT_MS,
    DB_SSL: rawEnv.DB_SSL,
    DB_SSL_CA_PATH: rawEnv.DB_SSL_CA_PATH,
    DB_SSL_CA_PEM: rawEnv.DB_SSL_CA_PEM,
    DB_SSL_CA_PEM_BASE64: rawEnv.DB_SSL_CA_PEM_BASE64,
    DB_SSL_VERIFY_IDENTITY: rawEnv.DB_SSL_VERIFY_IDENTITY,
    DB_SSL_REJECT_UNAUTHORIZED: rawEnv.DB_SSL_REJECT_UNAUTHORIZED,
    DB_ALLOW_PUBLIC_KEY_RETRIEVAL: rawEnv.DB_ALLOW_PUBLIC_KEY_RETRIEVAL,
    PAYOS_MODE: rawEnv.PAYOS_MODE === '' ? undefined : rawEnv.PAYOS_MODE,
    PAYOS_LIVE_ENABLED: rawEnv.PAYOS_LIVE_ENABLED,
    PAYOS_LIVE_SCHEMA_004_VERIFIED: rawEnv.PAYOS_LIVE_SCHEMA_004_VERIFIED,
    PAYOS_CLIENT_ID: rawEnv.PAYOS_CLIENT_ID,
    PAYOS_API_KEY: rawEnv.PAYOS_API_KEY,
    PAYOS_CHECKSUM_KEY: rawEnv.PAYOS_CHECKSUM_KEY,
    PAYOS_API_BASE_URL: rawEnv.PAYOS_API_BASE_URL === '' ? undefined : rawEnv.PAYOS_API_BASE_URL,
    FINANCE_LIVE_SIGNOFF_REF: rawEnv.FINANCE_LIVE_SIGNOFF_REF,
    PAYOS_WEBHOOK_SECRET: rawEnv.PAYOS_WEBHOOK_SECRET === '' ? undefined : rawEnv.PAYOS_WEBHOOK_SECRET,
    MERCHANT_CONTRACT_LIMIT_VND:
      rawEnv.MERCHANT_CONTRACT_LIMIT_VND === '' ? undefined : rawEnv.MERCHANT_CONTRACT_LIMIT_VND,
    FEATURE_COMBO_CART: rawEnv.FEATURE_COMBO_CART,
    FEATURE_GUEST_CART_MERGE: rawEnv.FEATURE_GUEST_CART_MERGE,
    FEATURE_BANK_TRANSFER_QR: rawEnv.FEATURE_BANK_TRANSFER_QR,
    FEATURE_EXTRAS_SQL_PERSISTENCE: rawEnv.FEATURE_EXTRAS_SQL_PERSISTENCE,
    BANK_QR_SIMULATION_ENABLED: rawEnv.BANK_QR_SIMULATION_ENABLED,
    VERCEL_ENV_RAW: typeof rawEnv.VERCEL_ENV === 'string' ? rawEnv.VERCEL_ENV : '',
    IS_VERCEL_RUNTIME: rawEnv.VERCEL === '1' || rawEnv.VERCEL === 'true' || rawEnv.VERCEL === true,
    BANK_WEBHOOK_SECRET: rawEnv.BANK_WEBHOOK_SECRET,
    BANK_QR_BIN: rawEnv.BANK_QR_BIN,
    BANK_QR_ACCOUNT_NUMBER: rawEnv.BANK_QR_ACCOUNT_NUMBER,
    BANK_EMAIL_TRUSTED_SENDERS: rawEnv.BANK_EMAIL_TRUSTED_SENDERS,
    BANK_EMAIL_PARSER_ID: rawEnv.BANK_EMAIL_PARSER_ID === '' ? undefined : rawEnv.BANK_EMAIL_PARSER_ID,
    GMAIL_PUBSUB_EXPECTED_EMAIL: rawEnv.GMAIL_PUBSUB_EXPECTED_EMAIL,
    GMAIL_PUBSUB_VERIFY_OIDC: rawEnv.GMAIL_PUBSUB_VERIFY_OIDC,
    GMAIL_PUBSUB_OIDC_AUDIENCE: rawEnv.GMAIL_PUBSUB_OIDC_AUDIENCE,
    GMAIL_PUBSUB_OIDC_SERVICE_ACCOUNT: rawEnv.GMAIL_PUBSUB_OIDC_SERVICE_ACCOUNT,
    GMAIL_API_SYNC_ENABLED: rawEnv.GMAIL_API_SYNC_ENABLED,
    GMAIL_OAUTH_CLIENT_ID: rawEnv.GMAIL_OAUTH_CLIENT_ID,
    GMAIL_OAUTH_CLIENT_SECRET: rawEnv.GMAIL_OAUTH_CLIENT_SECRET,
    GMAIL_OAUTH_REFRESH_TOKEN: rawEnv.GMAIL_OAUTH_REFRESH_TOKEN,
    EMAIL_PROVIDER: rawEnv.EMAIL_PROVIDER === '' ? undefined : rawEnv.EMAIL_PROVIDER,
    EMAIL_FROM_ADDRESS: rawEnv.EMAIL_FROM_ADDRESS,
    RESEND_API_KEY: rawEnv.RESEND_API_KEY,
    EMAIL_WEBHOOK_URL: rawEnv.EMAIL_WEBHOOK_URL,
    EMAIL_WEBHOOK_TOKEN: rawEnv.EMAIL_WEBHOOK_TOKEN,
    STAFF_OTP_FALLBACK_EMAIL: rawEnv.STAFF_OTP_FALLBACK_EMAIL,
    FEATURE_GOOGLE_OAUTH: rawEnv.FEATURE_GOOGLE_OAUTH,
    GOOGLE_OAUTH_CLIENT_ID: rawEnv.GOOGLE_OAUTH_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: rawEnv.GOOGLE_OAUTH_CLIENT_SECRET,
    GOOGLE_OAUTH_REDIRECT_URI: rawEnv.GOOGLE_OAUTH_REDIRECT_URI,
    SHIPPING_PROVIDER_MODE: rawEnv.SHIPPING_PROVIDER_MODE === '' ? undefined : rawEnv.SHIPPING_PROVIDER_MODE,
    GHN_API_TOKEN: rawEnv.GHN_API_TOKEN,
    GHN_SHOP_ID: rawEnv.GHN_SHOP_ID,
    GHN_FROM_DISTRICT_ID: rawEnv.GHN_FROM_DISTRICT_ID,
    GHTK_API_TOKEN: rawEnv.GHTK_API_TOKEN,
    GHTK_PICK_PROVINCE: rawEnv.GHTK_PICK_PROVINCE === '' ? undefined : rawEnv.GHTK_PICK_PROVINCE,
    GHTK_PICK_DISTRICT: rawEnv.GHTK_PICK_DISTRICT === '' ? undefined : rawEnv.GHTK_PICK_DISTRICT,
    FEATURE_ROOM_UPLOAD_VALIDATION: rawEnv.FEATURE_ROOM_UPLOAD_VALIDATION,
    FEATURE_PRIVATE_ROOM_UPLOAD: rawEnv.FEATURE_PRIVATE_ROOM_UPLOAD,
    PRIVATE_UPLOAD_STORAGE_DRIVER:
      rawEnv.PRIVATE_UPLOAD_STORAGE_DRIVER === '' ? undefined : rawEnv.PRIVATE_UPLOAD_STORAGE_DRIVER,
    OBJECT_STORAGE_ENDPOINT: rawEnv.OBJECT_STORAGE_ENDPOINT,
    OBJECT_STORAGE_BUCKET: rawEnv.OBJECT_STORAGE_BUCKET,
    OBJECT_STORAGE_ACCESS_KEY_ID: rawEnv.OBJECT_STORAGE_ACCESS_KEY_ID,
    OBJECT_STORAGE_SECRET_ACCESS_KEY: rawEnv.OBJECT_STORAGE_SECRET_ACCESS_KEY,
    FEATURE_AI_VISION:
      rawEnv.FEATURE_AI_VISION === undefined || rawEnv.FEATURE_AI_VISION === ''
        ? false
        : rawEnv.FEATURE_AI_VISION === 'false' || rawEnv.FEATURE_AI_VISION === false
          ? false
          : rawEnv.FEATURE_AI_VISION,
  };

  const result = rawEnvSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join('.') : 'ENV';
      const safeMessage = SENSITIVE_ENV_KEYS.has(field)
        ? `${field} failed validation (value redacted)`
        : issue.message;
      return { field, message: safeMessage };
    });
    throw new ConfigValidationError(issues);
  }

  const parsed = result.data;
  const trustProxy = parseTrustProxyValue(parsed.TRUST_PROXY).value;
  const dbEnabled = parsed.DB_ENABLED || parsed.STORAGE_DRIVER === 'mysql';
  const sslCaPem = !dbEnabled
    ? null
    : parsed.DB_SSL_CA_PEM
      ? validatePublicCaPemContent(parsed.DB_SSL_CA_PEM.replace(/\\n/g, '\n'))
      : parsed.DB_SSL_CA_PEM_BASE64
        ? validatePublicCaPemContent(Buffer.from(parsed.DB_SSL_CA_PEM_BASE64, 'base64').toString('utf8'))
        : parsed.DB_SSL_CA_PATH
          ? loadPublicCaPemFromFile(parsed.DB_SSL_CA_PATH)
          : null;

  return deepFreeze({
    nodeEnv: parsed.NODE_ENV,
    appName: parsed.APP_NAME,
    runtime: {
      vercelEnv: parsed.VERCEL_ENV_RAW ? parsed.VERCEL_ENV_RAW.toLowerCase() : null,
      isVercel: Boolean(parsed.IS_VERCEL_RUNTIME),
    },
    timezone: APP_TIMEZONE,
    server: {
      host: parsed.HOST,
      port: parsed.PORT,
      appBaseUrl: parsed.APP_BASE_URL ? parsed.APP_BASE_URL.replace(/\/+$/, '') : null,
      trustProxy,
      trustUpstreamRequestId: parsed.TRUST_UPSTREAM_REQUEST_ID,
      shutdownTimeoutMs: parsed.SHUTDOWN_TIMEOUT_MS,
      requestBodyLimit: parsed.REQUEST_BODY_LIMIT,
      uploadRequestBodyLimit: parsed.UPLOAD_REQUEST_BODY_LIMIT,
      privateUploadDir: parsed.PRIVATE_UPLOAD_DIR || null,
      privateUploadStorageDriver: parsed.PRIVATE_UPLOAD_STORAGE_DRIVER,
      objectStorageEndpoint: parsed.OBJECT_STORAGE_ENDPOINT || null,
      objectStorageBucket: parsed.OBJECT_STORAGE_BUCKET || null,
      objectStorageAccessKeyId: parsed.OBJECT_STORAGE_ACCESS_KEY_ID || null,
      objectStorageSecretAccessKey: parsed.OBJECT_STORAGE_SECRET_ACCESS_KEY || null,
      cookieSecure: parsed.COOKIE_SECURE,
      rateLimitEnabled: parsed.RATE_LIMIT_ENABLED,
      requireDistributedRateLimit: parsed.REQUIRE_DISTRIBUTED_RATE_LIMIT,
      requiresDistributedRateLimit: isDistributedRateLimitRequired({
        nodeEnv: parsed.NODE_ENV,
        vercelEnv: parsed.VERCEL_ENV_RAW || null,
        requireDistributedFlag: parsed.REQUIRE_DISTRIBUTED_RATE_LIMIT,
      }),
      rateLimitStore: parsed.RATE_LIMIT_STORE,
      rateLimitKeyNamespace: parsed.RATE_LIMIT_KEY_NAMESPACE,
      upstashRedisRestUrl: parsed.UPSTASH_REDIS_REST_URL || null,
      upstashRedisRestToken: parsed.UPSTASH_REDIS_REST_TOKEN || null,
      metricsToken: parsed.METRICS_TOKEN || null,
      workerHeartbeatStaleSeconds: parsed.WORKER_HEARTBEAT_STALE_SECONDS,
    },
    security: {
      sessionSecret: parsed.SESSION_SECRET,
      sessionTtlMs: parsed.SESSION_TTL_MS,
    },
    logging: {
      level: parsed.LOG_LEVEL,
    },
    storage: {
      driver: parsed.STORAGE_DRIVER,
    },
    db: {
      enabled: dbEnabled,
      host: parsed.DB_HOST,
      port: parsed.DB_PORT,
      dialect: parsed.DB_DIALECT,
      user: parsed.DB_USER,
      password: parsed.DB_PASSWORD,
      requireSchema: parsed.DB_REQUIRE_SCHEMA || parsed.STORAGE_DRIVER === 'mysql',
      database: parsed.DB_NAME || null,
      connectionLimit:
        parsed.DB_DIALECT === 'tidb'
          ? parsed.DB_CONNECTION_LIMIT_EXPLICIT
            ? parsed.DB_CONNECTION_LIMIT
            : 2
          : parsed.DB_CONNECTION_LIMIT,
      readinessConnectionLimit:
        parsed.DB_DIALECT === 'tidb'
          ? parsed.DB_READINESS_CONNECTION_LIMIT_EXPLICIT
            ? parsed.DB_READINESS_CONNECTION_LIMIT
            : 1
          : parsed.DB_READINESS_CONNECTION_LIMIT_EXPLICIT
            ? parsed.DB_READINESS_CONNECTION_LIMIT
            : parsed.DB_CONNECTION_LIMIT,
      queueLimit: parsed.DB_QUEUE_LIMIT,
      connectTimeoutMs: parsed.DB_CONNECT_TIMEOUT_MS,
      readinessTimeoutMs: parsed.DB_READINESS_TIMEOUT_MS,
      ssl: parsed.DB_SSL,
      sslCaPath: parsed.DB_SSL_CA_PATH || null,
      sslCaPem,
      sslVerifyIdentity: parsed.DB_SSL_VERIFY_IDENTITY,
      configuredSessionTimezone: MYSQL_SESSION_TIMEZONE,
    },
    payments: {
      payosMode: parsed.PAYOS_MODE,
      payosLiveEnabled: parsed.PAYOS_LIVE_ENABLED,
      payosLiveSchema004Verified: parsed.PAYOS_LIVE_SCHEMA_004_VERIFIED,
      payosClientId: parsed.PAYOS_CLIENT_ID || null,
      payosApiKey: parsed.PAYOS_API_KEY || null,
      payosChecksumKey: parsed.PAYOS_CHECKSUM_KEY || null,
      payosApiBaseUrl: parsed.PAYOS_API_BASE_URL,
      financeLiveSignoffRef: parsed.FINANCE_LIVE_SIGNOFF_REF || null,
      payosWebhookSecret: parsed.PAYOS_WEBHOOK_SECRET,
      bankWebhookSecret: parsed.BANK_WEBHOOK_SECRET || null,
      bankQrBin: parsed.BANK_QR_BIN || null,
      bankQrAccountNumber: parsed.BANK_QR_ACCOUNT_NUMBER || null,
      bankEmailTrustedSenders: parsed.BANK_EMAIL_TRUSTED_SENDERS
        ? parsed.BANK_EMAIL_TRUSTED_SENDERS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
        : [],
      bankEmailParserId: parsed.BANK_EMAIL_PARSER_ID,
      gmailPubSubExpectedEmail: parsed.GMAIL_PUBSUB_EXPECTED_EMAIL || null,
      gmailPubSubVerifyOidc: parsed.GMAIL_PUBSUB_VERIFY_OIDC,
      gmailPubSubOidcAudience: parsed.GMAIL_PUBSUB_OIDC_AUDIENCE || null,
      gmailPubSubOidcServiceAccount: parsed.GMAIL_PUBSUB_OIDC_SERVICE_ACCOUNT || null,
      gmailApiSyncEnabled: parsed.GMAIL_API_SYNC_ENABLED,
      gmailOauthClientId: parsed.GMAIL_OAUTH_CLIENT_ID || null,
      gmailOauthClientSecret: parsed.GMAIL_OAUTH_CLIENT_SECRET || null,
      gmailOauthRefreshToken: parsed.GMAIL_OAUTH_REFRESH_TOKEN || null,
      merchantContractLimitVnd: BigInt(parsed.MERCHANT_CONTRACT_LIMIT_VND),
    },
    email: {
      provider: parsed.EMAIL_PROVIDER,
      fromAddress: parsed.EMAIL_FROM_ADDRESS || null,
      resendApiKey: parsed.RESEND_API_KEY || null,
      webhookUrl: parsed.EMAIL_WEBHOOK_URL || null,
      webhookToken: parsed.EMAIL_WEBHOOK_TOKEN || null,
      staffOtpFallbackEmail: parsed.STAFF_OTP_FALLBACK_EMAIL
        ? parsed.STAFF_OTP_FALLBACK_EMAIL.toLowerCase()
        : null,
    },
    oauth: {
      googleEnabled: parsed.FEATURE_GOOGLE_OAUTH,
      googleClientId: parsed.GOOGLE_OAUTH_CLIENT_ID || null,
      googleClientSecret: parsed.GOOGLE_OAUTH_CLIENT_SECRET || null,
      googleRedirectUri:
        parsed.GOOGLE_OAUTH_REDIRECT_URI ||
        (parsed.APP_BASE_URL ? `${parsed.APP_BASE_URL.replace(/\/+$/, '')}/auth/google/callback` : null),
    },
    shipping: {
      providerMode: parsed.SHIPPING_PROVIDER_MODE,
      ghnApiToken: parsed.GHN_API_TOKEN || null,
      ghnShopId: parsed.GHN_SHOP_ID || null,
      ghnFromDistrictId: parsed.GHN_FROM_DISTRICT_ID,
      ghtkApiToken: parsed.GHTK_API_TOKEN || null,
      ghtkPickProvince: parsed.GHTK_PICK_PROVINCE,
      ghtkPickDistrict: parsed.GHTK_PICK_DISTRICT,
    },
    features: {
      comboCart: parsed.FEATURE_COMBO_CART,
      guestCartMerge: parsed.FEATURE_GUEST_CART_MERGE,
      bankTransferQr: parsed.FEATURE_BANK_TRANSFER_QR,
      extrasSqlPersistence: parsed.FEATURE_EXTRAS_SQL_PERSISTENCE,
      bankQrSimulationEnabled: parsed.BANK_QR_SIMULATION_ENABLED,
      googleOauth: parsed.FEATURE_GOOGLE_OAUTH,
      roomUploadValidation: parsed.FEATURE_ROOM_UPLOAD_VALIDATION,
      privateRoomUpload: parsed.FEATURE_PRIVATE_ROOM_UPLOAD,
      aiVision: false,
    },
  });
}

function sanitizeConfigForLog(config) {
  return {
    nodeEnv: config.nodeEnv,
    appName: config.appName,
    timezone: config.timezone,
    server: {
      ...config.server,
      metricsToken: config.server.metricsToken ? '[REDACTED]' : null,
      upstashRedisRestToken: config.server.upstashRedisRestToken ? '[REDACTED]' : null,
      objectStorageAccessKeyId: config.server.objectStorageAccessKeyId ? '[REDACTED]' : null,
      objectStorageSecretAccessKey: config.server.objectStorageSecretAccessKey ? '[REDACTED]' : null,
    },
    security: {
      sessionSecret: '[REDACTED]',
      sessionTtlMs: config.security.sessionTtlMs,
    },
    logging: { ...config.logging },
    storage: { ...config.storage },
    db: {
      enabled: config.db.enabled,
      host: config.db.host,
      port: config.db.port,
      dialect: config.db.dialect,
      user: config.db.user ? '[REDACTED]' : '',
      password: config.db.password ? '[REDACTED]' : '',
      requireSchema: config.db.requireSchema,
      database: config.db.database,
      connectionLimit: config.db.connectionLimit,
      readinessConnectionLimit: config.db.readinessConnectionLimit,
      queueLimit: config.db.queueLimit,
      connectTimeoutMs: config.db.connectTimeoutMs,
      readinessTimeoutMs: config.db.readinessTimeoutMs,
      ssl: config.db.ssl,
      sslCaConfigured: Boolean(config.db.sslCaPath || config.db.sslCaPem),
      sslVerifyIdentity: config.db.sslVerifyIdentity,
      configuredSessionTimezone: config.db.configuredSessionTimezone,
    },
    payments: {
      payosMode: config.payments.payosMode,
      payosLiveEnabled: config.payments.payosLiveEnabled,
      payosLiveSchema004Verified: Boolean(config.payments.payosLiveSchema004Verified),
      payosLiveCredentialsConfigured: Boolean(
        config.payments.payosClientId && config.payments.payosApiKey && config.payments.payosChecksumKey
      ),
      financeLiveSignoffRef: config.payments.financeLiveSignoffRef || null,
      payosWebhookSecret: '[REDACTED]',
      bankWebhookConfigured: Boolean(config.payments.bankWebhookSecret),
      bankQrConfigured: Boolean(config.payments.bankQrBin && config.payments.bankQrAccountNumber),
      bankQrBin: config.payments.bankQrBin || null,
      bankQrAccountNumber: config.payments.bankQrAccountNumber ? '[REDACTED]' : null,
      bankEmailTrustedSendersCount: Array.isArray(config.payments.bankEmailTrustedSenders)
        ? config.payments.bankEmailTrustedSenders.length
        : 0,
      bankEmailParserId: config.payments.bankEmailParserId || 'generic_vn_bank@v1',
      gmailPubSubConfigured: Boolean(config.payments.gmailPubSubExpectedEmail),
      gmailPubSubVerifyOidc: Boolean(config.payments.gmailPubSubVerifyOidc),
      gmailApiSyncEnabled: Boolean(config.payments.gmailApiSyncEnabled),
      gmailOauthConfigured: Boolean(
        config.payments.gmailOauthClientId &&
          config.payments.gmailOauthClientSecret &&
          config.payments.gmailOauthRefreshToken
      ),
      merchantContractLimitVnd: config.payments.merchantContractLimitVnd.toString(10),
    },
    email: {
      provider: config.email ? config.email.provider : 'disabled',
      fromAddressConfigured: Boolean(config.email && config.email.fromAddress),
      resendApiKey: config.email && config.email.resendApiKey ? '[REDACTED]' : null,
      webhookToken: config.email && config.email.webhookToken ? '[REDACTED]' : null,
      staffOtpFallbackConfigured: Boolean(config.email && config.email.staffOtpFallbackEmail),
    },
    oauth: {
      googleEnabled: Boolean(config.oauth && config.oauth.googleEnabled),
      googleClientIdConfigured: Boolean(config.oauth && config.oauth.googleClientId),
      googleClientSecret: config.oauth && config.oauth.googleClientSecret ? '[REDACTED]' : null,
      googleRedirectUri: (config.oauth && config.oauth.googleRedirectUri) || null,
    },
    shipping: {
      providerMode: (config.shipping && config.shipping.providerMode) || 'demo_zone',
      ghnConfigured: Boolean(config.shipping && config.shipping.ghnApiToken && config.shipping.ghnShopId),
      ghnApiToken: config.shipping && config.shipping.ghnApiToken ? '[REDACTED]' : null,
      ghtkConfigured: Boolean(config.shipping && config.shipping.ghtkApiToken),
      ghtkApiToken: config.shipping && config.shipping.ghtkApiToken ? '[REDACTED]' : null,
    },
    features: { ...config.features },
  };
}

module.exports = Object.freeze({
  FORBIDDEN_DB_NAMES,
  ConfigValidationError,
  parseTrustProxyValue,
  isSimulationEnvironmentAllowed,
  isDistributedRateLimitRequired,
  isWeakOrPlaceholderSecret,
  loadConfig,
  sanitizeConfigForLog,
});
