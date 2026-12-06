// 本机模型插件 · 设置页：入口与首页。
// 接口与事件见施工契约第 5 节。开发期没有后端：地址带 ?mock=1、或用 file:// 打开时换成 mock.js（同一套接口与事件），页面代码不分辨。
import { t, setLang, lang } from './i18n.js';
import { $, $$, esc, I, chev, gb, sum, ctxL, kfmt, wan, hm, ago, secs, dur, idleL, loadText, icon, toDate } from './util.js';
import {
  S, H, api, setApi, adaptApi, root, model, llamas, curLlama, call, AG, agName, agList, agImg, rethemeMarks,
  logoOf, logoCls, metaOf, stateOf, runName, loadSecOf, sizeGB, isImage, genText, seg, placeThumbs, setSeg, sw, setStack, toast, confirmBox, openMenu, closeMenu,
  buildRoot, topPage, depth, newPage, pop, navSync, pagesEl,
} from './core.js';
import * as Detail from './detail.js';
import * as Add from './add.js';
import * as Pages from './pages.js';
import * as Deploy from './deploy.js';
import * as Strata from './strata.js';
import * as Basalt from './basalt.js';

const MOCK = location.protocol === 'file:' || new URLSearchParams(location.search).has('mock');

// ═══ 启动 ═══
async function boot() {
  const mod = MOCK ? await import('./mock.js') : await import('/plugins/_sdk/bridge-plugin.js');
  setApi(MOCK ? mod.bridge : adaptApi(mod.bridge));
  const info = (await api.ready()) || {};
  setLang(info.lang);
  S.mode = info.mode || 'embed';
  document.documentElement.dataset.mode = S.mode;
  // 手机 App 的独立页（platform=android）由原生画了「‹ 标题」那条栏，和嵌在设置里一样算宿主有标题栏
  S.hostBar = S.mode !== 'standalone' || info.platform === 'android';
  document.documentElement.classList.toggle('hostbar', S.hostBar);
  document.title = t('本机模型');
  buildRoot($('#app'));
  root.addEventListener('click', onClick);
  root.addEventListener('keydown', onKey);
  root.addEventListener('input', onInput);
  root.addEventListener('change', onInput);
  new ResizeObserver(() => { updNarrow(); placeThumbs(root, false); }).observe(root);
  updNarrow();
  api.onTheme?.(() => rethemeMarks());

  // 事件先挂上，再取快照：中间推来的状态不会丢
  api.on('state', (st) => { if (st) { S.st = st; refresh(); } });
  api.on('request', (r) => {
    if (!r) return;
    S.reqs.unshift(r); S.reqs.length = Math.min(S.reqs.length, 200);
    // 「今天」的累计跟着新记录走（状态快照不会因为一条请求就推一次）
    const td = S.st.today || (S.st.today = { n: 0, inT: 0, outT: 0 });
    td.n = (td.n || 0) + 1; td.inT = (td.inT || 0) + (r.inT || 0); td.outT = (td.outT || 0) + (r.outT || 0);
    renderReq(1);
  });
  api.on('download', (d) => { if (d?.id) { S.dl[d.id] = d; refreshRows(); Add.onDownload(d); } });
  api.on('install', (p) => { S.install = p; renderEngines(); Pages.onInstall(p); });
  api.on('install-image', (p) => { S.imgInstall = p; renderEngines(); Add.onImageInstall(p); });
  api.on('quickstart', (q) => { if (S.st) { S.st.quickstart = q; if (q && Pages.qsState(q) !== 'done') S.qsHidden = false; renderModels(); } });
  api.on('accept', (p) => Detail.onAccept(p));
  api.on('job', (j) => Deploy.onJob(j));

  const [st, rq] = await Promise.all([call('state'), call('requests?limit=50')]);
  S.st = st || emptyState();
  S.reqs = rq?.items || [];
  if (rq?.today) S.st.today = rq.today;
  renderHome();
  // 慢的几样后到：体检（快查）、引擎版本、推荐
  call('doctor?quick=1').then((d) => { if (d) { S.doctor = d; renderPc(); } });
  call('engines').then((e) => { if (e) { S.engInfo = e; renderEngines(); } });
  // 页面关掉期间在跑的任务（试部署、装 Strata……）：接上进度
  call('jobs').then((r) => { for (const j of r?.items || []) Deploy.onJob(j); });
  if (!S.st.models?.length) call('recommend').then((r) => { if (r) { S.rec = r; renderModels(); } });
  setInterval(tick, 1000);
}
const emptyState = () => ({ gpu: null, ram: { totalGB: 0, usedGB: 0 }, current: null, queue: null, lastUse: null, policy: {}, models: [], engines: [], downloads: [], router: {}, today: { n: 0, inT: 0, outT: 0 }, multiUser: false, quickstart: null, notices: [] });

// 窄屏皮肤按页面自己的宽度定（设置里、手机 App 里、手机浏览器里都是同一个页面）
function updNarrow() {
  const w = root.clientWidth;
  if (!w) return;
  const on = w < 640;
  if (on === root.classList.contains('narrow')) return;
  root.classList.toggle('narrow', on);
  navSync();
}
// 每秒：排队等了多久、加载还要多久、「N 分钟前用过」
function tick() {
  const st = S.st;
  if (!st) return;
  if (st.queue || st.current?.phase === 'loading') renderRun();
}

// ═══ 首页 ═══
function homeHTML() {
  return `
    <div class="lm-head">
      <div class="lm-head-tx"><h1 class="lm-title">${t('本机模型')}</h1><p class="lm-sub">${t('在这台电脑的显卡上跑模型，给 Claude、dimensio、Codex、Antigravity 用。')}</p></div>
      <button type="button" class="btn pri" data-act="add">${I.plus}${t('添加模型')}</button>
    </div>
    <div class="notices" id="notices"></div>
    <div class="card gpu" id="gpu"></div>
    <section class="sec" id="secModels"></section>
    <section class="sec" id="secPolicy"></section>
    <section class="sec" id="secPc"></section>
    <section class="sec" id="secEngines"></section>
    <section class="sec" id="secReq"></section>
    <section class="sec" id="secConn"></section>`;
}
function renderHome() {
  const pg = newPage('home', homeHTML());
  pagesEl.replaceChildren(pg);
  renderNotices(); renderGpu(); renderModels(); renderPolicy(); renderPc(); renderEngines(); renderReq(); renderConn();
  placeThumbs(pg, false);
  navSync(pg);
}
const home = () => $('.pg[data-key="home"]', root);

export function refresh() {
  if (!home()) return;
  renderNotices(); renderGpu(); renderModels(); renderPolicy(); renderEngines(); renderConn();
  Detail.refresh();
  Add.refresh();
  Pages.refresh();
  Strata.refresh();
  Basalt.refresh();
  Deploy.refreshSheet();
  renderBar();
}
H.refresh = refresh;

