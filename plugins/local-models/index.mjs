// 本机模型插件：在服务器电脑的显卡上跑开源模型，发布成一个「本机模型」服务给 Claude / dimensio / Codex 用。
//
// apply：读配置 → 迁移（第一次启用时把 E:\LLM、E:\Strata 的现有部署登记进来）→ 起调度 → 起模型路由（127.0.0.1:8090 起，
//        被占顺延）→ 发布模型服务 → 挂页面接口 / 状态块 → 后台认领在跑的引擎。
// 引擎跳出 bridge 的进程树启动（lib/proc.mjs），bridge 重启不掉模型；插件被停用 / 卸载才停引擎，重载 / 改配置时留着、下次认领。
// 文件分工见设计文档「本机模型插件施工契约」第 3 节：lib/ 下 hw / vram / gguf / sources / download / llamabin / recommend / template /
// accept / autotune / quickstart / api-setup 归 C2，这里一律动态 import 并兜底（缺了只是对应功能不可用）。
//
// 第二轮（0.2.0，见设计文档「本机模型插件第二轮契约」）：Media Studio 的本机图像模型（Qwen Image 2.1）并进来——
//   图像引擎 lib/engines/qwen-image.mjs、和文本模型共用一个显卡槽（supervisor）、路由 /image/<id>/health|generate（lib/router-image.mjs）、
//   另发布一个「本机模型 · 图像」服务接管 Studio（takeover: { studio:'local' }，bridge 认 models.takeover.studio 才发）、
//   迁移第二步（ctx.ops.call('studio.local_image')）、全新安装（lib/image-install.mjs + lib/api-image.mjs）。
//
// 第三轮（0.3.0）：一个模型多份部署（lib/registry.mjs），新版 Strata（官方发行版，%LOCALAPPDATA%\Strata，经 strata launch 起）当正式引擎——
//   lib/engines/strata-any.mjs 按部署分给老版 / 新版；lib/strata-cand.mjs 算「还能用 Strata 跑一份」的候选；lib/jobs.mjs 跑试部署、装 / 更新 Strata、
//   从清单装、迁旧版的任务（推 job 事件）；lib/api-deploys.mjs 是这些的页面接口。

import { existsSync, copyFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dataPaths, ensureDirs } from './lib/paths.mjs';
import { createStateFile, readJson } from './lib/store.mjs';
import { createRegistry } from './lib/registry.mjs';
import * as llamacpp from './lib/engines/llamacpp.mjs';
import * as strata from './lib/engines/strata-any.mjs';
import * as basalt from './lib/engines/basalt.mjs';
import * as command from './lib/engines/command.mjs';
import * as external from './lib/engines/external.mjs';
import * as qwenImage from './lib/engines/qwen-image.mjs';
import { createSupervisor, LmError, whoName } from './lib/supervisor.mjs';
import { createRouter } from './lib/router.mjs';
import { createReqLog } from './lib/reqlog.mjs';
import { buildSpec, buildImageSpec, createPublisher } from './lib/publish.mjs';
import { migrate, backfill, migrateLocalImage, migrateDeploys, detectStrata, RELEASE_ENGINE_ID, STRATA_RAM_GB } from './lib/migrate.mjs';
import { registerApi, registerSetup, strataEstimate, imageCanDelete } from './lib/api.mjs';
import { registerImageApi } from './lib/api-image.mjs';
import { registerDeployApi } from './lib/api-deploys.mjs';
import { registerBasaltApi, basaltCandidateFor } from './lib/api-basalt.mjs';
import * as basaltBin from './lib/basaltbin.mjs';
import * as cli from './lib/strata-cli.mjs';
import { createCandidates } from './lib/strata-cand.mjs';
import { createJobs } from './lib/jobs.mjs';
import { engineLabel, engineShort, depFiles, spdOf, sharedInodes, fileInode, strata2Estimate, basaltEstimate } from './lib/deploys.mjs';
import { isStrata2 } from './lib/registry.mjs';
import { run as runCmd } from './lib/proc.mjs';

const C2_MODULES = ['vram', 'gguf', 'download', 'autotune', 'quickstart', 'llamabin', 'template', 'recommend', 'hw', 'sources', 'accept'];

/** C2 的模块：在就用，不在 / 出错就当没有。 */
export async function loadC2(log) {
  const out = {};
  for (const name of C2_MODULES) {
    try { out[name] = await import(`./lib/${name}.mjs`); }
    catch (e) { if (!(e?.code === 'ERR_MODULE_NOT_FOUND' && String(e?.message).includes(`${name}.mjs`))) log?.(`lib/${name}.mjs 加载出错：${e?.message || e}`); }
  }
  return out;
}

/**
 * 提示条的按钮（和页面约定的形状）：{ label, open?, call?, body?, done? }
 *   open  点了页面跳到哪：'model:<id>' | 'engine:llamacpp' | 'engine:strata' | 'doctor' | 'add'
 *   call  点了调哪个接口（/api/plugin/local-models/ 下的相对路径，POST），body 是参数；done 是调完的提示语
 */
export function cleanAction(a) {
  if (!a || typeof a !== 'object') return null;
  const open = typeof a.open === 'string' && /^(model:[a-z0-9][a-z0-9._-]{0,63}|engine:(llamacpp|strata|basalt)|doctor|add)$/.test(a.open) ? a.open : '';
  const call = typeof a.call === 'string' && /^[a-z0-9][a-z0-9/_-]{0,79}$/.test(a.call) ? a.call : '';
  if (!open && !call) return null;
  return {
    label: String(a.label || '去看看').slice(0, 20),
    ...(open ? { open } : {}),
    ...(call ? { call, ...(a.body && typeof a.body === 'object' && !Array.isArray(a.body) ? { body: a.body } : {}) } : {}),
    ...(typeof a.done === 'string' && a.done ? { done: a.done.slice(0, 80) } : {}),
  };
}

