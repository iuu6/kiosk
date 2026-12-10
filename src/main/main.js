'use strict';

const {
  app,
  BrowserWindow,
  ipcMain,
  session,
  globalShortcut,
  dialog,
  screen,
  powerSaveBlocker
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');

// 打包时由 scripts/build.js 覆盖；用于每个安装包的品牌与默认数据目录。
let branding = {};
try {
  branding = require('./branding.json');
} catch {
  branding = {};
}

const CONFIG_DIR_NAME = String(branding.configDirName || 'kiosk-admin');
try {
  // 在首次调用 app.getPath('userData') 之前设置，决定默认配置目录名；
  // 不改变 app 显示名称，避免影响窗口类名/菜单。
  app.setPath('userData', path.join(app.getPath('appData'), CONFIG_DIR_NAME));
} catch {
  /* ignore */
}

const { ConfigStore } = require('./lib/config-store');
const { AuditLog } = require('./lib/audit');
const { resolveRuntimeBranding, rendererBranding } = require('./lib/branding');
const { hashPin, verifyPin, isValidPinFormat, PinGuard } = require('./lib/pin');
const { validateServerUrl, validateNetworkConfig, isSameSiteUrl } = require('./lib/validate');
const { checkHttp } = require('./lib/reachability');
const { NetworkService } = require('./system/network');
const { PowerService } = require('./system/power');
const { EdgeSwipeService } = require('./system/edge-swipe');
const { PrivilegedHelperClient } = require('./system/privileged-helper');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const PRELOAD_DIR = path.join(__dirname, '..', 'preload');
const LOCAL_PAGE = path.join(RENDERER_DIR, 'public', 'index.html');
const ADMIN_PAGE = path.join(RENDERER_DIR, 'admin', 'index.html');
const ERROR_PAGE = path.join(RENDERER_DIR, 'error', 'index.html');

const SESSION_MS = 5 * 60 * 1000;
const ROLLBACK_MS = 60 * 1000;
const WATCHDOG_MS = 30 * 1000;
const RECONNECT_MS = 8 * 1000;
const LOAD_TIMEOUT_MS = 25 * 1000;

function parseHour(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
}
function parseMinute(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 59 ? n : null;
}

// 可选：每天固定时间重启一次，缓解 Electron 长时间运行的缓存/内存增长。
// 默认关闭；现场可用 KIOSK_DAILY_RESTART_HOUR=3 KIOSK_DAILY_RESTART_MINUTE=30 开启。
const DAILY_RESTART_HOUR = parseHour(process.env.KIOSK_DAILY_RESTART_HOUR);
const DAILY_RESTART_MINUTE = parseMinute(process.env.KIOSK_DAILY_RESTART_MINUTE) ?? 0;

const cliFlags = {
  kiosk: process.argv.includes('--kiosk') || process.env.KIOSK_KIOSK === '1',
  // 生产环境默认真实执行；安全模式仅用于本地开发/演练。
  safeMode: process.argv.includes('--safe-mode') || process.env.KIOSK_SAFE_MODE === '1',
  allowSystem: process.argv.includes('--allow-system') || process.env.KIOSK_ALLOW_SYSTEM === '1'
};

let configStore = null;
let audit = null;
let networkService = null;
let powerService = null;
let edgeSwipeService = null;
let pinGuard = null;

let mainWindow = null;
let adminWindow = null;
let adminSession = null;
let networkPending = null;
let watchdog = null;
let reconnectTimer = null;
let allowSystem = false;
let currentMode = 'local'; // local | server | standby
let quitting = false;
let forcedQuit = false;
let foregroundTimer = null;

// 稳定性相关状态
let creatingMainWindow = false;
let mainRendererCrashCount = 0;
let loadAttempt = 0;
let watchdogBusy = false;
let unresponsiveTimer = null;
let resolvedDataDir = null;
let resolvedDataDirTemporary = false;
let runtimeBranding = null;
let displaySleepBlockerId = null;
let dailyRestartTimer = null;

const ok = (data) => ({ ok: true, data });
const fail = (error, data = null) => ({ ok: false, error, data });

// ---------------------------------------------------------------------------
// 进程兜底：展台进程必须优先存活，任何漏网的异常只记录、不退出
// ---------------------------------------------------------------------------

function describeError(err) {
  if (!err) return 'unknown';
  return String(err.stack || err.message || err).slice(0, 400);
}

process.on('uncaughtException', (err) => {
  console.error('[kiosk] 未捕获异常（进程继续运行）:', describeError(err));
  try {
    audit?.add({
      action: 'app.exception',
      result: 'failed',
      params: { message: String(err && err.message ? err.message : err).slice(0, 200) },
      source: 'main'
    });
  } catch {
    /* 审计失败也不能影响存活 */
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[kiosk] 未处理的 Promise 拒绝（进程继续运行）:', describeError(reason));
  try {
    audit?.add({
      action: 'app.rejection',
      result: 'failed',
      params: { message: String(reason && reason.message ? reason.message : reason).slice(0, 200) },
      source: 'main'
    });
  } catch {
    /* ignore */
  }
});

function isKioskMode() {
  return cliFlags.kiosk || Boolean(configStore && configStore.get().kioskMode);
}

function currentBranding() {
  return runtimeBranding || branding;
}

function devToolsEnabled() {
  return !app.isPackaged || process.env.KIOSK_DEVTOOLS === '1';
}

// ---------------------------------------------------------------------------
// 配置目录
// 安装目录在 Windows Program Files / Linux 只读包中通常不可写，
// 因此配置永远写到可写的用户目录；也允许按安装包或启动参数覆盖。
// ---------------------------------------------------------------------------

function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析配置目录。
 *
 * 显式指定（--data-dir / KIOSK_DATA_DIR / KIOSK_CONFIG_DIR / 构建期 dataDir）
 * 如果不可写会直接启动失败，而不是静默换目录——否则 D 盘掉线时会悄悄用新目录，
 * 服务器地址和 PIN 看起来像被重置了。
 *
 * 只有全部使用默认目录时才逐级回退；落到系统临时目录会标记为“临时”，
 * 管理面板会明确提示数据可能在重启后丢失。
 */
function resolveDataDir() {
  const cliArg = process.argv.find((arg) => arg.startsWith('--data-dir='));
  const explicit = [];

  if (cliArg) explicit.push(cliArg.slice('--data-dir='.length));
  if (process.env.KIOSK_DATA_DIR) explicit.push(process.env.KIOSK_DATA_DIR);
  if (process.env.KIOSK_CONFIG_DIR) explicit.push(process.env.KIOSK_CONFIG_DIR);
  if (branding.dataDir) explicit.push(branding.dataDir);

  const fallback = [
    app.getPath('userData'),
    path.join(os.homedir(), `.${CONFIG_DIR_NAME}`)
  ];
  const temporary = path.join(os.tmpdir(), CONFIG_DIR_NAME);

  const normalize = (list) => {
    const seen = new Set();
    const out = [];
    for (const candidate of list) {
      if (!candidate || typeof candidate !== 'string') continue;
      const absolute = path.resolve(candidate);
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      out.push(absolute);
    }
    return out;
  };

  const explicitDirs = normalize(explicit);
  if (explicitDirs.length) {
    for (const dir of explicitDirs) {
      if (isWritableDir(dir)) return { dir, temporary: false };
      console.warn('[kiosk] 指定的配置目录不可写:', dir);
    }
    throw new Error(
      `指定的数据目录不可写：${explicitDirs.join(', ')}\n` +
      '请检查磁盘是否挂载、路径权限是否正确；为避免静默丢失配置，程序不会自动改用其它目录。'
    );
  }

  for (const dir of normalize(fallback)) {
    if (isWritableDir(dir)) return { dir, temporary: false };
    console.warn('[kiosk] 配置目录不可写，已跳过:', dir);
  }

  if (isWritableDir(temporary)) {
    console.warn('[kiosk] 警告：正在使用临时目录保存配置，重启后可能丢失:', temporary);
    return { dir: temporary, temporary: true };
  }

  throw new Error('找不到可写的配置目录');
}

// ---------------------------------------------------------------------------
// 展台前台保持
// ---------------------------------------------------------------------------

/**
 * Kiosk 模式下尽量让展台窗口保持可见、置顶、有焦点：
 * - 使用 screen-saver 置顶层级，压住普通弹窗和任务栏；
 * - 周期检查最小化/隐藏/失焦并恢复；
 * - 管理窗口打开时不抢焦点，避免影响输入框和系统对话框。
 *
 * 注意：UAC 安全桌面、系统蓝屏等 Windows 受保护界面无法被覆盖，这是预期行为。
 */
function activeKioskWindow() {
  if (quitting) return null;
  if (adminWindow && !adminWindow.isDestroyed() && adminWindow.isVisible()) return null;
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  return null;
}

function enforceKioskBounds(win) {
  if (!win || win.isDestroyed() || win.__kioskEnforcing) return;
  try {
    // 使用窗口当前所在显示器，而不是永远铺主屏；多屏部署时窗口被移到哪块屏
    // 就铺满哪块屏，不会被强行拉回主屏。
    const display = screen.getDisplayMatching(win.getBounds());
    const target = display.bounds;
    const bounds = win.getBounds();

    const sizeWrong =
      Math.abs(bounds.width - target.width) > 2 ||
      Math.abs(bounds.height - target.height) > 2;
    const posWrong =
      Math.abs(bounds.x - target.x) > 2 ||
      Math.abs(bounds.y - target.y) > 2;

    if (!sizeWrong && !posWrong && win.isFullScreen()) return;

    win.__kioskEnforcing = true;
    try {
      win.setFullScreen(false);
      win.setBounds(target);
      win.setFullScreen(true);
    } finally {
      // 吸收 setFullScreen 触发的同步 resize/move 事件，避免递归
      setTimeout(() => {
        if (win && !win.isDestroyed()) win.__kioskEnforcing = false;
      }, 500);
    }
  } catch (err) {
    console.warn('[kiosk] 强制全屏失败:', err && err.message ? err.message : err);
  }
}

function holdForeground() {
  if (!isKioskMode() || quitting) return;

  try {
    // 强制所有 kiosk 窗口回到整屏全屏状态，防止窗口管理器拖拽还原/缩放
    for (const win of [mainWindow, adminWindow]) {
      if (!win || win.isDestroyed()) continue;
      try {
        if (win.isMinimized()) win.restore();
        if (!win.isVisible()) win.show();
        enforceKioskBounds(win);
      } catch (err) {
        console.warn('[kiosk] 窗口恢复失败:', err && err.message ? err.message : err);
      }
    }

    const win = activeKioskWindow();
    if (!win) return;
    if (!win.isFocused()) {
      win.focus();
      win.moveTop();
    }
  } catch (err) {
    console.warn('[kiosk] 前台保持失败:', err && err.message ? err.message : err);
  }
}

/** 显示器分辨率/数量变化后重新铺满。 */
function scheduleBoundsEnforce() {
  if (!isKioskMode() || quitting) return;
  setTimeout(() => {
    if (quitting) return;
    for (const win of [mainWindow, adminWindow]) {
      if (win && !win.isDestroyed()) enforceKioskBounds(win);
    }
  }, 350);
}

/** 锁死 kiosk 窗口：全屏、不可缩放、无菜单、不可最大化。 */
function lockKioskWindow(win) {
  if (!win || win.isDestroyed()) return;

  win.removeMenu();
  win.setMenuBarVisibility(false);
  win.setFullScreen(true);
  win.setKiosk(true);
  win.setResizable(false);
  win.setMaximizable(false);
  win.setMinimizable(false);
  try {
    win.setSkipTaskbar(true);
  } catch {
    /* 部分 Linux 窗口管理器不支持，忽略 */
  }
  if (typeof win.setClosable === 'function') {
    try {
      win.setClosable(false);
    } catch {
      /* Linux 不支持，close 事件已经拦截 */
    }
  }

  win.on('leave-full-screen', () => {
    if (quitting || !win || win.isDestroyed() || win.__kioskEnforcing) return;
    // 某些窗口管理器会把拖拽还原成普通窗口，立刻回到全屏
    setImmediate(() => {
      if (!quitting && win && !win.isDestroyed()) {
        win.setFullScreen(true);
      }
    });
  });

  win.on('resize', () => {
    if (quitting || !win || win.isDestroyed()) return;
    enforceKioskBounds(win);
  });

  win.on('move', () => {
    if (quitting || !win || win.isDestroyed()) return;
    enforceKioskBounds(win);
  });
}

function restoreMainTopmost() {
  if (!isKioskMode() || quitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.moveTop();
}

// ---------------------------------------------------------------------------
// 窗口安全边界
// ---------------------------------------------------------------------------

function localFileFromUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'file:') return null;
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

function samePath(a, b) {
  if (!a || !b) return false;
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function isAllowedNavigation(rawUrl, kind) {
  if (kind === 'admin') {
    return samePath(localFileFromUrl(rawUrl), ADMIN_PAGE);
  }

  // 本地待机页始终允许。
  const filePath = localFileFromUrl(rawUrl);
  if (samePath(filePath, LOCAL_PAGE) || samePath(filePath, ERROR_PAGE)) return true;

  // 远程页面只允许停留在配置的服务器站点内。否则访客点一个外链就能把展台
  // 带到任意网站，而且因为没有地址栏很难自行回来。
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  const cfg = configStore ? configStore.get() : null;
  if (!cfg || !cfg.serverUrl) return false;
  return isSameSiteUrl(rawUrl, cfg.serverUrl);
}

/** 公共页只有 openAdmin / retry；管理窗口的 preload 才包含危险动作。 */
function hardenWebContents(webContents, kind) {
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  webContents.on('will-attach-webview', (event) => event.preventDefault());
  webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url, kind)) {
      event.preventDefault();
      audit?.add({
        action: 'navigation.blocked',
        result: 'blocked',
        params: { url: String(url).slice(0, 200) },
        source: kind
      });
    }
  });
  webContents.on('will-redirect', (event, url) => {
    if (!isAllowedNavigation(url, kind)) event.preventDefault();
  });

  // 远程页面可能设置 beforeunload 阻止刷新/切页，展台必须能自行恢复。
  webContents.on('will-prevent-unload', (event) => event.preventDefault());

  // Kiosk 下屏蔽 Chromium 层面的退出/重载/开发者工具快捷键。
  // 注意：Alt+Tab、Super、Ctrl+Alt+Del、Ctrl+Alt+F* 等由操作系统处理，
  // 应用无法拦截，必须靠 OS 级 kiosk 配置。
  webContents.on('before-input-event', (event, input) => {
    if (!isKioskMode() || quitting) return;
    if (input.type !== 'keyDown') return;

    const key = String(input.key || '').toLowerCase();
    const ctrl = input.control || input.meta;
    const alt = input.alt;
    const shift = input.shift;

    const blocked =
      key === 'f5' ||
      key === 'f11' ||
      key === 'f12' ||
      (alt && (key === 'f4' || key === 'space' || key === 'arrowleft' || key === 'arrowright' ||
               key === 'left' || key === 'right')) ||
      (ctrl && (key === 'q' || key === 'w' || key === 'r' || key === 'n' ||
                key === 't' || key === 'p' || key === 'o' || key === 's' ||
                key === 'f4' || key === 'f5')) ||
      (ctrl && shift && (key === 'i' || key === 'j' || key === 'c' ||
                         key === 'r' || key === 'q' || key === 'w' ||
                         key === 'f5' || key === 'escape'));

    if (blocked) event.preventDefault();
  });
}