// —— 提示条（作者更新了文件、llama.cpp 有新版、端口被占……）——
function renderNotices() {
  const el = $('#notices', root);
  if (!el) return;
  const ns = S.st.notices || [];
  const key = JSON.stringify(ns);
  if (el.dataset.k === key) return;
  el.dataset.k = key;
  const lv = (n) => (n.level === 'error' ? 'crit' : n.level || 'info');   // 后端的 error 就是页面的 crit
  el.innerHTML = ns.map((n, i) => `<div class="notice ${esc(lv(n))}" role="status">
      <span class="notice-ic">${lv(n) === 'crit' ? I.xc : lv(n) === 'warn' ? I.warn : I.info}</span>
      <span class="notice-tx">${esc(n.text)}</span>
      ${n.action?.label ? `<button type="button" class="btn sm" data-act="notice" data-i="${i}">${esc(n.action.label)}</button>` : ''}
    </div>`).join('');
}
// 提示条的动作：{ label, open? : 'model:<id>' | 'engine:llamacpp' | 'engine:strata' | 'doctor' | 'add' , call?: '接口', body? }
async function noticeAct(n, btn) {
  const a = n.action || {};
  if (a.open) return openTarget(a.open);
  if (a.call) {
    btn.classList.add('busy'); btn.disabled = true;
    const r = await call(a.call, a.body || {});
    btn.classList.remove('busy'); btn.disabled = false;
    if (r) toast(a.done || t('好了'));
  }
}
function openTarget(s) {
  if (s.startsWith('model:')) return H.openModel(s.slice(6));
  if (s.startsWith('engine:')) return Pages.openEngine(s.slice(7));
  if (s === 'doctor') return Pages.openDoctor();
  if (s === 'add') return Add.openAdd();
}

// —— 显卡 ——
// 别的程序占的显存：按进程的计数器（Windows「GPU Process Memory」）是提交量，偶尔报出比整卡还大的离谱值
// （12-05 bridge-client 报 320 GB，等比例一摊就成了「别的程序 26.6 GB」）。整卡已用（nvidia-smi）是准的：
// 别的程序 ≤ 整卡已用 − 在跑的模型，按进程的只用来列名字、按这个上限等比例缩。
function otherMiB() {
  const g = S.st.gpu;
  if (!g) return 0;
  const cur = S.st.current;
  const cap = g.usedMiB != null ? Math.max(0, g.usedMiB - (cur?.phase === 'on' ? cur.selfMiB || 0 : 0)) : Infinity;
  const o = sum((g.others || []).map((x) => x.mib));
  if (o) return Math.min(o, cap);
  return cap === Infinity ? 0 : cap;
}
function otherList(other) {
  const list = S.st.gpu?.others || [];
  const o = sum(list.map((x) => x.mib));
  const k = o > other && o > 0 ? other / o : 1;
  return list.map((x) => ({ ...x, mib: x.mib * k })).filter((x) => x.mib >= 100);
}
function renderGpu() {
  const el = $('#gpu', root);
  if (!el) return;
  const st = S.st, g = st.gpu, ram = st.ram || { totalGB: 0, usedGB: 0 };
  const sig = g ? 'g' : 'n';
  if (el.dataset.built !== sig) {
    el.dataset.built = sig;
    el.innerHTML = `
      <div class="gpu-top"><span class="gpu-chip">${I.chip}</span><div class="gpu-name" data-v="name"></div></div>
      ${g ? `<div class="mtr" id="mVram">
        <div class="mtr-h"><b>${t('显存')}</b><span class="v" data-v="vram"></span></div>
        <div class="mtr-row"><div class="mtr-bar"><span class="mtr-seg model" data-s="cur"></span><span class="mtr-seg loading" data-s="load"></span><span class="mtr-seg other" data-s="other"></span></div><span class="mtr-spill" data-s="spill"></span></div>
        <div class="mtr-leg" data-v="leg"></div>
      </div>` : ''}
      <div class="mtr thin" id="mRam">
        <div class="mtr-h"><b>${t('内存')}</b><span class="v" data-v="ram"></span></div>
        <div class="mtr-row"><div class="mtr-bar"><span class="mtr-seg model" data-s="cur"></span><span class="mtr-seg loading" data-s="load"></span><span class="mtr-seg other" data-s="other"></span></div></div>
      </div>
      <div class="gpu-run" data-v="run"></div>`;
  }
  const cur = st.current;
  const cm = cur ? model(cur.id) : null;
  const curOn = !!(cur && cm && (cur.phase === 'on' || cur.phase === 'unloading'));
  const loading = !!(cur && cm && cur.phase === 'loading');
  $('[data-v="name"]', el).innerHTML = g
    ? `${esc(g.name)}<small>${t('{a} GB 显存 · 内存 {b} GB', { a: gb(g.totalMiB), b: Math.round(ram.totalGB * 10) / 10 })}</small>`
    : `${t('没读到显卡')}<small>${t('只能用 CPU 跑，会很慢 · 内存 {b} GB', { b: Math.round(ram.totalGB * 10) / 10 })}</small>`;
  if (g) {
    const total = g.totalMiB || 1, other = otherMiB();
    const curMiB = curOn ? cur.selfMiB ?? cm.est?.total ?? 0 : 0;
    const loadMiB = loading ? (cm.est?.total || 0) * (cur.pct || 0) : 0;
    const fit = Math.max(0, total - other);
    const shownCur = Math.min(curMiB, fit);
    const shownLoad = Math.min(loadMiB, fit - shownCur);
    // spillMiB：后端按「共享占用比基线多出 300 MiB 以上」算的真借用（Windows 下共享占用常年有几百 MiB，不算借）
    const spill = curOn ? cur.spillMiB || Math.max(0, curMiB + other - total) : 0;
    const pct = (v) => (v / total) * 100 + '%';
    const vb = $('#mVram', el);
    $('[data-s="cur"]', vb).style.width = pct(shownCur);
    $('[data-s="load"]', vb).style.width = pct(shownLoad);
    $('[data-s="other"]', vb).style.width = pct(other);
    $('[data-s="spill"]', vb).style.width = spill ? `${Math.min(40, (spill / total) * 100)}%` : '0px';
    $('[data-v="vram"]', vb).textContent = `${gb(shownCur + shownLoad + other)} / ${gb(total)} GB`;
    const leg = [];
    if (curOn) leg.push(`<span><i class="model"></i><em>${esc(runName(cm, cur))}</em> <b>${gb(curMiB)} GB</b></span>`);
    if (loading) leg.push(`<span><i class="model" style="opacity:.55"></i><em>${esc(runName(cm, cur))}${t('（加载中）')}</em> <b>${gb(loadMiB)} GB</b></span>`);
    const others = otherList(other);
    leg.push(`<span class="tip" tabindex="0"><i class="other"></i>${t('别的程序')} <b>${gb(other)} GB</b>${others.length ? `<span class="tipbox">${others.map((o) => `<div><span>${esc(o.name)}</span><b>${gb(o.mib)} GB</b></div>`).join('')}</span>` : ''}</span>`);
    leg.push(`<span><i class="free"></i>${t('空闲')} <b>${gb(Math.max(0, fit - shownCur - shownLoad))} GB</b></span>`);
    if (spill) leg.push(`<span><i class="spill"></i>${t('借用系统内存')} <b>${gb(spill)} GB</b></span>`);
    $('[data-v="leg"]', vb).innerHTML = leg.join('');
  }
  const rb = $('#mRam', el);
  const rt = ram.totalGB || 1;
  const ramCur = curOn ? cur.ramGB || 0 : 0;
  const ramLoad = loading ? (cur.ramGB || 0) * (cur.pct || 0) : 0;
  const rp = (v) => (Math.max(0, v) / rt) * 100 + '%';
  $('[data-s="cur"]', rb).style.width = rp(ramCur);
  $('[data-s="load"]', rb).style.width = rp(ramLoad);
  $('[data-s="other"]', rb).style.width = rp((ram.usedGB || 0) - ramCur - ramLoad);
  const ramEng = cm?.kind === 'basalt' || /Basalt/.test(cur?.depLabel || '') ? 'Basalt' : (cm?.kind === 'strata' || /Strata/.test(cur?.depLabel || '') ? 'Strata' : '');
  $('[data-v="ram"]', rb).textContent = `${(ram.usedGB || 0).toFixed(1)} / ${Math.round(rt * 10) / 10} GB${ramCur && ramEng ? t(' · 其中 {e} {n} GB', { e: ramEng, n: ramCur.toFixed(1) }) : ''}`;
  renderRun();
}

