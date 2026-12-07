'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LOGO_CANDIDATES = ['logo.svg', 'logo.png', 'logo.webp', 'logo.jpg', 'logo.jpeg'];
const MIME_BY_EXT = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};
const MAX_LOGO_BYTES = 4 * 1024 * 1024;

const ENV_FIELDS = {
  KIOSK_BRAND_NAME: 'brandName',
  KIOSK_BRAND_LETTER: 'brandLetter',
  KIOSK_PUBLIC_LABEL: 'publicLabel',
  KIOSK_WINDOW_TITLE: 'windowTitle',
  KIOSK_ADMIN_TITLE: 'adminTitle',
  KIOSK_LOGO: 'logo'
};

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function fileToDataUrl(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_LOGO_BYTES) return '';
    const mime = MIME_BY_EXT[path.extname(file).toLowerCase()];
    if (!mime) return '';
    return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
  } catch {
    return '';
  }
}

function resolveLogo(logoSetting, dataDir) {
  if (typeof logoSetting === 'string' && logoSetting.trim()) {
    if (logoSetting.startsWith('data:')) return logoSetting;
    const absolute = path.isAbsolute(logoSetting)
      ? logoSetting
      : path.join(dataDir || '', logoSetting);
    return fileToDataUrl(absolute);
  }
  return findDataDirLogo(dataDir);
}

function findDataDirLogo(dataDir) {
  if (!dataDir) return '';
  for (const name of LOGO_CANDIDATES) {
    const file = path.join(dataDir, name);
    if (fs.existsSync(file)) {
      const dataUrl = fileToDataUrl(file);
      if (dataUrl) return dataUrl;
    }
  }
  return '';
}

/**
 * 运行时品牌解析。
 *
 * 优先级：环境变量 > <数据目录>/branding.json > 打包时的 branding.json。
 * 数据目录里的 logo.svg / logo.png / logo.webp / logo.jpg 会自动读取；
 * branding.json 里的 logo 也可以写成相对数据目录的路径或 data URL。
 *
 * 注意：安装包图标、产品名、appId 属于安装器元数据，仍然只能在构建时决定。
 */
function resolveRuntimeBranding(options = {}) {
  const baseBranding = options.baseBranding || {};
  const dataDir = options.dataDir || '';
  const env = options.env || process.env;

  const overrides = dataDir ? readJson(path.join(dataDir, 'branding.json')) : null;
  const merged = {
    ...baseBranding,
    ...(overrides || {})
  };

  let logoFromEnv = '';
  for (const [envName, field] of Object.entries(ENV_FIELDS)) {
    if (env[envName] !== undefined && env[envName] !== '') {
      merged[field] = env[envName];
      if (field === 'logo') logoFromEnv = env[envName];
    }
  }

  merged.brandName = typeof merged.brandName === 'string' ? merged.brandName : '';
  merged.brandLetter = typeof merged.brandLetter === 'string' && merged.brandLetter.trim()
    ? merged.brandLetter.trim().slice(0, 2)
    : 'K';
  merged.publicLabel = typeof merged.publicLabel === 'string' ? merged.publicLabel : '';
  merged.windowTitle = typeof merged.windowTitle === 'string' && merged.windowTitle.trim()
    ? merged.windowTitle
    : '展台';
  merged.adminTitle = typeof merged.adminTitle === 'string' && merged.adminTitle.trim()
    ? merged.adminTitle
    : '展台维护面板';

  // Logo 优先级：环境变量 > branding.json 显式 logo > 数据目录自动识别 > 打包时 logo。
  if (logoFromEnv) {
    merged.logo = resolveLogo(logoFromEnv, dataDir);
  } else if (overrides && Object.prototype.hasOwnProperty.call(overrides, 'logo')) {
    merged.logo = resolveLogo(overrides.logo, dataDir);
  } else {
    merged.logo = findDataDirLogo(dataDir)
      || (typeof merged.logo === 'string' ? merged.logo : '');
  }

  // configDirName / dataDir 在运行时已经确定，不能在这里更改。
  return merged;
}

/** 只返回可安全暴露给渲染进程的品牌字段。 */
function rendererBranding(branding) {
  const source = branding || {};
  return {
    brandName: typeof source.brandName === 'string' ? source.brandName : '',
    brandLetter: typeof source.brandLetter === 'string' ? source.brandLetter : 'K',
    logo: typeof source.logo === 'string' ? source.logo : '',
    publicLabel: typeof source.publicLabel === 'string' ? source.publicLabel : ''
  };
}

module.exports = {
  resolveRuntimeBranding,
  rendererBranding,
  fileToDataUrl,
  MAX_LOGO_BYTES
};
