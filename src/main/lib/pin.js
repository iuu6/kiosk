'use strict';

const crypto = require('node:crypto');

const SCRYPT_KEYLEN = 64;
const PIN_PATTERN = /^\d{6}$/;

/**
 * 使用 Node 内置 scrypt 生成 PIN 哈希，避免 bcrypt/argon2 在 Windows 上的
 * 原生编译问题。生产环境可替换为 argon2id（接口保持不变）。
 */
function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(pin), salt, SCRYPT_KEYLEN).toString('hex');
  return { algorithm: 'scrypt', salt, hash };
}

function verifyPin(pin, record) {
  if (!record || record.algorithm !== 'scrypt' || !record.salt || !record.hash) return false;
  try {
    const candidate = crypto.scryptSync(String(pin), record.salt, SCRYPT_KEYLEN);
    const expected = Buffer.from(record.hash, 'hex');
    if (candidate.length !== expected.length) return false;
    return crypto.timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

function isValidPinFormat(pin) {
  return typeof pin === 'string' && PIN_PATTERN.test(pin);
}

/**
 * 连续失败限流。状态对象由调用方持久化（config.security），
 * 因此重启应用后锁定仍然有效。
 */
class PinGuard {
  constructor(state, options = {}) {
    this.state = state;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.lockMs = options.lockMs ?? 10 * 60 * 1000;
    this.now = options.now ?? Date.now;
    if (typeof this.state.failedAttempts !== 'number') this.state.failedAttempts = 0;
    if (typeof this.state.lockedUntil !== 'number') this.state.lockedUntil = 0;
  }

  status() {
    const now = this.now();
    const locked = this.state.lockedUntil > now;
    return {
      locked,
      remainingMs: locked ? this.state.lockedUntil - now : 0,
      remainingAttempts: Math.max(0, this.maxAttempts - this.state.failedAttempts)
    };
  }

  canAttempt() {
    const current = this.status();
    return { allowed: !current.locked, ...current };
  }

  recordFailure() {
    const now = this.now();
    if (this.state.lockedUntil && this.state.lockedUntil <= now) {
      // 锁定已过期，重新计数
      this.state.lockedUntil = 0;
      this.state.failedAttempts = 0;
    }
    this.state.failedAttempts += 1;
    if (this.state.failedAttempts >= this.maxAttempts) {
      this.state.failedAttempts = 0;
      this.state.lockedUntil = now + this.lockMs;
      return { locked: true, lockedUntil: this.state.lockedUntil, remainingAttempts: 0 };
    }
    return {
      locked: false,
      remainingAttempts: this.maxAttempts - this.state.failedAttempts
    };
  }

  recordSuccess() {
    this.state.failedAttempts = 0;
    this.state.lockedUntil = 0;
  }
}

module.exports = { hashPin, verifyPin, isValidPinFormat, PinGuard };
