// 模型详情页：给谁用、启动参数（显存估算走 estimate 接口）、思考（写法 + 模板对照）、采样、文件、测速、验收、更多。
// 图像模型（kind:'image'）另一套：给谁用固定 Media Studio、启动参数换成精度 / 显存卸载 / VAE 分块 / TF32 / CPU 线程，没有思考、采样、测速、验收。
import { t, lang } from './i18n.js';
import { $, $$, esc, I, gb, sum, ctxL, hm, ago, fmtGB, basename, dirname, loadText, icon } from './util.js';
import {
  S, H, api, root, model, engine, llamas, basalts, call, AG, agName, agList, agImg, logoOf, logoCls, stateOf, loadSecOf, sizeGB, kindName, isImage, genText, OFFLOAD_NAME,
  seg, placeThumbs, setSeg, sw, toast, confirmBox, push, pop, topPage,
} from './core.js';
import * as Deploy from './deploy.js';

let D = null; // 草稿：{ id, launch, def, samp }
const detailPg = () => { const p = topPage(); return p && p.dataset.key.startsWith('model:') ? p : null; };
const numKeys = new Set(['ctx', 'specN', 'ngl', 'parallel', 'vaeTileSize', 'cpuThreads', 'mtp', 'maxRunning']);

export function openModel(id) {
  const m = model(id);
  if (!m) return;
  D = draftOf(m);
  const pg = push('model:' + id, modelHTML(m));
  pg.dataset.sig = sigOf(m);
  refreshHead();
  if (!isImage(m)) estimate();
}
H.openModel = openModel;
// tpl：只有已在跑的服务能改思考写法（探测时按型号名猜的，猜错了在这里改）
const draftOf = (m) => ({ id: m.id, launch: { ...(m.launch || {}) }, def: m.thinking?.def || '', samp: { ...(m.sampling || {}) }, tpl: m.kind === 'external' ? m.thinking?.template || 'none' : null });
// 不在编辑中、但会被后端改掉的那几块（文件、验收、测速、去向、引擎）的签名：变了就重画那几块
const sigOf = (m) => JSON.stringify([m.files, m.missing, m.fileList, m.meta?.accepted, m.meta?.bench, m.meta?.template, m.engine, m.userTuned, m.meta?.source?.remoteChanged,
  (m.deploys || []).map((d) => [d.id, d.active, d.engine, d.spd, d.fileList?.map((f) => f.gone)]), m.tryOn?.status, m.tryOn?.engine, m.tryBasalt?.status, m.tryBasalt?.engine]);
// 几份部署时，「启动参数 / 文件 / 测速 / 验收」标题后面写是哪一份
const depTag = (m) => (m.deploys?.length > 1 ? `<span class="n dep-n">${esc(m.engineLabel || '')}</span>` : '');

export function onPop(pg) {
  if (pg.dataset.key.startsWith('model:')) { D = null; setDirty(null); }
}

// ═══ 页面 ═══
const fieldHint = (h, cls = '') => `<div class="hint ${cls}">${h}</div>`;
const KV_HINT = { q8_0: '8 位缓存，精度和不量化几乎没差别。', q8q4: 'K 保 8 位（算注意力、怕压），V 降 4 位，折中。', q4_0: '4 位缓存，省一半显存；长文里的精确细节可能略差。', f16: '不量化：最准，也最占显存。' };
const SKV_HINT = { int8: '8 位缓存，精度和不量化几乎没差别。', k8v4: 'K 保 8 位、V 降 4 位；这一档不支持 KV 流式，整份缓存留在显存。', q4_0: '4 位缓存，省一半；长文里的精确细节可能略差。' };
const SPEC_HINT = {
  mtp: 'MTP 头：生成通常快 1.5–2 倍，多占一两 GB 显存。',
  mtpBuiltin: 'MTP 层就在模型文件里：生成快约 1.3 倍，只多占几百 MB 显存。草稿数 2 最稳。',
  dflash: 'DFlash 2 草稿：写代码明显变快，中文写作可能反而变慢。',
  off: '不投机解码：省显存，生成慢一些。',
};
// 投机解码这一档的说明：MTP 层在主文件里（Qwen4）用另一句
const specHint = (m, v) => t(SPEC_HINT[v === 'mtp' && m?.meta?.mtpBuiltin && !m?.files?.draft ? 'mtpBuiltin' : v] || '');
const parHint = (L) => (Number(L.parallel) > 1 ? t('同时处理 {n} 个请求，上下文各分到 {c}。', { n: L.parallel, c: ctxL(L.ctx / L.parallel) }) : t('一次一个请求，整段上下文都给它。子 agent 并行时会排队。'));
function ctxOpts(m, list) {
  const top = m.meta?.ctxTrain || 0;
  const vals = list.filter((v) => !top || v <= top);
  if (m.launch?.ctx && !vals.includes(m.launch.ctx)) vals.push(m.launch.ctx);
  return vals.sort((a, b) => a - b).map((v) => ({ v, l: ctxL(v) }));
}