const REASON = { 'switch-dep': '换了部署，重新加载', manual: '手动加载', switch: '手动切换', bench: '测速', reload: '按新参数重新加载', quickstart: '帮我装好', accept: '验收', autotune: '按实测显存调参数', test: '试一份新部署', claim: '接着管 bridge 重启前就在跑的', request: '有请求要用' };
function reasonText(cur) {
  if (cur.by && AG.includes(cur.by) || cur.by === 'api') return t('{who} 要用', { who: agName(cur.by) });
  return REASON[cur.reason] ? t(REASON[cur.reason]) : cur.reason || t('手动加载');
}
function decodeOf(m) {
  if (m?.meta?.bench?.decode) return m.meta.bench.decode;
  const r = S.reqs.find((x) => x.model === m?.id && x.genTps);
  return r ? Math.round(r.genTps) : 0;
}
function renderRun() {
  const el = $('#gpu [data-v="run"]', root);
  if (!el) return;
  const st = S.st, cur = st.current, cm = cur ? model(cur.id) : null, q = st.queue, p = st.policy || {};
  let tt = '', s = '', sc = '', acts = '', prog = '', k = 'off', pgPct = cur?.pct || 0;
  if (cur?.phase === 'loading' && cm) {
    k = 'load';
    const left = Math.max(1, Math.round((1 - (cur.pct || 0)) * loadSecOf(cm)));
    tt = `<span class="dot load"></span><span class="gpu-run-n">${t('正在加载 {name}', { name: esc(runName(cm, cur)) })}</span><span class="num gpu-run-p"> · ${Math.round((cur.pct || 0) * 100)}%</span>`;
    s = `${esc(reasonText(cur))} · ${t('还要约 {n} 秒', { n: left })}${cm.kind === 'strata' || /Strata/.test(cur.depLabel || '') ? t(' · 专家正在装进内存') : ''}`;
    prog = `<div class="prog"><i style="width:${(cur.pct || 0) * 100}%"></i></div>`;
    acts = `<button type="button" class="btn sm" data-act="cancelload">${t('取消')}</button>`;
  } else if (q && model(q.to)) {
    k = 'q';
    const waited = Math.max(1, secs(Date.now() - (typeof q.since === 'number' ? q.since : Date.parse(q.since) || Date.now())));
    tt = `<span class="dot load"></span><span class="gpu-run-n">${t('{who} 要用 {name}', { who: agName(q.who), name: esc(model(q.to).label) })}</span>`;
    s = queueWait(q, cur, cm, waited);
    acts = `<button type="button" class="btn sm" data-act="forceswitch">${t('现在就换')}</button><button type="button" class="btn sm ghost" data-act="dropqueue">${t('不换了')}</button>`;
  } else if (cur?.phase === 'unloading' && cm) {
    k = 'unl';
    tt = `<span class="dot load"></span><span class="gpu-run-n">${t('正在卸载 {name}', { name: esc(cm.label) })}</span>`;
    s = t('放出显存和内存');
  } else if (cur?.phase === 'on' && cm && isImage(cm) && cur.gen) {
    // 图像模型正在出图：这时卸不掉也换不了（Python 那边回 409），不给按钮
    k = 'gen';
    tt = `<span class="dot on" data-dot></span><span class="gpu-run-n">${t('{name} 在跑', { name: esc(cm.label) })}</span>`;
    s = t('{who} 正在生成（{p}）', { who: agName(cur.gen.who || 'studio'), p: genText(cur.gen) });
    const g = cur.gen, frac = g.steps ? (Math.max(1, Number(g.batchIndex) || 1) - 1 + (g.step || 0) / g.steps) / (Number(g.count) || 1) : 0;
    prog = `<div class="prog"><i style="width:${Math.min(1, frac) * 100}%"></i></div>`;
    pgPct = Math.min(1, frac);
  } else if (cur?.phase === 'on' && cm) {
    const spill = cur.spillMiB || 0;
    k = spill ? 'spill' : 'on';
    tt = `<span class="dot ${spill ? 'crit' : 'on'}" data-dot></span><span class="gpu-run-n">${t('{name} 在跑', { name: esc(runName(cm, cur)) })}</span>`;
    if (spill) {
      s = t('显存不够，借了 {n} GB 系统内存，生成速度大约减半。调小上下文或换 q4 缓存。', { n: gb(spill) });
      sc = 'crit';
      acts = `<button type="button" class="btn sm" data-act="openmodel" data-id="${esc(cm.id)}">${t('调参数')}</button><button type="button" class="btn sm" data-act="unload">${t('卸载')}</button>`;
    } else {
      const bits = [];
      const d = decodeOf(cm);
      if (d) bits.push(`${d} tok/s`);
      if (cur.reason === 'test') bits.push(t('试一份新部署：测完就卸载'));
      else bits.push(st.lastUse ? t('{ago} {who} 用过', { ago: ago(st.lastUse.at), who: agName(st.lastUse.who) }) : t('还没人用过'));
      bits.push(p.idleMinutes ? t('闲置 {t}后自动卸载', { t: idleL(p.idleMinutes) }) : t('不自动卸载'));
      s = bits.join(' · ');
      acts = `<button type="button" class="btn sm" data-act="switchmenu">${I.swap}${t('换一个')}</button><button type="button" class="btn sm" data-act="unload">${t('卸载')}</button>`;
    }
  } else {
    tt = `<span class="dot off"></span><span class="gpu-run-n">${t('显卡上没有模型在跑')}</span>`;
    const ms = st.models || [];
    s = ms.length ? (p.autoLoad ? t('按需加载开着：谁用到哪个模型，就加载哪个') : t('按需加载关着：要先在这里加载，agent 才用得上')) : t('先添加一个模型');
    acts = loadable().length ? `<button type="button" class="btn sm" data-act="loadmenu">${t('加载…')}</button>` : '';
  }
  // 同一种状态只换字，不重建按钮（免得点按钮时被重画吞掉）
  if (el.dataset.k !== k) {
    el.dataset.k = k;
    el.innerHTML = `<div class="gpu-run-tx"><div class="gpu-run-t"></div><div class="gpu-run-s"></div><div class="gpu-run-pg"></div></div><div class="gpu-run-acts">${acts}</div>`;
  }
  $('.gpu-run-t', el).innerHTML = tt;
  const se = $('.gpu-run-s', el); se.innerHTML = s; se.className = 'gpu-run-s ' + sc;
  const pe = $('.gpu-run-pg', el);
  if (prog && $('.prog i', pe)) $('.prog i', pe).style.width = pgPct * 100 + '%'; else pe.innerHTML = prog;
  if (k === 'on' && el.dataset.ping !== cur.id) { el.dataset.ping = cur.id; $('[data-dot]', el)?.classList.add('ping'); }
}
// 排队时显卡上在忙什么。queue.busy 是在途条数；busyWho 是在途请求去重后的 who；busyImage = 在途里有图像生成
function queueBusy(q, cur, cm) {
  const gen = cm && isImage(cm) && cur?.gen ? cur.gen : null;
  const img = !!(q?.busyImage || gen);
  let who = Array.isArray(q?.busyWho) ? q.busyWho.filter(Boolean) : [];
  if (!who.length && img && gen?.who) who = [gen.who];
  return { img, gen, who, n: Number(q?.busy) || 0 };
}
function queueWait(q, cur, cm, waited) {
  const b = queueBusy(q, cur, cm);
  const name = cm ? esc(cm.label) : '';
  if (b.img && b.who.length) {
    const p = b.gen ? genText(b.gen) : '';
    const x = t('等 {who} 这张图出完再换', { who: agList(b.who) }) + (p ? t('（{p}）', { p }) : '');
    return cm ? t('显卡上在跑 {name}：{x}', { name, x }) : x;
  }
  if (!b.who.length) return cm ? t('显卡上在跑 {name}：{x}', { name, x: t('等手上的请求做完再换（已等 {n} 秒）', { n: waited }) }) : t('等手上的请求做完再换（已等 {n} 秒）', { n: waited });
  const x = b.n > 1 ? t('等 {who} 手上 {k} 条做完再换（已等 {n} 秒）', { who: agList(b.who), k: b.n, n: waited }) : t('等 {who} 手上那条做完再换（已等 {n} 秒）', { who: agList(b.who), n: waited });
  return cm ? t('显卡上在跑 {name}：{x}', { name, x }) : x;
}
const loadable = () => (S.st.models || []).filter((m) => m.kind !== 'external' && m.state !== 'downloading' && m.state !== 'pending' && m.state !== 'missing' && !m.missing?.length);

