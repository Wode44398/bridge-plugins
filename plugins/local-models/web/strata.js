// Strata 引擎页：当一个正式的引擎来管——版本（官方发行版 / 以前从源码装的）、更新、它能跑哪些模型（它自己的清单）、占了多少硬盘、怎么起。
// 清单那一块「添加模型 › Strata」里也用。
import { t, lang } from './i18n.js';
import { $, $$, esc, I } from './util.js';
import { S, H, root, call, push, toast, confirmBox } from './core.js';
import * as Deploy from './deploy.js';

let info = null;
const open = new Set(['qwen4-35b-a3b']);   // 清单里展开的那几个模型
const pg = () => $('.pg[data-key="engine:strata"]', root);

export function openStrata() {
  const p = push('engine:strata', pageHTML());
  p.dataset.title = 'Strata';
  H.navSync?.();
  load();
}
async function load() {
  const r = await call('engines/strata');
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
// 状态变了（装好、迁好、清掉准备文件……）就重新取一次
let refT = 0;
export function refresh() { if (!pg()) return; clearTimeout(refT); refT = setTimeout(load, 120); }

const chanName = (v) => (v.channel === 'release' ? t('官方发行版') : t('源码版'));
function versionsHTML() {
  const vs = info?.versions || [];
  const cur = info?.current;
  const hasNew = vs.some((v) => v.channel === 'release');
  return vs.map((v) => {
    const on = v.id === cur;
    const ds = v.deps || [];
    const using = ds.length ? t('跑在它上面的：{list}', { list: [...new Set(ds.map((d) => `${d.label} · ${d.build}`))].join(lang() === 'en' ? '; ' : '；') }) : t('还没有部署跑在它上面');
    const parts = v.parts?.length ? v.parts.map((p) => `${Deploy.tj(p.name)} ${p.version}`).join(' · ') + (v.parts[0].build ? ` · ${v.parts[0].build}` : '') + ` · ${t('端口 {p}', { p: v.port })}` : t('模型在 {d} · 端口 {p}', { d: v.dataDir || '', p: v.port });
    const relV = vs.find((x) => x.channel === 'release')?.version || '';
    const mig = v.channel === 'source' && ds.length && hasNew ? `<div class="sv-acts"><button type="button" class="btn sm" data-act="strata-migrate">${t('迁到 {v}', { v: esc(relV || t('新版')) })}</button><span class="sv-n">${t('文件不动，先在新版上各试一份')}</span></div>` : '';
    return `<div class="qrow vrow sv${on ? ' on' : ''}">
      ${vs.length > 1 ? `<button type="button" class="sv-radio" data-act="strata-select" data-id="${esc(v.id)}" role="radio" aria-checked="${on}" aria-label="${esc(t('新的部署用 {v}', { v: v.version }))}"><span class="radio"></span></button>` : ''}
      <span class="q"><span class="vrow-t">${esc(v.version)} · ${chanName(v)}</span><small class="mono">${esc(v.dir)}</small><small>${esc(parts)}</small><small class="sv-use">${esc(using)}</small>${mig}</span>
      <span class="sz">${v.managed ? t('插件装的') : t('你自己的')}</span></div>`;
  }).join('');
}
function updateHTML() {
  const lt = info?.latest;
  const run = Deploy.runningJob('strata-install');
  const hasNew = (info?.versions || []).some((v) => v.channel === 'release');
  let tt, s, btn;
  if (run) { tt = esc(Deploy.tj(run.title)); s = t('点开看进度'); btn = `<button type="button" class="btn sm" data-act="strata-job" data-id="${esc(run.id)}">${t('看进度')}</button>`; }
  else if (!hasNew) { tt = lt?.version ? t('GitHub 上有官方发行版 {v}（{d}）', { v: esc(lt.version), d: esc(lt.date || '') }) : t('装官方发行版'); s = t('装到 %LOCALAPPDATA%\\Strata，自带 Python 和按显卡挑的引擎，不用管理员权限。新版本都从官方发布页拿，核过签名、先试起一次才换上。'); btn = `<button type="button" class="btn sm pri" data-act="strata-install">${I.download}${t('装')}</button>`; }
  else if (lt?.newer) { tt = t('有新版本 {v}（{d}）', { v: lt.version, d: lt.date }); s = t('在跑的 Strata 模型会先停；新引擎试起过一次才换上，旧的留着能退回。'); btn = `<button type="button" class="btn sm pri" data-act="strata-install">${t('更新')}</button>`; }
  else if (lt) { tt = t('已经是最新的（{v}）', { v: lt.version }); s = t('只查官方发布页；更新时新引擎先试起一次才换上，旧的留着能退回。'); btn = `<button type="button" class="btn sm" data-act="strata-check">${t('再查一次')}</button>`; }
  else { tt = t('查一下有没有新版本'); s = t('只查官方发布页；更新时新引擎先试起一次才换上，旧的留着能退回。'); btn = `<button type="button" class="btn sm" data-act="strata-check">${t('查新版本')}</button>`; }
  return `<div class="row"><div class="row-tx"><div class="row-t">${tt}</div><div class="row-s">${s}</div></div>${btn}</div>`;
}
// 清单：每个模型一行（你有什么、在用哪份），点开列出能装的文件
export function catalogHTML(inf, { sheet = false } = {}) {
  const hasNew = (inf?.versions || []).some((v) => v.channel === 'release');
  return (inf?.catalog || []).map((f) => {
    const on = open.has(f.k);
    const mine = (f.mine || []).map((x) => (x.strata.length ? `${x.label}：${x.strata.join('、')}${x.old ? t('，在旧版上') : ''}` : `${x.label}${x.canTry ? t('：能用 Strata 跑，还没试') : ''}`));
    const builds = f.builds.map((b) => {
      const act = b.have ? `<span class="badge ok">${t('已经有了')}</span>` : b.no ? `<span class="cat-no">${esc(t(b.no))}</span>`
        : `<button type="button" class="btn sm" data-act="cat-install" data-f="${esc(f.k)}" data-b="${esc(b.k)}"${hasNew ? '' : ' disabled'}>${t('装')}</button>`;
      return `<div class="cat-b${b.warn ? ' warn' : ''}"><span class="cat-bt"><b>${esc(b.title)}</b><small>${esc(t(b.by))} · ${b.gb} GB${b.fit ? ` · ${esc(t(b.fit))}` : ''}</small></span>${act}</div>`;
    }).join('');
    return `<div class="cat${on ? ' open' : ''}" data-cat="${esc(f.k)}">
      <button type="button" class="cat-h" data-act="cat-fold" data-f="${esc(f.k)}" aria-expanded="${on}"><span class="cat-tx"><span class="cat-t">${esc(t(f.title))}</span><span class="cat-s">${esc(t(f.sub))}</span>${mine.length ? `<span class="cat-m">${t('你有：{list}', { list: esc(mine.join('；')) })}</span>` : ''}</span><span class="cat-n">${t('{n} 种文件', { n: f.builds.length })}</span>${I.chevR}</button>
      <div class="cat-bs"><div>${builds}${hasNew ? '' : `<p class="cat-need">${t('要先装新版 Strata 才能从清单装。')}</p>`}</div></div>
    </div>`;
  }).join('') + (sheet ? '' : `<p class="cat-foot">${t('不在这张清单里的模型（比如 Qwen3.8 27B）Strata 不认，只能用 llama.cpp。')}</p>`);
}
function diskHTML() {
  return (info?.disk || []).map((d) => `<div class="row"><div class="row-tx"><div class="row-t">${esc(t(d.title))}<span class="row-gb">${d.gb} GB</span></div><div class="row-s"><span class="mono">${esc(d.path)}</span>${d.items?.length ? `<br>${esc(d.items.join('；'))}` : ''}${d.k === 'prep' ? `<br>${t('删了下次加载会重新准备（约 4 分钟）。')}` : d.k === 'spill' ? `<br>${t('长对话的缓存放不下时换到硬盘，最多 32 GB；停掉就清。')}` : ''}</div></div>${d.clean ? `<button type="button" class="btn sm" data-act="strata-clean">${t('清掉')}</button>` : ''}</div>`).join('');
}
function pageHTML() {
  const vs = info?.versions || [];
  const newV = vs.find((v) => v.channel === 'release');
  return `<button type="button" class="lm-back" data-act="back">${I.chevL}${t('本机模型')}</button>
    <div class="dh"><span class="logo mono">${I.cube}</span><div class="dh-tx"><h1 class="dh-name">Strata</h1><div class="dh-s">${t('专门跑几种混合专家大模型：专家放内存、显卡当缓存，同一块卡能开更长的上下文。只认它清单里的模型和文件。')}</div></div></div>
    ${!info ? `<div class="card"><div class="fpath">${t('正在读…')}</div></div>` : `
    <section class="sec"><div class="sec-h"><h2>${t('版本')}</h2><span class="aside">${vs.length > 1 ? t('新的部署用选中的那个') : ''}</span></div>
      <div class="card qlist">${versionsHTML()}</div>
      ${newV && vs.length > 1 ? `<p class="sec-foot">${t('两个版本各用各的端口（8082 / 8081），同一时间显卡上只跑一个模型。旧版留着，等迁过去的那几份试过、改用了再删。')}</p>` : ''}
    </section>
    <section class="sec"><div class="sec-h"><h2>${t('更新')}</h2></div><div class="card">${updateHTML()}</div></section>
    <section class="sec"><div class="sec-h"><h2>${t('能跑哪些模型')}</h2><span class="aside">${t('Strata 自己的清单')}</span></div>
      <div class="card cats">${catalogHTML(info)}</div>
    </section>
    <section class="sec"><div class="sec-h"><h2>${t('占的硬盘')}</h2></div><div class="card rows">${diskHTML()}</div></section>
    <section class="sec"><div class="sec-h"><h2>${t('怎么起')}</h2></div>
      <div class="card rows">
        <div class="row"><div class="row-tx"><div class="row-t">${t('插件替你敲命令')}</div><div class="row-s">${t('新版用 {c} 起（不弹界面）、{s} 停；每份部署各存一份启动配置，参数就是详情页里那些。', { c: '<span class="mono">strata launch --no-tui</span>', s: '<span class="mono">--stop</span>' })}</div></div></div>
        <div class="row"><div class="row-tx"><div class="row-t">${t('它不认的文件')}</div><div class="row-s">${t('Strata 按大小和 sha256 认文件：不在清单里的量化（比如 llama.cpp 那份 UD-Q4_K_M）起不来。插件先用 {c} 扫一遍再告诉你差什么。', { c: '<span class="mono">strata scan</span>' })}</div></div></div>
      </div>
    </section>`}`;
}

// ═══ 事件 ═══
export async function onClick(e) {
  const tg = e.target;
  const act = tg.closest('[data-act]');
  const a = act?.dataset.act;
  switch (a) {
    case 'strata-select': {
      const r = await call('engines/strata/select', { id: act.dataset.id });
      if (r) { await load(); toast(t('新的部署用 Strata {v}', { v: (info?.versions || []).find((v) => v.id === act.dataset.id)?.version || '' })); }
      return true;
    }
    case 'strata-check': {
      act.classList.add('busy');
      const r = await call('engines/strata/check', {});
      act.classList.remove('busy');
      if (r && info) { info.latest = r; repaint(); }
      return true;
    }
    case 'strata-install': Deploy.openStrataInstall(info?.latest); return true;
    case 'strata-job': Deploy.openJob(act.dataset.id); return true;
    case 'strata-migrate': {
      const run = Deploy.runningJob('migrate');
      if (run) Deploy.openJob(run.id); else Deploy.openMigrate(info);
      return true;
    }
    case 'strata-clean': {
      const d = (info?.disk || []).find((x) => x.k === 'prep');
      const v = await confirmBox({ title: t('清掉准备好的文件？'), text: t('放出约 {n} GB。用到的部署下次加载前会重新准备（约 4 分钟），别的不受影响。', { n: d?.gb || 0 }), acts: [{ label: t('清掉'), cls: 'danger solid', v: 1 }] });
      if (!v) return true;
      const r = await call('engines/strata/clean', {});
      if (r) { await load(); toast(t('清掉了，放出 {n} GB', { n: r.freedGB })); }
      return true;
    }
    case 'cat-fold': {
      const k = act.dataset.f;
      open.has(k) ? open.delete(k) : open.add(k);
      for (const c of $$(`.cat[data-cat="${CSS.escape(k)}"]`, root)) { c.classList.toggle('open', open.has(k)); $('.cat-h', c).setAttribute('aria-expanded', open.has(k)); }
      return true;
    }
    case 'cat-install': {
      const inf = info || (await call('engines/strata'));
      const f = inf?.catalog?.find((x) => x.k === act.dataset.f);
      const b = f?.builds.find((x) => x.k === act.dataset.b);
      if (f && b) Deploy.openCatalog(f, b);
      return true;
    }
    default: return false;
  }
}
export const getInfo = () => info;
export const setInfo = (r) => { info = r; };