// 图像模型的启动参数（同 Studio 本机部署的 settings.json：dtype、offload、vaeTiling、vaeTileSize、tf32、cpuThreads）
const OFFLOAD_HINT = { model: '整块模型轮流进显存：32 GB 显卡用这个。', sequential: '一层一层进显存：更省显存，出图也更慢。' };
function imageParamsHTML() {
  const L = D.launch;
  return `
    <div class="field"><span class="k">${t('精度')}</span><div class="v">${seg('dtype', [{ v: 'bfloat16', l: 'bfloat16' }, { v: 'float16', l: 'float16' }], L.dtype || 'bfloat16')}</div>${fieldHint(t('bfloat16 是默认；老显卡不支持时换 float16。'))}</div>
    <div class="field"><span class="k">${t('显存卸载')}</span><div class="v">${seg('offload', [{ v: 'model', l: t('按模型') }, { v: 'sequential', l: t('按层') }], L.offload || 'model')}</div>${fieldHint(t(OFFLOAD_HINT[L.offload || 'model']))}</div>
    <div class="field tog"><span class="k">${t('VAE 分块')}<small>${t('解码大图时分块做，压低显存峰值')}</small></span>${sw('vaeTiling', !!L.vaeTiling)}</div>
    <div class="field"><span class="k">${t('块大小')}</span><div class="v">${seg('vaeTileSize', [256, 512, 768].map((v) => ({ v, l: `${v}` })), L.vaeTileSize || 256, { dis: L.vaeTiling ? {} : { 256: 1, 512: 1, 768: 1 } })}</div>${fieldHint(L.vaeTiling ? t('块小更省显存，块大拼接少、峰值高。') : t('开了 VAE 分块才用得上。'))}</div>
    <div class="field tog"><span class="k">TF32<small>${t('N 卡上算得更快，画质几乎看不出差别')}</small></span>${sw('tf32', !!L.tf32)}</div>
    <div class="field"><span class="k">${t('CPU 线程')}</span><div class="v"><input class="inp sm" data-in="cpuThreads" inputmode="numeric" value="${esc(L.cpuThreads ?? 8)}" aria-label="${esc(t('CPU 线程'))}"></div>${fieldHint(t('1–32。显存卸载时搬运权重用。'))}</div>`;
}
function paramsHTML(m) {
  const L = D.launch;
  if (isImage(m)) return imageParamsHTML();
  if (Deploy.isS2(m)) return Deploy.s2Fields(L, m);
  if (Deploy.isBasalt(m)) return Deploy.basaltFields(L, m);
  if (m.kind === 'llamacpp') {
    const specs = [{ v: 'off', l: t('关') }];
    if (m.files?.draft || m.meta?.mtpBuiltin || L.spec === 'mtp') specs.push({ v: 'mtp', l: t('MTP 头') });
    if (m.files?.dflash || L.spec === 'dflash') specs.push({ v: 'dflash', l: 'DFlash 2' });
    const kvs = [{ v: 'q8_0', l: 'q8' }, { v: 'q8q4', l: 'K8 · V4' }, { v: 'q4_0', l: 'q4' }];
    if (L.kv === 'f16') kvs.unshift({ v: 'f16', l: 'f16' });
    return `
      <div class="field"><span class="k">${t('上下文')}</span><div class="v">${seg('ctx', ctxOpts(m, [32768, 65536, 131072, 196608, 262144]), L.ctx)}</div>${fieldHint(m.meta?.ctxTrain ? t('模型训练上限 {c}。各个 agent 那边的上下文长度跟着这里走。', { c: ctxL(m.meta.ctxTrain) }) : t('各个 agent 那边的上下文长度跟着这里走。'))}</div>
      <div class="field"><span class="k">${t('KV 缓存')}</span><div class="v">${seg('kv', kvs, L.kv)}</div>${fieldHint(t(KV_HINT[L.kv] || ''))}</div>
      <div class="field tog"><span class="k">${t('识图')}<small>${m.files?.mmproj ? t('挂识图模块 {f}；关掉后 agent 发来的图改走辅助识图', { f: esc(basename(m.files.mmproj)) }) : t('没有识图模块：这个模型看不了图')}</small></span>${sw('vision', L.vision && !!m.files?.mmproj, !m.files?.mmproj)}</div>
      ${specs.length > 1 ? `<div class="field"><span class="k">${t('投机解码')}</span><div class="v">${seg('spec', specs, L.spec || 'off')}</div>${fieldHint(specHint(m, L.spec || 'off'))}</div>` : ''}
      <div class="field"><span class="k">${t('并发')}</span><div class="v">${seg('parallel', [{ v: 1, l: '1' }, { v: 2, l: '2' }, { v: 4, l: '4' }], L.parallel || 1)}</div>${fieldHint(parHint(L))}</div>
      <div class="field"><span class="k">${t('GPU 层数')}</span><div class="v"><input class="inp sm" data-in="ngl" inputmode="numeric" value="${esc(L.ngl ?? 999)}" aria-label="${esc(t('GPU 层数'))}"></div>${fieldHint(t('999 = 全放显卡。显存不够时调小，剩下的层放内存跑，会慢很多。'))}</div>
      <div class="field"><span class="k">${t('额外参数')}</span><div class="v" style="flex:1"><input class="inp mono" data-in="extra" style="flex:1;width:100%" value="${esc(L.extra || '')}" spellcheck="false" aria-label="${esc(t('额外参数'))}"></div>${fieldHint(t('原样加在 llama-server 的命令行后面。'))}</div>
      <div class="est" data-est></div>`;
  }
  if (m.kind === 'strata') {
    return `
      <div class="field"><span class="k">${t('上下文')}</span><div class="v">${seg('ctx', ctxOpts(m, [65536, 131072, 262144]), L.ctx)}</div>${fieldHint(t('没有 32k：光是 agent 的提示词加上输出上限就超了，Strata 会直接拒掉。'))}</div>
      <div class="field"><span class="k">${t('KV 缓存')}</span><div class="v">${seg('kv', [{ v: 'int8', l: 'int8' }, { v: 'k8v4', l: 'K8 · V4' }, { v: 'q4_0', l: 'q4' }], L.kv)}</div>${fieldHint(t(SKV_HINT[L.kv] || ''))}</div>
      <div class="field tog"><span class="k">${t('KV 流式')}<small>${t('64k 起把缓存放进内存，腾出显存多缓存专家，长上下文更快')}</small></span>${sw('stream', L.stream && L.kv !== 'k8v4', L.kv === 'k8v4')}</div>
      <div class="field tog"><span class="k">${t('识图')}<small>${t('图片在显卡上编码，多占约 1 GB 显存')}</small></span>${sw('vision', L.vision)}</div>
      <div class="est" data-est></div>`;
  }
  if (m.kind === 'external') {
    return `<div class="card rows flat">
      <div class="row"><div class="row-tx"><div class="row-t">${t('服务地址')}</div><div class="row-s mono wrapa">${esc(m.external?.baseUrl || '')}</div></div></div>
      <div class="row"><div class="row-tx"><div class="row-t">${t('对方的型号名')}</div><div class="row-s mono wrapa">${esc(m.external?.remote || '')}</div></div></div></div>`;
  }
  const c = m.command || {};
  return `<div class="card rows flat">
    <div class="row"><div class="row-tx"><div class="row-t">${t('命令')}</div><div class="row-s mono wrapa">${esc([c.cmd, ...(c.args || [])].join(' '))}</div></div></div>
    <div class="row"><div class="row-tx"><div class="row-t">${t('端口')}</div><div class="row-s">${esc(c.port || '')} · ${t('探活')} <span class="mono">${esc(c.health || '/health')}</span></div></div></div></div>`;
}

// 思考：按模板写法列出每一档写进请求的样子（契约 2.4 的表）
function thinkTable(m) {
  const th = m.thinking || {};
  const efforts = th.efforts?.length ? th.efforts : ['off', 'low', 'medium', 'xhigh'];
  const lab = (v) => (v === 'off' ? t('关') : v);
  const tpl = th.template || 'none';
  if (tpl === 'none') return `<div class="hint" style="grid-column:1/-1;margin:0">${t('这个模型的模板没有思考开关：路由去掉请求里所有思考字段。')}</div>`;
  const line = (v) => {
    if (tpl === 'qwen38') return v === 'off' ? ['chat_template_kwargs.', 'enable_thinking: false'] : ['chat_template_kwargs.', `reasoning_effort: "${v === 'low' || v === 'medium' ? v : 'xhigh'}"`];
    if (tpl === 'qwen4') return v === 'off' ? ['chat_template_kwargs.', 'enable_thinking: false'] : ['chat_template_kwargs.', `reasoning_effort: "${v === 'low' || v === 'minimal' ? 'low' : v === 'xhigh' || v === 'max' ? 'xhigh' : 'high'}"`];
    if (tpl === 'enable_thinking') return ['chat_template_kwargs.', `enable_thinking: ${v === 'off' ? 'false' : 'true'}`];
    return ['', `reasoning_effort: "${v === 'off' ? 'low' : v === 'low' || v === 'medium' ? v : 'high'}"`];
  };
  const cap = tpl === 'reasoning_effort' ? t('写在请求顶层：') : t('都写在 {k} 里：', { k: '<span class="mono">chat_template_kwargs</span>' });
  const rows = efforts.map((v) => { const [kw, rest] = line(v); return `<div class="k">${esc(lab(v))}</div><div class="mono">${kw ? `<span class="kw">${kw}</span>` : ''}${esc(rest)}</div>`; }).join('');
  const hint = tpl === 'qwen38' ? t('模板只认 low / medium / xhigh：agent 发来 high、max 按 xhigh，发 none 按关——路由替所有 agent 改好，模板不会报错。')
    : tpl === 'qwen4' ? t('模板只认 xhigh / high / low / off：agent 发来 medium 按 high、max 按 xhigh，发 none 按关——路由替所有 agent 改好，模板不会报错。关思考时采样按官方「不思考」那组。')
    : tpl === 'enable_thinking' ? t('模板只有开关：发来任何档位都按「开」，发 none / off 按关。')
      : t('这类模型认请求顶层的 reasoning_effort：xhigh、max 按 high，off 按 low。');
  return `<div class="think-cap">${cap}</div><div class="think">${rows}</div>${fieldHint(hint)}`;
}
const TPL_NAME = { qwen38: 'Qwen3.8 模板（chat_template_kwargs）', qwen4: 'Qwen4 模板（chat_template_kwargs）', enable_thinking: '只有开关的模板（enable_thinking）', reasoning_effort: '顶层 reasoning_effort', none: '没有思考开关' };
function templateRow(m) {
  const tp = m.meta?.template;
  let s, cls = '';
  if (!tp) s = `${I.info}${t('还没和官方模板对过')}`;
  else if (tp.override) { s = `${I.info}${t('GGUF 里那份和官方对不上，用了官方模板替换')}`; }
  else if (tp.same) { s = `${I.okc}${t('模板和官方一致')}`; cls = 'ok'; }
  else { s = `${I.warn}${t('模板和官方对不上，也没取到官方的那份')}`; cls = 'warn'; }
  const sub = tp?.override ? `<span class="mono">${esc(tp.override)}</span>` : '';
  return `<div class="field"><span class="k">${t('模板')}</span><div class="v tplv ${cls}">${s}</div>${sub || tp?.checkedAt ? fieldHint(`${sub}${sub && tp?.checkedAt ? ' · ' : ''}${tp?.checkedAt ? t('{t} 对过', { t: hm(tp.checkedAt) }) : ''}`) : ''}</div>`;
}

