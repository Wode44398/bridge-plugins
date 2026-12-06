// C2 的页面接口（契约第 5 节里「让任何人装上就能自己配好」的那一半）+ 每天的远端核对。
// 由 C1 的 api.mjs 调 registerSetupRoutes(ctx, deps) 挂上。接口都在 /api/plugin/local-models/ 下、只给服务器主机。
//
// 用到的 deps（C1 的 index.mjs 给的）：
//   route(method, sub, handler)   C1 的包装（只给主机、读 JSON 体、出错回 { error }）；没有就自己包一层
//   registry   models() model(id) find(id) upsertModel(rec) patchModel(id, patch) removeModel(id) engines() engine(id) upsertEngine(rec) selectEngine(id) currentEngine()
//   supervisor load(id) snapshot() modelState(id)
//   paths      { root, downloads, templates, bin }
//   policy()   运行方式（modelDir、routerPort）
//   routerInfo() → { url, port, key }
//   publish() / refresh() / view(rec) / bench(id) / notices.set|clear / setup（三个钩子：downloads、quickstart、latestEngine）
import path from 'node:path';
import os from 'node:os';
import { existsSync, statSync } from 'node:fs';
import * as hw from './hw.mjs';
import * as vram from './vram.mjs';
import * as S from './sources.mjs';
import * as L from './llamabin.mjs';
import * as R from './recommend.mjs';
import { readGguf, scanGguf } from './gguf.mjs';
import { scanBasalt, readBasaltHeader } from './basaltbin.mjs';
import { checkTemplate, guessThinking, repoFromUrl } from './template.mjs';
import { runAcceptance } from './accept.mjs';
import { plan as autotunePlan } from './autotune.mjs';
import { createDownloads } from './download.mjs';
import { createQuickstart, benchViaRouter } from './quickstart.mjs';

const BASE = '/api/plugin/local-models/';
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DAY = 86400000;
const scheduled = new WeakSet();

export function slugId(s) {
  let x = String(s || '').toLowerCase().replace(/\.gguf$/i, '').replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+/g, '-').replace(/-$/, '').slice(0, 60);
  return ID_RE.test(x) ? x : 'model';
}

function uniqueId(registry, base) {
  let id = slugId(base); let n = 2;
  while (registry.find(id)) id = `${slugId(base).slice(0, 58)}-${n++}`;
  return id;
}

/** 本机 GGUF → ModelRecord 草稿（下载完、本机文件、手动登记都用它） */
export async function recordFromGguf({ id, label, file, mmproj, draft, dflash, info, engine = '', launch, agents = [], source, sampling, thinking, maxOut }) {
  const g = info || await readGguf(file);
  const think = thinking || guessThinking(g.chatTemplate);
  const sizes = { model: g.sizeBytes };
  for (const [k, p] of Object.entries({ mmproj, draft, dflash })) if (p) { try { sizes[k] = statSync(p).size; } catch { /* 文件不在 */ } }
  // MTP 层在主文件里（Qwen4）：默认开，草稿 2 个（Unsloth 实测 3 个起在写文章时反而变慢）
  const builtinMtp = !draft && !!g.mtpBuiltin;
  const base = { ctx: 32768, kv: 'q8_0', vision: !!mmproj, spec: draft || builtinMtp ? 'mtp' : dflash ? 'dflash' : 'off', specN: builtinMtp ? 2 : 3, ngl: 999, parallel: 1, extra: '' };
  const rec = {
    id, label: label || g.name || path.basename(file, '.gguf'), kind: 'llamacpp', engine,
    files: { model: file, ...(mmproj ? { mmproj } : {}), ...(draft ? { draft } : {}), ...(dflash ? { dflash } : {}) },
    launch: { ...base, ...(launch || {}) },
    sampling: sampling || { temperature: g.sampling?.temperature ?? null, top_p: g.sampling?.top_p ?? null, top_k: g.sampling?.top_k ?? null, min_p: g.sampling?.min_p ?? null },
    thinking: { template: think.template, efforts: think.efforts, def: think.def },
    maxOut: maxOut || Math.min(32768, Math.floor((g.ctxTrain || 65536) / 2)),
    agents, aliases: [], userTuned: false,
    meta: {
      arch: g.arch, params: g.params, quant: g.quant, sizeBytes: g.sizeBytes, ctxTrain: g.ctxTrain, layers: g.layers,
      kvLayers: g.kvLayers, kvHeads: g.kvHeads, headDim: g.headDim, valueDim: g.valueDim, embd: g.embd, fileSizes: sizes,
      ...(g.mtpBuiltin ? { mtpBuiltin: true } : {}), ...(g.pleBytes ? { pleBytes: g.pleBytes } : {}),
      ...(source ? { source } : { source: { hub: 'local' } }),
    },
  };
  if (rec.launch.ctx > (g.ctxTrain || Infinity)) rec.launch.ctx = g.ctxTrain;
  return rec;
}

