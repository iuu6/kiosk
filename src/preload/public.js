'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 公共展台页 preload：只暴露两个通道。
 * - openAdmin：打开需要 PIN 的本地管理窗口
 * - retry：仅在主进程处于“服务器错误页”状态时生效
 *
 * 重启 / 关机 / 改网络等危险动作完全不在这个 preload 中，
 * 所以远程页面即使出现 XSS 也拿不到这些能力。
 */
contextBridge.exposeInMainWorld('kiosk', {
  openAdmin: () => ipcRenderer.invoke('kiosk:open-admin'),
  retry: () => ipcRenderer.invoke('kiosk:retry'),
  branding: () => ipcRenderer.invoke('app:branding')
});

/**
 * 隐藏手势：3 秒内连续点击右下角 5 次。
 * 放在 preload 中，远程公共页无需额外改造即可触发；它唯一能做的
 * 只是打开 PIN 锁屏，不构成提权。
 */
(function attachHiddenGesture() {
  const CORNER_SIZE = 160;
  const REQUIRED_TAPS = 5;
  const WINDOW_MS = 3000;
  let taps = [];

  window.addEventListener('pointerup', (event) => {
    const x = event.clientX;
    const y = event.clientY;
    if (x < window.innerWidth - CORNER_SIZE || y < window.innerHeight - CORNER_SIZE) {
      taps = [];
      return;
    }

    const now = Date.now();
    taps = taps.filter((time) => now - time <= WINDOW_MS);
    taps.push(now);

    if (taps.length >= REQUIRED_TAPS) {
      taps = [];
      ipcRenderer.invoke('kiosk:open-admin').catch(() => {});
    }
  }, true);
})();