// 文件：契约里 files 只有路径；后端给了 fileList（带大小）就用它
function fileEntries(m) {
  // 图像模型：home 下的 model/（权重）和 venv/（Python 环境）
  if (isImage(m) && !Array.isArray(m.fileList) && m.image?.home) {
    const h = m.image.home.replace(/[\\/]+$/, '');
    const sep = h.includes('/') && !h.includes('\\') ? '/' : '\\';
    const miss = (p) => (m.missing || []).some((x) => x === p || basename(x) === basename(p));
    return [{ role: t('权重'), path: h + sep + 'model', gb: sizeGB(m) || null }, { role: t('Python 环境'), path: h + sep + 'venv', gb: null }].map((f) => ({ ...f, miss: miss(f.path) }));
  }
  if (Array.isArray(m.fileList)) {
    // 几份部署共用同一个文件（同一个路径或硬链接，后端标在 sharedWith）的，写「和 X 那份共用」；Strata 准备的文件清掉了的，写下次加载重新准备
    return m.fileList.map((f) => {
      const sh = f.sharedWith || [];
      const note = f.gone ? t('清掉了，下次加载重新准备') : [f.note ? t(f.note) : '', sh?.length ? t('和 {e} 那份共用', { e: sh.join('、') }) : ''].filter(Boolean).join(' · ');
      return { role: t(f.role), path: f.path, gb: f.gone ? null : f.bytes ? f.bytes / 1073741824 : f.gb, miss: !!f.missing, gone: !!f.gone, ...(note ? { note } : {}) };
    });
  }
  const miss = (p) => (m.missing || []).some((x) => x === p || basename(x) === basename(p));
  const out = [];
  const roles = [['model', '权重'], ['mmproj', '识图模块'], ['draft', 'MTP 头'], ['dflash', '草稿模型']];
  for (const [k, r] of roles) if (m.files?.[k]) out.push({ role: t(r), path: m.files[k], gb: k === 'model' ? sizeGB(m) : null, miss: miss(m.files[k]) });
  // Qwen4：n-gram 表是最后一个分片、留在内存；MTP 层在权重文件里
  const ple = m.meta?.pleBytes > 0 ? m.meta.pleBytes / 1073741824 : 0;
  const mainRow = out.find((f) => f.path === m.files?.model);
  if (ple && mainRow) {
    mainRow.gb = mainRow.gb ? Math.max(0, mainRow.gb - ple) : mainRow.gb;
    const sm = String(m.files.model).match(/^(.*)-00001-of-(\d{5})\.gguf$/i);
    const p = sm ? `${sm[1]}-${sm[2]}-of-${sm[2]}.gguf` : m.files.model;
    out.splice(out.indexOf(mainRow) + 1, 0, { role: t('n-gram 表'), path: p, gb: ple, miss: miss(p), note: t('放内存') });
  }
  if (m.meta?.mtpBuiltin && !m.files?.draft && mainRow) out.splice(out.indexOf(mainRow) + 1, 0, { role: t('MTP 头'), path: m.files.model, gb: null, miss: false, note: t('在权重文件里') });
  if (m.kind === 'strata') for (const p of m.strata?.required || []) out.push({ role: t('文件'), path: p, gb: null, miss: miss(p) });
  for (const p of m.missing || []) if (!out.some((f) => f.miss && (f.path === p || basename(f.path) === basename(p)))) out.push({ role: t('文件'), path: p, gb: null, miss: true });
  return out;
}
function filesHTML(m) {
  const fs = fileEntries(m);
  const dir = dirname(m.files?.model || fs[0]?.path || '');
  const rows = fs.map((f) => {
    const nm = dir && f.path.startsWith(dir) ? f.path.slice(dir.length) : f.path;
    const sz = f.miss ? t('缺') : [f.note || '', f.gb ? (f.gb < 0.1 ? `${Math.max(1, Math.round(f.gb * 1024))} MB` : `${fmtGB(f.gb)} GB`) : ''].filter(Boolean).join(' · ');
    return `<div class="frow${f.miss ? ' miss' : ''}${f.gone ? ' gone' : ''}"><span class="r">${esc(f.role)}</span><span class="nm mono" title="${esc(f.path)}">${esc(nm)}</span><span class="sz">${esc(sz)}</span>${f.miss ? icon('warn', 'ck') : f.gone ? '<span class="ck"></span>' : icon('okc', 'ck')}</div>`;
  }).join('');
  const src = m.meta?.source;
  const notes = [];
  if (fs.some((f) => f.miss)) notes.push(`<div class="fpath warn">${src?.repo ? t('补齐后这里自动变回能用。可以到「添加模型」从 {r} 重新下载缺的文件。', { r: esc(src.repo) }) : t('补齐后这里自动变回能用。')}</div>`);
  // 每日核对记下的：哪天重传的、模板变没变（文案和首页提示条一致）
  const rn = src?.remoteNote || {};
  if (src?.remoteChanged) notes.push(`<div class="fpath warn">${esc(t('作者{d}重新上传了 {hub} 上的文件{tpl}。要换新版，到 添加模型 › 下载 里重下 {r}；本机这份照样能用。', { d: rn.day ? ` ${rn.day} ` : '', hub: src.hub === 'huggingface' ? 'Hugging Face' : 'ModelScope', tpl: rn.tpl ? `（${rn.tpl}）` : '', r: src.repo || '' }))}</div>`);
  else if (src?.repo) notes.push(`<div class="fpath">${t('来源')} <span class="mono">${esc(src.repo)}</span>${src.official ? ` · ${t('官方量化')}` : src.official === false ? ` · ${t('社区量化')}` : ''}${src.checkedAt ? ` · ${t('{t} 对过远端', { t: hm(src.checkedAt) })}` : ''}</div>`);
  return `<div class="sec-h"><h2>${t('文件')}</h2>${depTag(m)}<span class="aside mono" title="${esc(dir)}">${esc(dir)}</span></div>
    <div class="card">${rows || `<div class="fpath">${t('没有登记文件')}</div>`}${notes.join('')}</div>`;
}
// ttft 是毫秒（后端测速、请求记录都按毫秒记）
const benchHTML = (b) => `<div class="bench">${b.ttft != null ? `<span>${t('首字')} <b>${t('{n} 秒', { n: (Number(b.ttft) / 1000).toFixed(2) })}</b></span>` : ''}<span>${t('读入')} <b>${Math.round(b.prefill).toLocaleString(lang() === 'en' ? 'en' : 'zh-CN')}</b> tok/s</span><span>${t('生成')} <b>${Math.round(b.decode)}</b> tok/s</span></div>`;
function benchSec(m) {
  const b = m.meta?.bench;
  return `<div class="sec-h"><h2>${t('测速')}</h2>${depTag(m)}</div>
    <div class="card"><div class="row"><div class="row-tx"><div class="row-t">${t('跑一句固定的提示，量首字、读入和生成速度')}</div><div class="row-s" data-v="bench">${b ? t('上次 {t}', { t: hm(b.at) }) : t('还没测过')}</div></div><button type="button" class="btn sm" data-act="bench" data-id="${esc(m.id)}">${I.bolt}${t('跑一次')}</button></div>
    <div data-v="benchr" class="bench-wrap">${b ? benchHTML(b) : ''}</div></div>`;
}
// 验收：一小套固定题（调一次工具、思考开 / 关、长文找暗号、一段中文）
function acceptSec(m) {
  const run = S.accept[m.id];
  const a = m.meta?.accepted;
  const res = run?.running ? run.results : a?.results || [];
  const failed = res.filter((r) => !r.pass && r.state !== 'running').length;
  let s;
  if (run?.running) s = t('正在跑第 {n} 题…', { n: res.filter((r) => r.state !== 'running').length + 1 });
  else if (!a) s = t('还没验收过');
  else s = (a.pass ? t('{t} · 全部通过', { t: hm(a.at) }) : t('{t} · 没过 {n} 项', { t: hm(a.at), n: failed }));
  // accept 事件每题先来一条 state:'running'（还没结果），再来一条带 pass 的
  const rows = res.map((r) => r.state === 'running' ? `<div class="acc-r"><span class="qs-spin ck"></span><span class="acc-t">${esc(r.title || r.id)}</span><span class="acc-ms"></span></div>` : `<div class="acc-r${r.pass ? '' : ' bad'}">${r.pass ? icon('okc', 'ck') : icon('warn', 'ck')}<span class="acc-t">${esc(r.title || r.id)}${!r.pass && r.note ? `<small>${esc(r.note)}</small>` : ''}</span><span class="acc-ms">${r.ms != null ? t('{n} 秒', { n: (r.ms / 1000).toFixed(1) }) : ''}</span></div>`).join('');
  return `<div class="sec-h"><h2>${t('验收')}</h2>${depTag(m)}${a && !run?.running ? `<span class="aside">${a.pass ? `<span class="badge ok">${t('已验收')}</span>` : `<span class="badge warn">${t('没过')}</span>`}</span>` : ''}</div>
    <div class="card"><div class="row"><div class="row-tx"><div class="row-t">${t('经路由跑一小套固定题：调一次工具、思考开 / 关、长文找暗号、一段中文')}</div><div class="row-s ${a && !a.pass && !run?.running ? 'warn' : ''}">${s}</div></div>
      <button type="button" class="btn sm${run?.running ? ' busy' : ''}" data-act="accept" data-id="${esc(m.id)}"${run?.running ? ' disabled' : ''}>${I.sync}${a ? t('再跑一次') : t('跑一次')}</button></div>
      ${rows ? `<div class="acc-list">${rows}</div>` : ''}
      ${a && !a.pass && !run?.running ? `<div class="fpath">${t('没过的模型照样能用，只是在列表里标黄。常见原因：模板不对、上下文开小了、量化版掉能力。')}</div>` : ''}
    </div>`;
}

