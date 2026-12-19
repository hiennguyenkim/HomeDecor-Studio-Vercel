'use strict';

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
});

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

function createAuthService({ repository, logger }) {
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

  async function changePassword(userId, input, { correlationId = null } = {}) {
    const parsed = passwordChangeSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('Invalid password change payload', {
        statusCode: 400,
        code: 'INVALID_PASSWORD_CHANGE',
        publicMessage: 'Mật khẩu mới phải từ 8 ký tự trở lên.',
      });
    }

    const user = await repository.findUserById(userId);
    if (!user) {
      throw new AppError('User not found', { statusCode: 404, code: 'USER_NOT_FOUND', publicMessage: 'Không tìm thấy tài khoản.' });
    }
    if (!verifyPassword(parsed.data.currentPassword, user.passwordHash)) {
      throw new AppError('Current password mismatch', {
        statusCode: 400,
        code: 'CURRENT_PASSWORD_INVALID',
        publicMessage: 'Mật khẩu hiện tại không đúng.',
      });
    }

    const nextHash = hashPassword(parsed.data.newPassword);
    await repository.updateUser(userId, { passwordHash: nextHash });
    await repository.appendAuditLog({
      actorUserId: userId,
      actorRole: user.role,
      action: 'PASSWORD_CHANGED',
      entityType: 'USER',
      entityId: userId,
      correlationId,
      metadata: {},
    });
    return { changed: true };
  }

  /**
   * Law 91/2025/QH15 Data Subject Access Request (DSAR) export — strictly excludes secrets/hashes/session tokens.
   */
  async function exportPersonalData(userId, { correlationId = null } = {}) {
    const [user, consentLogs, orders, roomDrafts, uploadedRooms] = await Promise.all([
      repository.findUserById(userId),
      repository.listConsentLogsByUser(userId),
      repository.listOrdersByUser(userId),
      repository.listRoomDraftsByUser(userId),
      typeof repository.listUploadedRoomsByUser === 'function'
        ? repository.listUploadedRoomsByUser(userId)
        : Promise.resolve([]),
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

  return Object.freeze({
    PRIVACY_NOTICE_VERSION,
    register,
    authenticate,
    updateProfile,
    changePassword,
    revokeOtherSessions,
    exportPersonalData,
    withdrawPrivacyConsent,
  });
}

module.exports = Object.freeze({
  createAuthService,
});
