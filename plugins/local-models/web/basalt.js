// Basalt 引擎页：NVIDIA Blackwell（RTX 50 系 sm_120+ / CUDA 13）专用引擎——版本、更新、硬件检查、官方 .basalt 清单、登记本机 .basalt、占的硬盘。
// 清单那一块「添加模型 › Basalt」里也共用。
import { t, lang } from './i18n.js';
import { $, $$, esc, I } from './util.js';
import { S, H, root, call, push, toast } from './core.js';
import * as Deploy from './deploy.js';

let info = null;
const open = new Set(['qwen4-35b-a3b']);
const pg = () => $('.pg[data-key="engine:basalt"]', root);

export function openBasalt() {
  const p = push('engine:basalt', pageHTML());
  p.dataset.title = 'Basalt';
  H.navSync?.();
  load();
}
async function load() {
  const r = await call('engines/basalt');
  if (!r) return;
  info = r;
  repaint();
}
export function repaint() {
  const p = pg();
  if (!p) return;
  const y = p.scrollTop;
  $('.pg-in', p).innerHTML = pageHTML();
  p.scrollTop = y;
}
let refT = 0;
export function refresh() { if (!pg()) return; clearTimeout(refT); refT = setTimeout(load, 120); }

function versionsHTML() {
  const vs = info?.versions || [];
  if (!vs.length) return `<div class="fpath">${t('还没有装 Basalt。')}</div>`;
  const cur = info?.current;
  return vs.map((v) => {
    const on = v.id === cur;
    const ds = v.deps || [];
    const using = ds.length
      ? t('跑在它上面的：{list}', { list: [...new Set(ds.map((d) => `${d.label} · ${d.build}`))].join(lang() === 'en' ? '; ' : '；') })
      : t('还没有部署跑在它上面');
    const sub = `${t('端口 {p}', { p: v.port || 8083 })} · Blackwell CUDA 13`;
    return `<div class="qrow vrow sv${on ? ' on' : ''}">
      ${vs.length > 1 ? `<button type="button" class="sv-radio" data-act="basalt-select" data-id="${esc(v.id)}" role="radio" aria-checked="${on}" aria-label="${esc(t('新的部署用 {v}', { v: v.version }))}"><span class="radio"></span></button>` : ''}
      <span class="q"><span class="vrow-t">${esc(v.version)}</span><small class="mono">${esc(v.dir)}</small><small>${esc(sub)}</small><small class="sv-use">${esc(using)}</small></span>
      <span class="sz">${v.managed ? t('插件装的') : t('你自己的')}</span></div>`;
  }).join('');
}

function hwNoteHTML() {
  const hw = info?.hw;
  if (!hw) return '';
  if (!hw.ok) {
    return `<div class="note warn" style="margin-bottom:12px">${esc(t(hw.reason || '当前硬件不支持 Basalt'))}</div>`;
  }
  const py = info?.python;
  const g = hw.gpu || {};
  const bits = [];
  if (g.name) bits.push(`${g.name}${g.cc ? ` (sm_${String(Math.round(g.cc * 10))})` : ''}`);
  if (g.cuda) bits.push(`CUDA ${g.cuda}`);
  if (py?.version) bits.push(`Python ${py.version}`);
  else bits.push(t('未找到 Python 3.12+'));
  if (!info?.cuda13) bits.push(t('未检测到 CUDA 13 运行库'));
  const warn = !py || !info?.cuda13;
  return `<div class="note${warn ? ' warn' : ''}" style="margin-bottom:12px">${esc(bits.join(' · '))}${!py ? ` — ${t('basalt serve 需要 Python 3.12 或更高版本。')}` : ''}</div>`;
}