// 图像模型的详情：给谁用（固定）· 启动参数 · 文件 · 更多
function imageHTML(m) {
  const home = m.image?.home || '';
  return `
    <button type="button" class="lm-back" data-act="back">${I.chevL}${t('本机模型')}</button>
    <div class="dh">
      <span class="${logoCls(m)}">${logoOf(m)}</span>
      <div class="dh-tx"><h1 class="dh-name">${esc(m.label)}</h1><div class="dh-s" data-v="dhs"></div></div>
      <div class="dh-act" data-v="dha"></div>
    </div>

    <section class="sec"><div class="sec-h"><h2>${t('给谁用')}</h2></div>
      <div class="dests"><span class="dest on fixed" aria-label="${esc(t('只给 Media Studio'))}"><span class="ag" style="--s:18px">${agImg('studio')}</span><span class="dn">Media Studio</span></span></div>
      <p class="sec-foot">${t('图像模型只给 Media Studio 用，不进 Claude、dimensio、Codex、Antigravity 的型号菜单。')}</p>
    </section>

    <section class="sec"><div class="sec-h"><h2>${t('启动参数')}</h2><span class="aside" data-v="dirtyaside"></span></div>
      <div class="card">${imageParamsHTML()}</div>
      ${home ? `<p class="sec-foot">${t('改了写回 {f}：Media Studio 自己管它时读的也是这一份。', { f: `<span class="mono">${esc(home.replace(/[\\/]+$/, ''))}${home.includes('/') && !home.includes('\\') ? '/' : '\\'}settings.json</span>` })}</p>` : ''}
    </section>

    <section class="sec" data-v="files">${filesHTML(m)}</section>

    <section class="sec"><div class="sec-h"><h2>${t('更多')}</h2></div>
      <div class="card rows" data-v="more">${moreRows(m)}</div>
    </section>`;
}

