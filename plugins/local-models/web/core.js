// 页面共用的状态、接口句柄、页面栈和小部件（分段、开关、叠放的 agent 图标、提示条、确认框、菜单）。
// 各模块之间互相要调的渲染函数登记在 H 上（app.js 填），免得模块循环引用时拿到未初始化的绑定。
import { t, joinList } from './i18n.js';
import { $, $$, esc, I, gbB, fmtGB, sizeL, ctxL, ring, loadText } from './util.js';
import { LOGOS } from './logos.js';

// ═══ 状态 ═══
export const S = {
  st: null,              // 插件的 state 快照（契约 5.1）
  sel: new Set(),        // 勾选的模型 id
  reqs: [],              // 最近请求
  doctor: null,          // 体检结果
  engInfo: null,         // GET engines 的结果（含 latest）
  install: null,         // llama.cpp 安装进度 { pct, note, state }
  dl: {},                // 下载进度（download 事件）：id → { pct, bps, state }
  accept: {},            // 验收进度：模型 id → { results:[], running }
  qsHidden: false,       // 「帮我装好」装完后收起
  mode: 'embed',
  hostBar: false,        // 宿主已经画了标题栏（嵌在设置里，或手机 App 的原生独立页）：主页那层不再画自己的顶栏和大标题
};
export const H = {};       // 渲染钩子：renderHome / refresh / openModel / openAdd / openEngine / openDoctor …
export let api = null;     // bridge（真 SDK 或 mock）
export const setApi = (b) => { api = b; };

// ═══ 进来的数据换一次单位 ═══
// 后端的进度 pct 一律是 0–100（加载、下载、装引擎、帮我装好的每一步）；页面里按 0–1 算（进度条宽度、环）。
// 从接口回来、从事件推来时在这里换算一次，页面别处不用管。mock 本来就是 0–1，不套这一层。
const fr = (v) => (v == null || v === '' ? v : Math.max(0, Math.min(1, Number(v) / 100)));
const fixDl = (d) => { if (!d || typeof d !== 'object') return d; if (d.pct != null) d.pct = fr(d.pct); for (const f of d.files || []) if (f.pct != null) f.pct = fr(f.pct); return d; };
const fixQs = (q) => { for (const x of q?.steps || []) if (x.pct != null) x.pct = fr(x.pct); return q; };
const fixModel = (m) => { if (m?.download?.pct != null) m.download.pct = fr(m.download.pct); return m; };
function fixState(st) {
  if (!st || typeof st !== 'object') return st;
  if (st.current?.pct != null) st.current.pct = fr(st.current.pct);
  (st.models || []).forEach(fixModel);
  (st.downloads || []).forEach(fixDl);
  fixQs(st.quickstart);
  return st;
}
const fixPct = (p) => { if (p?.pct != null) p.pct = fr(p.pct); return p; };
const FIX_RES = {
  state: fixState, quickstart: fixQs,
  downloads: (r) => { (r?.items || []).forEach(fixDl); return r; },
  'image/install': fixPct,
};
const FIX_EV = { state: fixState, download: fixDl, quickstart: fixQs, install: fixPct, 'install-image': fixPct };
export function adaptApi(b) {
  const o = Object.create(b);
  o.json = async (path, body) => {
    const r = await b.json(path, body);
    const k = String(path).split('?')[0];
    if (FIX_RES[k]) return FIX_RES[k](r);
    if (r && typeof r === 'object') { if (r.model) fixModel(r.model); (r.models || []).forEach(fixModel); }
    return r;
  };
  o.on = (ev, fn) => b.on(ev, (p) => fn(FIX_EV[ev] ? FIX_EV[ev](p) : p));
  return o;
}
export let root = null;
export let pagesEl = null;

export const model = (id) => S.st?.models?.find((m) => m.id === id) || null;
export const engine = (id) => S.st?.engines?.find((e) => e.id === id) || null;
export const llamas = () => (S.st?.engines || []).filter((e) => e.kind === 'llamacpp');
export const curLlama = () => engine(S.st?.currentEngine) || llamas()[0] || null;
export const basalts = () => (S.st?.engines || []).filter((e) => e.kind === 'basalt');
export const curBasalt = () => engine(S.st?.basaltDefault) || basalts()[0] || null;

