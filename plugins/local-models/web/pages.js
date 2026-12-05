// 首页之外的几块：「帮我装好」（空状态 + 步骤）、这台电脑（体检子页）、引擎子页（llama.cpp / Strata）。
import { t, joinList } from './i18n.js';
import { $, $$, esc, I, chev, gb, hm, fmtGB, sizeL, icon } from './util.js';
import { S, H, root, model, engine, llamas, curLlama, call, agList, toast, push, topPage, placeThumbs } from './core.js';

// ═══ 帮我装好 ═══
const QS_STEPS = [
  ['doctor', '检查这台电脑'], ['engine', '装 llama.cpp'], ['model', '下载推荐的模型'], ['load', '试加载'],
  ['bench', '测速'], ['accept', '验收'], ['agents', '勾给 Claude 和 dimensio'],
];
// 后端快照的 state：idle | run | done | fail（契约）；页面里叫 idle / running / done / failed，
// 另把「停在一半」（idle 但前面有做完的步）当 cancelled，入口按钮写「接着装」
export function qsState(q) {
  if (!q) return 'idle';
  const st = q.steps || [];
  const S0 = { run: 'running', fail: 'failed' }[q.state] || q.state;
  if (S0 === 'idle' && st.some((s) => s.state === 'done' || s.state === 'skip')) return 'cancelled';
  if (S0) return S0;
  if (q.error || st.some((s) => s.state === 'fail')) return 'failed';
  if (st.length && st.every((s) => s.state === 'done' || s.state === 'skip')) return 'done';
  if (st.some((s) => s.state === 'run' || s.state === 'done')) return 'running';
  return 'idle';
}
function recLine(rec) {
  const d = rec?.default;
  if (!d) return t('点一下，插件替你做完：检查这台电脑、装好 llama.cpp、下载一个适合这块显卡的模型、试跑并测速、跑一遍验收，最后给 Claude 和 dimensio 用。');
  return t('点一下，插件替你做完：检查这台电脑、装好 llama.cpp、下载推荐的 {name}（{n}）、试跑并测速、跑一遍验收，最后给 Claude 和 dimensio 用。', { name: d.label || d.repo, n: sizeL(d.size ? d.size / 1e9 : d.gb || 0) });
}
// 推荐为空（recommend 回 reason:'no-fit'）：说清跑不动的原因，给两条路，不出「帮我装好」
const noFit = (rec) => !!rec && (rec.reason === 'no-fit' || (rec.default === null && !(rec.more || []).length));
function noFitWhy(rec) {
  const ram = rec.ramGB ?? S.st.ram?.totalGB;
  const ramS = ram ? t('内存 {n} GB', { n: Math.round(ram) }) : '';
  const g = rec.gpu || null;
  const vram = g ? (g.vramGB ?? (g.totalMiB ? g.totalMiB / 1024 : g.totalGB)) : null;
  const gs = !g ? t('没有显卡') : vram ? t('{name} 只有 {n} GB 显存', { name: g.name || t('显卡'), n: Math.round(vram) }) : g.name || '';
  return [gs, ramS].filter(Boolean).join(t('，'));
}
function noFitHTML(rec) {
  return `<div class="sec-h"><h2>${t('模型')}</h2></div>
    <div class="card qs-intro nofit">
      <div class="empty-ic">${I.chip}</div>
      <h3>${t('这台电脑跑不动推荐的本机模型')}</h3>
      <p><span class="nofit-why">${esc(noFitWhy(rec))}</span>${t('。可以接局域网里另一台有显卡的电脑上已经在跑的服务，或者自己挑一个小模型（会慢）。')}</p>
      <div class="qs-two"><button type="button" class="btn pri lg" data-act="nofit-ep">${I.server}${t('接已在跑的服务')}</button><button type="button" class="btn lg" data-act="nofit-pick">${t('自己挑一个')}</button></div>
    </div>`;
}
export function renderQuickstart(sec, { empty, rec }) {
  let host = $('.qswrap', sec);
  if (!host) { host = document.createElement('div'); host.className = 'qswrap'; sec.prepend(host); sec.dataset.qs = '1'; }
  const q = S.st.quickstart;
  const state = qsState(q);
  const key = JSON.stringify([q, empty, rec?.default?.repo, rec?.tier, rec?.reason, q?.modelId ? model(q.modelId)?.agents : null]);   // 「已经给 … 用了」跟着去向变
  if (host.dataset.k === key) return;
  host.dataset.k = key;
  if (state === 'idle' || state === 'cancelled') {
    if (!empty) { host.innerHTML = ''; return; }
    if (noFit(rec)) { host.innerHTML = noFitHTML(rec); return; }
    const cpu = rec?.tier === 'cpu' || rec?.tier === 'none' || !S.st.gpu;
    host.innerHTML = `<div class="sec-h"><h2>${t('模型')}</h2></div>
      <div class="card qs-intro">
        <div class="empty-ic">${I.wand}</div>
        <h3>${t('还没有本机模型')}</h3>
        <p>${esc(recLine(rec))}${state === 'cancelled' ? ' ' + t('上次停在一半，接着点会从停下的那一步做。') : ''}</p>
        ${cpu ? `<div class="note warn qs-cpu">${t('这台电脑没读到能用的显卡：本机模型会跑在 CPU 上，很慢，只推荐很小的模型。也可以在「添加模型 › 已在跑的服务」里接局域网里另一台有显卡的电脑。')}</div>` : ''}
        <button type="button" class="btn pri lg" data-act="qsstart">${I.wand}${state === 'cancelled' ? t('接着装') : t('帮我装好')}</button>
        <div class="qs-alt"><button type="button" class="tlink" data-act="add">${t('我自己挑模型')}</button></div>
      </div>`;
    return;
  }
  const steps = (q.steps?.length ? q.steps : QS_STEPS.map(([id]) => ({ id, state: 'todo' })));
  const err = q.error || null;
  const rows = steps.map((s, i) => {
    const title = s.title || t((QS_STEPS.find((x) => x[0] === s.id) || [])[1] || s.id);
    const st = s.state || 'todo';
    const ic = st === 'done' && s.warn ? icon('warn') : st === 'done' ? icon('okc') : st === 'fail' ? icon('warn') : st === 'skip' ? '<span class="qs-dash"></span>' : st === 'run' ? '<span class="qs-spin"></span>' : `<span class="qs-num">${i + 1}</span>`;
    const failMsg = st === 'fail' ? s.error || (err && (err.step === s.id || !err.step) ? err.message || err.text : '') : '';
    const fix = st === 'fail' ? s.fix || (err && (err.step === s.id || !err.step) ? err.fix : '') : '';
    return `<div class="qs-step" data-s="${st}">
      <span class="qs-ic">${ic}</span>
      <div class="qs-tx"><div class="qs-t">${esc(title)}${st === 'run' && s.pct > 0 ? `<span class="num qs-p">${Math.round(s.pct * 100)}%</span>` : ''}</div>
        ${s.note && st !== 'fail' ? `<div class="qs-n">${esc(s.note)}</div>` : ''}
        ${st === 'run' && s.pct > 0 ? `<div class="prog"><i style="width:${s.pct * 100}%"></i></div>` : ''}
        ${failMsg ? `<div class="qs-err">${esc(failMsg)}</div>` : ''}
        ${fix ? `<div class="qs-fix"><b>${t('怎么修')}</b>${esc(fix)}</div>` : ''}
        ${st === 'fail' && isNoFit(s, err) ? `<div class="qs-acts"><button type="button" class="btn sm pri" data-act="nofit-ep">${t('接已在跑的服务')}</button><button type="button" class="btn sm" data-act="nofit-pick">${t('自己挑一个')}</button></div>`
          : st === 'fail' ? `<div class="qs-acts"><button type="button" class="btn sm pri" data-act="qsstart">${t('接着来')}</button>${s.id === 'doctor' || s.id === 'engine' ? `<button type="button" class="btn sm" data-act="opendoctor">${t('看体检')}</button>` : ''}</div>` : ''}
      </div></div>`;
  }).join('');
  const done = state === 'done';
  const m = q.modelId ? model(q.modelId) : null;
  const foot = state === 'running' ? `<span class="tx">${t('关掉这个页面也会接着做；随时能停，下次从停下的那一步接着来。')}</span><button type="button" class="btn sm ghost" data-act="qscancel">${t('停下')}</button>`
    : done ? `<span class="tx">${m ? t('装好了：{name} 已经给 {list} 用了。', { name: esc(m.label), list: agList(m.agents || []) }) : t('装好了。')}</span>${m ? `<button type="button" class="btn sm" data-act="openmodel" data-id="${esc(m.id)}">${t('去看看')}</button>` : ''}<button type="button" class="btn sm ghost" data-act="qshide">${t('收起')}</button>`
      : `<span class="tx">${t('停在了出错的那一步，前面做完的不会重做。')}</span><button type="button" class="btn sm ghost" data-act="qscancel">${t('不装了')}</button>`;
  host.innerHTML = `<div class="sec-h"><h2>${t('帮我装好')}</h2><span class="aside">${done ? `<span class="badge ok">${t('完成')}</span>` : state === 'failed' ? `<span class="badge warn">${t('卡住了')}</span>` : ''}</span></div>
    <div class="card qs-run"><div class="qs-steps">${rows}</div><div class="qs-foot">${foot}</div></div>`;
}

