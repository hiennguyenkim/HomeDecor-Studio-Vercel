'use strict';

const { generateOpaqueToken } = require('../infra/cryptoSecurity');
const { formatUtcPlus7Iso } = require('../config/timezone');

const SESSION_COOKIE_NAME = 'hds_sid';

function parseCookies(cookieHeader) {
  const map = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) map[key] = decodeURIComponent(val);
  }
  return map;
}

function serializeCookie(name, value, { maxAgeSec, httpOnly = true, sameSite = 'Lax', secure = false, path = '/' }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`];
  if (typeof maxAgeSec === 'number') parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function createSessionMiddleware({ repository, config, resolveEffectiveRole = null }) {
  const ttlMs = config.security.sessionTtlMs;
  const secure = Boolean(config.server.cookieSecure);

  return async function sessionMiddleware(req, res, next) {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const rawSid = cookies[SESSION_COOKIE_NAME];
      let session = null;

      if (typeof rawSid === 'string' && /^[0-9a-f]{64}$/i.test(rawSid)) {
        session = await repository.getSession(rawSid);
      }

      let isNewSession = false;
      if (!session) {
        isNewSession = true;
        const now = new Date();
        session = {
          sessionId: generateOpaqueToken(32),
          userId: null,
          csrfToken: generateOpaqueToken(24),
          payload: {},
          revokedAt: null,
          createdAt: formatUtcPlus7Iso(now),
          updatedAt: formatUtcPlus7Iso(now),
          expiresAt: formatUtcPlus7Iso(new Date(now.getTime() + ttlMs)),
        };
        await repository.saveSession(session);
      }

      if (isNewSession) {
        res.append(
          'Set-Cookie',
          serializeCookie(SESSION_COOKIE_NAME, session.sessionId, {
            maxAgeSec: ttlMs / 1000,
            httpOnly: true,
            sameSite: 'Lax',
            secure,
          })
        );
      }

      req.session = session;
      req.user = null;
      if (session.userId) {
        const user = await repository.findUserById(session.userId);
        if (user) {
          let effectiveRole = user.role;
          if (user.role === 'CUSTOMER' && typeof resolveEffectiveRole === 'function') {
            try {
              effectiveRole = await resolveEffectiveRole(user);
            } catch (_) {
              effectiveRole = user.role;
            }
          }
          req.user = {
            id: user.id,
            lockSeq: user.lockSeq,
            email: user.email,
            fullName: user.fullName,
            phone: user.phone,
            role: effectiveRole,
          };
        } else {
          session.userId = null;
          await repository.saveSession(session);
        }
      }

      // Regenerates session ID & rotates CSRF token on privilege change (session fixation defense)
      req.regenerateSession = async ({ userId = null, payload = {} } = {}) => {
        const oldSid = req.session.sessionId;
        await repository.revokeSession(oldSid);
        const now = new Date();
        const fresh = {
          sessionId: generateOpaqueToken(32),
          userId,
          csrfToken: generateOpaqueToken(24),
          payload: { ...payload },
          revokedAt: null,
          createdAt: formatUtcPlus7Iso(now),
          updatedAt: formatUtcPlus7Iso(now),
          expiresAt: formatUtcPlus7Iso(new Date(now.getTime() + ttlMs)),
        };
        await repository.saveSession(fresh);
        req.session = fresh;
        res.locals.csrfToken = fresh.csrfToken;
        res.append(
          'Set-Cookie',
          serializeCookie(SESSION_COOKIE_NAME, fresh.sessionId, {
            maxAgeSec: ttlMs / 1000,
            httpOnly: true,
            sameSite: 'Lax',
            secure,
          })
        );
        return fresh;
      };

      req.destroySession = async () => {
        await repository.revokeSession(req.session.sessionId);
        res.append(
          'Set-Cookie',
          serializeCookie(SESSION_COOKIE_NAME, '', {
            maxAgeSec: 0,
            httpOnly: true,
            sameSite: 'Lax',
            secure,
          })
        );
      };

      res.locals.csrfToken = req.session.csrfToken;
      res.locals.currentUser = req.user;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = Object.freeze({
  SESSION_COOKIE_NAME,
  parseCookies,
  createSessionMiddleware,
});
