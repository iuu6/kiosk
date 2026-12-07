'use strict';

/**
 * 按客户/项目配置打包：
 *
 *   KIOSK_BUILD_PROFILE=kiosk.build.json bun run dist:win
 *
 * 配置优先级：环境变量 > 构建配置 > package.json 默认值。
 *
 * 可配置项：
 *   productName / appId / brandName / brandLetter / publicLabel
 *   windowTitle / adminTitle / configDirName / dataDir
 *   icon（PNG，建议 1024×1024）/ logo（PNG、SVG、JPG、WebP）
 *
 * 说明：
 * - 安装图标用于 Windows/macOS/Linux 安装包；
 * - 界面 Logo 会以 data URL 内嵌到 src/renderer/branding.js，
 *   打包完成后恢复原文件，不会污染源码；
 * - 配置文件默认写入可写的用户目录，dataDir 可指定安装包默认目录。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const profilePath = process.env.KIOSK_BUILD_PROFILE
  ? path.resolve(root, process.env.KIOSK_BUILD_PROFILE)
  : path.join(root, 'kiosk.build.json');

const profile = readJson(profilePath);
if (process.env.KIOSK_BUILD_PROFILE && !profile) {
  console.error(`[build] 找不到或无法解析构建配置: ${profilePath}`);
  process.exit(1);
}

function pick(envName, key, fallback) {
  const envValue = process.env[envName];
  if (envValue !== undefined && envValue !== '') return envValue;
  if (profile && profile[key] !== undefined && profile[key] !== '') return profile[key];
  return fallback;
}

const productName = pick('KIOSK_PRODUCT_NAME', 'productName', pkg.build.productName || pkg.name);
const appId = pick('KIOSK_APP_ID', 'appId', pkg.build.appId);
const brandName = pick('KIOSK_BRAND_NAME', 'brandName', '');
const brandLetter = pick('KIOSK_BRAND_LETTER', 'brandLetter', 'K');
const publicLabel = pick('KIOSK_PUBLIC_LABEL', 'publicLabel', '');
const windowTitle = pick('KIOSK_WINDOW_TITLE', 'windowTitle', '展台');
const adminTitle = pick('KIOSK_ADMIN_TITLE', 'adminTitle', '展台维护面板');
const configDirName = pick('KIOSK_CONFIG_DIR_NAME', 'configDirName', 'kiosk-admin');
const dataDir = pick('KIOSK_DEFAULT_DATA_DIR', 'dataDir', '');

const iconFile = path.resolve(root, pick('KIOSK_ICON', 'icon', 'build/icon.png'));
const logoSetting = pick('KIOSK_LOGO', 'logo', '');

if (!fs.existsSync(iconFile)) {
  console.error(`[build] 找不到安装图标: ${iconFile}`);
  process.exit(1);
}
if (path.extname(iconFile).toLowerCase() !== '.png') {
  console.error('[build] 安装图标必须是 PNG（建议 1024×1024）:', iconFile);
  process.exit(1);
}

function toDataUrl(file) {
  const absolute = path.resolve(root, file);
  if (!fs.existsSync(absolute)) {
    console.error(`[build] 找不到界面 Logo: ${absolute}`);
    process.exit(1);
  }
  const ext = path.extname(absolute).toLowerCase();
  const mime = ext === '.svg'
    ? 'image/svg+xml'
    : ext === '.jpg' || ext === '.jpeg'
      ? 'image/jpeg'
      : ext === '.webp'
        ? 'image/webp'
        : 'image/png';
  return `data:${mime};base64,${fs.readFileSync(absolute).toString('base64')}`;
}

const logoDataUrl = logoSetting ? toDataUrl(logoSetting) : '';

const brandingJsPath = path.join(root, 'src', 'renderer', 'branding.js');
const brandingJsonPath = path.join(root, 'src', 'main', 'branding.json');
const brandingJsBackup = fs.readFileSync(brandingJsPath);
const brandingJsonBackup = fs.readFileSync(brandingJsonPath);

const rendererBranding = {
  brandName,
  brandLetter,
  logo: logoDataUrl,
  publicLabel
};

const mainBranding = {
  brandName: brandName || '展台维护',
  brandLetter,
  windowTitle,
  adminTitle,
  publicLabel: publicLabel || 'EXHIBITION',
  configDirName,
  dataDir: dataDir || ''
};

const buildConfig = {
  ...pkg.build,
  productName,
  appId,
  directories: {
    ...(pkg.build.directories || {}),
    output: path.resolve(root, (pkg.build.directories && pkg.build.directories.output) || 'dist')
  },
  extraMetadata: {
    ...(pkg.build.extraMetadata || {}),
    productName
  },
  linux: { ...(pkg.build.linux || {}), icon: iconFile },
  win: { ...(pkg.build.win || {}), icon: iconFile },
  mac: { ...(pkg.build.mac || {}), icon: iconFile }
};

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run') || process.env.KIOSK_BUILD_DRY_RUN === '1';
const forwarded = args.filter((arg) => arg !== '--dry-run');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiosk-build-'));
const tempConfig = path.join(tempDir, 'electron-builder.json');

function cleanup() {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  try {
    fs.writeFileSync(brandingJsPath, brandingJsBackup);
  } catch {
    /* ignore */
  }
  try {
    fs.writeFileSync(brandingJsonPath, brandingJsonBackup);
  } catch {
    /* ignore */
  }
}

