'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ConfigStore, deepMerge, migrateConfig } = require('../src/main/lib/config-store');
const { AuditLog, sanitize } = require('../src/main/lib/audit');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('配置首次创建、持久化与合并', () => {
  const dir = tempDir('kiosk-config-');
  try {
    const store = new ConfigStore(dir);
    const file = path.join(dir, 'kiosk.json');
    assert.equal(fs.existsSync(file), true);

    const initial = store.get();
    assert.equal(initial.pinIsDefault, true);
    assert.equal(initial.serverUrl, '');
    assert.equal(initial.network.pendingRollback, null);
    assert.equal(typeof initial.pin.hash, 'string');

    store.update((data) => {
      data.serverUrl = 'http://10.48.120.56:30001/';
      data.kioskMode = true;
      data.network.lastApplied = { mode: 'dhcp' };
    });

    const reloaded = new ConfigStore(dir);
    assert.equal(reloaded.get().serverUrl, 'http://10.48.120.56:30001/');
    assert.equal(reloaded.get().kioskMode, true);
    assert.deepEqual(reloaded.get().network.lastApplied, { mode: 'dhcp' });
    // 旧配置中缺失的新字段会被默认值补齐
    assert.equal(reloaded.get().network.pendingRollback, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deepMerge 忽略原型污染键', () => {
  const target = { a: 1, nested: { b: 2 } };
  const merged = deepMerge(target, {
    a: 9,
    nested: { c: 3 },
    __proto__: { polluted: true },
    constructor: 'evil'
  });
  assert.equal(merged.a, 9);
  assert.deepEqual(merged.nested, { b: 2, c: 3 });
  assert.equal(merged.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});

test('旧版 demo 配置迁移为正式系统默认值', () => {
  const migrated = migrateConfig({ version: 1, demo: { allowSystemActions: false, demoHints: true } });
  assert.equal(migrated.demo, undefined);
  assert.equal(migrated.system.allowSystemActions, true);
  assert.equal(migrated.version, 2);

  // 显式关闭系统动作（安全模式）会被保留
  const safe = migrateConfig({ version: 2, system: { allowSystemActions: false } });
  assert.equal(safe.system.allowSystemActions, false);
});

test('审计日志脱敏、追加与倒序读取', () => {
  const dir = tempDir('kiosk-audit-');
  try {
    const file = path.join(dir, 'audit.log');
    const audit = new AuditLog(file);
    audit.add({
      action: 'login',
      result: 'failed',
      params: { pin: '246810', token: 'abc', nested: { secret: 'x', url: 'http://a' } },
      source: 'admin'
    });
    audit.add({ action: 'reload', result: 'ok', params: { url: 'http://x' } });

    const raw = fs.readFileSync(file, 'utf8');
    assert.equal(raw.includes('246810'), false);
    assert.equal(raw.includes('abc'), false);
    assert.equal(raw.includes('"x"'), false);
    assert.equal(raw.includes('[redacted]'), true);

    const entries = audit.read(10);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].action, 'reload'); // 最新在前
    assert.equal(entries[1].action, 'login');
    assert.equal(entries[1].params.pin, '[redacted]');
    assert.equal(entries[1].params.nested.secret, '[redacted]');

    const one = audit.read(1);
    assert.equal(one.length, 1);
    assert.equal(one[0].action, 'reload');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitize 处理数组与超长字符串', () => {
  const value = sanitize({ list: [{ pin: '123456' }], note: 'x'.repeat(300) });
  assert.equal(value.list[0].pin, '[redacted]');
  assert.equal(value.note.length, 201);
  assert.equal(value.note.endsWith('…'), true);
});
