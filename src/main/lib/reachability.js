'use strict';

const http = require('node:http');
const https = require('node:https');

/**
 * 轻量可达性探测：只发 HEAD 请求，收到任意 HTTP 响应即视为“服务器可达”。
 * 不跟随跳转，不读取 body，避免大页面拖慢管理面板。
 *
 * @param {string} rawUrl
 * @param {{timeoutMs?: number, allowInsecureTls?: boolean}} options
 * @returns {Promise<{ok: boolean, status: number|null, latencyMs: number, error: string|null}>}
 */
function checkHttp(rawUrl, options = {}) {
  const timeoutMs = options.timeoutMs ?? 4000;
  const allowInsecureTls = options.allowInsecureTls === true;

  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      resolve({ ok: false, status: null, latencyMs: 0, error: 'INVALID_URL' });
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      resolve({ ok: false, status: null, latencyMs: 0, error: 'INVALID_PROTOCOL' });
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const started = Date.now();
    let finished = false;
    const done = (result) => {
      if (finished) return;
      finished = true;
      resolve({ latencyMs: Date.now() - started, ...result });
    };

    const request = client.request(parsed, {
      method: 'HEAD',
      timeout: timeoutMs,
      rejectUnauthorized: !allowInsecureTls,
      headers: {
        'User-Agent': 'KioskAdmin/1.0',
        'Cache-Control': 'no-cache'
      }
    }, (response) => {
      response.resume();
      done({ ok: true, status: response.statusCode ?? null, error: null });
    });

    request.on('timeout', () => {
      const err = new Error('TIMEOUT');
      err.code = 'TIMEOUT';
      request.destroy(err);
    });
    request.on('error', (err) => {
      done({ ok: false, status: null, error: err.code || err.message || 'ERROR' });
    });
    request.end();
  });
}

module.exports = { checkHttp };
