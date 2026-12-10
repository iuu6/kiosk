'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isValidIPv4,
  maskToPrefix,
  prefixToMask,
  isPrivateIPv4,
  sameSubnet,
  isSameSiteUrl,
  validateServerUrl,
  validateNetworkConfig
} = require('../src/main/lib/validate');

test('IPv4 基础校验', () => {
  assert.equal(isValidIPv4('192.168.1.1'), true);
  assert.equal(isValidIPv4('10.0.0.1'), true);
  assert.equal(isValidIPv4('0.0.0.0'), true);
  assert.equal(isValidIPv4('255.255.255.255'), true);
  assert.equal(isValidIPv4('192.168.1.256'), false);
  assert.equal(isValidIPv4('192.168.01.1'), false);
  assert.equal(isValidIPv4('192.168.1'), false);
  assert.equal(isValidIPv4('abc'), false);
  assert.equal(isValidIPv4(''), false);
  assert.equal(isValidIPv4(null), false);
});

test('掩码与前缀互转', () => {
  assert.equal(maskToPrefix('255.255.255.0'), 24);
  assert.equal(maskToPrefix('255.255.0.0'), 16);
  assert.equal(maskToPrefix('255.0.255.0'), null);
  assert.equal(prefixToMask(24), '255.255.255.0');
  assert.equal(prefixToMask(30), '255.255.255.252');
  assert.equal(prefixToMask(33), null);
});

test('私有网段判断', () => {
  assert.equal(isPrivateIPv4('10.2.3.4'), true);
  assert.equal(isPrivateIPv4('172.16.0.1'), true);
  assert.equal(isPrivateIPv4('172.31.255.254'), true);
  assert.equal(isPrivateIPv4('172.32.0.1'), false);
  assert.equal(isPrivateIPv4('192.168.50.2'), true);
  assert.equal(isPrivateIPv4('8.8.8.8'), false);
  assert.equal(isPrivateIPv4('127.0.0.1'), false);
});

test('同网段判断', () => {
  assert.equal(sameSubnet('192.168.1.10', '192.168.1.1', 24), true);
  assert.equal(sameSubnet('192.168.1.10', '192.168.2.1', 24), false);
  assert.equal(sameSubnet('10.1.2.5', '10.1.2.6', 30), true);
  assert.equal(sameSubnet('10.1.2.3', '10.1.2.5', 30), false);
});

test('服务器 URL 只允许 http/https 且无内嵌凭据', () => {
  const valid = validateServerUrl('https://kiosk.example.com:30001/display?x=1');
  assert.equal(valid.ok, true);
  assert.equal(valid.url, 'https://kiosk.example.com:30001/display?x=1');

  assert.equal(validateServerUrl('http://10.48.120.56:30001/').ok, true);
  assert.equal(validateServerUrl('javascript:alert(1)').ok, false);
  assert.equal(validateServerUrl('file:///etc/passwd').ok, false);
  assert.equal(validateServerUrl('ftp://example.com').ok, false);
  assert.equal(validateServerUrl('http://user:pass@example.com').ok, false);
  assert.equal(validateServerUrl('http://exa mple.com').ok, false);
  assert.equal(validateServerUrl('example.com').ok, false);
  assert.equal(validateServerUrl('').ok, false);
  assert.equal(validateServerUrl('   ').ok, false);
  assert.equal(validateServerUrl(null).ok, false);
  assert.equal(validateServerUrl('http://' + 'a'.repeat(2100)).ok, false);
});

test('展台导航站点判定', () => {
  assert.equal(isSameSiteUrl('https://kiosk.example.com/a', 'https://kiosk.example.com/b'), true);
  assert.equal(isSameSiteUrl('http://kiosk.example.com/a', 'https://kiosk.example.com/a'), true);
  assert.equal(isSameSiteUrl('https://kiosk.example.com:8443/a', 'https://kiosk.example.com/a'), false);
  assert.equal(isSameSiteUrl('https://www.example.com/a', 'https://kiosk.example.com/a'), false);
  assert.equal(isSameSiteUrl('https://evil.example.net/a', 'https://kiosk.example.com/a'), false);
  assert.equal(isSameSiteUrl('file:///etc/passwd', 'https://kiosk.example.com/a'), false);
  assert.equal(isSameSiteUrl('javascript:alert(1)', 'https://kiosk.example.com/a'), false);
  assert.equal(isSameSiteUrl('not-a-url', 'https://kiosk.example.com/a'), false);
});

test('静态网络配置校验', () => {
  const good = validateNetworkConfig({
    mode: 'static',
    ip: '192.168.1.50',
    prefix: 24,
    gateway: '192.168.1.1',
    dns1: '192.168.1.1',
    dns2: '223.5.5.5'
  });
  assert.equal(good.ok, true);
  assert.deepEqual(good.value, {
    mode: 'static',
    ip: '192.168.1.50',
    prefix: 24,
    gateway: '192.168.1.1',
    dns1: '192.168.1.1',
    dns2: '223.5.5.5'
  });

  assert.equal(validateNetworkConfig({ mode: 'dhcp' }).ok, true);

  assert.equal(validateNetworkConfig({
    mode: 'static', ip: '8.8.8.8', prefix: 24, gateway: '192.168.1.1'
  }).ok, false);

  assert.equal(validateNetworkConfig({
    mode: 'static', ip: '192.168.1.50', prefix: 24, gateway: '192.168.2.1'
  }).ok, false);

  assert.equal(validateNetworkConfig({
    mode: 'static', ip: '192.168.1.0', prefix: 24, gateway: '192.168.1.1'
  }).ok, false);

  assert.equal(validateNetworkConfig({
    mode: 'static', ip: '192.168.1.255', prefix: 24, gateway: '192.168.1.1'
  }).ok, false);

  assert.equal(validateNetworkConfig({
    mode: 'static', ip: '192.168.1.50', prefix: 24
  }).ok, false);

  assert.equal(validateNetworkConfig({
    mode: 'static', ip: '192.168.1.50', prefix: 7, gateway: '192.168.1.1'
  }).ok, false);

  assert.equal(validateNetworkConfig({
    mode: 'static', ip: '192.168.1.50', prefix: 24, gateway: '192.168.1.1', dns1: '999.1.1.1'
  }).ok, false);

  assert.equal(validateNetworkConfig({ mode: 'bogus' }).ok, false);
  assert.equal(validateNetworkConfig(null).ok, false);
});
