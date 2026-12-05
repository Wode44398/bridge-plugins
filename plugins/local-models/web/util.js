// 小工具：取元素、转义、单位换算、线稿图标。页面各模块共用，不碰状态。
import { t, lang } from './i18n.js';

export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sum = (a) => a.reduce((x, y) => x + (Number(y) || 0), 0);
export const gb = (mib) => (Math.max(0, Number(mib) || 0) / 1024).toFixed(1);
export const gbB = (bytes) => (Math.max(0, Number(bytes) || 0) / 1073741824);
export const fmtGB = (g) => { const n = Number(g) || 0; return n >= 100 ? String(Math.round(n)) : n >= 10 ? n.toFixed(1).replace(/\.0$/, '') : n.toFixed(2).replace(/0$/, '').replace(/\.0$/, ''); };
// 「N GB」写法：不到 0.1 GB 的写成 MB（几 MB 的识图模块、小模型别显示成 0 GB）
export const sizeL = (g) => { const n = Number(g) || 0; return n > 0 && n < 0.1 ? `${Math.max(1, Math.round(n * 1000))} MB` : `${fmtGB(n)} GB`; };
export const ctxL = (n) => { n = Number(n) || 0; return n > 0 && n < 1024 ? String(n) : n >= 1048576 ? Math.round(n / 1048576) + 'M' : Math.round(n / 1024) + 'k'; };   // 不到 1k 的小模型写原数
export const kfmt = (n) => { n = Number(n) || 0; return n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n); };
export const wan = (n) => {
  n = Number(n) || 0;
  if (lang() === 'en') return n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1e4 ? Math.round(n / 1000) + 'k' : n.toLocaleString('en');
  return n >= 10000 ? (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万' : n.toLocaleString('zh-CN');
};
export const pad2 = (n) => String(n).padStart(2, '0');
export const toDate = (v) => (v == null ? null : new Date(typeof v === 'number' || /^\d+$/.test(String(v)) ? Number(v) : v));
// 时间：今天的只给 时:分，别的天给 月-日 时:分
export function hm(v) {
  const d = toDate(v);
  if (!d || isNaN(d)) return '';
  const now = new Date();
  const same = d.toDateString() === now.toDateString();
  return (same ? '' : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `) + `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
// 多久以前：刚刚 / N 分钟前 / N 小时前 / 月-日
export function ago(v) {
  const d = toDate(v);
  if (!d || isNaN(d)) return '';
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
  if (s < 60) return t('刚刚');
  if (s < 3600) return t('{n} 分钟前', { n: Math.round(s / 60) });
  if (s < 86400) return t('{n} 小时前', { n: Math.round(s / 3600) });
  return hm(v);
}
export const secs = (ms) => Math.max(0, Math.round((Number(ms) || 0) / 1000));
export function dur(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return t('{n} 秒', { n: sec });
  const m = Math.floor(sec / 60), s = sec % 60;
  return s ? t('{m} 分 {s} 秒', { m, s }) : t('{m} 分钟', { m });
}
export const loadText = (sec) => (sec >= 50 ? t('约 1 分钟') : t('约 {n} 秒', { n: Math.round(sec / 5) * 5 || 5 }));
export const idleL = (min) => (min >= 60 ? t('{n} 小时', { n: min / 60 }) : t('{n} 分钟', { n: min }));
export const basename = (p) => String(p || '').split(/[\\/]/).pop();
export const dirname = (p) => { const s = String(p || ''); const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/')); return i > 0 ? s.slice(0, i + 1) : ''; };

// 线稿图标（24 栅格，墨色 currentColor）
const sv = (d, w = 1.8) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const I = {
  plus: sv('<path d="M12 5v14M5 12h14"/>', 2),
  chevR: sv('<path d="m9.5 6 6 6-6 6"/>', 2),
  chevL: sv('<path d="m14.5 6-6 6 6 6"/>', 2),
  check: sv('<path d="M5 12.5 9.5 17 19 7"/>', 2.8),
  x: sv('<path d="M6 6l12 12M18 6 6 18"/>', 2),
  search: sv('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>'),
  chip: sv('<rect x="4" y="7" width="16" height="10" rx="2"/><rect x="8" y="10" width="8" height="4" rx=".8"/><path d="M8 7V4.5M12 7V4.5M16 7V4.5M8 19.5V17M12 19.5V17M16 19.5V17"/>'),
  cube: sv('<path d="M12 3 20 7.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12 4 7.5"/>'),
  download: sv('<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14"/>'),
  folder: sv('<path d="M3.5 7.5a2 2 0 0 1 2-2h3.8l2 2h7.2a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>'),
  server: sv('<rect x="4" y="4.5" width="16" height="6.5" rx="1.6"/><rect x="4" y="13" width="16" height="6.5" rx="1.6"/><path d="M8 7.75h.01M8 16.25h.01"/>', 2),
  copy: sv('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5.5 15V6.5a2 2 0 0 1 2-2H15"/>'),
  eye: sv('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>'),
  trash: sv('<path d="M4.5 7h15M10 11v6M14 11v6M6.5 7l.9 12.2a1.5 1.5 0 0 0 1.5 1.3h6.2a1.5 1.5 0 0 0 1.5-1.3L17.5 7M9.5 7V4.5h5V7"/>'),
  warn: sv('<path d="M12 4 21 19.5H3z"/><path d="M12 10v4.5M12 17.2v.01"/>', 1.9),
  okc: sv('<circle cx="12" cy="12" r="8.5"/><path d="m8.3 12.3 2.6 2.6 4.9-5.2"/>'),
  xc: sv('<circle cx="12" cy="12" r="8.5"/><path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6"/>'),
  info: sv('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 7.8v.01"/>'),
  stop: sv('<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>'),
  swap: sv('<path d="M5 8h13l-3.5-3.5M19 16H6l3.5 3.5"/>'),
  bolt: sv('<path d="M13 3 5 13.5h6l-1 7.5 8-10.5h-6z"/>'),
  monitor: sv('<rect x="3.5" y="4.5" width="17" height="11.5" rx="1.8"/><path d="M9 20h6M12 16v4"/>', 1.6),
  key: sv('<circle cx="8" cy="15" r="3.5"/><path d="m10.5 12.5 8-8M16 7l2.5 2.5M13.5 9.5 15.5 11.5"/>', 1.6),
  list: sv('<path d="M9 6.5h11M9 12h11M9 17.5h11"/><path d="M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01"/>', 2),
  sync: sv('<path d="M19.5 11A7.5 7.5 0 0 0 6 7.3M4.5 13A7.5 7.5 0 0 0 18 16.7"/><path d="M6 3.5v4h4M18 20.5v-4h-4"/>', 1.8),
  wand: sv('<path d="m4 20 11-11M14 5l1-2 1 2 2 1-2 1-1 2-1-2-2-1zM19 12l.6-1.2L21 10l-1.4-.8L19 8l-.6 1.2L17 10l1.4.8z"/>', 1.7),
  image: sv('<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="9.5" r="1.6"/><path d="m4 17.5 5-5 4 4 2.5-2.5 4.5 4.5"/>', 1.7),
  terminal: sv('<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 15h4"/>', 1.7),
};
export const chev = I.chevR.replace('<svg ', '<svg class="chev" ');
export const icon = (name, cls) => (cls ? I[name].replace('<svg ', `<svg class="${cls}" `) : I[name]);

// 小进度环（下载中）
export function ring(p) {
  const c = 2 * Math.PI * 6;
  return `<svg class="ring" viewBox="0 0 16 16"><circle class="bg" cx="8" cy="8" r="6"/><circle class="fg" cx="8" cy="8" r="6" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${(c * (1 - Math.max(0, Math.min(1, p)))).toFixed(2)}"/></svg>`;
}