function updateHTML() {
  const lt = info?.latest;
  const run = Deploy.runningJob('basalt-install');
  const has = (info?.versions || []).length > 0;
  const hwOk = info?.hw?.ok !== false;
  let tt, s, btn;
  if (run) {
    tt = esc(Deploy.tj(run.title));
    s = t('点开看进度');
    btn = `<button type="button" class="btn sm" data-act="basalt-job" data-id="${esc(run.id)}">${t('看进度')}</button>`;
  } else if (!hwOk) {
    tt = t('当前显卡不支持 Basalt');
    s = esc(t(info?.hw?.reason || '需要 NVIDIA Blackwell（RTX 50 系 sm_120）与 CUDA 13'));
    btn = '';
  } else if (!has) {
    tt = lt?.version ? t('GitHub 上有 Basalt {v}（{d}）', { v: esc(lt.version), d: esc(lt.date || '') }) : t('装 Basalt');
    s = t('从 jesdga95/basalt 官方发布页下载预编译包（约 115 MB），核对 sha256、自动建 .venv 虚拟环境并冒烟检查。');
    btn = `<button type="button" class="btn sm pri" data-act="basalt-install">${I.download}${t('装')}</button>`;
  } else if (lt?.newer) {
    tt = t('有新版本 {v}（{d}）', { v: esc(lt.version), d: esc(lt.date || '') });
    s = t('装到独立版本目录，旧版本留着随时可退回。');
    btn = `<button type="button" class="btn sm pri" data-act="basalt-install" data-tag="${esc(lt.tag || lt.version)}">${t('更新')}</button>`;
  } else if (lt) {
    tt = t('已经是最新的（{v}）', { v: esc(lt.version) });
    s = t('只查 jesdga95/basalt 官方发布页；装新版本不会动现在在用的。');
    btn = `<button type="button" class="btn sm" data-act="basalt-check">${t('再查一次')}</button>`;
  } else {
    tt = t('查一下 GitHub 上有没有新版本');
    s = t('只查 jesdga95/basalt 官方发布页；装新版本不会动现在在用的。');
    btn = `<button type="button" class="btn sm" data-act="basalt-check">${t('查新版本')}</button>`;
  }
  return `<div class="row"><div class="row-tx"><div class="row-t">${tt}</div><div class="row-s">${s}</div></div>${btn}</div>`;
}

export function catalogHTML(inf, { sheet = false } = {}) {
  const has = (inf?.versions || []).length > 0;
  return (inf?.catalog || []).map((f) => {
    const on = open.has(f.k);
    const mine = (f.mine || []).map((x) => (x.basalt.length ? `${x.label}：${x.basalt.join('、')}` : x.uncensored ? `${x.label}${t('（无审查版请用本机 .basalt 登记）')}` : `${x.label}${t('：还没装 Basalt 版')}`));
    const builds = f.builds.map((b) => {
      const act = b.have
        ? `<span class="badge ok">${t('已经有了')}</span>`
        : b.no
          ? `<span class="cat-no">${esc(t(b.no))}</span>`
          : `<button type="button" class="btn sm" data-act="bcat-install" data-f="${esc(f.k)}" data-b="${esc(b.k)}"${has ? '' : ' disabled'}>${t('装')}</button>`;
      return `<div class="cat-b${b.warn ? ' warn' : ''}"><span class="cat-bt"><b>${esc(b.title)}</b><small>${esc(t(b.by))} · ${b.gb} GB${b.fit ? ` · ${esc(t(b.fit))}` : ''}</small></span>${act}</div>`;
    }).join('');
    return `<div class="cat${on ? ' open' : ''}" data-bcat="${esc(f.k)}">
      <button type="button" class="cat-h" data-act="bcat-fold" data-f="${esc(f.k)}" aria-expanded="${on}"><span class="cat-tx"><span class="cat-t">${esc(t(f.title))}</span><span class="cat-s">${esc(t(f.sub))}</span>${mine.length ? `<span class="cat-m">${t('你有：{list}', { list: esc(mine.join('；')) })}</span>` : ''}</span><span class="cat-n">${t('{n} 种文件', { n: f.builds.length })}</span>${I.chevR}</button>
      <div class="cat-bs"><div>${builds}${has ? '' : `<p class="cat-need">${t('要先装 Basalt 才能从清单装。')}</p>`}</div></div>
    </div>`;
  }).join('') + (sheet ? '' : `<p class="cat-foot">${t('也可以下载社区打包的 .basalt（如 Heretic 无审查版），在「添加模型 › 本机文件」里直接登记并挂到已有模型下。')}</p>`);
}

function diskHTML() {
  const ds = info?.disk || [];
  if (!ds.length) return `<div class="fpath">${t('还没有占用空间。')}</div>`;
  return ds.map((d) => `<div class="row"><div class="row-tx"><div class="row-t">${esc(t(d.title))}<span class="row-gb">${d.gb} GB</span></div><div class="row-s"><span class="mono">${esc(d.path || '')}</span>${d.items?.length ? `<br>${esc(d.items.join('；'))}` : ''}</div></div></div>`).join('');
}

