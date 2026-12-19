-- Rollback 002: drops Inventory Ledger, Webhooks, Payments, Order Items, Orders, Idempotency Keys, Cart Items.
SET SESSION time_zone = '+07:00';
DROP TABLE IF EXISTS inventory_logs;
DROP TABLE IF EXISTS payment_webhook_events;
DROP TABLE IF EXISTS payments;
DROP TABLE IF EXISTS order_items;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS cart_items;
DELETE FROM schema_migrations WHERE version = '002_cart_orders_payments_inventory.sql';
