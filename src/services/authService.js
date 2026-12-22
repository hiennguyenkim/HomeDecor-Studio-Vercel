'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const { hashPassword, verifyPassword, needsPasswordRehash } = require('../infra/cryptoSecurity');
const { validateVietnamPhone } = require('../domain/validationAndSearch');
const { formatUtcPlus7Iso } = require('../config/timezone');
const { AppError } = require('../middlewares/errorHandler');

const MAX_FAILED_LOGINS = 5;
const ACCOUNT_LOCK_MS = 15 * 60 * 1000;
const PRIVACY_NOTICE_VERSION = 'LAW-91-2025-V1';

const registerSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(8).max(128),
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().optional().default(''),
  privacyNoticeAccepted: z.boolean().refine((v) => v === true, {
    message: 'Bạn cần đồng ý với Thông báo bảo vệ dữ liệu cá nhân (Luật 91/2025/QH15)',
  }),
});

const loginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(128),
});

const profileUpdateSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().optional().default(''),
});

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8).max(128),
  confirmPassword: z.string().min(1).max(128),
  otpCode: z.string().trim().optional().default(''),
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().email().max(255),
});

const resetPasswordSchema = z.object({
  token: z.string().trim().min(20).max(200),
  newPassword: z.string().min(8).max(128),
});

const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000;
const RESET_ISSUED_ACTION = 'PASSWORD_RESET_TOKEN_ISSUED';
const RESET_USED_ACTION = 'PASSWORD_RESET_TOKEN_USED';
const PWD_OTP_ISSUED_ACTION = 'PASSWORD_CHANGE_OTP_ISSUED';
const PWD_OTP_USED_ACTION = 'PASSWORD_CHANGE_OTP_USED';
const PWD_OTP_FAILED_ACTION = 'PASSWORD_CHANGE_OTP_FAILED';
const PWD_OTP_TTL_MS = 5 * 60 * 1000;
const PWD_OTP_COOLDOWN_MS = 60 * 1000;
const PWD_OTP_MAX_ATTEMPTS = 5;
const OAUTH_PASSWORD_SET_ACTION = 'PASSWORD_SET_FOR_OAUTH_USER';
const SAVED_ADDRESS_ACTION = 'USER_DEFAULT_ADDRESS_UPDATED';

const initialPasswordSchema = z.object({
  newPassword: z.string().min(8).max(128),
  confirmPassword: z.string().min(1).max(128),
  otpCode: z.string().trim().optional().default(''),
});

function hashPasswordChangeOtp(userId, rawOtp) {
  return crypto.createHash('sha256').update(`hds-pwd-otp:${String(userId || '')}:${String(rawOtp || '').trim()}`, 'utf8').digest('hex');
}

function maskEmailAddress(email) {
  const parts = String(email || '').split('@');
  if (parts.length !== 2) return '***';
  const [local, domain] = parts;
  const head = local.slice(0, Math.min(2, local.length));
  return `${head}***@${domain}`;
}

function isInternalLocalEmail(email) {
  return /@[^@\s]+\.local$/i.test(String(email || '').trim());
}

const savedAddressSchema = z.object({
  province: z.string().trim().min(2).max(100),
  district: z.string().trim().max(100).optional().default(''),
  ward: z.string().trim().max(100).optional().default(''),
  street: z.string().trim().min(3).max(200),
  note: z.string().trim().max(200).optional().default(''),
});

function hashPasswordResetToken(rawToken) {
  return crypto.createHash('sha256').update(`hds-pwd-reset:${String(rawToken || '')}`, 'utf8').digest('hex');
}

function constantTimeHexMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'hex'), Buffer.from(b.toLowerCase(), 'hex'));
}

function toPublicUser(user) {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    phone: user.phone,
    role: user.role,
    privacyNoticeAcknowledgedAt: user.privacyNoticeAcknowledgedAt,
    createdAt: user.createdAt,
  };
}

