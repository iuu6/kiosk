'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { EdgeSwipeService } = require('../src/main/system/edge-swipe');

test('非 Windows 平台返回不支持', async () => {
  const service = new EdgeSwipeService({ platform: 'linux' });
  const status = await service.getStatus();
  assert.equal(status.supported, false);
  assert.equal(status.disabled, null);
  await assert.rejects(() => service.setDisabled(true), /不支持/);
});

test('安全模式下只模拟、不写注册表', async () => {
  const service = new EdgeSwipeService({ platform: 'win32', dryRun: true });
  const disable = await service.setDisabled(true);
  assert.equal(disable.supported, true);
  assert.equal(disable.simulated, true);
  assert.equal(disable.disabled, true);

  const enable = await service.setDisabled(false);
  assert.equal(enable.simulated, true);
  assert.equal(enable.disabled, false);
});
