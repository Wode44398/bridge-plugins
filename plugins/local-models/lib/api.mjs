// 页面接口（契约第 5 节里属于运行时的那些），都在 /api/plugin/local-models/ 下，只给服务器主机（ctx.http.host）。
// 出错回非 2xx + { error:'一句人话' }。下载、体检、推荐、搜索、装引擎、快速开始、验收、模板这些归 C2，
// 由 lib/api-setup.mjs 的 registerSetupRoutes(ctx, deps) 登记（这里动态 import 并挂上；它不在或出错不影响别的接口）。
// 第二轮：图像模型（kind 'image'）——models/update 认它的启动参数（校验同 Studio 的 normalizeSettings，改了写回 home/settings.json，
// 在跑就重新加载；正在生成回 409）；models/bench、models/accept 回 400「图像模型不用这个」；去向固定 Media Studio，models/agents 不动它。
// 图像模型的安装 / 登记接口在 lib/api-image.mjs。

import path from 'node:path';
import { existsSync, readdirSync, statSync, rmSync } from 'node:fs';
import { LmError } from './supervisor.mjs';
import { probe as probeEndpoint } from './engines/external.mjs';
import { MODEL_ID_RE, AGENTS, TEMPLATES, EXTERNAL_ENGINES, checkImageLaunch, cleanThinking, isStrata2 } from './registry.mjs';
import { strata2Estimate, basaltEstimate, fileInode } from './deploys.mjs';
import { RELEASE_ENGINE_ID } from './migrate.mjs';
import { writeSettings as writeImageSettings } from './engines/qwen-image.mjs';
import { readMarker, MARKER } from './image-install.mjs';
import { shardsOf } from './engines/llamacpp.mjs';
import { STRATA_RAM_GB } from './migrate.mjs';
import os from 'node:os';

export const BASE = '/api/plugin/local-models/';

const POLICY_KEYS = ['autoLoad', 'autoSwitch', 'idleMinutes', 'queueMaxMinutes', 'routerPort', 'members', 'modelDir'];

function dirSize(dir, depth = 0) {
  let n = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 6) n += dirSize(p, depth + 1); } else { try { n += statSync(p).size; } catch {} }
    }
  } catch {}
  return n;
}
const gb = (b) => Math.round((b / 1073741824) * 10) / 10;

function slug(s) {
  let x = String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+/g, '-').slice(0, 60);
  if (!x) x = 'model';
  return x;
}

/**
 * deps（index.mjs 给的）：
 *   registry, supervisor, reqlog, paths, state（state.json）, publish()（重新发布）, refresh()（推 state 事件 + 刷新状态块）,
 *   snapshot()（契约 5.1 的完整快照，async）, view(rec)（ModelView，async）, policy(), routerInfo() → { url, port, key },
 *   c2: { vram?, … }（C2 模块，可能缺）, notices, emit(type, payload)
 */
