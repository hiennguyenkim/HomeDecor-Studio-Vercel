-- Rollback 001: drops Combos, Products, Categories, Consent Logs, Sessions, Users, Schema Migrations.
SET SESSION time_zone = '+07:00';
DROP TABLE IF EXISTS combo_items;
DROP TABLE IF EXISTS combos;
DROP TABLE IF EXISTS products;
DROP TABLE IF EXISTS categories;
DROP TABLE IF EXISTS consent_audit_logs;
DROP TABLE IF EXISTS user_sessions;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS schema_migrations;