function pageHTML() {
  const vs = info?.versions || [];
  return `<button type="button" class="lm-back" data-act="back">${I.chevL}${t('本机模型')}</button>
    <div class="dh"><span class="logo mono">${I.bolt}</span><div class="dh-tx"><h1 class="dh-name">Basalt</h1><div class="dh-s">${t('NVIDIA Blackwell（RTX 50 系）专用推理引擎，原生 NVFP4、连续批处理与 DFlash 2 块级投机解码，单文件 .basalt 免拆包。')}</div></div></div>
    ${!info ? `<div class="card"><div class="fpath">${t('正在读…')}</div></div>` : `
    ${hwNoteHTML()}
    <section class="sec"><div class="sec-h"><h2>${t('版本')}</h2><span class="aside">${vs.length > 1 ? t('新的部署用选中的那个') : ''}</span></div>
      <div class="card qlist">${versionsHTML()}</div>
    </section>
    <section class="sec"><div class="sec-h"><h2>${t('更新')}</h2></div><div class="card">${updateHTML()}</div></section>
    <section class="sec"><div class="sec-h"><h2>${t('官方 .basalt 模型包')}</h2><span class="aside">jesdga / Hugging Face</span></div>
      <div class="card cats">${catalogHTML(info)}</div>
    </section>
    <section class="sec"><div class="sec-h"><h2>${t('占的硬盘')}</h2></div><div class="card rows">${diskHTML()}</div></section>
    <section class="sec"><div class="sec-h"><h2>${t('怎么起')}</h2></div>
      <div class="card rows">
        <div class="row"><div class="row-tx"><div class="row-t">${t('插件直接拉起')}</div><div class="row-s">${t('用 {c} 脱离进程树启动，默认端口 8083（被占顺延），与 llama.cpp / Strata 共用同一张显卡槽。', { c: '<span class="mono">bin/basalt serve</span>' })}</div></div></div>
        <div class="row"><div class="row-tx"><div class="row-t">${t('专用 .basalt 单文件')}</div><div class="row-s">${t('一个文件内置权重、分词、识图投影与草稿头，不与 GGUF 共用文件。识图走 {v}，平时零额外显存占用。', { v: '<span class="mono">--vision dynamic</span>' })}</div></div></div>
        <div class="row"><div class="row-tx"><div class="row-t">${t('社区 .basalt 包')}</div><div class="row-s">${t('已下载的第三方 .basalt（含 Heretic 无审查版）可在「添加模型 › 本机文件」里一键识别并挂到已有模型下。')}</div></div><button type="button" class="btn sm" data-act="basalt-addlocal">${t('去登记')}</button></div>
      </div>
    </section>`}`;
}

export async function onClick(e) {
  const act = e.target.closest('[data-act]');
  const a = act?.dataset.act;
  switch (a) {
    case 'basalt-select': {
      const r = await call('engines/basalt/select', { id: act.dataset.id });
      if (r) { await load(); toast(t('新的部署用 Basalt {v}', { v: (info?.versions || []).find((v) => v.id === act.dataset.id)?.version || '' })); }
      return true;
    }
    case 'basalt-check': {
      act.classList.add('busy');
      const r = await call('engines/basalt/check', {});
      act.classList.remove('busy');
      if (r && info) { info.latest = r; repaint(); }
      return true;
    }
    case 'basalt-install': {
      const run = Deploy.runningJob('basalt-install');
      if (run) Deploy.openJob(run.id);
      else Deploy.openBasaltInstall(info?.latest, act.dataset.tag || '');
      return true;
    }
    case 'basalt-job': Deploy.openJob(act.dataset.id); return true;
    case 'basalt-addlocal': H.openAdd?.('local'); return true;
    case 'bcat-fold': {
      const k = act.dataset.f;
      open.has(k) ? open.delete(k) : open.add(k);
      for (const c of $$(`.cat[data-bcat="${CSS.escape(k)}"]`, root)) {
        c.classList.toggle('open', open.has(k));
        $('.cat-h', c).setAttribute('aria-expanded', open.has(k));
      }
      return true;
    }
    case 'bcat-install': {
      const inf = info || (await call('engines/basalt'));
      const f = inf?.catalog?.find((x) => x.k === act.dataset.f);
      const b = f?.builds.find((x) => x.k === act.dataset.b);
      if (f && b) Deploy.openBasaltCatalog(f, b);
      return true;
    }
    default: return false;
  }
}

export const getInfo = () => info;
export const setInfo = (r) => { info = r; };