// —— 模型列表 / 帮我装好 ——
function renderModels() {
  const sec = $('#secModels', root);
  if (!sec) return;
  const ms = S.st.models || [];
  const qs = S.st.quickstart;
  const qst = Pages.qsState(qs);
  const qsOn = qs && qs.steps?.length && qst !== 'idle' && qst !== 'cancelled' && !(qst === 'done' && S.qsHidden);
  if (!ms.length || qsOn) Pages.renderQuickstart(sec, { empty: !ms.length, rec: S.rec });
  else $('.qswrap', sec)?.remove();
  if (!ms.length) { $('.mwrap', sec)?.remove(); return; }
  const list = $('#mlist', sec);
  if (list && list.dataset.ids === ms.map((m) => m.id).join('|')) {
    ms.forEach(updateRow);
    list.classList.toggle('picking', S.sel.size > 0);
    return;
  }
  for (const id of [...S.sel]) if (!model(id) || isImage(model(id))) S.sel.delete(id);
  let host = $('.mwrap', sec);
  if (!host) { host = document.createElement('div'); host.className = 'mwrap'; sec.appendChild(host); }
  host.innerHTML = `<div class="sec-h"><h2>${t('模型')}</h2><span class="n">${ms.length}</span><span class="aside">${t('勾选后选给谁用 · 点行看详情')}</span></div>
    <div class="card mlist${S.sel.size ? ' picking' : ''}" id="mlist" data-ids="${esc(ms.map((m) => m.id).join('|'))}">${ms.map(rowHTML).join('')}</div>`;
  ms.forEach(updateRow);
}
// 图像模型的行不能勾：它的去向固定是 Media Studio，吸底条那四家跟它无关；勾选框的位置留空，行照样对齐
function rowHTML(m) {
  const on = S.sel.has(m.id);
  const img = isImage(m);
  return `<div class="mrow${on ? ' sel' : ''}${img ? ' img' : ''}" data-id="${esc(m.id)}" tabindex="0" role="button" aria-label="${esc(t('{name}，打开详情', { name: m.label }))}">
    ${img ? '<span class="cbw nocb" aria-hidden="true"></span>' : `<span class="cbw" data-act="sel" role="checkbox" aria-checked="${on}" aria-label="${esc(t('选择 {name}', { name: m.label }))}"><span class="cb${on ? ' on' : ''}">${I.check}</span></span>`}
    <span class="${logoCls(m)}">${logoOf(m)}</span>
    <div class="mtx"><div class="mname"><span class="mname-t"></span>${img ? `<span class="badge mtag">${t('图像')}</span>` : ''}<small class="mflag"></small></div><div class="mmeta"></div></div>
    <span class="mstate"></span>
    <span class="stack" style="--s:16px" role="img"></span>
    ${chev}
  </div>`;
}
function acceptFlag(m) {
  const a = m.meta?.accepted;
  if (!a || a.pass) return '';
  const n = (a.results || []).filter((r) => !r.pass).length;
  return n ? t('验收没过 {n} 项', { n }) : t('验收没过');
}
function updateRow(m) {
  const row = root && $(`.mrow[data-id="${CSS.escape(m.id)}"]`, root);
  if (!row) return;
  const st = stateOf(m);
  const ms = $('.mstate', row);
  ms.className = 'mstate ' + st.cls;
  if (ms.dataset.k !== st.k || st.k === 'dl' || st.k === 'load' || st.k === 'gen') ms.innerHTML = st.html;
  ms.dataset.k = st.k;
  // 窄屏：状态写在规格那一行最前面（行尾只剩 agent 图标）
  $('.mmeta', row).innerHTML = `<span class="mst ${st.cls}">${st.html}</span><span class="sep mst-sep">·</span>` + metaOf(m);
  $('.mname-t', row).textContent = m.label;
  $('.mflag', row).textContent = acceptFlag(m);
  if (isImage(m)) { setStack($('.stack', row), ['studio']); return; }
  const on = S.sel.has(m.id);
  row.classList.toggle('sel', on);
  $('.cb', row).classList.toggle('on', on);
  $('.cbw', row).setAttribute('aria-checked', on);
  setStack($('.stack', row), m.agents || []);
}
const refreshRows = () => (S.st?.models || []).forEach(updateRow);
H.refreshRows = refreshRows;

