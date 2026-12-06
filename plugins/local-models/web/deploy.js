// 部署：一个模型可以有几份部署（引擎 + 文件 + 启动参数 + 实测），同一时间用一份。
// 详情页「部署」一节：几份并排对比（看），每份底下「改用这份」（做）；还能再加一份的引擎列成虚线一列，写估计值和「试一下」。
// 「试一份新的 / 装 Strata / 从清单装 / 把旧版迁过去」用同一张任务单：先看要做什么、调参数，开始后一步步走，做完给结果和下一步。
import { t, lang } from './i18n.js';
import { $, $$, esc, I, gb, ctxL, icon } from './util.js';
import { S, H, root, model, engine, call, seg, sw, setSeg, placeThumbs, toast, confirmBox } from './core.js';

// ═══ 小工具 ═══
// 后端给了 label（「llama.cpp b12977」「Strata 0.2.28」）就用它；没有就按引擎记录拼
export const engLabel = (d) => {
  if (!d) return '';
  if (d.label) return d.label;
  const e = engine(d.engine);
  return (d.kind === 'llamacpp' ? `llama.cpp ${e?.version || ''}` : d.kind === 'strata' ? `Strata ${e?.version || ''}` : d.kind === 'basalt' ? `Basalt ${e?.version || ''}` : '').trim();
};
export const engShort = (d) => (d?.kind === 'llamacpp' ? 'llama.cpp' : d?.kind === 'strata' ? 'Strata' : d?.kind === 'basalt' ? 'Basalt' : '');
// 新版 Strata（0.2.28 起）的部署：参数、显存估算都和旧版不一样
export const isS2 = (d) => d?.kind === 'strata' && !!(d.strata?.family || d.strata?.model || (d.engine && engine(d.engine)?.channel === 'release'));
export const isBasalt = (d) => d?.kind === 'basalt';
// 日期：「12-05」
const md = (v) => { const x = new Date(typeof v === 'number' ? v : Date.parse(v)); return isNaN(x) ? String(v || '') : `${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
const num = (n) => Number(n).toLocaleString('zh-CN');
export const ctxF = (n) => (n >= 1048576 ? `${Math.round(n / 1048576)}M` : ctxL(n));
const activeOf = (m) => (m.deploys || []).find((d) => d.active) || null;
const isNum = (v) => typeof v === 'number' && !isNaN(v);

// ═══ 「部署」一节 ═══
// 行：标签、取值（部署 / 候选）、哪边好（hi 越大越好、lo 越小越好）
const ROWS = [
  { k: 'ctx', l: '上下文', dep: (d) => [ctxF(d.launch?.ctx), (d.spd?.ctxNote && t(d.spd.ctxNote)) || (d.spd?.ctxMax > (d.launch?.ctx || 0) ? t('最多 {c}', { c: ctxF(d.spd.ctxMax) }) : '')], cand: (c) => [t('最多 {c}', { c: ctxF(c.est.ctxMax) }), ''], v: (d) => d.launch?.ctx, better: 'hi' },
  { k: 'gen', l: '生成', dep: (d) => (d.spd?.zh ? [`${d.spd.zh} tok/s`, d.spd.zhNote ? t(d.spd.zhNote) : d.spd.think ? t('开思考 {n}', { n: d.spd.think }) : ''] : [t('没测过'), '']), cand: (c) => [c.est.zh || t('试了才知道'), ''], v: (d) => d.spd?.zh, better: 'hi' },
  { k: 'pre', l: '读入', dep: (d) => (d.spd?.prefill ? [`${num(d.spd.prefill)} tok/s`, ''] : [t('没测过'), '']), cand: (c) => [c.est.prefill ? `${c.est.prefill} tok/s` : '—', ''], v: (d) => d.spd?.prefill, better: 'hi' },
  { k: 'vram', l: '显存', dep: (d) => [d.spd?.vramGB != null ? `${d.spd.vramGB} GB` : '—', ''], cand: (c) => [isNum(c.est.vramGB) ? t('约 {n} GB', { n: c.est.vramGB }) : c.est.vramGB || '—', ''], v: (d) => d.spd?.vramGB, better: 'lo' },
  { k: 'ram', l: '内存', dep: (d) => [d.spd?.ramGB != null ? `${d.spd.ramGB} GB` : '—', d.spd?.lowRam ? t('低内存模式') : ''], cand: (c) => [isNum(c.est.ramGB) ? t('约 {n} GB', { n: c.est.ramGB }) : c.est.ramGB || '—', ''], v: (d) => d.spd?.ramGB, better: 'lo' },
  { k: 'load', l: '加载', dep: (d) => [d.spd?.loadSec != null ? t('{n} 秒', { n: d.spd.loadSec }) : '—', d.spd?.prepGone ? t('先要重新准备') : ''], cand: (c) => [isNum(c.est.loadSec) ? t('约 {n} 秒', { n: c.est.loadSec }) : c.est.loadSec || '—', c.est.prepGB ? t('第一次另要准备') : ''], v: (d) => d.spd?.loadSec, better: 'lo' },
  { k: 'disk', l: '硬盘', dep: (d) => [d.spd?.diskGB ? `${d.spd.diskGB} GB` : t('不另占'), d.spd?.prepGB ? t('另有准备文件 {n} GB', { n: d.spd.prepGB }) : ''], cand: (c) => [c.est.diskGB ? t('+{n} GB 下载', { n: c.est.diskGB }) : t('不用下载'), c.est.prepGB ? t('+约 {n} GB 准备文件', { n: c.est.prepGB }) : ''], v: () => null, better: null },
];
// 一份部署（或候选）一列：表头、各行、底下的动作
function gridHTML(m, cols, { mini = false } = {}) {
  const real = cols.filter((x) => x.d);
  const best = {};
  if (real.length > 1) {
    for (const r of ROWS) {
      if (!r.better) continue;
      const vs = real.map((x) => r.v(x.d)).filter(isNum);
      if (vs.length < 2 || new Set(vs).size < 2) continue;
      best[r.k] = r.better === 'hi' ? Math.max(...vs) : Math.min(...vs);
    }
  }
  const act = activeOf(m) || (m.deploys || [])[0];
  const head = cols.map((x) => {
    if (x.c) {
      const c = x.c;
      const isB = c.engineKind === 'basalt';
      // 候选和在用那份是不是同一档文件：不是的话写出它用哪档、要不要下
      const dl = (c.files || []).filter((f) => f.st === 'dl').length;
      const same = !c.build || act?.build === c.build;
      const sub = isB
        ? (dl ? t('{b} · 独立 .basalt 包', { b: esc(c.build || 'NVFP4') }) : t('{b} · 文件都在', { b: esc(c.build || 'NVFP4') }))
        : c.kind === 'migrate' ? (c.build ? t('{b} · 同一份文件', { b: esc(c.build) }) : t('同一份文件 · 新版'))
          : dl ? (dl === 1 ? t('{b} · 要补一片文件', { b: esc(c.build) }) : t('{b} · 要下 {n} 个文件', { b: esc(c.build), n: dl }))
            : same ? t('同一份文件') : t('{b} · 文件都在', { b: esc(c.build) });
      const title = isB
        ? (c.status === 'need-engine' ? 'Basalt' : engLabel({ kind: 'basalt', engine: c.engine }))
        : (c.status === 'need-engine' ? t('新版 Strata') : engLabel({ kind: 'strata', engine: c.engine }));
      return `<div class="dpt-h cand"><b>${esc(title)}</b><small>${sub}</small><span class="badge">${t('还没试')}</span></div>`;
    }
    const d = x.d;
    const tags = [];
    if (d.kind === 'strata' && !isS2(d)) tags.push(`<span class="badge">${t('旧版')}</span>`);
    if (d.trial) tags.push(`<span class="badge">${t('试用中')}</span>`);
    if (x.tag) tags.push(`<span class="badge">${esc(x.tag)}</span>`);
    return `<div class="dpt-h${d.active ? ' on' : ''}"><b>${esc(engLabel(d))}</b><small>${esc(d.build || '')}</small>${tags.join('')}</div>`;
  });
  const rows = ROWS.filter((r) => !mini || r.k !== 'disk').map((r) => {
    const cells = cols.map((x) => {
      const [a, b] = x.c ? r.cand(x.c) : r.dep(x.d);
      const v = x.d ? r.v(x.d) : null;
      const cls = ['dpt-v', x.c ? 'cand' : '', x.d?.active && !mini ? 'on' : '', best[r.k] != null && isNum(v) && v === best[r.k] ? 'best' : ''].filter(Boolean).join(' ');
      return `<div class="${cls}">${esc(a)}${b ? `<small>${esc(b)}</small>` : ''}</div>`;
    });
    return `<div class="dpt-k">${t(r.l)}</div>${cells.join('')}`;
  }).join('');
  const acts = mini ? '' : `<div class="dpt-k"></div>${cols.map((x) => {
    if (x.c) {
      const c = x.c;
      if (c.engineKind === 'basalt') {
        if (c.status === 'need-engine') return `<div class="dpt-a cand"><button type="button" class="btn sm" data-act="dep-basalt-engine">${t('先装 Basalt')}</button></div>`;
        return `<div class="dpt-a cand"><button type="button" class="btn sm pri" data-act="dep-try-basalt" data-id="${esc(m.id)}">${t('用 Basalt 试一下')}</button></div>`;
      }
      if (c.status === 'need-engine') return `<div class="dpt-a cand"><button type="button" class="btn sm" data-act="dep-engine">${t('先装新版 Strata')}</button></div>`;
      return `<div class="dpt-a cand"><button type="button" class="btn sm pri" data-act="dep-try" data-id="${esc(m.id)}">${c.kind === 'migrate' ? t('在新版上试一份') : t('用 Strata 试一下')}</button></div>`;
    }
    const d = x.d;
    if (d.active) return `<div class="dpt-a on"><span class="dpt-using"><span class="dot on"></span>${t('在用')}</span></div>`;
    return `<div class="dpt-a"><button type="button" class="btn sm" data-act="dep-use" data-id="${esc(m.id)}" data-dep="${esc(d.id)}">${t('改用这份')}</button><button type="button" class="tlink dpt-rm" data-act="dep-rm" data-id="${esc(m.id)}" data-dep="${esc(d.id)}">${t('移除')}</button></div>`;
  }).join('')}`;
  return `<div class="dpt${mini ? ' mini' : ''}" style="--cols:${cols.length}"><div class="dpt-k dpt-corner"></div>${head.join('')}${rows}${acts}</div>`;
}
// 同一个模型的几份部署共用同一个文件（硬链接）的：n-gram 表、识图模块……
function sharedRoles(m) {
  // 后端在「文件」清单里给几份部署共用的那几个文件标了 sharedWith（同一个文件 / 硬链接）
  return [...new Set((m.fileList || []).filter((f) => f.sharedWith?.length).map((f) => t(f.role)))];
}
export function deploySec(m) {
  const ds = m.deploys || [];
  if (!ds.length) return '';
  const c = m.tryOn && m.tryOn.status !== 'no' ? m.tryOn : null;
  const cb = m.tryBasalt && m.tryBasalt.status !== 'no' ? m.tryBasalt : null;
  const cols = [...ds.map((d) => ({ d })), ...(c ? [{ c }] : []), ...(cb ? [{ c: cb }] : [])];
  const foot = [];
  const sh = sharedRoles(m);
  if (sh.length) foot.push(t('{list}是几份部署共用的同一个文件，不重复占硬盘。', { list: sh.join('、') }));
  const ats = [...new Set(ds.map((d) => d.spd?.at).filter(Boolean).map(md))];
  if (ats.length) foot.push(t('数字是在这台电脑上实测的（{d}），没量过的空着。', { d: ats.join('、') }));
  if (c || cb) foot.push(t('虚线那列是估计：试了才有真数。'));
  if (m.tryOn?.status === 'no') foot.push(esc(tj(m.tryOn.why || 'Strata 不认这个模型：它只跑自己清单里的几种。')));
  const warn = c?.kind === 'migrate' && c.warn ? `<p class="sec-foot warn-t">${esc(t(c.warn))}</p>` : '';
  return `<div class="sec-h"><h2>${t('部署')}</h2><span class="n">${ds.length > 1 ? t('{n} 份', { n: ds.length }) : ''}</span><span class="aside">${ds.length > 1 ? t('同一时间用一份') : t('用哪个引擎、哪份文件跑')}</span></div>
    <div class="card dpt-card">${gridHTML(m, cols)}</div>
    ${warn}${foot.length ? `<p class="sec-foot">${foot.join(lang() === 'en' ? ' ' : '')}</p>` : ''}`;
}

// ═══ 换 / 移除 ═══
async function useDep(m, d) {
  const cur = activeOf(m);
  const loaded = S.st.current?.id === m.id && S.st.current.phase === 'on';
  const bits = [];
  if (cur && cur.launch?.ctx !== d.launch?.ctx) bits.push(t('上下文 {a} → {b}，各家菜单里跟着变。', { a: ctxF(cur.launch.ctx), b: ctxF(d.launch.ctx) }));
  bits.push(loaded ? t('{a} 那份正在显卡上：先卸载，再加载这份（约 {s} 秒）。', { a: engShort(cur), s: d.spd?.loadSec || 30 }) : t('下次有人用 {name} 时加载这份。', { name: m.label }));
  bits.push(t('{a} 那份的文件和参数都留着，随时能换回来。', { a: engLabel(cur) }));
  const v = await confirmBox({ title: t('改用 {e} 跑 {name}？', { e: engLabel(d), name: m.label }), text: bits.join(''), acts: [{ label: loaded ? t('现在换') : t('改用这份'), cls: 'pri', v: 1 }] });
  if (!v) return;
  const r = await call('deploys/switch', { id: m.id, to: d.id });
  if (!r) return;
  replace(r.model);
  H.rerenderDetail?.();
  toast(r.reload ? t('正在用 {e} 重新加载 {name}', { e: engLabel(d), name: m.label }) : t('{name} 改用 {e} 了：下次加载生效', { name: m.label, e: engLabel(d) }));
}
async function rmDep(m, d) {
  const v = await confirmBox({
    title: t('移除 {e} 这份部署？', { e: engLabel(d) }),
    text: t('只去掉这份的启动配置和实测，文件都留着（别的部署可能还在用；Strata 准备出来的文件到 Strata 页里清）。'),
    acts: [{ label: t('移除'), cls: 'danger solid', v: 1 }],
  });
  if (!v) return;
  const r = await call('deploys/remove', { id: m.id, dep: d.id });
  if (!r) return;
  replace(r.model);
  H.rerenderDetail?.();
  toast(t('已移除 {e} 那份', { e: engLabel(d) }));
}
function replace(nm) {
  if (!nm) return;
  const i = S.st.models.findIndex((x) => x.id === nm.id);
  if (i >= 0) S.st.models[i] = nm;
  H.refreshRows?.();
}

// ═══ 新版 Strata 的启动参数（详情页和任务单共用）═══
const KV2 = { int8: '8 位缓存，和不量化几乎没差别。', q4_0: '4 位缓存：内存里那份整段缓存省一半；长文里的精确细节可能略差。', fp16: '不量化：最准，内存里那份整段缓存翻倍。' };
export function s2Hint(name, L, m) {
  if (name === 'ctx') {
    const kvGB = (((Number(L.ctx) || 0) / 1024) * 10.08 * (L.kv === 'q4_0' ? 0.5 : L.kv === 'fp16' ? 2 : 1)) / 1024;
    const base = t('最近 32k 的缓存留在显卡上，整段放内存：开到 {c} 内存多用约 {n} GB，显存几乎不变。', { c: ctxF(L.ctx), n: kvGB.toFixed(1) });
    // 这个模型在 Strata 上试过长文（试部署时找过暗号）：把实测写上
    const nd = (m?.deploys || []).find((d) => d.bench?.needle && isS2(d))?.bench.needle;
    if (nd) return base + t('实测读满 {k}：{n} tok/s，暗号找到了。', { k: ctxF(nd.tokens), n: num(Math.round(nd.prefillTps || 0)) });
    return base;
  }
  if (name === 'kv') return t(KV2[L.kv] || '');
  if (name === 'mtp') return Number(L.mtp) ? t('每步先猜 {n} 个词再一起核对：2 最稳。关掉省约 0.7 GB 显存，生成慢一些。', { n: L.mtp }) : t('不猜：省约 0.7 GB 显存，生成慢一些。');
  if (name === 'parallel') return Number(L.parallel) > 1 ? t('同时答 {n} 条请求，每条另占约 0.1 GB 显存；上下文各自独立，不平分。', { n: L.parallel }) : t('一次答一条。子 agent 并行时会排队。');
  return '';
}
export function s2Fields(L, m, p = '', ctxMax) {
  const max = ctxMax || m?.deploys?.find((d) => d.active)?.spd?.ctxMax || 1048576;
  const ctxs = [65536, 131072, 262144, 524288, 1048576].filter((v) => v <= Math.max(max, 262144));
  const h = (n) => `<div class="hint" data-h="${p}${n}">${esc(s2Hint(n, L, m))}</div>`;
  return `
    <div class="field"><span class="k">${t('上下文')}</span><div class="v">${seg(p + 'ctx', ctxs.map((v) => ({ v, l: ctxF(v) })), L.ctx)}</div>${h('ctx')}</div>
    <div class="field"><span class="k">${t('KV 缓存')}</span><div class="v">${seg(p + 'kv', [{ v: 'int8', l: 'int8' }, { v: 'q4_0', l: 'q4' }, { v: 'fp16', l: 'fp16' }], L.kv || 'int8')}</div>${h('kv')}</div>
    <div class="field tog"><span class="k">${t('识图')}<small>${t('识图模块放在显卡上，多占约 0.9 GB')}</small></span>${sw(p + 'vision', !!L.vision)}</div>
    <div class="field"><span class="k">${t('MTP 草稿')}</span><div class="v">${seg(p + 'mtp', [{ v: 0, l: t('关') }, { v: 1, l: '1' }, { v: 2, l: '2' }, { v: 3, l: '3' }], L.mtp ?? 2)}</div>${h('mtp')}</div>
    <div class="field"><span class="k">${t('并发')}</span><div class="v">${seg(p + 'parallel', [{ v: 1, l: '1' }, { v: 2, l: '2' }, { v: 4, l: '4' }], L.parallel || 1)}</div>${h('parallel')}</div>
    <div class="est" data-est></div>`;
}
// 显存 / 内存估算：新版 Strata 两条——显存里是主干 + 专家缓存（自动用满）+ 最近 32k 缓存；内存里是专家副本、n-gram 表、整段缓存
export function paintS2(box, r) {
  const g = S.st.gpu;
  const total = g?.totalMiB || (r.availMiB || 0) + 2760;
  const other = Math.max(0, total - (r.availMiB || total));
  const pc = (v, tot) => `${(Math.max(0, v) / tot) * 100}%`;
  const R = r.ram || {};
  const rt = S.st.ram?.totalGB || 64;
  const rOther = Math.max(0, (S.st.ram?.usedGB || 0) - (S.st.current?.ramGB || 0));
  const full = r.cacheMiB >= r.expertsMiB;
  const share = r.expertsMiB ? Math.round((r.cacheMiB / r.expertsMiB) * 100) : 0;
  const ramOk = R.availGB == null || R.needGB <= R.availGB;
  const v = !ramOk ? ['crit', I.warn, t('内存不够：要约 {a} GB，空着 {b} GB。把上下文调小，或者先关掉别的大程序。', { a: R.needGB.toFixed(0), b: R.availGB.toFixed(0) })]
    : full ? ['ok', I.okc, t('放得下：专家全在显卡上。上下文开大只涨内存，不会溢出。')]
      : ['warn', I.warn, t('显卡只放得下 {p}% 的专家，其余在内存里算，生成会慢一些。', { p: share })];
  box.innerHTML = `
    <div class="est-h"><b>${t('显存')}</b><span class="v">${t('{a} / 可用 {b} GB', { a: gb(r.total), b: gb(r.availMiB) })}</span></div>
    <div class="est-wrap"><div class="mtr-bar"><span class="est-seg w" style="width:${pc(r.cacheMiB, total)}"></span><span class="est-seg k" style="width:${pc(r.fixedMiB - r.kv, total)}"></span><span class="est-seg x" style="width:${pc(r.kv, total)}"></span><span class="est-seg" style="width:${pc(r.availMiB - r.total, total)}"></span><span class="mtr-seg other" style="width:${pc(other, total)}"></span></div></div>
    <div class="est-leg"><span>${t('专家缓存 {n} GB', { n: gb(r.cacheMiB) })}${full ? t('（全部）') : ''}</span><span>${t('主干、识图、MTP {n} GB', { n: gb(r.fixedMiB - r.kv) })}</span><span>${t('最近 32k 缓存 {n} GB', { n: gb(r.kv) })}</span><span>${t('别的程序 {n} GB', { n: gb(other) })}</span></div>
    <div class="est-h s2-ram"><b>${t('内存')}</b><span class="v">${R.availGB != null ? t('{a} / 空着 {b} GB', { a: R.needGB.toFixed(1), b: R.availGB.toFixed(1) }) : t('约 {a} GB', { a: R.needGB.toFixed(1) })}</span></div>
    <div class="est-wrap"><div class="mtr-bar"><span class="est-seg w" style="width:${pc(R.experts, rt)}"></span><span class="est-seg k" style="width:${pc(R.ple, rt)}"></span><span class="est-seg x" style="width:${pc(R.kv + R.run, rt)}"></span><span class="est-seg${ramOk ? '' : ' over'}" style="width:${pc(Math.max(0, (R.availGB ?? R.needGB) - R.needGB), rt)}"></span><span class="mtr-seg other" style="width:${pc(rOther, rt)}"></span></div></div>
    <div class="est-leg"><span>${t('专家副本 {n} GB', { n: R.experts.toFixed(1) })}</span><span>${t('n-gram 表 {n} GB', { n: R.ple.toFixed(1) })}</span><span>${t('整段缓存 {n} GB', { n: R.kv.toFixed(1) })}</span><span>${t('运行 {n} GB', { n: R.run.toFixed(1) })}</span></div>
    <div class="est-v ${v[0]}">${v[1]}${v[2]}</div>`;
}

// ═══ Basalt 的启动参数与估算（详情页和任务单共用）═══
const BKV = {
  int8: '8 位缓存，推荐：精度几乎无损，省一半缓存。',
  fp8: '8 位浮点缓存（E4M3），省一半缓存。',
  nvfp4: '4 位原生 NVFP4 缓存，最省显存。',
  k8v4: 'K 保 8 位、V 降 4 位，折中。',
  q4_0: '4 位缓存，省一半，长文细节略差。',
  fp16: '不量化：最准，缓存占显存翻倍。',
};
const BKV_LAB = { int8: 'int8', fp8: 'fp8', nvfp4: 'nvfp4', k8v4: 'K8 · V4', q4_0: 'q4', fp16: 'fp16' };
export function basaltHint(name, L, m, bMeta) {
  const b = bMeta || m?.basalt || {};
  if (name === 'ctx') {
    const base = t('单条对话可直达 {c}；多并发共享同一个 KV 池，超长提示词返回 400。', { c: ctxF(L.ctx || 262144) });
    const nd = (m?.deploys || []).find((d) => d.bench?.needle && d.kind === 'basalt')?.bench.needle;
    if (nd) return base + t('实测读满 {k}：{n} tok/s，暗号找到了。', { k: ctxF(nd.tokens), n: num(Math.round(nd.prefillTps || 0)) });
    return base;
  }
  if (name === 'kv') return t(BKV[L.kv] || '');
  if (name === 'drafter') {
    const dr = L.drafter || 'auto';
    if (dr === 'off') return t('关闭投机解码（--spec 0）：省显存，生成慢一些。');
    if (dr === 'mtp') return t('强制用原生 MTP 草稿头（--drafter mtp）：贪心输出与关闭逐比特一致。');
    if (dr === 'dflash2') return t('DFlash 2 块级草稿（单步猜 7 token）：代码与结构化输出提速最明显，贪心输出逐比特一致。');
    return b.hasDflash2
      ? t('自动：单卡默认用 DFlash 2 块级草稿，贪心输出逐比特一致。')
      : t('自动：使用 .basalt 包内置默认草稿头。');
  }
  if (name === 'pleIo') {
    return L.pleIo === 'direct'
      ? t('从 SSD 按需读 n-gram 表（--ple-io direct）：省约 10.7 GB 内存，略慢一些。')
      : t('把 n-gram 表锁在内存（--ple-io ram）：推荐，读行更快，约占 10.7 GB 内存。');
  }
  if (name === 'maxRunning') {
    const n = Number(L.maxRunning) || 0;
    return n > 0 ? t('连续批处理上限 {n} 路并发（--max-running {n}），超出排队。', { n }) : t('自动（默认）：按 KV 池动态接纳并发请求，最高 64 路。');
  }
  return '';
}
export function basaltFields(L, m, p = '', bMeta) {
  const b = bMeta || m?.basalt || {};
  const max = b.ctxMax || m?.deploys?.find((d) => d.active && d.kind === 'basalt')?.spd?.ctxMax || 262144;
  const ctxs = [65536, 131072, 262144, 524288, 1048576].filter((v) => v <= Math.max(max, 262144));
  if (L.ctx && !ctxs.includes(Number(L.ctx))) ctxs.push(Number(L.ctx));
  ctxs.sort((a, b2) => a - b2);
  const kvs = (Array.isArray(b.kvChoices) && b.kvChoices.length ? b.kvChoices : ['int8', 'fp16']).map((v) => ({ v, l: BKV_LAB[v] || v }));
  const drOpts = [{ v: 'auto', l: t('自动') }];
  if (b.hasDflash2) drOpts.push({ v: 'dflash2', l: 'DFlash 2' });
  if (b.hasMtp) drOpts.push({ v: 'mtp', l: 'MTP' });
  drOpts.push({ v: 'off', l: t('关') });
  const hasVision = b.hasVision !== false;
  const h = (n) => `<div class="hint" data-h="${p}${n}">${esc(basaltHint(n, L, m, b))}</div>`;
  return `
    <div class="field"><span class="k">${t('上下文')}</span><div class="v">${seg(p + 'ctx', ctxs.map((v) => ({ v, l: ctxF(v) })), L.ctx || 262144)}</div>${h('ctx')}</div>
    <div class="field"><span class="k">${t('KV 缓存')}</span><div class="v">${seg(p + 'kv', kvs, L.kv || kvs[0].v)}</div>${h('kv')}</div>
    <div class="field tog"><span class="k">${t('识图')}<small>${hasVision ? t('使用 --vision dynamic：平时零显存占用，看图时临时借用专家槽') : t('这个 .basalt 包不含识图模块')}</small></span>${sw(p + 'vision', !!L.vision && hasVision, !hasVision)}</div>
    <div class="field"><span class="k">${t('投机解码')}</span><div class="v">${seg(p + 'drafter', drOpts, L.drafter || 'auto')}</div>${h('drafter')}</div>
    ${b.hasPle ? `<div class="field"><span class="k">${t('n-gram 表')}</span><div class="v">${seg(p + 'pleIo', [{ v: 'ram', l: t('放内存') }, { v: 'direct', l: t('SSD 直读') }], L.pleIo || 'ram')}</div>${h('pleIo')}</div>` : ''}
    <div class="field"><span class="k">${t('并发上限')}</span><div class="v">${seg(p + 'maxRunning', [{ v: 0, l: t('自动') }, { v: 1, l: '1' }, { v: 4, l: '4' }, { v: 8, l: '8' }, { v: 16, l: '16' }], Number(L.maxRunning) || 0)}</div>${h('maxRunning')}</div>
    <div class="field tog"><span class="k">${t('自动夹紧输出上限')}<small>${t('开启 --fit-max-tokens：请求 max_tokens 超过剩余上下文时自动收缩，不直接 400')}</small></span>${sw(p + 'fitMaxTokens', L.fitMaxTokens !== false)}</div>
    ${p ? '' : `<div class="field"><span class="k">${t('额外参数')}</span><div class="v" style="flex:1"><input class="inp mono" data-in="extra" style="flex:1;width:100%" value="${esc(L.extra || '')}" spellcheck="false" aria-label="${esc(t('额外参数'))}"></div><div class="hint">${t('原样加在 basalt serve 命令行后面（例如 --vram-reserve-mib 1024）。')}</div></div>`}
    <div class="est" data-est></div>`;
}
export function paintBasalt(box, r) {
  const g = S.st.gpu;
  const total = g?.totalMiB || (r.availMiB || 0) + 2500;
  const other = Math.max(0, total - (r.availMiB || total));
  const pc = (v, tot) => `${(Math.max(0, v) / (tot || 1)) * 100}%`;
  const R = r.ram || {};
  const rt = S.st.ram?.totalGB || 64;
  const rOther = Math.max(0, (S.st.ram?.usedGB || 0) - (S.st.current?.ramGB || 0));
  const full = r.dense ? r.total <= (r.availMiB || total) : r.cacheMiB >= r.expertsMiB;
  const share = r.expertsMiB ? Math.round((r.cacheMiB / r.expertsMiB) * 100) : 100;
  const ramOk = R.availGB == null || R.needGB <= R.availGB;
  const v = !ramOk
    ? ['crit', I.warn, t('内存偏紧：约需 {a} GB，空着 {b} GB。可把 n-gram 表改 SSD 直读或调小上下文。', { a: R.needGB.toFixed(0), b: R.availGB.toFixed(0) })]
    : r.dense
      ? (r.verdict === 'over' ? ['crit', I.warn, t('显存可能放不下：调小上下文或换更省显存的 KV 缓存。')] : ['ok', I.okc, t('放得下：稠密权重整块常驻显存。')])
      : full
        ? ['ok', I.okc, t('放得下：全部专家常驻显存，无需 PCIe 换入换出。')]
        : ['warn', I.warn, t('显存可常驻约 {p}% 的专家，其余由内存分层卸载。', { p: share })];
  box.innerHTML = `
    <div class="est-h"><b>${t('显存')}</b><span class="v">${t('{a} / 可用 {b} GB', { a: gb(r.total), b: gb(r.availMiB) })}</span></div>
    <div class="est-wrap"><div class="mtr-bar"><span class="est-seg w" style="width:${pc(r.dense ? r.w : r.cacheMiB, total)}"></span><span class="est-seg k" style="width:${pc(r.dense ? 0 : Math.max(0, r.fixedMiB - r.kv), total)}"></span><span class="est-seg x" style="width:${pc(r.kv, total)}"></span><span class="est-seg" style="width:${pc(Math.max(0, (r.availMiB || total) - r.total), total)}"></span><span class="mtr-seg other" style="width:${pc(other, total)}"></span></div></div>
    <div class="est-leg">${r.dense ? `<span>${t('权重 {n} GB', { n: gb(r.w) })}</span>` : `<span>${t('专家缓存 {n} GB', { n: gb(r.cacheMiB) })}${full ? t('（全部）') : ''}</span><span>${t('主干与草稿 {n} GB', { n: gb(Math.max(0, r.fixedMiB - r.kv)) })}</span>`}<span>${t('KV 池 {n} GB', { n: gb(r.kv) })}</span><span>${t('别的程序 {n} GB', { n: gb(other) })}</span></div>
    <div class="est-h s2-ram"><b>${t('内存')}</b><span class="v">${R.availGB != null ? t('{a} / 空着 {b} GB', { a: R.needGB.toFixed(1), b: R.availGB.toFixed(1) }) : t('约 {a} GB', { a: R.needGB.toFixed(1) })}</span></div>
    <div class="est-wrap"><div class="mtr-bar"><span class="est-seg w" style="width:${pc(R.experts || 0, rt)}"></span><span class="est-seg k" style="width:${pc(R.ple || 0, rt)}"></span><span class="est-seg x" style="width:${pc((R.kv || 0) + (R.run || 0), rt)}"></span><span class="est-seg${ramOk ? '' : ' over'}" style="width:${pc(Math.max(0, (R.availGB ?? R.needGB) - R.needGB), rt)}"></span><span class="mtr-seg other" style="width:${pc(rOther, rt)}"></span></div></div>
    <div class="est-leg">${R.experts ? `<span>${t('卸载专家 {n} GB', { n: R.experts.toFixed(1) })}</span>` : ''}${R.ple ? `<span>${t('n-gram 表 {n} GB', { n: R.ple.toFixed(1) })}</span>` : ''}${R.kv ? `<span>${t('内存缓存 {n} GB', { n: R.kv.toFixed(1) })}</span>` : ''}<span>${t('运行 {n} GB', { n: (R.run || 0).toFixed(1) })}</span></div>
    <div class="est-v ${v[0]}">${v[1]}${v[2]}</div>`;
}

// ═══ 任务单 ═══
// J：{ kind: try | strata-install | migrate | catalog, mid?, c?, fam?, build?, launch?, phase: plan | run, job? }
let J = null;
export const isOpen = () => !!J;
const jobs = {};   // job 事件：id → 最新快照
function openSheet(o) {
  if (J) close(true);
  H.closeAdd?.();
  J = { phase: 'plan', ...o };
  const b = document.createElement('div'); b.className = 'sheet-bg jbg';
  const sh = document.createElement('div'); sh.className = 'sheet jsheet'; sh.setAttribute('role', 'dialog'); sh.setAttribute('aria-modal', 'true');
  root.append(b, sh);
  b.addEventListener('click', () => close());
  render();
  requestAnimationFrame(() => { b.classList.add('on'); sh.classList.add('on'); });
  if (J.kind === 'try' || J.kind === 'basalt-try') estJ();
}
export function close(quick) {
  const b = $('.jbg', root), sh = $('.jsheet', root);
  if (J?.phase === 'run' && J.job && jobs[J.job]?.state === 'run') toast(t('在后台接着做：做完回到这里看结果'));
  J = null;
  if (!sh) return;
  if (quick) { b.remove(); sh.remove(); return; }
  b.classList.remove('on'); sh.classList.remove('on');
  setTimeout(() => { b.remove(); sh.remove(); }, 380);
}
export function openTry(id) {
  const m = model(id);
  if (!m?.tryOn) return;
  openSheet({ kind: 'try', mid: id, c: m.tryOn, launch: { ...(m.tryOn.launch || {}) } });
}
export function openTryBasalt(id) {
  const m = model(id);
  if (!m?.tryBasalt) return;
  openSheet({ kind: 'basalt-try', mid: id, c: m.tryBasalt, launch: { ...(m.tryBasalt.launch || {}) } });
}
export const openStrataInstall = (latest) => openSheet({ kind: 'strata-install', latest: latest || null });
export const openBasaltInstall = (latest, tag = '') => openSheet({ kind: 'basalt-install', latest: latest || null, tag });
export const openBasaltCatalog = (fam, build) => openSheet({ kind: 'basalt-catalog', fam, build });
export const openMigrate = (info) => openSheet({ kind: 'migrate', info });
// 从清单装：打开后先跑一次 strata launch --plan 拿准数（要下多少、存到哪）
export function openCatalog(fam, build) {
  openSheet({ kind: 'catalog', fam, build });
  call(`strata/plan?family=${encodeURIComponent(fam.k)}&build=${encodeURIComponent(build.k)}`).then((p) => { if (J?.kind === 'catalog' && J.build === build && J.phase === 'plan') { J.plan = p || { gb: build.gb }; render(); } });
}
// 正在跑的任务：再点进来看进度
export function openJob(id) { const j = jobs[id]; if (!j) return; openSheet({ kind: j.kind, mid: j.model, phase: 'run', job: id }); }
export const runningJob = (kind, mid) => Object.values(jobs).find((j) => j.state === 'run' && (!kind || j.kind === kind) && (!mid || j.model === mid)) || null;

// 任务的标题、步骤、备注是后端拼好的中文（带数字、名字）：按句式找词条，英文界面才翻得出来；中文界面原样拼回
const JOB_PAT = [
  [/^用 Strata (\S*) 跑 (.+)$/, '用 Strata {0} 跑 {1}'],
  [/^用 Basalt (\S*) 跑 (.+)$/, '用 Basalt {0} 跑 {1}'],
  [/^装 Basalt ?(.*)$/, '装 Basalt {0}'],
  [/^更新 Basalt ?(.*)$/, '更新 Basalt {0}'],
  [/^下载 Basalt (\S+)（GitHub 发布页）$/, '下载 Basalt {0}（GitHub 发布页）'],
  [/^下载 (\S+)（([\d.]+) GB）$/, '下载 {0}（{1} GB）'],
  [/^把旧版上的 (\d+) 份部署迁到 Strata ?(.*)$/, '把旧版上的 {0} 份部署迁到 Strata {1}'],
  [/^(.+)：试加载、测速$/, '{0}：试加载、测速'],
  [/^装 (.+) · (.+)$/, '装 {0} · {1}'],
  [/^试加载（(.+) 上下文）$/, '试加载（{0} 上下文）'],
  [/^下载并准备（约 ([\d.]+) GB）$/, '下载并准备（约 {0} GB）'],
  [/^下载(.+)（([\d.]+) GB）$/, '下载{0}（{1} GB）'],
  [/^(\d+) 秒加载好$/, '{0} 秒加载好'],
  [/^加载 (\d+) 秒$/, '加载 {0} 秒'],
  [/^读入约 (\S+) token$/, '读入约 {0} token'],
  [/^找到了：(.+)（读了 (\S+) token，(\d+) 秒，([\d,]+) tok\/s）$/, '找到了：{0}（读了 {1} token，{2} 秒，{3} tok/s）'],
  [/^共用 ([\d.]+) GB$/, '共用 {0} GB'],
  [/^装在 (.+)$/, '装在 {0}'],
  [/^生成 (\d+) tok\/s$/, '生成 {0} tok/s'],
  [/^开思考 (\d+)$/, '开思考 {0}'],
  [/^读入 ([\d,]+) tok\/s$/, '读入 {0} tok/s'],
  // 候选的说明与文件行
  [/^Strata 只认它清单里的文件。llama\.cpp 那份 (.+) 不在清单里，(.+) 在；(.+) 已经齐了，和 llama\.cpp 那份一样的文件是共用的。$/, 'Strata 只认它清单里的文件。llama.cpp 那份 {0} 不在清单里，{1} 在；{2} 已经齐了，和 llama.cpp 那份一样的文件是共用的。'],
  [/^Strata 只认它清单里的文件（按大小和 sha256 核）。llama\.cpp 那份 (.+) 不在清单里，(.+) 在；两份一样的文件共用，只补缺的分片。$/, 'Strata 只认它清单里的文件（按大小和 sha256 核）。llama.cpp 那份 {0} 不在清单里，{1} 在；两份一样的文件共用，只补缺的分片。'],
  [/^要 (.+) 的其余分片，但不知道这个模型是从哪个仓库下的$/, '要 {0} 的其余分片，但不知道这个模型是从哪个仓库下的'],
  [/^列不出 (\S+) 的文件：(.*)$/, '列不出 {0} 的文件：{1}'],
  [/^(\S+) 里没有 (\S+)$/, '{0} 里没有 {1}'],
  [/^strata scan 没扫成：(.*)$/, 'strata scan 没扫成：{0}'],
  [/^Strata 扫过：(.*)$/, 'Strata 扫过：{0}'],
  [/^新版认不出这份：(.*)$/, '新版认不出这份：{0}'],
  [/^要下载 · (.+)$/, '要下载 · {0}'],
  [/^(第一片|第二片（n-gram 表）|权重) (\S+)$/, '{0} {1}', (m) => [t(m[1]), m[2]]],
  // Strata 的组件名（通用引擎 / 某系列专用引擎）
  [/^通用引擎$/, '通用引擎'],
  [/^(\S+) 引擎$/, '{0} 引擎'],
];
const jobPat = (s) => { for (const [re, k, vals] of JOB_PAT) { const m = re.exec(s); if (m) return t(k, Object.fromEntries((vals ? vals(m) : m.slice(1)).map((v, i) => [i, v]))); } return null; };
export const tj = (s) => {
  if (!s) return '';
  s = String(s);
  const w = jobPat(s);
  if (w != null) return w;
  return s.includes(' · ') ? s.split(' · ').map((p) => jobPat(p) ?? t(p)).join(' · ') : t(s);
};

const stIcon = { dl: I.download, share: I.copy, ok: I.okc, prep: I.cube };
const stLab = { dl: '要下载', share: '共用', ok: '有了', prep: '要准备' };
function fileRows(files) {
  return `<div class="res jfiles">${files.map((f) => `<div class="res-row static jf ${f.st}"><span class="jf-ic">${stIcon[f.st] || I.okc}</span><span class="res-tx"><span class="res-n">${esc(tj(f.t))}<span class="jf-gb">${f.gb ? ` · ${f.gb} GB` : ''}</span></span><span class="res-s">${esc(tj(f.s))}</span></span><span class="badge${f.st === 'dl' ? '' : f.st === 'prep' ? '' : ' ok'}">${t(stLab[f.st] || '')}</span></div>`).join('')}</div>`;
}
function stepsHTML(j) {
  return `<div class="qs-steps jsteps">${j.steps.map((s, i) => {
    const ic = s.state === 'done' ? icon('okc') : s.state === 'fail' ? icon('warn') : s.state === 'skip' ? '<span class="qs-dash"></span>' : s.state === 'run' ? '<span class="qs-spin"></span>' : `<span class="qs-num">${i + 1}</span>`;
    return `<div class="qs-step" data-s="${s.state}" data-st="${esc(s.id)}"><span class="qs-ic">${ic}</span><div class="qs-tx"><div class="qs-t">${esc(tj(s.title))}${s.state === 'run' && s.pct > 0 ? `<span class="num qs-p">${Math.round(s.pct * 100)}%</span>` : ''}</div>${s.note ? `<div class="qs-n">${esc(tj(s.note))}</div>` : ''}${s.state === 'run' && s.pct > 0 ? `<div class="prog"><i style="width:${s.pct * 100}%"></i></div>` : ''}</div></div>`;
  }).join('')}</div>`;
}
function render() {
  const sh = $('.jsheet', root);
  if (!sh || !J) return;
  const x = `<button type="button" class="x" data-act="jclose" aria-label="${esc(t('关闭'))}">${I.x}</button>`;
  const j = J.job ? jobs[J.job] : null;
  let title = '', body = '', foot = '';
  const m = J.mid ? model(J.mid) : null;
  if (J.phase === 'run' && j) {
    title = esc(tj(j.title));
    if (j.state === 'run') {
      body = stepsHTML(j);
      foot = `<span class="tx">${t('关掉这个窗口也会接着做；显卡那一块看得到它在试加载。')}</span><button type="button" class="btn ghost" data-act="jcancel">${t('停下')}</button>`;
    } else if (j.state === 'done') {
      ({ body, foot } = doneView(j));
    } else {
      body = `${stepsHTML(j)}<div class="note warn" style="margin-top:14px">${j.state === 'cancelled' ? t('停下了。已经下好、准备好的文件留着，下次从停下的那一步接着来。') : esc(j.error ? tj(j.error) : t('出错了'))}</div>`;
      foot = `<span class="tx"></span><button type="button" class="btn" data-act="jclose">${t('关掉')}</button>`;
    }
  } else if (J.kind === 'try' && m) {
    const c = J.c;
    const cur = activeOf(m);
    const ver = engine(c.engine)?.version || '';
    title = esc(c.kind === 'migrate' ? t('在新版 Strata {v} 上试 {name}', { v: ver, name: m.label }) : t('用 Strata {v} 跑 {name}', { v: ver, name: m.label }));
    const dl = Math.round((c.files || []).filter((f) => f.st === 'dl').reduce((s, f) => s + (f.gb || 0), 0) * 10) / 10;
    const prep = (c.files || []).filter((f) => f.st === 'prep' && f.gb).reduce((s, f) => s + f.gb, 0);
    body = `<div class="lab">${t('文件')}</div>${fileRows(c.files || [])}
      ${c.why ? `<div class="note" style="margin-top:10px">${esc(tj(c.why))}</div>` : ''}
      ${c.warn ? `<div class="note warn" style="margin-top:10px">${esc(t(c.warn))}</div>` : ''}
      <div class="lab">${t('启动参数')}</div>
      <div class="card inset">${s2Fields(J.launch, m, 'j', c.est?.ctxMax)}</div>
      <div class="note" style="margin-top:12px">${t('先试加载、测速{n}，跑完你再决定改不改用它。{a} 那份不动，随时能换回去。', { n: Number(J.launch.ctx) >= 200000 ? t('、在长文里找暗号') : '', a: engLabel(cur) })}</div>`;
    const tx = [dl ? t('要下载 {n}', { n: `<b>${dl} GB</b>` }) : t('不用下载'), prep ? t('另占约 {n} GB 准备文件', { n: Math.round(prep * 10) / 10 }) : ''].filter(Boolean).join(' · ');
    foot = `<span class="tx">${tx}</span><button type="button" class="btn pri" data-act="jstart">${dl ? t('下载并试一下') : t('开始试')}</button>`;
  } else if (J.kind === 'strata-install') {
    const rel = (S.st.engines || []).find((e) => e.kind === 'strata' && e.channel === 'release');
    const old = (S.st.engines || []).find((e) => e.kind === 'strata' && e.channel !== 'release');
    const lt = J.latest || null;
    if (rel) {
      title = lt?.version ? t('更新 Strata 到 {v}', { v: esc(lt.version) }) : t('更新 Strata');
      body = `<div class="lab">${t('会做什么')}</div>
        ${fileRows([
          { t: '下载新版本的引擎和终端', gb: 0, st: 'dl', s: '只从官方发布页拿：核过签名、先试起一次才换上；旧的引擎留着能退回' },
          { t: '在跑的新版 Strata 模型', gb: 0, st: 'prep', s: '先卸载（换引擎要停它），更新完按需加载照常' },
        ])}`;
      foot = `<span class="tx">${t('从 GitHub 发布页下载')}</span><button type="button" class="btn pri" data-act="jstart">${I.download}${t('更新')}</button>`;
    } else {
      title = t('装新版 Strata');
      body = `<div class="lab">${t('会装什么')}</div>
        ${fileRows([
          { t: 'Strata 终端', gb: 0, st: 'dl', s: '约 60 MB · 装在 %LOCALAPPDATA%\\Strata，自带 Python；不用管理员权限' },
          { t: '这块显卡用的引擎', gb: 0, st: 'dl', s: '按显卡挑的官方包（约 500 MB）：核过签名、先试起一次才换上' },
          { t: '某些模型的专用引擎', gb: 0, st: 'prep', s: '第一次跑那个模型时 Strata 自己装（比如 Qwen4）' },
        ])}
        ${old ? `<div class="note" style="margin-top:10px">${t('以前装的 {v}（{d}）不动：上面的部署照旧用它，迁不迁之后再说。新版用端口 {p}，和旧版的 {q} 分开。', { v: esc(old.version || ''), d: esc(old.dir || ''), p: 8082, q: old.port || 8081 })}</div>` : ''}`;
      foot = `<span class="tx">${t('从 GitHub 发布页下载')}</span><button type="button" class="btn pri" data-act="jstart">${I.download}${t('装')}</button>`;
    }
  } else if (J.kind === 'migrate') {
    const old = (J.info?.versions || []).find((v) => v.channel !== 'release');
    const rel = (J.info?.versions || []).find((v) => v.channel === 'release');
    const ds = old?.deps || [];
    title = t('把旧版上的 {n} 份部署迁到 {v}', { n: ds.length, v: esc(rel?.version || t('新版')) });
    body = `<div class="lab">${t('旧版 {v} 上的', { v: esc(old?.version || '') })}</div>
      <div class="res">${ds.map((d) => `<div class="res-row static"><span class="logo sm mono">${I.cube}</span><span class="res-tx"><span class="res-n">${esc(d.label)}</span><span class="res-s">${esc(d.build)}${d.active ? ` · ${t('在用')}` : ''}</span></span></div>`).join('')}</div>
      <div class="note" style="margin-top:10px">${t('文件都不动。每份各在新版上试加载一次、测速，挂在原来的模型下面成为一份新部署；旧版那几份照旧能用，对比完再决定改不改用。')}</div>`;
    foot = `<span class="tx">${t('一份一份来：显卡上在跑的会先卸载，每份要加载一两分钟')}</span><button type="button" class="btn pri" data-act="jstart">${t('开始')}</button>`;
  } else if (J.kind === 'basalt-try' && m) {
    const c = J.c;
    const cur = activeOf(m);
    const ver = engine(c.engine)?.version || '';
    title = esc(t('用 Basalt {v} 跑 {name}', { v: ver, name: m.label }));
    const dl = Math.round((c.files || []).filter((f) => f.st === 'dl').reduce((s, f) => s + (f.gb || 0), 0) * 10) / 10;
    body = `<div class="lab">${t('文件')}</div>${fileRows(c.files || [])}
      ${c.why ? `<div class="note" style="margin-top:10px">${esc(tj(c.why))}</div>` : ''}
      <div class="lab">${t('启动参数')}</div>
      <div class="card inset">${basaltFields(J.launch, m, 'j', c.basalt)}</div>
      <div class="note" style="margin-top:12px">${t('先试加载、测速{n}，跑完再决定改不改用它。{a} 那份不动，随时能换回去。', { n: Number(J.launch.ctx) >= 200000 ? t('、在长文里找暗号') : '', a: engLabel(cur) })}</div>`;
    foot = `<span class="tx">${dl ? t('要下载 {n}', { n: `<b>${dl} GB</b>` }) : t('不用下载（文件已在本机）')}</span><button type="button" class="btn pri" data-act="jstart">${dl ? t('下载并试一下') : t('开始试')}</button>`;
  } else if (J.kind === 'basalt-install') {
    const has = (S.st.engines || []).some((e) => e.kind === 'basalt');
    const ver = J.tag || J.latest?.tag || J.latest?.version || '';
    title = has ? (ver ? t('更新 Basalt 到 {v}', { v: esc(ver) }) : t('更新 Basalt')) : (ver ? t('装 Basalt {v}', { v: esc(ver) }) : t('装 Basalt'));
    body = `<div class="lab">${t('会做什么')}</div>
      ${fileRows([
        { t: '下载官方预编译包', gb: 0, st: 'dl', s: '约 115 MB · 从 jesdga95/basalt 发布页下载并核对 sha256' },
        { t: '创建 Python 3.12+ 虚拟环境', gb: 0, st: 'prep', s: '在引擎目录内建 .venv 并安装 requirements.txt（9 个轻量依赖）' },
        { t: '试运行检查', gb: 0, st: 'ok', s: '核验 basalt --version、CUDA 13 运行库与 Python 依赖' },
      ])}
      <div class="note" style="margin-top:10px">${t('需要 NVIDIA Blackwell 显卡（RTX 50 系 sm_120）、CUDA 13 与 Python 3.12+。旧版本会保留，随时可切回。')}</div>`;
    foot = `<span class="tx">${t('从 GitHub 发布页下载')}</span><button type="button" class="btn pri" data-act="jstart">${I.download}${has ? t('更新') : t('装')}</button>`;
  } else if (J.kind === 'basalt-catalog') {
    const f = J.fam, b = J.build;
    const own = (f.mine || []).filter((x) => !x.uncensored).map((x) => model(x.id)).find(Boolean);
    title = esc(t('装 {f} · {b}', { f: f.title, b: b.title }));
    body = `${fileRows([{ t: `${b.file}`, gb: b.gb, st: 'dl', s: t('来自 {r} · 单文件含权重、分词、识图与草稿头，支持断点续传与 sha256 核对', { r: b.repo }) }])}
      <div class="note" style="margin-top:10px">${own ? t('装好挂到你已有的 {name} 下面，成为它的第 {n} 份部署；在用的那份不变。', { name: own.label, n: (own.deploys || []).length + 1 }) : t('这台电脑上还没有这个模型：装好新建一个「{name}」，先不给任何 agent。', { name: f.title })}</div>
      ${b.fit ? `<div class="note" style="margin-top:8px">${esc(t(b.fit))}</div>` : ''}`;
    foot = `<span class="tx">${t('下载核对后自动试加载并测速')}</span><button type="button" class="btn pri" data-act="jstart">${I.download}${t('下载并试一下')}</button>`;
  } else if (J.kind === 'catalog') {
    const f = J.fam, b = J.build;
    const own = (f.mine || []).map((x) => model(x.id)).find(Boolean);
    const pl = J.plan;
    title = esc(t('装 {f} · {b}', { f: f.title, b: b.title }));
    const sizeNote = pl ? (pl.gb ? t('要下载 {n} GB{d}', { n: pl.gb, d: pl.dataDir ? t('，存到 {p}', { p: pl.dataDir }) : '' }) : t('不用下载：文件已经在这台电脑上了')) : t('正在算要下多少…');
    body = `${fileRows([{ t: `${b.title}（${b.by}）`, gb: pl ? pl.gb : b.gb, st: 'dl', s: sizeNote }])}
      <div class="note" style="margin-top:10px">${own ? t('装好挂到你已有的 {name} 下面，成为它的第 {n} 份部署；在用的那份不变。', { name: own.label, n: (own.deploys || []).length + 1 }) : t('这台电脑上还没有这个模型：装好新建一个「{name}」，先不给任何 agent。', { name: f.title })}</div>
      ${b.fit ? `<div class="note" style="margin-top:8px">${esc(t(b.fit))}</div>` : ''}
      ${(pl?.warnings || []).map((w) => `<div class="note warn" style="margin-top:8px">${esc(w)}</div>`).join('')}`;
    foot = `<span class="tx">${t('Strata 自己下载、核对、准备，再试加载测速')}</span><button type="button" class="btn pri" data-act="jstart">${I.download}${t('下载并试一下')}</button>`;
  }
  sh.innerHTML = `<div class="sh-head"><h3>${title}</h3>${x}</div><div class="sh-body">${body}</div>${foot ? `<div class="sh-foot">${foot}</div>` : ''}`;
  placeThumbs(sh, false);
  if (J.phase === 'plan' && (J.kind === 'try' || J.kind === 'basalt-try')) estJ();
}
function doneView(j) {
  const m = j.model ? model(j.model) : null;
  if (j.kind === 'try' || j.kind === 'catalog' || j.kind === 'basalt-catalog') {
    const nd = m?.deploys?.find((d) => d.id === j.result?.dep);
    const cur = activeOf(m);
    const cols = [nd && { d: nd, tag: t('刚试的') }, cur && cur.id !== nd?.id && { d: cur }].filter(Boolean);
    const better = nd && cur && nd.id !== cur.id ? (nd.launch?.ctx > cur.launch?.ctx ? t('上下文 {a} → {b}', { a: ctxF(cur.launch.ctx), b: ctxF(nd.launch.ctx) }) : '') : '';
    const newEng = nd ? engShort(nd) : 'Strata';
    return {
      body: `<div class="okline">${I.okc}${t('试好了：能跑')}${j.steps.some((s) => s.id === 'needle') ? t('，长文里的暗号也找到了') : ''}</div>
        ${m && cols.length ? `<div class="card inset dpt-card">${gridHTML(m, cols, { mini: true })}</div>` : ''}
        <div class="note" style="margin-top:12px">${nd && cur && nd.id !== cur.id ? t('试完已经卸载。现在用的还是 {a} 那份{b}。改用的话，下次加载生效；两份都留着，随时能换。', { a: engLabel(cur), b: better ? t('；改用 {e} 这份：{x}', { e: newEng, x: better }) : '' }) : t('它是这个模型唯一的一份部署，已经在用了。')}</div>`,
      foot: nd && cur && nd.id !== cur.id
        ? `<span class="tx"></span><button type="button" class="btn" data-act="jclose">${t('先留着')}</button><button type="button" class="btn pri" data-act="juse" data-id="${esc(m.id)}" data-dep="${esc(nd.id)}">${t('改用这份')}</button>`
        : `<span class="tx"></span><button type="button" class="btn pri" data-act="jopen" data-id="${esc(m?.id || '')}">${t('去看看')}</button>`,
    };
  }
  if (j.kind === 'basalt-install') {
    const can = (S.st.models || []).find((x) => x.tryBasalt?.status === 'ok');
    return {
      body: `<div class="okline">${I.okc}${t('装好了：Basalt {v}', { v: esc(j.result?.version || '') })}</div>${stepsHTML(j)}
        <div class="note" style="margin-top:12px">${t('可以在 Basalt 页直接下载官方 .basalt 包，或在模型详情页「部署」里点「用 Basalt 试一下」。')}</div>`,
      foot: `<span class="tx"></span><button type="button" class="btn${can ? '' : ' pri'}" data-act="jclose">${t('关掉')}</button>${can ? `<button type="button" class="btn pri" data-act="jopen" data-id="${esc(can.id)}">${t('去 {name} 试一下', { name: esc(can.label) })}</button>` : ''}`,
    };
  }
  if (j.kind === 'strata-install') {
    // 现在能用新版跑的模型（候选算好了的）：给一个直达
    const can = (S.st.models || []).find((x) => x.tryOn?.status === 'ok');
    const old = (S.st.engines || []).some((e) => e.kind === 'strata' && e.channel !== 'release');
    return {
      body: `<div class="okline">${I.okc}${t('装好了：Strata {v}', { v: esc(j.result?.version || '') })}</div>${stepsHTML(j)}
        <div class="note" style="margin-top:12px">${t('它能跑的模型，详情页「部署」里会多一列「用 Strata 试一下」（扫一遍文件要几秒）。')}${old ? t('以前那版上的几份照旧能用，想迁的话在 Strata 页里点「迁到新版」。') : ''}</div>`,
      foot: `<span class="tx"></span><button type="button" class="btn${can ? '' : ' pri'}" data-act="jclose">${t('关掉')}</button>${can ? `<button type="button" class="btn pri" data-act="jopen" data-id="${esc(can.id)}">${t('去 {name} 试一下', { name: esc(can.label) })}</button>` : ''}`,
    };
  }
  if (j.kind === 'migrate') {
    return {
      body: `<div class="okline">${I.okc}${t('{n} 份都在新版上起来了', { n: j.result?.n || 0 })}</div>${stepsHTML(j)}
        <div class="note" style="margin-top:12px">${t('每份都挂在原来的模型下面成了一份新部署，在用的还是旧版那份。去各自的详情页对比，再决定改不改用。')}</div>`,
      foot: `<span class="tx"></span><button type="button" class="btn pri" data-act="jclose">${t('关掉')}</button>`,
    };
  }
  return { body: '', foot: '' };
}
let estSeq = 0;
async function estJ() {
  const sh = $('.jsheet', root);
  const box = sh && $('[data-est]', sh);
  if (!box || !J?.mid) return;
  const my = ++estSeq;
  const isB = J.kind === 'basalt-try';
  const q = isB
    ? `estimate?id=${encodeURIComponent(J.mid)}&engine=basalt&family=${encodeURIComponent(J.c?.family || '')}&launch=${encodeURIComponent(JSON.stringify(J.launch))}`
    : `estimate?id=${encodeURIComponent(J.mid)}&engine=strata-release&launch=${encodeURIComponent(JSON.stringify(J.launch))}`;
  const r = await call(q);
  if (my !== estSeq || !r || !J) return;
  if (r.basalt) paintBasalt(box, r); else paintS2(box, r);
}
// 状态快照到了：任务单停在「做完了」的话按新状态重画（新部署这时才在快照里）
export function refreshSheet() { if (J?.phase === 'run' && J.job && jobs[J.job]?.state === 'done') render(); }
// job 事件：同一张任务单只换步骤那一块，别的不重画
export function onJob(j) {
  if (!j?.id) return;
  const was = jobs[j.id];
  jobs[j.id] = j;
  H.onJob?.(j);
  if (!J || J.job !== j.id) {
    if (j.state === 'done' && was?.state === 'run') toast(t('{t}：做完了', { t: tj(j.title) }), { label: t('看结果'), fn: () => openJob(j.id) });
    return;
  }
  const sh = $('.jsheet', root);
  const st = sh && $('.jsteps', sh);
  if (st && j.state === 'run' && was?.state === 'run' && $$('.qs-step', st).length === j.steps.length) { st.outerHTML = stepsHTML(j); return; }
  render();
}

// ═══ 事件（app.js 先交给这里；处理了就返回 true）═══
export async function onClick(e) {
  const tg = e.target;
  const act = tg.closest('[data-act]');
  const a = act?.dataset.act;
  const sh = $('.jsheet', root);
  if (sh && sh.contains(tg)) {
    const sgBtn = tg.closest('.sg button');
    if (sgBtn && J?.launch) {
      if (sgBtn.disabled) return true;
      const sg = sgBtn.closest('.sg'); const name = sg.dataset.sg.slice(1);
      setSeg(sg, sgBtn.dataset.v);
      const isStr = ['kv', 'drafter', 'pleIo'].includes(name);
      J.launch[name] = isStr ? sgBtn.dataset.v : Number(sgBtn.dataset.v);
      const isB = J.kind === 'basalt-try';
      const hintFn = (k) => (isB ? basaltHint(k, J.launch, model(J.mid), J.c?.basalt) : s2Hint(k, J.launch, model(J.mid)));
      const hh = $(`[data-h="j${name}"]`, sh); if (hh) hh.textContent = hintFn(name);
      if (name === 'kv') { const hc = $('[data-h="jctx"]', sh); if (hc) hc.textContent = hintFn('ctx'); }
      if (name === 'ctx') { const n = $('.sh-body > .note', sh); if (n) render(); }
      estJ();
      return true;
    }
    const swB = tg.closest('[data-sw]');
    if (swB && J?.launch) { const on = !swB.classList.contains('on'); swB.classList.toggle('on', on); swB.setAttribute('aria-checked', on); J.launch[swB.dataset.sw.slice(1)] = on; estJ(); return true; }
    switch (a) {
      case 'jclose': close(); return true;
      case 'jcancel': if (J?.job) await call('jobs/cancel', { id: J.job }); return true;
      case 'jstart': {
        act.classList.add('busy'); act.disabled = true;
        const path = {
          try: 'deploys/try',
          'strata-install': 'engines/strata/install',
          migrate: 'engines/strata/migrate',
          catalog: 'strata/install',
          'basalt-try': 'basalt/install',
          'basalt-install': 'engines/basalt/install',
          'basalt-catalog': 'basalt/install',
        }[J.kind];
        const body = J.kind === 'try' ? { id: J.mid, launch: J.launch }
          : J.kind === 'catalog' ? { family: J.fam.k, build: J.build.k }
            : J.kind === 'basalt-try' ? { family: J.c.family, build: J.c.buildKey, model: J.mid, launch: J.launch }
              : J.kind === 'basalt-catalog' ? { family: J.fam.k, build: J.build.k }
                : J.kind === 'basalt-install' ? (J.tag ? { tag: J.tag } : {})
                  : {};
        const r = await call(path, body);
        if (!J) return true;
        if (!r?.job) { act.classList.remove('busy'); act.disabled = false; return true; }
        J.phase = 'run'; J.job = r.job;
        // 任务的第一条事件可能比这个回包晚到：拉一次列表
        if (!jobs[r.job]) { const l = await call('jobs'); for (const x of l?.items || []) jobs[x.id] = x; }
        if (!J) return true;
        render();
        return true;
      }
      case 'juse': {
        const m = model(act.dataset.id); const d = m?.deploys?.find((x) => x.id === act.dataset.dep);
        if (!m || !d) return true;
        close();
        await useDep(m, d);
        return true;
      }
      case 'jopen': { const id = act.dataset.id; close(); if (id && model(id)) setTimeout(() => H.goModel?.(id), 200); return true; }
      default: return true;   // 任务单里的点击不往下漏
    }
  }
  switch (a) {
    case 'dep-use': { const m = model(act.dataset.id); const d = m?.deploys?.find((x) => x.id === act.dataset.dep); if (d) await useDep(m, d); return true; }
    case 'dep-rm': { const m = model(act.dataset.id); const d = m?.deploys?.find((x) => x.id === act.dataset.dep); if (d) await rmDep(m, d); return true; }
    case 'dep-try': {
      const run = runningJob('try', act.dataset.id);
      if (run) { openJob(run.id); return true; }
      openTry(act.dataset.id);
      return true;
    }
    case 'dep-try-basalt': {
      const run = runningJob('basalt-catalog', act.dataset.id);
      if (run) { openJob(run.id); return true; }
      openTryBasalt(act.dataset.id);
      return true;
    }
    case 'dep-engine': H.openEngine?.('strata'); return true;
    case 'dep-basalt-engine': H.openEngine?.('basalt'); return true;
    default: return false;
  }
}