// 调接口：出错弹提示条，返回 null
export async function call(path, body) {
  try { return await api.json(path, body); }
  catch (e) { toast(e?.message || t('出错了'), null, true); return null; }
}

// ═══ agent 图标（亮色界面用 -dark 那张深色线稿）═══
// AG 是文本模型能勾的四家；Media Studio 只收图像模型（固定去向，不进勾选），图标另算
export const AG = ['claude', 'dimensio', 'codex', 'agy'];
const MARKS = [...AG, 'studio'];
export const agName = (id) => ({ claude: 'Claude', dimensio: 'dimensio', codex: 'Codex', agy: 'Antigravity', studio: 'Media Studio', api: t('外部脚本'), page: t('你'), bench: t('测速'), accept: t('验收') }[id] || id);
export const agList = (ids) => joinList(ids.map(agName));
export const isDark = () => document.documentElement.dataset.theme === 'dark';
// agy 只有一版彩色标，不分明暗
const mark = (id) => (id === 'claude' ? 'assets/mark-claude.svg' : id === 'agy' ? 'assets/mark-agy.svg' : `assets/mark-${id}-${isDark() ? 'light' : 'dark'}.svg`);
export const agImg = (id) => (MARKS.includes(id) ? `<img data-ag="${id}" src="${mark(id)}" alt="" draggable="false">` : `<span class="ag-api">${I.terminal}</span>`);
export const rethemeMarks = () => $$('img[data-ag]').forEach((img) => { img.src = mark(img.dataset.ag); });

// ═══ 模型的几样派生信息 ═══
// 品牌标按家族认（模型家族的标，不是 agent 的）；认不出就用中性的芯片线稿
export function logoKey(m) {
  const s = `${m?.label || ''} ${m?.meta?.arch || ''} ${m?.id || ''}`.toLowerCase();
  if (/ollama/.test(s) && m?.kind === 'external') return 'ollama';   // 「ollama」里也有 llama，别认成 Meta
  const pairs = [['nvfp4', 'nvidia-color'], ['nvidia', 'nvidia-color'], ['qwen', 'qwen-color'], ['deepseek', 'deepseek-color'], ['mistral', 'mistral-color'], ['llama', 'meta-color'],
    ['gpt-oss', 'openai'], ['glm', 'zhipu-color'], ['kimi', 'kimi-color'], ['minimax', 'minimax-color'], ['phi', 'microsoft-color'], ['internlm', 'internlm-color'], ['baichuan', 'baichuan-color'], ['hunyuan', 'hunyuan-color']];
  for (const [k, v] of pairs) if (s.includes(k)) return v;
  if (m?.kind === 'external') return /ollama/.test(s) ? 'ollama' : /lm ?studio/.test(s) ? 'lmstudio' : '';
  return '';
}
export const logoOf = (m) => { const k = typeof m === 'string' ? m : logoKey(m); return LOGOS[k] || I.chip; };
export const logoCls = (m) => (LOGOS[typeof m === 'string' ? m : logoKey(m)] ? 'logo' : 'logo mono');
export const sizeGB = (m) => gbB(m?.meta?.sizeBytes);
export const loadSecOf = (m) => (m?.meta?.calib?.loadMs ? m.meta.calib.loadMs / 1000 : Math.max(8, sizeGB(m) * 1.9 || 30));
export const kindName = (k) => ({ llamacpp: 'llama.cpp', strata: 'Strata', basalt: 'Basalt', external: t('已在跑的服务'), command: t('自定义命令'), image: t('图像模型') }[k] || k);
// 图像模型（Qwen Image 这类）：只给 Media Studio、没有思考 / 采样 / 测速 / 验收，去向不能勾
export const isImage = (m) => m?.kind === 'image';
export const OFFLOAD_NAME = { model: '按模型', sequential: '按层' };
// 正在出图（state 快照 current.gen，见回报里给后端的字段）：「第 2 / 4 张 · 第 12 / 40 步」
export function genText(g) {
  if (!g) return '';
  const ph = g.phase || 'sampling';
  const bits = [];
  // batchIndex 从 1 数（server.py 的 /health 就是这样回的）
  if (Number(g.count) > 1) bits.push(t('第 {a} / {b} 张', { a: Math.max(1, Number(g.batchIndex) || 1), b: g.count }));
  if (ph === 'sampling' && g.steps) bits.push(t('第 {a} / {b} 步', { a: g.step || 0, b: g.steps }));
  else bits.push(t({ encoding: '读提示词', decoding: '解码出图', saving: '存图', sampling: '起步' }[ph] || '起步'));
  return bits.join(' · ');
}