function modelHTML(m) {
  if (isImage(m)) return imageHTML(m);
  const isL = m.kind === 'llamacpp';
  const e = engine(m.engine);
  const ls = llamas();
  const th = m.thinking || {};
  const effs = th.efforts?.length ? th.efforts : ['off', 'low', 'medium', 'xhigh'];
  const tunedNote = isL || m.kind === 'strata' || m.kind === 'basalt' ? (m.userTuned ? t('你手动改过，插件不再自动调这些参数。') : t('第一次加载时插件按实测显存调好；你改过之后就不再自动改。')) : '';
  return `
    <button type="button" class="lm-back" data-act="back">${I.chevL}${t('本机模型')}</button>
    <div class="dh">
      <span class="${logoCls(m)}">${logoOf(m)}</span>
      <div class="dh-tx"><h1 class="dh-name">${esc(m.label)}</h1><div class="dh-s" data-v="dhs"></div></div>
      <div class="dh-act" data-v="dha"></div>
    </div>

    ${m.deploys?.length ? `<section class="sec" data-v="deploys">${Deploy.deploySec(m)}</section>` : ''}

    <section class="sec"><div class="sec-h"><h2>${t('给谁用')}</h2></div>
      <div class="dests" data-v="dests">${AG.map((a) => { const on = (m.agents || []).includes(a); return `<button type="button" class="dest${on ? ' on' : ''}" data-dd="${a}" role="checkbox" aria-checked="${on}"><span class="cb${on ? ' on' : ''}">${I.check}</span><span class="ag" style="--s:18px">${agImg(a)}</span><span class="dn">${agName(a)}</span></button>`; }).join('')}</div>
      <p class="sec-foot">${m.deploys?.length ? t('勾上就出现在那个 agent 的型号菜单里，名字是「{n}」；换了部署名字跟着换，老会话照样按 {id} 找到它。', { n: esc(`${m.label} · ${Deploy.engShort(m)}`), id: `<span class="mono">${esc(m.id)}</span>` }) : t('勾上就出现在那个 agent 的型号菜单里，马上生效。')}${t('Codex 只认 Responses 接口，bridge 的模型网关替它翻译。')}</p>
    </section>

    <section class="sec"><div class="sec-h"><h2>${m.kind === 'external' || m.kind === 'command' ? t('怎么连') : t('启动参数')}</h2>${m.kind === 'external' || m.kind === 'command' ? '' : depTag(m)}<span class="aside" data-v="dirtyaside"></span></div>
      ${m.kind === 'external' || m.kind === 'command' ? paramsHTML(m) : `<div class="card">${paramsHTML(m)}</div>`}
      ${Deploy.isS2(m) ? `<p class="sec-foot">${t('插件用 {c} 起这份；参数存在这份部署自己的启动配置里，改了重新加载生效。', { c: '<span class="mono">strata launch</span>' })}</p>`
        : Deploy.isBasalt(m) ? `<p class="sec-foot">${t('插件用 {c} 直接拉起单文件 .basalt（仅支持 NVIDIA Blackwell / CUDA 13）；改了重新加载生效。', { c: '<span class="mono">bin/basalt serve</span>' })}</p>`
          : m.kind === 'strata' ? `<p class="sec-foot">${t('旧版：MTP 投机解码是常驻服务的必需项，始终开启。启动经 {s}，参数以 STRATA_* 环境变量交给它。', { s: `<span class="mono">${esc(e?.startScript || 'start-strata.bat')}</span>` })}</p>` : ''}
      ${m.kind === 'external' ? `<p class="sec-foot">${t('插件不管它的进程，只探活、列模型、转发请求；不占显卡槽。')}</p>` : ''}
      ${tunedNote ? `<p class="sec-foot">${tunedNote}</p>` : ''}
    </section>

    <section class="sec"><div class="sec-h"><h2>${t('思考')}</h2><span class="aside">${esc(t(TPL_NAME[th.template] || TPL_NAME.none))}</span></div>
      <div class="card">
        ${Deploy.isS2(m) ? `<div class="field"><span class="k">${t('模板')}</span><div class="v">${t('模板由 Strata 自己处理，插件不拿它和官方模板对照；档位另外写在请求顶层的 reasoning_effort。')}</div></div>`
          : Deploy.isBasalt(m) ? `<div class="field"><span class="k">${t('模板')}</span><div class="v">${t('由 Basalt 按 .basalt 包内置协议（如 Qwen4 原生编码器）渲染；路由同时写入顶层 reasoning_effort 与 preserve_reasoning。')}</div></div>`
            : `<div data-v="tpl">${templateRow(m)}</div>`}
        ${m.kind === 'external' ? `<div class="field"><span class="k">${t('写法')}</span><div class="v">${seg('tpl', [{ v: 'qwen4', l: 'Qwen4' }, { v: 'qwen38', l: 'Qwen3.8' }, { v: 'enable_thinking', l: t('只有开关') }, { v: 'reasoning_effort', l: 'reasoning_effort' }, { v: 'none', l: t('没有') }], D.tpl)}</div>${fieldHint(t('接入时按型号名猜的；猜错了在这里改。'))}</div>` : ''}
        <div class="field"><span class="k">${t('怎么写进请求')}</span><div class="v" style="display:block" data-v="thinktbl">${thinkTable(D.tpl ? { ...m, thinking: { ...(m.thinking || {}), template: D.tpl } } : m)}</div></div>
        ${th.template && th.template !== 'none' ? `<div class="field"><span class="k">${t('默认档位')}</span><div class="v">${seg('def', effs.map((v) => ({ v, l: v === 'off' ? t('关') : v })), D.def)}</div>${fieldHint(t('agent 没指定档位时用这一档。'))}</div>` : ''}
      </div>
    </section>

    <section class="sec"><div class="sec-h"><h2>${t('采样')}</h2><span class="aside">${t('agent 没带时用')}</span></div>
      <div class="card"><div class="field" style="grid-template-columns:minmax(0,1fr)"><div class="samp">
        ${[['temperature', t('温度')], ['top_p', 'top-p'], ['top_k', 'top-k'], ['min_p', 'min-p']].map(([k, l]) => `<label>${l}<input class="inp sm" data-samp="${k}" inputmode="decimal" value="${esc(D.samp[k] ?? '')}" placeholder="—"></label>`).join('')}
      </div>${m.kind === 'strata' ? `<div class="hint" style="grid-column:1">${t('Strata 收到不带温度的请求时是贪心解码，Qwen 系会逐字循环——所以这里的值一定会补上。')}</div>` : `<div class="hint" style="grid-column:1">${t('照模型卡推荐的；空着 = 用引擎默认。')}</div>`}</div></div>
    </section>

    ${m.kind === 'external' ? '' : `<section class="sec" data-v="files">${filesHTML(m)}</section>`}

    <section class="sec" data-v="benchsec">${benchSec(m)}</section>

    <section class="sec" data-v="acceptsec">${acceptSec(m)}</section>

    <section class="sec"><div class="sec-h"><h2>${t('更多')}</h2></div>
      <div class="card rows" data-v="more">${moreRows(m, e, ls)}</div>
    </section>`;
}
function moreRows(m, e, ls) {
  const isL = m.kind === 'llamacpp';
  const bs = basalts();
  return `
    <div class="row"><div class="row-tx"><div class="row-t">${t('对外的名字')}</div><div class="row-s">${isImage(m) ? t('Media Studio 的作品和任务按这个名字认它') : t('agent 和老会话按这个名字找它')}${m.aliases?.length ? t('；旧名字 {list} 也认', { list: `<span class="mono">${esc(m.aliases.join(lang() === 'en' ? ', ' : '、'))}</span>` }) : ''}</div></div><span class="row-v mono">${esc(m.id)}</span></div>
    ${isL && ls.length > 1 ? `<div class="row wrapv"><div class="row-tx"><div class="row-t">${t('引擎版本')}</div><div class="row-s">${t('换版本下次加载生效')}</div></div>${seg('engine', ls.map((x) => ({ v: x.id, l: x.version })), m.engine)}</div>`
    : m.kind === 'basalt' && bs.length > 1 ? `<div class="row wrapv"><div class="row-tx"><div class="row-t">${t('引擎版本')}</div><div class="row-s">${t('换版本下次加载生效')}</div></div>${seg('engine', bs.map((x) => ({ v: x.id, l: x.version })), m.engine)}</div>`
      : m.kind === 'basalt' ? `<div class="row"><div class="row-tx"><div class="row-t">${t('引擎')}</div><div class="row-s">${esc(m.engineLabel || 'Basalt')}${m.basalt?.family ? ` · <span class="mono">${esc(m.basalt.family)}</span>` : ''}</div></div><span class="row-v">${t('端口 {p}', { p: e?.port || 8083 })}</span></div>`
        : m.kind === 'strata' ? `<div class="row"><div class="row-tx"><div class="row-t">${t('引擎')}</div><div class="row-s">${esc(m.engineLabel || 'Strata')}${m.strata?.variant ? ` · ${t('配置 {p}', { p: `<span class="mono">${esc(m.strata.config || m.strata.variant)}</span>` })}` : m.strata?.model ? ` · <span class="mono">--family ${esc(m.strata.family)} --model ${esc(m.strata.model)}</span>` : ''}</div></div><span class="row-v">${t('端口 {p}', { p: e?.port || 8081 })}</span></div>` : ''}
    <div class="row"><div class="row-tx"><div class="row-t">${t('移除这个模型')}</div><div class="row-s">${isImage(m) ? t('Media Studio 就用不上它了；可以只取消登记、文件留着') : t('各个 agent 的菜单里去掉它；可以只取消登记、文件留着')}</div></div><button type="button" class="btn sm danger" data-act="remove" data-id="${esc(m.id)}">${I.trash}${t('移除…')}</button></div>`;
}

// ═══ 刷新 ═══
function refreshHead() {
  const pg = detailPg();
  if (!pg || !D) return;
  const m = model(D.id);
  if (!m) return;
  const st = stateOf(m);
  const e = engine(m.engine);
  $('[data-v="dhs"]', pg).innerHTML = `<span class="mstate ${st.cls}">${st.html}</span><span class="sep">·</span>${m.engineLabel ? `${esc(m.engineLabel)}${m.build ? ` · ${esc(m.build)}` : ''}` : m.kind === 'llamacpp' ? `llama.cpp ${esc(e?.version || '')}` : esc(kindName(m.kind))}<span class="sep">·</span><span class="mono">${esc(m.id)}</span>`;
  let act = '';
  if (m.kind !== 'external') {
    if (st.k === 'on' || st.k === 'spill') act = `<button type="button" class="btn sm" data-act="unload">${I.stop}${t('卸载')}</button>`;
    else if (st.k === 'load') act = `<button type="button" class="btn sm" data-act="cancelload">${t('取消加载')}</button>`;
    else if (st.k === 'off') act = `<button type="button" class="btn sm" data-act="load" data-id="${esc(m.id)}">${t('加载')}</button>`;
  }
  const dha = $('[data-v="dha"]', pg);
  if (dha.dataset.k !== st.k) { dha.innerHTML = act; dha.dataset.k = st.k; }
}
export function refresh() {
  const pg = detailPg();
  if (!pg || !D) return;
  const m = model(D.id);
  if (!m) { pop(); return; }
  refreshHead();
  // 改了没保存时，加载状态 / 出图状态变了要换未保存条上的话（「下次加载生效」↔「保存并重新加载」）
  if (dirtyCount(m).n) setDirty(m);
  // 去向
  for (const b of $$('[data-dd]', pg)) {
    if (b.dataset.busy) continue;
    const on = (m.agents || []).includes(b.dataset.dd);
    b.classList.toggle('on', on); b.setAttribute('aria-checked', on); $('.cb', b).classList.toggle('on', on);
  }
  const sig = sigOf(m);
  if (pg.dataset.sig !== sig) {
    pg.dataset.sig = sig;
    const f = $('[data-v="files"]', pg); if (f) f.innerHTML = filesHTML(m);
    const b = $('[data-v="benchsec"]', pg); if (b && !$('[data-act="bench"].busy', b)) b.innerHTML = benchSec(m);
    const a = $('[data-v="acceptsec"]', pg); if (a) a.innerHTML = acceptSec(m);
    const tp = $('[data-v="tpl"]', pg); if (tp) tp.innerHTML = templateRow(m);
    const mo = $('[data-v="more"]', pg); if (mo) { mo.innerHTML = moreRows(m, engine(m.engine), llamas()); placeThumbs(mo, false); }
    const dp = $('[data-v="deploys"]', pg); if (dp) dp.innerHTML = Deploy.deploySec(m);
    // 没在改参数时，把后端的新参数（比如自动调过上下文）同步进来
    if (!dirtyCount(m).n) revertDetail(true);
  }
}
H.refreshDetail = refresh;
// 换了部署：整页按新的那份重画（参数、文件、测速都跟着换）
H.rerenderDetail = () => { if (detailPg() && D) revertDetail(true); };