/** 同目录里的配件：识图模块、MTP / 草稿 / DFlash（按文件名认） */
export function findAccessories(file, all) {
  const dir = path.dirname(file);
  const near = all.filter((p) => p !== file && (path.dirname(p) === dir || path.dirname(path.dirname(p)) === dir));
  const rel = (p) => path.relative(dir, p).split(path.sep).join('/');
  // DFlash 草稿放在 DFlash\ 子目录里时文件名不一定带 dflash：按目录认
  const role = (p) => (/^dflash\//i.test(rel(p)) ? 'dflash' : S.accRole(rel(p)));
  const f16 = (p) => Number(/(?<!b)f16/i.test(path.basename(p))); // F16 优先（BF16 有的老版 llama.cpp 跑不了）
  const pick = (r) => near.filter((p) => role(p) === r).sort((a, b) => f16(b) - f16(a))[0] || null;
  const d = near.filter((p) => role(p) === 'dflash' || (role(p) === 'draft' && /dflash/i.test(p)));
  return { mmproj: pick('mmproj'), draft: pick('mtp'), dflash: d[0] || null };
}

/** 识别结果（local/probe 的返回、下载完的 detect）：GGUF 头（去掉模板正文）+ 同目录配件 + 建议的 files */
export function detectOf(g, file, acc = {}) {
  const { chatTemplate, ...info } = g || {};
  const files = { model: file, ...(acc.mmproj ? { mmproj: acc.mmproj } : {}), ...(acc.draft ? { draft: acc.draft } : {}), ...(acc.dflash ? { dflash: acc.dflash } : {}) };
  return { ...info, hasTemplate: !!chatTemplate, acc, files, thinking: guessThinking(chatTemplate) };
}

export async function registerSetupRoutes(ctx, deps) {
  const { registry, supervisor } = deps;
  const store = ctx.store || memStore();
  const log = (m) => { try { ctx.log(m); } catch { /* 没日志 */ } };
  const toPage = (t, p) => { try { ctx.bus.toPage(t, p); } catch { /* 页面没开 */ } };
  const policy = () => deps.policy?.() || {};
  const paths = deps.paths || { root: ctx.dataDir, downloads: path.join(ctx.dataDir, 'downloads.json'), templates: path.join(ctx.dataDir, 'templates'), bin: path.join(ctx.dataDir, 'bin') };
  // token：Hugging Face 令牌（配置 hfToken，受限仓库才要；ModelScope 不带）
  const net = () => ({ proxy: safe(() => ctx.net?.proxy?.()) || '', netPlan: store.get('netPlan', null), token: String(ctx.config?.hfToken || '').trim() || undefined });
  if (deps.setup) deps.setup.net = net;
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
  const route = deps.route || ownRoute(ctx);

  // ── 体检缓存 ──
  let lastDoc = store.get('doctor', null);
  async function runDoctor(quick, { python = false } = {}) {
    const r = deps.routerInfo?.() || {};
    const doc = await hw.doctor({
      quick, python, modelDir: policy().modelDir, dataDir: paths.root, migratedDirs: migratedDirs(),
      routerPort: policy().routerPort || 8090, routerOwnPort: r.port, proxy: net().proxy, engines: registry.engines(),
    });
    if (doc.net?.plan) store.set('netPlan', doc.net.plan);
    if (!quick || !lastDoc) { lastDoc = { ...doc, hw: { ...doc.hw, gpus: doc.hw.gpus } }; store.set('doctor', lastDoc); }
    return doc;
  }
  const doctorOrQuick = async () => lastDoc && Date.now() - Date.parse(lastDoc.at) < DAY ? lastDoc : runDoctor(true);
  function migratedDirs() {
    const out = new Set();
    for (const m of registry.models()) if ((m.meta?.source?.hub === 'migrate' || m.meta?.source?.migrated) && m.files?.model) out.add(path.dirname(path.dirname(m.files.model)));
    return [...out];
  }
  async function modelDir() {
    if (policy().modelDir) return policy().modelDir;
    const d = await hw.defaultModelDir({ configured: '', dataDir: paths.root, migrated: migratedDirs() });
    return d.dir;
  }

  // ── 下载 ──
  const downloads = createDownloads({
    file: paths.downloads, net,
    onProgress: (id, p) => toPage('download', { id, pct: p.pct, bps: p.bps, state: 'running' }),
    onChange: (it) => { toPage('download', { id: it.id, pct: it.pct, bps: it.bps, state: it.state, ...(it.error ? { error: it.error } : {}) }); deps.refresh?.(); },
    onDone: (id, it) => { onDownloaded(it).catch((e) => log(`下载完登记出错：${e?.message || e}`)); },
    onError: (id, e) => log(`下载出错 ${id}：${e?.message || e}`),
  });
  downloads.start();
  ctx.onDispose?.(() => downloads.stop());

  // pct 一律 0–100；gb 是 1e9 字节；detect：下完读到的 GGUF 头（形状同 local/probe），读完才有
  const dlView = (it) => ({
    id: it.id, modelId: it.modelId, label: it.label, repo: it.repo, hub: it.hub, quant: it.quant, state: it.state, pct: it.pct, bps: it.bps, error: it.error,
    files: it.files.map((f) => ({ path: f.path, dest: f.dest, role: f.role, gb: +(f.size / 1e9).toFixed(2), pct: f.done ? 100 : f.size ? +((f.bytes || 0) / f.size * 100).toFixed(1) : 0, done: !!f.done })),
    ...(it.detect ? { detect: it.detect } : {}),
  });
  if (deps.setup) deps.setup.downloads = () => downloads.list().map(dlView);
  // 下载器本身（试 Strata 部署要补分片时用：任务带 extra.strata，下完不登记成待确认的模型）
  if (deps.setup) deps.setup.dl = downloads;

  // 下载完：登记成「待确认」的模型（页面「保存 / 保存并加载试试」时去掉 pending）；快速开始自己登记，不走这里
  async function onDownloaded(it) {
    if (it.extra?.strata) return;   // 给 Strata 部署补的分片：试部署的任务自己接着做
    const main = it.files.find((f) => f.role === 'model') || it.files[0];
    const pick = (role) => it.files.find((f) => f.role === role)?.dest;
    const g = await readGguf(main.dest);
    downloads.annotate(it.id, { detect: detectOf(g, main.dest, { mmproj: pick('mmproj') || null, draft: pick('draft') || pick('mtp') || null, dflash: null }) });
    if (it.extra?.quickstart) return;
    const entry = it.extra?.entryId ? R.entry(it.extra.entryId) : null;
    const id = registry.model(it.modelId) ? it.modelId : uniqueId(registry, it.modelId || g.name || main.path);
    const source = { hub: it.hub === 'hf' ? 'huggingface' : 'modelscope', repo: it.repo, files: it.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })), official: S.isOfficialRepo(it.repo, repoFromUrl(g.baseRepo)), checkedAt: new Date().toISOString(), ...(entry ? { publishedAt: entry.publishedAt, recommendId: entry.id, templateRepo: entry.baseRepo } : {}) };
    const rec = entry
      ? R.toRecord(entry, { paths: { model: main.dest, mmproj: pick('mmproj'), draft: pick('draft') }, engine: registry.currentEngine(), hub: it.hub })
      : await recordFromGguf({ id, label: it.label, file: main.dest, mmproj: pick('mmproj'), draft: pick('mtp') || pick('draft'), info: g, engine: registry.currentEngine(), source });
    rec.id = id; rec.pending = true;
    rec.launch = autotunePlan(rec, lastDoc?.hw?.gpu || null);
    if (entry) rec.meta.source = { ...rec.meta.source, ...source };
    registry.upsertModel(rec);
    deps.publish?.(); deps.refresh?.();
    templateCheck(id).catch(() => {});
  }

  // ── 模板对照 ──
  async function templateCheck(id) {
    const m = registry.model(id);
    if (!m || m.kind !== 'llamacpp' || !m.files?.model) return null;
    const r = await checkTemplate(m, { templatesDir: paths.templates, net: net() });
    const cur = registry.model(id);
    if (!cur) return r;
    registry.patchModel(id, { meta: { template: { same: r.same, ...(r.file ? { override: r.file } : {}), ...(r.keep ? { keep: true } : {}), official: r.official || null, note: r.note, checkedAt: new Date().toISOString() } } });
    if (r.file && supervisor.snapshot?.().current?.id === id) deps.notices?.set?.(`template-${id}`, { level: 'info', text: `「${cur.label}」改用官方聊天模板，下次加载生效` });
    deps.refresh?.();
    return r;
  }

  // ── 快速开始 ──
  let qs = null;
  const qsEnv = {
    file: path.join(paths.root, 'quickstart.json'),
    push: (snap) => { toPage('quickstart', snap); deps.refresh?.(); },
    doctor: () => runDoctor(false),
    engines: () => registry.engines(),
    smoke: (e) => L.smoke(e),
    installEngine: ({ hw: h, onProgress, signal }) => installEngine({ hwInfo: h, onProgress, signal }),
    recommend: (doc) => R.list(doc || lastDoc || {}, { engineTag: registry.engine(registry.currentEngine())?.version }),
    noFitInfo: (doc) => { const { reason: _r, ...x } = noFitInfo(doc || lastDoc); return x; },
    models: () => registry.models(),
    fileExists: (p) => !!p && existsSync(p),
    queueDownload: async (e, doc) => {
      const hub = pickHub(doc);
      const job = R.toDownload(e, { hub, dir: await modelDir() });
      job.extra = { ...job.extra, quickstart: true };
      return downloads.queue(job);
    },
    download: (id) => downloads.get(id),
    registerFromDownload: async (e, it, doc) => {
      const pick = (role) => it.files.find((f) => f.role === role)?.dest;
      const avail = R.list(doc || lastDoc || {}).availMiB;
      const fit = R.fitLaunch(e, avail);
      const rec = R.toRecord(e, { paths: { model: pick('model'), mmproj: pick('mmproj'), draft: pick('draft') }, engine: registry.currentEngine(), launch: fit.launch, hub: it.hub });
      if (registry.find(rec.id) && registry.model(rec.id)?.files?.model !== rec.files.model) rec.id = uniqueId(registry, rec.id);
      rec.launch = autotunePlan(rec, (doc || lastDoc)?.hw?.gpu || null);
      const saved = registry.upsertModel(rec);
      deps.publish?.();
      templateCheck(saved.id).catch(() => {});
      return saved;
    },
    load: (id, { signal, onProgress }) => waitLoaded(id, { signal, onProgress }),
    bench: (id) => (deps.bench ? deps.bench(id) : benchViaRouter({ routerUrl: deps.routerInfo().url, key: deps.routerInfo().key, modelId: id })),
    accept: (model, opts) => acceptModel(model.id, opts),
    setAgents: (id, agents) => { const m = registry.model(id); registry.patchModel(id, { agents: [...new Set([...(m?.agents || []), ...agents])] }); deps.publish?.(); deps.refresh?.(); },
  };
  qs = createQuickstart(qsEnv);
  ctx.onDispose?.(() => qs.cancel()); // 插件停用 / 重载：停在当前步，下次点「接着来」
  if (deps.setup) deps.setup.quickstart = () => qs.snapshot();

  function pickHub(doc) {
    const p = (doc || lastDoc)?.net?.plan || store.get('netPlan', null);
    if (!p) return 'ms';
    if (p.ms && (!p.hf || p.ms.mbps >= p.hf.mbps)) return 'ms';
    return p.hf ? 'hf' : 'ms';
  }

  async function waitLoaded(id, { signal, onProgress, timeoutMs = 20 * 60000 } = {}) {
    const st = () => supervisor.snapshot?.() || {};
    if (st().current?.id === id && st().current?.phase === 'on') return;
    supervisor.load(id);
    const t0 = Date.now();
    for (;;) {
      if (signal?.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
      const s = st();
      if (s.current?.id === id && s.current.phase === 'on') return;
      if (s.current?.id === id && s.current.phase === 'loading') onProgress?.(s.current.pct || 0);
      if (s.lastError?.id === id && s.lastError.at >= t0) throw new Error(`加载失败：${s.lastError.message}`);
      if (Date.now() - t0 > timeoutMs) throw new Error('加载超过 20 分钟还没好');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  // ── 验收 ──
  const accepting = new Map();
  async function acceptModel(id, { signal, onStep } = {}) {
    const m = registry.model(id);
    if (!m) throw bad('没有这个模型', 404);
    if (accepting.has(id)) return accepting.get(id);
    const job = (async () => {
      if (m.kind !== 'external') await waitLoaded(id, { signal });
      const r = deps.routerInfo();
      const res = await runAcceptance(m, { routerUrl: r.url, key: r.key, signal, onStep: (x) => { toPage('accept', { id, step: x.id, result: x }); onStep?.(x); } });
      if (!res.aborted && registry.model(id)) registry.patchModel(id, { meta: { accepted: { at: Date.now(), pass: res.pass, results: res.results } } });
      deps.refresh?.();
      return res;
    })();
    accepting.set(id, job);
    try { return await job; } finally { accepting.delete(id); }
  }

  // ── 引擎 ──
  let latestInfo = store.get('llamacppLatest', null);
  let installing = null;
  // newer 每次按现在登记着的版本现算：存下的那份是查的时候算的，之后装了这一版就过期了——
  // 以前装完 b12977 页面还挂着「GitHub 上有 b12977 · 下载」，点了会把在用的目录删掉重装一遍
  const newestLlama = () => registry.engines().filter((e) => e.kind === 'llamacpp').map((e) => e.version).sort((a, b) => L.buildNumber(b) - L.buildNumber(a))[0];
  const latestView = () => { if (!latestInfo) return null; const cur = newestLlama(); return { ...latestInfo, newer: !cur || L.newerThan(latestInfo.tag, cur) }; };
  if (deps.setup) deps.setup.latestEngine = latestView;
  async function checkLatest() {
    const l = await L.latest({ net: net() });
    latestInfo = { tag: l.tag, date: l.date, stable: l.stable || null, checkedAt: Date.now() };
    store.set('llamacppLatest', latestInfo);
    return latestView();
  }
  async function installEngine({ tag, backend, hwInfo, onProgress, signal } = {}) {
    const h = hw.engineHints({ hw: hwInfo || lastDoc?.hw || (await doctorOrQuick()).hw });
    const rec = await L.install({ tag, backend, dir: L.managedDir(paths.root), hw: h, net: net(), signal, onProgress: (p) => { toPage('install', p); onProgress?.(p); } });
    registry.upsertEngine(rec);
    registry.selectEngine(rec.id);
    deps.notices?.clear?.('llamacpp-new');
    deps.publish?.(); deps.refresh?.();
    return rec;
  }

  // ───────────────────────── 接口 ─────────────────────────
  // python=1：另查 Python 与 git（只在要装图像模型时）
  route('GET', 'doctor', async (req, res, url) => runDoctor(url.searchParams.get('quick') === '1', { python: url.searchParams.get('python') === '1' }));

  route('GET', 'recommend', async () => {
    const doc = await doctorOrQuick();
    const r = R.list(doc, { engineTag: registry.engine(registry.currentEngine())?.version });
    const have = new Set(registry.models().map((m) => m.meta?.source?.recommendId || m.id));
    // 清单里 repo 是 { ms, hf }、大小是字节：页面要字符串仓库名（按 ModelScope，repos 里有两边的）和 GB
    const mark = (e) => e && { ...e, repo: e.repo?.ms || e.repo?.hf || '', repos: e.repo, gb: e.size ? +(e.size / 1e9).toFixed(1) : null, added: have.has(e.id) };
    const out = { tier: r.tier, tierLabel: hw.TIER_LABEL[r.tier] || r.tier, availMiB: r.availMiB, default: mark(r.default), more: r.more.map(mark) };
    // 推荐为空（这台跑不动清单里的任何一个）：带上原因，页面换空状态（「接已在跑的服务」「自己挑一个」，不出「帮我装好」）
    if (!r.default) Object.assign(out, noFitInfo(doc));
    return out;
  });

  route('GET', 'sources/search', async (req, res, url) => {
    const hub = url.searchParams.get('hub') === 'hf' ? 'hf' : 'ms';
    const q = String(url.searchParams.get('q') || '').trim();
    if (!q) return { items: [] };
    // 贴了仓库名（org/name）：直接查这一个
    let items;
    if (/^[\w.-]+\/[\w.-]+$/.test(q)) {
      try { const i = await S.repoInfo(hub, q, net()); items = [{ repo: q, updatedAt: i.updatedAt, createdAt: i.createdAt, gated: i.gated, official: S.isOfficialRepo(q, i.baseModel), downloads: i.downloads }]; } catch (e) { if (e?.status === 404) return { items: [] }; throw e; }
    } else items = await S.search(hub, q, net());
    const have = new Set(registry.models().map((m) => m.meta?.source?.repo).filter(Boolean));
    const reco = new Set(R.loadList().models.map((m) => m.repo[hub]));
    return {
      items: items.map((x) => {
        const warn = [];
        if (x.gated) warn.push('要先同意条款');
        if (x.updatedAt && Date.now() - Date.parse(x.updatedAt) < 14 * DAY && x.createdAt && Date.now() - Date.parse(x.createdAt) < 14 * DAY) warn.push('发布不到两周');
        const note = [x.official ? '官方量化' : '社区量化', reco.has(x.repo) ? '在推荐清单里' : '', x.downloads != null ? `${fmtN(x.downloads)} 次下载` : ''].filter(Boolean).join(' · ');
        return { repo: x.repo, note, official: !!x.official, ...(have.has(x.repo) ? { added: true } : {}), ...(warn.length ? { warn: warn.join('；') } : {}) };
      }),
    };
  });

  route('GET', 'sources/repo', async (req, res, url) => {
    const hub = url.searchParams.get('hub') === 'hf' ? 'hf' : 'ms';
    const repo = String(url.searchParams.get('repo') || '').trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw bad('仓库名要写成「作者/仓库」');
    return describeRepo(hub, repo);
  });

  async function describeRepo(hub, repo, launch = { ctx: 32768, kv: 'q8_0', vision: true, spec: 'off' }) {
    const [files, info] = await Promise.all([S.listFiles(hub, repo, net()), S.repoInfo(hub, repo, net()).catch(() => null)]);
    const g = S.groupFiles(files);
    if (!g.quants.length) throw bad('这个仓库里没有 GGUF 文件', 404);
    // 读一个量化的头（取最小的那个，省流量）拿层数、KV 结构，用来估每个量化放不放得下
    let head = null;
    try { head = await S.remoteGguf(hub, repo, g.quants[0].files[0], net(), { totalSize: g.quants[0].bytes }); } catch { /* 读不到就只按文件大小估 */ }
    const pleLast = head ? await pleLastShard(hub, repo, g.quants, net()) : false;
    const doc = await doctorOrQuick();
    const avail = R.list(doc).availMiB;
    const mmproj = g.acc.filter((a) => a.role === 'mmproj').sort((a, b) => Number(/(?<!b)f16/i.test(b.path)) - Number(/(?<!b)f16/i.test(a.path)))[0];
    const quants = g.quants.filter((q) => !/^(BF16|F16|F32)$/i.test(q.q) || g.quants.length < 3).map((q) => {
      const est = vram.estimate({ meta: { ...(head || {}), sizeBytes: q.bytes, params: head?.params, pleBytes: pleOf(q, files, pleLast) }, sizes: { model: q.bytes, mmproj: mmproj?.bytes } }, { ...launch, vision: !!mmproj && launch.vision });
      return { q: q.q, files: q.files, gb: q.gb, bytes: q.bytes, sha256: q.sha256, est: est.total, verdict: vram.verdict(est.total, avail, avail >= 15000 ? 1536 : 768) };
    });
    const fitting = quants.filter((q) => q.verdict === 'ok');
    const sweet = fitting.find((q) => /^(UD-)?Q4_K_XL$/i.test(q.q)) || fitting.find((q) => /^Q4_K_M$/i.test(q.q));
    const best = sweet || fitting.filter((q) => !/Q8|BF16|F16|F32/.test(q.q)).at(-1) || fitting.at(-1) || null;
    if (best) best.rec = true;
    return {
      repo, hub, label: head?.name || info?.baseModel || repo.split('/')[1].replace(/-GGUF$/i, ''), arch: head?.arch || info?.arch || null,
      official: S.isOfficialRepo(repo, info?.baseModel), license: info?.license || null, gated: !!info?.gated, updatedAt: info?.updatedAt || null,
      ctxTrain: head?.ctxTrain || null, thinking: head ? guessThinking(head.chatTemplate) : null, availMiB: avail,
      // MTP 层已经在主文件里（Qwen4）：仓库里单放的 MTP 头不用再下
      quants, acc: g.acc.filter((a) => !(head?.mtpBuiltin && a.role === 'mtp')).map((a) => ({ k: a.k, role: a.role, path: a.path, gb: a.gb, bytes: a.bytes, sha256: a.sha256 })),
    };
  }

  route('POST', 'downloads/start', async (req, res, url, b) => {
    const hub = S.hubKey(b.hub) === 'hf' ? 'hf' : 'ms';
    const repo = String(b.repo || '').trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw bad('仓库名不对');
    // 推荐清单里的：直接用清单里核过的文件
    const entry = b.recommend ? R.entry(String(b.recommend)) : null;
    let job;
    const baseDir = b.dir ? String(b.dir) : await modelDir();
    if (entry) {
      job = R.toDownload(entry, { hub, dir: baseDir, withMmproj: b.acc?.mmproj !== false, withDraft: b.acc?.mtp !== false });
    } else {
      const files = await S.listFiles(hub, repo, net());
      const g = S.groupFiles(files);
      const q = g.quants.find((x) => x.q.toLowerCase() === String(b.quant || '').toLowerCase());
      if (!q) throw bad('这个仓库里没有这个量化');
      const list = q.files.map((p, i) => ({ path: p, size: files.find((f) => f.path === p).size, sha256: q.sha256[i], role: 'model' }));
      const want = (role, v) => {
        if (!v) return null;
        const c = g.acc.filter((a) => a.role === role);
        if (typeof v === 'string') return c.find((a) => a.k === v || a.path === v) || null;
        return c.sort((a, z) => Number(/F16/i.test(z.path) && !/BF16/i.test(z.path)) - Number(/F16/i.test(a.path) && !/BF16/i.test(a.path)))[0] || null;
      };
      const mm = want('mmproj', b.acc?.mmproj); const mtp = want('mtp', b.acc?.mtp);
      if (mm) list.push({ path: mm.path, size: mm.bytes, sha256: mm.sha256, role: 'mmproj' });
      if (mtp) list.push({ path: mtp.path, size: mtp.bytes, sha256: mtp.sha256, role: 'draft' });
      const folder = repo.split('/')[1].replace(/-GGUF$/i, '');
      job = { hub, repo, quant: q.q, dir: path.join(baseDir, folder), files: list, label: `${folder} ${q.q}`, modelId: uniqueId(registry, `${folder}-${q.q}`) };
    }
    return { id: downloads.queue(job) };
  });

  route('GET', 'downloads', async () => ({ items: downloads.list().map(dlView) }));
  route('POST', 'downloads/cancel', async (req, res, url, b) => ({ ok: await downloads.cancel(String(b.id || '')) }));
  route('POST', 'downloads/retry', async (req, res, url, b) => ({ ok: downloads.retry(String(b.id || '')) }));

  route('POST', 'downloads/finish', async (req, res, url, b) => {
    const it = downloads.get(String(b.id || ''));
    if (!it) throw bad('没有这个下载', 404);
    if (it.state !== 'done') throw bad('还没下完');
    let cur = registry.model(it.modelId) || registry.models().find((m) => m.pending && m.files?.model === it.files[0]?.dest);
    if (!cur) { await onDownloaded({ ...it, extra: { ...(it.extra || {}), quickstart: false } }); cur = registry.models().find((m) => m.files?.model === (it.files.find((f) => f.role === 'model') || it.files[0]).dest); }
    if (!cur) throw bad('登记失败：读不了下好的文件', 500);
    let id = cur.id;
    const wantId = b.modelId ? slugId(b.modelId) : id;
    if (wantId !== id) {
      if (registry.find(wantId)) throw bad(`「${wantId}」已经被别的模型用了`, 409);
      registry.removeModel(id);
      registry.upsertModel({ ...cur, id: wantId });
      id = wantId;
    }
    const patch = { pending: false };
    if (typeof b.label === 'string' && b.label.trim()) patch.label = b.label.trim().slice(0, 80);
    if (b.launch && typeof b.launch === 'object') { patch.launch = b.launch; patch.userTuned = true; }
    if (Array.isArray(b.agents)) patch.agents = b.agents;
    const rec = registry.patchModel(id, patch); // pending:false 等于去掉（registry 只认 true）
    downloads.remove(it.id);
    deps.publish?.(); deps.refresh?.();
    if (b.load) { try { supervisor.load(id); } catch (e) { log(`保存后加载失败：${e?.message || e}`); } }
    return { model: deps.view ? await deps.view(rec) : rec };
  });

  // ── 本机文件 ──
  // 扫哪些目录：用户加的、迁移来的、设置里的模型目录（没设 = 自动挑的那个）、已登记的 llama.cpp 模型所在的目录，
  // 再加几个通用位置（~/LocalModels、LM Studio 的模型目录）。不写任何一台电脑特有的路径——插件是要发给所有人的
  const localDirs = async () => {
    const set = new Set(store.get('localDirs', []));
    for (const d of migratedDirs()) set.add(d);
    try { set.add(await modelDir()); } catch { /* 算不出默认目录就不加 */ }
    for (const m of registry.records()) for (const d of m.deploys || [m]) if ((d.kind === 'llamacpp' || d.kind === 'basalt') && d.files?.model) set.add(path.dirname(path.dirname(d.files.model)));
    for (const d of [path.join(os.homedir(), 'LocalModels'), path.join(os.homedir(), '.lmstudio', 'models'), path.join(os.homedir(), '.cache', 'lm-studio', 'models')]) set.add(d);
    return [...set].filter((d) => d && existsSync(d));
  };
  route('GET', 'local/scan', async () => {
    const dirs = await localDirs();
    const files = [];
    const bfiles = [];
    for (const d of dirs) {
      for (const f of await scanGguf(d)) if (!files.some((x) => x.path === f.path)) files.push(f);
      for (const f of await scanBasalt(d)) if (!bfiles.some((x) => x.path === f.path)) bfiles.push(f);
    }
    const all = files.map((f) => f.path);
    const reg = new Set(registry.records().flatMap((m) => (m.deploys || [m]).flatMap((d) => Object.values(d.files || {}))).map((p) => path.resolve(p).toLowerCase()));
    const items = [];
    for (const f of files) {
      if (S.accRole(path.basename(f.path)) || /[\\/](mtp|dflash)[\\/]/i.test(f.path)) continue; // 配件挂在主模型下面，不单列
      const acc = findAccessories(f.path, all);
      let arch = null;
      if (items.length < 60) { try { arch = (await readGguf(f.path)).arch; } catch { /* 读不了的照样列 */ } }
      items.push({ path: f.path, gb: +(f.bytes / 1e9).toFixed(2), registered: reg.has(path.resolve(f.path).toLowerCase()), ...(arch ? { arch } : {}), acc: Object.fromEntries(Object.entries(acc).filter(([, v]) => v)) });
    }
    for (const f of bfiles) {
      let arch = 'basalt';
      try { const h = readBasaltHeader(f.path); arch = h.family || h.arch || 'basalt'; } catch {}
      items.push({ path: f.path, kind: 'basalt', gb: +(f.bytes / 1e9).toFixed(2), registered: reg.has(path.resolve(f.path).toLowerCase()), arch: `Basalt · ${arch}` });
    }
    return { dirs, items };
  });
  route('POST', 'local/probe', async (req, res, url, b) => {
    const p = String(b.path || '').trim();
    if (!p || !path.isAbsolute(p)) throw bad('要写完整路径');
    if (!existsSync(p)) return { error: '文件不存在' };
    try {
      const g = await readGguf(p);
      const all = (await scanGguf(path.dirname(p), 1)).map((x) => x.path);
      const acc = findAccessories(p, all);
      const rec = await recordFromGguf({ id: uniqueId(registry, `${g.name || path.basename(p)}-${g.quant || ''}`), file: p, mmproj: acc.mmproj, draft: acc.draft, dflash: acc.dflash, info: g, engine: registry.currentEngine() });
      rec.launch = autotunePlan(rec, lastDoc?.hw?.gpu || null);
      return { ...detectOf(g, p, acc), record: rec, est: vram.estimate(rec, rec.launch) };
    } catch (e) { return { error: `读不了：${e?.message || e}` }; }
  });
  route('POST', 'local/dirs', async (req, res, url, b) => {
    let list = store.get('localDirs', []);
    if (b.add) { const d = String(b.add); if (!path.isAbsolute(d) || !existsSync(d)) throw bad('目录不存在'); if (!list.includes(d)) list = [...list, d]; }
    if (b.remove) list = list.filter((x) => x !== String(b.remove));
    store.set('localDirs', list);
    return { dirs: await localDirs() };
  });

  // ── 引擎 ──
  route('POST', 'engines/llamacpp/check', async () => checkLatest());
  route('POST', 'engines/llamacpp/install', async (req, res, url, b) => {
    if (installing) throw bad('已经在装了', 409);
    const ac = new AbortController();
    installing = ac;
    installEngine({ tag: b.tag ? String(b.tag) : undefined, backend: b.backend ? String(b.backend) : undefined, signal: ac.signal })
      .catch((e) => { toPage('install', { pct: 0, state: 'error', note: String(e?.message || e) }); log(`装 llama.cpp 失败：${e?.message || e}`); })
      .finally(() => { installing = null; });
    return { ok: true };
  });

  // ── 快速开始 ──
  route('GET', 'quickstart', async () => qs.snapshot());
  route('POST', 'quickstart/start', async () => { qs.start(); return { ok: true }; });
  route('POST', 'quickstart/cancel', async () => { qs.cancel(); return { ok: true }; });

  // ── 验收 / 模板 ──
  route('POST', 'models/accept', async (req, res, url, b) => {
    if (registry.model(String(b.id || ''))?.kind === 'image') throw bad('图像模型不用这个');
    const ac = new AbortController();
    req.on?.('close', () => { if (!res.writableEnded) ac.abort(); });
    const r = await acceptModel(String(b.id || ''), { signal: ac.signal });
    return { pass: r.pass, results: r.results };
  });
  route('POST', 'models/template', async (req, res, url, b) => {
    const r = await templateCheck(String(b.id || ''));
    if (!r) throw bad('只有 llama.cpp 模型能对照模板', 400);
    return r;
  });

  const sched = registerSetupSchedules(ctx, { ...deps, _net: net, _checkLatest: checkLatest });
  // 现在就核对一遍远端（提示条的「重新检查」、测试用）；没登记上定时任务时也能跑
  route('POST', 'remote/check', async () => {
    if (!sched?.job) throw bad('核对任务没登记上', 503);
    return sched.job();
  });
  log('C2 接口已挂上（体检、推荐、下载、本机文件、装引擎、快速开始、验收、模板）');
  return { downloads, quickstart: qs, runDoctor, describeRepo, templateCheck, acceptModel, installEngine, checkLatest };
}

/**
 * 每天一次：① 已下载模型的远端 sha256（作者重新上传 → meta.source.remoteChanged + 提示条）；② llama.cpp 有没有新版（提示条）。
 * C1 也可以自己调；同一个 ctx 只登记一次。
 */
/** 推荐为空时的原因：{ reason:'no-fit', ramGB, gpu:{ name, totalMiB } | null }（doctor 结果里取）。 */
export function noFitInfo(doc) {
  const g = doc?.hw?.gpu;
  const gpu = g && g.backend !== 'none' && g.totalMiB ? { name: g.name || '', totalMiB: g.totalMiB } : null;
  const ramGB = doc?.hw?.ram?.totalGB ?? null;
  return { reason: 'no-fit', ramGB, gpu };
}

export function registerSetupSchedules(ctx, deps) {
  if (!ctx || scheduled.has(ctx)) return null;
  scheduled.add(ctx);
  const { registry } = deps;
  // 提示条只在内存里：重启后按登记表里记下的结果先挂回去，不等明天的核对
  for (const m of registry.models()) if (m.meta?.source?.remoteChanged) deps.notices?.set?.(`remote-${m.id}`, remoteNotice(m.label, m.id, m.meta.source.remoteNote));
  const net = deps._net || (() => ({ proxy: safe(() => ctx.net?.proxy?.()) || '', netPlan: ctx.store?.get?.('netPlan', null) }));
  const job = async () => {
    const out = { changed: [], latest: null };
    for (const m of registry.models()) {
      const src = m.meta?.source;
      if (!src || !['modelscope', 'huggingface'].includes(src.hub) || !src.repo || !Array.isArray(src.files) || !src.files.length) continue;
      try {
        const hub = src.hub === 'huggingface' ? 'hf' : 'ms';
        const remote = await S.listFiles(hub, src.repo, net());
        // 有 sha256 的比 sha256；迁移来的这类只记了大小（17 GB 的文件不现算 sha256），就只比大小
        const diff = src.files.filter((f) => { const r = remote.find((x) => x.path === f.path); return !r || (f.sha256 && r.sha256 && r.sha256 !== f.sha256) || (f.size && r.size !== f.size); });
        const changed = diff.length > 0;
        const prevNote = src.remoteNote || null;
        let remoteNote = null;
        if (changed) {
          // 哪天传的（ModelScope 的文件列表带提交时间）；对话模板变没变（读远端那份的 GGUF 头，和本机的比）
          const r0 = diff.map((f) => remote.find((x) => x.path === f.path)).find(Boolean);
          const day = r0?.updatedAt ? mmdd(r0.updatedAt) : '';
          let tpl = '';
          const main = diff.find((f) => /\.gguf$/i.test(f.path) && !S.accRole(f.path));
          if (main && m.kind === 'llamacpp' && m.files?.model && remote.some((x) => x.path === main.path)) {
            try {
              const [mine, theirs] = await Promise.all([readGguf(m.files.model), S.remoteGguf(hub, src.repo, main.path, net(), { totalSize: remote.find((x) => x.path === main.path).size })]);
              const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();
              if (mine?.chatTemplate != null && theirs?.chatTemplate != null) tpl = norm(mine.chatTemplate) === norm(theirs.chatTemplate) ? '对话模板没变' : '对话模板也改了';
            } catch { /* 读不到远端的头：不说模板 */ }
          }
          remoteNote = { day, tpl };
        }
        registry.patchModel(m.id, { meta: { source: { ...src, remoteChanged: changed, ...(remoteNote ? { remoteNote } : {}), checkedAt: new Date().toISOString() } } });
        if (changed) {
          out.changed.push(m.id);
          const n = remoteNotice(m.label, m.id, remoteNote || prevNote);
          deps.notices?.set?.(`remote-${m.id}`, n);
          if (!src.remoteChanged) { try { ctx.notify({ title: '本机模型有更新', body: n.text, level: 'info' }); } catch { /* 通知失败不影响 */ } }
        } else deps.notices?.clear?.(`remote-${m.id}`);
      } catch { /* 这次查不到，明天再查 */ }
    }
    try {
      const l = deps._checkLatest ? await deps._checkLatest() : null;
      out.latest = l;
      if (l?.newer) deps.notices?.set?.('llamacpp-new', { level: 'info', text: `llama.cpp 出了新版 ${l.tag}${l.stable ? `（稳定版 ${l.stable}）` : ''}，可以在「引擎」里升级`, action: { label: '去升级', open: 'engine:llamacpp' } });
    } catch { /* GitHub 连不上，明天再查 */ }
    deps.refresh?.();
    return out;
  };
  let handle = null;
  if (ctx.schedule) try { handle = ctx.schedule('remote-check', { daily: '05:17', label: '核对模型文件与 llama.cpp 新版' }, job); } catch (e) { try { ctx.warn?.(`定时任务没登记上：${e?.message || e}`); } catch { /* 没日志 */ } }
  return { ...(handle || {}), job };
}

// ── 小工具 ──
/** 作者重传了文件的提示条（文案照方案：说哪天传的、模板变没变、去哪重下） */
export function remoteNotice(label, id, note) {
  const rn = note || {};
  return { level: 'info', text: `${label}：作者${rn.day ? ` ${rn.day} ` : ''}重新上传了文件${rn.tpl ? `（${rn.tpl}）` : ''}。要换新版，到 添加模型 › 下载 里重下这个仓库。`, action: { label: '看看', open: `model:${id}` } };
}
function mmdd(v) { const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function safe(fn) { try { return fn(); } catch { return undefined; } }
function fmtN(n) { return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n); }
function memStore() { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, v), delete: (k) => m.delete(k), all: () => Object.fromEntries(m) }; }
function ownRoute(ctx) {
  return (method, sub, handler) => ctx.route(method, BASE + sub, async (req, res, url) => {
    if (!ctx.http.host(req, res)) return;
    let body = {};
    if (method === 'POST') { try { body = (await ctx.http.body(req)) || {}; } catch { return ctx.http.json(res, 400, { error: '请求体不是合法 JSON' }); } }
    try {
      const out = await handler(req, res, url || new URL(req.url, 'http://x'), body);
      if (out !== undefined && !res.headersSent) ctx.http.json(res, 200, out);
    } catch (e) { if (!res.headersSent) ctx.http.json(res, e?.status >= 400 && e?.status < 600 ? e.status : 500, { error: String(e?.message || e) }); }
  });
}