// —— 吸底操作条（照模型中心：一致则预填、取消再保存 = 批量撤；不一致则全空、只追加）——
let barDests = new Set(), barInit = [], barSame = true;
function selChanged() {
  const ms = [...S.sel].map(model).filter(Boolean);
  const sets = ms.map((m) => AG.filter((a) => (m.agents || []).includes(a)).join(','));
  barSame = sets.every((s) => s === sets[0]);
  barInit = barSame && sets.length ? sets[0].split(',').filter(Boolean) : [];
  barDests = new Set(barInit);
  renderBar();
  $('#mlist', root)?.classList.toggle('picking', S.sel.size > 0);
}
function renderBar() {
  const bar = $('.lm-bar', root);
  if (!bar) return;
  const n = S.sel.size;
  if (!n || topPage()?.dataset.key !== 'home') { hideBar(); return; }
  const changed = barSame ? AG.some((a) => barDests.has(a) !== barInit.includes(a)) : barDests.size > 0;
  let note = '';
  if (!barSame) note = t('这几个模型给的不一样：勾上的会加到每一个上，原来的不撤。');
  else if (barInit.some((a) => !barDests.has(a))) note = n > 1 ? t('取消勾选再保存 = 从这几个模型上撤掉。') : t('取消勾选再保存 = 从这个模型上撤掉。');
  else if (barDests.has('codex') && !barInit.includes('codex')) note = t('Codex 只认 Responses 接口：bridge 的模型网关替它翻译成 Chat Completions。');
  const missing = [...S.sel].map(model).filter((m) => m?.missing?.length || m?.state === 'missing');
  if (!note && missing.length) note = t('{list} 还缺文件：给了也要等补齐才能用。', { list: missing.map((m) => m.label).join(lang() === 'en' ? ', ' : '、') });
  if (bar.dataset.built !== '1') {
    bar.dataset.built = '1';
    bar.innerHTML = `<p class="bar-msg" data-v="msg"></p>
      <div class="bar-main">
        <div class="bar-sel"><span class="bar-n" data-v="n"></span><button type="button" class="tbtn" data-act="clearsel">${t('清除')}</button></div>
        <div class="bar-to" role="group" aria-label="${esc(t('添加到'))}"><span class="bar-lab">${t('添加到')}</span>
          ${AG.map((a) => `<button type="button" class="dest" data-dest="${a}" role="checkbox"><span class="cb">${I.check}</span><span class="stack" style="--s:16px"><span class="ag" data-ag="${a}">${agImg(a)}</span></span><span class="dn">${agName(a)}</span></button>`).join('')}
        </div>
        <button type="button" class="save" data-act="savebar">${t('保存')}</button>
      </div>`;
  }
  $('[data-v="n"]', bar).textContent = t('已选 {n}', { n });
  const msg = $('[data-v="msg"]', bar);
  msg.textContent = note;
  msg.hidden = !note;
  for (const b of $$('.dest', bar)) {
    const on = barDests.has(b.dataset.dest);
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on);
    $('.cb', b).classList.toggle('on', on);
  }
  $('.save', bar).disabled = !changed;
  bar.classList.add('up');
  bar.removeAttribute('inert');
  bar.removeAttribute('aria-hidden');
}
function hideBar() {
  const bar = $('.lm-bar', root);
  if (!bar) return;
  bar.classList.remove('up');
  bar.setAttribute('inert', '');
  bar.setAttribute('aria-hidden', 'true');
}
H.hideBar = hideBar;
async function saveBar(btn) {
  const ms = [...S.sel].map(model).filter(Boolean);
  const to = AG.filter((a) => barDests.has(a));
  btn.classList.add('busy'); btn.disabled = true;
  const r = await call('models/agents', { ids: ms.map((m) => m.id), agents: to, mode: barSame ? 'set' : 'add' });
  btn.classList.remove('busy'); btn.disabled = false;
  if (!r) return;
  for (const nm of r.models || []) { const i = S.st.models.findIndex((x) => x.id === nm.id); if (i >= 0) S.st.models[i] = { ...S.st.models[i], ...nm }; }
  const names = ms.map((m) => m.label).join(lang() === 'en' ? ', ' : '、');
  S.sel.clear();
  hideBar();
  refreshRows();
  $('#mlist', root)?.classList.remove('picking');
  const all = AG.filter((a) => ms.every((m) => (model(m.id)?.agents || []).includes(a)));
  toast(barSame && !to.length ? t('已保存：{names} 不再给任何 agent', { names }) : t('已保存：{names} → {list}', { names, list: agList(barSame ? to : all) }));
}

// —— 运行方式 ——
function renderPolicy() {
  const sec = $('#secPolicy', root);
  if (!sec) return;
  const p = S.st.policy || {};
  const key = JSON.stringify([p, S.st.multiUser, lang()]);
  if (sec.dataset.k === key) return;
  sec.dataset.k = key;
  sec.innerHTML = `<div class="sec-h"><h2>${t('运行方式')}</h2></div>
    <div class="card rows">
      <div class="row"><div class="row-tx"><div class="row-t">${t('按需加载')}</div><div class="row-s">${t('agent 用到没加载的模型时，自动把它加载上')}</div></div>${sw('autoLoad', p.autoLoad)}</div>
      <div class="row"><div class="row-tx"><div class="row-t">${t('自动切换')}</div><div class="row-s">${p.autoLoad ? t('显卡上在跑别的模型时，等它手上的请求做完再换；关掉就回一句「到设置里切换」') : t('要先开按需加载')}</div></div>${sw('autoSwitch', p.autoSwitch && p.autoLoad, !p.autoLoad)}</div>
      <div class="row wrapv"><div class="row-tx"><div class="row-t">${t('空闲卸载')}</div><div class="row-s">${t('这么久没有请求就卸载，放出显存和内存')}</div></div>${seg('idle', [{ v: 0, l: t('不卸载') }, { v: 15, l: t('15 分钟') }, { v: 30, l: t('30 分钟') }, { v: 60, l: t('1 小时') }, { v: 120, l: t('2 小时') }], p.idleMinutes ?? 60)}</div>
      ${S.st.multiUser ? `<div class="row"><div class="row-tx"><div class="row-t">${t('成员也能用')}</div><div class="row-s">${t('多用户服务器上，成员的会话也能选本机模型（占的是你的显卡）')}</div></div>${sw('members', !!p.members)}</div>` : ''}
      <div class="row stackv" data-v="dirrow"><div class="row-h"><div class="row-tx"><div class="row-t">${t('下载的模型存到')}</div><div class="row-s"><span class="mono">${esc(p.modelDir || '')}</span>${p.modelDir ? '' : t('自动：数据盘里剩余空间最大的那块盘')}</div></div><button type="button" class="btn sm" data-act="editdir">${t('改')}</button></div></div>
    </div>`;
  placeThumbs(sec, false);
}
async function setPolicy(patch) {
  const r = await call('policy', patch);
  if (r?.policy) { S.st.policy = r.policy; renderPolicy(); renderRun(); }
  else renderPolicy();
}

// —— 这台电脑（体检）——
function renderPc() {
  const sec = $('#secPc', root);
  if (!sec) return;
  const d = S.doctor;
  const checks = d?.checks || [];
  const bad = checks.filter((c) => c.ok === 'fail').length, warn = checks.filter((c) => c.ok === 'warn').length;
  const s = !d ? t('正在检查…') : bad ? t('{n} 项不过关，点开看怎么修', { n: bad }) : warn ? t('{n} 项要留意', { n: warn }) : t('{n} 项都过了', { n: checks.length });
  sec.innerHTML = `<div class="sec-h"><h2>${t('这台电脑')}</h2></div>
    <div class="card rows"><div class="row click" data-act="opendoctor" tabindex="0" role="button"><span class="row-ic">${I.monitor}</span>
      <div class="row-tx"><div class="row-t">${esc(d?.summary || t('体检'))}</div><div class="row-s ${bad ? 'crit' : warn ? 'warn' : ''}">${s}</div></div>
      ${bad ? `<span class="badge crit">${t('要修')}</span>` : warn ? `<span class="badge warn">${t('要留意')}</span>` : ''}${chev}</div></div>`;
}
H.renderPc = renderPc;