// 「帮我装好」体检后发现没有合适的模型：停在选模型那一步（后端在那一步或 error 上标 code:'no-fit'）
const isNoFit = (s, err) => s.code === 'no-fit' || s.reason === 'no-fit' || ((err?.code === 'no-fit' || err?.reason === 'no-fit') && (!err.step || err.step === s.id));

// ═══ 这台电脑（体检）═══
const OKI = { ok: () => icon('okc', 'ck ok'), warn: () => icon('warn', 'ck warn'), fail: () => icon('xc', 'ck crit') };
function doctorHTML() {
  const d = S.doctor;
  const checks = d?.checks || [];
  return `<button type="button" class="lm-back" data-act="back">${I.chevL}${t('本机模型')}</button>
    <div class="dh"><span class="logo mono">${I.monitor}</span><div class="dh-tx"><h1 class="dh-name">${t('这台电脑')}</h1><div class="dh-s">${esc(d?.summary || '')}${d?.tier && !String(d.summary || '').includes(d.tierLabel || d.tier) ? `<span class="sep">·</span>${t('档位 {t}', { t: esc(d.tierLabel || d.tier) })}` : ''}</div></div>
      <div class="dh-act"><button type="button" class="btn sm" data-act="recheck">${I.sync}${t('重新检查')}</button></div></div>
    <section class="sec"><div class="sec-h"><h2>${t('体检')}</h2><span class="aside">${d?.at ? t('{t} 查的', { t: hm(d.at) }) : ''}</span></div>
      <div class="card">${checks.length ? checks.map((c) => `<div class="chk ${esc(c.ok)}">${(OKI[c.ok] || OKI.ok)()}<div class="chk-tx"><div class="chk-t">${esc(c.title)}</div>${c.value ? `<div class="chk-v">${esc(c.value)}</div>` : ''}${c.fix && c.ok !== 'ok' ? `<div class="chk-fix">${esc(c.fix)}</div>` : ''}</div></div>`).join('') : `<div class="empty" style="padding:22px"><p style="margin:0">${d ? t('没有检查项') : t('正在检查…')}</p></div>`}</div>
      <p class="sec-foot">${t('体检只读这台电脑的信息，不改任何东西。不过关的项不一定影响使用，按「怎么修」处理后点「重新检查」。')}</p>
    </section>`;
}
export function openDoctor() {
  const pg = push('doctor', doctorHTML());
  pg.dataset.title = t('这台电脑');
  H.navSync?.();
  if (!S.doctor || S.doctor.quick !== false) recheck();
}
async function recheck(btn) {
  btn = btn || $('.pg[data-key="doctor"] [data-act="recheck"]', root);
  btn?.classList.add('busy');
  const d = await call('doctor');
  btn?.classList.remove('busy');
  if (!d) return;
  S.doctor = { ...d, quick: false, at: d.at || Date.now() };
  const pg = $('.pg[data-key="doctor"]', root);
  if (pg) $('.pg-in', pg).innerHTML = doctorHTML();
  H.renderPc();
}

