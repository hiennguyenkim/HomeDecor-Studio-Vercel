'use strict';

process.env.TZ = 'Asia/Ho_Chi_Minh';

const APP_TIMEZONE = 'Asia/Ho_Chi_Minh';
const UTC_PLUS_7_OFFSET_MINUTES = -420;
const MYSQL_SESSION_TIMEZONE = '+07:00';
const MYSQL_INIT_TIMEZONE_SQL = "SET time_zone = '+07:00'";
const ORDER_PAYMENT_TTL_MINUTES = 15;

function createTimezoneError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Verifies at runtime via both Date local getters/offset and Intl.DateTimeFormat
 * that Node.js actually interprets time in Asia/Ho_Chi_Minh (UTC+7).
 * Aligned with ADR-LOCK-03 and FND-01 src/config/timezone.js.
 */
function verifyRuntimeTimezoneUtcPlus7(probeUtcIso = '2026-01-01T00:00:00.000Z') {
  if (process.env.TZ !== APP_TIMEZONE) {
    throw createTimezoneError(
      'TIMEZONE_DRIFT_DETECTED',
      `Expected process.env.TZ="${APP_TIMEZONE}", got "${process.env.TZ}"`
    );
  }

  const probeDate = new Date(probeUtcIso);
  if (Number.isNaN(probeDate.getTime())) {
    throw createTimezoneError('INVALID_TIMEZONE_PROBE', `Invalid UTC probe string: "${probeUtcIso}"`);
  }

  const offsetMinutes = probeDate.getTimezoneOffset();
  if (offsetMinutes !== UTC_PLUS_7_OFFSET_MINUTES) {
    throw createTimezoneError(
      'TIMEZONE_DRIFT_DETECTED',
      `Expected Date.getTimezoneOffset() === ${UTC_PLUS_7_OFFSET_MINUTES} (UTC+7), got ${offsetMinutes}`
    );
  }

  if (probeUtcIso === '2026-01-01T00:00:00.000Z') {
    const isExpectedLocalTime =
      probeDate.getFullYear() === 2026 &&
      probeDate.getMonth() === 0 &&
      probeDate.getDate() === 1 &&
      probeDate.getHours() === 7 &&
      probeDate.getMinutes() === 0 &&
      probeDate.getSeconds() === 0;

    if (!isExpectedLocalTime) {
      throw createTimezoneError(
        'TIMEZONE_DRIFT_DETECTED',
        `Expected local getters 2026-01-01 07:00:00 for UTC midnight probe, got ${probeDate.toString()}`
      );
    }
  }

  const explicitFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: APP_TIMEZONE,
    timeZoneName: 'shortOffset',
  });
  const explicitPart = explicitFormatter.formatToParts(probeDate).find((p) => p.type === 'timeZoneName');
  const intlOffset = explicitPart ? explicitPart.value : '';
  if (intlOffset !== 'GMT+7') {
    throw createTimezoneError(
      'TIMEZONE_DRIFT_DETECTED',
      `Expected Intl shortOffset "GMT+7" for ${APP_TIMEZONE}, got "${intlOffset}"`
    );
  }

  const defaultParts = new Intl.DateTimeFormat('en-US', { timeZoneName: 'shortOffset' }).formatToParts(probeDate);
  const defaultPart = defaultParts.find((p) => p.type === 'timeZoneName');
  const defaultOffset = defaultPart ? defaultPart.value : '';
  if (defaultOffset !== 'GMT+7') {
    throw createTimezoneError(
      'TIMEZONE_DRIFT_DETECTED',
      `Expected default runtime Intl offset "GMT+7", got "${defaultOffset}"`
    );
  }

  return Object.freeze({
    tz: process.env.TZ,
    offsetMinutes,
    localHourForMidnightUtc: probeDate.getHours(),
    intlOffset,
    mysqlSessionTimezone: MYSQL_SESSION_TIMEZONE,
  });
}

function formatUtcPlus7Iso(date = new Date()) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());
  const ms = pad(date.getMilliseconds(), 3);
  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${ms}+07:00`;
}

function computeOrderExpiresAt(createdAt = new Date(), ttlMinutes = ORDER_PAYMENT_TTL_MINUTES) {
  const baseMs = createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt).getTime();
  return new Date(baseMs + ttlMinutes * 60 * 1000);
}

module.exports = Object.freeze({
  APP_TIMEZONE,
  UTC_PLUS_7_OFFSET_MINUTES,
  MYSQL_SESSION_TIMEZONE,
  MYSQL_INIT_TIMEZONE_SQL,
  ORDER_PAYMENT_TTL_MINUTES,
  verifyRuntimeTimezoneUtcPlus7,
  formatUtcPlus7Iso,
  computeOrderExpiresAt,
});
