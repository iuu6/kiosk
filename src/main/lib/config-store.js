'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hashPin } = require('./pin');

const DEFAULT_PIN = '246810';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : override;
  }
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    result[key] = isPlainObject(value) && isPlainObject(base[key])
      ? deepMerge(base[key], value)
      : value;
  }
  return result;
}

function createDefaultConfig() {
  return {
    version: 2,
    serverUrl: '',
    pin: hashPin(DEFAULT_PIN),
    pinIsDefault: true,
    kioskMode: false,
    allowInsecureTls: false,
    security: { failedAttempts: 0, lockedUntil: 0 },
    network: { lastApplied: null, pendingRollback: null },
    // 正式系统默认真实执行；安全模式通过 --safe-mode / KIOSK_SAFE_MODE=1 临时启用。
    // privilegedHelperTask：Windows 下以普通用户运行时调用的高权限计划任务名。
    system: { allowSystemActions: true, privilegedHelperTask: '' }
  };
}

function migrateConfig(data) {
  // 旧版 demo 字段已废弃，且旧默认值 false 不应把正式系统降级为模拟模式。
  if (data.demo) delete data.demo;
  if (!isPlainObject(data.system)) {
    data.system = { allowSystemActions: true, privilegedHelperTask: '' };
  } else {
    if (typeof data.system.allowSystemActions !== 'boolean') {
      data.system.allowSystemActions = true;
    }
    if (typeof data.system.privilegedHelperTask !== 'string') {
      data.system.privilegedHelperTask = '';
    }
  }
  if (typeof data.version !== 'number' || data.version < 2) data.version = 2;
  return data;
}

/**
 * 本地 JSON 配置。写入采用临时文件 + rename，尽量避免断电产生半截文件。
 * 配置目录由主进程注入（Electron userData 或 KIOSK_DATA_DIR）。
 */
class ConfigStore {
  constructor(dir, options = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'kiosk.json');
    this.defaults = options.defaults || createDefaultConfig();
    fs.mkdirSync(dir, { recursive: true });
    this.data = this.#load();
  }

  #readFile() {
    try {
      return { exists: true, value: fs.readFileSync(this.file, 'utf8') };
    } catch (err) {
      if (err.code === 'ENOENT') return { exists: false, value: '' };
      throw err;
    }
  }

  #load() {
    const { exists, value } = this.#readFile();
    let loaded = {};
    let shouldWrite = !exists;

    if (exists) {
      try {
        const parsed = JSON.parse(value);
        if (isPlainObject(parsed)) loaded = parsed;
        else shouldWrite = true;
      } catch (err) {
        // 保留损坏文件以便排查，然后回退到默认配置
        shouldWrite = true;
        try {
          fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
        } catch {
          /* ignore */
        }
        console.error('[config] 配置文件损坏，已使用默认配置:', err.message);
      }
    }

    const merged = migrateConfig(deepMerge(this.defaults, loaded));
    if (shouldWrite || JSON.stringify(merged) !== JSON.stringify(loaded)) {
      this.#write(merged);
    }
    return merged;
  }

  #write(data) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmp, this.file);
    } catch (err) {
      // Windows 上目标文件被占用时 rename 可能失败，退化为直接覆盖
      try {
        fs.writeFileSync(this.file, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        fs.unlinkSync(tmp);
      } catch {
        throw err;
      }
    }
  }

  get() {
    return this.data;
  }

  save() {
    this.#write(this.data);
    return this.data;
  }

  update(mutator) {
    mutator(this.data);
    return this.save();
  }
}

module.exports = { ConfigStore, createDefaultConfig, deepMerge, migrateConfig, DEFAULT_PIN };
