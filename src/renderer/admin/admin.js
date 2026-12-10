'use strict';

const $ = (id) => document.getElementById(id);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

const SESSION_MS = 5 * 60 * 1000;

const state = {
  pin: '',
  busy: false,
  locked: false,
  lockTimer: null,
  lockIdleTimer: null,
  sessionExpiry: 0,
  sessionTimer: null,
  statusTimer: null,
  statusLoading: false,
  rollbackTimer: null,
  rollbackBase: '',
  pending: null,
  networkMode: 'dhcp',
  status: null,
  tab: 'status',
  pinIsDefault: false
};

const TAB_META = {
  status: ['状态', '运行状况'],
  server: ['页面', '服务器地址'],
  network: ['网络', 'DHCP / 静态 IP'],
  power: ['电源', '重启与关机'],
  system: ['系统', '屏幕边缘手势与系统选项'],
  security: ['安全', '维护 PIN 与审计日志']
};

const TAB_EYEBROW = {
  status: 'OVERVIEW',
  server: 'DISPLAY',
  network: 'NETWORK',
  power: 'POWER',
  system: 'SYSTEM',
  security: 'SECURITY'
};

const ACTION_NAMES = {
  'admin.open': '打开管理面板',
  'admin.close': '关闭管理面板',
  login: '登录',
  'login.locked': '触发锁定',
  logout: '退出登录',
  'session.timeout': '会话超时',
  reload: '重新加载页面',
  'server-url': '切换服务器地址',
  'retry-server': '重试服务器',
  'page.load-failed': '页面加载失败',
  'server.recovered': '服务器恢复',
  'navigation.blocked': '拦截导航',
  'network.apply': '应用网络配置',
  'network.confirm': '确认网络配置',
  'network.rollback': '恢复网络配置',
  'power.reboot': '重启设备',
  'power.shutdown': '关闭设备',
  'system.edge-swipe': '屏幕边缘手势',
  'pin.change': '修改 PIN',
  'app.quit': '退出应用'
};

const RESULT_NAMES = {
  ok: '成功',
  simulated: '模拟',
  failed: '失败',
  blocked: '已拦截',
  locked: '已锁定',
  requested: '已发出'
};

const call = (promise) => promise.catch((err) => ({
  ok: false,
  error: 'IPC_ERROR',
  data: { message: String(err && err.message ? err.message : err) }
}));

// ---------------------------------------------------------------------------
// 品牌化（由 scripts/build.js 注入 window.KIOSK_BRANDING）
// ---------------------------------------------------------------------------

async function applyBranding() {
  let brand = window.KIOSK_BRANDING || {};

  // 优先使用主进程解析后的运行时品牌（数据目录 branding.json / logo.*）。
  if (window.admin && typeof window.admin.branding === 'function') {
    const res = await call(window.admin.branding());
    if (res.ok && res.data) brand = res.data;
  }

  const name = typeof brand.brandName === 'string' ? brand.brandName.trim() : '';
  if (name) {
    $$('[data-brand-name]').forEach((el) => {
      el.textContent = name;
    });
  }

  const letter = (typeof brand.brandLetter === 'string' && brand.brandLetter.trim()) || 'K';
  $$('.brand-letter').forEach((el) => {
    el.textContent = letter.slice(0, 2);
  });

  if (typeof brand.logo === 'string' && brand.logo) {
    $$('[data-brand-logo]').forEach((img) => {
      img.src = brand.logo;
      img.classList.remove('hidden');
    });
    $$('.brand-letter').forEach((el) => el.classList.add('hidden'));
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', () => {
  applyBranding();
  if (!window.admin) {
    document.body.textContent = '管理接口不可用：请通过本地管理窗口打开本页面。';
    return;
  }
  bindLockScreen();
  bindNavigation();
  bindButtons();
  bindActivity();
  bindTouchKeyboard();
  checkAuthState();
  resetLockIdle();
  window.admin.onNetworkRolledBack(handleRolledBack);
});

// 锁屏 5 分钟无操作也自动返回展台
function resetLockIdle() {
  if ($('lockScreen').classList.contains('hidden')) return;
  if (state.lockIdleTimer) clearTimeout(state.lockIdleTimer);
  state.lockIdleTimer = setTimeout(() => window.admin.close(), SESSION_MS);
}

function bindLockScreen() {
  $('keypad').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-key]');
    if (!button) return;
    handleKey(button.dataset.key);
  });

  $('lockCancel').addEventListener('click', () => window.admin.close());

  document.addEventListener('keydown', (event) => {
    const lockVisible = !$('lockScreen').classList.contains('hidden');
    if (!lockVisible) return;
    if (event.key >= '0' && event.key <= '9') {
      event.preventDefault();
      handleKey(event.key);
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      handleKey('back');
    } else if (event.key === 'Escape') {
      window.admin.close();
    } else if (event.key === 'Enter' && state.pin.length === 6) {
      submitPin();
    }
  });
}