function isMainSender(event) {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !mainWindow.webContents.isDestroyed() &&
    event.sender.id === mainWindow.webContents.id
  );
}

function isAdminSender(event) {
  return Boolean(
    adminWindow &&
    !adminWindow.isDestroyed() &&
    !adminWindow.webContents.isDestroyed() &&
    event.sender.id === adminWindow.webContents.id
  );
}

function requireAdminSession(event, options = {}) {
  if (!isAdminSender(event)) return fail('FORBIDDEN', { message: '非管理窗口调用' });
  if (!adminSession) return fail('NO_SESSION', { message: '会话已过期，请重新输入 PIN' });
  // 仍在使用默认 PIN 时，除“修改 PIN”外禁止调用任何维护能力（关闭窗口不走这里），
  // 避免现场直接拿默认 PIN 操作网络、电源或退出展台。
  if (!options.allowDefaultPin && configStore && configStore.get().pinIsDefault) {
    return fail('NEED_PIN_CHANGE', { message: '请先修改默认 PIN，再使用其它维护功能' });
  }
  return null;
}

// ---------------------------------------------------------------------------
// 会话
// ---------------------------------------------------------------------------

function scheduleSessionTimeout() {
  if (!adminSession) return;
  if (adminSession.timer) clearTimeout(adminSession.timer);
  adminSession.timer = setTimeout(() => {
    audit?.add({ action: 'session.timeout', result: 'ok', source: 'auto' });
    if (adminWindow && !adminWindow.isDestroyed()) adminWindow.close();
  }, SESSION_MS);
}

