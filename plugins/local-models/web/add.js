// 添加模型：六个来源（下载 / 本机文件 / Strata 清单 / Basalt 清单 / 已在跑的服务 / 图像模型）。
// 图像模型：列出 Qwen Image 2.1，装好的「登记」、没装的「安装」（Windows）或照着做的说明（别的系统）；安装进度与日志尾巴照下载的样子画。
// 下载流程：搜 → 挑量化和配件 → 下载（关窗转后台）→ 识别 → 起名、参数、去向 → 保存或保存并加载试试。
import { t, lang } from './i18n.js';
import { $, $$, esc, I, chev, gb, sum, ctxL, fmtGB, sizeL, basename, dur } from './util.js';
import { LOGOS } from './logos.js';
import { S, H, api, root, model, llamas, curLlama, basalts, curBasalt, call, AG, agName, agList, agImg, logoKey, logoOf, logoCls, isImage, seg, placeThumbs, setSeg, toast } from './core.js';
import { paintEst } from './detail.js';
import { catalogHTML } from './strata.js';
import { catalogHTML as basaltCatalogHTML } from './basalt.js';

let A = null;
const bg = new Map();   // 转到后台的下载：下载 id → { label, modelId, quant, acc, repo }
export const isOpen = () => !!A;

const SRC = () => [
  { k: 'hub', b: t('下载'), s: 'ModelScope / Hugging Face', ico: `${LOGOS['modelscope-color']}${LOGOS['huggingface-color']}` },
  { k: 'local', b: t('本机文件'), s: t('已有的 .gguf / .basalt'), ico: I.folder },
  ...((S.st.engines || []).some((e) => e.kind === 'strata') ? [{ k: 'strata', b: 'Strata', s: t('它清单里的模型'), ico: I.cube }] : []),
  ...((S.st.engines || []).some((e) => e.kind === 'basalt') || S.st.basaltHw?.ok ? [{ k: 'basalt', b: 'Basalt', s: t('50 系 NVFP4 包'), ico: I.bolt }] : []),
  { k: 'ep', b: t('已在跑的服务'), s: t('Ollama、vLLM、局域网'), ico: I.server },
  { k: 'image', b: t('图像模型'), s: t('给 Media Studio 出图'), ico: I.image },
];
const DEF_L = { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp' };
// 上下文可选档：常用几档里不超过训练上限的；训练上限比 32k 还小的小模型就给上限本身；当前值总在里面
function ctxChoices(train, cur) {
  const vals = [32768, 65536, 131072, 196608, 262144].filter((v) => !train || v <= train);
  if (train && train < 32768) vals.push(train);
  if (cur && !vals.includes(cur)) vals.push(cur);
  return [...new Set(vals)].sort((a, b) => a - b);
}
const ROLE_NAME = { mmproj: '识图模块', mtp: 'MTP 头', draft: '草稿模型' };
// 配件按角色单选（同一个识图模块有 F16 / BF16 / F32 几份，只下一份）：A.acc 是 { 配件 k: true }
const accOf = (role) => (A.repo?.acc || []).find((a) => a.role === role && A.acc[a.k]) || null;
function defaultAcc(acc) {
  const out = {};
  for (const role of ['mmproj', 'mtp']) {
    const c = acc.filter((a) => a.role === role);
    const best = c.find((a) => /(?<!b)f16/i.test(a.path)) || c[0];
    if (best) out[best.k] = true;
  }
  return out;
}
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'model';

export function openAdd(tab = 'hub', extra) {
  if (A) return;
  A = { tab, hub: 'ms', q: '', results: null, step: 'pick', repo: null, quant: '', acc: {}, need: {}, dlId: null, conf: null, ep: null, epUrl: '', epKey: '', scan: null, probe: null, path: '', ...extra };
  const b = document.createElement('div'); b.className = 'sheet-bg';
  const sh = document.createElement('div'); sh.className = 'sheet'; sh.setAttribute('role', 'dialog'); sh.setAttribute('aria-modal', 'true'); sh.setAttribute('aria-label', t('添加模型'));
  root.append(b, sh);
  b.addEventListener('click', () => closeAdd());
  render();
  requestAnimationFrame(() => { b.classList.add('on'); sh.classList.add('on'); });
  if (A.step === 'pick') loadTab();
  if (!S.rec) call('recommend').then((r) => { if (r) { S.rec = r; if (A?.step === 'pick' && A.tab === 'hub' && !A.results) render(); } });
}
H.openAdd = openAdd;
H.closeAdd = () => closeAdd();
export function closeAdd() {
  const b = $('.sheet-bg', root), sh = $('.sheet', root);
  if (!sh || !A) return;
  if (A.step === 'dl' && A.dlId && A.dlState !== 'done' && A.dlState !== 'error') {
    bg.set(A.dlId, { label: A.repo?.label || A.repo?.repo, repo: A.repo, quant: A.quant, acc: { ...A.acc } });
    toast(t('在后台下载，列表里看进度'));
  }
  if (imgRunning(A.img)) toast(t('在后台接着装，引擎那一栏看进度'));
  clearTimeout(imgPoll);
  b.classList.remove('on'); sh.classList.remove('on');
  setTimeout(() => { b.remove(); sh.remove(); }, 380);
  A = null;
}
export function refresh() {
  if (!A || A.step !== 'pick') return;
  // 图像：登记状态变了才重画（别把正在填的目录冲掉）
  if (A.tab === 'image' && A.img && A.img !== 'loading' && A.imgKey !== imgKeyOf()) { A.imgKey = imgKeyOf(); render(); }
}

function loadTab() {
  if (A.tab === 'local' && !A.scan) { A.scan = 'loading'; call('local/scan').then((r) => { if (A) { A.scan = r || { dirs: [], items: [] }; render(); } }); }
  if (A.tab === 'image' && !A.img) loadImg();
  if (A.tab === 'strata' && !A.sinfo) { A.sinfo = 'loading'; call('engines/strata').then((r) => { if (A) { A.sinfo = r || { catalog: [] }; render(); } }); }
  if (A.tab === 'basalt' && !A.binfo) { A.binfo = 'loading'; call('engines/basalt').then((r) => { if (A) { A.binfo = r || { catalog: [] }; render(); } }); }
}

// ═══ 画 ═══
function render() {
  const sh = $('.sheet', root);
  if (!sh || !A) return;
  let head = '', body = '', foot = '';
  const x = `<button type="button" class="x" data-act="closeadd" aria-label="${esc(t('关闭'))}">${I.x}</button>`;
  const back = `<button type="button" class="bk" data-act="addback" aria-label="${esc(t('返回'))}">${I.chevL}</button>`;
  if (A.step === 'pick') {
    head = `<h3>${t('添加模型')}</h3>${x}`;
    const srcs = SRC();
    body = `<div class="srcs" style="--n:${srcs.length}">${srcs.map((s) => `<button type="button" class="src${A.tab === s.k ? ' on' : ''}" data-src="${s.k}"><span class="ico">${s.ico}</span><b>${esc(s.b)}</b><small>${esc(s.s)}</small></button>`).join('')}</div>${tabBody()}`;
    foot = tabFoot();
  } else if (A.step === 'files') {
    const r = A.repo;
    head = `${back}<h3 class="mono sh-repo">${esc(r?.repo || '')}</h3>${x}`;
    if (!r || r === 'loading' || !r.quants) body = `<div class="note">${t('正在读仓库的文件列表…')}</div>`;
    else {
      body = `<div class="lab">${t('选一个量化')}</div>
        <div class="res">${r.quants.map((q) => {
          const need = A.need[q.q];
          const tag = q.rec ? `<span class="badge ok">${t('推荐')}</span>` : need && need.verdict === 'over' ? `<span class="badge warn">${t('放不下 {c} 上下文', { c: ctxL(DEF_L.ctx) })}</span>` : '';
          return `<button type="button" class="qrow${A.quant === q.q ? ' on' : ''}" data-q="${esc(q.q)}"><span class="radio"></span><span class="q">${esc(q.q)} ${tag}<small>${need ? t('连 {c} 上下文约 {n} GB 显存', { c: ctxL(DEF_L.ctx), n: gb(need.total) }) : '&nbsp;'}</small></span><span class="sz">${sizeL(q.bytes ? q.bytes / 1e9 : q.gb)}</span></button>`;
        }).join('')}</div>
        ${r.acc?.length ? `<div class="lab">${t('一起下的配件')}</div>
        <div class="res">${r.acc.map((a) => `<button type="button" class="qrow" data-acc="${esc(a.k)}"><span class="cb${A.acc[a.k] ? ' on' : ''}">${I.check}</span><span class="q">${esc(t(ROLE_NAME[a.role] || a.role))}<small class="mono">${esc(a.path)}</small></span><span class="sz">${sizeL(a.bytes ? a.bytes / 1e9 : a.gb)}</span></button>`).join('')}</div>` : ''}
        ${llamas().length ? '' : `<div class="note warn" style="margin-top:14px">${t('这台电脑还没有 llama.cpp：开始下载时会一起从 GitHub 装上（约 220 MB）。')}</div>`}`;
      const total = dlTotal();
      const dir = S.st.policy?.modelDir;
      foot = `<span class="tx">${t('共 {n}', { n: `<b>${sizeL(total)}</b>` })}${dir ? ` · ${t('存到 {p}', { p: `<span class="mono">${esc(dir)}</span>` })}` : ''}</span><button type="button" class="btn pri" data-act="startdl"${A.quant ? '' : ' disabled'}>${I.download}${t('下载')}</button>`;
    }
  } else if (A.step === 'dl') {
    head = `<h3>${t('正在下载 {name}', { name: esc(A.repo?.label || A.repo?.repo || '') })}</h3>${x}`;
    const it = A.dlItem;
    const files = it?.files || [];
    body = A.dlState === 'error' ? `<div class="note warn">${esc(A.dlErr || t('下载出错了'))}</div>` : '';
    body += files.length ? `<div class="res">${files.map((f, i) => `<div class="dl${f.done ? ' done' : ''}" data-f="${i}"><div class="dl-h"><span class="mono dl-n">${esc(basename(f.path))}</span><span class="dl-v">${f.done ? t('已核对 ✓') : `${((f.gb || 0) * (f.pct || 0)).toFixed(2)} / ${fmtGB(f.gb)} GB`}</span></div><div class="prog"><i style="width:${(f.pct || 0) * 100}%"></i></div></div>`).join('')}</div>`
      : `<div class="dl"><div class="dl-h"><span>${t('准备中…')}</span><span class="dl-v">${Math.round((A.dlPct || 0) * 100)}%</span></div><div class="prog"><i style="width:${(A.dlPct || 0) * 100}%"></i></div></div>`;
    body += `<div class="note" style="margin-top:14px">${t('关掉这个窗口也会接着下，列表里那一行显示进度；bridge 重启了也会断点续传。下完逐个核对字节数和 sha256。')}</div>`;
    foot = `<span class="tx" data-v="dlfoot">${dlFoot()}</span>${A.dlState === 'error' ? `<button type="button" class="btn" data-act="startdl">${t('重试')}</button>` : `<button type="button" class="btn ghost" data-act="canceldl">${t('取消下载')}</button><button type="button" class="btn" data-act="closeadd">${t('在后台下载')}</button>`}`;
  } else if (A.step === 'conf' || A.step === 'lconf') {
    const c = A.conf;
    const g = c.info || {};
    head = `${A.step === 'lconf' ? back : ''}<h3>${esc(c.label || t('新模型'))}</h3>${x}`;
    body = `${A.step === 'conf' ? `<div class="okline">${I.okc}${t('下好了，大小和 sha256 都对')}</div>` : ''}
      <div class="lab">${t('认出来的（读 GGUF 头）')}</div>
      <div class="detect">
        <div>${t('架构')}</div><div>${esc([g.arch, g.params].filter(Boolean).join(' · ') || '—')}${g.quant ? ` · ${esc(g.quant)}` : ''}</div>
        <div>${t('训练上下文')}</div><div>${g.ctxTrain ? ctxL(g.ctxTrain) : '—'}</div>
        <div>${t('聊天模板')}</div><div>${g.hasTemplate || g.chatTemplate ? t('GGUF 里带着；加完会和官方的对一遍') : t('GGUF 里没带：用引擎内置的')}</div>
        <div>${t('识图')}</div><div class="y">${c.launch.vision ? `${I.okc}${t('有')}` : t('没有识图模块')}</div>
        <div>${t('投机解码')}</div><div class="y">${c.launch.spec === 'mtp' ? `${I.okc}${t('有 MTP 头')}` : c.launch.spec === 'dflash' ? `${I.okc}${t('有 DFlash 草稿')}` : t('没有')}</div>
        <div>${t('引擎')}</div><div>llama.cpp ${esc(curLlama()?.version || '')}</div>
      </div>
      <div class="lab">${t('名字')}</div>
      <div class="names"><input class="inp" data-cf="label" value="${esc(c.label)}" aria-label="${esc(t('显示名'))}" placeholder="${esc(t('显示名'))}"><input class="inp mono" data-cf="id" value="${esc(c.id)}" aria-label="${esc(t('对外的名字'))}" placeholder="${esc(t('对外的名字'))}" spellcheck="false"></div>
      <div class="lab">${t('启动参数')}</div>
      <div class="card inset">
        <div class="field"><span class="k">${t('上下文')}</span><div class="v">${seg('cctx', ctxChoices(g.ctxTrain, c.launch.ctx).map((v) => ({ v, l: ctxL(v) })), c.launch.ctx)}</div></div>
        <div class="field"><span class="k">${t('KV 缓存')}</span><div class="v">${seg('ckv', [{ v: 'q8_0', l: 'q8' }, { v: 'q8q4', l: 'K8 · V4' }, { v: 'q4_0', l: 'q4' }], c.launch.kv)}</div></div>
        ${A.step === 'conf' ? '<div class="est" data-est></div>' : ''}
      </div>
      <p class="sec-foot">${t('第一次加载时插件会按实测显存再调一次上下文。')}</p>
      <div class="lab">${t('给谁用')}</div>
      <div class="dests">${AG.map((a) => { const on = c.agents.includes(a); return `<button type="button" class="dest${on ? ' on' : ''}" data-cd="${a}" role="checkbox" aria-checked="${on}"><span class="cb${on ? ' on' : ''}">${I.check}</span><span class="ag" style="--s:18px">${agImg(a)}</span><span class="dn">${agName(a)}</span></button>`; }).join('')}</div>
      <p class="sec-foot">${t('先不选也行，之后在列表里勾。')}</p>`;
    const cur = S.st.current;
    const busy = cur && cur.phase === 'on' ? model(cur.id) : null;
    foot = `<span class="tx">${busy ? t('试加载会先卸载在跑的 {name}', { name: esc(busy.label) }) : ''}</span><button type="button" class="btn" data-act="saveadd">${t('保存')}</button><button type="button" class="btn pri" data-act="saveaddload">${t('保存并加载试试')}</button>`;
  } else if (A.step === 'bconf') {
    const bc = A.bconf;
    const inf = bc.info || {};
    const hasEng = basalts().length > 0;
    const ms = bc.models || [];
    const targetOpts = `<option value="">${esc(t('新建为独立模型'))}</option>` + ms.map((m) => `<option value="${esc(m.id)}"${bc.modelId === m.id ? ' selected' : ''}>${esc(t('挂到「{name}」下作为新部署', { name: m.label }))}</option>`).join('');
    head = `${back}<h3>${esc(bc.label || basename(bc.path))}</h3>${x}`;
    body = `${inf.truncated ? `<div class="note warn">${t('警告：文件不完整（{a} / {b} GB），可能还没下完。', { a: (inf.sizeBytes / 1e9).toFixed(2), b: (inf.expectedBytes / 1e9).toFixed(2) })}</div>` : ''}
      <div class="lab">${t('认出来的（读 .basalt v2 文件头）')}</div>
      <div class="detect">
        <div>${t('家族 / 架构')}</div><div>${esc([inf.family || inf.arch, inf.build].filter(Boolean).join(' · ') || '—')}</div>
        <div>${t('大小')}</div><div>${sizeL((inf.sizeBytes || 0) / 1e9)}</div>
        <div>${t('上下文上限')}</div><div>${inf.ctxMax >= 1048576 ? '1M' : ctxL(inf.ctxMax || 262144)}</div>
        <div>${t('内置识图')}</div><div class="y">${inf.hasVision ? `${I.okc}${t('有（--vision dynamic）')}` : t('没有')}</div>
        <div>${t('内置草稿头')}</div><div class="y">${inf.hasDflash2 && inf.hasMtp ? `${I.okc}DFlash 2 + MTP` : inf.hasDflash2 ? `${I.okc}DFlash 2` : inf.hasMtp ? `${I.okc}MTP` : t('包默认')}</div>
        <div>${t('引擎')}</div><div>${hasEng ? `Basalt ${esc(curBasalt()?.version || '')}` : `<span class="warn-t">${t('还没装 Basalt')}</span>`}</div>
      </div>
      <div class="lab">${t('登记方式')}</div>
      <div class="srch"><select class="inp" data-in="btarget" aria-label="${esc(t('归属模型'))}" style="width:100%">${targetOpts}</select></div>
      ${bc.modelId ? `<p class="sec-foot">${t('作为该模型的一份新部署挂进去，原来的 llama.cpp / Strata 部署保留不动，随时切换。')}</p>` : `
      <div class="lab">${t('名字')}</div>
      <div class="names"><input class="inp" data-bcf="label" value="${esc(bc.label)}" aria-label="${esc(t('显示名'))}" placeholder="${esc(t('显示名'))}"><input class="inp mono" data-bcf="id" value="${esc(bc.id)}" aria-label="${esc(t('对外的名字'))}" placeholder="${esc(t('对外的名字'))}" spellcheck="false"></div>`}
      ${hasEng ? '' : `<div class="note warn" style="margin-top:12px">${t('请先在首页「引擎 › Basalt」里装好 Basalt 再登记。')}</div>`}`;
    foot = `<span class="tx"></span><button type="button" class="btn" data-act="savebasalt"${!hasEng || inf.truncated ? ' disabled' : ''}>${t('保存')}</button><button type="button" class="btn pri" data-act="savebasaltuse"${!hasEng || inf.truncated ? ' disabled' : ''}>${bc.modelId ? t('保存并改用这份') : t('保存并加载试试')}</button>`;
  } else if (A.step === 'epsel') {
    head = `${back}<h3 class="mono sh-repo">${esc(A.epUrl)}</h3>${x}`;
    const one = A.ep.models.length === 1;
    const sum1 = epSummary(A.ep.engine, one ? A.ep.models[0] : null);
    body = `${sum1 ? `<div class="okline">${I.okc}${esc(sum1)}</div>` : ''}<div class="lab">${t('这个服务上的模型：勾上要登记的，名字可以改')}</div>
      <div class="res">${A.ep.models.map((m, i) => { const sp = one ? '' : epSpec(m); return `<div class="qrow ep-m"><button type="button" class="cb${m.on ? ' on' : ''}" data-epm="${i}" role="checkbox" aria-checked="${!!m.on}" aria-label="${esc(m.remote)}">${I.check}</button><span class="q"><input class="inp" data-epl="${i}" value="${esc(m.label)}" aria-label="${esc(t('显示名'))}"><small class="mono">${esc(m.remote)}</small>${sp ? `<small>${esc(sp)}</small>` : ''}</span></div>`; }).join('')}</div>
      ${A.ep.models.some((m) => m.template) ? `<div class="note" style="margin-top:12px">${t('思考写法按型号名猜的；猜错了登记后在模型详情里改。')}</div>` : ''}
      <div class="note" style="margin-top:12px">${t('只登记地址，插件不管它的进程：探活、列模型、转发请求。不占显卡槽，和本机加载的模型能同时用。')}</div>`;
    foot = `<span class="tx"></span><button type="button" class="btn pri" data-act="epadd"${A.ep.models.some((m) => m.on) ? '' : ' disabled'}>${t('登记')}</button>`;
  }
  sh.innerHTML = `<div class="sh-head">${head}</div><div class="sh-body">${body}</div>${foot ? `<div class="sh-foot">${foot}</div>` : ''}`;
  placeThumbs(sh, false);
  if (A.step === 'conf') confEst();
  const lg = $('[data-v="imglog"]', sh); if (lg) lg.scrollTop = lg.scrollHeight;
}

function tabBody() {
  if (A.tab === 'hub') {
    const res = A.results;
    const rec = S.rec ? [S.rec.default, ...(S.rec.more || [])].filter(Boolean).slice(0, 4) : [];
    const chips = rec.length ? rec.map((r) => `<button type="button" class="chip" data-chip="${esc(r.repos?.[A.hub] || r.repo)}">${esc(r.label || r.repo)}</button>`).join('') : ['Qwen3.8 GGUF', 'gpt-oss GGUF', 'DeepSeek GGUF'].map((q) => `<button type="button" class="chip" data-chip="${esc(q)}">${esc(q)}</button>`).join('');
    const tokSet = !!S.st.policy?.hfTokenSet;
    const tok = A.hub === 'hf' ? `<div class="srch hftok"><span class="hftok-l">${t('受限仓库要填令牌')}</span><input class="inp mono" type="password" data-in="hftok" autocomplete="off" spellcheck="false" placeholder="${esc(tokSet ? t('已填（••••••••），重填会替换') : 'hf_…')}" value="${esc(A.hfTok || '')}" aria-label="${esc(t('Hugging Face 令牌'))}"><button type="button" class="btn" data-act="savehftok"${A.hfTok ? '' : ' disabled'}>${t('保存')}</button>${tokSet ? `<button type="button" class="btn ghost" data-act="clearhftok">${t('清掉')}</button>` : ''}</div>` : '';
    return `<div class="srch"><input class="inp" data-in="q" placeholder="${esc(t('搜仓库，或贴仓库名（例如 Qwen3.8 GGUF）'))}" value="${esc(A.q)}" aria-label="${esc(t('搜索仓库'))}">${seg('hub', [{ v: 'ms', l: 'ModelScope' }, { v: 'hf', l: 'Hugging Face' }], A.hub)}<button type="button" class="btn" data-act="search">${I.search}${t('搜')}</button></div>${tok}
      ${!res ? `<div class="chips">${chips}</div>
      <div class="note">${A.hub === 'ms' ? t('ModelScope 在国内直连通常最快，主流 GGUF 仓库都有镜像，优先用它。') : t('Hugging Face 在国内可能要走代理；受限仓库要先在网页上同意条款。')}${rec.length ? ' ' + t('上面几个是按这台电脑挑的推荐。') : ''}</div>`
      : res === 'loading' ? `<div class="note">${t('正在搜…')}</div>`
        : !res.length ? `<div class="note">${t('没搜到。换个关键词，或者直接贴「作者/仓库名」。')}</div>`
          : `<div class="res">${res.map((r) => `<button type="button" class="res-row" data-repo="${esc(r.repo)}"><span class="${LOGOS[logoKey({ label: r.repo })] ? 'logo' : 'logo mono'} sm">${LOGOS[logoKey({ label: r.repo })] || I.cube}</span><span class="res-tx"><span class="res-n mono">${esc(r.repo)}</span><span class="res-s${r.warn ? ' warn' : ''}">${esc(r.warn || r.note || '')}</span></span>${r.official ? `<span class="badge ok">${t('官方')}</span>` : ''}${r.added ? `<span class="badge">${t('已添加')}</span>` : ''}${chev}</button>`).join('')}</div>`}`;
  }
  if (A.tab === 'local') {
    const sc = A.scan;
    if (!sc || sc === 'loading') return `<div class="note">${t('正在扫描…')}</div>`;
    const fresh = (sc.items || []).filter((x) => !x.registered);
    const reg = (sc.items || []).filter((x) => x.registered);
    return `<div class="lab">${t('扫过的目录')}</div>
      <div class="res">${(sc.dirs || []).map((d) => `<div class="res-row static"><span class="logo sm mono">${I.folder}</span><span class="res-tx"><span class="res-n mono">${esc(d)}</span></span><button type="button" class="tbtn" data-act="rmdir" data-dir="${esc(d)}" aria-label="${esc(t('不再扫这个目录'))}">${I.x}</button></div>`).join('') || `<div class="res-row static"><span class="res-tx"><span class="res-s">${t('还没有目录')}</span></span></div>`}</div>
      ${fresh.length ? `<div class="lab">${t('没登记的模型')}</div><div class="res">${fresh.map((f) => `<div class="res-row static"><span class="logo sm mono">${I.cube}</span><span class="res-tx"><span class="res-n mono" title="${esc(f.path)}">${esc(basename(f.path))}</span><span class="res-s">${esc([f.arch, f.gb ? sizeL(f.gb) : ''].filter(Boolean).join(' · '))}</span></span><button type="button" class="btn sm" data-act="probe" data-path="${esc(f.path)}">${t('登记')}</button></div>`).join('')}</div>`
      : `<div class="note" style="margin-top:10px">${reg.length ? t('没找到没登记的模型（{n} 个都已登记）。识图模块、草稿模型这类配件会挂在对应模型下面，不单独列。', { n: reg.length }) : t('这些目录里没有 .gguf 或 .basalt 文件。')}</div>`}
      <div class="lab">${t('或者贴一个 .gguf / .basalt 的路径')}</div>
      <div class="srch"><input class="inp mono" data-in="path" placeholder="E:\\LLM\\models\\xxx.basalt" value="${esc(A.path)}" spellcheck="false" aria-label="${esc(t('文件路径'))}"><button type="button" class="btn" data-act="probepath"${A.path ? '' : ' disabled'}>${t('识别')}</button></div>
      ${A.probeErr ? `<div class="note warn">${esc(A.probeErr)}</div>` : ''}
      ${A.addDir ? `<div class="lab">${t('加一个要扫的目录')}</div><div class="srch"><input class="inp mono" data-in="newdir" placeholder="D:\\Models" value="${esc(A.newDir || '')}" spellcheck="false" aria-label="${esc(t('目录'))}"><button type="button" class="btn" data-act="adddirok"${A.newDir ? '' : ' disabled'}>${t('加上')}</button></div>` : ''}`;
  }
  if (A.tab === 'strata') {
    // Strata 自己的清单：有这个模型的，装好挂到它下面成为一份新部署；没有的新建一个
    const si = A.sinfo;
    if (!si || si === 'loading') return `<div class="note">${t('正在读 Strata 的清单…')}</div>`;
    return `<div class="lab">${t('Strata 能跑的模型')}</div><div class="res cats">${catalogHTML(si, { sheet: true })}</div>
      <div class="note" style="margin-top:10px">${t('不在这张清单里的模型 Strata 不认，用「下载」或「本机文件」加给 llama.cpp。已经有的模型想换成 Strata 跑，到它的详情页「部署」里点「用 Strata 试一下」。')}</div>`;
  }
  if (A.tab === 'basalt') {
    const bi = A.binfo;
    if (!bi || bi === 'loading') return `<div class="note">${t('正在读 Basalt 的清单…')}</div>`;
    return `${bi.hw && !bi.hw.ok ? `<div class="note warn" style="margin-bottom:10px">${esc(t(bi.hw.reason || '当前硬件不支持 Basalt'))}</div>` : ''}
      <div class="lab">${t('Basalt 官方 .basalt 包（jesdga / Hugging Face）')}</div><div class="res cats">${basaltCatalogHTML(bi, { sheet: true })}</div>
      <div class="note" style="margin-top:10px">${t('仅支持 NVIDIA Blackwell（RTX 50 系 sm_120）+ CUDA 13 + Python 3.12+。社区打包的 .basalt（如 Heretic 无审查版）请在「本机文件」里识别登记。')}</div>`;
  }
  if (A.tab === 'image') return imgBody();
  const presets = [['Ollama', 'http://127.0.0.1:11434/v1'], ['LM Studio', 'http://127.0.0.1:1234/v1'], ['vLLM', 'http://127.0.0.1:8000/v1'], ['SGLang', 'http://127.0.0.1:30000/v1']];
  return `<div class="lab">${t('服务地址（OpenAI 兼容）')}</div>
    <div class="srch"><input class="inp mono" data-in="ep" placeholder="http://127.0.0.1:11434/v1" value="${esc(A.epUrl)}" spellcheck="false" aria-label="${esc(t('服务地址'))}"><button type="button" class="btn" data-act="probeep"${A.epUrl ? '' : ' disabled'}>${t('探一下')}</button></div>
    <div class="srch"><input class="inp mono" data-in="epkey" placeholder="${esc(t('Key（没有就空着）'))}" value="${esc(A.epKey)}" spellcheck="false" aria-label="Key"></div>
    <div class="chips">${presets.map(([l, u]) => `<button type="button" class="chip" data-ep="${u}">${esc(l)}</button>`).join('')}</div>
    ${A.ep === 'loading' ? `<div class="note">${t('正在探 /v1/models…')}</div>` : A.ep && !A.ep.ok ? `<div class="note warn">${esc(A.ep.note || t('连不上'))}</div>` : `<div class="note">${t('已经在跑的推理服务（Ollama、LM Studio、vLLM，或局域网里另一台有显卡的电脑）：只登记地址，插件不管它的进程，只探活、列模型、转发请求。')}</div>`}`;
}
// ═══ 图像模型 ═══
// GET image/install 的回包（字段见回报）：{ state, pct, note, logTail, error, platform, home, found, python?, catalog?, manual? }
const IMG_DEF = { label: 'Qwen Image 2.1', gb: 31 };
const imgReg = () => (S.st.models || []).find(isImage) || null;
// 后端任务状态：run（装着）/ done / error / cancelled / idle；running 也认
const imgRunning = (x) => !!x && (x.state === 'run' || x.state === 'running');
const pyOk = (p) => p && (p.ok === true || p.ok === 'ok' || p.ok === 'warn');
const pyVer = (p) => p?.version || String(p?.value || '').match(/\d+\.\d+(\.\d+)?/)?.[0] || '';
const tailLines = (lt) => (Array.isArray(lt) ? lt : String(lt || '').split(/\r?\n/)).filter((l) => l.trim()).slice(-8);
async function loadImg() {
  A.img = 'loading';
  const r = await call('image/install');
  if (!A) return;
  A.img = r || { state: 'idle' };
  if (r && A.imgHome == null) A.imgHome = r.home || '';
  S.imgInstall = r;
  A.imgKey = imgKeyOf();
  if (A.tab === 'image' && A.step === 'pick') render();
  if (imgRunning(r)) pollImg();
}
const imgKeyOf = () => (imgReg()?.id || '') + '|' + (imgReg()?.state || '');
let imgPoll = 0;
async function pollImg() {
  clearTimeout(imgPoll);
  if (!A || A.tab !== 'image' || !imgRunning(A.img)) return;
  imgPoll = setTimeout(async () => {
    const r = await call('image/install');
    if (r && A && A.tab === 'image') onImageInstall(r, true);
    pollImg();
  }, 1500);
}
function imgSpecs(c) {
  const bits = [sizeL(c.gb || IMG_DEF.gb)];
  if (c.vramGB) bits.push(t('显存 {n} GB 起', { n: c.vramGB }));
  if (c.ramGB) bits.push(t('内存 {n} GB', { n: c.ramGB }));
  return bits.join(' · ');
}
function imgBody() {
  const x = A.img;
  if (!x || x === 'loading') return `<div class="note">${t('正在看这台电脑上有没有装好…')}</div>`;
  const c = { ...IMG_DEF, ...(x.catalog || {}) };
  const reg = imgReg();
  const run = imgRunning(x);
  const win = !x.platform || x.platform === 'win32';
  let act = '';
  if (reg) act = `<span class="badge">${t('已添加')}</span>`;
  else if (run) act = `<span class="badge">${t('正在装 {n}%', { n: Math.round((x.pct || 0) * 100) })}</span>`;
  else if (x.found) act = `<button type="button" class="btn sm pri" data-act="imgreg">${t('登记')}</button>`;
  else if (win) act = `<button type="button" class="btn sm pri" data-act="imginstall"${A.imgHome ? '' : ' disabled'}>${x.state === 'error' ? t('接着装') : t('安装')}</button>`;
  const prog = run || x.state === 'error' || (x.state === 'done' && A.imgWatched);
  const lines = tailLines(x.logTail);
  let out = `<div class="lab">${t('给 Media Studio 出图的本机模型')}</div>
    <div class="res">
      <div class="res-row static"><span class="${logoCls({ label: c.label })} sm">${logoOf({ label: c.label })}</span><span class="res-tx"><span class="res-n">${esc(c.label)}</span><span class="res-s">${esc(imgSpecs(c))}</span></span>${act}</div>
      ${prog ? `<div class="dl img-dl${x.state === 'done' ? ' done' : ''}" data-v="imgdl">${imgProgHTML(x, lines)}</div>` : ''}
    </div>`;
  if (reg && !(prog && x.state === 'done')) out += `<div class="note" style="margin-top:12px">${t('已经登记了：在列表里那一行改参数。移除后能在这里重新登记。')}</div>`;
  else if (x.found && !run) out += `<div class="note" style="margin-top:12px">${t('在 {p} 找到装好的一份，登记就能用。', { p: `<span class="mono">${esc(typeof x.found === 'string' ? x.found : x.home || '')}</span>` })}</div>`;
  else if (win && !run && x.state !== 'done') {
    out += `<div class="lab">${t('装到')}</div>
      <div class="srch"><input class="inp mono" data-in="imghome" value="${esc(A.imgHome || '')}" spellcheck="false" aria-label="${esc(t('安装目录'))}"></div>
      ${x.python && !pyOk(x.python) ? `<div class="note warn">${esc(x.python.fix || t('要先装 Python 3.11 以上'))}</div>` : ''}
      <div class="note">${t('建一个独立的 Python 环境，再下载约 {n} GB 权重，要一阵子。关掉这个窗口也会接着装；断了点「接着装」从断处续上。', { n: Math.round(c.gb || IMG_DEF.gb) })}${pyOk(x.python) && pyVer(x.python) ? ` ${t('Python {v} 可以用。', { v: esc(pyVer(x.python)) })}` : ''}</div>`;
  } else if (!win && !reg && !x.found) {
    out += `<div class="lab">${t('这台不是 Windows：照着做')}</div><pre class="howto mono">${esc(x.manual || manualSteps(A.imgHome || x.home || '~/qwen-image-2.1'))}</pre>
      <div class="note" style="margin-top:10px">${t('装完回到这里，会认出来，点「登记」。')}</div>`;
  }
  out += `<p class="sec-foot">${t('只给 Media Studio 用，不进各个 agent 的型号菜单。和文本模型共用显卡：同一时间跑一个，按需切换。')}</p>`;
  return out;
}
function manualSteps(home) {
  return [`python3 -m venv ${home}/venv`, `${home}/venv/bin/pip install -r requirements.txt`, `${home}/venv/bin/python download-model.py --home ${home}`].join('\n');
}
function imgProgHTML(x, lines) {
  const head = x.state === 'error' ? `<span class="crit-t">${esc(x.error || t('没装上'))}</span>` : x.state === 'done' ? t('装好了，已经登记') : esc(x.note || t('准备中…'));
  return `<div class="dl-h"><span class="dl-n">${head}</span><span class="dl-v">${x.state === 'done' ? '✓' : `${Math.round((x.pct || 0) * 100)}%`}</span></div>
    <div class="prog"><i style="width:${(x.state === 'done' ? 1 : x.pct || 0) * 100}%"></i></div>
    ${lines.length ? `<pre class="logtail mono" data-v="imglog">${esc(lines.join('\n'))}</pre>` : ''}`;
}
// install-image 事件（也被轮询调）：{ state, pct, note, logTail, error }
export function onImageInstall(p, polled) {
  if (!p) return;
  if (!A || A.tab !== 'image' || A.step !== 'pick') {
    if (!polled && p.state === 'done') toast(t('Qwen Image 2.1 装好了，已经登记'));
    if (!polled && p.state === 'error') toast(t('Qwen Image 2.1 没装上：{e}', { e: p.error || p.note || '' }), null, true);
    return;
  }
  const was = A.img && typeof A.img === 'object' ? A.img : {};
  A.img = { ...was, ...p };
  const sh = $('.sheet', root);
  const box = sh && $('[data-v="imgdl"]', sh);
  // 同一种状态只换进度和日志，不整块重画（输入框、滚动位置不动）
  if (box && imgRunning(p) && imgRunning(was)) {
    box.innerHTML = imgProgHTML(A.img, tailLines(A.img.logTail));
    const lg = $('[data-v="imglog"]', box); if (lg) lg.scrollTop = lg.scrollHeight;   // 最新的一行贴底
    const b = $('.badge', $('.res-row', sh)); if (b) b.textContent = t('正在装 {n}%', { n: Math.round((p.pct || 0) * 100) });
    return;
  }
  render();
  if (p.state === 'done' && !polled) toast(t('Qwen Image 2.1 装好了，已经登记'));
}
async function imgInstall(btn) {
  btn.classList.add('busy'); btn.disabled = true;
  const r = await call('image/install', { home: (A.imgHome || '').trim() });
  if (!A) return;
  btn.classList.remove('busy'); btn.disabled = false;
  if (!r) return;
  A.imgWatched = true;
  A.img = { ...(A.img || {}), state: 'run', pct: 0, note: t('正在准备…'), error: '', logTail: [] };
  S.imgInstall = A.img;
  render();
  pollImg();
}
async function imgRegister(btn) {
  btn.classList.add('busy'); btn.disabled = true;
  // found = 后端找到的、已装好的目录（home 只是建议的安装目录，两者可能不同）
  const f = A.img?.found;
  const r = await call('image/register', { home: typeof f === 'string' ? f : A.img?.home });
  if (!A) return;
  btn.classList.remove('busy'); btn.disabled = false;
  if (!r?.model) return;
  if (!model(r.model.id)) S.st.models.push(r.model);
  closeAdd();
  H.refresh();
  setTimeout(() => H.flashRow(r.model.id), 200);
  toast(t('已添加 {name} → Media Studio', { name: r.model.label }));
}

function tabFoot() {
  if (A.tab === 'image') {
    const x = A.img;
    if (imgRunning(x)) return `<span class="tx">${t('关掉这个窗口也会接着装；bridge 重启了也能接着看。')}</span><button type="button" class="btn ghost" data-act="imgcancel">${t('取消安装')}</button>`;
    if (x?.state === 'done' && imgReg()) return `<span class="tx"></span><button type="button" class="btn pri" data-act="imgopen">${t('去看看')}</button>`;
    return '';
  }
  if (A.tab === 'hub') return `<span class="tx">${S.st.policy?.modelDir ? t('下载的模型存到 {p}，在「运行方式」里能改', { p: `<span class="mono">${esc(S.st.policy.modelDir)}</span>` }) : t('下载的模型存到自动挑的盘上，在「运行方式」里能改')}</span>`;
  if (A.tab === 'local') return `<span class="tx">${t('每次打开这里都会重新扫一遍')}</span><button type="button" class="btn sm" data-act="adddir">${I.folder}${t('加目录')}</button>`;
  return '';
}
function dlTotal() {
  const r = A.repo;
  if (!r?.quants) return 0;
  const g = (x) => (x?.bytes ? x.bytes / 1e9 : x?.gb || 0);
  return g(r.quants.find((q) => q.q === A.quant)) + sum((r.acc || []).filter((a) => A.acc[a.k]).map(g));
}
function dlFoot() {
  if (!A?.dlItem && !A?.dlBps) return t('正在连…');
  const bps = A.dlBps || A.dlItem?.bps || 0;
  const files = A.dlItem?.files || [];
  const total = sum(files.map((f) => f.gb)) || dlTotal();
  const done = files.length ? sum(files.map((f) => (f.gb || 0) * (f.pct || 0))) : total * (A.dlPct || 0);
  const left = bps ? ((total - done) * 1073741824) / bps : 0;
  return `${bps ? `<b>${(bps / 1048576).toFixed(0)} MB/s</b> · ` : ''}${bps ? t('还剩 {t}', { t: dur(left) }) : t('等速度稳下来…')}`;
}

// ═══ 下载 ═══
let dlPoll = 0;
async function pollDl() {
  clearTimeout(dlPoll);
  if (!A || A.step !== 'dl' || !A.dlId) return;
  const r = await call('downloads');
  if (!A || A.step !== 'dl') return;
  const it = (r?.items || []).find((x) => x.id === A.dlId);
  if (it) { A.dlItem = it; A.dlPct = it.pct; A.dlBps = it.bps; if (it.state && it.state !== A.dlState) setDlState(it.state, it.error); else paintDl(); }
  if (A && A.step === 'dl' && A.dlState !== 'done' && A.dlState !== 'error') dlPoll = setTimeout(pollDl, 1000);
}
function paintDl() {
  const sh = $('.sheet', root);
  if (!sh || A?.step !== 'dl') return;
  const files = A.dlItem?.files || [];
  if (files.length && $$('[data-f]', sh).length !== files.length) { render(); return; }
  files.forEach((f, i) => {
    const row = $(`[data-f="${i}"]`, sh);
    if (!row) return;
    $('i', row).style.width = (f.pct || 0) * 100 + '%';
    $('.dl-v', row).textContent = f.done ? t('已核对 ✓') : `${((f.gb || 0) * (f.pct || 0)).toFixed(2)} / ${fmtGB(f.gb)} GB`;
    row.classList.toggle('done', !!f.done);
  });
  const ft = $('[data-v="dlfoot"]', sh);
  if (ft) ft.innerHTML = dlFoot();
}
async function setDlState(state, err) {
  A.dlState = state;
  if (state === 'error') { A.dlErr = err || t('下载出错了'); render(); return; }
  if (state !== 'done') { paintDl(); return; }
  await toConf(A.dlId, A.dlItem);
}
// 下完 → 识别 → 起名、参数、去向
async function toConf(id, item) {
  if (!item) item = ((await call('downloads'))?.items || []).find((x) => x.id === id);
  if (!A) return;
  if (item) A.dlItem = item;
  const main = item?.files?.find((f) => f.role === 'model') || item?.files?.[0];
  const info = item?.detect || (main?.dest ? await call('local/probe', { path: main.dest }) : null) || {};
  if (!A) return;
  const pend0 = item?.modelId ? model(item.modelId) : null;
  // 名字：插件登记待确认记录时起的（仓库 + 量化）优先，仓库名、GGUF 里的名字兜底
  const label = pend0?.label || item?.label || A.repo?.label || info.name || basename(A.repo?.repo || item?.repo || '');
  const ctxTrain = info.ctxTrain || 262144;
  const roles = new Set((item?.files || []).map((f) => f.role));
  const pend = item?.modelId ? model(item.modelId) : null;
  A.conf = {
    info, label, id: slug(item?.modelId || label), touched: false,
    launch: pend?.launch ? { ...pend.launch } : { ctx: Math.min(32768, ctxTrain), kv: 'q8_0', vision: roles.has('mmproj'), spec: roles.has('draft') || roles.has('mtp') ? 'mtp' : 'off', parallel: 1, ngl: 999, extra: '' },
    agents: [],
  };
  A.dlId = id;
  A.step = 'conf';
  render();
}
// 下好了还没确认的模型（列表里「下好了，待确认」那行）：找到它的下载，直接到起名、参数、去向那一步
export function openPending(m) {
  const d = (S.st.downloads || []).find((x) => x.modelId === m.id && x.state === 'done');
  if (!d) { H.openModel(m.id); return; }
  openAdd('hub', { step: 'dl', hub: d.hub === 'hf' ? 'hf' : 'ms', repo: { repo: d.repo, label: d.label || m.label }, quant: d.quant || '', dlId: d.id, dlState: 'done', dlItem: d });
  toConf(d.id, d);
}

// download 事件：{ id, pct, bps, state }
export function onDownload(d) {
  if (A && A.step === 'dl' && A.dlId === d.id) {
    A.dlPct = d.pct; A.dlBps = d.bps;
    if (d.state && d.state !== A.dlState) setDlState(d.state, d.error);
    else paintDl();
    return;
  }
  const b = bg.get(d.id);
  if (b && d.state === 'done') {
    bg.delete(d.id);
    toast(t('{name} 下好了', { name: b.label || '' }), { label: t('去设置'), fn: () => { openAdd('hub', { step: 'dl', repo: b.repo, quant: b.quant, acc: b.acc, dlId: d.id, dlState: 'done' }); call('downloads').then((r) => { if (A) toConf(d.id, (r?.items || []).find((x) => x.id === d.id)); }); } });
  } else if (b && d.state === 'error') {
    bg.delete(d.id);
    toast(t('{name} 没下完：{e}', { name: b.label || '', e: d.error || t('下载出错了') }), null, true);
  }
}
async function startDl(btn) {
  btn.classList.add('busy'); btn.disabled = true;
  if (!llamas().length && !(S.install && S.install.state !== 'error')) call('engines/llamacpp/install', {});
  // 配件传选中那一份的 k（mmproj:F16 这类）；没选传 false
  const r = await call('downloads/start', { hub: A.hub, repo: A.repo.repo, quant: A.quant, acc: { mmproj: accOf('mmproj')?.k || false, mtp: accOf('mtp')?.k || false } });
  if (!A) return;
  btn.classList.remove('busy'); btn.disabled = false;
  if (!r?.id) return;
  Object.assign(A, { dlId: r.id, step: 'dl', dlState: 'running', dlItem: null, dlPct: 0, dlErr: '' });
  render();
  pollDl();
}
// 每个量化连默认参数要多少显存：一个个问 estimate
async function needs() {
  const r = A.repo;
  await Promise.all(r.quants.map(async (q) => {
    const e = await call(`estimate?hub=${A.hub}&repo=${encodeURIComponent(r.repo)}&quant=${encodeURIComponent(q.q)}&launch=${encodeURIComponent(JSON.stringify(DEF_L))}`);
    if (A && A.repo === r && e) A.need[q.q] = e;
  }));
  if (A?.step === 'files') render();
}
let confSeq = 0;
async function confEst() {
  const c = A.conf;
  const box = $('.sheet [data-est]', root);
  if (!box || !A.repo?.repo) return;
  const my = ++confSeq;
  // 下好了的：按本机文件估（准）；没有登记记录时才按远端仓库估
  const pend = A.dlItem?.modelId ? model(A.dlItem.modelId) : null;
  const r = pend ? await call(`estimate?id=${encodeURIComponent(pend.id)}&launch=${encodeURIComponent(JSON.stringify(c.launch))}`)
    : await call(`estimate?hub=${A.hub}&repo=${encodeURIComponent(A.repo.repo)}&quant=${encodeURIComponent(A.quant)}&launch=${encodeURIComponent(JSON.stringify(c.launch))}`);
  if (my === confSeq && r && A?.conf === c) paintEst(box, r, c.launch);
}
async function saveAdd(load, btn) {
  const c = A.conf;
  const label = c.label.trim() || t('新模型');
  const id = slug(c.id.trim() || label);
  const own = A.step === 'conf' && A.dlItem?.modelId === id;   // 下载时插件已经占了这个 id（列表里那行下载中的）
  if (model(id) && !own) { toast(t('已经有叫 {id} 的模型了，换个名字', { id })); return; }
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) { toast(t('对外的名字只能用小写字母、数字、点、横线和下划线')); return; }
  btn.classList.add('busy'); btn.disabled = true;
  let r;
  // 启动参数：用户动过才传（传了就算手动调过，插件不再自动调）
  if (A.step === 'conf') r = await call('downloads/finish', { id: A.dlId, label, modelId: id, ...(c.touched ? { launch: c.launch } : {}), agents: c.agents, load });
  else {
    const info = c.info || {};
    // 插件识别时给的登记草稿（采样、思考写法、GGUF 头信息都在里面）+ 这里填的名字、参数、去向
    const base = info.record || { kind: 'llamacpp', files: info.files || { model: c.path } };
    const record = { ...base, id, label, engine: base.engine || S.st.currentEngine || curLlama()?.id, files: info.files || base.files || { model: c.path }, launch: { ...(base.launch || {}), ...c.launch }, agents: c.agents, userTuned: !!c.touched };
    r = await call('models/add', { record });
    if (r?.model && load) call('load', { id: r.model.id });
  }
  if (!A) return;
  btn.classList.remove('busy'); btn.disabled = false;
  if (!r?.model) return;
  // 下载完确认的那条本来就在列表里（待确认），换成新的；新登记的追加
  const i = S.st.models.findIndex((x) => x.id === r.model.id);
  if (i >= 0) S.st.models[i] = r.model; else S.st.models.push(r.model);
  closeAdd();
  H.refresh();
  setTimeout(() => H.flashRow(r.model.id), 200);
  toast(c.agents.length ? t('已添加 {name} → {list}', { name: r.model.label, list: agList(c.agents) }) : t('已添加 {name}（还没给任何 agent）', { name: r.model.label }));
}
async function saveBasalt(useNow, btn) {
  const bc = A?.bconf;
  if (!bc) return;
  const attach = !!bc.modelId;
  const label = (bc.label || '').trim() || basename(bc.path).replace(/\.basalt$/i, '') || t('新模型');
  const id = slug((bc.id || '').trim() || label);
  if (!attach) {
    if (model(id)) { toast(t('已经有叫 {id} 的模型了，换个名字', { id })); return; }
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) { toast(t('对外的名字只能用小写字母、数字、点、横线和下划线')); return; }
  }
  btn.classList.add('busy'); btn.disabled = true;
  const r = await call('basalt/add-local', attach
    ? { path: bc.path, modelId: bc.modelId, activate: !!useNow }
    : { path: bc.path, label, id });
  if (!A) return;
  btn.classList.remove('busy'); btn.disabled = false;
  if (!r?.model) return;
  if (!attach && useNow) call('load', { id: r.model.id });
  const i = S.st.models.findIndex((x) => x.id === r.model.id);
  if (i >= 0) S.st.models[i] = r.model; else S.st.models.push(r.model);
  closeAdd();
  H.refresh();
  setTimeout(() => H.flashRow(r.model.id), 200);
  toast(attach
    ? (useNow ? t('已挂到「{name}」并改用 Basalt', { name: r.model.label }) : t('已挂到「{name}」作为 Basalt 部署', { name: r.model.label }))
    : t('已添加 {name}（还没给任何 agent）', { name: r.model.label }));
}