export function registerApi(ctx, deps) {
  const { registry, supervisor } = deps;
  const json = (res, status, obj) => ctx.http.json(res, status, obj);
  const fail = (res, e) => {
    const status = e?.status && e.status >= 400 && e.status < 600 ? e.status : 500;
    json(res, status, { error: String(e?.message || e) });
  };

  /** 登记一个接口：只给主机；POST 先读好 JSON 体；handler(req, res, url, body) 回对象就当 200 JSON。 */
  function route(method, sub, handler) {
    ctx.route(method, BASE + sub, async (req, res, url) => {
      if (!ctx.http.host(req, res)) return;
      let body = {};
      if (method === 'POST') {
        try { body = (await ctx.http.body(req)) || {}; } catch { return json(res, 400, { error: '请求体不是合法 JSON' }); }
        if (typeof body !== 'object' || Array.isArray(body)) body = {};
      }
      try {
        const out = await handler(req, res, url || new URL(req.url, 'http://x'), body);
        if (out !== undefined && !res.headersSent) json(res, 200, out);
      } catch (e) {
        if (!res.headersSent) fail(res, e);
      }
    });
  }
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
  const needModel = (id) => { const m = registry.model(String(id || '')); if (!m) throw bad('没有这个模型', 404); return m; };

  // ── 状态 ──
  route('GET', 'state', async () => deps.snapshot());
  route('GET', 'requests', async (req, res, url) => {
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 50));
    return { items: deps.reqlog.list(limit), today: deps.reqlog.today() };
  });

  // ── 加载 / 卸载 / 排队 ──
  route('POST', 'load', async (req, res, url, b) => { needModel(b.id); supervisor.load(String(b.id)); deps.refresh(); return { ok: true }; });
  route('POST', 'unload', async () => { await supervisor.unload(); deps.refresh(); return { ok: true }; });
  route('POST', 'cancel-load', async () => { supervisor.cancelLoad(); deps.refresh(); return { ok: true }; });
  route('POST', 'queue/force', async () => { supervisor.forceSwitch(); deps.refresh(); return { ok: true }; });
  route('POST', 'queue/cancel', async () => { supervisor.cancelQueue(); deps.refresh(); return { ok: true }; });

  // ── 模型 ──
  route('POST', 'models/agents', async (req, res, url, b) => {
    const ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
    const agents = Array.isArray(b.agents) ? AGENTS.filter((a) => b.agents.includes(a)) : [];
    const mode = b.mode === 'add' ? 'add' : 'set';
    const out = [];
    for (const id of ids) {
      const m = registry.model(id);
      if (!m || m.kind === 'image') continue;   // 图像模型只给 Media Studio，去向不能改
      const next = mode === 'add' ? AGENTS.filter((a) => m.agents.includes(a) || agents.includes(a)) : agents;
      out.push(registry.patchModel(id, { agents: next }));
    }
    deps.publish(); deps.refresh();
    return { models: await Promise.all(out.map((m) => deps.view(m))) };
  });

  route('POST', 'models/update', async (req, res, url, b) => {
    const m = needModel(b.id);
    const p = b.patch && typeof b.patch === 'object' ? b.patch : {};
    if (m.kind === 'image') return updateImage(m, p);
    const patch = {};
    if (typeof p.label === 'string' && p.label.trim()) patch.label = p.label.trim().slice(0, 80);
    if (p.launch && typeof p.launch === 'object') { patch.launch = p.launch; patch.userTuned = true; }
    if (p.sampling && typeof p.sampling === 'object') patch.sampling = p.sampling;
    if (p.thinking && typeof p.thinking === 'object') {
      // 换思考写法（已在跑的服务探出来是按型号名猜的，详情里可改）：档位表按新写法重排，默认档尽量保留
      if (typeof p.thinking.template === 'string' && p.thinking.template !== m.thinking.template) {
        if (!TEMPLATES.includes(p.thinking.template)) throw bad(`不认识的思考写法：${p.thinking.template}`);
        const def = typeof p.thinking.def === 'string' ? p.thinking.def : m.thinking.def;
        patch.thinking = cleanThinking({ template: p.thinking.template, ...(Array.isArray(p.thinking.efforts) ? { efforts: p.thinking.efforts } : {}), def });
      } else if (typeof p.thinking.def === 'string') patch.thinking = { ...m.thinking, def: p.thinking.def };
    }
    if (typeof p.engine === 'string' && m.kind !== 'external') {
      const e = registry.engine(p.engine);
      if (!e || e.kind !== m.kind) throw bad('没有这个引擎，或引擎类型和模型不配');
      patch.engine = p.engine;
    }
    if (Array.isArray(p.agents)) patch.agents = AGENTS.filter((a) => p.agents.includes(a));
    const before = JSON.stringify([m.launch, m.sampling, m.engine]);
    const model = registry.patchModel(m.id, patch);
    const changedStart = JSON.stringify([model.launch, model.sampling, model.engine]) !== before;
    const cur = supervisor.current();
    let reload = false;
    if (changedStart && cur && cur.id === m.id && cur.phase !== 'unloading') reload = supervisor.reload(m.id);
    deps.publish(); deps.refresh();
    return { model: await deps.view(model), reload };
  });

  // 图像模型改参数：label、launch（dtype / offload / vaeTiling / vaeTileSize / tf32 / cpuThreads）。别的字段不认
  async function updateImage(m, p) {
    if (p.thinking !== undefined) throw bad('图像模型没有思考写法');
    const patch = {};
    if (typeof p.label === 'string' && p.label.trim()) patch.label = p.label.trim().slice(0, 80);
    let launch = null;
    if (p.launch !== undefined) launch = checkImageLaunch(p.launch, m.launch);
    const changedStart = !!launch && JSON.stringify(launch) !== JSON.stringify(m.launch);
    const cur = supervisor.current();
    const running = cur && cur.id === m.id && cur.phase !== 'unloading';
    // 正在生成：server.py 停不下来，改了参数也没法马上重新加载
    if (changedStart && running && (supervisor.snapshot().current?.inflight || supervisor.snapshot().current?.gen)) {
      throw bad('正在生成图片：等这张出完再改启动参数', 409);
    }
    if (launch) patch.launch = launch;
    const model = registry.patchModel(m.id, patch);
    // 写回 home/settings.json：Studio 退回自管时读同一份
    if (changedStart && model.image?.home) { try { writeImageSettings(model.image.home, model.launch); } catch (e) { ctx.warn('写 settings.json 出错：' + (e?.message || e)); } }
    let reload = false;
    if (changedStart && running) reload = supervisor.reload(m.id);
    deps.publish(); deps.refresh();
    return { model: await deps.view(model), reload };
  }

  route('POST', 'models/remove', async (req, res, url, b) => {
    const m = needModel(b.id);
    const cur = supervisor.current();
    // 在跑 / 在加载：卸载并等到引擎进程真退了再删文件；确认不了就不删
    let stopped = { ok: true, note: '' };
    if (cur && cur.id === m.id) stopped = supervisor.unloadWait ? await supervisor.unloadWait(m.id) : (await supervisor.unload(), { ok: true, note: '' });
    const gone = registry.removeModel(m.id);
    let deleted = [];
    if (b.deleteFiles && !stopped.ok) {
      deps.publish(); deps.refresh();
      return { removed: gone, deleted, filesKept: true, note: `${stopped.note}，文件先没删：等它退了再手动删` };
    }
    if (m.kind === 'image') {
      // 只有本插件自己装的（目录里有安装标记）才连文件删；迁移来的是 Media Studio 原来的部署目录，一律不删
      if (!b.deleteFiles || !imageCanDelete(m)) { deps.publish(); deps.refresh(); return { removed: gone, deleted, filesKept: true }; }
      deleted = removeImageFiles(m.image.home);
      ctx.log(`移除「${m.id}」并删了 ${m.image.home} 下的 ${deleted.length} 项`);
      deps.publish(); deps.refresh();
      return { removed: gone, deleted, filesKept: false };
    }
    if (b.deleteFiles && Array.isArray(m.deploys)) {
      // 只删这个模型自己的文件（每一份部署的：llama.cpp 的分片、识图模块、草稿头，新版 Strata 补的分片与准备出来的文件）；
      // 别的模型也在用的（同一个路径、或硬链接到同一个文件）留着；老版 Strata 的打包（E:\Strata-data）不动
      const otherFiles = registry.records().filter((x) => x.id !== m.id).flatMap((x) => (x.deploys || [x]).flatMap((d) => [...Object.values(d.files || {}).flatMap((f) => shardsOf(f)), ...((d.strata?.files || []).map((f) => f.path))]));
      const others = new Set(otherFiles.map((f) => path.resolve(f).toLowerCase()));
      const otherInodes = new Set(otherFiles.map(fileInode).filter(Boolean));
      const files = [];
      for (const d of m.deploys) {
        if (d.kind === 'llamacpp') files.push(...shardsOf(d.files?.model || ''), d.files?.mmproj, d.files?.draft, d.files?.dflash);
        if (d.kind === 'strata' && isStrata2(d.strata)) files.push(...(d.strata.files || []).map((f) => f.path));
        if (d.kind === 'basalt' && d.files?.model) files.push(d.files.model);
      }
      for (const f of [...new Set(files.filter(Boolean))]) {
        if (others.has(path.resolve(f).toLowerCase()) || !existsSync(f)) continue;
        const ino = fileInode(f);
        if (ino && otherInodes.has(ino)) continue;
        try { rmSync(f, { force: true, recursive: true }); deleted.push(f); } catch (e) { ctx.warn(`删文件出错：${f}：${e?.message || e}`); }
      }
      if (deleted.length) ctx.log(`移除「${m.id}」并删了 ${deleted.length} 个文件`);
    }
    deps.publish(); deps.refresh();
    return { removed: gone, deleted };
  });

  route('POST', 'models/add', async (req, res, url, b) => {
    const r = b.record && typeof b.record === 'object' ? b.record : null;
    if (!r) throw bad('要给 record');
    if (registry.model(String(r.id || '').toLowerCase())) throw bad('已经有这个 id 的模型了', 409);
    const model = registry.upsertModel(r);
    deps.publish(); deps.refresh();
    return { model: await deps.view(model) };
  });

  route('POST', 'models/bench', async (req, res, url, b) => {
    const m = needModel(b.id);
    if (m.kind === 'image') throw bad('图像模型不用这个');
    // dep：点名测某一份部署（不是在用的那份也行，经路由「模型@部署」加载那一份）；不给 = 在用的那份
    const dep = b.dep ? String(b.dep) : '';
    if (dep && !(m.deploys || []).some((d) => d.id === dep)) throw bad('没有这份部署', 404);
    const r = await deps.bench(dep ? `${m.id}@${dep}` : m.id);
    if (dep) {
      const needle = registry.modelAt(m.id, dep)?.meta?.bench?.needle;   // 长文找暗号那次的结果留着（这里只测速）
      registry.patchDeploy(m.id, dep, { meta: { bench: { at: Date.now(), ...r, ...(needle ? { needle } : {}) } } });
    }
    else registry.patchModel(m.id, { meta: { ...m.meta, bench: { at: Date.now(), ...r } } });
    deps.refresh();
    return r;
  });

  // ── 显存估算（llama.cpp 这类：算法在 C2 的 vram.estimate；Strata：这里另算内存与专家缓存）──
  route('GET', 'estimate', async (req, res, url) => {
    let launch = {};
    try { launch = JSON.parse(url.searchParams.get('launch') || '{}') || {}; } catch { throw bad('launch 不是合法 JSON'); }
    const id = url.searchParams.get('id');
    const repo = url.searchParams.get('repo');
    let model = null;
    if (id) { model = needModel(id); launch = { ...model.launch, ...launch }; }
    else if (!repo) throw bad('要给 id 或 repo');
    // 图像模型：没有估算公式，有加载后量到的就回它（meta.calib.vramMiB），没有回 null
    if (model?.kind === 'image') return { w: null, kv: 0, vision: 0, spec: 0, total: model.meta?.calib?.vramMiB ?? null, availMiB: null, verdict: 'ok' };
    // 能用的显存 = 总量 − 已用；加载它会先卸掉在跑的那个，所以在跑模型自己占的那份算回来
    const snap = supervisor.snapshot().current;
    let availMiB = null;
    try {
      const g = await deps.gpu();
      if (g?.totalMiB) availMiB = Math.max(0, g.totalMiB - (g.usedMiB || 0) + (snap?.selfMiB || 0));
    } catch {}
    // 新版 Strata：显存固定的几样 + 专家缓存吃满剩下的；内存是专家副本、n-gram 表、整段缓存。
    // engine=strata-release：给「用 Strata 试一下」那张单子估（这个模型还没有新版的部署，按候选的家族估）
    if (model && (url.searchParams.get('engine') === 'basalt' || (url.searchParams.get('engine') !== RELEASE_ENGINE_ID && model.kind === 'basalt'))) {
      const ramAvailGB = Math.round(((os.freemem() / 1e9) + (snap?.ramGB || 0)) * 10) / 10;
      const patchL = url.searchParams.get('launch') ? JSON.parse(url.searchParams.get('launch')) : {};
      const famK = url.searchParams.get('family') || model.basalt?.family || '';
      const rec = famK && !model.basalt?.family ? { ...model, basalt: { family: famK } } : model;
      return basaltEstimate(rec, { ...(model.kind === 'basalt' ? model.launch : {}), ...patchL }, { availMiB, ramAvailGB });
    }
    if (model && (url.searchParams.get('engine') === RELEASE_ENGINE_ID || isStrata2(model.strata))) {
      const cand = !isStrata2(model.strata) ? deps.candidates?.get(model.id) : null;
      const rec = cand?.plan?.strata ? { ...model, strata: cand.plan.strata, launch: { ...cand.launch } } : model;
      const ramAvailGB = Math.round(((os.freemem() / 1e9) + (snap?.ramGB || 0)) * 10) / 10;
      return strata2Estimate(rec, { ...(cand ? cand.launch : {}), ...(url.searchParams.get('launch') ? JSON.parse(url.searchParams.get('launch')) : {}) }, { availMiB, ramAvailGB });
    }
    if (model?.kind === 'strata') return strataEstimate(model, launch, { availMiB, curRamGB: snap?.ramGB || 0 });
    const vram = deps.c2?.vram;
    if (!vram?.estimate) throw bad('显存估算还不可用', 503);
    let est;
    if (model) est = await vram.estimate(model, launch);
    else {
      // 还没下载的仓库：C2 的 estimateRepo 列远端文件、读一个量化的 GGUF 头（按仓库缓存，挑量化时逐个问不会反复下头）
      const { estimateRepo } = await import('./api-setup.mjs');
      const hub = url.searchParams.get('hub') === 'hf' ? 'hf' : 'ms';
      est = await estimateRepo({ hub, repo, quant: url.searchParams.get('quant') || '', launch, net: deps.setup?.net?.() || {} });
    }
    const total = Number(est?.total) || 0;
    const verdict = availMiB == null ? 'ok'
      : typeof vram.verdict === 'function' ? vram.verdict(total, availMiB)
        : total <= availMiB * 0.92 ? 'ok' : total <= availMiB ? 'tight' : 'over';
    return { ...est, availMiB, verdict };
  });

  // ── 运行方式 / 路由 ──
  route('POST', 'policy', async (req, res, url, b) => {
    const patch = {};
    for (const k of POLICY_KEYS) if (k in b) patch[k] = b[k];
    // Hugging Face 令牌（受限仓库用）：空串 = 清掉；只收不回，页面只看得到「填过没有」
    if (typeof b.hfToken === 'string') patch.hfToken = b.hfToken.trim().slice(0, 200);
    if (Object.keys(patch).length) await ctx.setConfig(patch);
    return { policy: deps.policy() };
  });
  route('GET', 'router/key', async () => ({ key: deps.routerInfo().key }));

  // ── 引擎 ──
  route('GET', 'engines', async () => ({ engines: registry.engines(), current: registry.currentEngine(), ...(deps.latestEngine?.() ? { latest: deps.latestEngine() } : {}) }));
  route('POST', 'engines/llamacpp/select', async (req, res, url, b) => { registry.selectEngine(String(b.id || '')); deps.publish(); deps.refresh(); return { ok: true }; });

  // ── 已在跑的服务 ──
  route('POST', 'endpoints/probe', async (req, res, url, b) => probeEndpoint(String(b.url || ''), b.key ? String(b.key) : ''));
  route('POST', 'endpoints/add', async (req, res, url, b) => {
    const pr = await probeEndpoint(String(b.url || ''), b.key ? String(b.key) : '');
    const baseUrl = pr.ok ? pr.baseUrl : String(b.url || '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(baseUrl)) throw bad('地址要以 http:// 或 https:// 开头');
    const list = Array.isArray(b.models) ? b.models : [];
    if (!list.length) throw bad('至少勾一个模型');
    const out = [];
    for (const it of list.slice(0, 50)) {
      const remote = String(it?.remote || '').trim();
      if (!remote) continue;
      let id = slug(it.id || remote);
      if (!MODEL_ID_RE.test(id)) id = 'ext-' + id;
      let n = 2;
      const base = id;
      while (registry.find(id)) id = `${base}-${n++}`.slice(0, 64);
      // 探到的上下文（vLLM / SGLang 的 max_model_len）与按型号名猜的思考写法（页面上可改）
      const ctxN = Number(it.contextWindow) || Number(it.ctx) || 32768;
      const template = TEMPLATES.includes(it.template) ? it.template : 'none';
      const engine = EXTERNAL_ENGINES.includes(b.engine) ? b.engine : EXTERNAL_ENGINES.includes(pr.engine) ? pr.engine : '';
      out.push(registry.upsertModel({
        id, label: String(it.label || remote).slice(0, 80), kind: 'external',
        external: { baseUrl, ...(b.key ? { apiKey: String(b.key) } : {}), remote, ...(engine ? { engine } : {}) },
        launch: { ctx: ctxN, vision: !!it.vision },
        thinking: { template }, agents: [], meta: { source: { hub: 'local' } },
      }));
      supervisor.noteExternal(id, !!pr.ok);
    }
    deps.publish(); deps.refresh();
    return { models: await Promise.all(out.map((m) => deps.view(m))) };
  });

  return { route, BASE };
}

