'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const REG = 'reg.exe';

// 与 Disable_screen_edge_Swipe_for_all_users.reg / Enable_...reg 保持完全一致。
const POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\EdgeUI';
const DEFAULT_KEY = 'HKLM\\SOFTWARE\\Microsoft\\PolicyManager\\default\\LockDown\\AllowEdgeSwipe';
const USER_KEY = 'HKCU\\Software\\Policies\\Microsoft\\Windows\\EdgeUI';

/**
 * Windows 屏幕边缘滑动手势（右侧通知中心 / 左侧任务视图）。
 * - 仅 Windows 生效；
 * - 禁用：HKLM EdgeUI\AllowEdgeSwipe=0，并把 PolicyManager 默认值设为 0；
 * - 启用：删除 HKLM EdgeUI\AllowEdgeSwipe，恢复 PolicyManager 默认值 1；
 * - 两种情况都会清掉 HKCU 覆盖。
 *
 * 修改后需要重启或重新登录才会被 Windows 重新加载。
 */
class EdgeSwipeService {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.dryRun = Boolean(options.dryRun);
    this.timeoutMs = options.timeoutMs ?? 6000;
    // 主程序普通权限运行时，通过高权限计划任务写 HKLM。
    this.helper = options.helper || null;
  }

  get supported() {
    return this.platform === 'win32';
  }

  async #reg(args) {
    return execFileAsync(REG, args, {
      timeout: this.timeoutMs,
      windowsHide: true
    });
  }

  async getStatus() {
    if (!this.supported) {
      return {
        supported: false,
        disabled: null,
        policyValue: null,
        defaultPolicyValue: null,
        error: 'UNSUPPORTED_PLATFORM'
      };
    }

    const result = {
      supported: true,
      disabled: false,
      policyValue: null,
      defaultPolicyValue: null,
      error: null
    };

    try {
      const { stdout } = await this.#reg(['query', POLICY_KEY, '/v', 'AllowEdgeSwipe']);
      const match = stdout.match(/AllowEdgeSwipe\s+REG_DWORD\s+0x([0-9a-f]+)/i);
      if (match) {
        result.policyValue = parseInt(match[1], 16);
        result.disabled = result.policyValue === 0;
      }
    } catch (err) {
      // 值不存在（exit code 1）表示未设置策略，即边缘手势开启。
      if (err && err.code === 1) {
        result.disabled = false;
      } else if (err && err.code !== 'ENOENT') {
        result.disabled = null;
        result.error = String(err.stderr || err.message || err).trim().slice(0, 200);
      } else {
        result.disabled = null;
        result.error = 'REG_NOT_FOUND';
      }
    }

    try {
      const { stdout } = await this.#reg(['query', DEFAULT_KEY, '/v', 'value']);
      const match = stdout.match(/value\s+REG_DWORD\s+0x([0-9a-f]+)/i);
      if (match) result.defaultPolicyValue = parseInt(match[1], 16);
    } catch {
      /* 默认值读取失败不影响主状态 */
    }

    return result;
  }

  async setDisabled(disabled) {
    if (!this.supported) {
      const err = new Error('当前平台不支持屏幕边缘手势设置');
      err.code = 'UNSUPPORTED_PLATFORM';
      throw err;
    }

    const wantDisabled = Boolean(disabled);
    if (this.dryRun) {
      return { supported: true, simulated: true, disabled: wantDisabled };
    }

    if (this.helper && this.helper.enabled) {
      try {
        await this.helper.call('edge-swipe.set', { disabled: wantDisabled });
      } catch (err) {
        const error = new Error(`修改注册表失败：${err.message || err}`);
        error.code = err.code || 'REG_FAILED';
        throw error;
      }

      // 回读确认，避免提权任务报告成功但策略未生效。
      const status = await this.getStatus();
      if (status.error) {
        const error = new Error(`写入后校验失败：${status.error}`);
        error.code = 'VERIFY_FAILED';
        throw error;
      }
      if (status.disabled !== wantDisabled) {
        const error = new Error(
          `策略未生效（当前${status.disabled ? '已禁用' : '已启用'}），请确认提权助手已正确安装`
        );
        error.code = 'VERIFY_FAILED';
        throw error;
      }
      return { ...status, simulated: false, viaHelper: true };
    }

    try {
      if (wantDisabled) {
        await this.#reg(['add', DEFAULT_KEY, '/v', 'value', '/t', 'REG_DWORD', '/d', '0', '/f']);
        await this.#reg(['add', POLICY_KEY, '/v', 'AllowEdgeSwipe', '/t', 'REG_DWORD', '/d', '0', '/f']);
      } else {
        await this.#reg(['add', DEFAULT_KEY, '/v', 'value', '/t', 'REG_DWORD', '/d', '1', '/f']);
        try {
          await this.#reg(['delete', POLICY_KEY, '/v', 'AllowEdgeSwipe', '/f']);
        } catch (err) {
          // 值本来就不存在时 reg delete 返回 1，属于成功。
          if (!err || err.code !== 1) throw err;
        }
      }

      // 清掉当前用户的旧覆盖（不存在时忽略）。
      try {
        await this.#reg(['delete', USER_KEY, '/v', 'AllowEdgeSwipe', '/f']);
      } catch {
        /* ignore */
      }
    } catch (err) {
      const error = new Error(
        `修改注册表失败：${String(err.stderr || err.message || err).trim().slice(0, 300)}`
      );
      error.code = 'REG_FAILED';
      throw error;
    }

    // 回读确认，避免权限不足时界面显示“成功”。
    const status = await this.getStatus();
    if (status.error) {
      const error = new Error(`写入后校验失败：${status.error}`);
      error.code = 'VERIFY_FAILED';
      throw error;
    }
    if (status.disabled !== wantDisabled) {
      const error = new Error(
        `策略未生效（当前${status.disabled ? '已禁用' : '已启用'}），请确认应用以管理员权限运行`
      );
      error.code = 'VERIFY_FAILED';
      throw error;
    }

    return { ...status, simulated: false };
  }
}

module.exports = {
  EdgeSwipeService,
  EDGE_SWIPE_KEYS: { POLICY_KEY, DEFAULT_KEY, USER_KEY }
};
