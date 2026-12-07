'use strict';

(function applyBranding() {
  const brand = window.KIOSK_BRANDING || {};

  const label = typeof brand.publicLabel === 'string' && brand.publicLabel.trim()
    ? brand.publicLabel.trim()
    : '';
  if (label) {
    const labelEl = document.querySelector('[data-brand-label]');
    if (labelEl) labelEl.textContent = label;
  }

  if (typeof brand.logo === 'string' && brand.logo) {
    const logoEl = document.querySelector('[data-brand-logo]');
    const dotEl = document.querySelector('.mark-dot');
    if (logoEl) {
      logoEl.src = brand.logo;
      logoEl.classList.remove('hidden');
      if (dotEl) dotEl.classList.add('hidden');
    }
  }
})();

(function clockPage() {
  const clock = document.getElementById('clock');
  const date = document.getElementById('date');
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

  function tick() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    clock.textContent = `${hh}:${mm}`;
    date.textContent = `${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日 · ${weekdays[now.getDay()]}`;
  }

  tick();
  setInterval(tick, 1000);
})();
