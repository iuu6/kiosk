'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SECRET_KEY = /pin|pass|secret|token|salt|hash/i;

/**
 * 审计日志：JSON Lines，追加写入，读取时返回最新 limit 条（倒序）。
 * 敏感字段（PIN 等）绝不落盘，参数值截断到 200 字符。
 */
function sanitize(value, depth = 0) {
  if (depth > 4) return '[deep]';
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? '[redacted]' : sanitize(val, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 200) return `${value.slice(0, 200)}…`;
  return value;
}

class AuditLog {
  constructor(file, options = {}) {
    this.file = file;
    this.maxBytes = options.maxBytes ?? 512 * 1024;
    this.now = options.now ?? (() => new Date());
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  add(entry = {}) {
    const record = {
      ts: this.now().toISOString(),
      action: String(entry.action || 'unknown'),
      result: String(entry.result || 'ok'),
      params: entry.params === undefined ? null : sanitize(entry.params),
      source: String(entry.source || 'local')
    };
    try {
      fs.appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (err) {
      console.error('[audit] 写入失败:', err.message);
    }
    this.#trimIfNeeded();
    return record;
  }

  read(limit = 100) {
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    try {
      const lines = fs.readFileSync(this.file, 'utf8')
        .split('\n')
        .filter((line) => line.trim());
      const entries = [];
      for (let i = lines.length - 1; i >= 0 && entries.length < n; i -= 1) {
        try {
          entries.push(JSON.parse(lines[i]));
        } catch {
          /* 跳过损坏行 */
        }
      }
      return entries;
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('[audit] 读取失败:', err.message);
      return [];
    }
  }

  #trimIfNeeded() {
    try {
      const stat = fs.statSync(this.file);
      if (stat.size <= this.maxBytes) return;
      const lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
      const keep = lines.slice(-Math.max(50, Math.floor(lines.length * 0.5)));
      const tmp = `${this.file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${keep.join('\n')}\n`, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      /* 日志清理失败不影响主流程 */
    }
  }
}

module.exports = { AuditLog, sanitize };