function createAdminSession() {
  clearAdminSession();
  adminSession = { expiresAt: Date.now() + SESSION_MS, timer: null };
  scheduleSessionTimeout();
}

function touchAdminSession() {
  if (!adminSession) return;
  adminSession.expiresAt = Date.now() + SESSION_MS;
  scheduleSessionTimeout();
}

function clearAdminSession() {
  if (adminSession && adminSession.timer) clearTimeout(adminSession.timer);
  adminSession = null;
}

// ---------------------------------------------------------------------------
// 页面加载
// ---------------------------------------------------------------------------

async function loadLocalPage(file, mode, query) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  currentMode = mode;
  const options = query ? { query } : undefined;
  await mainWindow.loadFile(file, options);
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer || quitting) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      const cfg = configStore.get();
      if (!cfg.serverUrl) {
        clearReconnect();
        return;
      }
      if (!mainWindow || mainWindow.isDestroyed()) {
        ensureMainWindow().catch(() => {});
        return;
      }

      const result = await checkHttp(cfg.serverUrl, {
        timeoutMs: 4000,
        allowInsecureTls: cfg.allowInsecureTls
      }).catch(() => ({ ok: false }));

      if (result.ok) {
        audit?.add({
          action: 'server.recovered',
          result: 'ok',
          params: { url: cfg.serverUrl },
          source: 'auto'
        });
        await loadPublicPage().catch(() => {});
      } else {
        scheduleReconnect();
      }
    } catch (err) {
      console.warn('[main] 自动重连失败:', err && err.message ? err.message : err);
      scheduleReconnect();
    }
  }, RECONNECT_MS);
}

async function loadPublicPage() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const cfg = configStore.get();
  const serverUrl = cfg.serverUrl;
  if (!serverUrl) {
    loadAttempt += 1;
    clearReconnect();
    await loadLocalPage(LOCAL_PAGE, 'local');
    return;
  }

  currentMode = 'server';
  const attempt = ++loadAttempt;
  let timer = null;
  try {
    await Promise.race([
      mainWindow.loadURL(serverUrl),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const timeoutError = new Error('LOAD_TIMEOUT');
          timeoutError.code = 'LOAD_TIMEOUT';
          reject(timeoutError);
        }, LOAD_TIMEOUT_MS);
      })
    ]);
    if (attempt !== loadAttempt) return;
    clearReconnect();
  } catch (err) {
    if (attempt !== loadAttempt) return;
    console.warn(
      '[main] 服务器页面加载失败:',
      err && (err.code || err.message) ? (err.code || err.message) : err
    );
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.stop();
    } catch {
      /* 忽略停止导航失败 */
    }
    if (err && err.code === 'LOAD_TIMEOUT') {
      audit?.add({
        action: 'page.load-timeout',
        result: 'failed',
        params: { url: serverUrl },
        source: 'kiosk'
      });
    }
    await showStandbyPage();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 服务器不可达时不再展示错误页，而是回到本地时钟待机页，
 * 后台每 RECONNECT_MS 自动探测，恢复后自动加载服务器页面。
 * 现场人员不需要任何手动操作。
 */
async function showStandbyPage() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // 使仍在进行中的服务器加载失效，避免慢响应在待机页之后又把页面切走。
  loadAttempt += 1;
  if (currentMode === 'standby') {
    scheduleReconnect();
    return;
  }
  currentMode = 'standby';
  try {
    await mainWindow.loadFile(LOCAL_PAGE);
  } catch (err) {
    console.error('[main] 加载待机页失败:', err && err.message ? err.message : err);
  }
  scheduleReconnect();
}

function reloadPublicSoon(delayMs = 600) {
  if (quitting || !configStore.get().serverUrl) return;
  setTimeout(() => {
    if (quitting) return;
    loadPublicPage().catch(() => {});
  }, delayMs);
}

// ---------------------------------------------------------------------------
// 主窗口 / 管理窗口
// ---------------------------------------------------------------------------

async function ensureMainWindow() {
  if (quitting) return;
  if (mainWindow && !mainWindow.isDestroyed()) return;
  if (creatingMainWindow) return;
  creatingMainWindow = true;
  try {
    await createMainWindow();
  } catch (err) {
    console.error('[kiosk] 重建展台窗口失败:', describeError(err));
  } finally {
    creatingMainWindow = false;
  }
}

/** 渲染进程崩溃/无响应后的恢复，带退避；连续失败则重建整个窗口。 */
function scheduleRendererRecovery(reason) {
  if (quitting) return;
  mainRendererCrashCount += 1;
  const attempt = mainRendererCrashCount;
  const delay = Math.min(1000 * 2 ** Math.min(attempt - 1, 4), 15000);
  console.warn(`[main] 渲染进程恢复 #${attempt}（${reason}），${delay}ms 后重试`);

  setTimeout(() => {
    if (quitting) return;
    if (!mainWindow || mainWindow.isDestroyed()) {
      ensureMainWindow().catch(() => {});
      return;
    }

    if (attempt >= 4) {
      console.warn('[main] 渲染进程连续崩溃，重建展台窗口');
      const stale = mainWindow;
      mainWindow = null;
      try {
        stale.destroy();
      } catch {
        /* ignore */
      }
      ensureMainWindow().catch(() => {});
      return;
    }

    try {
      mainWindow.reload();
    } catch (err) {
      console.warn('[main] 重新加载失败，重建窗口:', describeError(err));
      const stale = mainWindow;
      mainWindow = null;
      try {
        stale.destroy();
      } catch {
        /* ignore */
      }
      ensureMainWindow().catch(() => {});
    }
  }, delay);
}

