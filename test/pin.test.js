'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { hashPin, verifyPin, isValidPinFormat, PinGuard } = require('../src/main/lib/pin');

test('PIN 哈希与校验', () => {
  const record = hashPin('246810');
  assert.equal(record.algorithm, 'scrypt');
  assert.equal(typeof record.salt, 'string');
  assert.equal(record.hash.length, 128);

  assert.equal(verifyPin('246810', record), true);
  assert.equal(verifyPin('246811', record), false);
  assert.equal(verifyPin('', record), false);
  assert.equal(verifyPin('246810', null), false);
  assert.equal(verifyPin('246810', { algorithm: 'plain', hash: '246810' }), false);
});

test('PIN 格式只接受 6 位数字', () => {
  assert.equal(isValidPinFormat('246810'), true);
  assert.equal(isValidPinFormat('000000'), true);
  assert.equal(isValidPinFormat('24681'), false);
  assert.equal(isValidPinFormat('2468100'), false);
  assert.equal(isValidPinFormat('24681a'), false);
  assert.equal(isValidPinFormat(246810), false);
});

test('连续失败锁定与到期解锁', () => {
  let now = 1_000_000;
  const state = { failedAttempts: 0, lockedUntil: 0 };
  const guard = new PinGuard(state, {
    now: () => now,
    maxAttempts: 3,
    lockMs: 10 * 60 * 1000
  });

  assert.equal(guard.canAttempt().allowed, true);
  assert.equal(guard.status().remainingAttempts, 3);

  assert.deepEqual(guard.recordFailure(), { locked: false, remainingAttempts: 2 });
  assert.deepEqual(guard.recordFailure(), { locked: false, remainingAttempts: 1 });

  const locked = guard.recordFailure();
  assert.equal(locked.locked, true);
  assert.equal(locked.remainingAttempts, 0);
  assert.equal(guard.canAttempt().allowed, false);
  assert.equal(guard.status().remainingMs, 10 * 60 * 1000);

  // 锁定期间状态不会因为时间推进一点点而解除
  now += 9 * 60 * 1000;
  assert.equal(guard.canAttempt().allowed, false);

  now += 60 * 1000 + 1;
  assert.equal(guard.canAttempt().allowed, true);
  assert.equal(guard.status().locked, false);

  // 解锁后重新计数
  guard.recordFailure();
  assert.equal(guard.status().remainingAttempts, 2);
});

test('成功登录清空失败计数', () => {
  const state = { failedAttempts: 4, lockedUntil: 0 };
  const guard = new PinGuard(state, { maxAttempts: 5 });
  guard.recordSuccess();
  assert.equal(state.failedAttempts, 0);
  assert.equal(state.lockedUntil, 0);
  assert.equal(guard.status().remainingAttempts, 5);
});