/** 图像模型能不能连文件删：以安装标记为准（<home>/.local-models-install.json，本插件装的才有）。迁移来的是 Studio 原来的部署目录，不删。 */
export function imageCanDelete(m) {
  return m?.kind === 'image' && !!m.image?.home && !!readMarker(m.image.home);
}

/** 删插件装的图像模型：只删标记里列的项和标记本身，home 删空了才删 home；没有标记一个都不删。回删掉的路径。 */
export function removeImageFiles(home) {
  const out = [];
  const mk = readMarker(home);
  if (!mk) return out;
  for (const n of mk.items) {
    if (typeof n !== 'string' || !/^[A-Za-z0-9._-]+$/.test(n) || n === '.' || n === '..' || n === MARKER) continue;   // 只认 home 下一层的名字
    const p = path.join(home, n);
    if (!existsSync(p)) continue;
    try { rmSync(p, { recursive: true, force: true }); out.push(p); } catch {}
  }
  try { rmSync(path.join(home, MARKER), { force: true }); out.push(path.join(home, MARKER)); } catch {}
  try { if (!readdirSync(home).length) { rmSync(home, { recursive: true, force: true }); out.push(home); } } catch {}
  return out;
}

/** 挂上 C2 的接口（api-setup.mjs）。不在 / 出错只记日志。回实际挂上没有。 */
export async function registerSetup(ctx, deps, importer = () => import('./api-setup.mjs')) {
  try {
    const mod = await importer();
    if (typeof mod?.registerSetupRoutes !== 'function') { ctx.log('api-setup.mjs 没有导出 registerSetupRoutes，跳过'); return false; }
    await mod.registerSetupRoutes(ctx, deps);
    return true;
  } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && /api-setup\.mjs/.test(String(e?.message))) ctx.log('还没有 api-setup.mjs，下载 / 体检 / 推荐等接口先不挂');
    else ctx.warn('挂 C2 的接口出错：' + (e?.message || e));
    return false;
  }
}