function createAuthService({ repository, logger, emailAdapter = null, config = null }) {
  async function register(input, { correlationId = null } = {}) {
    const parsed = registerSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('Invalid registration data', {
        statusCode: 400,
        code: 'INVALID_REGISTRATION_INPUT',
        publicMessage: parsed.error.issues[0].message,
      });
    }

    let normalizedPhone = null;
    if (parsed.data.phone) {
      const check = validateVietnamPhone(parsed.data.phone);
      if (!check.valid) {
        throw new AppError('Invalid Vietnam phone number', {
          statusCode: 400,
          code: 'INVALID_VN_PHONE',
          publicMessage: 'Số điện thoại phải gồm 10 chữ số hợp lệ tại Việt Nam (03/05/07/08/09).',
        });
      }
      normalizedPhone = check.normalized;
    }

    const passwordHash = hashPassword(parsed.data.password);
    const now = formatUtcPlus7Iso(new Date());

    return repository.withTransaction(async (tx) => {
      let user;
      try {
        user = await tx.createUser({
          email: parsed.data.email,
          passwordHash,
          fullName: parsed.data.fullName,
          phone: normalizedPhone,
          role: 'CUSTOMER',
          privacyNoticeAcknowledgedAt: now,
        });
      } catch (err) {
        if (err && err.code === 'EMAIL_ALREADY_EXISTS') {
          throw new AppError('Email already exists', {
            statusCode: 409,
            code: 'EMAIL_ALREADY_EXISTS',
            publicMessage: 'Email này đã được đăng ký tài khoản.',
          });
        }
        throw err;
      }

      await tx.appendConsentLog({
        userId: user.id,
        noticeVersion: PRIVACY_NOTICE_VERSION,
        action: 'ACCEPTED',
        correlationId,
      });

      await tx.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.role,
        action: 'USER_REGISTERED',
        entityType: 'USER',
        entityId: user.id,
        correlationId,
        metadata: { noticeVersion: PRIVACY_NOTICE_VERSION },
      });

      if (logger) {
        logger.info('user_registered', { correlationId, userId: user.id, role: user.role });
      }
      return toPublicUser(user);
    });
  }

  async function authenticate(input, { correlationId = null } = {}) {
    const parsed = loginSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('Invalid credentials payload', {
        statusCode: 400,
        code: 'INVALID_LOGIN_INPUT',
        publicMessage: 'Vui lòng nhập email và mật khẩu hợp lệ.',
      });
    }

    const user = await repository.findUserByEmail(parsed.data.email);
    if (!user) {
      throw new AppError('Invalid credentials', {
        statusCode: 401,
        code: 'INVALID_CREDENTIALS',
        publicMessage: 'Email hoặc mật khẩu không chính xác.',
      });
    }

    if (user.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
      throw new AppError('Account temporarily locked due to failed login attempts', {
        statusCode: 423,
        code: 'ACCOUNT_LOCKED',
        publicMessage: 'Tài khoản tạm khóa 15 phút do đăng nhập sai nhiều lần.',
      });
    }

    const valid = verifyPassword(parsed.data.password, user.passwordHash);
    if (!valid) {
      const nextAttempts = (user.failedLoginAttempts || 0) + 1;
      const lockedUntil =
        nextAttempts >= MAX_FAILED_LOGINS ? formatUtcPlus7Iso(new Date(Date.now() + ACCOUNT_LOCK_MS)) : null;
      await repository.updateUser(user.id, {
        failedLoginAttempts: nextAttempts,
        lockedUntil,
      });
      if (logger) {
        logger.warn('user_login_failed', { correlationId, userId: user.id, attempts: nextAttempts, locked: Boolean(lockedUntil) });
      }
      throw new AppError('Invalid credentials', {
        statusCode: 401,
        code: 'INVALID_CREDENTIALS',
        publicMessage: 'Email hoặc mật khẩu không chính xác.',
      });
    }

    const rehashNeeded = needsPasswordRehash(user.passwordHash);
    const userPatch = {};
    if (user.failedLoginAttempts > 0 || user.lockedUntil) {
      userPatch.failedLoginAttempts = 0;
      userPatch.lockedUntil = null;
    }
    if (rehashNeeded) {
      // ADR-02: Transparently upgrade verified legacy scrypt hash to bcryptjs (cost 10)
      userPatch.passwordHash = hashPassword(parsed.data.password);
    }
    if (Object.keys(userPatch).length > 0) {
      await repository.updateUser(user.id, userPatch);
    }

    await repository.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.role,
      action: 'USER_LOGIN',
      entityType: 'USER',
      entityId: user.id,
      correlationId,
      metadata: rehashNeeded ? { passwordRehashed: 'scrypt_to_bcryptjs' } : {},
    });

    if (logger) {
      logger.info('user_login_succeeded', {
        correlationId,
        userId: user.id,
        role: user.role,
        passwordRehashed: rehashNeeded,
      });
    }

    return toPublicUser(user);
  }

  async function updateProfile(userId, input, { correlationId = null } = {}) {
    const parsed = profileUpdateSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('Invalid profile update', {
        statusCode: 400,
        code: 'INVALID_PROFILE_INPUT',
        publicMessage: parsed.error.issues[0].message,
      });
    }

    let normalizedPhone = null;
    if (parsed.data.phone) {
      const check = validateVietnamPhone(parsed.data.phone);
      if (!check.valid) {
        throw new AppError('Invalid Vietnam phone number', {
          statusCode: 400,
          code: 'INVALID_VN_PHONE',
          publicMessage: 'Số điện thoại Việt Nam phải có đúng 10 chữ số (03/05/07/08/09).',
        });
      }
      normalizedPhone = check.normalized;
    }

    const updated = await repository.updateUser(userId, {
      fullName: parsed.data.fullName,
      phone: normalizedPhone,
    });
    if (!updated) {
      throw new AppError('User not found', { statusCode: 404, code: 'USER_NOT_FOUND', publicMessage: 'Không tìm thấy tài khoản.' });
    }

    await repository.appendAuditLog({
      actorUserId: userId,
      actorRole: updated.role,
      action: 'PROFILE_UPDATED',
      entityType: 'USER',
      entityId: userId,
      correlationId,
      metadata: {},
    });

    return toPublicUser(updated);
  }

  async function needsInitialPassword(userId) {
    if (!userId || typeof repository.listAuditLogsFiltered !== 'function') return false;
    const [googleRegs, oauthSets, resets, changes] = await Promise.all([
      repository.listAuditLogsFiltered({ action: 'USER_REGISTERED_GOOGLE', entityType: 'USER', entityId: userId, limit: 1 }),
      repository.listAuditLogsFiltered({ action: OAUTH_PASSWORD_SET_ACTION, entityType: 'USER', entityId: userId, limit: 1 }),
      repository.listAuditLogsFiltered({ action: RESET_USED_ACTION, entityType: 'USER', entityId: userId, limit: 1 }),
      repository.listAuditLogsFiltered({ action: 'PASSWORD_CHANGED', entityType: 'USER', entityId: userId, limit: 1 }),
    ]);
    if (!Array.isArray(googleRegs) || googleRegs.length === 0) return false;
    return oauthSets.length === 0 && resets.length === 0 && changes.length === 0;
  }

  function isPasswordOtpRequired() {
    return Boolean(emailAdapter && typeof emailAdapter.isConfigured === 'function' && emailAdapter.isConfigured());
  }

  function resolveOtpDeliveryTarget(accountEmail) {
    const cleanEmail = String(accountEmail || '').trim().toLowerCase();
    const fallbackRaw = config && config.email && config.email.staffOtpFallbackEmail
      ? String(config.email.staffOtpFallbackEmail).trim().toLowerCase()
      : '';
    if (isInternalLocalEmail(cleanEmail) && fallbackRaw && !isInternalLocalEmail(fallbackRaw)) {
      return {
        toEmail: fallbackRaw,
        routedToFallback: true,
        accountLabel: cleanEmail,
      };
    }
    return {
      toEmail: cleanEmail,
      routedToFallback: false,
      accountLabel: '',
    };
  }

  function getMaskedOtpEmail(accountEmail) {
    const target = resolveOtpDeliveryTarget(accountEmail);
    return maskEmailAddress(target.toEmail);
  }

  async function sendPasswordChangeOtp(userId, { correlationId = null, nowMs = Date.now() } = {}) {
    const user = await repository.findUserById(userId);
    if (!user) {
      throw new AppError('User not found', { statusCode: 404, code: 'USER_NOT_FOUND', publicMessage: 'Không tìm thấy tài khoản.' });
    }
    if (!isPasswordOtpRequired() || typeof emailAdapter.sendPasswordChangeOtpEmail !== 'function') {
      throw new AppError('Email OTP provider not configured', {
        statusCode: 503,
        code: 'EMAIL_OTP_UNAVAILABLE',
        publicMessage: 'Dịch vụ gửi email OTP chưa được cấu hình trên môi trường này.',
      });
    }
    if (typeof repository.listAuditLogsFiltered === 'function') {
      const recent = await repository.listAuditLogsFiltered({
        action: PWD_OTP_ISSUED_ACTION,
        entityType: 'USER',
        entityId: userId,
        limit: 1,
      });
      const lastIssuedMs = Number((recent && recent[0] && recent[0].metadata && recent[0].metadata.issuedAtEpochMs) || 0);
      if (lastIssuedMs > 0 && nowMs - lastIssuedMs < PWD_OTP_COOLDOWN_MS) {
        const waitSec = Math.max(1, Math.ceil((PWD_OTP_COOLDOWN_MS - (nowMs - lastIssuedMs)) / 1000));
        throw new AppError('OTP resend cooldown active', {
          statusCode: 429,
          code: 'OTP_COOLDOWN_ACTIVE',
          publicMessage: `Vui lòng chờ ${waitSec} giây trước khi gửi lại mã OTP mới.`,
        });
      }
    }

    const otpCode = String(crypto.randomInt(100000, 1000000));
    const otpHash = hashPasswordChangeOtp(userId, otpCode);
    const otpRef = crypto.randomBytes(6).toString('hex');
    const expiresAtEpochMs = nowMs + PWD_OTP_TTL_MS;
    const deliveryTarget = resolveOtpDeliveryTarget(user.email);

    await repository.appendAuditLog({
      actorUserId: userId,
      actorRole: user.role,
      action: PWD_OTP_ISSUED_ACTION,
      entityType: 'USER',
      entityId: userId,
      correlationId,
      metadata: {
        otpRef,
        otpHash,
        issuedAtEpochMs: nowMs,
        expiresAtEpochMs,
        purpose: 'PASSWORD_CHANGE',
        routedToFallback: deliveryTarget.routedToFallback,
        deliveryEmailMasked: maskEmailAddress(deliveryTarget.toEmail),
      },
    });

    const delivery = await emailAdapter.sendPasswordChangeOtpEmail({
      toEmail: deliveryTarget.toEmail,
      recipientName: user.fullName,
      otpCode,
      expiresMinutes: 5,
      accountLabel: deliveryTarget.accountLabel,
      correlationId,
    });
    if (!delivery || !delivery.delivered) {
      throw new AppError('OTP email delivery failed', {
        statusCode: 502,
        code: 'OTP_EMAIL_SEND_FAILED',
        publicMessage: 'Không thể gửi email OTP lúc này. Vui lòng thử lại sau hoặc kiểm tra cấu hình email.',
      });
    }

    return {
      sent: true,
      maskedEmail: maskEmailAddress(deliveryTarget.toEmail),
      routedToFallback: deliveryTarget.routedToFallback,
      expiresMinutes: 5,
      cooldownSeconds: 60,
    };
  }

  async function verifyAndConsumeOtpIfRequired(user, otpCodeRaw, { correlationId = null, nowMs = Date.now() } = {}) {
    const cleanOtp = String(otpCodeRaw || '').trim();
    const required = isPasswordOtpRequired();
    if (!required && !cleanOtp) {
      return { verified: false, otpRef: null };
    }
    if (!/^\d{6}$/.test(cleanOtp)) {
      throw new AppError('Invalid OTP format', {
        statusCode: 400,
        code: 'OTP_REQUIRED',
        publicMessage: 'Vui lòng nhập mã OTP gồm đúng 6 chữ số đã gửi về email.',
      });
    }
    if (typeof repository.listAuditLogsFiltered !== 'function') {
      throw new AppError('OTP audit store unavailable', {
        statusCode: 503,
        code: 'OTP_STORE_UNAVAILABLE',
        publicMessage: 'Hệ thống xác thực OTP tạm thời không khả dụng.',
      });
    }
    const [issuedLogs, usedLogs, failedLogs] = await Promise.all([
      repository.listAuditLogsFiltered({ action: PWD_OTP_ISSUED_ACTION, entityType: 'USER', entityId: user.id, limit: 5 }),
      repository.listAuditLogsFiltered({ action: PWD_OTP_USED_ACTION, entityType: 'USER', entityId: user.id, limit: 10 }),
      repository.listAuditLogsFiltered({ action: PWD_OTP_FAILED_ACTION, entityType: 'USER', entityId: user.id, limit: 20 }),
    ]);
    const latestIssued = Array.isArray(issuedLogs) && issuedLogs[0] ? issuedLogs[0] : null;
    const meta = (latestIssued && latestIssued.metadata) || {};
    if (!latestIssued || !meta.otpHash || !meta.otpRef) {
      throw new AppError('No active OTP found', {
        statusCode: 400,
        code: 'OTP_NOT_FOUND',
        publicMessage: 'Bạn chưa yêu cầu mã OTP. Vui lòng nhấn "Gửi mã OTP" trước.',
      });
    }
    const alreadyUsed = (usedLogs || []).some((lg) => lg && lg.metadata && lg.metadata.otpRef === meta.otpRef);
    if (alreadyUsed) {
      throw new AppError('OTP already consumed', {
        statusCode: 400,
        code: 'OTP_ALREADY_USED',
        publicMessage: 'Mã OTP này đã được sử dụng. Vui lòng gửi mã OTP mới.',
      });
    }
    if (nowMs > Number(meta.expiresAtEpochMs || 0)) {
      throw new AppError('OTP expired', {
        statusCode: 400,
        code: 'OTP_EXPIRED',
        publicMessage: 'Mã OTP đã hết hạn (quá 5 phút). Vui lòng gửi mã OTP mới.',
      });
    }
    const failCount = (failedLogs || []).filter((lg) => lg && lg.metadata && lg.metadata.otpRef === meta.otpRef).length;
    if (failCount >= PWD_OTP_MAX_ATTEMPTS) {
      throw new AppError('OTP locked due to too many failed attempts', {
        statusCode: 429,
        code: 'OTP_LOCKED',
        publicMessage: 'Bạn đã nhập sai OTP quá 5 lần. Vui lòng gửi mã OTP mới.',
      });
    }

    const candidateHash = hashPasswordChangeOtp(user.id, cleanOtp);
    if (!constantTimeHexMatch(candidateHash, String(meta.otpHash))) {
      await repository.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.role,
        action: PWD_OTP_FAILED_ACTION,
        entityType: 'USER',
        entityId: user.id,
        correlationId,
        metadata: { otpRef: meta.otpRef, attempt: failCount + 1 },
      });
      throw new AppError('OTP mismatch', {
        statusCode: 400,
        code: 'OTP_INVALID',
        publicMessage: `Mã OTP không chính xác (còn ${Math.max(0, PWD_OTP_MAX_ATTEMPTS - failCount - 1)} lần thử).`,
      });
    }

    return { verified: true, otpRef: meta.otpRef };
  }

  async function changePassword(userId, input, { correlationId = null, nowMs = Date.now() } = {}) {
    const user = await repository.findUserById(userId);
    if (!user) {
      throw new AppError('User not found', { statusCode: 404, code: 'USER_NOT_FOUND', publicMessage: 'Không tìm thấy tài khoản.' });
    }

    const isInitialOAuthSet = await needsInitialPassword(userId);
    if (isInitialOAuthSet) {
      const parsedInit = initialPasswordSchema.safeParse(input);
      if (!parsedInit.success) {
        throw new AppError('Invalid initial password payload', {
          statusCode: 400,
          code: 'INVALID_PASSWORD_CHANGE',
          publicMessage: 'Vui lòng nhập mật khẩu mới (tối thiểu 8 ký tự) và nhập lại lần 2.',
        });
      }
      if (parsedInit.data.newPassword !== parsedInit.data.confirmPassword) {
        throw new AppError('Password confirmation mismatch', {
          statusCode: 400,
          code: 'PASSWORD_CONFIRM_MISMATCH',
          publicMessage: 'Mật khẩu nhập lại không khớp với mật khẩu mới.',
        });
      }
      const otpCheck = await verifyAndConsumeOtpIfRequired(user, parsedInit.data.otpCode, { correlationId, nowMs });
      const nextHash = hashPassword(parsedInit.data.newPassword);
      return repository.withTransaction(async (tx) => {
        await tx.updateUser(userId, {
          passwordHash: nextHash,
          failedLoginAttempts: 0,
          lockedUntil: null,
        });
        if (otpCheck.verified && otpCheck.otpRef) {
          await tx.appendAuditLog({
            actorUserId: userId,
            actorRole: user.role,
            action: PWD_OTP_USED_ACTION,
            entityType: 'USER',
            entityId: userId,
            correlationId,
            metadata: { otpRef: otpCheck.otpRef, purpose: 'PASSWORD_CHANGE' },
          });
        }
        await tx.appendAuditLog({
          actorUserId: userId,
          actorRole: user.role,
          action: OAUTH_PASSWORD_SET_ACTION,
          entityType: 'USER',
          entityId: userId,
          correlationId,
          metadata: { source: 'google_oauth_account_setup', otpVerified: otpCheck.verified },
        });
        return { changed: true, mode: 'INITIAL_SET', otpVerified: otpCheck.verified };
      });
    }

    const parsed = passwordChangeSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('Invalid password change payload', {
        statusCode: 400,
        code: 'INVALID_PASSWORD_CHANGE',
        publicMessage: 'Vui lòng nhập mật khẩu hiện tại, mật khẩu mới (tối thiểu 8 ký tự) và nhập lại lần 2.',
      });
    }
    if (parsed.data.newPassword !== parsed.data.confirmPassword) {
      throw new AppError('Password confirmation mismatch', {
        statusCode: 400,
        code: 'PASSWORD_CONFIRM_MISMATCH',
        publicMessage: 'Mật khẩu nhập lại không khớp với mật khẩu mới.',
      });
    }
    if (parsed.data.newPassword === parsed.data.currentPassword) {
      throw new AppError('New password matches current password', {
        statusCode: 400,
        code: 'PASSWORD_SAME_AS_CURRENT',
        publicMessage: 'Mật khẩu mới phải khác mật khẩu hiện tại.',
      });
    }

    if (!verifyPassword(parsed.data.currentPassword, user.passwordHash)) {
      throw new AppError('Current password mismatch', {
        statusCode: 400,
        code: 'CURRENT_PASSWORD_INVALID',
        publicMessage: 'Mật khẩu hiện tại không đúng.',
      });
    }

    const otpCheck = await verifyAndConsumeOtpIfRequired(user, parsed.data.otpCode, { correlationId, nowMs });

    const nextHash = hashPassword(parsed.data.newPassword);
    return repository.withTransaction(async (tx) => {
      await tx.updateUser(userId, { passwordHash: nextHash });
      if (otpCheck.verified && otpCheck.otpRef) {
        await tx.appendAuditLog({
          actorUserId: userId,
          actorRole: user.role,
          action: PWD_OTP_USED_ACTION,
          entityType: 'USER',
          entityId: userId,
          correlationId,
          metadata: { otpRef: otpCheck.otpRef, purpose: 'PASSWORD_CHANGE' },
        });
      }
      await tx.appendAuditLog({
        actorUserId: userId,
        actorRole: user.role,
        action: 'PASSWORD_CHANGED',
        entityType: 'USER',
        entityId: userId,
        correlationId,
        metadata: { otpVerified: otpCheck.verified },
      });
      return { changed: true, mode: 'CHANGED', otpVerified: otpCheck.verified };
    });
  }

  /**
   * Law 91/2025/QH15 Data Subject Access Request (DSAR) export — strictly excludes secrets/hashes/session tokens.
   */
  async function getDefaultAddress(userId) {
    if (!userId || typeof repository.listAuditLogsFiltered !== 'function') return null;
    const rows = await repository.listAuditLogsFiltered({
      action: SAVED_ADDRESS_ACTION,
      entityType: 'USER',
      entityId: userId,
      limit: 1,
    });
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const meta = (rows[0] && rows[0].metadata) || {};
    if (!meta.province || !meta.street) return null;
    const fullLine = [meta.street, meta.ward, meta.district].filter(Boolean).join(', ');
    return {
      province: String(meta.province),
      district: String(meta.district || ''),
      ward: String(meta.ward || ''),
      street: String(meta.street),
      fullLine,
      fullAddress: [fullLine, String(meta.province)].filter(Boolean).join(', '),
      note: String(meta.note || ''),
      updatedAt: rows[0].createdAt || null,
    };
  }

  async function saveDefaultAddress(userId, input, { correlationId = null } = {}) {
    const parsed = savedAddressSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('Invalid default delivery address', {
        statusCode: 400,
        code: 'INVALID_ADDRESS_INPUT',
        publicMessage: 'Vui lòng nhập Tỉnh/Thành phố và Số nhà/Tên đường hợp lệ (tối thiểu 3 ký tự).',
      });
    }
    const user = await repository.findUserById(userId);
    if (!user) {
      throw new AppError('User not found', { statusCode: 404, code: 'USER_NOT_FOUND', publicMessage: 'Không tìm thấy tài khoản.' });
    }
    const fullLine = [parsed.data.street, parsed.data.ward, parsed.data.district].filter(Boolean).join(', ');
    const record = {
      province: parsed.data.province,
      district: parsed.data.district,
      ward: parsed.data.ward,
      street: parsed.data.street,
      note: parsed.data.note,
    };
    await repository.appendAuditLog({
      actorUserId: userId,
      actorRole: user.role,
      action: SAVED_ADDRESS_ACTION,
      entityType: 'USER',
      entityId: userId,
      correlationId,
      metadata: record,
    });
    return {
      ...record,
      fullLine,
      fullAddress: [fullLine, record.province].filter(Boolean).join(', '),
      updatedAt: formatUtcPlus7Iso(new Date()),
    };
  }

  async function exportPersonalData(userId, { correlationId = null } = {}) {
    const [user, consentLogs, orders, roomDrafts, uploadedRooms, defaultAddress] = await Promise.all([
      repository.findUserById(userId),
      repository.listConsentLogsByUser(userId),
      repository.listOrdersByUser(userId),
      repository.listRoomDraftsByUser(userId),
      typeof repository.listUploadedRoomsByUser === 'function'
        ? repository.listUploadedRoomsByUser(userId)
        : Promise.resolve([]),
      getDefaultAddress(userId),
    ]);
    if (!user) {
      throw new AppError('User not found', { statusCode: 404, code: 'USER_NOT_FOUND', publicMessage: 'Không tìm thấy tài khoản.' });
    }

    await repository.appendAuditLog({
      actorUserId: userId,
      actorRole: user.role,
      action: 'USER_PRIVACY_DATA_EXPORTED',
      entityType: 'USER',
      entityId: userId,
      correlationId,
      metadata: { noticeVersion: PRIVACY_NOTICE_VERSION },
    });

    return {
      exportedAt: formatUtcPlus7Iso(new Date()),
      legalFrameworkRef: 'LAW-91-2025-QH15 (Formal Legal Signoff Pending)',
      profile: toPublicUser(user),
      defaultAddress,
      consentHistory: consentLogs,
      ordersSummary: orders.map((b) => ({
        orderCode: b.order.orderCode,
        status: b.order.status,
        paymentMethod: b.order.paymentMethod,
        finalAmountVnd: b.order.finalAmountVnd,
        createdAt: b.order.createdAt,
      })),
      roomDrafts: roomDrafts.map((d) => ({
        id: d.id,
        name: d.name,
        roomPresetId: d.roomPresetId,
        roomWidthCm: d.roomWidthCm,
        updatedAt: d.updatedAt,
      })),
      uploadedRooms: (uploadedRooms || []).map((r) => ({
        id: r.id,
        detectedMime: r.detectedMime,
        byteLength: r.byteLength,
        expiresAt: r.expiresAt,
        createdAt: r.createdAt,
      })),
    };
  }

  /**
   * Law 91/2025/QH15 Consent Withdrawal ledger recording (immutable financial/order records remain retained per ADR-LOCK-05).
   */
  async function withdrawPrivacyConsent(userId, { reason = '', correlationId = null } = {}) {
    const user = await repository.findUserById(userId);
    if (!user) {
      throw new AppError('User not found', { statusCode: 404, code: 'USER_NOT_FOUND', publicMessage: 'Không tìm thấy tài khoản.' });
    }
    const cleanReason = String(reason || 'USER_REQUESTED_WITHDRAWAL').trim().slice(0, 200);
    return repository.withTransaction(async (tx) => {
      const log = await tx.appendConsentLog({
        userId,
        noticeVersion: PRIVACY_NOTICE_VERSION,
        action: 'WITHDRAWN',
        correlationId,
      });
      await tx.appendAuditLog({
        actorUserId: userId,
        actorRole: user.role,
        action: 'USER_CONSENT_WITHDRAWN',
        entityType: 'USER',
        entityId: userId,
        correlationId,
        metadata: { noticeVersion: PRIVACY_NOTICE_VERSION, reason: cleanReason },
      });
      return {
        withdrawn: true,
        consentLog: log,
        retentionNotice: 'Immutable financial/order records are retained per accounting law (ADR-LOCK-05).',
      };
    });
  }

  async function revokeOtherSessions(userId, { exceptSessionId = null } = {}) {
    if (typeof repository.revokeUserSessions !== 'function') {
      return { revokedCount: 0 };
    }
    return repository.revokeUserSessions(userId, { exceptSessionId });
  }

  /**
   * Zero-DDL password reset request:
   * - Strictly anti-enumeration (same public response whether email exists or not).
   * - Stores ONLY SHA-256 hash + TTL inside immutable `audit_logs` (zero raw token persisted).
   */
  async function requestPasswordReset(input, { baseUrl = null, correlationId = null, nowMs = Date.now() } = {}) {
    const parsed = forgotPasswordSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('Invalid email for password reset', {
        statusCode: 400,
        code: 'INVALID_EMAIL',
        publicMessage: 'Vui lòng nhập địa chỉ email hợp lệ.',
      });
    }

    const genericResponse = {
      accepted: true,
      emailConfigured: Boolean(emailAdapter && emailAdapter.isConfigured()),
      message: 'Nếu email tồn tại trong hệ thống, hướng dẫn đặt lại mật khẩu (hiệu lực 15 phút) sẽ được gửi đến hộp thư của bạn.',
    };

    const user = await repository.findUserByEmail(parsed.data.email);
    if (!user) {
      return genericResponse;
    }

    const randomPart = crypto.randomBytes(32).toString('hex');
    const rawToken = `${user.id}.${randomPart}`;
    const tokenHash = hashPasswordResetToken(rawToken);
    const expiresAtEpochMs = nowMs + PASSWORD_RESET_TTL_MS;
    const deliveryTarget = resolveOtpDeliveryTarget(user.email);

    await repository.appendAuditLog({
      actorUserId: user.id,
      actorRole: user.role,
      action: RESET_ISSUED_ACTION,
      entityType: 'USER',
      entityId: user.id,
      correlationId,
      metadata: {
        tokenHash,
        expiresAtEpochMs,
        issuedAtIso: formatUtcPlus7Iso(new Date(nowMs)),
        routedToFallback: deliveryTarget.routedToFallback,
        deliveryEmailMasked: maskEmailAddress(deliveryTarget.toEmail),
      },
    });

    const effectiveBase =
      (baseUrl && String(baseUrl).replace(/\/+$/, '')) ||
      (config && config.server && config.server.appBaseUrl) ||
      'http://127.0.0.1:3100';
    const resetUrl = `${effectiveBase}/dat-lai-mat-khau?token=${encodeURIComponent(rawToken)}`;

    if (emailAdapter && typeof emailAdapter.sendPasswordResetEmail === 'function') {
      await emailAdapter.sendPasswordResetEmail({
        toEmail: deliveryTarget.toEmail,
        recipientName: user.fullName,
        resetUrl,
        expiresMinutes: 15,
        accountLabel: deliveryTarget.accountLabel,
        correlationId,
      });
    } else if (logger) {
      logger.info('password_reset_token_issued_no_mailer', { correlationId, userId: user.id });
    }

    return genericResponse;
  }

  /**
   * Consumes a single-use SHA-256-hashed password reset token inside advisory lock + DB transaction,
   * updates bcryptjs password hash, clears account lockout, and revokes all active sessions.
   */
  async function resetPasswordWithToken(input, { correlationId = null, nowMs = Date.now() } = {}) {
    const parsed = resetPasswordSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('Invalid reset password payload', {
        statusCode: 400,
        code: 'INVALID_RESET_PAYLOAD',
        publicMessage: 'Liên kết đặt lại không hợp lệ hoặc mật khẩu mới ngắn hơn 8 ký tự.',
      });
    }

    const dotIdx = parsed.data.token.indexOf('.');
    if (dotIdx <= 0 || dotIdx >= parsed.data.token.length - 10) {
      throw new AppError('Malformed reset token', {
        statusCode: 400,
        code: 'RESET_TOKEN_INVALID',
        publicMessage: 'Liên kết đặt lại mật khẩu không hợp lệ hoặc đã hết hạn.',
      });
    }
    const userId = parsed.data.token.slice(0, dotIdx);
    const providedHash = hashPasswordResetToken(parsed.data.token);

    const runConsume = async () => {
      if (typeof repository.listAuditLogsFiltered !== 'function') {
        throw new AppError('Reset store unavailable', {
          statusCode: 503,
          code: 'RESET_STORE_UNAVAILABLE',
          publicMessage: 'Hệ thống đặt lại mật khẩu tạm thời không khả dụng.',
        });
      }
      const user = await repository.findUserById(userId);
      if (!user) {
        throw new AppError('Invalid reset token', {
          statusCode: 400,
          code: 'RESET_TOKEN_INVALID',
          publicMessage: 'Liên kết đặt lại mật khẩu không hợp lệ hoặc đã hết hạn.',
        });
      }

      const [issuedLogs, usedLogs] = await Promise.all([
        repository.listAuditLogsFiltered({
          action: RESET_ISSUED_ACTION,
          entityType: 'USER',
          entityId: userId,
          limit: 10,
        }),
        repository.listAuditLogsFiltered({
          action: RESET_USED_ACTION,
          entityType: 'USER',
          entityId: userId,
          limit: 20,
        }),
      ]);

      // Only the most recently issued token for this user is valid (supersedes older tokens).
      const latestIssued = Array.isArray(issuedLogs) && issuedLogs[0] ? issuedLogs[0] : null;
      const latestMeta = (latestIssued && latestIssued.metadata) || {};
      const expectedHash = latestMeta.tokenHash || '';
      const expiresAtEpochMs = Number(latestMeta.expiresAtEpochMs) || 0;

      if (!latestIssued || !constantTimeHexMatch(providedHash, expectedHash)) {
        throw new AppError('Reset token mismatch', {
          statusCode: 400,
          code: 'RESET_TOKEN_INVALID',
          publicMessage: 'Liên kết đặt lại mật khẩu không hợp lệ hoặc đã bị thay thế bởi yêu cầu mới.',
        });
      }
      if (nowMs > expiresAtEpochMs) {
        throw new AppError('Reset token expired', {
          statusCode: 400,
          code: 'RESET_TOKEN_EXPIRED',
          publicMessage: 'Liên kết đặt lại mật khẩu đã hết hạn (quá 15 phút). Vui lòng yêu cầu lại.',
        });
      }
      const alreadyUsed = (usedLogs || []).some(
        (lg) => lg && lg.metadata && constantTimeHexMatch(providedHash, lg.metadata.tokenHash || '')
      );
      if (alreadyUsed) {
        throw new AppError('Reset token already used', {
          statusCode: 400,
          code: 'RESET_TOKEN_USED',
          publicMessage: 'Liên kết đặt lại mật khẩu đã được sử dụng.',
        });
      }

      const nextHash = hashPassword(parsed.data.newPassword);
      return repository.withTransaction(async (tx) => {
        await tx.updateUser(userId, {
          passwordHash: nextHash,
          failedLoginAttempts: 0,
          lockedUntil: null,
        });
        await tx.appendAuditLog({
          actorUserId: userId,
          actorRole: user.role,
          action: RESET_USED_ACTION,
          entityType: 'USER',
          entityId: userId,
          correlationId,
          metadata: {
            tokenHash: providedHash,
            consumedAtIso: formatUtcPlus7Iso(new Date(nowMs)),
          },
        });
        if (typeof tx.revokeUserSessions === 'function') {
          await tx.revokeUserSessions(userId);
        }
        return { reset: true };
      });
    };

    const lockKey = `pwd_reset_${crypto.createHash('sha256').update(userId).digest('hex').slice(0, 16)}`;
    if (typeof repository.withWorkerAdvisoryLock === 'function') {
      const locked = await repository.withWorkerAdvisoryLock(lockKey, runConsume);
      if (!locked.acquired) {
        throw new AppError('Concurrent password reset in progress', {
          statusCode: 409,
          code: 'RESET_IN_PROGRESS',
          publicMessage: 'Yêu cầu đặt lại mật khẩu đang được xử lý. Vui lòng thử lại sau giây lát.',
        });
      }
      return locked.result;
    }
    return runConsume();
  }

  /**
   * Google OAuth 2.0 Sign-In account resolver (Zero-DDL):
   * - Requires strictly verified email (`emailVerified === true`).
   * - Refuses ADMIN account login via Google OAuth to preserve strict admin authentication separation.
   * - Provisions new CUSTOMER accounts with an unusable CSPRNG password hash + Law 91 consent log.
   */
  async function authenticateOrRegisterGoogleUser(verifiedProfile, { correlationId = null } = {}) {
    if (!verifiedProfile || verifiedProfile.emailVerified !== true || !verifiedProfile.email) {
      throw new AppError('Google profile missing verified email', {
        statusCode: 401,
        code: 'GOOGLE_EMAIL_NOT_VERIFIED',
        publicMessage: 'Tài khoản Google chưa xác minh địa chỉ email.',
      });
    }

    const email = String(verifiedProfile.email).trim().toLowerCase();
    const existing = await repository.findUserByEmail(email);
    if (existing) {
      if (existing.role === 'ADMIN') {
        throw new AppError('Admin login via Google OAuth is forbidden', {
          statusCode: 403,
          code: 'GOOGLE_OAUTH_ADMIN_FORBIDDEN',
          publicMessage: 'Tài khoản Quản trị viên không được phép đăng nhập qua Google OAuth.',
        });
      }
      if (existing.lockedUntil && new Date(existing.lockedUntil).getTime() > Date.now()) {
        throw new AppError('Account temporarily locked', {
          statusCode: 423,
          code: 'ACCOUNT_LOCKED',
          publicMessage: 'Tài khoản đang tạm khóa.',
        });
      }
      await repository.appendAuditLog({
        actorUserId: existing.id,
        actorRole: existing.role,
        action: 'USER_LOGIN_GOOGLE',
        entityType: 'USER',
        entityId: existing.id,
        correlationId,
        metadata: { provider: 'google_oidc' },
      });
      return toPublicUser(existing);
    }

    const unusablePasswordHash = hashPassword(crypto.randomBytes(48).toString('base64url'));
    const now = formatUtcPlus7Iso(new Date());
    const fullName = String(verifiedProfile.fullName || email.split('@')[0]).trim().slice(0, 120);

    return repository.withTransaction(async (tx) => {
      const user = await tx.createUser({
        email,
        passwordHash: unusablePasswordHash,
        fullName,
        phone: null,
        role: 'CUSTOMER',
        privacyNoticeAcknowledgedAt: now,
      });
      await tx.appendConsentLog({
        userId: user.id,
        noticeVersion: PRIVACY_NOTICE_VERSION,
        action: 'ACCEPTED',
        correlationId,
      });
      await tx.appendAuditLog({
        actorUserId: user.id,
        actorRole: user.role,
        action: 'USER_REGISTERED_GOOGLE',
        entityType: 'USER',
        entityId: user.id,
        correlationId,
        metadata: { provider: 'google_oidc', noticeVersion: PRIVACY_NOTICE_VERSION },
      });
      return toPublicUser(user);
    });
  }

  return Object.freeze({
    PRIVACY_NOTICE_VERSION,
    register,
    authenticate,
    updateProfile,
    needsInitialPassword,
    isPasswordOtpRequired,
    resolveOtpDeliveryTarget,
    getMaskedOtpEmail,
    sendPasswordChangeOtp,
    changePassword,
    maskEmailAddress,
    revokeOtherSessions,
    requestPasswordReset,
    resetPasswordWithToken,
    authenticateOrRegisterGoogleUser,
    getDefaultAddress,
    saveDefaultAddress,
    exportPersonalData,
    withdrawPrivacyConsent,
  });
}

module.exports = Object.freeze({
  createAuthService,
});