function bindActivity() {
  let lastPing = 0;
  const ping = () => {
    if ($('panel').classList.contains('hidden')) return;
    const now = Date.now();
    if (now - lastPing < 1500) return;
    lastPing = now;
    state.sessionExpiry = now + SESSION_MS;
    window.admin.activity();
  };
  document.addEventListener('pointerdown', ping, { passive: true });
  document.addEventListener('keydown', ping);
  document.addEventListener('pointerdown', resetLockIdle, { passive: true });
  document.addEventListener('keydown', resetLockIdle);
}

async function checkAuthState() {
  const res = await call(window.admin.authState());
  if (!res.ok) return;
  if (res.data.locked) setLocked(res.data.remainingMs);

  // 渲染进程崩溃恢复后窗口会重新加载：主进程里的会话仍然有效时直接回到面板，
  // 避免维护人员被要求重复输入 PIN。
  if (res.data.authenticated) {
    const remaining = Math.max(0, (res.data.sessionExpiresAt || 0) - Date.now());
    enterPanel({
      expiresInMs: remaining || SESSION_MS,
      pinIsDefault: Boolean(res.data.pinIsDefault)
    });
  }
}

// ---------------------------------------------------------------------------
// PIN 锁屏
// ---------------------------------------------------------------------------

function showLockMessage(text, bad) {
  const el = $('lockMessage');
  el.textContent = text;
  el.classList.toggle('bad', Boolean(bad));
}

function renderDots() {
  const dots = $('pinDots').children;
  for (let i = 0; i < dots.length; i += 1) {
    dots[i].classList.toggle('filled', i < state.pin.length);
  }
}

function shakeDots() {
  const dots = $('pinDots');
  dots.classList.remove('shake');
  void dots.offsetWidth;
  dots.classList.add('shake');
  setTimeout(() => dots.classList.remove('shake'), 450);
}

function handleKey(key) {
  if (state.busy || state.locked) return;
  if (key === 'clear') {
    state.pin = '';
  } else if (key === 'back') {
    state.pin = state.pin.slice(0, -1);
  } else if (/^\d$/.test(key) && state.pin.length < 6) {
    state.pin += key;
  }
  renderDots();
  if (state.pin.length === 6) setTimeout(submitPin, 120);
}

async function submitPin() {
  if (state.busy || state.locked || state.pin.length !== 6) return;
  state.busy = true;
  const res = await call(window.admin.login(state.pin));
  state.busy = false;

  if (res.ok) {
    enterPanel(res.data);
    return;
  }

  state.pin = '';
  renderDots();

  if (res.error === 'LOCKED') {
    const ms = res.data && res.data.remainingMs ? res.data.remainingMs : 10 * 60 * 1000;
    setLocked(ms);
    return;
  }

  shakeDots();
  const left = res.data ? res.data.remainingAttempts : undefined;
  showLockMessage(left === undefined ? 'PIN 错误' : `PIN 错误，还可尝试 ${left} 次`, true);
}

function setLocked(ms) {
  if (state.lockTimer) {
    clearInterval(state.lockTimer);
    state.lockTimer = null;
  }
  if (!ms || ms <= 0) {
    state.locked = false;
    $('keypad').classList.remove('disabled');
    return;
  }

  state.locked = true;
  $('keypad').classList.add('disabled');
  const until = Date.now() + ms;
  const tick = () => {
    const left = until - Date.now();
    if (left <= 0) {
      setLocked(0);
      showLockMessage('锁定已解除，可以重新尝试', false);
      return;
    }
    showLockMessage(`尝试次数过多，已锁定 ${formatClock(left)}`, true);
  };
  tick();
  state.lockTimer = setInterval(tick, 500);
}

function enterPanel(data) {
  if (state.lockIdleTimer) clearTimeout(state.lockIdleTimer);
  state.lockIdleTimer = null;
  state.sessionExpiry = Date.now() + (data.expiresInMs || SESSION_MS);
  $('lockScreen').classList.add('hidden');
  $('panel').classList.remove('hidden');
  startSessionClock();

  state.pinIsDefault = Boolean(data.pinIsDefault);
  $('defaultPinBanner').classList.toggle('hidden', !state.pinIsDefault);

  if (state.statusTimer) clearInterval(state.statusTimer);
  state.statusTimer = setInterval(() => loadStatus(true), 10000);

  if (state.pinIsDefault) {
    // 默认 PIN 必须先修改；主进程同时会拒绝其它维护类 IPC。
    switchTab('security');
    toast('请先修改默认 PIN', 'warn');
  } else {
    switchTab('status');
  }
  window.admin.activity();
}