// ═══ 引擎 ═══
const backendName = (b) => ({ cuda: 'CUDA', vulkan: 'Vulkan', cpu: 'CPU', metal: 'Metal', rocm: 'ROCm' }[b] || b || '');
// 「CUDA 13.5」：同一种后端分几个包时带上包的版本（插件 0.2.1 起才记 variant，之前装的只有后端名）
const buildName = (e) => `${backendName(e.backend)}${e.variant ? ` ${e.variant}` : ''}`;
// 右边那格只写来历（一句短话）：插件装的 / 迁移来的那句 / 你自己的。
// 插件装的不读 note：0.2.0 把冒烟输出和退档报错原文（带两段完整路径）写进了 note，放在这里会把整行撑乱
const origin = (e) => (e.managed ? t('插件装的') : e.note ? t(e.note) : t('你自己的'));
function llamaRow(e, cur) {
  const fb = (e.fellBack || []).map(buildName);
  return `<button type="button" class="qrow vrow${e.id === cur?.id ? ' on' : ''}" data-act="setllama" data-id="${esc(e.id)}"><span class="radio"></span>`
    + `<span class="q"><span class="vrow-t">${esc(e.version)} · ${esc(buildName(e))}</span><small class="mono">${esc(e.dir)}</small>`
    + `${fb.length ? `<small class="vrow-n">${t('先试的 {v} 没装上，换成了这个', { v: esc(joinList(fb)) })}</small>` : ''}</span>`
    + `<span class="sz">${esc(origin(e))}</span></button>`;
}
function llamaHTML() {
  const ls = llamas();
  const cur = curLlama();
  const info = S.engInfo || {};
  const lt = info.latest;
  const ins = S.install;
  const running = ins && ins.state !== 'done' && ins.state !== 'error';
  let upT, upS, btn = '';
  if (running) { upT = t('正在装 {v}', { v: esc(ins.tag || lt?.tag || '') }); upS = esc(ins.note || ''); }
  else if (ins?.state === 'error') { upT = t('没装上'); upS = esc(ins.note || ''); btn = `<button type="button" class="btn sm" data-act="dlllama">${t('重试')}</button>`; }
  else if (lt?.newer) { upT = t('GitHub 上有 {v}（{d} 发布）', { v: esc(lt.tag), d: esc(lt.date || '') }); upS = t('按这台电脑的显卡挑官方发布包，下完核对 sha256、先冒烟测一次；装不上会自动退到 Vulkan / CPU 版。旧版本都留着。'); btn = `<button type="button" class="btn sm" data-act="dlllama" data-tag="${esc(lt.tag)}">${I.download}${t('下载')}</button>`; }
  else if (lt) { upT = t('已经是最新的（{v}）', { v: esc(lt.tag) }); upS = t('只查官方发布页；装新版本不会动现在在用的'); btn = `<button type="button" class="btn sm" data-act="checkllama">${t('再查一次')}</button>`; }
  else { upT = t('查一下 GitHub 上有没有新版本'); upS = t('只查官方发布页；装新版本不会动现在在用的'); btn = `<button type="button" class="btn sm" data-act="checkllama">${t('查新版本')}</button>`; }
  return `<button type="button" class="lm-back" data-act="back">${I.chevL}${t('本机模型')}</button>
    <div class="dh"><span class="logo mono">${I.cube}</span><div class="dh-tx"><h1 class="dh-name">llama.cpp</h1><div class="dh-s">${t('能跑任何 GGUF 模型 · 插件直接拼 llama-server 的参数，不经启动脚本')}</div></div></div>
    <section class="sec"><div class="sec-h"><h2>${t('版本')}</h2><span class="aside">${t('新加的模型默认用选中的那个')}</span></div>
      <div class="card qlist">${ls.length ? ls.map((e) => llamaRow(e, cur)).join('') : `<div class="fpath">${t('还没有')}</div>`}</div>
    </section>
    <section class="sec"><div class="sec-h"><h2>${t('更新')}</h2></div>
      <div class="card"><div class="row"><div class="row-tx"><div class="row-t">${upT}</div><div class="row-s">${upS}</div>
        ${running ? `<div class="prog" style="margin-left:0"><i style="width:${(ins.pct || 0) * 100}%"></i></div>` : ''}</div>${btn}</div></div>
    </section>`;
}
function strataHTML() {
  const st = (S.st.engines || []).find((e) => e.kind === 'strata') || {};
  const ps = S.packs;
  return `<button type="button" class="lm-back" data-act="back">${I.chevL}${t('本机模型')}</button>
    <div class="dh"><span class="logo mono">${I.cube}</span><div class="dh-tx"><h1 class="dh-name">Strata</h1><div class="dh-s"><span class="mono">${esc(st.dir || '')}</span><span class="sep">·</span>${t('模型在 {d}', { d: `<span class="mono">${esc(st.dataDir || '')}</span>` })}<span class="sep">·</span>${t('端口 {p}', { p: st.port || 8081 })}</div></div></div>
    <section class="sec"><div class="sec-h"><h2>${t('打包')}</h2><span class="aside">${t('在 Strata-data 里找到的')}</span></div>
      <div class="card">${!ps ? `<div class="fpath">${t('正在找…')}</div>` : ps.map((p) => `<div class="row"><span class="row-ic">${I.folder}</span><div class="row-tx"><div class="row-t">${esc(p.name)}</div><div class="row-s">${p.broken ? `<span class="warn-t">${esc(p.broken)}</span>` : `<span class="mono">${esc(p.path)}</span> · ${fmtGB(p.gb)} GB`}</div></div>${p.added ? `<span class="badge">${t('已添加')}</span>` : p.broken ? `<span class="badge warn">${t('起不来')}</span>` : `<button type="button" class="btn sm" data-act="openadd-strata">${t('登记')}</button>`}</div>`).join('')}</div>
      <p class="sec-foot">${t('装新的打包：在 Strata 目录运行它自己的安装脚本，装好后到「添加模型 › Strata 打包」里登记。插件不碰 Strata 自己的打包流程。')}</p>
    </section>
    <section class="sec"><div class="sec-h"><h2>${t('怎么起')}</h2></div>
      <div class="card rows"><div class="row"><div class="row-tx"><div class="row-t">${t('启动脚本')}</div><div class="row-s">${t('沿用 {s}；变体、上下文、KV、识图、流式以 STRATA_* 环境变量交给它', { s: `<span class="mono">${esc(st.startScript || 'start-strata.bat')}</span>` })}</div></div></div>
      <div class="row"><div class="row-tx"><div class="row-t">${t('同一时间一个变体')}</div><div class="row-s">${t('几个打包共用 {p}：换变体 = 停掉再按要的那个起。路由按模型名转发，不会让换了的模型静默作答', { p: st.port || 8081 })}</div></div></div></div>
    </section>`;
}
export function openEngine(kind) {
  if (kind === 'llamacpp') {
    const pg = push('engine:llamacpp', llamaHTML());
    pg.dataset.title = 'llama.cpp';
  } else {
    const pg = push('engine:strata', strataHTML());
    pg.dataset.title = 'Strata';
    call('strata/packs').then((r) => { S.packs = r?.items || []; const p = $('.pg[data-key="engine:strata"]', root); if (p) $('.pg-in', p).innerHTML = strataHTML(); });
  }
  H.navSync?.();
}
function repaintLlama() {
  const pg = $('.pg[data-key="engine:llamacpp"]', root);
  if (pg) $('.pg-in', pg).innerHTML = llamaHTML();
}
// install 事件：{ pct, note, state, tag? }
export function onInstall(p) {
  repaintLlama();
  if (p?.state === 'done') {
    call('engines').then((e) => { if (e) { S.engInfo = e; H.renderEngines(); repaintLlama(); } });
    toast(t('llama.cpp {v} 装好了', { v: p.tag || '' }));
  }
  if (p?.state === 'error') toast(t('llama.cpp 没装上：{e}', { e: p.note || '' }), null, true);
}
let lastEng = '';
export function refresh() {
  const k = JSON.stringify(S.st.engines) + S.st.currentEngine;
  if (k !== lastEng) { lastEng = k; repaintLlama(); }
}