async function createMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return;
  const kiosk = isKioskMode();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    kiosk,
    fullscreen: kiosk,
    frame: !kiosk,
    autoHideMenuBar: true,
    backgroundColor: '#08090b',
    title: currentBranding().windowTitle || '展台',
    webPreferences: {
      preload: path.join(PRELOAD_DIR, 'public.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
      backgroundThrottling: false,
      devTools: devToolsEnabled()
    }
  });

  mainWindow.setMenuBarVisibility(false);
  hardenWebContents(mainWindow.webContents, 'kiosk');

  if (kiosk) {
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    lockKioskWindow(mainWindow);

    // 失焦后稍等再抢回来，避免和管理窗口/系统弹窗互相抖动
    mainWindow.on('blur', () => {
      if (!quitting) setTimeout(holdForeground, 150);
    });

    mainWindow.on('minimize', (event) => {
      if (!quitting) {
        event.preventDefault();
        mainWindow.restore();
        mainWindow.focus();
      }
    });

    mainWindow.on('hide', () => {
      if (!quitting) setTimeout(holdForeground, 50);
    });

    // Kiosk 下禁止 Alt+F4 / 关闭按钮，退出只能走管理面板
    mainWindow.on('close', (event) => {
      if (!quitting) event.preventDefault();
    });
  }

  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const contents = mainWindow.webContents;
    // 页面稳定存活一段时间后才清零崩溃计数，避免“加载即崩溃”死循环。
    setTimeout(() => {
      if (!quitting && !contents.isDestroyed()) mainRendererCrashCount = 0;
    }, 30000);
    if (isKioskMode() && !quitting) {
      try {
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        enforceKioskBounds(mainWindow);
      } catch {
        /* ignore */
      }
    }
  });

  mainWindow.on('responsive', () => {
    if (unresponsiveTimer) {
      clearTimeout(unresponsiveTimer);
      unresponsiveTimer = null;
    }
    mainRendererCrashCount = 0;
  });

  // 远程页面卡死：先观察，持续无响应再强制重启渲染进程。
  mainWindow.on('unresponsive', () => {
    console.warn('[main] 页面无响应');
    audit?.add({ action: 'page.unresponsive', result: 'failed', source: 'kiosk' });
    if (unresponsiveTimer) clearTimeout(unresponsiveTimer);
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null;
      if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
      console.warn('[main] 页面持续无响应，强制重启渲染进程');
      try {
        mainWindow.webContents.forcefullyCrashRenderer();
      } catch {
        scheduleRendererRecovery('unresponsive');
      }
    }, 10000);
  });

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (currentMode === 'standby') return;
    console.warn('[main] 页面加载失败:', errorCode, errorDescription, validatedURL);
    audit?.add({
      action: 'page.load-failed',
      result: 'failed',
      params: { code: errorCode, url: String(validatedURL || '').slice(0, 200) },
      source: 'kiosk'
    });
    showStandbyPage().catch(() => {});
  });

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    console.warn('[main] 渲染进程退出:', details.reason);
    audit?.add({
      action: 'page.renderer-gone',
      result: 'failed',
      params: { reason: String(details.reason || 'unknown') },
      source: 'kiosk'
    });
    if (details.reason === 'clean-exit') return;
    scheduleRendererRecovery(details.reason);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    clearReconnect();
    if (adminWindow && !adminWindow.isDestroyed()) adminWindow.close();
    if (!quitting) setTimeout(() => ensureMainWindow().catch(() => {}), 800);
  });

  await loadPublicPage();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
}

function openAdminWindow() {
  if (adminWindow && !adminWindow.isDestroyed()) {
    adminWindow.show();
    adminWindow.focus();
    return ok({ alreadyOpen: true });
  }

  clearAdminSession();
  const kiosk = isKioskMode();

  // 管理窗口打开期间主窗口让出置顶和焦点，避免抢输入
  if (kiosk && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(false);
  }

  adminWindow = new BrowserWindow({
    width: 1180,
    height: 840,
    minWidth: 900,
    minHeight: 640,
    show: false,
    fullscreen: kiosk,
    alwaysOnTop: kiosk,
    autoHideMenuBar: true,
    backgroundColor: '#08090b',
    title: currentBranding().adminTitle || '展台维护面板',
    webPreferences: {
      preload: path.join(PRELOAD_DIR, 'admin.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
      backgroundThrottling: false,
      devTools: devToolsEnabled()
    }
  });

  adminWindow.setMenuBarVisibility(false);
  hardenWebContents(adminWindow.webContents, 'admin');
  if (kiosk) {
    adminWindow.setAlwaysOnTop(true, 'screen-saver');
    lockKioskWindow(adminWindow);
  }

  adminWindow.once('ready-to-show', () => {
    if (!adminWindow || adminWindow.isDestroyed()) return;
    adminWindow.show();
    adminWindow.focus();
    adminWindow.moveTop();
  });

  adminWindow.on('closed', () => {
    adminWindow = null;
    clearAdminSession();
    restoreMainTopmost();
  });

  // 管理面板渲染进程崩溃时自动恢复；连续崩溃则关闭面板回到展台。
  let adminCrashCount = 0;
  adminWindow.on('responsive', () => {
    adminCrashCount = 0;
  });
  adminWindow.webContents.on('render-process-gone', (event, details) => {
    if (details.reason === 'clean-exit' || quitting) return;
    adminCrashCount += 1;
    console.warn('[admin] 渲染进程退出:', details.reason, `(${adminCrashCount}/3)`);
    if (adminCrashCount >= 3) {
      if (adminWindow && !adminWindow.isDestroyed()) adminWindow.close();
      return;
    }
    setTimeout(() => {
      if (quitting || !adminWindow || adminWindow.isDestroyed()) return;
      try {
        adminWindow.reload();
      } catch (err) {
        console.error('[admin] 重新加载失败:', describeError(err));
      }
    }, 800 * adminCrashCount);
  });
  adminWindow.on('unresponsive', () => {
    console.warn('[admin] 管理面板无响应，尝试重新加载');
    if (quitting || !adminWindow || adminWindow.isDestroyed()) return;
    try {
      adminWindow.reload();
    } catch {
      /* ignore */
    }
  });

  // 管理窗口失焦时同样抢回前台（例如普通弹窗抢焦点）
  adminWindow.on('blur', () => {
    if (!kiosk || quitting) return;
    setTimeout(() => {
      if (!adminWindow || adminWindow.isDestroyed() || !adminWindow.isVisible()) return;
      adminWindow.show();
      adminWindow.focus();
      adminWindow.moveTop();
    }, 150);
  });

  adminWindow.loadFile(ADMIN_PAGE).catch((err) => {
    console.error('[admin] 加载管理面板失败:', err.message);
  });

  audit?.add({ action: 'admin.open', result: 'ok', source: 'local' });
  return ok({ alreadyOpen: false });
}

// ---------------------------------------------------------------------------
// 网络回滚
// ---------------------------------------------------------------------------

function normalizeSnapshot(info) {
  const mode = info && (info.mode === 'dhcp' || info.mode === 'static')
    ? info.mode
    : (info && info.ip ? 'static' : 'dhcp');
  return {
    mode,
    ip: info?.ip || '',
    prefix: Number.isInteger(info?.prefix) ? info.prefix : 24,
    gateway: info?.gateway || '',
    dns1: info?.dns?.[0] || '',
    dns2: info?.dns?.[1] || ''
  };
}

function rollbackTarget(snapshot) {
  if (snapshot && snapshot.mode === 'static') {
    const validated = validateNetworkConfig(snapshot);
    if (validated.ok) return validated.value;
  }
  return { mode: 'dhcp' };
}

async function rollbackPendingNetwork(reason) {
  if (!networkPending) return null;
  const pending = networkPending;
  networkPending = null;
  if (pending.timer) clearTimeout(pending.timer);

  const target = rollbackTarget(pending.previous);
  let result = null;
  let error = null;
  try {
    result = await networkService.apply(target);
  } catch (err) {
    error = err.message || String(err);
  }

  configStore.update((data) => {
    if (data.network) data.network.pendingRollback = null;
  });

  audit?.add({
    action: 'network.rollback',
    result: error ? 'failed' : (result?.simulated ? 'simulated' : 'ok'),
    params: { reason, mode: target.mode, ip: target.ip || null, error },
    source: reason === 'auto' ? 'auto' : 'admin'
  });

  if (adminWindow && !adminWindow.isDestroyed()) {
    adminWindow.webContents.send('admin:network-rolled-back', {
      reason,
      error,
      simulated: Boolean(result?.simulated),
      target
    });
  }
  reloadPublicSoon();
  return { error, simulated: Boolean(result?.simulated), target };
}

function recoverPendingNetworkChange() {
  const pending = configStore.get().network?.pendingRollback;
  if (!pending || !pending.target) return;
  const target = rollbackTarget(pending.target);
  networkService.apply(target)
    .then((result) => {
      audit?.add({
        action: 'network.rollback',
        result: result?.simulated ? 'simulated' : 'ok',
        params: { reason: 'startup-recovery', mode: target.mode },
        source: 'auto'
      });
      configStore.update((data) => {
        if (data.network) data.network.pendingRollback = null;
      });
    })
    .catch((err) => {
      // 恢复失败时保留标记，下次启动继续尝试，便于人工介入排查。
      audit?.add({
        action: 'network.rollback',
        result: 'failed',
        params: { reason: 'startup-recovery', error: err.message },
        source: 'auto'
      });
    });
}

// ---------------------------------------------------------------------------
// 看门狗
// ---------------------------------------------------------------------------

/** 当前页面是否已经不在配置的服务器站点内（加载中或空地址不判定为偏离）。 */
function pageNavigatedOffServer(serverUrl) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const contents = mainWindow.webContents;
  if (contents.isDestroyed() || contents.isLoading()) return false;
  const current = contents.getURL();
  if (!current) return false;
  return !isSameSiteUrl(current, serverUrl);
}