export { LmError };

// ── Strata 的估算 ──
// 内存：专家常驻区（meta.ramGB；IQ3_S / Orca 约 49.8 GB、NVFP4 约 68 GB）+ KV 流式开着时整份 KV 放内存（int8 每 token 约 13.7 KB，
//       128k 约 1.8 GB；k8v4 不支持流式；64k 以下不流式）。可用内存 = 空闲内存 + 在跑模型占的（加载前会先卸掉它）。
// 显存：Strata 的专家缓存按剩余显存自己定大小（--expert-cache auto），不会溢出；cacheMiB = 能留给专家缓存的显存
//       = 可用显存 − 留在显存里的 KV（流式开着只留 32k）− 识图预留 700 MiB − 稠密层与运行开销（粗估 3 GB）。
const STRATA_KV_BYTES = { int8: 13_700, k8v4: 10_300, q4_0: 6_850 };
const STRATA_BASE_MIB = 3072;
const STRATA_VISION_MIB = 700;
const r1 = (v) => Math.round(v * 10) / 10;
export function strataEstimate(model, launch, { availMiB = null, curRamGB = 0, freeBytes = os.freemem() } = {}) {
  const l = { ctx: 131072, kv: 'int8', vision: false, stream: true, ...(model.launch || {}), ...(launch || {}) };
  const perTok = STRATA_KV_BYTES[l.kv] || STRATA_KV_BYTES.int8;
  const streaming = l.stream !== false && l.ctx >= 65536 && l.kv !== 'k8v4';
  const streamGB = streaming ? r1((l.ctx * perTok) / 1e9) : 0;
  const residentGB = model.meta?.ramGB || STRATA_RAM_GB[model.strata?.variant] || 50;
  const needGB = r1(residentGB + streamGB);
  const availGB = r1(freeBytes / 1e9 + (curRamGB || 0));
  const kvMiB = Math.round(((streaming ? 32768 : l.ctx) * perTok) / 1048576);
  const visionMiB = l.vision ? STRATA_VISION_MIB : 0;
  const cacheMiB = availMiB == null ? null : Math.max(0, availMiB - kvMiB - visionMiB - STRATA_BASE_MIB);
  let verdict = 'ok';
  if (needGB > availGB) verdict = 'over';
  else if (needGB > availGB * 0.9) verdict = 'tight';
  if (cacheMiB != null) {
    if (cacheMiB <= 0) verdict = 'over';
    else if (cacheMiB < 4096 && verdict === 'ok') verdict = 'tight';
  }
  return {
    w: STRATA_BASE_MIB, kv: kvMiB, vision: visionMiB, spec: 0,
    total: availMiB == null ? STRATA_BASE_MIB + kvMiB + visionMiB : availMiB,   // 专家缓存吃满剩余显存
    availMiB, verdict,
    ram: { needGB, availGB, residentGB, streamGB, cacheMiB },
  };
}