const POLICY_DEFAULTS = { autoLoad: true, autoSwitch: true, idleMinutes: 60, queueMaxMinutes: 10, routerPort: 8090, members: false, modelDir: '' };

export async function apply(ctx) {
  const paths = dataPaths(ctx.dataDir);
  ensureDirs(paths);
  const state = createStateFile(paths.state);
  if (!state.get().routerKey) state.patch({ routerKey: 'lm-' + randomBytes(24).toString('hex') });
  const key = () => state.get().routerKey;
  const policy = () => {
    const c = ctx.config || {};
    const out = { ...POLICY_DEFAULTS };
    for (const k of Object.keys(POLICY_DEFAULTS)) if (c[k] !== undefined) out[k] = c[k];
    out.hfTokenSet = !!(c.hfToken && String(c.hfToken).trim());   // 令牌本身不进快照
    return out;
  };

  const modelsFileExisted = existsSync(paths.models);
  // 0.3.0 起 models.json 换成「一个模型多份部署」的样子（v2）：第一次升级前留一份老的（退回旧版插件时手动换回去）
  try { const raw = readJson(paths.models, null); const bak = paths.models.replace(/\.json$/i, '.v1.json'); if (raw && raw.v !== 2 && !existsSync(bak)) copyFileSync(paths.models, bak); } catch {}
  const registry = createRegistry(paths);
  // 图像引擎找 server.py / install.ps1：先找 bridge 程序目录下 Studio 自带的那份
  qwenImage.configure({ programRoot: ctx.runtime?.programRoot || '' });
  const c2 = await loadC2((m) => ctx.warn(m));

  // ── 迁移 ──
  try {
    const r = await migrate({ registry, previousVersion: ctx.meta?.previousVersion ?? null, modelsFileExists: modelsFileExisted, readGguf: c2.gguf?.readGguf, log: (m) => ctx.log(m) });
    if (r.done) registry.reload();
  } catch (e) { ctx.warn('迁移出错（登记表照常可用）：' + (e?.message || e)); }
  // 早先迁移进来的记录补上后来才有的字段（来源仓库、GGUF 头里的 KV 结构）；补过的不再动
  try { await backfill({ registry, readGguf: c2.gguf?.readGguf }); } catch (e) { ctx.warn('补登记信息出错：' + (e?.message || e)); }
  // 一个模型多份部署：老版 Strata 的三条并回模型、名字里去掉引擎（只做一次）
  try { migrateDeploys({ registry, log: (m) => ctx.log(m) }); } catch (e) { ctx.warn('部署迁移出错（登记表照常可用）：' + (e?.message || e)); }
  // 新版 Strata 在不在、什么版本（老版补上版本号）
  const detectRelease = async (o = {}) => { try { return await detectStrata({ registry, cli, run: runCmd, ...o }); } catch (e) { ctx.warn('认新版 Strata 出错：' + (e?.message || e)); return registry.engine(RELEASE_ENGINE_ID); } };
  await detectRelease();
  const releaseEngine = () => registry.engine(RELEASE_ENGINE_ID);
  // 扫描托管目录与常见位置里已装好的 Basalt（自动补登记）
  try { await basaltBin.detectBasalt({ registry, dataDir: paths.root, binRoot: paths.bin }); } catch (e) { ctx.warn('认 Basalt 出错：' + (e?.message || e)); }
  // 候选与任务在后面建好（要用调度、测速）；在那之前的推送不用它们
  let candidates = null;
  let jobs = null;

  // 迁移第二步：Media Studio 的本机图像模型（已经迁移过文本模型的正式服也跑；做过一次记进 models.json 的 migrations）
  const imageOps = { has: (n) => !!ctx.has?.(n), call: (n, a) => ctx.ops.call(n, a) };
  const migrateImage = async () => {
    try {
      const r = await migrateLocalImage({ registry, ops: imageOps, log: (m) => ctx.log(m) });
      if (r.retry && r.note) ctx.log(r.note);
      return r;
    } catch (e) { ctx.warn('图像模型迁移出错：' + (e?.message || e)); return { retry: true }; }
  };
  const imgMig = await migrateImage();
  syncImageEngine();
  // Studio 可能比插件晚起来（读操作还没登记）：过半分钟再试一次
  let imgMigTimer = null;
  if (imgMig.retry) {
    imgMigTimer = setTimeout(() => { imgMigTimer = null; migrateImage().then((r) => { if (r.registered) { syncImageEngine(); broadcastSoon(); } }).catch(() => {}); }, 30_000);
    imgMigTimer.unref?.();
  }
  ctx.onDispose(() => { if (imgMigTimer) clearTimeout(imgMigTimer); });
  // 有图像模型就登记一条图像引擎记录（记着用哪份 server.py）；Studio 那份出现 / 消失了跟着换
  function syncImageEngine() {
    if (!registry.models().some((m) => m.kind === 'image')) return;
    const want = qwenImage.engineRecord();
    const have = registry.engines().find((e) => e.kind === 'qwen-image');
    if (!have || have.script !== want.script || have.managed !== want.managed) { try { registry.upsertEngine(want); } catch (e) { ctx.warn('登记图像引擎出错：' + (e?.message || e)); } }
  }

  // 使用手册：manual/local-models.md 并进 bridge 手册（agent 查得到怎么用）
  try { ctx.manual?.('manual'); } catch (e) { ctx.warn('手册没并进去：' + (e?.message || e)); }

  // ── 提示条 ──
  const notices = new Map();
  const noticeApi = {
    set: (id, n) => { const action = cleanAction(n.action); notices.set(id, { id, level: ['info', 'warn', 'error'].includes(n.level) ? n.level : 'info', text: String(n.text || '').slice(0, 300), ...(action ? { action } : {}) }); broadcastSoon(); },
    clear: (id) => { if (notices.delete(id)) broadcastSoon(); },
    list: () => [...notices.values()],
  };

  // ── C2 挂进来的东西：api-setup.mjs 在 registerSetupRoutes 里把自己建的实例交给这几个钩子 ──
  //   setup.downloads()     → 下载列表 [{ id, modelId, files, pct, bps, state }]
  //   setup.quickstart()    → 「帮我装好」状态机快照
  //   setup.latestEngine()  → llama.cpp 最新版 { tag, date, newer }（查过才有）
  const setup = { downloads: null, quickstart: null, latestEngine: null };

  // ── 下载（C2）──
  const downloads = () => { try { return setup.downloads?.() || c2.download?.list?.() || []; } catch { return []; } };
  const activeDl = (d) => d && !['done', 'error', 'failed', 'cancelled', 'canceled'].includes(d.state);
  const downloading = (id) => downloads().some((d) => d.modelId === id && activeDl(d));

  // ── 调度 ──
  // 读数都慢（nvidia-smi 冷启动好几秒、「别的程序」走性能计数器约 3 秒）：快照不等它们——
  // 先回上次的值、后台去刷新，刷到新值再推一次状态。只有第一次没有值时才等。
  const swr = (fn, ttl) => {
    let v, at = 0, p = null, has = false;
    const kick = () => {
      if (p) return p;
      p = Promise.resolve().then(fn).then((x) => { const changed = !has || JSON.stringify(x) !== JSON.stringify(v); v = x; has = true; at = Date.now(); if (changed && alive) broadcastSoon(); return x; }, () => { at = Date.now(); has = true; return v; }).finally(() => { p = null; });
      return p;
    };
    return async () => { if (!has) return kick(); if (Date.now() - at > ttl) kick(); return v; };
  };
  const gpuSwr = swr(() => c2.vram.gpuInfo(), 5000);
  const gpu = async () => (c2.vram?.gpuInfo ? (await gpuSwr()) || null : null);
  const nvSwr = swr(async () => {
    try {
      const nv = await c2.vram?.nvidiaGpus?.();
      if (nv?.length) return { ...nv[0], vendor: 'nvidia' };
    } catch {}
    const g0 = await gpu();
    return g0 ? { name: g0.name, totalMiB: g0.totalMiB, vendor: /nvidia|geforce|rtx|blackwell|gb10/i.test(g0.name || '') || g0.backend === 'cuda' ? 'nvidia' : 'other', cc: g0.cc ?? null, cuda: g0.cuda ?? null } : null;
  }, 60_000);
  const modelDirs = async () => {
    const out = [];
    const add = (d) => { if (d && existsSync(d) && !out.includes(d)) out.push(d); };
    const cfgDir = String(policy().modelDir || '').trim();
    if (cfgDir) out.push(cfgDir);
    const { dirname } = await import('node:path');
    for (const m of registry.models()) for (const d of m.deploys || [m]) {
      if (d.files?.model) add(dirname(dirname(d.files.model)));
    }
    if (c2.hw?.defaultModelDir) {
      try { const r = await c2.hw.defaultModelDir({ configured: cfgDir, dataDir: paths.root, migrated: out }); if (r?.dir && !out.includes(r.dir)) out.push(r.dir); } catch {}
    }
    return out;
  };
  // 在跑模型的显存（C2 的 vram.processVram）与内存（进程工作集；Strata 记在 strata.exe 名下，读不到按 meta.ramGB 估）。10 秒内不重读
  let measuredAt = 0;
  const measure = async ({ force } = {}) => {
    const cur = supervisor.current();
    if (!cur?.handle?.pid || cur.phase !== 'on') return null;
    if (!force && Date.now() - measuredAt < 10_000) return null;
    measuredAt = Date.now();
    const proc = await import('./lib/proc.mjs');
    let pid = cur.handle.pid;
    if (cur.kind === 'strata') {
      // 两版的引擎都叫 strata.exe：新版的命令行在 %LOCALAPPDATA%\Strata 下
      try {
        const home = cli.releaseHome().toLowerCase();
        const v2 = !!cur.handle?.v2 || isStrata2(registry.modelAt(cur.id, cur.dep)?.strata);
        const rows = await proc.procsByName(['strata.exe']);
        pid = rows.find((r) => v2 === String(r.cmdline || '').toLowerCase().includes(home))?.pid || pid;
      } catch {}
    } else if (cur.kind === 'basalt') {
      // basalt serve 会经 Python 拉起真正的 basalt.exe 引擎子进程
      try { pid = (await basalt.enginePidOf(cur.handle)) || pid; } catch {}
    }
    const out = {};
    if (c2.vram?.processVram) { try { Object.assign(out, (await c2.vram.processVram(pid)) || {}); } catch {} }
    try {
      const ws = await proc.workingSet(pid);
      if (ws > 0) out.ramGB = Math.round(ws / 1e8) / 10;
    } catch {}
    if (out.ramGB == null && cur.kind === 'strata') { const g = registry.modelAt(cur.id, cur.dep)?.meta?.ramGB; if (g) out.ramGB = g; }
    supervisor.setMeasured(out);
    return out.dedicatedMiB != null ? out : null;
  };

  // 加载后量到的真实显存，经 C2 的 vram.calibrate 落进模型的 meta.calib
  // 校准落进量的那一份部署（试新部署时在跑的不是在用的那份）
  try { c2.vram?.configureVram?.({ saveCalib: (id, calib) => { if (!registry.model(id)) return; const c = supervisor.current(); if (c && c.id === id) registry.patchDeploy(id, c.dep || '', { meta: { calib } }); else registry.patchModel(id, { meta: { calib } }); } }); } catch {}

  const supervisor = createSupervisor({
    registry, engines: { llamacpp, strata, basalt, command, external, image: qwenImage }, state, paths, policy, downloading,
    // llama-server 从 8080 起找空端口；联调的测试实例用 LM_LLAMA_PORT_BASE 挪开（8080 是以前 dimensio 本机模型的端口，别让测试引擎占了）
    llamaPortBase: Number(process.env.LM_LLAMA_PORT_BASE) || undefined,
    onChange: () => broadcastSoon(),
    notify: (n) => { try { ctx.notify(n); } catch {} },
    log: (m) => ctx.log(m), warn: (m) => ctx.warn(m),
    notices: noticeApi,
    hooks: {
      afterLoad: async (model, { loadMs, handle, tune }) => {
        const m = await measure({ force: true });
        // 图像模型：没有估算公式，量到的显存记进 meta.calib（页面「要多少显存」用）；不自动调参
        if (model.kind === 'image') {
          if (m?.dedicatedMiB != null && registry.model(model.id)) registry.patchModel(model.id, { meta: { calib: { vramMiB: m.dedicatedMiB, sharedMiB: m.sharedMiB ?? null, loadMs, launch: model.launch, at: Date.now() } } });
          return null;
        }
        // 量到的内存（工作集）记进这份部署：部署对比表的「内存」那一格
        const patch = {};
        if (m?.ramGB > 0) patch.ramMeasuredGB = m.ramGB;
        if (model.kind === 'strata') {
          // Strata：显存是专家缓存吃满的，量到多少记多少；新版第一次起来记下它的 launch profile（之后认在跑的、找准备出来的文件用）
          if (m?.dedicatedMiB != null) patch.calib = { vramMiB: m.dedicatedMiB, ctx: model.launch?.ctx, kv: model.launch?.kv, vision: !!model.launch?.vision, loadMs, at: Date.now() };
          if (handle?.profile && isStrata2(model.strata) && model.strata.profile !== handle.profile) { try { registry.patchDeploy(model.id, model.dep || '', { strata: { ...model.strata, profile: handle.profile } }); } catch {} }
          return Object.keys(patch).length ? { metaPatch: patch } : null;
        }
        if (model.kind === 'basalt') {
          if (m?.dedicatedMiB != null) patch.calib = { vramMiB: m.dedicatedMiB, ctx: model.launch?.ctx, kv: model.launch?.kv, vision: !!model.launch?.vision, loadMs, at: Date.now() };
          return Object.keys(patch).length ? { metaPatch: patch } : null;
        }
        if (m && c2.vram?.calibrate) { try { await c2.vram.calibrate(model.id, model.launch, { dedicatedMiB: m.dedicatedMiB, sharedMiB: m.sharedMiB, loadMs }); } catch {} }
        // 自动调参只对 llama.cpp 在用的那份、没手动调过的：自定义命令的参数插件管不着，Strata 的专家缓存自己吃满显存
        if (!tune || !c2.autotune?.afterLoad || model.kind !== 'llamacpp') return Object.keys(patch).length ? { metaPatch: patch } : null;
        const r = await c2.autotune.afterLoad(model, { ...(m || {}), loadMs });
        return r ? { ...r, metaPatch: { ...(r.metaPatch || {}), ...patch } } : Object.keys(patch).length ? { metaPatch: patch } : null;
      },
    },
  });

  // ── 请求记录 ──
  const reqlog = createReqLog({ file: paths.requests, oldFile: paths.requestsOld, onAdd: (r) => { try { ctx.bus.toPage('request', r); } catch {} } });

  // ── 路由 ──
  const router = createRouter({ registry, supervisor, reqlog, key, log: (m) => ctx.log(m), warn: (m) => ctx.warn(m), depLabel: (rec) => engineLabel(rec, registry) });
  async function startRouter() {
    const st = state.get();
    const wanted = Number(policy().routerPort) || 8090;
    // 上次选定的端口沿用（配置里的端口没改过才算数）
    const first = st.routerPort && st.routerPortWanted === wanted ? st.routerPort : wanted;
    const port = await router.listen(first);
    if (port !== st.routerPort || st.routerPortWanted !== wanted) state.patch({ routerPort: port, routerPortWanted: wanted });
    if (port !== wanted) ctx.log(`模型路由端口 ${wanted} 被占，用 ${port}`);
    return port;
  }
  try { await startRouter(); } catch (e) { ctx.error('模型路由起不来：' + (e?.message || e)); }
  ctx.onDispose(() => router.close());

  // ── 发布 ──
  const usable = (m) => {
    if (m.pending || downloading(m.id)) return false;   // 下好了但还没点「保存」的不发布
    if (m.kind === 'external') { const h = supervisor.externalOk(m.id); return !h || h.ok; }
    if (m.kind !== 'command' && !registry.engineFor(m)) return false;
    return supervisor.missingOf(m).length === 0;
  };
  const publisher = createPublisher(ctx, () => buildSpec({
    models: registry.models(), usable, loadedId: supervisor.current()?.phase === 'on' ? supervisor.current().id : '',
    routerUrl: router.url, key: key(), members: policy().members,
  }), { warn: (m) => ctx.warn(m) });
  ctx.onDispose(() => publisher.dispose());
  // 图像服务：只在有图像模型、文件齐、这台 bridge 认 studio 接管键时发（没发 = Studio 照旧自己管）
  const imagePublisher = createPublisher(ctx, () => buildImageSpec({
    models: registry.models(), usable, loadedId: supervisor.current()?.phase === 'on' ? supervisor.current().id : '',
    imageUrl: (id) => router.imageUrl(id), key: key(), canTakeover: !!ctx.has?.('models.takeover.studio'),
  }), { warn: (m) => ctx.warn(m) });
  ctx.onDispose(() => imagePublisher.dispose());
  const publishAll = () => { publisher.sync(); imagePublisher.sync(); };

  // ── 快照（契约 5.1）──
  const estCache = new Map();
  async function estOf(m) {
    if (m.kind === 'strata' && isStrata2(m.strata)) return { total: null, ramGB: strata2Estimate(m, m.launch).ram.needGB };
    if (m.kind === 'strata') return { total: null, ramGB: strataEstimate(m, m.launch).ram.needGB };   // Strata 的显存由专家缓存吃满，看内存
    if (m.kind === 'basalt') { const be = basaltEstimate(m, m.launch); return { total: be.total, ramGB: be.ram.needGB }; }
    if (m.kind === 'image') return { total: m.meta?.calib?.vramMiB ?? null };                         // 图像模型：加载后量到的
    if (!c2.vram?.estimate || m.kind === 'external' || m.kind === 'command') return null;
    const k = m.id + JSON.stringify(m.launch) + JSON.stringify(m.files);
    if (estCache.has(k)) return estCache.get(k);
    let v = null;
    try { const e = await c2.vram.estimate(m, m.launch); v = e ? { total: Number(e.total) || 0 } : null; } catch {}
    estCache.set(k, v);
    if (estCache.size > 200) estCache.delete(estCache.keys().next().value);
    return v;
  }
  // ModelView：记录 + 状态（on / loading / off / missing / downloading / pending）+ 缺的文件 + 文件清单 + 显存估算
  const ENGINE_MODS = { llamacpp, strata, basalt, command, external, image: qwenImage };
  // 一份部署的页面视图：引擎名、对比表的数、在不在用
  async function depViews(m, gpuAvail) {
    const views = m.deploys.map((d) => registry.modelAt(m.id, d.id)).filter(Boolean);
    const files = views.map((v) => depFiles(v, ENGINE_MODS, registry, { templatesDir: paths.templates }));
    const shared = sharedInodes(files);
    const lm = state.get().loadMs || {};
    return { shared, files, list: views.map((v, i) => {
      const d = m.deploys.find((x) => x.id === v.dep);
      const llamaMax = v.kind === 'llamacpp' ? llamaMaxCtx(v, gpuAvail) : null;
      return {
        id: d.id, kind: d.kind, engine: d.engine, build: d.build || v.meta?.quant || '', launch: d.launch, userTuned: d.userTuned, ...(d.trial ? { trial: true } : {}),
        ...(d.strata ? { strata: isStrata2(d.strata) ? { family: d.strata.family, model: d.strata.model, ...(d.strata.modelPath ? { modelPath: d.strata.modelPath } : {}) } : { variant: d.strata.variant } } : {}),
        ...(d.basalt ? { basalt: d.basalt } : {}),
        active: d.id === m.active, label: engineLabel(v, registry), short: engineShort(v),
        spd: spdOf(v, { files: files[i], shared, loadMs: lm[`${m.id}@${d.id}`] ?? (d.id === m.active ? lm[m.id] : null), llamaMax }),
        ...(v.meta?.bench ? { bench: v.meta.bench } : {}),
      };
    }) };
  }
  // llama.cpp 这份按现在的参数最多放得下多少上下文（估算，余量 0.5 GB）；现在开着的那档总算放得下（它就在这么跑）
  function llamaMaxCtx(v, avail) {
    if (!c2.vram?.estimate || !avail) return null;
    const top = Math.max(v.meta?.ctxTrain || 0, v.launch?.ctx || 0, 32_768);
    let best = null;
    for (const c of [32_768, 65_536, 131_072, 196_608, 262_144, 524_288, 1_048_576]) {
      if (c > top) break;
      try { const e = c2.vram.estimate(v, { ...v.launch, ctx: c }); if (e && e.total + 512 <= avail) best = c; } catch {}
    }
    return Math.max(best || 0, v.launch?.ctx || 0) || null;
  }
  async function view(m) {
    const missing = m.kind === 'external' ? [] : supervisor.missingOf(m);
    const dl = downloads().find((d) => d.modelId === m.id && activeDl(d));
    const st = supervisor.modelState(m.id);
    // 下好了还没点「保存」的：文件齐了就是 pending（页面提示「下好了，去设置」）
    const stateName = dl ? 'downloading' : m.pending && !missing.length ? 'pending' : missing.length ? 'missing' : st;
    let fileList = [];
    try { fileList = ENGINE_MODS[m.kind]?.fileList?.(m, registry.engineFor(m), { templatesDir: paths.templates }) || []; } catch {}
    const meta = m.kind === 'strata' && m.meta?.ramGB == null && STRATA_RAM_GB[m.strata?.variant] ? { ...m.meta, ramGB: STRATA_RAM_GB[m.strata.variant] } : m.meta;
    let deploys = null;
    let tryBasalt = null;
    if (Array.isArray(m.deploys)) {
      let avail = null;
      try { const g = await gpu(); if (g?.totalMiB) avail = g.totalMiB - Math.max(0, (g.usedMiB || 0) - (supervisor.snapshot().current?.selfMiB || 0)); } catch {}
      const dv = await depViews(m, avail);
      deploys = dv.list;
      try {
        const hw = await nvSwr();
        const dirs = await modelDirs();
        tryBasalt = basaltCandidateFor(m, { registry, hw, modelDirs: dirs, availMiB: avail });
      } catch {}
      // 文件一节：和别的部署共用的那几个文件标上「和 X 那份共用」
      const others = dv.list.filter((d) => !d.active);
      fileList = fileList.map((f) => {
        const k = fileInode(f.path);
        if (!k || !dv.shared.has(k) || f.role === '引擎程序') return f;   // 引擎本体同一版本自然共用，不算「几份部署共用的文件」
        const with_ = others.filter((d, i) => dv.files[m.deploys.findIndex((x) => x.id === d.id)]?.some((g) => fileInode(g.path) === k)).map((d) => d.short);
        return with_.length ? { ...f, sharedWith: [...new Set(with_)] } : f;
      });
    }
    return {
      ...m, meta,
      ...(m.external?.apiKey ? { external: { ...m.external, apiKey: '••••' } } : {}),
      ...(deploys ? { deploys, engineLabel: engineLabel(m, registry), tryOn: candidates?.view(m.id) || null, ...(tryBasalt ? { tryBasalt } : {}) } : {}),
      state: stateName, missing, fileList,
      ...(m.kind === 'image' ? { canDeleteFiles: imageCanDelete(m) } : {}),   // 插件自己装的才能连文件删（迁移来的是 Studio 原来的目录）
      ...(dl ? { download: { id: dl.id, pct: dl.pct ?? 0 } } : {}),   // pct 0–100
      est: (await estOf(m)) || { total: null },
    };
  }
  // 页面显示的「借了系统内存」：按 autotune 的基线口径算（C2 不在就按 650 MiB 基线 + 300 MiB 余量）
  // Strata / Basalt 不算：它们的专家权重 / PLE 表常驻锁页系统内存（WDDM 记成显卡共享占用），那是设计如此、不是溢出
  const spillOf = (cur) => {
    const m = registry.model(cur.id);
    if (['strata', 'basalt'].includes(m?.kind || cur.kind)) return 0;
    if (c2.autotune?.spillOf) return c2.autotune.spillOf(m, cur.sharedMiB);
    const base = m?.meta?.autotune?.baseSharedMiB ?? 650;
    return cur.sharedMiB > base + 300 ? Math.round(cur.sharedMiB - base) : 0;
  };
  const othersSwr = swr(() => c2.vram.otherProcs({ excludePids: [supervisor.snapshot().current?.pid, supervisor.current()?.handle?.wrapper, supervisor.current()?.handle?.launcher].filter(Boolean) }), 15_000);
  async function snapshot() {
    const s = supervisor.snapshot();
    let g = await gpu();
    if (g && (!g.totalMiB || g.backend === 'none')) g = null;
    let others = [];
    if (g && c2.vram?.otherProcs) { try { others = (await othersSwr()) || []; } catch {} }
    let ram = null;
    if (c2.vram?.ramInfo) { try { ram = await c2.vram.ramInfo(); } catch {} }
    if (!ram) { const os = await import('node:os'); ram = { totalGB: Math.round(os.totalmem() / 1073741824 * 10) / 10, usedGB: Math.round((os.totalmem() - os.freemem()) / 1073741824 * 10) / 10 }; }
    if (s.current?.phase === 'on' && Date.now() - measuredAt >= 10_000) measure().then((m) => { if (m) broadcastSoon(); }).catch(() => {});   // 后台量，量到了再推
    let quickstart = null;
    try { quickstart = setup.quickstart?.() ?? c2.quickstart?.snapshot?.() ?? null; } catch {}
    let latest = null;
    try { latest = setup.latestEngine?.() ?? null; } catch {}
    // 指向某个模型的提示条：模型已经移除了就不再显示（撤销移除后又回来）
    const notes = [...notices.values()].filter((n) => !/^model:/.test(n.action?.open || '') || registry.model(n.action.open.slice(6)));
    if (s.lastError) notes.push({ id: 'last-error', level: 'warn', text: s.lastError.message, ...(registry.model(s.lastError.id) ? { action: { label: '看看', open: `model:${s.lastError.id}` } } : {}) });
    return {
      gpu: g ? { name: g.name, totalMiB: g.totalMiB, usedMiB: g.usedMiB, backend: g.backend, others } : null,
      ram,
      current: s.current ? { id: s.current.id, ...(s.current.dep ? { dep: s.current.dep, depLabel: engineLabel(registry.modelAt(s.current.id, s.current.dep) || {}, registry) } : {}), phase: s.current.phase, pct: s.current.pct, reason: s.current.reason, by: s.current.by, since: s.current.since, ...(s.current.selfMiB != null ? { selfMiB: s.current.selfMiB } : {}), ...(s.current.sharedMiB != null ? { sharedMiB: s.current.sharedMiB, spillMiB: spillOf(s.current) } : {}), ...(s.current.ramGB != null ? { ramGB: s.current.ramGB } : {}), inflight: s.current.inflight, kind: s.current.kind, ...(s.current.gen ? { gen: s.current.gen } : {}) } : null,
      queue: s.queue,
      lastUse: s.lastUse,
      policy: policy(),
      models: await Promise.all(registry.models().map(view)),
      engines: registry.engines(),
      currentEngine: registry.currentEngine(),
      strataDefault: registry.strataCurrent(),
      basaltDefault: registry.basaltCurrent?.() || '',
      basaltHw: basaltBin.checkBlackwell((await nvSwr().catch(() => null)) || {}),
      downloads: downloads(),
      router: { url: router.url, port: router.port, keyTail: key().slice(-4) },
      today: reqlog.today(),
      multiUser: !!ctx.runtime?.multiUser,
      quickstart,
      notices: notes,
      ...(latest ? { latest } : {}),
    };
  }

  // 状态变了：推页面、刷新状态块、更新发布（合并到 200 ms 一次）
  let bTimer = null;
  let alive = true;
  function broadcastSoon() {
    if (bTimer || !alive) return;
    bTimer = setTimeout(async () => {
      bTimer = null;
      if (!alive) return;
      publishAll();
      try { ctx.status.refresh(); } catch {}
      try { ctx.bus.toPage('state', await snapshot()); } catch (e) { ctx.warn('推状态出错：' + (e?.message || e)); }
    }, 200);
  }
  registry.onChange(() => { broadcastSoon(); candidates?.refreshSoon(); });

  // ── 测速：经自己的路由跑三句，取速度（引擎报的；新版 Strata 不报，路由按首字与结束时间算）──
  //   一句不思考的中文（首字、生成）、一句开思考的小题（开思考时的生成）、一段约 8000 token 的长文（读入）。
  //   name 可以点名一份部署（`<id>@<部署>`，试新部署时用）。
  async function chatOnce(name, body, { signal } = {}) {
    if (!router.port) throw new LmError('local_model_unavailable', '模型路由没起来');
    const t0 = Date.now();
    const r = await fetch(`${router.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key()}`, 'x-bridge-agent': 'bench' },
      body: JSON.stringify({ model: name, stream: true, stream_options: { include_usage: true }, ...body }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]) : AbortSignal.timeout(30 * 60_000),
    });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j?.error?.message || `请求失败（${r.status}）`), { status: r.status }); }
    const text = await r.text();
    const { sseWatcher } = await import('./lib/reqlog.mjs');
    const w = sseWatcher(); w.feed(text); const d = w.done();
    if (d.error) throw Object.assign(new Error(d.error.message || '请求失败'), { status: 502 });
    const last = reqlog.last();
    let content = '';
    for (const line of text.split(/\r?\n/)) { if (!line.startsWith('data:')) continue; try { const j = JSON.parse(line.slice(5)); content += j?.choices?.[0]?.delta?.content || ''; } catch {} }
    return { ttft: last?.ttftMs ?? (d.firstAt ? d.firstAt - t0 : null), pfTps: last?.pfTps ?? d.usage.pfTps, genTps: last?.genTps ?? d.usage.genTps, inT: last?.inT ?? d.usage.inT, content, ms: Date.now() - t0 };
  }
  async function bench(name, { signal } = {}) {
    const a = await chatOnce(name, { max_tokens: 200, chat_template_kwargs: { enable_thinking: false }, messages: [{ role: 'user', content: '用三句话介绍一下你自己。' }] }, { signal });
    let think = null;
    try { think = (await chatOnce(name, { max_tokens: 600, reasoning_effort: 'high', messages: [{ role: 'user', content: '一个水池有甲乙两个进水管和丙一个出水管。单开甲 6 小时注满，单开乙 8 小时注满，单开丙 12 小时放空。三管齐开，几小时注满？' }] }, { signal })).genTps; } catch {}
    let long = null;
    try {
      const { buildHaystack } = await import('./lib/accept.mjs');
      long = await chatOnce(name, { max_tokens: 8, chat_template_kwargs: { enable_thinking: false }, messages: [{ role: 'user', content: buildHaystack(8000, 'bench-' + Date.now().toString(36)) + '\n\n用一个词回答：上面这段讲的是什么？' }] }, { signal });
    } catch {}
    return { ttft: a.ttft, decode: a.genTps, ...(think ? { think } : {}), prefill: long?.pfTps ?? a.pfTps, prefillTokens: long?.inT || 0 };
  }
  // 长文里找暗号：上下文开到 20 万以上的部署试一次真读满（试新部署时用）
  async function needle(name, tokens, { signal, onProgress } = {}) {
    const { buildHaystack } = await import('./lib/accept.mjs');
    const secret = `青石板-${Math.floor(1000 + Math.random() * 9000)}`;
    const t0 = Date.now();
    const tick = onProgress ? setInterval(() => onProgress(Math.min(0.95, ((Date.now() - t0) / 1000) / Math.max(10, tokens / 6000))), 1000) : null;
    try {
      const r = await chatOnce(name, { max_tokens: 64, chat_template_kwargs: { enable_thinking: false }, messages: [{ role: 'user', content: buildHaystack(tokens, secret) + '\n\nThe text above contains a secret code. Reply with the code only.' }] }, { signal });
      return { pass: r.content.includes(secret), secret, answer: r.content.trim().slice(0, 80), secs: (r.ttft || r.ms) / 1000, prefillTps: r.pfTps, tokens: r.inT || tokens };
    } finally { if (tick) clearInterval(tick); }
  }

  // ── 新版 Strata 的候选与任务 ──
  candidates = createCandidates({
    registry, releaseEngine, log: (m) => ctx.log(m), onChange: () => broadcastSoon(),
    net: () => setup.net?.() || {},
    listFiles: (hub, repo, net) => (c2.sources?.listFiles ? c2.sources.listFiles(hub, repo, net) : Promise.reject(new Error('列仓库文件的模块不在'))),
    availMiB: () => null,
  });
  ctx.onDispose(() => candidates.dispose());
  jobs = createJobs({
    registry, supervisor, candidates, releaseEngine, detectRelease, bench, needle,
    paths, net: () => setup.net?.() || {}, modelDirs,
    emit: (type, payload) => { try { ctx.bus.toPage(type, payload); } catch {} },
    log: (m) => ctx.log(m),
    dl: () => setup.dl || null,
    publish: () => publishAll(), refresh: () => broadcastSoon(),
    fetchText: async (url, { signal } = {}) => {
      if (!c2.sources?.getText) throw new Error('下载模块不在');
      const net = setup.net?.() || {};
      return c2.sources.withRoute('github', net, (proxy) => c2.sources.getText(url, { proxy, signal }));
    },
    powershellFile: (file, { timeout } = {}) => runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { timeout }),
  });
  ctx.onDispose(() => jobs.dispose());
  candidates.refreshSoon(3000);

  // ── 页面接口 ──
  const deps = {
    ctx, registry, supervisor, reqlog, paths, state, notices: noticeApi, c2,
    publish: () => publishAll(), refresh: () => broadcastSoon(),
    snapshot, view, policy, gpu, bench, setup,
    latestEngine: () => { try { return setup.latestEngine?.() ?? null; } catch { return null; } },
    routerInfo: () => ({ url: router.url, port: router.port, key: key() }),
    emit: (type, payload) => { try { ctx.bus.toPage(type, payload); } catch {} },
    LmError,
    candidates, jobs, releaseEngine, detectRelease, cli,
  };
  const api = registerApi(ctx, deps);
  deps.route = api.route;          // C2 用同一个包装登记接口（只给主机、读 JSON 体、出错回 { error }）
  try { registerDeployApi(ctx, deps); } catch (e) { ctx.warn('挂部署接口出错：' + (e?.message || e)); }
  try { registerBasaltApi(ctx, deps); } catch (e) { ctx.warn('挂 Basalt 接口出错：' + (e?.message || e)); }
  await registerSetup(ctx, deps);
  // 图像模型的安装 / 登记（第二轮契约 3.7）
  try { registerImageApi(ctx, { ...deps, dataRoot: ctx.runtime?.dataRoot || '', afterRegister: syncImageEngine }); } catch (e) { ctx.warn('挂图像模型接口出错：' + (e?.message || e)); }

  // ── 状态块 ──
  ctx.status(() => {
    const s = supervisor.snapshot();
    const items = [{ label: '路由', value: router.url || '没起来' }, { label: '今天', value: `${reqlog.today().n} 次请求` }];
    if (s.current) {
      const r0 = registry.modelAt(s.current.id, s.current.dep || '') || registry.model(s.current.id);
      const label = r0 ? `${r0.label}${engineShort(r0) ? ` · ${engineShort(r0)}` : ''}` : s.current.id;
      if (s.current.phase === 'loading') return { tone: 'warn', text: `正在加载 ${label}（${s.current.pct}%）`, items };
      if (s.current.phase === 'unloading') return { tone: 'idle', text: `正在卸载 ${label}`, items };
      if (s.current.gen) return { tone: 'ok', text: `${whoName(s.current.gen.who)} 正在用 ${label} 生成${s.current.gen.steps ? `（第 ${s.current.gen.step} / ${s.current.gen.steps} 步）` : ''}`, items };
      const use = s.lastUse ? `，${whoName(s.lastUse.who)} 刚用过` : '';
      return { tone: 'ok', text: `在跑 ${label}${use}`, items };
    }
    if (s.lastError) return { tone: 'warn', text: `空闲。上次加载失败：${s.lastError.message}`, items };
    return { tone: 'idle', text: '空闲：显卡上没有模型', items };
  });

  // ── 配置热更新 ──
  ctx.onConfig((next, prev) => {
    if (Number(next?.routerPort) !== Number(prev?.routerPort)) {
      startRouter().then(() => broadcastSoon()).catch((e) => ctx.error('换路由端口失败：' + (e?.message || e)));
    }
    supervisor.policyChanged();
    broadcastSoon();
    return true;
  });

  // ── 停用 ──
  // 只有「停用」「卸载」才停引擎；重载 / 改配置 / 关机（或宿主没给原因）都留着，下次 apply 时认领。
  // 原因由宿主在撤销时写进 ctx.disposeReason（'disable' | 'reload' | 'config' | 'uninstall' | 'shutdown' | 'error'；老 bridge 没有 = undefined，按留着处理）
  ctx.onDispose(async () => {
    const reason = ctx.disposeReason;
    alive = false;
    if (bTimer) { clearTimeout(bTimer); bTimer = null; }
    if (reason === 'disable' || reason === 'uninstall') {
      try { await supervisor.stopAll(); } catch (e) { ctx.warn('停引擎出错：' + (e?.message || e)); }
    }
    supervisor.dispose();
  });

  publishAll();
  // 认领在跑的引擎要查进程表（Windows 上要起一次 PowerShell），放后台
  supervisor.claim().then(() => broadcastSoon()).catch((e) => ctx.warn('认领在跑的引擎出错：' + (e?.message || e)));
  broadcastSoon();
}