// ═══ 显存估算（estimate 接口；改一下参数就重算，晚到的旧结果丢掉）═══
let estSeq = 0, estT = 0;
function estimate() {
  clearTimeout(estT);
  estT = setTimeout(async () => {
    const pg = detailPg();
    if (!pg || !D) return;
    const box = $('[data-est]', pg);
    if (!box) return;
    const my = ++estSeq;
    const r = await call(`estimate?id=${encodeURIComponent(D.id)}&launch=${encodeURIComponent(JSON.stringify(launchOut(D.launch)))}`);
    if (my !== estSeq || !r) return;
    paintEst(box, r, D.launch);
  }, 120);
}
// 详情页和添加流程共用
export function paintEst(box, r, L) {
  if (r.basalt) { delete box.dataset.built; Deploy.paintBasalt(box, r); return; }
  if (r.strata2) { delete box.dataset.built; Deploy.paintS2(box, r); return; }
  const g = S.st.gpu;
  if (r.ram) {
    const R = r.ram;
    const tot = S.st.ram?.totalGB || R.availGB || 1;
    const other = Math.max(0, (S.st.ram?.usedGB || 0) - (S.st.current?.ramGB || 0));
    const ok = R.needGB <= R.availGB;
    box.innerHTML = `
      <div class="est-h"><b>${t('内存估算')}</b><span class="v">${t('{a} / 可用 {b} GB', { a: R.needGB.toFixed(1), b: R.availGB.toFixed(1) })}</span></div>
      <div class="est-wrap"><div class="mtr-bar"><span class="est-seg w" style="width:${(R.residentGB / tot) * 100}%"></span><span class="est-seg k" style="width:${((R.streamGB || 0) / tot) * 100}%"></span><span class="est-seg" style="width:${Math.max(0, R.availGB - R.needGB) / tot * 100}%"></span><span class="mtr-seg other" style="width:${(other / tot) * 100}%"></span></div></div>
      <div class="est-leg"><span>${t('专家常驻 {n} GB', { n: R.residentGB })}</span><span>${t('KV 流式 {n} GB', { n: (R.streamGB || 0).toFixed(1) })}</span><span>${t('别的程序 {n} GB', { n: other.toFixed(1) })}</span></div>
      <div class="est-v ${ok ? 'ok' : 'crit'}">${ok ? I.okc : I.warn}${ok ? t('放得下。显存：剩下的约 {n} GB 都给专家缓存，越多越快', { n: gb(R.cacheMiB || 0) }) : t('内存不够：要 {a} GB，只剩 {b} GB', { a: R.needGB.toFixed(1), b: R.availGB.toFixed(1) })}</div>`;
    delete box.dataset.built;
    return;
  }
  const total = g?.totalMiB || r.availMiB || 1;
  const avail = r.availMiB ?? total;
  const other = Math.max(0, total - avail);
  const over = Math.max(0, r.total - avail);
  const shown = Math.min(r.total, avail);
  const k = r.total ? shown / r.total : 0;
  const pc = (v) => (Math.max(0, v) / total) * 100 + '%';
  const spare = avail - r.total;
  const vd = r.verdict || (spare >= 1500 ? 'ok' : spare >= 0 ? 'tight' : 'over');
  const verdict = vd === 'ok' ? ['ok', I.okc, t('放得下，还剩 {n} GB', { n: gb(spare) })]
    : vd === 'tight' ? ['warn', I.warn, t('余量只有 {n} GB：别的程序多占一点就会溢出', { n: gb(Math.max(0, spare)) })]
      : ['crit', I.warn, t('装不下：能起，但会借 {n} GB 系统内存，生成速度约减半', { n: gb(-spare) })];
  if (!box.dataset.built) {
    box.dataset.built = '1';
    box.innerHTML = `<div class="est-h"><b>${t('显存估算')}</b><span class="v" data-v="ev"></span></div>
      <div class="est-wrap"><div class="mtr-bar"><span class="est-seg w" data-e="w"></span><span class="est-seg k" data-e="kv"></span><span class="est-seg x" data-e="x"></span><span class="est-seg over" data-e="over"></span><span class="est-seg" data-e="free"></span><span class="mtr-seg other" data-e="other"></span></div></div>
      <div class="est-leg" data-v="el"></div><div class="est-v" data-v="vd"></div>`;
  }
  $('[data-e="w"]', box).style.width = pc(r.w * k);
  $('[data-e="kv"]', box).style.width = pc(r.kv * k);
  $('[data-e="x"]', box).style.width = pc(((r.vision || 0) + (r.spec || 0)) * k);
  $('[data-e="over"]', box).style.width = pc(Math.min(over, other));
  $('[data-e="free"]', box).style.width = pc(Math.max(0, avail - r.total));
  $('[data-e="other"]', box).style.width = pc(other - Math.min(over, other));
  $('[data-v="ev"]', box).textContent = t('{a} / 可用 {b} GB', { a: gb(r.total), b: gb(avail) });
  $('[data-v="el"]', box).innerHTML = `<span>${t('模型 {n}', { n: gb(r.w) })}</span><span>${t('缓存 {n}', { n: gb(r.kv) })}</span>${r.vision ? `<span>${t('识图 {n}', { n: gb(r.vision) })}</span>` : ''}${r.spec ? `<span>${L?.spec === 'dflash' ? 'DFlash' : 'MTP'} ${gb(r.spec)}</span>` : ''}<span>${t('别的程序 {n} GB', { n: gb(other) })}</span>`;
  const v = $('[data-v="vd"]', box);
  v.className = 'est-v ' + verdict[0];
  v.innerHTML = verdict[1] + verdict[2];
}

