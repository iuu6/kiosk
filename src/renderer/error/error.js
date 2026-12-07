'use strict';

(function errorPage() {
  const params = new URLSearchParams(window.location.search);
  const target = params.get('url') || '';
  const targetEl = document.getElementById('targetUrl');
  targetEl.textContent = target || '未配置服务器地址';

  const retryBtn = document.getElementById('retryBtn');
  const adminBtn = document.getElementById('adminBtn');
  const statusEl = document.getElementById('retryStatus');

  function setStatus(text, bad) {
    statusEl.textContent = text || '';
    statusEl.classList.toggle('bad', Boolean(bad));
  }

  retryBtn.addEventListener('click', async () => {
    if (retryBtn.disabled) return;
    retryBtn.disabled = true;
    setStatus('正在重新连接…');
    try {
      const result = await window.kiosk.retry();
      if (!result || !result.ok) setStatus('重试失败，将在 30 秒内自动再试', true);
    } catch {
      setStatus('重试失败，将在 30 秒内自动再试', true);
    } finally {
      retryBtn.disabled = false;
    }
  });

  adminBtn.addEventListener('click', () => {
    window.kiosk.openAdmin().catch(() => {});
  });

  // 页面本身不会直接请求服务器，避免绕过主进程的可达性判断。
  setTimeout(() => setStatus(''), 1500);
})();
