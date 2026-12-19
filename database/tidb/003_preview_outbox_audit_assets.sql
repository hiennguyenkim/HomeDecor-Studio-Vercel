-- HomeDecor Studio — Production Release Candidate Migration 003
-- Preview Studio Drafts, Private Uploaded Rooms (ADR-PROD-05 single-principal trigger),
-- Transactional Outbox with CAS Fencing & DEAD_LETTER (RC-03 Option B), Audit Logs, ODG-06 47-Slot Asset Registry.

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;
SET SESSION time_zone = '+07:00';

CREATE TABLE IF NOT EXISTS room_drafts (
  id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NOT NULL,
  name VARCHAR(120) NOT NULL,
  room_preset_id ENUM('LIVING_ROOM', 'BEDROOM', 'STUDIO') NOT NULL,
  room_width_cm INT UNSIGNED NOT NULL,
  draft_json JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_room_drafts_user (user_id, updated_at),
  CONSTRAINT fk_room_drafts_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS uploaded_rooms (
  id VARCHAR(36) NOT NULL,
  user_id VARCHAR(36) NULL,
  guest_token VARCHAR(128) NULL,
  storage_key VARCHAR(255) NOT NULL,
  detected_mime ENUM('image/jpeg', 'image/png', 'image/webp') NOT NULL,
  byte_length INT UNSIGNED NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_uploaded_rooms_storage_key (storage_key),
  KEY idx_uploaded_rooms_expires (expires_at),
  CONSTRAINT chk_uploaded_rooms_size CHECK (byte_length > 0 AND byte_length <= 5000000),
  -- TiDB Candidate DB-Level XOR Constraint (verify live with @@tidb_enable_check_constraint = ON
  -- and TiDB FK-column CHECK compatibility when cluster is provisioned; app-layer assertUploadedRoomXor()
  -- in mysqlStoreRepository.js remains enforced as defense-in-depth).
  CONSTRAINT chk_uploaded_rooms_xor CHECK ((user_id IS NULL) <> (guest_token IS NULL)),
  CONSTRAINT fk_uploaded_rooms_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- TiDB Adaptation: TiDB does NOT support CREATE TRIGGER.\r\n-- Single-principal XOR (user_id XOR guest_token) on uploaded_rooms is strictly enforced\r\n-- inside mysqlStoreRepository.js assertUploadedRoomXor() on ALL insert/update write paths.\r\n\r\nCREATE TRIGGER trg_uploaded_rooms_bu_xor
BEFORE UPDATE ON uploaded_rooms
FOR EACH ROW
BEGIN
  IF ((NEW.user_id IS NULL) = (NEW.guest_token IS NULL)) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'uploaded_rooms requires exactly one principal: user_id XOR guest_token';
  END IF;
END;

-- RC-03 Option B: Transactional Outbox with monotonic fencing_token, atomic CAS claim, and DEAD_LETTER state.
CREATE TABLE IF NOT EXISTS core_outbox_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  event_id VARCHAR(36) NOT NULL,
  aggregate_type VARCHAR(64) NOT NULL,
  aggregate_id VARCHAR(64) NOT NULL,
  event_type VARCHAR(80) NOT NULL,
  idempotency_key VARCHAR(160) NOT NULL,
  payload_json JSON NOT NULL,
  status ENUM('PENDING', 'PROCESSING', 'PUBLISHED', 'DEAD_LETTER') NOT NULL DEFAULT 'PENDING',
  fencing_token BIGINT UNSIGNED NOT NULL DEFAULT 0,
  claimed_by VARCHAR(80) NULL,
  retry_count INT UNSIGNED NOT NULL DEFAULT 0,
  max_retries INT UNSIGNED NOT NULL DEFAULT 3,
  last_error VARCHAR(255) NULL,
  available_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  published_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_outbox_event_id (event_id),
  UNIQUE KEY uq_outbox_idempotency_key (idempotency_key),
  KEY idx_outbox_status_available (status, available_at, id),
  KEY idx_outbox_aggregate (aggregate_type, aggregate_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  actor_user_id VARCHAR(36) NULL,
  actor_role VARCHAR(32) NOT NULL,
  action VARCHAR(80) NOT NULL,
  entity_type VARCHAR(64) NOT NULL,
  entity_id VARCHAR(64) NOT NULL,
  correlation_id VARCHAR(64) NULL,
  metadata_json JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_audit_entity (entity_type, entity_id, created_at),
  KEY idx_audit_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ODG-06 / D6.2b: 47 mandatory commercial 2.5D asset slots tracker (G1-G4).
CREATE TABLE IF NOT EXISTS asset_readiness_registry (
  slot_id VARCHAR(64) NOT NULL,
  slot_group ENUM('G1_G2_PRODUCT_PRIMARY', 'G1_G2_PRODUCT_T04_CUTOUT', 'G3_PRESET_OBJECT', 'G4_PRESET_ROOM') NOT NULL,
  target_ref VARCHAR(64) NOT NULL,
  asset_type VARCHAR(64) NOT NULL,
  status ENUM('UNQUALIFIED_PLACEHOLDER', 'PENDING_LEGAL_QA', 'COMMERCIAL_READY') NOT NULL DEFAULT 'UNQUALIFIED_PLACEHOLDER',
  license_status VARCHAR(64) NOT NULL DEFAULT 'PENDING_PO_COMMERCIAL_LICENSE',
  provenance_ref VARCHAR(255) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (slot_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
