'use strict';

const DEFAULT_EMAIL_TIMEOUT_MS = 8000;

/**
 * Zero-dependency transactional email delivery adapter for password-reset emails.
 * Supported providers:
 *   - 'disabled'    : default fail-safe; never pretends an email was sent.
 *   - 'resend'      : HTTPS call to Resend API (`https://api.resend.com/emails`).
 *   - 'webhook'     : HTTPS POST to an explicit relay endpoint with Bearer token.
 *   - 'memory_sink' : strictly for automated tests / non-production local inspection (blocked in production).
 */
function createEmailDeliveryAdapter({
  provider = 'disabled',
  fromAddress = '',
  resendApiKey = '',
  webhookUrl = '',
  webhookToken = '',
  nodeEnv = 'development',
  fetchImpl = global.fetch,
  timeoutMs = DEFAULT_EMAIL_TIMEOUT_MS,
  logger = null,
} = {}) {
  const normalizedProvider = String(provider || 'disabled').trim().toLowerCase();
  const sinkMessages = [];

  if (normalizedProvider === 'memory_sink' && String(nodeEnv || '').toLowerCase() === 'production') {
    throw Object.assign(new Error('EMAIL_PROVIDER=memory_sink is forbidden in production'), {
      code: 'EMAIL_MEMORY_SINK_FORBIDDEN_IN_PROD',
    });
  }

  function isConfigured() {
    if (normalizedProvider === 'resend') {
      return Boolean(resendApiKey && fromAddress);
    }
    if (normalizedProvider === 'webhook') {
      return Boolean(webhookUrl && fromAddress);
    }
    if (normalizedProvider === 'memory_sink') {
      return true;
    }
    return false;
  }

  async function sendPasswordResetEmail({ toEmail, recipientName, resetUrl, expiresMinutes = 15, accountLabel = '', correlationId = null }) {
    const cleanTo = String(toEmail || '').trim().toLowerCase();
    const cleanAccountLabel = String(accountLabel || '').trim().slice(0, 120);
    const subject = cleanAccountLabel
      ? `[Tài khoản nội bộ: ${cleanAccountLabel}] Đặt lại mật khẩu — HomeDecor Studio`
      : 'Đặt lại mật khẩu — HomeDecor Studio';
    const safeName = String(recipientName || 'bạn').trim().slice(0, 80);
    const text = [
      `Xin chào ${safeName},`,
      '',
      ...(cleanAccountLabel
        ? [`Tài khoản nội bộ yêu cầu: ${safeName} (${cleanAccountLabel})`, '']
        : []),
      'Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản HomeDecor Studio của bạn.',
      `Vui lòng truy cập liên kết sau trong vòng ${expiresMinutes} phút (chỉ sử dụng được 1 lần):`,
      resetUrl,
      '',
      'Nếu bạn không thực hiện yêu cầu này, hãy bỏ qua email này.',
    ].join('\n');

    if (normalizedProvider === 'disabled' || !isConfigured()) {
      if (logger) {
        logger.info('password_reset_email_skipped_unconfigured', {
          correlationId,
          provider: normalizedProvider,
        });
      }
      return { delivered: false, skipped: true, reason: 'EMAIL_PROVIDER_NOT_CONFIGURED', provider: normalizedProvider };
    }

    if (normalizedProvider === 'memory_sink') {
      sinkMessages.push({
        type: 'PASSWORD_RESET',
        toEmail: cleanTo,
        accountLabel: cleanAccountLabel || null,
        subject,
        resetUrl,
        expiresMinutes,
        text,
        createdAt: new Date().toISOString(),
      });
      if (sinkMessages.length > 50) sinkMessages.shift();
      return { delivered: true, skipped: false, provider: 'memory_sink', messageId: `mem-${sinkMessages.length}` };
    }

    if (typeof fetchImpl !== 'function') {
      return { delivered: false, skipped: false, reason: 'FETCH_UNAVAILABLE', provider: normalizedProvider };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      if (normalizedProvider === 'resend') {
        const res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${resendApiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            from: fromAddress,
            to: [cleanTo],
            subject,
            text,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          if (logger) {
            logger.warn('password_reset_email_provider_failed', {
              correlationId,
              provider: 'resend',
              httpStatus: res.status,
            });
          }
          return { delivered: false, skipped: false, reason: `HTTP_${res.status}`, provider: 'resend' };
        }
        const json = await res.json().catch(() => ({}));
        return { delivered: true, skipped: false, provider: 'resend', messageId: json.id || null };
      }

      if (normalizedProvider === 'webhook') {
        const headers = { 'content-type': 'application/json' };
        if (webhookToken) headers.authorization = `Bearer ${webhookToken}`;
        const res = await fetchImpl(webhookUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            type: 'PASSWORD_RESET',
            from: fromAddress,
            to: cleanTo,
            subject,
            text,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          if (logger) {
            logger.warn('password_reset_email_provider_failed', {
              correlationId,
              provider: 'webhook',
              httpStatus: res.status,
            });
          }
          return { delivered: false, skipped: false, reason: `HTTP_${res.status}`, provider: 'webhook' };
        }
        return { delivered: true, skipped: false, provider: 'webhook', messageId: null };
      }

      return { delivered: false, skipped: true, reason: 'UNKNOWN_EMAIL_PROVIDER', provider: normalizedProvider };
    } catch (err) {
      if (logger) {
        logger.warn('password_reset_email_error', {
          correlationId,
          provider: normalizedProvider,
          errorCode: (err && err.code) || 'EMAIL_SEND_ERROR',
        });
      }
      return { delivered: false, skipped: false, reason: 'EMAIL_NETWORK_ERROR', provider: normalizedProvider };
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendPasswordChangeOtpEmail({ toEmail, recipientName, otpCode, expiresMinutes = 5, accountLabel = '', correlationId = null }) {
    const cleanTo = String(toEmail || '').trim().toLowerCase();
    const cleanAccountLabel = String(accountLabel || '').trim().slice(0, 120);
    const subject = cleanAccountLabel
      ? `[Tài khoản nội bộ: ${cleanAccountLabel}] Mã OTP xác nhận đổi mật khẩu — HomeDecor Studio`
      : 'Mã OTP xác nhận đổi mật khẩu — HomeDecor Studio';
    const safeName = String(recipientName || 'bạn').trim().slice(0, 80);
    const text = [
      `Xin chào ${safeName},`,
      '',
      ...(cleanAccountLabel
        ? [`Tài khoản nội bộ yêu cầu: ${safeName} (${cleanAccountLabel})`, '']
        : []),
      `Mã OTP xác nhận đổi mật khẩu tài khoản HomeDecor Studio của bạn là: ${otpCode}`,
      `Mã có hiệu lực trong vòng ${expiresMinutes} phút và chỉ sử dụng được 1 lần.`,
      '',
      'Tuyệt đối không chia sẻ mã này cho bất kỳ ai.',
      'Nếu bạn không thực hiện yêu cầu này, hãy đổi mật khẩu ngay hoặc bỏ qua email.',
    ].join('\n');

    if (normalizedProvider === 'disabled' || !isConfigured()) {
      if (logger) {
        logger.info('password_change_otp_email_skipped_unconfigured', {
          correlationId,
          provider: normalizedProvider,
        });
      }
      return { delivered: false, skipped: true, reason: 'EMAIL_PROVIDER_NOT_CONFIGURED', provider: normalizedProvider };
    }

    if (normalizedProvider === 'memory_sink') {
      sinkMessages.push({
        type: 'PASSWORD_CHANGE_OTP',
        toEmail: cleanTo,
        accountLabel: cleanAccountLabel || null,
        subject,
        otpCode,
        expiresMinutes,
        text,
        createdAt: new Date().toISOString(),
      });
      if (sinkMessages.length > 50) sinkMessages.shift();
      return { delivered: true, skipped: false, provider: 'memory_sink', messageId: `mem-otp-${sinkMessages.length}` };
    }

    if (typeof fetchImpl !== 'function') {
      return { delivered: false, skipped: false, reason: 'FETCH_UNAVAILABLE', provider: normalizedProvider };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      if (normalizedProvider === 'resend') {
        const res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${resendApiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            from: fromAddress,
            to: [cleanTo],
            subject,
            text,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          if (logger) {
            logger.warn('password_change_otp_email_failed', {
              correlationId,
              provider: 'resend',
              httpStatus: res.status,
            });
          }
          return { delivered: false, skipped: false, reason: `HTTP_${res.status}`, provider: 'resend' };
        }
        const json = await res.json().catch(() => ({}));
        return { delivered: true, skipped: false, provider: 'resend', messageId: json.id || null };
      }

      if (normalizedProvider === 'webhook') {
        const headers = { 'content-type': 'application/json' };
        if (webhookToken) headers.authorization = `Bearer ${webhookToken}`;
        const res = await fetchImpl(webhookUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            type: 'PASSWORD_CHANGE_OTP',
            from: fromAddress,
            to: cleanTo,
            subject,
            text,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          if (logger) {
            logger.warn('password_change_otp_email_failed', {
              correlationId,
              provider: 'webhook',
              httpStatus: res.status,
            });
          }
          return { delivered: false, skipped: false, reason: `HTTP_${res.status}`, provider: 'webhook' };
        }
        return { delivered: true, skipped: false, provider: 'webhook', messageId: null };
      }

      return { delivered: false, skipped: true, reason: 'UNKNOWN_EMAIL_PROVIDER', provider: normalizedProvider };
    } catch (err) {
      if (logger) {
        logger.warn('password_change_otp_email_error', {
          correlationId,
          provider: normalizedProvider,
          errorCode: (err && err.code) || 'EMAIL_SEND_ERROR',
        });
      }
      return { delivered: false, skipped: false, reason: 'EMAIL_NETWORK_ERROR', provider: normalizedProvider };
    } finally {
      clearTimeout(timer);
    }
  }

  function getMemorySinkMessages() {
    return sinkMessages.map((m) => ({ ...m }));
  }

  return Object.freeze({
    provider: normalizedProvider,
    isConfigured,
    sendPasswordResetEmail,
    sendPasswordChangeOtpEmail,
    getMemorySinkMessages,
  });
}

module.exports = Object.freeze({
  createEmailDeliveryAdapter,
});
