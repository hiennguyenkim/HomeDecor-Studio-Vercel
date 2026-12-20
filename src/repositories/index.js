'use strict';

const { createDatabasePool } = require('../config/dbPool');
const { createMemoryStoreRepository } = require('./memoryStoreRepository');
const { createMysqlStoreRepository } = require('./mysqlStoreRepository');

function createRepository({ config, pool = null, seedDefaultAccounts = true }) {
  if (config && config.storage && config.storage.driver === 'mysql') {
    const managedPool =
      pool ||
      createDatabasePool({
        host: config.db.host,
        port: config.db.port,
        user: config.db.user,
        password: config.db.password,
        database: config.db.database,
        dialect: config.db.dialect || 'mysql',
        connectionLimit: config.db.dialect === 'tidb' ? config.db.connectionLimit : undefined,
        connectTimeout: config.db.connectTimeoutMs,
        ssl: config.db.ssl,
        sslCaPem: config.db.sslCaPem,
        sslCaPath: config.db.sslCaPath,
        sslVerifyIdentity: config.db.sslVerifyIdentity,
      });
    return createMysqlStoreRepository({
      pool: managedPool,
      dbConfig: config.db,
      bankQrSimulationEnabled: Boolean(config.features && config.features.bankQrSimulationEnabled),
      extrasSqlPersistence: Boolean(config.features && config.features.extrasSqlPersistence),
    });
  }
  return createMemoryStoreRepository({ seedDefaultAccounts });
}

module.exports = Object.freeze({
  createRepository,
  createMemoryStoreRepository,
  createMysqlStoreRepository,
});