// ═══ 未保存条 ═══
const norm = (v) => (v == null ? '' : String(v));
function dirtyCount(m) {
  if (!D) return { n: 0, launch: false };
  let n = 0, launch = false;
  const L = m.launch || {};
  for (const k of new Set([...Object.keys(L), ...Object.keys(D.launch)])) if (norm(D.launch[k]) !== norm(L[k])) { n++; launch = true; }
  if (norm(D.def) !== norm(m.thinking?.def)) n++;
  if (D.tpl != null && D.tpl !== (m.thinking?.template || 'none')) n++;
  const sp = m.sampling || {};
  for (const k of ['temperature', 'top_p', 'top_k', 'min_p']) if (norm(D.samp[k]) !== norm(sp[k])) n++;
  return { n, launch };
}
function setDirty(m) {
  const bar = $('.dirty', root);
  if (!m) { bar.classList.remove('up'); bar.setAttribute('inert', ''); bar.setAttribute('aria-hidden', 'true'); return; }
  const { n, launch } = dirtyCount(m);
  const pg = detailPg();
  if (pg) $('[data-v="dirtyaside"]', pg).textContent = n ? t('未保存') : '';
  if (!n) { bar.classList.remove('up'); bar.setAttribute('inert', ''); bar.setAttribute('aria-hidden', 'true'); return; }
  const loaded = S.st.current?.id === m.id && S.st.current.phase === 'on';
  const gen = loaded && isImage(m) && S.st.current.gen;
  const html = `<span class="tx">${t('改了 {n} 项', { n: `<b>${n}</b>` })}${gen && launch ? t(' · 正在出图，出完才能重新加载') : launch && loaded ? t(' · 启动参数要重新加载才生效（{t}）', { t: loadText(loadSecOf(m)) }) : launch ? t(' · 下次加载生效') : t(' · 不用重新加载')}</span>
    <button type="button" class="btn sm ghost" data-act="revert">${t('还原')}</button>
    <button type="button" class="btn sm pri" data-act="savedetail">${launch && loaded ? t('保存并重新加载') : t('保存')}</button>`;
  // 状态事件来得勤（出图时每步一次）：内容没变就不重画，免得按钮在点下去的那一刻被换掉
  if (bar.dataset.h !== html || !$('[data-act="savedetail"]', bar)) { bar.innerHTML = html; bar.dataset.h = html; }
  bar.classList.add('up');
  bar.removeAttribute('inert');
  bar.removeAttribute('aria-hidden');
}
const launchOut = (L) => { const o = { ...L }; for (const k of Object.keys(o)) if (numKeys.has(k) && o[k] !== '' && o[k] != null) o[k] = Number(o[k]); return o; };
const sampOut = (s) => Object.fromEntries(['temperature', 'top_p', 'top_k', 'min_p'].map((k) => [k, s[k] === '' || s[k] == null || isNaN(Number(s[k])) ? null : Number(s[k])]));
async function saveDetail(btn) {
  const m = model(D.id);
  const { launch } = dirtyCount(m);
  const img = isImage(m);
  const patch = img ? {} : { sampling: sampOut(D.samp) };
  if (launch) patch.launch = launchOut(D.launch);
  if (img && patch.launch) patch.launch.cpuThreads = Math.max(1, Math.min(32, Number(patch.launch.cpuThreads) || 8));
  if (!img && norm(D.def) !== norm(m.thinking?.def)) patch.thinking = { def: D.def };
  if (D.tpl != null && D.tpl !== (m.thinking?.template || 'none')) patch.thinking = { ...(patch.thinking || {}), template: D.tpl };
  btn.classList.add('busy'); btn.disabled = true;
  let r = null;
  try { r = await api.json('models/update', { id: m.id, patch }); }
  catch (e) {
    // 图像模型正在出图时重新加载会被拒（409）：草稿留着，等这张出完再点
    toast(e?.status === 409 && img ? t('Media Studio 正在出图：等这张出完再保存') : e?.message || t('出错了'), null, true);
  }
  btn.classList.remove('busy'); btn.disabled = false;
  if (!r) return;
  replaceModel(r.model);
  revertDetail(true);
  toast(r.reload ? t('已保存，正在按新参数重新加载 {name}', { name: m.label }) : launch ? t('已保存，下次加载生效') : t('已保存'));
}
function replaceModel(nm) {
  if (!nm) return;
  const i = S.st.models.findIndex((x) => x.id === nm.id);
  if (i >= 0) S.st.models[i] = { ...S.st.models[i], ...nm };
  H.refreshRows?.();
}
function revertDetail(quiet) {
  const m = model(D.id);
  if (!m) return;
  D = draftOf(m);
  const pg = detailPg();
  const y = pg.scrollTop;
  $('.pg-in', pg).innerHTML = modelHTML(m);
  pg.dataset.sig = sigOf(m);
  placeThumbs(pg, false);
  refreshHead();
  estimate();
  pg.scrollTop = y;
  setDirty(m);
}

function onParam(name, v) {
  const m = model(D.id);
  const pg = detailPg();
  if (name === 'def') D.def = v;
  else if (name === 'tpl') {
    D.tpl = v;
    const tb = $('[data-v="thinktbl"]', pg);
    if (tb) tb.innerHTML = thinkTable({ ...m, thinking: { ...(m.thinking || {}), template: v } });
  } else D.launch[name] = typeof v === 'boolean' ? v : numKeys.has(name) ? Number(v) : v;
  if (name === 'kv' && m.kind === 'strata') {
    const st = $('[data-sw="stream"]', pg);
    st.disabled = v === 'k8v4';
    st.classList.toggle('on', !!D.launch.stream && v !== 'k8v4');
  }
  if (name === 'vaeTiling') {
    const tsg = $('[data-sg="vaeTileSize"]', pg);
    if (tsg) { $$('button', tsg).forEach((b) => { b.disabled = !v; }); const th = $('.hint', tsg.closest('.field')); if (th) th.textContent = v ? t('块小更省显存，块大拼接少、峰值高。') : t('开了 VAE 分块才用得上。'); }
  }
  if (Deploy.isBasalt(m)) {
    for (const k of ['ctx', 'kv', 'drafter', 'pleIo', 'maxRunning']) { const hh = $(`[data-h="${k}"]`, pg); if (hh) hh.textContent = Deploy.basaltHint(k, D.launch, m); }
    if (name !== 'def' && name !== 'tpl') estimate();
    setDirty(m);
    return;
  }
  if (Deploy.isS2(m)) {
    for (const k of ['ctx', 'kv', 'mtp', 'parallel']) { const hh = $(`[data-h="${k}"]`, pg); if (hh) hh.textContent = Deploy.s2Hint(k, D.launch, m); }
    if (name !== 'def' && name !== 'tpl') estimate();
    setDirty(m);
    return;
  }
  const f = $(`[data-sg="${name}"]`, pg)?.closest('.field');
  const h = f && $('.hint', f);
  if (h) {
    if (name === 'offload') h.textContent = t(OFFLOAD_HINT[v] || '');
    if (name === 'kv') h.textContent = t((m.kind === 'strata' ? SKV_HINT : KV_HINT)[v] || '');
    if (name === 'spec') h.textContent = specHint(m, v);
    if (name === 'parallel') h.textContent = parHint(D.launch);
  }
  if (name === 'ctx') { const ph = $('[data-sg="parallel"]', pg)?.closest('.field'); if (ph) $('.hint', ph).textContent = parHint(D.launch); }
  if (name !== 'def' && name !== 'tpl') estimate();
  setDirty(m);
}

async function runBench(id, btn) {
  const m = model(id);
  const cur = S.st.current;
  if (!(cur?.id === id && cur.phase === 'on') && m.kind !== 'external') {
    const other = cur && cur.id !== id ? model(cur.id) : null;
    if (!(await confirmBox({ title: t('先加载 {name}？', { name: m.label }), text: other ? t('测速要模型在显卡上。会先卸载在跑的 {a}，再加载这个（{t}）。', { a: other.label, t: loadText(loadSecOf(m)) }) : t('测速要模型在显卡上，加载{t}。', { t: loadText(loadSecOf(m)) }), acts: [{ label: t('加载并测速'), cls: 'pri', v: 1 }] }))) return;
  }
  btn.classList.add('busy'); btn.disabled = true;
  const r = await call('models/bench', { id });
  btn.classList.remove('busy'); btn.disabled = false;
  if (!r) return;
  const mm = model(id);
  if (mm) mm.meta = { ...(mm.meta || {}), bench: { at: Date.now(), ...r } };
  const pg = detailPg();
  if (!pg || D?.id !== id) return;
  $('[data-v="bench"]', pg).textContent = t('刚刚测的');
  const box = $('[data-v="benchr"]', pg);
  box.innerHTML = benchHTML(r);
  box.firstElementChild.classList.add('new');
  pg.dataset.sig = sigOf(mm);
}
async function runAccept(id) {
  S.accept[id] = { running: true, results: [] };
  paintAccept(id);
  const r = await call('models/accept', { id });
  S.accept[id] = null;
  const m = model(id);
  if (r && m) m.meta = { ...(m.meta || {}), accepted: { at: Date.now(), pass: !!r.pass, results: r.results || [] } };
  paintAccept(id);
  H.refreshRows?.();
  if (r) toast(r.pass ? t('{name} 验收通过', { name: m?.label }) : t('{name} 有 {n} 项没过', { name: m?.label, n: (r.results || []).filter((x) => !x.pass).length }));
}
function paintAccept(id) {
  const pg = detailPg();
  if (!pg || D?.id !== id) return;
  const sec = $('[data-v="acceptsec"]', pg);
  const m = model(id);
  if (sec && m) { sec.innerHTML = acceptSec(m); pg.dataset.sig = sigOf(m); }
}
// accept 事件：{ id, step, result }，一题一条
export function onAccept(p) {
  if (!p?.id) return;
  const run = S.accept[p.id] || (S.accept[p.id] = { running: true, results: [] });
  if (p.result) {
    const i = run.results.findIndex((r) => r.id === p.result.id);
    if (i >= 0) run.results[i] = p.result; else run.results.push(p.result);
  }
  paintAccept(p.id);
}