function startSessionClock() {
  if (state.sessionTimer) clearInterval(state.sessionTimer);
  const update = () => {
    const left = Math.max(0, state.sessionExpiry - Date.now());
    const badge = $('sessionBadge');
    badge.textContent = left > 0 ? `会话 ${formatClock(left)}` : '会话已过期';
    badge.classList.toggle('low', left <= 60000);
  };
  update();
  state.sessionTimer = setInterval(update, 1000);
}

// ---------------------------------------------------------------------------
// 导航与通用操作
// ---------------------------------------------------------------------------

function bindNavigation() {
  $('nav').addEventListener('click', (event) => {
    const button = event.target.closest('[data-tab]');
    if (button) switchTab(button.dataset.tab);
  });
}

function switchTab(tab) {
  if (state.pinIsDefault && tab !== 'security') {
    tab = 'security';
    toast('请先修改默认 PIN', 'warn');
  }
  closeKeyboard();
  state.tab = tab;
  $$('.nav-item').forEach((button) => {
    button.classList.toggle('active', button.dataset.tab === tab);
  });
  $$('.page').forEach((page) => {
    page.classList.toggle('hidden', page.dataset.page !== tab);
  });

  const meta = TAB_META[tab] || ['', ''];
  $('tabTitle').textContent = meta[0];
  $('tabSub').textContent = meta[1];
  const eyebrow = $('tabEyebrow');
  if (eyebrow) eyebrow.textContent = TAB_EYEBROW[tab] || 'CONSOLE';

  if (tab === 'status') loadStatus(true);
  if (tab === 'server') fillServerInput();
  if (tab === 'network') loadNetworkInfo();
  if (tab === 'system') loadEdgeSwipeStatus();
  if (tab === 'security' && !state.pinIsDefault) loadAudit();
}

function bindButtons() {
  $('backToKiosk').addEventListener('click', () => window.admin.logout());

  $('refreshBtn').addEventListener('click', () => {
    if (state.tab === 'status') loadStatus();
    if (state.tab === 'network') loadNetworkInfo();
    if (state.tab === 'system') loadEdgeSwipeStatus();
    if (state.tab === 'security') loadAudit();
    if (state.tab === 'server') fillServerInput();
    toast('已刷新');
  });

  $('testServerBtn').addEventListener('click', testServer);
  $('saveServerBtn').addEventListener('click', saveServer);
  $('resetServerBtn').addEventListener('click', resetServer);

  $$('#networkMode button').forEach((button) => {
    button.addEventListener('click', () => setNetworkMode(button.dataset.mode));
  });
  $('applyNetworkBtn').addEventListener('click', applyNetwork);

  $('rebootBtn').addEventListener('click', () => powerAction('reboot'));
  $('shutdownBtn').addEventListener('click', () => powerAction('shutdown'));
  $('quitAppBtn').addEventListener('click', quitApp);

  $('edgeSwipeDisableBtn').addEventListener('click', () => setEdgeSwipe(true));
  $('edgeSwipeEnableBtn').addEventListener('click', () => setEdgeSwipe(false));

  $('changePinBtn').addEventListener('click', changePin);
  $('refreshAuditBtn').addEventListener('click', loadAudit);

  $('confirmNetworkBtn').addEventListener('click', confirmPendingNetwork);
  $('rollbackBtn').addEventListener('click', rollbackPendingNetwork);
}

// ---------------------------------------------------------------------------
// 触屏软键盘
// ---------------------------------------------------------------------------

const TK_LAYOUTS = {
  digits: [
    ['7', '8', '9'],
    ['4', '5', '6'],
    ['1', '2', '3'],
    ['⌫', '0', '清空'],
    ['完成']
  ],
  numeric: [
    ['7', '8', '9', '.'],
    ['4', '5', '6', ':'],
    ['1', '2', '3', '-'],
    ['/', '_', '0', '⌫'],
    ['清空', '完成']
  ],
  alpha: [
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm', '.', '/'],
    ['-', '_', ':', '#', '%', '&', '?', '=', '@'],
    ['⌫', '清空', '完成']
  ]
};

let tkInput = null;
let tkLayout = 'numeric';

function bindTouchKeyboard() {
  // 触屏机上禁止系统自带的虚拟键盘弹出，统一用面板内置键盘
  $$('#panel input').forEach((input) => input.setAttribute('inputmode', 'none'));

  document.addEventListener('focusin', (event) => {
    const input = event.target;
    if (input && input.tagName === 'INPUT' && input.closest('#panel') && !input.disabled) {
      openKeyboard(input);
    }
  });

  document.addEventListener('focusout', () => {
    setTimeout(() => {
      const active = document.activeElement;
      if (active && active.tagName === 'INPUT' && active.closest('#panel')) return;
      closeKeyboard();
    }, 120);
  });

  // 点键盘按钮时阻止默认行为，避免输入框失焦
  $('touchKeyboard').addEventListener('pointerdown', (event) => {
    if (event.target.closest('button')) event.preventDefault();
  });

  $('tkLayoutBtn').addEventListener('click', () => {
    setKeyboardLayout(tkLayout === 'numeric' ? 'alpha' : 'numeric');
  });

  $('tkCloseBtn').addEventListener('click', () => {
    closeKeyboard();
    if (tkInput) tkInput.blur();
  });
}