// ═══ 事件 ═══
export async function onClick(e) {
  const act = e.target.closest('[data-act]');
  switch (act?.dataset.act) {
    case 'qsstart': act.classList.add('busy'); act.disabled = true; S.qsHidden = false; if (!(await call('quickstart/start', {}))) { act.classList.remove('busy'); act.disabled = false; } return true;
    case 'qscancel': call('quickstart/cancel', {}); return true;
    case 'nofit-ep': H.openAdd('ep'); return true;
    case 'nofit-pick': H.openAdd('hub'); return true;
    case 'qshide': S.qsHidden = true; H.refresh(); return true;
    case 'recheck': recheck(act); return true;
    case 'setllama': {
      const r = await call('engines/llamacpp/select', { id: act.dataset.id });
      if (r) { S.st.currentEngine = act.dataset.id; $$('.qrow', topPage()).forEach((q) => q.classList.toggle('on', q.dataset.id === act.dataset.id)); H.renderEngines(); toast(t('新加的模型默认用 llama.cpp {v}', { v: engine(act.dataset.id)?.version || '' })); }
      return true;
    }
    case 'checkllama': {
      act.classList.add('busy');
      const r = await call('engines/llamacpp/check', {});
      act.classList.remove('busy');
      if (r) { S.engInfo = { ...(S.engInfo || {}), latest: r }; repaintLlama(); H.renderEngines(); }
      return true;
    }
    case 'dlllama': {
      act.classList.add('busy'); act.disabled = true;
      const r = await call('engines/llamacpp/install', act.dataset.tag ? { tag: act.dataset.tag } : {});
      if (r) { S.install = { pct: 0, note: t('正在连 GitHub…'), state: 'running', tag: act.dataset.tag }; repaintLlama(); H.renderEngines(); }
      else { act.classList.remove('busy'); act.disabled = false; }
      return true;
    }
    case 'openadd-strata': H.openAdd('strata'); return true;
    default: return false;
  }
}