process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(143);
});

let exitCode = 0;
try {
  fs.writeFileSync(
    brandingJsPath,
    `'use strict';\n\nwindow.KIOSK_BRANDING = ${JSON.stringify(rendererBranding, null, 2)};\n`,
    'utf8'
  );
  fs.writeFileSync(brandingJsonPath, `${JSON.stringify(mainBranding, null, 2)}\n`, 'utf8');
  fs.writeFileSync(tempConfig, `${JSON.stringify(buildConfig, null, 2)}\n`, 'utf8');

  console.log('[build] 产品名   :', productName);
  console.log('[build] appId    :', appId);
  console.log('[build] 安装图标 :', iconFile);
  console.log('[build] 界面 Logo:', logoSetting ? path.resolve(root, logoSetting) : '(默认字母标)');
  console.log('[build] 配置目录 :', configDirName);
  console.log('[build] 默认数据目录:', dataDir || '(Electron userData)');

  if (dryRun) {
    console.log('[build] dry-run：配置已生成，未调用 electron-builder');
  } else {
    // 直接调用 electron-builder 的 CLI 入口，避免 Windows 上 .cmd/.exe shim
    // 的平台差异；Node 由 CI 的 setup-node 或本机环境提供。
    const cli = path.join(root, 'node_modules', 'electron-builder', 'cli.js');
    if (!fs.existsSync(cli)) {
      console.error('[build] 找不到 electron-builder，请先运行 bun install');
      exitCode = 1;
    } else {
      const nodeBin = process.env.KIOSK_NODE_BIN || 'node';
      const result = spawnSync(nodeBin, [cli, '--config', tempConfig, ...forwarded], {
        cwd: root,
        stdio: 'inherit',
        env: process.env
      });
      if (result.error) {
        if (result.error.code === 'ENOENT') {
          console.error('[build] 找不到 Node，请安装 Node ≥18 或设置 KIOSK_NODE_BIN');
        } else {
          console.error('[build] 调用 electron-builder 失败:', result.error.message);
        }
        exitCode = 1;
      } else {
        exitCode = result.status === null ? 1 : result.status;
      }
    }
  }
} catch (err) {
  console.error('[build] 打包失败:', err && err.stack ? err.stack : err);
  exitCode = 1;
} finally {
  cleanup();
}

process.exitCode = exitCode;
