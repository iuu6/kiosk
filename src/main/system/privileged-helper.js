'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const runFile = promisify(execFile);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Windows 提权助手客户端。
 *
 * 主程序以普通用户运行；需要 netsh / HKLM 的操作写入请求文件，
 * 再触发一个以最高权限运行的计划任务（privileged-helper.ps1）执行。
 * 请求/响应都放在 <dataDir>/privileged/ 下。
 *
 * 只支持 Windows；其它平台 enabled 恒为 false，调用方应走原有直接路径。
 */
class PrivilegedHelperClient {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.taskName = typeof options.taskName === 'string' ? options.taskName.trim() : '';
    this.dataDir = options.dataDir || '';
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.pollMs = options.pollMs ?? 250;
    this.queue = Promise.resolve();
  }

  get enabled() {
    return this.platform === 'win32' && Boolean(this.taskName) && Boolean(this.dataDir);
  }

  /**
   * 串行调用助手，避免多个请求同时写同一组文件。
   * @param {string} action
   * @param {object} payload
   * @returns {Promise<object>}
   */
  call(action, payload) {
    if (!this.enabled) return Promise.reject(new Error('HELPER_NOT_CONFIGURED'));
    const run = () => this.#call(action, payload);
    const result = this.queue.then(run, run);
    // 队列只关心串行，不传播上一次的失败。
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async #call(action, payload) {
    const dir = path.join(this.dataDir, 'privileged');
    fs.mkdirSync(dir, { recursive: true });

    const requestFile = path.join(dir, 'request.json');
    const responseFile = path.join(dir, 'response.json');
    const id = crypto.randomUUID();
    const request = {
      id,
      action,
      payload,
      createdAt: new Date().toISOString()
    };

    // 清掉上一次的响应，避免读到旧结果。
    try {
      fs.unlinkSync(responseFile);
    } catch {
      /* ignore */
    }

    const tmp = `${requestFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(request), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, requestFile);

    try {
      await runFile('schtasks.exe', ['/Run', '/TN', this.taskName], {
        timeout: 8000,
        windowsHide: true,
        encoding: 'utf8'
      });
    } catch (err) {
      // 任务可能已经在运行；仍继续等待响应，只有超时才判定失败。
      if (err && err.code === 'ENOENT') {
        throw new Error('找不到 schtasks.exe，无法调用提权助手');
      }
    }

    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      await delay(this.pollMs);

      let raw;
      try {
        raw = fs.readFileSync(responseFile, 'utf8');
      } catch {
        continue;
      }

      let response;
      try {
        response = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!response || response.id !== id) continue;

      try {
        fs.unlinkSync(responseFile);
      } catch {
        /* ignore */
      }

      if (!response.ok) {
        const error = new Error(response.error || '提权助手执行失败');
        error.code = response.errorCode || 'HELPER_FAILED';
        throw error;
      }
      return response.result || {};
    }

    throw new Error('提权助手响应超时，请确认计划任务 KioskAdminPrivileged 正常运行');
  }
}

module.exports = { PrivilegedHelperClient };