// ═══ 事件 ═══
export async function onClick(e) {
  const sh = $('.sheet', root);
  if (!A || !sh || !sh.contains(e.target)) return false;
  const tg = e.target;
  const sgBtn = tg.closest('.sg button');
  if (sgBtn) {
    if (sgBtn.disabled) return true;
    const sg = sgBtn.closest('.sg'), v = sgBtn.dataset.v;
    setSeg(sg, v);
    if (sg.dataset.sg === 'hub') { A.hub = v; if (A.results && A.results !== 'loading') search(); else render(); }
    if (sg.dataset.sg === 'cctx') { A.conf.launch.ctx = Number(v); A.conf.touched = true; confEst(); }
    if (sg.dataset.sg === 'ckv') { A.conf.launch.kv = v; A.conf.touched = true; confEst(); }
    return true;
  }
  const src = tg.closest('[data-src]');
  if (src) { A.tab = src.dataset.src; A.probeErr = ''; render(); loadTab(); return true; }
  const chip = tg.closest('[data-chip]');
  if (chip) { A.q = chip.dataset.chip; if (chip.dataset.chip.includes('/')) openRepo(chip.dataset.chip); else search(); return true; }
  const epc = tg.closest('[data-ep]');
  if (epc) { A.epUrl = epc.dataset.ep; A.ep = null; probeEp(); return true; }
  const repo = tg.closest('[data-repo]');
  // 已添加过的仓库照样能点开：重下作者更新过的文件、或者再下一个别的量化
  if (repo) { openRepo(repo.dataset.repo); return true; }
  const qb = tg.closest('[data-q]');
  if (qb) { A.quant = qb.dataset.q; render(); return true; }
  const acc = tg.closest('[data-acc]');
  if (acc) {
    const k = acc.dataset.acc, on = !A.acc[k];
    const role = (A.repo?.acc || []).find((a) => a.k === k)?.role;
    if (on) for (const a of A.repo?.acc || []) if (a.role === role) delete A.acc[a.k];   // 同一种配件只下一份
    A.acc[k] = on;
    render(); return true;
  }
  const cd = tg.closest('[data-cd]');
  if (cd) {
    const c = A.conf, id = cd.dataset.cd, on = !c.agents.includes(id);
    c.agents = on ? AG.filter((x) => c.agents.includes(x) || x === id) : c.agents.filter((x) => x !== id);
    cd.classList.toggle('on', on); cd.setAttribute('aria-checked', on); $('.cb', cd).classList.toggle('on', on);
    return true;
  }
  const epm = tg.closest('[data-epm]');
  if (epm) { const m = A.ep.models[Number(epm.dataset.epm)]; m.on = !m.on; render(); return true; }
  const act = tg.closest('[data-act]');
  switch (act?.dataset.act) {
    case 'closeadd': closeAdd(); return true;
    case 'addback': A.step = 'pick'; A.repo = null; render(); return true;
    case 'search': search(); return true;
    case 'startdl': startDl(act); return true;
    case 'canceldl': if (A.dlId) await call('downloads/cancel', { id: A.dlId }); A.step = 'files'; A.dlId = null; render(); return true;
    case 'saveadd': saveAdd(false, act); return true;
    case 'saveaddload': saveAdd(true, act); return true;
    case 'savebasalt': saveBasalt(false, act); return true;
    case 'savebasaltuse': saveBasalt(true, act); return true;
    case 'probe': probePath(act.dataset.path, act); return true;
    case 'probepath': probePath(A.path, act); return true;
    case 'probeep': probeEp(); return true;
    case 'epadd': epAdd(act); return true;
    case 'adddir': A.addDir = !A.addDir; render(); $('[data-in="newdir"]', root)?.focus(); return true;
    case 'adddirok': { const r = await call('local/dirs', { add: A.newDir }); if (r) { A.addDir = false; A.newDir = ''; A.scan = null; loadTab(); render(); } return true; }
    case 'rmdir': { const r = await call('local/dirs', { remove: act.dataset.dir }); if (r) { A.scan = null; loadTab(); render(); } return true; }
    case 'savehftok': case 'clearhftok': {
      const v = act.dataset.act === 'clearhftok' ? '' : (A.hfTok || '').trim();
      const r = await call('policy', { hfToken: v });
      if (r?.policy && A) { S.st.policy = r.policy; A.hfTok = ''; render(); toast(v ? t('令牌存好了（只存在这台电脑上）') : t('令牌清掉了')); }
      return true;
    }
    case 'imginstall': imgInstall(act); return true;
    case 'imgreg': imgRegister(act); return true;
    case 'imgcancel': { const r = await call('image/install/cancel', {}); if (r && A) { A.img = { ...(A.img || {}), state: 'cancelled' }; render(); } return true; }
    case 'imgopen': { const m = imgReg(); closeAdd(); if (m) setTimeout(() => H.openModel(m.id), 200); return true; }
    default: return true;   // 浮层里的点击不往下漏
  }
}
async function search() {
  if (!A.q.trim()) return;
  A.results = 'loading';
  render();
  const r = await call(`sources/search?hub=${A.hub}&q=${encodeURIComponent(A.q.trim())}`);
  if (!A) return;
  A.results = r?.items || [];
  render();
}
async function openRepo(repo) {
  A.step = 'files'; A.repo = { repo }; A.need = {};
  render();
  const r = await call(`sources/repo?hub=${A.hub}&repo=${encodeURIComponent(repo)}`);
  if (!A || A.step !== 'files') return;
  if (!r) { A.step = 'pick'; render(); return; }
  A.repo = r;
  A.quant = (r.quants.find((q) => q.rec) || r.quants[0] || {}).q || '';
  A.acc = defaultAcc(r.acc || []);
  render();
  needs();
}
async function probePath(path, btn) {
  if (!path) return;
  btn?.classList.add('busy');
  if (/\.basalt$/i.test(path.trim())) {
    const r = await call('basalt/probe', { path: path.trim() });
    if (!A) return;
    btn?.classList.remove('busy');
    if (!r || r.error) { A.probeErr = r?.error || t('读不了这个 .basalt 文件'); render(); return; }
    A.probeErr = '';
    const inf = r.info || {};
    A.bconf = {
      path: path.trim(), info: inf, models: r.models || [],
      modelId: r.attach?.id || '',
      label: inf.label || basename(path).replace(/\.basalt$/i, ''),
      id: r.suggestedId || slug(inf.label || basename(path)),
    };
    A.step = 'bconf';
    render();
    return;
  }
  const r = await call('local/probe', { path });
  if (!A) return;
  btn?.classList.remove('busy');
  if (!r || r.error) { A.probeErr = r?.error || t('读不了这个文件'); render(); return; }
  A.probeErr = '';
  const label = r.name || basename(path).replace(/\.gguf$/i, '');
  const ctxTrain = r.ctxTrain || 131072;
  const f = r.files || {};
  // 同目录认出来的识图模块 / MTP / DFlash 草稿都挂上；参数先用插件按显卡定的（record.launch），没有才用默认
  const L = r.record?.launch || { ctx: Math.min(32768, ctxTrain), kv: 'q8_0', parallel: 1, ngl: 999, extra: '' };
  A.conf = { info: r, path, label, id: slug(r.record?.id || label), touched: false, launch: { ...L, vision: !!f.mmproj, spec: f.draft || r.mtpBuiltin ? 'mtp' : f.dflash ? 'dflash' : 'off' }, agents: [] };
  A.step = 'lconf';
  render();
}
// 探测认出的引擎：「认出是 vLLM，上下文 32k，思考写法按 Qwen3」
const ENG_NAME = { vllm: 'vLLM', sglang: 'SGLang', ollama: 'Ollama', lmstudio: 'LM Studio' };
const TPL_SHORT = { qwen38: 'Qwen3.8', qwen4: 'Qwen4',enable_thinking: 'Qwen3', reasoning_effort: 'gpt-oss', none: '' };
function epSpec(m) {
  const bits = [];
  if (m?.contextWindow) bits.push(t('上下文 {c}', { c: ctxL(m.contextWindow) }));
  if (m?.template) bits.push(TPL_SHORT[m.template] ? t('思考写法按 {n}', { n: TPL_SHORT[m.template] }) : t('没有思考开关'));
  return bits.join(lang() === 'en' ? ', ' : '，');
}
function epSummary(engine, m) {
  const nm = ENG_NAME[engine];
  if (!nm) return m ? epSpec(m) : '';
  const sp = m ? epSpec(m) : '';
  return sp ? t('认出是 {e}，{s}', { e: nm, s: sp }) : t('认出是 {e}', { e: nm });
}
async function probeEp() {
  if (!A.epUrl) return;
  A.ep = 'loading';
  render();
  const r = await call('endpoints/probe', { url: A.epUrl.trim(), key: A.epKey.trim() || undefined });
  if (!A) return;
  if (!r) { A.ep = null; render(); return; }
  if (!r.ok) { A.ep = r; render(); return; }
  A.ep = { ok: true, engine: r.engine || '', models: (r.models || []).map((m) => { const remote = typeof m === 'string' ? m : m.id || m.remote; return { remote, label: (typeof m === 'object' && m.label) || remote, on: true, contextWindow: m?.contextWindow || null, template: m?.template || '' }; }) };
  A.step = 'epsel';
  render();
}
async function epAdd(btn) {
  btn.classList.add('busy'); btn.disabled = true;
  const r = await call('endpoints/add', { url: A.epUrl.trim(), key: A.epKey.trim() || undefined, models: A.ep.models.filter((m) => m.on).map((m) => ({ remote: m.remote, label: m.label.trim() || m.remote, ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}), ...(m.template ? { template: m.template } : {}) })), ...(A.ep.engine ? { engine: A.ep.engine } : {}) });
  if (!A) return;
  btn.classList.remove('busy'); btn.disabled = false;
  if (!r) return;
  for (const m of r.models || []) if (!model(m.id)) S.st.models.push(m);
  closeAdd();
  H.refresh();
  toast(t('已登记 {n} 个模型', { n: (r.models || []).length }));
}
export function onInput(e) {
  if (!A) return;
  const tg = e.target;
  const dis = (sel, v) => { const b = $(sel, root); if (b) b.disabled = !v; };
  if (tg.dataset.in === 'q') A.q = tg.value;
  if (tg.dataset.in === 'path') { A.path = tg.value; dis('[data-act="probepath"]', tg.value); }
  if (tg.dataset.in === 'ep') { A.epUrl = tg.value; dis('[data-act="probeep"]', tg.value); }
  if (tg.dataset.in === 'epkey') A.epKey = tg.value;
  if (tg.dataset.in === 'hftok') { A.hfTok = tg.value; dis('[data-act="savehftok"]', tg.value.trim()); }
  if (tg.dataset.in === 'imghome') { A.imgHome = tg.value; dis('[data-act="imginstall"]', tg.value.trim()); }
  if (tg.dataset.in === 'newdir') { A.newDir = tg.value; dis('[data-act="adddirok"]', tg.value); }
  if (tg.dataset.in === 'btarget' && A.bconf && A.bconf.modelId !== tg.value) { A.bconf.modelId = tg.value; render(); }
  if (tg.dataset.bcf && A.bconf) A.bconf[tg.dataset.bcf] = tg.value;
  if (tg.dataset.cf && A.conf) A.conf[tg.dataset.cf] = tg.value;
  if (tg.dataset.epl && A.ep?.models) A.ep.models[Number(tg.dataset.epl)].label = tg.value;
}
export function onKey(e) {
  if (!A || e.key !== 'Enter') return;
  const k = e.target.dataset?.in;
  if (k === 'q') search();
  if (k === 'path') probePath(A.path);
  if (k === 'ep') probeEp();
  if (k === 'newdir' && A.newDir) $('[data-act="adddirok"]', root)?.click();
}
