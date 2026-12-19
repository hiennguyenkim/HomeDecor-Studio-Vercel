'use strict';

const { Writable } = require('node:stream');
const { createRuntime } = require('../src/server');

function createCaptureStream() {
  const lines = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      const text = chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) lines.push(line);
      }
      cb();
    },
  });
  return {
    stream,
    lines,
    parsed() {
      return lines.map((l) => JSON.parse(l));
    },
  };
}

function buildTestEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    LOG_LEVEL: 'info',
    STORAGE_DRIVER: 'memory',
    DB_ENABLED: 'false',
    RATE_LIMIT_ENABLED: 'false',
    SESSION_SECRET: 'test-session-secret-with-at-least-32-characters-1234',
    PAYOS_MODE: 'simulated',
    PAYOS_WEBHOOK_SECRET: 'test-payos-webhook-secret-9876543210',
    ...overrides,
  };
}

async function startTestRuntime(envOverrides = {}, runtimeOptions = {}) {
  const stdoutCap = createCaptureStream();
  const stderrCap = createCaptureStream();
  const runtime = createRuntime({
    env: buildTestEnv(envOverrides),
    stdout: stdoutCap.stream,
    stderr: stderrCap.stream,
    ...runtimeOptions,
  });
  const started = await runtime.start();
  return {
    runtime,
    baseUrl: started.baseUrl,
    port: started.port,
    stdoutCap,
    stderrCap,
    async stop() {
      await runtime.shutdown('TEST_TEARDOWN');
    },
  };
}

class CookieClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
    this.csrfToken = '';
  }

  _updateCookies(res) {
    const setCookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      if (val === '' || /Max-Age=0/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }

  getCookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async request(path, { method = 'GET', body = undefined, headers = {}, includeCsrf = true, rawBody = undefined } = {}) {
    const reqHeaders = {
      Accept: 'application/json',
      ...headers,
    };
    const cookieStr = this.getCookieHeader();
    if (cookieStr) reqHeaders.Cookie = cookieStr;
    if (includeCsrf && this.csrfToken && !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) {
      if (!reqHeaders['X-CSRF-Token'] && !reqHeaders['x-csrf-token']) {
        reqHeaders['X-CSRF-Token'] = this.csrfToken;
      }
    }

    let payloadBody = rawBody;
    if (body !== undefined && rawBody === undefined) {
      reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
      payloadBody = typeof body === 'string' ? body : JSON.stringify(body);
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: payloadBody,
      redirect: 'manual',
    });

    this._updateCookies(res);

    const contentType = res.headers.get('content-type') || '';
    let data = null;
    let text = '';
    if (contentType.includes('application/json')) {
      data = await res.json();
      if (data && typeof data.csrfToken === 'string') {
        this.csrfToken = data.csrfToken;
      }
    } else {
      text = await res.text();
      const metaMatch = text.match(/<meta name="csrf-token" content="([^"]+)"/i);
      if (metaMatch) this.csrfToken = metaMatch[1];
    }

    return { status: res.status, headers: res.headers, data, text };
  }

  async initSession() {
    const res = await this.request('/api/v1/auth/me');
    return res;
  }

  async login(email, password) {
    if (!this.csrfToken) await this.initSession();
    return this.request('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password },
    });
  }
}

module.exports = Object.freeze({
  createCaptureStream,
  buildTestEnv,
  startTestRuntime,
  CookieClient,
});