// —— 引擎 ——
function renderEngines() {
  const sec = $('#secEngines', root);
  if (!sec) return;
  const es = S.st.engines || [];
  const ins = S.install && S.install.state !== 'done' && S.install.state !== 'error' ? S.install : null;
  const ls = llamas();
  const rows = [];
  if (!ls.length) {
    rows.push(`<div class="row"><span class="row-ic">${I.cube}</span><div class="row-tx"><div class="row-t">${t('还没有 llama.cpp')}</div>
      <div class="row-s">${ins ? esc(ins.note || t('正在装…')) : t('llama.cpp 能跑任何 GGUF 模型。按这台电脑的显卡挑官方发布包，从 GitHub 下载（约 220 MB）')}</div>
      ${ins ? `<div class="prog" style="margin-left:0"><i style="width:${(ins.pct || 0) * 100}%"></i></div>` : ''}</div>
      ${ins ? '' : `<button type="button" class="btn sm" data-act="installllama">${t('装 llama.cpp')}</button>`}</div>`);
  } else {
    const cur = curLlama();
    const used = (S.st.models || []).flatMap((m) => m.deploys || [m]).filter((d) => d.kind === 'llamacpp').length;
    const newer = S.engInfo?.latest?.newer;
    rows.push(`<div class="row click" data-act="openengine" data-id="llamacpp" tabindex="0" role="button"><span class="row-ic">${I.cube}</span><div class="row-tx"><div class="row-t">llama.cpp ${esc(cur?.version || '')}</div><div class="row-s">${t('{a} 个版本 · {b} 份部署在用', { a: ls.length, b: used })} · <span class="mono">${esc(cur?.dir || '')}</span></div></div>${ins ? `<span class="badge">${t('正在装 {n}%', { n: Math.round((ins.pct || 0) * 100) })}</span>` : newer ? `<span class="badge">${t('有新版本')}</span>` : ''}${chev}</div>`);
  }
  // Strata：几个版本、几份部署跑在它上面（旧版上还剩几份）
  const strs = es.filter((e) => e.kind === 'strata');
  if (strs.length) {
    const def = strs.find((e) => e.id === S.st.strataDefault) || strs[0];
    const deps = (S.st.models || []).flatMap((m) => (m.deploys || []).filter((d) => d.kind === 'strata'));
    const old = deps.filter((d) => d.engine === 'strata').length;
    const hasNew = strs.some((e) => e.channel === 'release');
    const run = Deploy.runningJob('strata-install');
    rows.push(`<div class="row click" data-act="openengine" data-id="strata" tabindex="0" role="button"><span class="row-ic">${I.cube}</span><div class="row-tx"><div class="row-t">Strata ${esc(def.version || '')}</div><div class="row-s">${t('{a} 个版本 · {b} 份部署', { a: strs.length, b: deps.length })}${old && hasNew ? t('（{n} 份还在旧版上）', { n: old }) : ''} · <span class="mono">${esc(def.dir || '')}</span></div></div>${run ? `<span class="badge">${t('正在装')}</span>` : !hasNew ? `<span class="badge">${t('有新版本')}</span>` : ''}${chev}</div>`);
  }
  // Basalt：NVIDIA Blackwell（RTX 50 系）专用引擎
  const bs = es.filter((e) => e.kind === 'basalt');
  const bRun = Deploy.runningJob('basalt-install');
  if (bs.length) {
    const def = bs.find((e) => e.id === S.st.basaltDefault) || bs[0];
    const bdeps = (S.st.models || []).flatMap((m) => (m.deploys || []).filter((d) => d.kind === 'basalt'));
    rows.push(`<div class="row click" data-act="openengine" data-id="basalt" tabindex="0" role="button"><span class="row-ic">${I.bolt}</span><div class="row-tx"><div class="row-t">Basalt ${esc(def.version || '')}</div><div class="row-s">${t('{a} 个版本 · {b} 份部署', { a: bs.length, b: bdeps.length })} · <span class="mono">${esc(def.dir || '')}</span></div></div>${bRun ? `<span class="badge">${t('正在装')}</span>` : ''}${chev}</div>`);
  } else if (S.st.basaltHw?.ok) {
    rows.push(`<div class="row click" data-act="openengine" data-id="basalt" tabindex="0" role="button"><span class="row-ic">${I.bolt}</span><div class="row-tx"><div class="row-t">Basalt</div><div class="row-s">${t('Blackwell（RTX 50 系）专用：原生 NVFP4 与 DFlash 2，点开一键安装')}</div></div>${bRun ? `<span class="badge">${t('正在装')}</span>` : `<span class="badge">${t('可安装')}</span>`}${chev}</div>`);
  }
  // 图像引擎（Qwen Image）：只列出来、不点开；正在装时带进度
  const imgEng = es.find((e) => e.kind === 'qwen-image');
  const ii = S.imgInstall && S.imgInstall.state === 'running' ? S.imgInstall : null;
  if (imgEng || ii) {
    const im = (S.st.models || []).find(isImage);
    rows.push(`<div class="row"><span class="row-ic">${I.image}</span><div class="row-tx"><div class="row-t">Qwen Image</div>
      <div class="row-s">${ii ? esc(ii.note || t('正在装…')) : `${t('出图用，只给 Media Studio')}${im?.image?.home ? ` · <span class="mono">${esc(im.image.home)}</span>` : ''}`}</div>
      ${ii ? `<div class="prog" style="margin-left:0"><i style="width:${(ii.pct || 0) * 100}%"></i></div>` : ''}</div>${ii ? `<span class="badge">${t('正在装 {n}%', { n: Math.round((ii.pct || 0) * 100) })}</span>` : ''}</div>`);
  }
  const ext = (S.st.models || []).filter((m) => m.kind === 'external' || m.kind === 'command');
  if (ext.length) rows.push(`<div class="row"><span class="row-ic">${I.server}</span><div class="row-tx"><div class="row-t">${t('已在跑的服务 / 自定义命令')}</div><div class="row-s">${esc(ext.map((m) => m.label).join(' · '))}</div></div></div>`);
  sec.innerHTML = `<div class="sec-h"><h2>${t('引擎')}</h2></div><div class="card rows">${rows.join('')}</div>`;
}
H.renderEngines = renderEngines;