/**
 * C1 的 estimate 接口收到 ?repo=&quant= 时调它（要联网读远端头，所以是异步的）。
 * 页面挑量化时会对每个量化各问一次：文件列表和 GGUF 头按仓库缓存 10 分钟——同一个仓库的各个量化层数、KV 结构都一样，
 * 读最小那个量化的头就够了（和 sources/repo 的做法一致），不会每问一次就下 16 MB。
 */
const repoCache = new Map();   // `${hub}:${repo}` → { at, files, head(Promise) }
export async function estimateRepo({ hub = 'ms', repo, quant, launch = {}, net = {} }) {
  const k = `${hub}:${repo}`;
  let c = repoCache.get(k);
  if (!c || Date.now() - c.at > 10 * 60000) {
    const files = await S.listFiles(hub, repo, net);
    const g0 = S.groupFiles(files);
    const small = g0.quants[0];
    const head = small ? S.remoteGguf(hub, repo, small.files[0], net, { totalSize: small.bytes }).catch(() => null) : Promise.resolve(null);
    c = { at: Date.now(), files, head, pleLast: head.then((h) => (h ? pleLastShard(hub, repo, g0.quants, net) : false)) };
    repoCache.set(k, c);
    if (repoCache.size > 30) repoCache.delete(repoCache.keys().next().value);
  }
  const g = S.groupFiles(c.files);
  const q = g.quants.find((x) => x.q.toLowerCase() === String(quant || '').toLowerCase()) || g.quants[0];
  if (!q) throw Object.assign(new Error('这个仓库里没有 GGUF'), { status: 404 });
  const head = await c.head;
  const pleBytes = pleOf(q, c.files, await c.pleLast);
  const mm = g.acc.find((a) => a.role === 'mmproj');
  // MTP 层在主文件里（Qwen4）：仓库里单放的 MTP 头不下、不算；投机解码照开
  const mtp = head?.mtpBuiltin ? null : g.acc.find((a) => a.role === 'mtp');
  const l = { ...launch, vision: !!mm && launch.vision !== false, spec: launch.spec === 'mtp' && !mtp && !head?.mtpBuiltin ? 'off' : launch.spec };
  return vram.estimate({ meta: { ...(head || {}), sizeBytes: q.bytes, params: head?.params, pleBytes }, sizes: { model: q.bytes, mmproj: mm?.bytes, ...(mtp ? { draft: mtp.bytes } : {}) } }, l);
}

/**
 * Qwen4 这类：n-gram 表单独放在每个分片量化的最后一片、运行时留在内存。读一个分片量化最后一片的头确认一次
 * （那一片只有一个张量，头很小）。确认了，每个分片量化的显存估算就按「最后一片的大小」扣掉——不扣的话 32 GB 卡上 4 位版都显示放不下。
 */
export async function pleLastShard(hub, repo, quants, net = {}) {
  const multi = (quants || []).find((q) => q.files.length > 1);
  if (!multi) return false;
  try { return (await S.remoteGguf(hub, repo, multi.files.at(-1), net)).pleBytes > 0; } catch { return false; }
}
export function pleOf(q, files, pleLast) {
  return pleLast && q.files.length > 1 ? files.find((f) => f.path === q.files.at(-1))?.size || 0 : 0;
}