async function watchdogTick() {
  if (watchdogBusy || quitting) return;

  // 展台窗口被外部销毁时主动重建，而不是让进程静默退出。
  if (!mainWindow || mainWindow.isDestroyed()) {
    await ensureMainWindow();
    return;
  }

  const cfg = configStore.get();
  if (!cfg.serverUrl) return;

  watchdogBusy = true;
  try {
    const result = await checkHttp(cfg.serverUrl, {
      timeoutMs: 4000,
      allowInsecureTls: cfg.allowInsecureTls
    });
    if (result.ok) {
      // 服务器可达，但页面可能被站外跳转/重定向带走了（同源限制之外的兜底）。
      // 发现偏离配置的服务器站点时自动拉回展台页。
      if (currentMode === 'server' && pageNavigatedOffServer(cfg.serverUrl)) {
        console.warn('[main] 页面已偏离服务器站点，自动恢复');
        audit?.add({
          action: 'navigation.restored',
          result: 'ok',
          params: { url: String(mainWindow?.webContents.getURL() || '').slice(0, 200) },
          source: 'auto'
        });
        await loadPublicPage().catch(() => {});
      }
      // 恢复流程由 scheduleReconnect 负责；这里只处理服务器失联。
      return;
    }
    if (currentMode === 'server') {
      await showStandbyPage();
    }
  } catch (err) {
    console.warn('[main] 看门狗异常:', describeError(err));
  } finally {
    watchdogBusy = false;
  }
}

function startWatchdog() {
  watchdog = setInterval(() => {
    watchdogTick().catch((err) => {
      console.warn('[main] 看门狗任务失败:', describeError(err));
    });
  }, WATCHDOG_MS);
}

/** 展台必须常亮：阻止系统因空闲关闭显示器。 */
function startDisplayWakeLock() {
  if (!isKioskMode()) return;
  try {
    displaySleepBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    console.log('[kiosk] 已阻止显示器休眠');
  } catch (err) {
    console.warn('[kiosk] 阻止显示器休眠失败:', describeError(err));
  }
}

function stopDisplayWakeLock() {
  try {
    if (displaySleepBlockerId !== null && powerSaveBlocker.isStarted(displaySleepBlockerId)) {
      powerSaveBlocker.stop(displaySleepBlockerId);
    }
  } catch {
    /* ignore */
  }
  displaySleepBlockerId = null;
}