async function removeModel(id) {
  const m = model(id);
  const fs = fileEntries(m).filter((f) => !f.miss);
  const size = sum(fs.map((f) => f.gb || 0)) || sizeGB(m);
  const cur = S.st.current;
  // 图像模型：从 Studio 迁移来的部署目录，Studio 退回自管时还要用 → 后端给 canDeleteFiles:false，不出「连文件一起删除」
  const noDel = isImage(m) && m.canDeleteFiles === false;
  const home = (m.image?.home || '').replace(/[\\/]+$/, '');
  const v = await confirmBox({
    title: t('移除 {name}？', { name: m.label }),
    note: noDel ? t('文件留在 {p}，Media Studio 之后还能接着用', { p: home }) : '',
    text: (noDel ? t('Media Studio 就用不上它了；之后能在 添加模型 › 图像模型 里重新登记。') : isImage(m) ? t('Media Studio 就用不上它了；文件留着的话，之后能在 添加模型 › 图像模型 里重新登记。') : t('Claude、dimensio、Codex、Antigravity 的菜单里会去掉它；老会话再用它会报「这个模型不在了」。')) + (cur?.id === id ? t('它正在显卡上，会先卸载。') : ''),
    acts: m.kind === 'external' || m.kind === 'command' || noDel ? [{ label: t('移除'), cls: 'danger solid', v: 'keep' }]
      : [{ label: t('只取消登记（文件留着）'), v: 'keep' }, { label: size ? t('连文件一起删除（放出 {n} GB）', { n: fmtGB(size) }) : t('连文件一起删除'), cls: 'danger solid', v: 'del' }],
  });
  if (!v) return;
  const r = await call('models/remove', { id, deleteFiles: v === 'del' });
  if (!r) return;
  pop();
  await new Promise((res) => setTimeout(res, 380));
  const row = $(`.mrow[data-id="${CSS.escape(id)}"]`, root);
  if (row) {
    row.style.height = row.offsetHeight + 'px';
    row.classList.add('gone');
    void row.offsetWidth;
    row.style.height = '0px'; row.style.opacity = '0'; row.style.paddingTop = '0px'; row.style.paddingBottom = '0px';
    await new Promise((res) => setTimeout(res, 340));
  }
  S.st.models = S.st.models.filter((x) => x.id !== id);
  S.sel.delete(id);
  H.refresh();
  const rec = r.removed;
  // 后端回 filesKept:true = 文件实际没删（不管点的是哪个），照实说
  const kept = r.filesKept === true || v === 'keep';
  toast(!kept ? t('已移除 {name}，文件已删除', { name: m.label }) : v === 'del' ? t('已移除 {name}，文件没删（还有别处在用）', { name: m.label }) : t('已移除 {name}（文件留着）', { name: m.label }), kept && rec ? {
    label: t('撤销'),
    fn: async () => { const a = await call('models/add', { record: rec }); if (a?.model) { if (!model(a.model.id)) S.st.models.push(a.model); H.refresh(); flashRow(a.model.id); } },
  } : null);
}
export function flashRow(id) {
  const row = $(`.mrow[data-id="${CSS.escape(id)}"]`, root);
  if (!row) return;
  row.classList.remove('flash'); void row.offsetWidth; row.classList.add('flash');
  row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
H.flashRow = flashRow;

// ═══ 事件（app.js 先交给这里；处理了就返回 true）═══
export async function onClick(e) {
  const pg = detailPg();
  if (!pg || !D || !pg.contains(e.target) && !e.target.closest('.dirty')) return false;
  const tg = e.target;
  const sgBtn = tg.closest('.sg button');
  if (sgBtn && pg.contains(sgBtn)) {
    if (sgBtn.disabled) return true;
    const sg = sgBtn.closest('.sg');
    const name = sg.dataset.sg, v = sgBtn.dataset.v;
    setSeg(sg, v);
    if (name === 'engine') {
      const m = model(D.id);
      const r = await call('models/update', { id: m.id, patch: { engine: v } });
      if (r) { replaceModel(r.model); refreshHead(); toast(t('下次加载用 {e} {v}', { e: m.kind === 'basalt' ? 'Basalt' : 'llama.cpp', v: engine(v)?.version || v })); }
      else setSeg(sg, m.engine);
      return true;
    }
    onParam(name, v);
    return true;
  }
  const swB = tg.closest('[data-sw]');
  if (swB && pg.contains(swB)) {
    if (swB.disabled) return true;
    const on = !swB.classList.contains('on');
    swB.classList.toggle('on', on);
    swB.setAttribute('aria-checked', on);
    onParam(swB.dataset.sw, on);
    return true;
  }
  const dd = tg.closest('[data-dd]');
  if (dd) {
    const m = model(D.id);
    const id = dd.dataset.dd;
    const on = !(m.agents || []).includes(id);
    const next = on ? AG.filter((x) => (m.agents || []).includes(x) || x === id) : (m.agents || []).filter((x) => x !== id);
    dd.classList.toggle('on', on); dd.setAttribute('aria-checked', on); $('.cb', dd).classList.toggle('on', on);
    $('.cb', dd).animate([{ transform: 'scale(.82)' }, { transform: 'scale(1.06)' }, { transform: 'scale(1)' }], { duration: 200, easing: 'cubic-bezier(.2,0,0,1)' });
    dd.dataset.busy = '1';
    const r = await call('models/agents', { ids: [m.id], agents: next, mode: 'set' });
    delete dd.dataset.busy;
    if (!r) { refresh(); return true; }
    for (const nm of r.models || []) replaceModel(nm);
    if (!r.models) { m.agents = next; H.refreshRows?.(); }
    toast(on ? t('{who} 的型号菜单里有 {name} 了', { who: agName(id), name: m.label }) : t('已从 {who} 的菜单里拿掉 {name}', { who: agName(id), name: m.label }));
    return true;
  }
  const act = tg.closest('[data-act]');
  switch (act?.dataset.act) {
    case 'load': H.loadModel(act.dataset.id); return true;
    case 'revert': revertDetail(); return true;
    case 'savedetail': saveDetail(act); return true;
    case 'bench': runBench(act.dataset.id, act); return true;
    case 'accept': runAccept(act.dataset.id); return true;
    case 'remove': removeModel(act.dataset.id); return true;
    default: return false;
  }
}
export function onInput(e) {
  if (!D || !detailPg()?.contains(e.target)) return;
  const tg = e.target;
  if (tg.dataset.in === 'extra') { D.launch.extra = tg.value; setDirty(model(D.id)); }
  if (tg.dataset.in === 'cpuThreads') { D.launch.cpuThreads = tg.value.replace(/\D/g, '').slice(0, 2); setDirty(model(D.id)); }
  if (tg.dataset.in === 'ngl') { D.launch.ngl = tg.value.replace(/\D/g, ''); setDirty(model(D.id)); estimate(); }
  if (tg.dataset.samp) { D.samp[tg.dataset.samp] = tg.value; setDirty(model(D.id)); }
}
