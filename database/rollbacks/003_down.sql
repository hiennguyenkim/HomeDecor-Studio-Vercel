-- Rollback 003: drops Preview, Outbox, Audit, and ODG-06 Registry objects safely in reverse dependency order.
SET SESSION time_zone = '+07:00';
DROP TRIGGER IF EXISTS trg_uploaded_rooms_bu_xor;
DROP TRIGGER IF EXISTS trg_uploaded_rooms_bi_xor;
DROP TABLE IF EXISTS asset_readiness_registry;
DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS core_outbox_events;
DROP TABLE IF EXISTS uploaded_rooms;
DROP TABLE IF EXISTS room_drafts;
DELETE FROM schema_migrations WHERE version = '003_preview_outbox_audit_assets.sql';