/** 可选每日重启；默认未设置 KIOSK_DAILY_RESTART_HOUR 时不启用。 */
function scheduleDailyRestart() {
  if (!isKioskMode() || DAILY_RESTART_HOUR === null) return;

  const now = new Date();
  const next = new Date(now);
  next.setHours(DAILY_RESTART_HOUR, DAILY_RESTART_MINUTE, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);

  const delay = next.getTime() - now.getTime();
  dailyRestartTimer = setTimeout(() => {
    if (quitting) return;
    console.log('[kiosk] 到达每日重启时间，正在重启应用');
    audit?.add({ action: 'app.daily-restart', result: 'ok', source: 'auto' });
    quitting = true;
    stopDisplayWakeLock();
    try {
      // 先释放单实例锁，避免新进程启动时被旧进程挡住。
      app.releaseSingleInstanceLock();
    } catch {
      /* ignore */
    }
    app.relaunch();
    app.exit(0);
  }, delay);
  console.log(
    `[kiosk] 每日重启已启用：${String(DAILY_RESTART_HOUR).padStart(2, '0')}:` +
    `${String(DAILY_RESTART_MINUTE).padStart(2, '0')}（本地时间）`
  );
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function setupIpc() {
  // ---- 公共页（最小暴露面） ----
  ipcMain.handle('kiosk:open-admin', (event) => {
    if (!isMainSender(event)) return fail('FORBIDDEN');
    return openAdminWindow();
  });

  ipcMain.handle('kiosk:retry', async (event) => {
    if (!isMainSender(event)) return fail('FORBIDDEN');
    if (currentMode !== 'standby') return fail('NOT_IN_STANDBY');
    audit?.add({ action: 'retry-server', result: 'ok', source: 'kiosk' });
    await loadPublicPage();
    return ok({ view: currentMode });
  });

  // 运行时品牌（数据目录 branding.json / logo.*）。不包含任何敏感路径。
  ipcMain.handle('app:branding', (event) => {
    if (!isMainSender(event) && !isAdminSender(event)) return fail('FORBIDDEN');
    return ok(rendererBranding(currentBranding()));
  });

  // ---- 登录与认证状态 ----
  ipcMain.handle('admin:auth-state', (event) => {
    if (!isAdminSender(event)) return fail('FORBIDDEN');
    const status = pinGuard.status();
    return ok({
      locked: status.locked,
      remainingMs: status.remainingMs,
      attemptsLeft: status.remainingAttempts,
      authenticated: Boolean(adminSession),
      sessionExpiresAt: adminSession ? adminSession.expiresAt : null,
      pinIsDefault: Boolean(configStore.get().pinIsDefault)
    });
  });

  ipcMain.handle('admin:login', (event, pin) => {
    if (!isAdminSender(event)) return fail('FORBIDDEN');
    if (adminSession) {
      return ok({
        expiresInMs: Math.max(0, adminSession.expiresAt - Date.now()),
        pinIsDefault: Boolean(configStore.get().pinIsDefault)
      });
    }

    const gate = pinGuard.canAttempt();
    if (!gate.allowed) {
      return fail('LOCKED', {
        locked: true,
        remainingMs: gate.remainingMs,
        remainingAttempts: 0,
        message: '尝试次数过多，已临时锁定'
      });
    }

    const cfg = configStore.get();
    if (!isValidPinFormat(pin) || !verifyPin(pin, cfg.pin)) {
      const result = pinGuard.recordFailure();
      configStore.save();
      audit?.add({
        action: 'login',
        result: 'failed',
        params: { remainingAttempts: result.remainingAttempts },
        source: 'admin'
      });
      if (result.locked) {
        audit?.add({ action: 'login.locked', result: 'locked', source: 'admin' });
      }
      return fail(result.locked ? 'LOCKED' : 'BAD_PIN', {
        locked: result.locked,
        remainingAttempts: result.remainingAttempts,
        remainingMs: result.locked ? result.lockedUntil - Date.now() : 0,
        message: result.locked ? '连续错误 5 次，已锁定 10 分钟' : 'PIN 错误'
      });
    }

    pinGuard.recordSuccess();
    configStore.save();
    createAdminSession();
    audit?.add({ action: 'login', result: 'ok', source: 'admin' });
    return ok({ expiresInMs: SESSION_MS, pinIsDefault: Boolean(cfg.pinIsDefault) });
  });

  ipcMain.on('admin:activity', (event) => {
    if (isAdminSender(event)) touchAdminSession();
  });

  ipcMain.handle('admin:logout', (event) => {
    if (!isAdminSender(event)) return fail('FORBIDDEN');
    audit?.add({ action: 'logout', result: 'ok', source: 'admin' });
    if (adminWindow && !adminWindow.isDestroyed()) adminWindow.close();
    return ok({});
  });

  ipcMain.handle('admin:close', (event) => {
    if (!isAdminSender(event)) return fail('FORBIDDEN');
    audit?.add({ action: 'admin.close', result: 'ok', source: 'admin' });
    if (adminWindow && !adminWindow.isDestroyed()) adminWindow.close();
    return ok({});
  });

  // 退出整个展台应用：只能从管理窗口、且有有效会话时调用
  ipcMain.handle('admin:quit', (event, payload) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    if (!payload || payload.confirm !== true) {
      return fail('NEED_CONFIRM', { message: '缺少二次确认' });
    }
    audit?.add({ action: 'app.quit', result: 'ok', source: 'admin' });
    quitting = true;
    if (foregroundTimer) clearInterval(foregroundTimer);
    // 留一点时间让 IPC 响应返回，再退出
    setTimeout(() => app.quit(), 100);
    return ok({});
  });

  // ---- 状态 ----
  ipcMain.handle('admin:status', async (event) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;

    const cfg = configStore.get();
    const [network, reachability] = await Promise.all([
      networkService.getInfo().catch((err) => ({ error: err.message, dns: [] })),
      cfg.serverUrl
        ? checkHttp(cfg.serverUrl, { timeoutMs: 3500, allowInsecureTls: cfg.allowInsecureTls })
        : Promise.resolve({ ok: true, status: null, latencyMs: 0, error: null, local: true })
    ]);
    const lastOperation = audit.read(1)[0] || null;

    return ok({
      serverUrl: cfg.serverUrl,
      view: currentMode,
      reachability,
      network,
      hostname: os.hostname(),
      platform: process.platform,
      release: os.release(),
      uptimeSec: Math.round(os.uptime()),
      system: { allowSystemActions: allowSystem },
      dataDir: resolvedDataDir,
      dataDirTemporary: resolvedDataDirTemporary,
      configDirName: CONFIG_DIR_NAME,
      pinIsDefault: Boolean(cfg.pinIsDefault),
      versions: {
        app: app.getVersion(),
        electron: process.versions.electron,
        node: process.versions.node
      },
      lastOperation,
      sessionExpiresAt: adminSession ? adminSession.expiresAt : null,
      pendingNetwork: networkPending
        ? {
          id: networkPending.id,
          expiresAt: networkPending.expiresAt,
          target: networkPending.target,
          simulated: networkPending.simulated
        }
        : null,
      lastApplied: cfg.network?.lastApplied || null
    });
  });

  // ---- 页面 ----
  ipcMain.handle('admin:reload', async (event) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    touchAdminSession();
    if (!mainWindow || mainWindow.isDestroyed()) return fail('NO_KIOSK');

    audit?.add({ action: 'reload', result: 'ok', source: 'admin' });
    if (currentMode === 'standby' || currentMode === 'local') await loadPublicPage();
    else mainWindow.webContents.reload();
    return ok({ view: currentMode });
  });

  ipcMain.handle('admin:test-server', async (event, rawUrl) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    const validated = validateServerUrl(rawUrl);
    if (!validated.ok) return fail('INVALID_URL', { message: validated.error });
    const result = await checkHttp(validated.url, {
      timeoutMs: 5000,
      allowInsecureTls: configStore.get().allowInsecureTls
    });
    return ok({ url: validated.url, ...result });
  });

  ipcMain.handle('admin:set-server-url', async (event, rawUrl) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    touchAdminSession();

    // 传空字符串表示恢复本地时钟页
    if (rawUrl === '' || rawUrl === null || rawUrl === undefined) {
      configStore.update((data) => {
        data.serverUrl = '';
      });
      audit?.add({ action: 'server-url', result: 'ok', params: { url: '(local page)' }, source: 'admin' });
      await loadPublicPage();
      return ok({ url: '', view: currentMode });
    }

    const validated = validateServerUrl(rawUrl);
    if (!validated.ok) return fail('INVALID_URL', { message: validated.error });

    configStore.update((data) => {
      data.serverUrl = validated.url;
    });
    audit?.add({
      action: 'server-url',
      result: 'ok',
      params: { url: validated.url },
      source: 'admin'
    });
    await loadPublicPage();
    return ok({ url: validated.url, view: currentMode });
  });

  // ---- 网络 ----
  ipcMain.handle('admin:network-info', async (event) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    const info = await networkService.getInfo({ fresh: true });
    return ok(info);
  });

  ipcMain.handle('admin:network/apply', async (event, input) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    touchAdminSession();

    if (networkPending) {
      return fail('PENDING', {
        expiresAt: networkPending.expiresAt,
        message: '已有待确认的网络变更，请先确认或恢复'
      });
    }

    const validated = validateNetworkConfig(input);
    if (!validated.ok) {
      return fail('INVALID_CONFIG', {
        errors: validated.errors,
        message: validated.errors.join('；')
      });
    }

    const previousInfo = await networkService.getInfo({ fresh: true }).catch(() => null);
    const previous = normalizeSnapshot(previousInfo);

    // 真实模式下必须能可靠还原旧配置，否则宁可拒绝修改，避免展台失联。
    if (!networkService.dryRun) {
      const previousUsable = previous.mode === 'dhcp' || validateNetworkConfig(previous).ok;
      if (!previousUsable) {
        audit?.add({
          action: 'network.apply',
          result: 'blocked',
          params: { reason: 'unsafe-previous-state' },
          source: 'admin'
        });
        return fail('UNSAFE_STATE', {
          message: '无法可靠读取当前网络配置，为避免展台失联已取消修改'
        });
      }
    }

    let result;
    try {
      result = await networkService.apply(validated.value);
    } catch (err) {
      // 命令可能部分生效，立即尽力恢复原配置。
      let rollbackError = null;
      try {
        await networkService.apply(rollbackTarget(previous));
      } catch (rollbackErr) {
        rollbackError = rollbackErr.message || String(rollbackErr);
      }
      audit?.add({
        action: 'network.apply',
        result: 'failed',
        params: { mode: validated.value.mode, error: err.message, rollbackError },
        source: 'admin'
      });
      return fail('APPLY_FAILED', {
        message: err.message || String(err),
        rollbackFailed: Boolean(rollbackError)
      });
    }

    const id = crypto.randomUUID();
    const expiresAt = Date.now() + ROLLBACK_MS;
    networkPending = {
      id,
      previous,
      target: validated.value,
      simulated: Boolean(result.simulated),
      expiresAt,
      timer: setTimeout(() => {
        rollbackPendingNetwork('auto').catch(() => {});
      }, ROLLBACK_MS)
    };

    configStore.update((data) => {
      data.network.lastApplied = {
        ...validated.value,
        appliedAt: new Date().toISOString(),
        simulated: Boolean(result.simulated)
      };
      data.network.pendingRollback = { target: previous, expiresAt };
    });

    audit?.add({
      action: 'network.apply',
      result: result.simulated ? 'simulated' : 'ok',
      params: {
        mode: validated.value.mode,
        ip: validated.value.ip || null,
        prefix: validated.value.prefix || null
      },
      source: 'admin'
    });

    return ok({
      rollbackId: id,
      expiresAt,
      seconds: Math.round(ROLLBACK_MS / 1000),
      simulated: Boolean(result.simulated),
      previous,
      target: validated.value
    });
  });

  ipcMain.handle('admin:network/confirm', (event, rollbackId) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    touchAdminSession();

    if (!networkPending || networkPending.id !== rollbackId) {
      return fail('NOT_PENDING', { message: '没有匹配的待确认变更' });
    }

    if (networkPending.timer) clearTimeout(networkPending.timer);
    audit?.add({
      action: 'network.confirm',
      result: networkPending.simulated ? 'simulated' : 'ok',
      params: { mode: networkPending.target.mode },
      source: 'admin'
    });
    networkPending = null;
    configStore.update((data) => {
      if (data.network) data.network.pendingRollback = null;
    });
    reloadPublicSoon();
    return ok({ confirmed: true });
  });

  ipcMain.handle('admin:network/rollback', async (event, rollbackId) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    touchAdminSession();

    if (!networkPending || networkPending.id !== rollbackId) {
      return fail('NOT_PENDING', { message: '没有匹配的待确认变更' });
    }
    const result = await rollbackPendingNetwork('manual');
    return ok(result);
  });

  // ---- 电源 ----
  const powerHandler = (action) => async (event, payload) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    touchAdminSession();

    if (!payload || payload.confirm !== true) {
      return fail('NEED_CONFIRM', { message: '缺少二次确认' });
    }

    if (!allowSystem) {
      const result = action === 'reboot'
        ? await powerService.reboot()
        : await powerService.shutdown();
      audit?.add({ action: 'power.' + action, result: 'simulated', source: 'admin' });
      return ok(result);
    }

    audit?.add({ action: 'power.' + action, result: 'requested', source: 'admin' });
    // 系统关机/重启会触发 before-quit；先置 quitting，避免 kiosk 的退出拦截
    // 与操作系统关机流程互相等待。
    quitting = true;
    try {
      const result = action === 'reboot'
        ? await powerService.reboot()
        : await powerService.shutdown();
      return ok(result);
    } catch (err) {
      quitting = false;
      audit?.add({
        action: 'power.' + action,
        result: 'failed',
        params: { error: err.message },
        source: 'admin'
      });
      return fail('POWER_FAILED', { message: err.message || String(err) });
    }
  };

  ipcMain.handle('admin:reboot', powerHandler('reboot'));
  ipcMain.handle('admin:shutdown', powerHandler('shutdown'));

  // ---- 系统设置（Windows 屏幕边缘手势） ----
  ipcMain.handle('admin:system/edge-swipe-status', async (event) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    try {
      return ok(await edgeSwipeService.getStatus());
    } catch (err) {
      return fail('EDGE_SWIPE_STATUS_FAILED', { message: err.message || String(err) });
    }
  });

  ipcMain.handle('admin:system/edge-swipe', async (event, payload) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    touchAdminSession();

    if (!payload || payload.confirm !== true) {
      return fail('NEED_CONFIRM', { message: '缺少二次确认' });
    }
    if (!edgeSwipeService.supported) {
      return fail('UNSUPPORTED_PLATFORM', { message: '当前平台不支持屏幕边缘手势设置' });
    }

    const disabled = Boolean(payload.disabled);
    try {
      const result = await edgeSwipeService.setDisabled(disabled);
      audit?.add({
        action: 'system.edge-swipe',
        result: result.simulated ? 'simulated' : 'ok',
        params: { disabled },
        source: 'admin'
      });
      return ok(result);
    } catch (err) {
      audit?.add({
        action: 'system.edge-swipe',
        result: 'failed',
        params: { disabled, error: String(err.message || err).slice(0, 200) },
        source: 'admin'
      });
      return fail('EDGE_SWIPE_FAILED', { message: err.message || String(err) });
    }
  });

  // ---- 安全 ----
  ipcMain.handle('admin:pin/change', (event, payload) => {
    const denied = requireAdminSession(event, { allowDefaultPin: true });
    if (denied) return denied;
    touchAdminSession();

    const oldPin = payload ? payload.oldPin : null;
    const newPin = payload ? payload.newPin : null;
    const cfg = configStore.get();

    if (!isValidPinFormat(oldPin) || !verifyPin(oldPin, cfg.pin)) {
      audit?.add({
        action: 'pin.change',
        result: 'failed',
        params: { reason: 'bad-old-pin' },
        source: 'admin'
      });
      return fail('BAD_OLD_PIN', { message: '原 PIN 不正确' });
    }
    if (!isValidPinFormat(newPin)) {
      return fail('INVALID_NEW_PIN', { message: '新 PIN 必须是 6 位数字' });
    }
    if (newPin === oldPin) {
      return fail('SAME_PIN', { message: '新 PIN 不能与原 PIN 相同' });
    }

    configStore.update((data) => {
      data.pin = hashPin(newPin);
      data.pinIsDefault = false;
      data.security.failedAttempts = 0;
      data.security.lockedUntil = 0;
    });
    pinGuard.recordSuccess();
    audit?.add({ action: 'pin.change', result: 'ok', source: 'admin' });
    return ok({ pinIsDefault: false });
  });

  ipcMain.handle('admin:audit', (event, limit) => {
    const denied = requireAdminSession(event);
    if (denied) return denied;
    return ok({ entries: audit.read(limit) });
  });
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function bootstrap() {
  const resolved = resolveDataDir();
  const dataDir = resolved.dir;
  resolvedDataDir = dataDir;
  resolvedDataDirTemporary = resolved.temporary;
  configStore = new ConfigStore(dataDir);
  const auditMaxBytes = Number(process.env.KIOSK_AUDIT_MAX_BYTES);
  audit = new AuditLog(path.join(dataDir, 'audit.log'), {
    maxBytes: Number.isFinite(auditMaxBytes) && auditMaxBytes >= 64 * 1024
      ? auditMaxBytes
      : 2 * 1024 * 1024
  });

  // 启动时再次校验持久化的服务器地址：配置文件可能被手工改过，
  // 不能让 file:// 等非 http(s) 地址直接进入 loadURL。
  const startupCfg = configStore.get();
  if (startupCfg.serverUrl) {
    const invalidUrl = startupCfg.serverUrl;
    const checkedUrl = validateServerUrl(invalidUrl);
    if (!checkedUrl.ok) {
      configStore.update((data) => {
        data.serverUrl = '';
      });
      audit.add({
        action: 'server-url.invalid',
        result: 'blocked',
        params: {
          url: String(invalidUrl).slice(0, 200),
          error: checkedUrl.error
        },
        source: 'auto'
      });
    }
  }

  // 数据目录里的 branding.json / logo.* 可以覆盖打包时的品牌，无需重新构建。
  runtimeBranding = resolveRuntimeBranding({
    baseBranding: branding,
    dataDir,
    env: process.env
  });

  const cfg = configStore.get();
  const configuredSystem = cfg.system && typeof cfg.system.allowSystemActions === 'boolean'
    ? cfg.system.allowSystemActions
    : true;
  allowSystem = cliFlags.safeMode ? false : (cliFlags.allowSystem ? true : configuredSystem);

  // Windows 推荐以普通用户运行主程序，网络/注册表写入交给高权限计划任务。
  // 计划任务名由 setup-kiosk.ps1 写入 kiosk.json，也可用环境变量临时指定。
  const helperTask = String(
    (cfg.system && cfg.system.privilegedHelperTask) ||
    process.env.KIOSK_PRIVILEGED_HELPER_TASK ||
    ''
  ).trim();
  const privilegedHelper = new PrivilegedHelperClient({
    taskName: helperTask,
    dataDir,
    platform: process.platform
  });
  if (process.platform === 'win32') {
    if (privilegedHelper.enabled) {
      console.log('[kiosk] 系统操作将通过提权助手任务执行:', helperTask);
    } else {
      console.warn('[kiosk] 未配置提权助手：网络/注册表操作需要主程序本身具备管理员权限');
    }
  }

  networkService = new NetworkService({ dryRun: !allowSystem, helper: privilegedHelper });
  powerService = new PowerService({ platform: process.platform, dryRun: !allowSystem });
  edgeSwipeService = new EdgeSwipeService({
    platform: process.platform,
    dryRun: !allowSystem,
    helper: privilegedHelper
  });
  pinGuard = new PinGuard(cfg.security);

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  // 展台不需要下载能力；远程页触发的下载会落到用户目录并可能弹窗，直接拦掉。
  session.defaultSession.on('will-download', (event, item) => {
    event.preventDefault();
    audit?.add({
      action: 'download.blocked',
      result: 'blocked',
      params: { url: String(item.getURL() || '').slice(0, 200) },
      source: 'kiosk'
    });
  });

  startDisplayWakeLock();

  setupIpc();
  await createMainWindow();
  startWatchdog();
  recoverPendingNetworkChange();
  scheduleDailyRestart();

  // 分辨率 / 显示器数量变化后重新铺满，避免窗口停在旧尺寸。
  screen.on('display-metrics-changed', scheduleBoundsEnforce);
  screen.on('display-added', scheduleBoundsEnforce);
  screen.on('display-removed', scheduleBoundsEnforce);

  // Kiosk 模式：定期确保展台窗口仍在可见、置顶、有焦点
  if (isKioskMode()) {
    foregroundTimer = setInterval(() => {
      try {
        holdForeground();
      } catch (err) {
        console.warn('[kiosk] 前台保持任务失败:', describeError(err));
      }
    }, 1000);
  }

  // 紧急退出默认关闭；只有显式设置 KIOSK_ALLOW_EMERGENCY_EXIT=1 才注册，
  // 避免现场人员通过快捷键退出展台。
  if (process.env.KIOSK_ALLOW_EMERGENCY_EXIT === '1') {
    const registered = globalShortcut.register('Control+Shift+Q', () => {
      forcedQuit = true;
      app.quit();
    });
    if (registered) console.log('[kiosk] 紧急退出快捷键：Ctrl+Shift+Q');
  }

  console.log('[kiosk] 数据目录:', dataDir);
  console.log('[kiosk] 系统操作:', allowSystem ? '标准模式（真实执行）' : '安全模式（模拟，不会重启/关机/改网络）');
}