function openKeyboard(input) {
  tkInput = input;
  const isPin = input.type === 'password';
  const layout = input.id === 'serverUrlInput'
    ? 'alpha'
    : (isPin || input.id === 'netPrefix' ? 'digits' : 'numeric');
  setKeyboardLayout(layout);

  const label = document.querySelector(`label[for="${input.id}"]`);
  $('tkTarget').textContent = label ? label.textContent.trim() : (input.placeholder || '输入');
  $('touchKeyboard').classList.remove('hidden');
  document.body.classList.add('keyboard-open');
  requestAnimationFrame(() => {
    input.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
}

function closeKeyboard() {
  if (!tkInput && $('touchKeyboard').classList.contains('hidden')) return;
  $('touchKeyboard').classList.add('hidden');
  document.body.classList.remove('keyboard-open');
  tkInput = null;
}

function setKeyboardLayout(layout) {
  tkLayout = ['alpha', 'digits', 'numeric'].includes(layout) ? layout : 'numeric';
  $('tkLayoutBtn').textContent = tkLayout === 'alpha' ? '123' : 'ABC';
  $('tkLayoutBtn').classList.toggle('hidden', tkLayout === 'digits');
  renderKeyboard();
}

function renderKeyboard() {
  const container = $('tkRows');
  container.textContent = '';
  for (const row of TK_LAYOUTS[tkLayout]) {
    const rowEl = document.createElement('div');
    rowEl.className = 'tk-row';
    for (const label of row) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tk-key';
      button.textContent = label;
      if (label.length > 1 || label === '⌫') button.classList.add('action');
      if (label === '⌫' || label === '清空' || label === '完成') button.classList.add('wide-2');
      button.addEventListener('click', () => handleKeyboardKey(label));
      rowEl.appendChild(button);
    }
    container.appendChild(rowEl);
  }
}

function handleKeyboardKey(label) {
  const input = tkInput;
  if (!input) return;

  if (label === '完成') {
    closeKeyboard();
    input.blur();
    return;
  }
  if (label === '清空') {
    input.value = '';
    emitInput(input);
    return;
  }
  if (label === '⌫') {
    deleteBackward(input);
    return;
  }
  insertIntoInput(input, label);
}

function insertIntoInput(input, text) {
  const value = input.value;
  let start = input.selectionStart;
  let end = input.selectionEnd;
  if (start === null || end === null) {
    start = value.length;
    end = value.length;
  }

  let next = value.slice(0, start) + text + value.slice(end);
  if (input.maxLength > 0) next = next.slice(0, input.maxLength);

  input.value = next;
  const caret = Math.min(start + text.length, next.length);
  try {
    input.setSelectionRange(caret, caret);
  } catch {
    /* type=number 等不支持 selection 的控件忽略 */
  }
  emitInput(input);
}

function deleteBackward(input) {
  const value = input.value;
  let start = input.selectionStart;
  let end = input.selectionEnd;
  if (start === null || end === null) {
    start = value.length;
    end = value.length;
  }

  let next;
  let caret;
  if (start !== end) {
    next = value.slice(0, start) + value.slice(end);
    caret = start;
  } else if (start > 0) {
    next = value.slice(0, start - 1) + value.slice(start);
    caret = start - 1;
  } else {
    return;
  }

  input.value = next;
  try {
    input.setSelectionRange(caret, caret);
  } catch {
    /* ignore */
  }
  emitInput(input);
}

function emitInput(input) {
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

async function loadStatus(silent = false) {
  if (state.statusLoading) return;
  state.statusLoading = true;
  const res = await call(window.admin.status());
  state.statusLoading = false;

  if (!res.ok) {
    if (!silent && res.error !== 'NO_SESSION' && res.error !== 'NEED_PIN_CHANGE') {
      toast((res.data && res.data.message) || '获取状态失败', 'error');
    }
    return;
  }

  state.status = res.data;
  renderStatus(res.data);
  handlePendingChange(res.data.pendingNetwork);
}

function renderStatus(data) {
  const reach = data.reachability || {};
  const net = data.network || {};
  const versions = data.versions || {};

  $('platformLine').textContent = `${platformName(data.platform)} · ${data.hostname || '—'}`;

  const modePill = $('modePill');
  if (data.system && data.system.allowSystemActions) {
    modePill.textContent = '标准模式';
    modePill.className = 'pill ok';
  } else {
    modePill.textContent = '安全模式（模拟）';
    modePill.className = 'pill warn';
  }

  $('statusServerUrl').textContent = data.serverUrl || '未设置（时钟页）';
  $('statusView').textContent = viewName(data.view);

  const reachPill = $('reachPill');
  if (!data.serverUrl) {
    reachPill.textContent = '时钟页';
    reachPill.className = 'pill';
    $('statusReachDetail').textContent = '未配置服务器地址';
  } else if (reach.ok) {
    reachPill.textContent = '服务器可达';
    reachPill.className = 'pill ok';
    $('statusReachDetail').textContent = `HTTP ${reach.status === null || reach.status === undefined ? '—' : reach.status} · ${reach.latencyMs} ms`;
  } else {
    reachPill.textContent = '服务器不可达';
    reachPill.className = 'pill bad';
    $('statusReachDetail').textContent = `错误：${reach.error || '未知'}`;
  }

  $('statusIp').textContent = net.ip
    ? `${net.ip}${net.prefix ? '/' + net.prefix : ''}`
    : '—';
  $('statusGateway').textContent = net.gateway || '—';
  $('statusDns').textContent = net.dns && net.dns.length ? net.dns.join(', ') : '—';
  $('statusHost').textContent = data.hostname || '—';

  const netMode = $('statusNetMode');
  netMode.textContent = modeName(net.mode);
  netMode.className = 'pill' + (net.mode === 'static' ? ' warn' : '');

  $('statusPlatform').textContent = `${platformName(data.platform)} ${data.release || ''}`.trim();
  $('statusVersions').textContent = `应用 ${versions.app} · Electron ${versions.electron}`;
  $('statusUptime').textContent = formatUptime(data.uptimeSec);

  const dataDir = data.dataDir || '—';
  const dataDirEl = $('statusDataDir');
  if (dataDirEl) {
    dataDirEl.textContent = data.dataDirTemporary
      ? `${dataDir}（临时目录，重启可能丢失）`
      : dataDir;
    dataDirEl.title = dataDir;
    dataDirEl.classList.toggle('bad', Boolean(data.dataDirTemporary));
  }

  const last = data.lastOperation;
  if (last) {
    $('statusLastOp').textContent = `${actionName(last.action)} · ${resultName(last.result)}`;
    $('statusLastOpTime').textContent = formatTime(last.ts);
  } else {
    $('statusLastOp').textContent = '暂无记录';
    $('statusLastOpTime').textContent = '';
  }

  $('defaultPinBanner').classList.toggle('hidden', !data.pinIsDefault);
}

// ---------------------------------------------------------------------------
// 页面 / 服务器
// ---------------------------------------------------------------------------

function fillServerInput() {
  if (state.status) $('serverUrlInput').value = state.status.serverUrl || '';
}

function setTestResult(text, type) {
  const el = $('testResult');
  el.textContent = text;
  el.className = 'hint' + (type ? ' ' + type : '');
}

async function testServer() {
  const url = $('serverUrlInput').value.trim();
  if (!url) {
    setTestResult('请输入服务器地址', 'warn');
    return;
  }
  setTestResult('正在测试连接…');
  const res = await call(window.admin.testServer(url));
  if (res.ok && res.data.ok) {
    setTestResult(
      `连接成功：HTTP ${res.data.status === null ? '—' : res.data.status} · ${res.data.latencyMs} ms`,
      'ok'
    );
  } else {
    const message = (res.data && (res.data.message || res.data.error)) || res.error || '未知错误';
    setTestResult('连接失败：' + message, 'bad');
  }
}

async function saveServer() {
  const url = $('serverUrlInput').value.trim();
  const res = await call(window.admin.setServerUrl(url));
  if (!res.ok) {
    toast((res.data && res.data.message) || res.error, 'error');
    return;
  }
  toast(url ? '服务器地址已保存，正在加载…' : '已恢复时钟页');
  setTestResult('已保存', 'ok');
  await loadStatus(true);
}

async function resetServer() {
  $('serverUrlInput').value = '';
  const res = await call(window.admin.setServerUrl(''));
  if (!res.ok) {
    toast((res.data && res.data.message) || res.error, 'error');
    return;
  }
  toast('已恢复时钟页');
  await loadStatus(true);
}

// ---------------------------------------------------------------------------
// 网络
// ---------------------------------------------------------------------------

function setNetworkMode(mode, markDirty = true) {
  state.networkMode = mode === 'static' ? 'static' : 'dhcp';
  $$('#networkMode button').forEach((button) => {
    button.classList.toggle('active', button.dataset.mode === state.networkMode);
  });
  const disabled = state.networkMode !== 'static';
  $('staticFields').classList.toggle('disabled-fields', disabled);
  $$('#staticFields input').forEach((input) => {
    input.disabled = disabled;
  });
  if (markDirty) {
    // 保留用户已填写的内容，仅切换可用状态
  }
}

async function loadNetworkInfo() {
  const res = await call(window.admin.networkInfo());
  if (!res.ok) {
    $('networkInfoPill').textContent = '读取失败';
    $('networkInfoPill').className = 'pill bad';
    return;
  }

  const info = res.data;
  const pill = $('networkInfoPill');
  pill.textContent = modeName(info.mode);
  pill.className = 'pill' + (info.mode === 'static' ? ' warn' : info.mode === 'dhcp' ? ' ok' : '');

  $('networkSummary').textContent = [
    `接口 ${info.interfaceName || '—'}`,
    `当前 ${info.ip || '—'}${info.prefix ? '/' + info.prefix : ''}`,
    `网关 ${info.gateway || '—'}`,
    modeName(info.mode)
  ].join(' · ');

  setNetworkMode(info.mode === 'static' ? 'static' : 'dhcp', false);
  if (info.ip) $('netIp').value = info.ip;
  if (Number.isInteger(info.prefix)) $('netPrefix').value = info.prefix;
  if (info.gateway) $('netGateway').value = info.gateway;
  if (info.dns && info.dns[0]) $('netDns1').value = info.dns[0];
  if (info.dns && info.dns[1]) $('netDns2').value = info.dns[1];
}

async function applyNetwork() {
  if (state.pending) {
    toast('已有待确认的网络变更，请先确认或恢复', 'warn');
    return;
  }

  const config = state.networkMode === 'dhcp'
    ? { mode: 'dhcp' }
    : {
      mode: 'static',
      ip: $('netIp').value.trim(),
      prefix: Number($('netPrefix').value),
      gateway: $('netGateway').value.trim(),
      dns1: $('netDns1').value.trim(),
      dns2: $('netDns2').value.trim()
    };

  const button = $('applyNetworkBtn');
  button.disabled = true;
  const res = await call(window.admin.applyNetwork(config));
  button.disabled = false;

  if (!res.ok) {
    toast((res.data && (res.data.message || (res.data.errors && res.data.errors[0]))) || res.error, 'error');
    return;
  }

  const data = res.data;
  showRollback({
    id: data.rollbackId,
    expiresAt: data.expiresAt,
    target: data.target,
    simulated: data.simulated
  });
  toast(
    data.simulated ? '安全模式：已模拟应用网络配置（未修改系统）' : '网络配置已应用，60 秒内请确认',
    data.simulated ? 'warn' : 'ok'
  );
  await loadStatus(true);
  await loadNetworkInfo();
}

function handlePendingChange(pending) {
  if (pending) {
    showRollback(pending);
  } else if (state.pending) {
    state.pending = null;
    hideRollback();
  }
}

function showRollback(pending) {
  state.pending = pending;
  const target = pending.target || {};
  const modeText = target.mode === 'static'
    ? `静态 IP ${target.ip || '—'}/${target.prefix || '—'}，网关 ${target.gateway || '—'}`
    : 'DHCP 自动获取';
  state.rollbackBase = `${pending.simulated ? '安全模式：已模拟应用' : '已应用'}「${modeText}」`;

  $('rollbackBanner').classList.remove('hidden');
  if (state.rollbackTimer) clearInterval(state.rollbackTimer);
  const update = () => updateRollbackClock(pending.expiresAt);
  update();
  state.rollbackTimer = setInterval(update, 500);
}

function updateRollbackClock(expiresAt) {
  const left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  $('rollbackText').textContent = `${state.rollbackBase}，剩余 ${left} 秒确认，超时自动恢复原配置。`;
  if (left <= 0 && state.rollbackTimer) {
    clearInterval(state.rollbackTimer);
    state.rollbackTimer = null;
  }
}

function hideRollback() {
  if (state.rollbackTimer) clearInterval(state.rollbackTimer);
  state.rollbackTimer = null;
  $('rollbackBanner').classList.add('hidden');
}

async function confirmPendingNetwork() {
  if (!state.pending) return;
  const res = await call(window.admin.confirmNetwork(state.pending.id));
  if (!res.ok) {
    toast((res.data && res.data.message) || res.error, 'error');
    return;
  }
  state.pending = null;
  hideRollback();
  toast('已确认保留新网络配置');
  await loadStatus(true);
  if (state.tab === 'network') await loadNetworkInfo();
}

async function rollbackPendingNetwork() {
  if (!state.pending) return;
  const res = await call(window.admin.rollbackNetwork(state.pending.id));
  if (!res.ok) {
    toast((res.data && res.data.message) || res.error, 'error');
    return;
  }
  state.pending = null;
  hideRollback();
  toast('已恢复原网络配置');
  await loadStatus(true);
  if (state.tab === 'network') await loadNetworkInfo();
}

function handleRolledBack(data) {
  state.pending = null;
  hideRollback();
  const message = data && data.error
    ? `网络回滚失败：${data.error}`
    : (data && data.reason === 'auto' ? '网络变更未确认，已自动恢复原配置' : '已恢复原网络配置');
  toast(message, data && data.error ? 'error' : 'warn');
  loadStatus(true);
  if (state.tab === 'network') loadNetworkInfo();
}

// ---------------------------------------------------------------------------
// 系统设置：Windows 屏幕边缘手势
// ---------------------------------------------------------------------------

async function loadEdgeSwipeStatus() {
  const pill = $('edgeSwipePill');
  const hint = $('edgeSwipeHint');
  const disableBtn = $('edgeSwipeDisableBtn');
  const enableBtn = $('edgeSwipeEnableBtn');

  pill.textContent = '读取中';
  pill.className = 'pill';
  hint.textContent = '—';
  disableBtn.disabled = true;
  enableBtn.disabled = true;

  const res = await call(window.admin.edgeSwipeStatus());
  if (!res.ok) {
    pill.textContent = '读取失败';
    pill.className = 'pill bad';
    hint.textContent = (res.data && res.data.message) || '无法读取注册表策略';
    return;
  }

  const data = res.data || {};
  if (!data.supported) {
    pill.textContent = '仅 Windows';
    pill.className = 'pill';
    hint.textContent = '当前平台不支持屏幕边缘手势设置。';
    return;
  }
  if (data.error) {
    pill.textContent = '读取失败';
    pill.className = 'pill bad';
    hint.textContent = `无法读取策略：${data.error}`;
    return;
  }

  const disabled = data.disabled === true;
  pill.textContent = disabled ? '已禁用' : '已启用';
  pill.className = 'pill ' + (disabled ? 'warn' : 'ok');
  disableBtn.disabled = disabled;
  enableBtn.disabled = !disabled;
  hint.textContent = disabled
    ? '边缘手势已关闭；如需恢复系统默认行为，点击「启用边缘手势」。'
    : '边缘手势当前开启；如需关闭通知中心、任务视图等边缘滑动，点击「禁用边缘手势」。';
}

async function setEdgeSwipe(disabled) {
  const disableBtn = $('edgeSwipeDisableBtn');
  const enableBtn = $('edgeSwipeEnableBtn');
  const hint = $('edgeSwipeHint');

  const confirmed = await confirmDialog({
    title: disabled ? '禁用屏幕边缘手势？' : '启用屏幕边缘手势？',
    body: disabled
      ? '将写入 HKLM 注册表策略，关闭通知中心、任务视图等边缘滑动。需要管理员权限，重启或重新登录后生效。'
      : '将删除 HKLM 边缘手势策略，恢复系统默认行为。需要管理员权限，重启或重新登录后生效。',
    confirmText: disabled ? '确认禁用' : '确认启用',
    countdown: 3
  });
  if (!confirmed) return;

  disableBtn.disabled = true;
  enableBtn.disabled = true;
  const res = await call(window.admin.setEdgeSwipe(disabled));
  if (!res.ok) {
    const message = (res.data && res.data.message) || res.error || '操作失败';
    toast(message, 'error');
    hint.textContent = message;
    await loadEdgeSwipeStatus();
    return;
  }

  if (res.data && res.data.simulated) {
    toast('安全模式：已模拟修改边缘手势策略（未写入系统）', 'warn');
  } else {
    toast(disabled
      ? '已禁用边缘手势，重启或重新登录后生效'
      : '已启用边缘手势，重启或重新登录后生效');
  }
  await loadEdgeSwipeStatus();
}

// ---------------------------------------------------------------------------
// 电源
// ---------------------------------------------------------------------------

async function powerAction(action) {
  const isReboot = action === 'reboot';
  const confirmed = await confirmDialog({
    title: isReboot ? '重启展台？' : '关闭展台？',
    body: isReboot
      ? '设备将在倒计时结束后重启，当前未保存的内容会丢失。'
      : '关机后需要现场人员手动开机，确认继续？',
    confirmText: isReboot ? '确认重启' : '确认关机',
    countdown: 5,
    danger: true
  });
  if (!confirmed) return;

  const res = isReboot
    ? await call(window.admin.reboot())
    : await call(window.admin.shutdown());

  if (!res.ok) {
    toast((res.data && res.data.message) || res.error, 'error');
    return;
  }

  if (res.data.simulated) {
    toast(isReboot ? '安全模式：已模拟重启（未执行系统命令）' : '安全模式：已模拟关机（未执行系统命令）', 'warn');
  } else {
    toast(isReboot ? '重启指令已发出…' : '关机指令已发出…');
  }
  await loadStatus(true);
}

async function quitApp() {
  const confirmed = await confirmDialog({
    title: '退出展台应用？',
    body: '退出后展台画面会关闭，需要重新启动应用（或重新登录系统）才能恢复。',
    confirmText: '确认退出',
    countdown: 3,
    danger: true
  });
  if (!confirmed) return;

  const res = await call(window.admin.quit());
  if (!res.ok) {
    toast((res.data && res.data.message) || res.error, 'error');
  }
}

function confirmDialog(options) {
  return new Promise((resolve) => {
    const backdrop = $('modalBackdrop');
    const confirmBtn = $('modalConfirm');
    const cancelBtn = $('modalCancel');

    $('modalTitle').textContent = options.title || '确认操作';
    $('modalBody').textContent = options.body || '';
    confirmBtn.textContent = options.confirmText || '确认';
    confirmBtn.className = options.danger ? 'danger' : 'primary';
    confirmBtn.disabled = false;
    backdrop.classList.remove('hidden');

    let left = Number(options.countdown) || 0;
    let timer = null;
    let done = false;

    const cleanup = () => {
      if (timer) clearInterval(timer);
      timer = null;
      document.removeEventListener('keydown', onKey);
      confirmBtn.onclick = null;
      cancelBtn.onclick = null;
      backdrop.onclick = null;
    };

    const finish = (value) => {
      if (done) return;
      done = true;
      cleanup();
      backdrop.classList.add('hidden');
      resolve(value);
    };

    const render = () => {
      if (left > 0) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = `${options.confirmText || '确认'}（${left}）`;
        left -= 1;
      } else {
        confirmBtn.disabled = false;
        confirmBtn.textContent = options.confirmText || '确认';
        if (timer) clearInterval(timer);
        timer = null;
      }
    };

    if (left > 0) {
      render();
      timer = setInterval(render, 1000);
    }

    const onKey = (event) => {
      if (event.key === 'Escape') finish(false);
    };
    document.addEventListener('keydown', onKey);

    confirmBtn.onclick = () => {
      if (!confirmBtn.disabled) finish(true);
    };
    cancelBtn.onclick = () => finish(false);
    backdrop.onclick = (event) => {
      if (event.target === backdrop) finish(false);
    };
  });
}

// ---------------------------------------------------------------------------
// 安全
// ---------------------------------------------------------------------------

async function changePin() {
  const oldPin = $('oldPin').value.trim();
  const newPin = $('newPin').value.trim();
  const newPin2 = $('newPin2').value.trim();

  if (!/^\d{6}$/.test(oldPin)) {
    toast('请输入 6 位当前 PIN', 'warn');
    return;
  }
  if (!/^\d{6}$/.test(newPin)) {
    toast('新 PIN 必须是 6 位数字', 'warn');
    return;
  }
  if (newPin !== newPin2) {
    toast('两次输入的新 PIN 不一致', 'warn');
    return;
  }

  const res = await call(window.admin.changePin(oldPin, newPin));
  if (!res.ok) {
    toast((res.data && res.data.message) || res.error, 'error');
    return;
  }

  $('oldPin').value = '';
  $('newPin').value = '';
  $('newPin2').value = '';
  $('defaultPinBanner').classList.add('hidden');
  state.pinIsDefault = false;
  toast('PIN 已更新');
  switchTab('status');
  await loadAudit();
}

async function loadAudit() {
  const res = await call(window.admin.audit(100));
  if (!res.ok) return;

  const body = $('auditBody');
  body.textContent = '';
  const entries = res.data.entries || [];

  if (!entries.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 4;
    cell.className = 'muted';
    cell.textContent = '暂无审计记录';
    row.appendChild(cell);
    body.appendChild(row);
    return;
  }

  for (const entry of entries) {
    const row = document.createElement('tr');

    const timeCell = document.createElement('td');
    timeCell.textContent = formatTime(entry.ts);
    row.appendChild(timeCell);

    const actionCell = document.createElement('td');
    actionCell.textContent = actionName(entry.action);
    row.appendChild(actionCell);

    const paramsCell = document.createElement('td');
    paramsCell.textContent = summarizeParams(entry.params);
    row.appendChild(paramsCell);

    const resultCell = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'badge ' + String(entry.result || '');
    badge.textContent = resultName(entry.result);
    resultCell.appendChild(badge);
    row.appendChild(resultCell);

    body.appendChild(row);
  }
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

let toastTimer = null;

function toast(message, type = 'ok') {
  const el = $('toast');
  el.textContent = message || '';
  el.className = 'toast ' + type;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, 3600);
}

function actionName(action) {
  return ACTION_NAMES[action] || action;
}

function resultName(result) {
  return RESULT_NAMES[result] || result;
}

function summarizeParams(params) {
  if (!params) return '—';
  let text;
  try {
    text = JSON.stringify(params);
  } catch {
    text = String(params);
  }
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function formatTime(ts) {
  if (!ts) return '—';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return String(ts);
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function formatUptime(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分钟`;
}

function platformName(platform) {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'macOS';
  if (platform === 'linux') return 'Linux';
  return platform || '—';
}

function viewName(view) {
  if (view === 'server') return '服务器页面';
  if (view === 'standby') return '待机时钟页';
  if (view === 'local') return '本地时钟页';
  return view || '—';
}

function modeName(mode) {
  if (mode === 'dhcp') return 'DHCP';
  if (mode === 'static') return '静态 IP';
  return '未知';
}