export const runName = (m, cur) => (m ? `${m.label}${cur?.depLabel ? ` · ${cur.depLabel.split(' ')[0]}` : m.engineLabel ? ` · ${m.engineLabel.split(' ')[0]}` : ''}` : '');
export function metaOf(m) {
  const L = m.launch || {};
  // 第一项是在用那份部署的引擎（带版本）：「Strata 0.2.28」「llama.cpp b12977」
  const bits = [m.engineLabel || kindName(m.kind)];
  if (m.kind === 'external') {
    if (m.external?.remote) bits.push(m.external.remote);
    if (m.external?.baseUrl) bits.push(m.external.baseUrl.replace(/^https?:\/\//, ''));
  } else if (isImage(m)) {
    // 图像：大小 · 精度 · 显存卸载（引擎名和模型名是同一个，不重复写）
    bits.length = 0;
    if (sizeGB(m)) bits.push(sizeL(sizeGB(m)));
    if (L.dtype) bits.push(L.dtype);
    if (L.offload) bits.push(t('显存卸载：{v}', { v: t(OFFLOAD_NAME[L.offload] || L.offload) }));
  } else {
    if (m.meta?.quant) bits.push(m.meta.quant);
    if (sizeGB(m)) bits.push(sizeL(sizeGB(m)));
    if (L.ctx) bits.push(ctxL(L.ctx));
    if (L.vision) bits.push(t('识图'));
    if (L.spec === 'mtp' || Number(L.mtp) > 0) bits.push('MTP');
    if (L.spec === 'dflash') bits.push('DFlash 2');
    if (m.kind === 'basalt' && L.drafter !== 'off') {
      if (L.drafter === 'dflash2' || (L.drafter === 'auto' && m.basalt?.hasDflash2)) bits.push('DFlash 2');
      else if (L.drafter === 'mtp' || (L.drafter === 'auto' && m.basalt?.hasMtp)) bits.push('MTP');
    }
    if (m.kind === 'strata' && m.engine === 'strata' && m.meta?.ramGB) bits.push(t('专家常驻内存 {n} GB', { n: m.meta.ramGB }));
  }
  return bits.map(esc).join('<span class="sep">·</span>');
}

// 行上的状态：k 是种类（同一种不重画，免得「在跑」那颗点的落定动画被打断）
export function stateOf(m) {
  const st = S.st || {};
  const cur = st.current;
  const dlp = S.dl[m.download?.id]?.pct ?? m.download?.pct;   // 下载事件比状态快照来得勤
  if (m.state === 'downloading') { const p = Number(dlp) || 0; return { k: 'dl', cls: '', html: `${ring(p)}<span class="mstate-tx">${t('下载中 {n}%', { n: Math.round(p * 100) })}</span>`, short: t('下载中 {n}%', { n: Math.round(p * 100) }) }; }
  if (m.state === 'missing' || m.missing?.length) return { k: 'miss', cls: 'warn', html: `<span class="dot warn"></span><span class="mstate-tx">${t('缺文件')}</span>`, short: t('缺文件') };
  if (cur?.id === m.id && cur.phase === 'loading') return { k: 'load', cls: '', html: `<span class="dot load"></span><span class="mstate-tx">${t('加载中 {n}%', { n: Math.round((cur.pct || 0) * 100) })}</span>`, short: t('加载中') };
  if (cur?.id === m.id && cur.phase === 'unloading') return { k: 'unl', cls: '', html: `<span class="dot load"></span><span class="mstate-tx">${t('卸载中')}</span>`, short: t('卸载中') };
  if (st.queue?.to === m.id) return { k: 'q', cls: '', html: `<span class="dot load"></span><span class="mstate-tx">${t('排队等切换')}</span>`, short: t('排队等切换') };
  if (m.state === 'pending') return { k: 'pend', cls: 'warn', html: `<span class="dot warn"></span><span class="mstate-tx">${t('下好了，待确认')}</span>`, short: t('下好了，待确认') };
  if (m.kind === 'external') {
    const up = m.state === 'on';   // 后端：探过且连不上记 off，没探过算能连上
    return { k: up ? 'ext' : 'extdown', cls: up ? '' : 'warn', html: `<span class="dot ${up ? 'on' : 'warn'}"></span><span class="mstate-tx">${up ? t('能连上') : t('连不上')}</span>`, short: up ? t('能连上') : t('连不上') };
  }
  if (cur?.id === m.id && cur.phase === 'on' && cur.gen) {
    const g = cur.gen;
    const tx = g.steps && (g.phase || 'sampling') === 'sampling' ? t('生成中 {a}/{b}', { a: g.step || 0, b: g.steps }) : t('生成中');
    return { k: 'gen', cls: 'on', html: `<span class="dot on"></span><span class="mstate-tx">${tx}</span>`, short: t('生成中') };
  }
  if ((cur?.id === m.id && cur.phase === 'on') || m.state === 'on') {
    const sp = cur?.id === m.id && (cur.spillMiB || 0) > 0;
    return { k: sp ? 'spill' : 'on', cls: sp ? 'crit' : 'on', html: `<span class="dot ${sp ? 'crit' : 'on'}"></span><span class="mstate-tx">${sp ? t('在跑 · 借了内存') : t('在跑')}</span>`, short: t('已加载') };
  }
  return { k: 'off', cls: '', html: `<span class="dot off"></span><span class="mstate-tx">${t('未加载')}</span>`, short: t('用时加载 · {t}', { t: loadText(loadSecOf(m)) }) };
}

// ═══ 小部件 ═══
export function seg(name, opts, val, { wide = false, dis = {} } = {}) {
  return `<div class="sg${wide ? ' wide' : ''}" data-sg="${name}" role="radiogroup">${opts
    .map((o) => `<button type="button" role="radio" aria-checked="${String(o.v) === String(val)}" data-v="${esc(o.v)}" class="${String(o.v) === String(val) ? 'on' : ''}"${dis[o.v] ? ' disabled' : ''}>${esc(o.l)}</button>`)
    .join('')}<span class="thumb"></span></div>`;
}
export function placeThumb(sg, animate = true) {
  const on = sg.querySelector('button.on');
  const th = sg.querySelector('.thumb');
  if (!th) return;
  if (!on || !on.offsetWidth) { th.style.width = '0px'; return; }
  if (!animate) th.style.transition = 'none';
  th.style.width = on.offsetWidth + 'px';
  th.style.transform = `translateX(${on.offsetLeft}px)`;
  if (!animate) { void th.offsetWidth; th.style.transition = ''; }
}
export const placeThumbs = (r, animate = false) => $$('.sg', r).forEach((s) => placeThumb(s, animate));
export function setSeg(sg, v) {
  $$('button', sg).forEach((b) => { const on = b.dataset.v === String(v); b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  placeThumb(sg, true);
}
export const sw = (name, on, dis = false) => `<button type="button" class="sw${on ? ' on' : ''}" data-sw="${name}" role="switch" aria-checked="${!!on}"${dis ? ' disabled' : ''}></button>`;

// 叠放的 agent 图标：新来的一枚从 .6 弹到 1、宽度从 0 撑开；撤掉的一枚缩小淡出、宽度收回 0（模型中心 AgentStack 同款）
export function setStack(el, agents, size = 16) {
  if (!el) return;
  const want = MARKS.filter((a) => (agents || []).includes(a));
  const animate = el.dataset.ready === '1' && document.visibilityState === 'visible' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const x of $$('.ag', el)) {
    if (want.includes(x.dataset.ag) || x.classList.contains('leaving')) continue;
    if (!animate) { x.remove(); continue; }
    x.classList.add('leaving');
    const ml = getComputedStyle(x).marginLeft;
    x.animate([{ width: size + 4 + 'px', marginLeft: ml }, { width: '0px', marginLeft: '0px' }], { duration: 260, easing: 'cubic-bezier(.2,0,0,1)', fill: 'forwards' });
    x.animate([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(.6)' }], { duration: 180, easing: 'cubic-bezier(.3,0,.8,.15)', fill: 'forwards' }).onfinish = () => x.remove();
  }
  const have = $$('.ag', el).filter((x) => !x.classList.contains('leaving')).map((x) => x.dataset.ag);
  for (const id of want) {
    if (have.includes(id)) continue;
    const x = document.createElement('span');
    x.className = 'ag';
    x.dataset.ag = id;
    x.innerHTML = agImg(id);
    const next = $$('.ag', el).find((y) => !y.classList.contains('leaving') && MARKS.indexOf(y.dataset.ag) > MARKS.indexOf(id));
    el.insertBefore(x, next || null);
    if (animate) {
      const ml = parseFloat(getComputedStyle(x).marginLeft) || 0;
      x.animate([{ width: '0px', marginLeft: '0px' }, { width: size + 4 + 'px', marginLeft: ml + 'px' }], { duration: 300, easing: 'cubic-bezier(.2,0,0,1)' });
      x.animate([{ transform: 'scale(.6)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }], { duration: 460, easing: 'cubic-bezier(.34,1.5,.64,1)' });
    }
  }
  el.dataset.ready = '1';
  const lab = want.length ? t('已给 {list}', { list: agList(want) }) : t('还没给任何 agent');
  el.setAttribute('aria-label', lab);
  el.title = want.length ? lab : '';
}

// 提示条（深底浅字；带一个动作按钮时多留一会儿）
let toastT = 0;
export function toast(text, action, error = false) {
  const el = $('.toast', root);
  if (!el) return;
  el.innerHTML = `<span>${esc(text)}</span>${action ? `<button type="button" data-act="toastact">${esc(action.label)}</button>` : ''}`;
  el._act = action?.fn || null;
  el.classList.toggle('err', !!error);
  el.classList.toggle('lift', !!$('.lm-bar.up', root) || !!$('.dirty.up', root));
  el.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => el.classList.remove('on'), action ? 5600 : error ? 4800 : 3200);
}

// 确认框（全页统一用这一个，不用 bridge.confirm：移除这类要两个选项）
// note：按钮上面一行淡字（补充说明，不是警告）
export function confirmBox({ title, text, acts, note }) {
  return new Promise((resolve) => {
    const bg = document.createElement('div'); bg.className = 'dlg-bg';
    const d = document.createElement('div'); d.className = 'dlg'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true');
    d.innerHTML = `<h4>${esc(title)}</h4>${text ? `<p>${esc(text)}</p>` : ''}${note ? `<p class="dlg-note">${esc(note)}</p>` : ''}<div class="dlg-acts">${acts.map((a, i) => `<button type="button" class="btn ${a.cls || ''}" data-i="${i}">${esc(a.label)}</button>`).join('')}<button type="button" class="btn ghost" data-i="-1">${t('取消')}</button></div>`;
    root.append(bg, d);
    requestAnimationFrame(() => { bg.classList.add('on'); d.classList.add('on'); d.querySelector('button')?.focus(); });
    const done = (v) => { bg.classList.remove('on'); d.classList.remove('on'); document.removeEventListener('keydown', key, true); setTimeout(() => { bg.remove(); d.remove(); }, 260); resolve(v); };
    const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
    document.addEventListener('keydown', key, true);
    bg.onclick = () => done(null);
    d.onclick = (e) => { const b = e.target.closest('button[data-i]'); if (!b) return; const i = Number(b.dataset.i); done(i < 0 ? null : acts[i].v); };
  });
}

// 菜单（换一个 / 加载）
export function openMenu(anchor, items) {
  closeMenu();
  const r = root.getBoundingClientRect();
  const a = anchor.getBoundingClientRect();
  const m = document.createElement('div');
  m.className = 'menu';
  m.setAttribute('role', 'menu');
  m.innerHTML = items.map((it) => (it.sep ? '<div class="mi-sep"></div>' : `<button type="button" role="menuitem" class="mi" data-id="${esc(it.id)}"${it.disabled ? ' disabled' : ''}><span class="${it.logoCls || 'logo'} sm">${it.logo || ''}</span><span class="tx">${esc(it.label)}<small>${esc(it.sub || '')}</small></span></button>`)).join('');
  root.appendChild(m);
  const w = Math.min(Math.max(280, m.offsetWidth), r.width - 16);
  m.style.width = w + 'px';
  let left = a.right - r.left - w;
  left = Math.max(8, Math.min(left, r.width - w - 8));
  let top = a.bottom - r.top + 6;
  if (top + m.offsetHeight > r.height - 8) top = Math.max(8, a.top - r.top - m.offsetHeight - 6);
  m.style.left = left + 'px';
  m.style.top = top + 'px';
  requestAnimationFrame(() => m.classList.add('on'));
  return new Promise((resolve) => {
    m._resolve = resolve;
    m.onclick = (e) => { const b = e.target.closest('.mi'); if (!b || b.disabled) return; closeMenu(b.dataset.id); };
    setTimeout(() => document.addEventListener('pointerdown', outside, true), 0);
  });
}
function outside(e) { const m = $('.menu', root); if (m && !m.contains(e.target)) closeMenu(null); }
export function closeMenu(v = null) {
  document.removeEventListener('pointerdown', outside, true);
  const m = root && $('.menu', root);
  if (!m) return;
  m.classList.remove('on');
  setTimeout(() => m.remove(), 160);
  m._resolve?.(v);
}

// ═══ 根与页面栈（设置页的推入式子页）═══
export function buildRoot(host) {
  root = document.createElement('div');
  root.className = 'lm';
  root.innerHTML = `
    <div class="ph-nav" id="phNav"><button type="button" data-act="phback" aria-label="${esc(t('返回'))}">${I.chevL}</button><b></b></div>
    <div class="lm-pages"></div>
    <div class="lm-bar" aria-hidden="true" inert></div>
    <div class="dirty" aria-hidden="true" inert></div>
    <div class="toast" role="status" aria-live="polite"></div>`;
  pagesEl = $('.lm-pages', root);
  host.appendChild(root);
  return root;
}
export const topPage = () => pagesEl?.lastElementChild;
export const depth = () => pagesEl?.children.length || 0;
export function newPage(key, html) {
  const pg = document.createElement('div');
  pg.className = 'pg';
  pg.dataset.key = key;
  pg.innerHTML = `<div class="pg-in">${html}</div>`;
  pg.addEventListener('scroll', () => { if (pg === topPage()) $('#phNav', root).classList.toggle('scrolled', pg.scrollTop > 40); }, { passive: true });
  return pg;
}
export function push(key, html, after) {
  closeMenu();
  const cur = topPage();
  const pg = newPage(key, html);
  pg.classList.add('out-right');
  pagesEl.appendChild(pg);
  after?.(pg);
  placeThumbs(pg, false);
  void pg.offsetWidth;
  pg.classList.add('anim');
  cur?.classList.add('anim', 'under');
  pg.classList.remove('out-right');
  H.hideBar?.();
  navSync();
  return pg;
}
export function pop() {
  if (depth() < 2) return;
  closeMenu();
  const pg = topPage();
  const prev = pg.previousElementSibling;
  pg.classList.add('anim', 'out-right');
  prev.classList.add('anim');
  prev.classList.remove('under');
  H.onPop?.(pg, prev);
  setTimeout(() => pg.remove(), 440);
  navSync(prev);
}
export function navSync(pg = topPage()) {
  if (!pg) return;
  const nav = $('#phNav', root);
  const k = pg.dataset.key;
  nav.classList.toggle('scrolled', pg.scrollTop > 40 || k !== 'home');
  const live = $$('.pg', pagesEl).filter((p) => !p.classList.contains('out-right')).length;
  // 主页那一层：独立打开（手机 App）时返回键交给 bridge；嵌在设置里时不出返回键
  nav.classList.toggle('noback', live <= 1 && S.mode !== 'standalone');
  // 宿主有标题栏时主页那层整条不出（否则手机 App 里原生栏下面又叠一条「‹ 本机模型」）；推进二级页才出返回栏
  nav.classList.toggle('hide', live <= 1 && S.hostBar);
  $('b', nav).textContent = k === 'home' ? t('本机模型') : k.startsWith('model:') ? model(k.slice(6))?.label || '' : pg.dataset.title || '';
}
