'use strict';

const { createGmailReadonlyClient } = require('../infra/gmailOidcAndApiClient');
const { formatUtcPlus7Iso } = require('../config/timezone');

const CHECKPOINT_ACTION = 'GMAIL_SYNC_CHECKPOINT';
const CHECKPOINT_ENTITY_TYPE = 'GMAIL_SYNC';
const CHECKPOINT_ENTITY_ID = 'HISTORY_ID';
const ORDER_REF_REGEX = /\bHDS[0-9]{6}[A-Z2-9]{8}\b/i;

/**
 * Zero-DDL incremental Gmail API sync service using `audit_logs` to persist `lastHistoryId`.
 * Strictly fail-closed / disabled unless:
 *   - FEATURE_BANK_TRANSFER_QR=true
 *   - GMAIL_API_SYNC_ENABLED=true
 *   - GMAIL_OAUTH_CLIENT_ID / CLIENT_SECRET / REFRESH_TOKEN are all configured
 *
 * Data minimization:
 *   - Never logs tokens, email bodies, subjects, or personal senders.
 *   - Processes ONLY messages whose plain text contains an `HDS...` payment reference.
 */
function createGmailSyncService({
  repository,
  paymentGatewayService,
  config,
  logger = null,
  gmailClientFactory = createGmailReadonlyClient,
  maxMessagesPerCycle = 50,
}) {
  const payments = (config && config.payments) || {};
  const features = (config && config.features) || {};
  const enabled = Boolean(
    features.bankTransferQr &&
      payments.gmailApiSyncEnabled &&
      payments.gmailOauthClientId &&
      payments.gmailOauthClientSecret &&
      payments.gmailOauthRefreshToken
  );

  let clientInstance = null;

  function getClient() {
    if (!clientInstance) {
      clientInstance = gmailClientFactory({
        clientId: payments.gmailOauthClientId,
        clientSecret: payments.gmailOauthClientSecret,
        refreshToken: payments.gmailOauthRefreshToken,
      });
    }
    return clientInstance;
  }

  async function readLastHistoryId() {
    if (!repository || typeof repository.listAuditLogsFiltered !== 'function') return null;
    const rows = await repository.listAuditLogsFiltered({
      action: CHECKPOINT_ACTION,
      entityType: CHECKPOINT_ENTITY_TYPE,
      entityId: CHECKPOINT_ENTITY_ID,
      limit: 1,
    });
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const hist = rows[0] && rows[0].metadata && rows[0].metadata.historyId;
    return typeof hist === 'string' && /^[0-9]+$/.test(hist) ? hist : null;
  }

  async function writeCheckpoint({ historyId, processedCount = 0, matchedCount = 0, bootstrap = false, reset = false, correlationId = null }) {
    if (!repository || typeof repository.appendAuditLog !== 'function') return;
    await repository.appendAuditLog({
      actorUserId: null,
      actorRole: 'SYSTEM_WORKER',
      action: CHECKPOINT_ACTION,
      entityType: CHECKPOINT_ENTITY_TYPE,
      entityId: CHECKPOINT_ENTITY_ID,
      correlationId,
      metadata: {
        historyId: String(historyId),
        processedCount: Number(processedCount) || 0,
        matchedCount: Number(matchedCount) || 0,
        bootstrap: Boolean(bootstrap),
        reset: Boolean(reset),
        parserId: payments.bankEmailParserId || 'generic_vn_bank@v1',
        updatedAt: formatUtcPlus7Iso(new Date()),
      },
    });
  }

  async function syncOnce({ correlationId = null, nowMs = Date.now() } = {}) {
    if (!enabled) {
      return { skippedDisabled: true, processedCount: 0, matchedCount: 0 };
    }

    const client = getClient();
    const startHistoryId = await readLastHistoryId();

    if (!startHistoryId) {
      const profile = await client.getProfile();
      await writeCheckpoint({
        historyId: profile.historyId,
        processedCount: 0,
        matchedCount: 0,
        bootstrap: true,
        correlationId,
      });
      if (logger) {
        logger.info('gmail_sync_checkpoint_bootstrapped', {
          correlationId,
          historyId: profile.historyId,
        });
      }
      return {
        skippedDisabled: false,
        bootstrapped: true,
        historyId: profile.historyId,
        processedCount: 0,
        matchedCount: 0,
      };
    }

    let history;
    try {
      history = await client.listHistory({
        startHistoryId,
        maxResults: maxMessagesPerCycle,
      });
    } catch (err) {
      if (err && err.code === 'GMAIL_HISTORY_EXPIRED') {
        const profile = await client.getProfile();
        await writeCheckpoint({
          historyId: profile.historyId,
          processedCount: 0,
          matchedCount: 0,
          reset: true,
          correlationId,
        });
        if (logger) {
          logger.warn('gmail_sync_history_expired_reset', {
            correlationId,
            previousHistoryId: startHistoryId,
            nextHistoryId: profile.historyId,
          });
        }
        return {
          skippedDisabled: false,
          reset: true,
          historyId: profile.historyId,
          processedCount: 0,
          matchedCount: 0,
        };
      }
      throw err;
    }

    const messageIds = Array.isArray(history.messageIds)
      ? history.messageIds.slice(0, Math.max(1, Number(maxMessagesPerCycle) || 50))
      : [];

    let processedCount = 0;
    let matchedCount = 0;
    let ignoredNonOrderCount = 0;
    let failedCount = 0;

    for (const messageId of messageIds) {
      try {
        const message = await client.getMessageBodyText({ messageId });
        const searchable = `${message.minimalText || ''}\n${message.snippet || ''}`;
        if (!ORDER_REF_REGEX.test(searchable)) {
          ignoredNonOrderCount += 1;
          continue;
        }
        processedCount += 1;
        const result = await paymentGatewayService.processGmailNotificationMessage({
          message,
          parserId: payments.bankEmailParserId || 'generic_vn_bank@v1',
          correlationId,
          nowMs,
        });
        if (result && result.outcome === 'APPLIED' && result.newStatus === 'PAID') {
          matchedCount += 1;
        }
      } catch (err) {
        failedCount += 1;
        if (logger) {
          logger.warn('gmail_sync_message_failed', {
            correlationId,
            messageId,
            errorCode: (err && err.code) || 'GMAIL_SYNC_MSG_ERROR',
          });
        }
      }
    }

    if (history.historyId && (history.historyId !== startHistoryId || messageIds.length > 0)) {
      await writeCheckpoint({
        historyId: history.historyId,
        processedCount,
        matchedCount,
        correlationId,
      });
    }

    return {
      skippedDisabled: false,
      bootstrapped: false,
      reset: false,
      historyId: history.historyId,
      candidateCount: messageIds.length,
      ignoredNonOrderCount,
      processedCount,
      matchedCount,
      failedCount,
    };
  }

  return Object.freeze({
    enabled,
    CHECKPOINT_ACTION,
    CHECKPOINT_ENTITY_TYPE,
    CHECKPOINT_ENTITY_ID,
    syncOnce,
  });
}

module.exports = Object.freeze({
  CHECKPOINT_ACTION,
  CHECKPOINT_ENTITY_TYPE,
  CHECKPOINT_ENTITY_ID,
  createGmailSyncService,
});