app.commandLine.appendSwitch('disable-pinch');
app.commandLine.appendSwitch('overscroll-history-navigation', '0');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// 展台常驻前台：关闭后台节流，避免长时间运行后动画/定时器变慢。
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// 长期运行限制磁盘缓存上限，避免缓存无限增长占满展台机磁盘。
if (cliFlags.kiosk) {
  app.commandLine.appendSwitch('disk-cache-size', String(50 * 1024 * 1024));
}

// 部分老显卡/驱动在长时间 kiosk 下会花屏或崩溃，可用环境变量强制软件渲染。
if (process.env.KIOSK_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  forcedQuit = true;
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else {
      ensureMainWindow().catch(() => {});
    }
  });

  app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
    const cfg = configStore ? configStore.get() : null;
    let sameOrigin = false;
    try {
      sameOrigin = Boolean(cfg?.serverUrl) && new URL(url).origin === new URL(cfg.serverUrl).origin;
    } catch {
      sameOrigin = false;
    }
    if (cfg?.allowInsecureTls && sameOrigin) {
      event.preventDefault();
      callback(true);
      return;
    }
    callback(false);
  });

  app.whenReady().then(bootstrap).catch((err) => {
    console.error('[kiosk] 启动失败:', err);
    dialog.showErrorBox('启动失败', err && err.stack ? err.stack : String(err));
    // 启动失败属于显式退出，绕过 kiosk 的退出拦截，避免无法关闭的僵尸进程。
    forcedQuit = true;
    app.quit();
  });

  // GPU 等子进程崩溃后，尝试重新加载页面，避免留下空白窗口。
  app.on('child-process-gone', (event, details) => {
    console.warn('[kiosk] 子进程退出:', details.type, details.reason);
    if (quitting || details.type !== 'GPU') return;
    if (details.reason !== 'crashed' && details.reason !== 'abnormal-exit') return;
    setTimeout(() => {
      if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
      try {
        mainWindow.webContents.reload();
      } catch {
        scheduleRendererRecovery('gpu-crash');
      }
    }, 1500);
  });

  app.on('window-all-closed', () => {
    if (quitting) {
      app.quit();
      return;
    }
    // Kiosk 下窗口被意外销毁时重建，而不是退出应用
    if (isKioskMode()) {
      setTimeout(() => {
        if (quitting) return;
        ensureMainWindow().catch(() => {});
      }, 500);
      return;
    }
    app.quit();
  });

  app.on('before-quit', (event) => {
    // kiosk 模式下拒绝非管理面板发起的退出（Alt+F4、系统菜单、误触等）。
    if (!quitting && !forcedQuit && isKioskMode()) {
      event.preventDefault();
      audit?.add({ action: 'app.quit-blocked', result: 'blocked', source: 'system' });
      console.warn('[kiosk] 已拦截退出请求，请从管理面板退出');
      return;
    }

    quitting = true;
    if (adminSession && adminSession.timer) clearTimeout(adminSession.timer);
    if (networkPending && networkPending.timer) clearTimeout(networkPending.timer);
    if (watchdog) clearInterval(watchdog);
    if (foregroundTimer) clearInterval(foregroundTimer);
    if (unresponsiveTimer) clearTimeout(unresponsiveTimer);
    if (dailyRestartTimer) clearTimeout(dailyRestartTimer);
    stopDisplayWakeLock();
    clearReconnect();
    try {
      screen.removeListener('display-metrics-changed', scheduleBoundsEnforce);
      screen.removeListener('display-added', scheduleBoundsEnforce);
      screen.removeListener('display-removed', scheduleBoundsEnforce);
    } catch {
      /* ignore */
    }
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });
}
