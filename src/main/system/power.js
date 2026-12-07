'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const runFile = promisify(execFile);

/**
 * 重启/关机。安全模式下只返回 simulated，不触碰系统。
 * 真实模式使用固定命令 + 参数数组，禁止 shell 拼接。
 */
class PowerService {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.dryRun = options.dryRun !== false;
    this.timeoutMs = options.timeoutMs ?? 10000;
  }

  async #run(command, args) {
    return runFile(command, args, {
      timeout: this.timeoutMs,
      windowsHide: true,
      encoding: 'utf8'
    });
  }

  async reboot() {
    if (this.dryRun) return { simulated: true, action: 'reboot' };
    if (this.platform === 'win32') {
      await this.#run('shutdown', ['/r', '/t', '5']);
    } else if (this.platform === 'darwin') {
      await this.#run('shutdown', ['-r', 'now']);
    } else {
      await this.#run('systemctl', ['reboot']);
    }
    return { simulated: false, action: 'reboot' };
  }

  async shutdown() {
    if (this.dryRun) return { simulated: true, action: 'shutdown' };
    if (this.platform === 'win32') {
      await this.#run('shutdown', ['/s', '/t', '5']);
    } else if (this.platform === 'darwin') {
      await this.#run('shutdown', ['-h', 'now']);
    } else {
      await this.#run('systemctl', ['poweroff']);
    }
    return { simulated: false, action: 'shutdown' };
  }
}

module.exports = { PowerService };