// —— 最近请求 ——
let reqShow = 6;
// 时间列只有一格宽：一天以内写 时:分，更早的写 月-日（悬停看全）
function reqTime(v) {
  const s = hm(v);
  const d = Date.now() - (typeof v === 'number' ? v : Date.parse(v));
  return d < 20 * 3600e3 ? s.slice(-5) : s.slice(0, 5);
}
function reqRow(r, isNew) {
  // 0.3.0 并过模型的（老版 Strata 的几条）：老记录里的 id 按别名找回现在的模型
  const m = model(r.model) || (S.st.models || []).find((x) => (x.aliases || []).includes(r.model));
  const name = m ? m.label : r.model;
  const notes = [];
  // 出图的请求没有 token：「输入 → 输出」那格写张数和尺寸，步数记在模型名下面
  const img = r.kind === 'image' || isImage(m);
  if (r.dep) notes.push(esc(r.dep));
  if (img && r.steps) notes.push(t('{n} 步', { n: r.steps }));
  if (r.queueMs > 500) notes.push(t('排队 {n} 秒', { n: secs(r.queueMs) }));
  if (r.loadMs > 500) notes.push(t('加载 {n} 秒', { n: secs(r.loadMs) }));
  const bad = r.error || (r.status && r.status >= 400);
  return `<div class="req${isNew ? ' new' : ''}">
    <span class="t" title="${esc(hm(r.t))}">${esc(reqTime(r.t))}</span>
    <span class="who"><span class="ag" style="--s:14px">${agImg(r.who)}</span><span class="wn">${esc(agName(r.who || 'api'))}${r.sub ? `<small>${t('子 agent')}</small>` : ''}</span></span>
    <span class="md">${esc(name)}${bad ? `<small class="crit">${esc(t('没发出：{e}', { e: r.error || r.status }))}</small>` : notes.length ? `<small>${notes.join(' · ')}</small>` : ''}</span>
    <span class="tk">${bad ? '—' : img ? `${t('{n} 张', { n: r.count || 1 })}${r.width ? ` · ${r.width}×${r.height}` : ''}` : `${kfmt(r.inT)} → ${kfmt(r.outT)}`}</span>
    <span class="sp">${bad || !r.genTps ? '' : `${Math.round(r.genTps)} tok/s`}</span>
    <span class="du">${bad && !r.durMs ? '' : t('{n} 秒', { n: ((r.durMs || 0) / 1000).toFixed(1) })}</span>
  </div>`;
}
function renderReq(newCount = 0) {
  const sec = $('#secReq', root);
  if (!sec) return;
  const list = S.reqs.slice(0, reqShow);
  const td = S.st.today || {};
  sec.innerHTML = `<div class="sec-h"><h2>${t('最近请求')}</h2><span class="aside">${td.n ? t('今天 {n} 次 · 输入 {a} · 输出 {b} token', { n: td.n, a: wan(td.inT), b: wan(td.outT) }) : ''}</span></div>
    <div class="card">${S.reqs.length ? `
      <div class="req head"><span>${t('时间')}</span><span>${t('谁')}</span><span>${t('模型')}</span><span>${t('输入 → 输出')}</span><span>${t('生成速度')}</span><span style="text-align:right">${t('耗时')}</span></div>
      ${list.map((r, i) => reqRow(r, i < newCount)).join('')}` : `<div class="empty" style="padding:22px"><p style="margin:0">${t('还没有请求。agent 用本机模型时，每一次都记在这里：谁、哪个模型、多少 token、多快、有没有排队或加载。')}</p></div>`}
    </div>
    ${S.reqs.length > 6 ? `<p class="sec-foot"><button type="button" class="tlink" data-act="morereq">${reqShow > 6 ? t('收起') : t('再显示 {n} 条', { n: Math.min(20, S.reqs.length - 6) })}</button></p>` : ''}`;
}

// —— 连接 ——
let connOpen = false, keyShown = '';
function renderConn() {
  const sec = $('#secConn', root);
  if (!sec) return;
  const r = S.st.router || {};
  const key = JSON.stringify([r, keyShown, connOpen]);
  if (sec.dataset.k === key) return;
  sec.dataset.k = key;
  const url = r.url || (r.port ? `http://127.0.0.1:${r.port}/v1` : '');
  sec.innerHTML = `<button type="button" class="fold-h${connOpen ? ' open' : ''}" data-act="fold" aria-expanded="${connOpen}">${I.chevR}${t('连接')}</button>
    <div class="fold-b${connOpen ? ' open' : ''}"><div><div class="card rows" style="margin-top:6px">
      <div class="row stackv"><div class="row-tx"><div class="row-t">${t('路由地址')}</div><div class="row-s">${t('bridge 以外的程序也能用：按模型名调用，同样按需加载、排队切换')}</div></div>
        <div class="copyf"><span data-v="url">${esc(url)}</span><button type="button" data-act="copy" data-copy="url" title="${esc(t('复制'))}" aria-label="${esc(t('复制地址'))}">${I.copy}</button></div></div>
      <div class="row stackv"><div class="row-tx"><div class="row-t">Key</div><div class="row-s">${t('只在这台电脑上有效；各个 agent 用的也是它')}</div></div>
        <div class="copyf"><span data-v="key">${esc(keyShown || `lm-••••••••••••••••••••${r.keyTail || ''}`)}</span><button type="button" data-act="reveal" title="${esc(keyShown ? t('藏起来') : t('显示'))}" aria-label="${esc(keyShown ? t('藏起来') : t('显示 Key'))}">${I.eye}</button><button type="button" data-act="copy" data-copy="key" title="${esc(t('复制'))}" aria-label="${esc(t('复制 Key'))}">${I.copy}</button></div></div>
    </div></div></div>`;
}
async function copyText(s) {
  try { await navigator.clipboard.writeText(s); return true; } catch {}
  // 不透明源里剪贴板接口常被拦：退回选中 + execCommand
  const ta = document.createElement('textarea');
  ta.value = s; ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
  document.body.appendChild(ta); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}

// ═══ 加载 / 卸载 / 切换 ═══
async function confirmUnload() {
  const cur = S.st.current, m = cur && model(cur.id);
  if (!m) return false;
  const mib = cur.selfMiB || m.est?.total || 0;
  return !!(await confirmBox({
    title: t('卸载 {name}？', { name: m.label }),
    text: t('放出约 {n} GB 显存。按需加载开着的话，下次有 agent 用它会自动加载回来（{t}）。', { n: gb(mib), t: loadText(loadSecOf(m)) }),
    acts: [{ label: t('卸载'), cls: 'pri', v: 1 }],
  }));
}
export async function loadModel(id) {
  const cur = S.st.current;
  if (cur && cur.id !== id && cur.phase === 'on' && S.st.lastUse && Date.now() - (toDate(S.st.lastUse.at)?.getTime() || 0) < 15000) {
    // 刚有 agent 在用：先问一句
    if (!(await confirmBox({ title: t('换成 {name}？', { name: model(id)?.label }), text: t('{name} 正在被用；换了的话它手上的请求会等这次加载完。', { name: model(cur.id)?.label }), acts: [{ label: t('换'), cls: 'pri', v: 1 }] }))) return;
  }
  await call('load', { id });
}
H.loadModel = loadModel;
H.goModel = (id) => H.openModel(id);
H.openEngine = (k) => Pages.openEngine(k);
H.onJob = () => { renderEngines(); Strata.refresh(); Basalt.refresh(); };
H.confirmUnload = confirmUnload;
H.navSync = () => navSync();

