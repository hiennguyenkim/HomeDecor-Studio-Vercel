'use strict';

const { createRuntime } = require('../src/server');

let cachedRuntime = null;
let sigtermAttached = false;

/**
 * Lazy singleton runtime initializer for Vercel Functions (Fluid Compute).
 * - Reuses Express app, services, and MySQL pool across warm invocations.
 * - Never calls server.listen() and never starts background worker intervals.
 */
function getVercelRuntime() {
  if (!cachedRuntime) {
    cachedRuntime = createRuntime({ env: process.env });

    if (!sigtermAttached) {
      sigtermAttached = true;
      process.once('SIGTERM', () => {
        if (cachedRuntime) {
          cachedRuntime.shutdown('VERCEL_SIGTERM').catch(() => {});
        }
      });
    }
  }
  return cachedRuntime;
}

function vercelHandler(req, res) {
  let rt;
  try {
    rt = getVercelRuntime();
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        error: 'RUNTIME_BOOTSTRAP_FAILED',
        message: 'Application failed to initialize; check deployment environment variables.',
      })
    );
    return;
  }
  return rt.app(req, res);
}

// Export CommonJS callable handler (compatible with Vercel Node.js Function runtime & unit tests)
module.exports = vercelHandler;
module.exports.getVercelRuntime = getVercelRuntime;
module.exports.__resetForTests = function resetForTests() {
  cachedRuntime = null;
};
