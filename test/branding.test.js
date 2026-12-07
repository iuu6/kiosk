'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveRuntimeBranding, rendererBranding } = require('../src/main/lib/branding');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('运行时 branding.json 覆盖打包默认值', () => {
  const dir = tempDir('kiosk-branding-');
  try {
    fs.writeFileSync(path.join(dir, 'branding.json'), JSON.stringify({
      brandName: 'Acme 展台',
      brandLetter: 'A',
      publicLabel: 'ACME',
      windowTitle: 'Acme 展台',
      adminTitle: 'Acme 维护'
    }));

    const result = resolveRuntimeBranding({
      baseBranding: {
        brandName: '默认',
        brandLetter: 'K',
        publicLabel: 'EXHIBITION',
        logo: '',
        windowTitle: '展台',
        adminTitle: '展台维护面板'
      },
      dataDir: dir,
      env: {}
    });

    assert.equal(result.brandName, 'Acme 展台');
    assert.equal(result.brandLetter, 'A');
    assert.equal(result.publicLabel, 'ACME');
    assert.equal(result.windowTitle, 'Acme 展台');
    assert.equal(result.adminTitle, 'Acme 维护');

    const renderer = rendererBranding(result);
    assert.deepEqual(Object.keys(renderer).sort(), ['brandLetter', 'brandName', 'logo', 'publicLabel']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自动读取数据目录中的 logo 文件并转为 data URL', () => {
  const dir = tempDir('kiosk-branding-logo-');
  try {
    fs.writeFileSync(path.join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const result = resolveRuntimeBranding({
      // 打包时已有 Logo 时，数据目录里的 logo 文件仍然优先。
      baseBranding: { brandName: '', brandLetter: 'K', logo: 'data:image/png;base64,OLD', publicLabel: '' },
      dataDir: dir,
      env: {}
    });
    assert.match(result.logo, /^data:image\/svg\+xml;base64,/);
    assert.notEqual(result.logo, 'data:image/png;base64,OLD');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('branding.json 中的 logo 相对路径按数据目录解析', () => {
  const dir = tempDir('kiosk-branding-path-');
  try {
    fs.mkdirSync(path.join(dir, 'brand'));
    fs.writeFileSync(path.join(dir, 'brand', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(dir, 'branding.json'), JSON.stringify({ logo: 'brand/logo.png' }));

    const result = resolveRuntimeBranding({
      baseBranding: { brandName: '', brandLetter: 'K', logo: 'data:image/png;base64,OLD', publicLabel: '' },
      dataDir: dir,
      env: {}
    });
    assert.match(result.logo, /^data:image\/png;base64,/);
    assert.notEqual(result.logo, 'data:image/png;base64,OLD');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('非法 branding.json 回退默认值，环境变量优先', () => {
  const dir = tempDir('kiosk-branding-bad-');
  try {
    fs.writeFileSync(path.join(dir, 'branding.json'), '{not-json');
    const result = resolveRuntimeBranding({
      baseBranding: { brandName: '默认', brandLetter: 'K', logo: '', publicLabel: '' },
      dataDir: dir,
      env: { KIOSK_BRAND_NAME: 'Env 展台' }
    });
    assert.equal(result.brandName, 'Env 展台');
    assert.equal(result.brandLetter, 'K');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