// ═══ 事件 ═══
async function onClick(e) {
  const tg = e.target;
  for (const h of [Deploy.onClick, Strata.onClick, Basalt.onClick, Detail.onClick, Add.onClick, Pages.onClick]) if (await h(e)) return;
  const sgBtn = tg.closest('.sg button');
  if (sgBtn && !sgBtn.disabled && sgBtn.closest('#secPolicy')) {
    const sg = sgBtn.closest('.sg');
    setSeg(sg, sgBtn.dataset.v);
    if (sg.dataset.sg === 'idle') { const v = Number(sgBtn.dataset.v); await setPolicy({ idleMinutes: v }); toast(v ? t('闲置 {t}后自动卸载', { t: idleL(v) }) : t('不自动卸载')); }
    return;
  }
  const swB = tg.closest('[data-sw]');
  if (swB && !swB.disabled && swB.closest('#secPolicy')) {
    const k = swB.dataset.sw;
    const on = !swB.classList.contains('on');
    swB.classList.toggle('on', on);
    swB.setAttribute('aria-checked', on);
    await setPolicy({ [k]: on });
    return;
  }
  const act = tg.closest('[data-act]');
  const a = act?.dataset.act;
  if (a === 'sel') {
    e.stopPropagation();
    const id = act.closest('.mrow').dataset.id;
    S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id);
    updateRow(model(id));
    if (S.sel.has(id)) $('.cb', act).animate([{ transform: 'scale(.82)' }, { transform: 'scale(1.08)' }, { transform: 'scale(1)' }], { duration: 220, easing: 'cubic-bezier(.2,0,0,1)' });
    selChanged();
    return;
  }
  const dest = tg.closest('.lm-bar .dest');
  if (dest) {
    const id = dest.dataset.dest;
    barDests.has(id) ? barDests.delete(id) : barDests.add(id);
    renderBar();
    $('.cb', dest).animate([{ transform: 'scale(.82)' }, { transform: 'scale(1.06)' }, { transform: 'scale(1)' }], { duration: 200, easing: 'cubic-bezier(.2,0,0,1)' });
    return;
  }
  const row = tg.closest('.mrow');
  if (row && !a) { const m = model(row.dataset.id); if (m?.state === 'pending') Add.openPending(m); else H.openModel(row.dataset.id); return; }

  switch (a) {
    case 'add': Add.openAdd(); break;
    case 'clearsel': S.sel.clear(); refreshRows(); selChanged(); break;
    case 'savebar': saveBar(act); break;
    case 'back': pop(); break;
    case 'phback': if (depth() > 1) pop(); else api.back?.(); break;
    case 'openmodel': H.openModel(act.dataset.id); break;
    case 'openengine': Pages.openEngine(act.dataset.id); break;
    case 'opendoctor': Pages.openDoctor(); break;
    case 'notice': noticeAct((S.st.notices || [])[Number(act.dataset.i)], act); break;
    case 'unload': if (await confirmUnload()) call('unload', {}); break;
    case 'cancelload': call('cancel-load', {}); break;
    case 'switchmenu': case 'loadmenu': {
      const cur = S.st.current;
      const items = (S.st.models || []).filter((m) => m.kind !== 'external' && m.state !== 'downloading' && m.state !== 'pending').map((m) => {
        const miss = m.state === 'missing' || m.missing?.length;
        const on = cur?.id === m.id;
        return {
          id: m.id, label: m.label, logo: logoOf(m), logoCls: logoCls(m), disabled: !!miss || on,
          sub: miss ? t('缺文件') : on ? t('在跑') : `${m.engineLabel ? `${m.engineLabel} · ` : ''}${loadText(loadSecOf(m))}${m.kind === 'strata' && m.meta?.ramGB ? t(' · 专家常驻内存 {n} GB', { n: m.meta.ramGB }) : m.est?.total ? t(' · 显存约 {n} GB', { n: gb(m.est.total) }) : ''}`,
        };
      });
      const id = await openMenu(act, items);
      if (id) loadModel(id);
      break;
    }
    case 'forceswitch': {
      const q = S.st.queue;
      if (!q) break;
      const cur = S.st.current, b = queueBusy(q, cur, cur ? model(cur.id) : null);
      const who = b.who.length ? agList(b.who) : t('手上的请求');
      // 在途是图像生成：后端会直接结束出图进程，这张图作废
      const text = b.img ? t('{who} 正在出的这张图会作废（它会报一次错，可以重试）。', { who }) : t('{who} 正在生成的那条回答会被打断（它会报一次错，可以重试）。', { who });
      if (await confirmBox({ title: t('现在就换？'), text, acts: [{ label: t('打断并切换'), cls: 'danger solid', v: 1 }] })) call('queue/force', {});
      break;
    }
    case 'dropqueue': call('queue/cancel', {}); break;
    case 'installllama': {
      act.classList.add('busy'); act.disabled = true;
      const r = await call('engines/llamacpp/install', {});
      if (!r) { act.classList.remove('busy'); act.disabled = false; }
      break;
    }
    case 'morereq': reqShow = reqShow > 6 ? 6 : 26; renderReq(); break;
    case 'fold': connOpen = !connOpen; act.classList.toggle('open', connOpen); act.setAttribute('aria-expanded', connOpen); act.nextElementSibling.classList.toggle('open', connOpen); $('#secConn', root).dataset.k = JSON.stringify([S.st.router || {}, keyShown, connOpen]); break;
    case 'reveal': {
      if (keyShown) keyShown = '';
      else { const r = await call('router/key'); if (!r?.key) return; keyShown = r.key; }
      renderConn();
      break;
    }
    case 'copy': {
      let s = '';
      if (act.dataset.copy === 'url') s = $('[data-v="url"]', root)?.textContent || '';
      else { if (!keyShown) { const r = await call('router/key'); if (!r?.key) return; s = r.key; } else s = keyShown; }
      toast((await copyText(s)) ? t('已复制') : t('复制不了：点眼睛显示出来，再手动选中复制'));
      break;
    }
    case 'editdir': editDir(act); break;
    case 'savedir': {
      const v = $('[data-in="moddir"]', root)?.value.trim() ?? '';
      await setPolicy({ modelDir: v });
      toast(v ? t('新下载的模型存到 {p}', { p: v }) : t('改回自动'));
      break;
    }
    case 'canceldir': $('#secPolicy', root).dataset.k = ''; renderPolicy(); break;
    case 'toastact': { const el = $('.toast', root); el.classList.remove('on'); el._act?.(); break; }
    default: break;
  }
}
function editDir() {
  const row = $('[data-v="dirrow"]', root);
  if (!row || $('[data-in="moddir"]', row)) return;
  const p = S.st.policy || {};
  const box = document.createElement('div');
  box.className = 'srch';
  box.style.margin = '0';
  box.innerHTML = `<input class="inp mono" data-in="moddir" value="${esc(p.modelDir || '')}" placeholder="${esc(t('留空 = 自动'))}" spellcheck="false" aria-label="${esc(t('模型目录'))}"><button type="button" class="btn sm" data-act="canceldir">${t('取消')}</button><button type="button" class="btn sm pri" data-act="savedir">${t('保存')}</button>`;
  row.appendChild(box);
  $('input', box).focus();
}
function onKey(e) {
  const row = e.target.closest?.('.mrow');
  if (row && e.target === row) {
    if (e.key === 'Enter') { e.preventDefault(); const m = model(row.dataset.id); if (m?.state === 'pending') Add.openPending(m); else H.openModel(row.dataset.id); }
    if (e.key === ' ') { e.preventDefault(); $('.cbw[data-act="sel"]', row)?.click(); }
  }
  const r = e.target.closest?.('.row.click');
  if (r && e.target === r && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); r.click(); }
  if (e.key === 'Escape') { if ($('.menu', root)) closeMenu(); else if (Deploy.isOpen()) Deploy.close(); else if (Add.isOpen()) Add.closeAdd(); else if (depth() > 1 && !$('.dlg', root)) pop(); }
  if (e.key === 'Enter' && e.target.dataset?.in === 'moddir') $('[data-act="savedir"]', root)?.click();
  Add.onKey(e);
}
function onInput(e) {
  Detail.onInput(e);
  Add.onInput(e);
}

H.onPop = (pg, prev) => {
  Detail.onPop(pg);
  if (prev.dataset.key === 'home') { refreshRows(); renderBar(); }
};

boot().catch((e) => {
  console.error(e);
  document.body.innerHTML = `<div class="boot-err">${esc(t('页面没起来：{e}', { e: e?.message || e }))}</div>`;
});
