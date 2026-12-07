'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 管理窗口 preload。所有调用都会在主进程校验：
 * 1. 调用方必须是管理窗口的 webContents；
 * 2. 除登录/认证状态外，必须存在有效会话。
 */
const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('admin', {
  branding: () => invoke('app:branding'),
  authState: () => invoke('admin:auth-state'),
  login: (pin) => invoke('admin:login', pin),
  logout: () => invoke('admin:logout'),
  close: () => invoke('admin:close'),
  quit: () => invoke('admin:quit', { confirm: true }),

  status: () => invoke('admin:status'),

  reload: () => invoke('admin:reload'),
  testServer: (url) => invoke('admin:test-server', url),
  setServerUrl: (url) => invoke('admin:set-server-url', url),

  networkInfo: () => invoke('admin:network-info'),
  applyNetwork: (config) => invoke('admin:network/apply', config),
  confirmNetwork: (rollbackId) => invoke('admin:network/confirm', rollbackId),
  rollbackNetwork: (rollbackId) => invoke('admin:network/rollback', rollbackId),

  reboot: () => invoke('admin:reboot', { confirm: true }),
  shutdown: () => invoke('admin:shutdown', { confirm: true }),

  edgeSwipeStatus: () => invoke('admin:system/edge-swipe-status'),
  setEdgeSwipe: (disabled) => invoke('admin:system/edge-swipe', {
    disabled: Boolean(disabled),
    confirm: true
  }),

  changePin: (oldPin, newPin) => invoke('admin:pin/change', { oldPin, newPin }),
  audit: (limit = 100) => invoke('admin:audit', limit),

  activity: () => ipcRenderer.send('admin:activity'),

  onNetworkRolledBack: (callback) => {
    const listener = (event, data) => callback(data);
    ipcRenderer.on('admin:network-rolled-back', listener);
    return () => ipcRenderer.removeListener('admin:network-rolled-back', listener);
  }
});
