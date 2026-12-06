// 调度（契约 4.4）：一张显卡同一时间只加载一个模型（llama.cpp / Strata / 自定义命令）；已在跑的服务不占槽。
//
// 所有「要用某个模型」的请求都排进同一条队（先来先到），由 pump() 一个地方决定下一步：
//   - 队头要的就是在跑且就绪的那个 → 队里所有要它的都放行（拿到 lease，在途计数 +1）；
//   - 队头要的是别的 → 等在途请求清零 → 卸载 → 加载 → 放行要它的；排队期间新来的、要当前模型的请求也排在切换之后（防饿死）；
//   - 自动切换关着 → 要别的模型的请求直接回 local_model_busy；按需加载关着 → 没加载的直接回 local_model_not_loaded。
// 排队超过 queueMaxMinutes → queue_timeout（目标开始加载后不再计排队时间，加载另有上限）。
// 手动「现在就换」（force）：中止在途请求，在途立刻清零。
// 空闲卸载：最后一个请求结束起计时，idleMinutes 到了、在途为 0、队里没人 → 卸载。
// 加载进度没有真进度：按上次加载用时（没有就按模型大小估）推算，95% 封顶，就绪跳 100%。
// 进程台账（state.json 的 procs）：PID + 创建时间；启动时 claim() 认领，认不出的进程不动。
// 第二轮：图像模型（kind 'image'，Qwen Image 2.1）和文本模型共用这一个槽——要加载图像时等文本模型在途清零再卸载、起图像，反之亦然；
// 图像在生成（路由上有在途的 /generate，持着 lease）时不打断，等它做完。手动「现在就换」会中止转发，但 Python 那边生成照完，
// 卸载时 /shutdown 回 409 就只能等（engines/qwen-image.mjs 的 stop），等的时候挂一条提示。
// 生成进度（第几步）由路由在转发期间每 2 秒问一次 server.py 的 /health，经 setActivity 记在 current.gen 上给页面看。
// 第三轮（0.3.0）：一个模型可以有几份部署（registry.mjs）。槽认的是「模型 + 部署」：agent 的请求要的是在用的那份（active），
// 试一份新部署时页面点名那一份（`<id>@<部署>`，或 load(id, { dep })）。换了在用的那份、模型正加载着旧的那份 → reload() 按新的那份重起。

import path from 'node:path';
import { statSync } from 'node:fs';
import { findFreePort, portFree, procInfo, verify, tailFile, alive } from './proc.mjs';

export const ERR_STATUS = {
  model_not_found: 404,
  local_model_unavailable: 502,
  local_model_busy: 409,
  local_model_not_loaded: 409,
  queue_timeout: 504,
  local_model_loading: 503,
  context_length_exceeded: 400,
  engine_error: 502,
};

export class LmError extends Error {
  constructor(type, message, extra = {}) {
    super(message);
    this.type = type;
    this.status = ERR_STATUS[type] || 500;
    Object.assign(this, extra);
  }
}

const WHO_NAME = { claude: 'Claude', dimensio: 'dimensio', codex: 'Codex', agy: 'Antigravity', studio: 'Media Studio', api: '外部脚本', page: '你' };
export const whoName = (w) => WHO_NAME[w] || String(w || '有人');
const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});
const minutes = (ms) => Math.max(1, Math.round(ms / 60_000));

/**
 * deps：
 *   registry            lib/registry.mjs
 *   engines             { llamacpp, strata, command, external }：lib/engines/*.mjs（测试里给假的）
 *   state               lib/store.mjs createStateFile（台账 procs、loadMs）
 *   paths               lib/paths.mjs dataPaths
 *   policy()            当前运行方式 { autoLoad, autoSwitch, idleMinutes, queueMaxMinutes, routerPort }
 *   downloading(id)     这个模型是不是正在下载（C2 的下载队列）
 *   onChange()          状态变了（index 据此推 state 事件、刷新状态块、更新发布）
 *   notify({ title, body, level })、log、warn
 *   notices             { set(id, notice), clear(id) }
 *   hooks.afterLoad(model, { loadMs, handle })  → { launch?, reason? }（C2 的自动调参；返回新参数就按新参数重起一次）
 *   pollMs / healthMs / maxLoadMs / llamaPortBase   测试用
 */
export function createSupervisor(deps) {
  const { registry, engines, state, paths } = deps;
  const policy = () => ({ autoLoad: true, autoSwitch: true, idleMinutes: 60, queueMaxMinutes: 10, routerPort: 8090, ...(deps.policy?.() || {}) });
  const log = deps.log || (() => {});
  const warn = deps.warn || log;
  const pollMs = deps.pollMs ?? 1000;
  const maxLoadMs = deps.maxLoadMs ?? 20 * 60_000;
  const llamaPortBase = deps.llamaPortBase ?? 8080;

  let cur = null;          // { id, dep, kind, phase, handle, port, since, by, reason, loadStart, expectMs, inflight:Set, stale, cancel, selfMiB?, sharedMiB? }
  let queue = [];          // 等着的：{ id, dep, who, sub, since, resolve, reject, timer, loadAt, manual }
  let busy = false;        // 正在卸载 / 加载（异步操作进行中）
  let lastUse = null;
  let idleTimer = null;
  let healthTimer = null;
  let disposed = false;
  let lastError = null;    // 最近一次加载失败 { id, message, at }
  const extOk = new Map(); // external 模型 id → { ok, at }
  const tunedOnce = new Map();   // 模型 id → 这次运行里自动调参重起过几次
  const depOf = (rec) => rec?.dep || '';
  const isCur = (id, dep) => !!cur && cur.id === id && cur.dep === (dep || '');
  const loadKey = (id, dep) => (dep ? `${id}@${dep}` : id);
  let emitTimer = null;

  const emit = () => { try { deps.onChange?.(); } catch {} };
  // 加载中进度每秒都在变：合并到最多 1 秒推一次
  const emitSoon = () => { if (emitTimer) return; emitTimer = setTimeout(() => { emitTimer = null; emit(); }, 1000); emitTimer.unref?.(); };

  // ── 台账 ──
  const ledgerAdd = (e) => state.update((s) => { s.procs = (s.procs || []).filter((x) => x.pid !== e.pid); s.procs.push(e); return s; });
  const ledgerDel = (pid) => state.update((s) => { s.procs = (s.procs || []).filter((x) => x.pid !== pid); return s; });
  // 引擎就绪后真正干活的进程号变了（图像引擎：venv 的 python.exe 转发器 → 它拉起的 server.py 进程）：台账跟着换
  const ledgerFix = (handle, modelId) => {
    if (!handle?.launcher || !handle.pid) return;
    state.update((s) => {
      s.procs = (s.procs || []).map((x) => (x.pid === handle.launcher && x.modelId === modelId ? { ...x, pid: handle.pid, created: handle.created || 0, launcher: handle.launcher, launcherCreated: handle.launcherCreated || 0 } : x));
      return s;
    });
  };

  function engineMod(kind) {
    const m = engines[kind];
    if (!m) throw new LmError('local_model_unavailable', `不认识的引擎类型 ${kind}`);
    return m;
  }

  function missingOf(rec) {
    if (!rec) return [];
    try {
      const mod = engines[rec.kind];
      if (!mod?.missingFiles) return [];
      return mod.missingFiles(rec, registry.engineFor(rec), { templatesDir: paths?.templates });
    } catch (e) { return [String(e?.message || e)]; }
  }

  function expectMsOf(rec) {
    const lm = state.get().loadMs || {};
    const known = lm[loadKey(rec.id, depOf(rec))] ?? lm[rec.id] ?? rec.meta?.calib?.loadMs;
    if (Number.isFinite(known) && known > 0) return known;
    if (rec.kind === 'strata') return 120_000;
    if (rec.kind === 'basalt') return 25_000;
    if (rec.kind === 'image') return 90_000;   // Qwen Image 2.1：起 Python、读 31 GB 权重进内存，按模型卸载约一分半
    let size = rec.meta?.sizeBytes || 0;
    if (!size && rec.files?.model) { try { size = statSync(rec.files.model).size; } catch {} }
    // 冷读盘约 1.5 GB/s，加上进程起来、显存分配的固定开销
    return size ? Math.round(size / 1.5e9 * 1000) + 4000 : 8000;
  }

  function pctOf(c) {
    if (!c) return 0;
    if (c.phase === 'on') return 100;
    if (c.phase !== 'loading') return c.pct || 0;
    // Basalt 的 /health 直接回真实加载百分比
    if (typeof c.handle?.loadPct === 'number' && Number.isFinite(c.handle.loadPct) && c.handle.loadPct > 0) {
      return Math.min(99, Math.round(c.handle.loadPct));
    }
    return Math.min(95, Math.round(((Date.now() - c.loadStart) / Math.max(1000, c.expectMs)) * 100));
  }

  // ── lease：放行一个请求 ──
  function acquire(rec, w, whoNow) {
    const ac = new AbortController();
    const lease = {
      id: rec.id, who: w?.who || whoNow || 'api', ac, signal: ac.signal, released: false, model: rec,
      waitedMs: w ? Date.now() - w.since : 0,
      loadMs: w?.loadAt ? Date.now() - w.loadAt : 0,
      target: targetOf(rec),
      release: () => release(lease),
    };
    if (rec.kind !== 'external' && isCur(rec.id, depOf(rec))) {
      cur.inflight.add(lease);
      clearIdle();
    }
    if (lease.who !== 'page') lastUse = { who: lease.who, at: Date.now() };   // 页面上手动加载 / 重载不算「有人用过」
    return lease;
  }

  function release(lease) {
    if (lease.released) return;
    lease.released = true;
    if (lease.who !== 'page') lastUse = { who: lease.who, at: Date.now() };
    if (cur && cur.inflight.delete(lease)) {
      if (!cur.inflight.size) { resetIdle(); pump(); }
    }
    emit();
  }

  function targetOf(rec) {
    if (rec.kind === 'external') return { baseUrl: rec.external.baseUrl, apiKey: rec.external.apiKey || '' };
    const port = isCur(rec.id, depOf(rec)) ? cur.port : 0;
    // 图像引擎：server.py 的根地址（/health、/generate）+ 它的 runtime.key
    if (engines[rec.kind]?.target) return engines[rec.kind].target(rec, port);
    return { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '' };
  }

  // ── 空闲卸载 ──
  function clearIdle() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } }
  function resetIdle() {
    clearIdle();
    const mins = Number(policy().idleMinutes) || 0;
    if (!cur || cur.phase !== 'on' || cur.inflight.size || queue.length || mins <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!cur || cur.phase !== 'on' || cur.inflight.size || queue.length || busy) return;
      log(`「${cur.id}」${mins} 分钟没人用，卸载`);
      runExclusive(() => unloadInternal('idle')).catch((e) => warn('空闲卸载出错：' + (e?.message || e)));
    }, mins * 60_000);
    idleTimer.unref?.();
  }

  // ── 排队 ──
  function removeWaiter(w) {
    const i = queue.indexOf(w);
    if (i >= 0) queue.splice(i, 1);
    if (w.timer) { clearTimeout(w.timer); w.timer = null; }
  }

  function enqueue(rec, { who, sub, signal, manual }) {
    return new Promise((resolve, reject) => {
      const w = { id: rec.id, dep: depOf(rec), who, sub, since: Date.now(), resolve, reject, timer: null, loadAt: 0, manual: !!manual };
      const qMax = (Number(policy().queueMaxMinutes) > 0 ? Number(policy().queueMaxMinutes) : 10) * 60_000;
      // 要的正是在加载的那个：不算排队（加载另有上限）
      if (isCur(rec.id, w.dep) && cur.phase === 'loading' && !cur.stale) w.loadAt = Date.now();
      else if (!manual) {
        w.timer = setTimeout(() => {
          removeWaiter(w);
          const busyNote = cur ? `本机正在跑「${labelOf(cur.id)}」，手上还有 ${cur.inflight.size} 个请求没做完` : '本机一直没空出来';
          reject(new LmError('queue_timeout', `排队超过 ${minutes(qMax)} 分钟：${busyNote}。`));
          pump(); emit();
        }, qMax);
        w.timer.unref?.();
      }
      if (signal) {
        if (signal.aborted) { reject(Object.assign(new Error('请求已取消'), { name: 'AbortError' })); return; }
        signal.addEventListener('abort', () => {
          if (!queue.includes(w)) return;
          removeWaiter(w);
          reject(Object.assign(new Error('请求已取消'), { name: 'AbortError' }));
          pump(); emit();
        }, { once: true });
      }
      queue.push(w);
      emit();
      pump();
    });
  }

  const labelOf = (id) => registry.model(id)?.label || id;

  function pump() {
    if (disposed) return;
    while (queue.length) {
      const head = queue[0];
      const T = head.id;
      const D = head.dep || '';
      const same = (x) => x.id === T && (x.dep || '') === D;
      if (isCur(T, D) && cur.phase === 'on' && !cur.stale) {
        // 队里所有要它（同一份部署）的一并放行
        const rec = registry.modelAt(T, D);
        if (!rec) { for (const w of queue.filter(same)) { removeWaiter(w); w.reject(new LmError('model_not_found', `没有这个模型：${T}`)); } continue; }
        for (const w of queue.filter(same)) { removeWaiter(w); w.resolve(acquire(rec, w)); }
        emit();
        continue;
      }
      if (busy) return;
      if (cur && cur.phase !== 'on') return;           // 加载 / 卸载中：等它结束再说
      if (cur && cur.inflight.size) return;            // 等手上的请求做完（release 会再 pump）
      busy = true;
      doSwitch(T, head.who, D).finally(() => { busy = false; emit(); pump(); });
      return;
    }
    resetIdle();
  }

  async function doSwitch(T, who, D = '') {
    try {
      if (cur) await unloadInternal(isCur(T, D) ? 'reload' : 'switch');
      await loadInternal(T, who, D);
    } catch (e) {
      const err = e instanceof LmError ? e : new LmError('local_model_unavailable', String(e?.message || e));
      lastError = { id: T, message: err.message, at: Date.now() };
      for (const w of queue.filter((x) => x.id === T && (x.dep || '') === D)) { removeWaiter(w); w.reject(err); }
    }
  }

  /** 卸载 / 加载这类整段操作：没有别的在做时才做（给空闲卸载、手动卸载用）。 */
  async function runExclusive(fn) {
    while (busy) await sleep(100);
    busy = true;
    try { return await fn(); } finally { busy = false; emit(); pump(); }
  }

  // ── 加载 ──
  async function pickPort(rec, engine) {
    const routerPort = Number(policy().routerPort) || 8090;
    const imagePorts = registry.models().filter((m) => m.kind === 'image').map((m) => m.image?.port || 8190);
    if (rec.kind === 'llamacpp') return findFreePort(llamaPortBase, { avoid: [routerPort, 8081, 8082, 8083, ...imagePorts] });
    if (rec.kind === 'basalt') return findFreePort(engine?.port || 8083, { avoid: [routerPort, 8081, 8082, ...imagePorts] });
    // 图像引擎：端口固定（默认 8190，Studio 退回自管时也用它）。被占时引擎自己判断——是同一个 home 的 server.py 就认领，别的程序才报错
    if (rec.kind === 'image') return rec.image?.port || 8190;
    const port = rec.kind === 'strata' ? (engine?.port || 8081) : rec.command?.port;
    if (!port) throw new LmError('local_model_unavailable', '没有填端口');
    if (!(await portFree(port))) {
      if (rec.kind === 'strata') deps.notices?.set('strata-port', { level: 'warn', text: `${port} 被别的程序占着，Strata 起不来`, action: { label: '体检', open: 'doctor' } });
      throw new LmError('local_model_unavailable', `端口 ${port} 被别的程序占着，起不来「${rec.label}」`);
    }
    deps.notices?.clear?.('strata-port');
    return port;
  }

  async function loadInternal(id, who, dep = '') {
    const rec = registry.modelAt(id, dep);
    if (!rec) throw new LmError('model_not_found', `没有这个模型：${id}${dep ? `@${dep}` : ''}`);
    const missing = missingOf(rec);
    if (missing.length) throw new LmError('local_model_unavailable', `「${rec.label}」缺文件：${missing.slice(0, 3).join('、')}${missing.length > 3 ? ` 等 ${missing.length} 个` : ''}`);
    const mod = engineMod(rec.kind);
    const engine = registry.engineFor(rec);
    const port = await pickPort(rec, engine);
    const logFile = paths?.engineLog ? paths.engineLog(id) : undefined;
    const expectMs = expectMsOf(rec);
    const cancel = new AbortController();
    const D = depOf(rec);
    cur = { id, dep: D, kind: rec.kind, phase: 'loading', handle: null, port, since: Date.now(), by: who, reason: rec.trial ? 'test' : who === 'page' ? 'manual' : 'request', loadStart: Date.now(), expectMs, inflight: new Set(), stale: false, cancel, pct: 0 };
    for (const w of queue) if (w.id === id && (w.dep || '') === D) { w.loadAt = w.loadAt || Date.now(); if (w.timer) { clearTimeout(w.timer); w.timer = null; } }
    emit();
    if (who && who !== 'page') {
      const secs = Math.round(expectMs / 1000);
      try { deps.notify?.({ title: `${whoName(who)} 要用 ${rec.label}，正在加载`, body: secs >= 90 ? `约 ${Math.round(secs / 60)} 分钟` : `约 ${Math.max(5, secs)} 秒`, level: 'info' }); } catch {}
    }
    log(`加载「${id}」（${rec.kind}，端口 ${port}，${whoName(who)}）`);
    let handle = null;
    try {
      handle = await mod.start(rec, engine, { port, logFile, templatesDir: paths?.templates, binRoot: paths?.bin });
      cur.handle = handle;
      ledgerAdd({ pid: handle.pid, created: handle.created || 0, ...(handle.wrapper ? { wrapper: handle.wrapper, wrapperCreated: handle.wrapperCreated || 0 } : {}), modelId: id, ...(D ? { dep: D } : {}), kind: rec.kind, port, startedAt: Date.now(), ...(handle.v2 ? { v2: true, home: handle.home } : {}), ...(handle.kind === 'basalt' ? { dir: handle.dir || '', modelFile: handle.modelFile || '' } : {}) });
      await waitReady(rec, mod, cancel.signal);
      ledgerFix(handle, id);
      const loadMs = Date.now() - cur.loadStart;
      cur.phase = 'on'; cur.pct = 100; cur.since = Date.now();
      state.update((s) => { s.loadMs = { ...(s.loadMs || {}), [loadKey(id, D)]: loadMs }; return s; });
      lastError = null;
      log(`「${id}」就绪，用时 ${Math.round(loadMs / 1000)} 秒`);
      emit();
      afterLoad(rec, loadMs);
    } catch (e) {
      const cancelled = cancel.signal.aborted;
      // 取消 / 失败：强制停（不等 server.py 慢慢收尾；没换到真进程号时连转发器的子进程一起结束）
      try { if (handle) await mod.stop(handle, { model: rec, force: true }); } catch {}
      if (handle?.pid) ledgerDel(handle.pid);
      if (handle?.launcher) ledgerDel(handle.launcher);
      if (isCur(id, D)) cur = null;
      emit();
      if (cancelled) throw new LmError('local_model_unavailable', `「${rec.label}」的加载被取消了`);
      const tail = logFile ? tailFile(logFile, 3) : [];
      const msg = e instanceof LmError ? e.message : `「${rec.label}」起不来：${e?.message || e}`;
      warn(msg + (tail.length ? `\n日志最后几行：\n${tail.join('\n')}` : ''));
      throw new LmError('local_model_unavailable', msg + (tail.length ? `（日志：${tail[tail.length - 1].slice(0, 200)}）` : ''));
    }
  }

  async function waitReady(rec, mod, signal) {
    const started = Date.now();
    const health = rec.command?.health;
    while (true) {
      if (signal?.aborted) throw new Error('取消');
      if (disposed) throw new Error('插件停用了');
      const st = await mod.ready(cur.port, { health, model: rec, handle: cur.handle });
      if (st === 'ready') return;
      if (st && typeof st === 'object' && st.state === 'error') throw new LmError('local_model_unavailable', `「${rec.label}」加载失败：${st.error}`);
      if (cur.handle && mod.isAlive && !mod.isAlive(cur.handle)) throw new LmError('local_model_unavailable', `「${rec.label}」的引擎退出了`);
      if (Date.now() - started > maxLoadMs) throw new LmError('local_model_unavailable', `「${rec.label}」加载超过 ${minutes(maxLoadMs)} 分钟还没好`);
      cur.pct = pctOf(cur);
      emitSoon();
      await sleep(pollMs, signal);
    }
  }

  // 加载好之后交给 C2 的自动调参（异步：要现量显存）。返回值：
  //   metaPatch → 合并进 meta（记下调过几次、上限，下次 plan 用）；launch → 按新参数重起一次（只对 llama.cpp）。
  // 调参自己会收敛（32k 起步只往上调一次，之后只会因借了系统内存往下降），这里另设每个模型每次运行最多 3 次重起兜底。
  function afterLoad(rec, loadMs) {
    const fn = deps.hooks?.afterLoad;
    const D = depOf(rec);
    if (!fn) return;
    const startedAt = cur?.since;
    // 量显存 / 内存（落进这份部署的 meta）照做；自动调参只对在用的那份、没手动调过的
    const tune = !rec.userTuned && !rec.trial && (tunedOnce.get(rec.id) || 0) < 3 && (!D || registry.model(rec.id)?.dep === D);
    Promise.resolve().then(() => fn(registry.modelAt(rec.id, D) || rec, { loadMs, handle: cur?.handle, tune })).then((r) => {
      const now = registry.modelAt(rec.id, D);
      if (!r || !now) return;
      if (r.metaPatch && typeof r.metaPatch === 'object') registry.patchDeploy(rec.id, D, { meta: r.metaPatch });
      if (!tune || now.userTuned) return;
      // 用户在这期间手动改了参数、或者已经换了别的模型：不再按旧测量重起
      if (!r.launch || now.kind !== 'llamacpp' || !isCur(rec.id, D) || cur.since !== startedAt || cur.phase !== 'on') {
        if (r.reason && !r.launch) log(`自动调参：「${rec.id}」${r.reason}`);
        return;
      }
      tunedOnce.set(rec.id, (tunedOnce.get(rec.id) || 0) + 1);
      log(`自动调参：「${rec.id}」${r.reason || ''}，按新参数重新加载`);
      registry.patchDeploy(rec.id, D, { launch: { ...now.launch, ...r.launch } });
      reload(rec.id);
    }).catch((e) => warn('自动调参出错：' + (e?.message || e)));
  }

  async function unloadInternal(reason, { force = false } = {}) {
    const c = cur;
    if (!c) return;
    // 强制：停用 / 卸载插件，或「现在就换」时手上有图像生成（c.forceStop）——server.py 不肯停也立刻按 PID 结束
    const hard = force || !!c.forceStop;
    c.phase = 'unloading'; c.reason = reason;
    clearIdle();
    emit();
    for (const l of c.inflight) { try { l.ac.abort(); } catch {} }
    const mod = engines[c.kind];
    const label = labelOf(c.id);
    // 图像模型正在生成时 server.py 不肯停（/shutdown 回 409）：挂一条提示，等这张图出完
    const onBusy = (on) => {
      if (on) { log(`「${c.id}」正在生成，等这张图出完再卸载`); deps.notices?.set?.('image-busy', { level: 'info', text: `${label} 正在生成图片，等这张出完再卸载 / 换模型` }); }
      else deps.notices?.clear?.('image-busy');
      emit();
    };
    try { if (c.handle) await mod?.stop(c.handle, { model: registry.modelAt(c.id, c.dep) || registry.model(c.id), onBusy, force: hard }); } catch (e) { warn('停引擎出错：' + (e?.message || e)); }
    if (c.handle?.pid) ledgerDel(c.handle.pid);
    if (c.handle?.launcher) ledgerDel(c.handle.launcher);
    c.activity = null;
    if (cur === c) cur = null;
    log(`卸载「${c.id}」（${reason}）`);
    emit();
  }

  /** 按在用的那份部署重起（改了参数、换了部署）。 */
  function reload(id) {
    if (!cur || cur.id !== id) return false;
    cur.stale = true;
    enqueue(registry.model(id), { who: 'page', manual: true }).then((l) => l.release()).catch(() => {});
    return true;
  }

  // ── 对外 ──
  async function ensure(id, { who = 'api', sub = false, signal, force = false } = {}) {
    if (disposed) throw new LmError('local_model_unavailable', '本机模型插件已停用');
    const rec = registry.find(id);
    if (!rec) throw new LmError('model_not_found', `没有这个模型：${id}`);
    if (deps.downloading?.(rec.id)) throw new LmError('local_model_unavailable', `「${rec.label}」还在下载`);
    if (rec.pending) throw new LmError('local_model_unavailable', `「${rec.label}」下好了还没保存：到 设置 › 插件 › 本机模型 里确认`);
    if (rec.kind === 'external') {
      const hit = extOk.get(rec.id);
      if (!hit || Date.now() - hit.at > 15_000 || !hit.ok) {
        const st = await engines.external.ready(rec.external.baseUrl, { apiKey: rec.external.apiKey });
        extOk.set(rec.id, { ok: st === 'ready', at: Date.now() });
        if (st !== 'ready') { emit(); throw new LmError('local_model_unavailable', `连不上「${rec.label}」（${rec.external.baseUrl}）`); }
      }
      return acquire(rec, null, who);
    }
    const missing = missingOf(rec);
    if (missing.length) throw new LmError('local_model_unavailable', `「${rec.label}」缺文件：${missing.slice(0, 3).join('、')}`);
    const D = depOf(rec);
    // 快路：就是在跑的那个（同一份部署）、没人在排队
    if (isCur(rec.id, D) && cur.phase === 'on' && !cur.stale && !queue.length) return acquire(rec, null, who);   // 快路也记上是谁（不然在途 / 最近使用都记成 api）
    const p = policy();
    const sameTarget = isCur(rec.id, D);
    const pendingSame = queue.some((w) => w.id === rec.id && (w.dep || '') === D);
    if (!sameTarget && !pendingSame && !force) {
      if (!cur && !queue.length && !busy && !p.autoLoad) throw new LmError('local_model_not_loaded', `「${rec.label}」没有加载，按需加载关着：到 设置 › 插件 › 本机模型 里加载`);
      if ((cur || queue.length) && !p.autoSwitch) {
        const running = cur ? labelOf(cur.id) : labelOf(queue[0].id);
        throw new LmError('local_model_busy', `本机正在跑「${running}」，到 设置 › 插件 › 本机模型 切换`);
      }
    }
    if (force) forceSwitch();
    return enqueue(rec, { who, sub, signal });
  }

  /** 页面「加载」：手动操作不看自动切换 / 按需加载开关，立即返回。dep：点名一份部署（试新部署用），不给 = 在用的那份。 */
  function load(id, { dep = '' } = {}) {
    const rec = registry.modelAt(id, dep);
    if (!rec) throw new LmError('model_not_found', `没有这个模型：${id}${dep ? `@${dep}` : ''}`);
    if (rec.kind === 'external') throw new LmError('local_model_unavailable', '已在跑的服务不用加载');
    if (rec.pending) throw new LmError('local_model_unavailable', `「${rec.label}」还没保存，先确认再加载`);
    const missing = missingOf(rec);
    if (missing.length) throw new LmError('local_model_unavailable', `「${rec.label}」缺文件：${missing.slice(0, 3).join('、')}`);
    if (isCur(id, depOf(rec)) && cur.phase !== 'unloading' && !cur.stale) return { ok: true, already: true };
    enqueue(rec, { who: 'page', manual: true }).then((l) => l.release()).catch((e) => { lastError = { id, message: e.message, at: Date.now() }; emit(); });
    return { ok: true };
  }

  async function unload() {
    // 先收掉页面自己发起的、还在排队的加载，免得卸完又被它拉起来
    for (const w of queue.filter((x) => x.manual)) { removeWaiter(w); w.reject(new LmError('local_model_busy', '已卸载')); }
    if (cur?.phase === 'loading') { cancelLoad(); return { ok: true }; }
    if (!cur) return { ok: true };
    await runExclusive(() => unloadInternal('manual'));
    return { ok: true };
  }

  function cancelLoad() {
    if (cur?.phase === 'loading') { cur.cancel.abort(); return true; }
    return false;
  }

  /** 现在就换：中止在途请求（它们的客户端会收到中断），切换马上进行。 */
  function forceSwitch() {
    if (!cur) return false;
    const n = cur.inflight.size;
    // 手上有图像生成：中止转发之外，server.py 那边也要立刻停（不然它画完这张才肯退）
    if (cur.kind === 'image' && n) cur.forceStop = true;
    for (const l of [...cur.inflight]) { try { l.ac.abort(); } catch {} release(l); }
    if (n) log(`强制切换：中止了 ${n} 个在途请求`);
    pump();
    return true;
  }

  function cancelQueue() {
    const n = queue.length;
    for (const w of [...queue]) { removeWaiter(w); w.reject(new LmError('local_model_busy', '切换被取消了')); }
    emit();
    resetIdle();
    return n;
  }

  function modelState(id) {
    const rec = registry.model(id);
    if (!rec) return 'off';
    if (rec.kind === 'external') { const h = extOk.get(id); return h && !h.ok ? 'off' : 'on'; }
    if (cur && cur.id === id) return cur.phase === 'on' ? 'on' : cur.phase === 'loading' ? 'loading' : 'off';
    return 'off';
  }

  function snapshot() {
    const head = queue.find((w) => !cur || w.id !== cur.id || cur.stale) || null;
    return {
      current: cur ? {
        id: cur.id, ...(cur.dep ? { dep: cur.dep } : {}), phase: cur.phase, pct: pctOf(cur), reason: cur.reason, by: cur.by, since: cur.since,
        ...(cur.selfMiB != null ? { selfMiB: cur.selfMiB } : {}), ...(cur.sharedMiB != null ? { sharedMiB: cur.sharedMiB } : {}), ...(cur.ramGB != null ? { ramGB: cur.ramGB } : {}),
        inflight: cur.inflight.size, port: cur.port, pid: cur.handle?.pid || null,
        kind: cur.kind,
        ...(cur.activity ? { gen: { ...cur.activity } } : {}),
      } : null,
      // busy 是在途条数；busyWho 是占着显卡的是谁（在途请求去重后的来源）；busyImage = 在途里有图像生成
      queue: head ? {
        who: head.who, to: head.id, busy: cur ? cur.inflight.size : 0,
        busyWho: cur ? [...new Set([...cur.inflight].map((l) => l.who))] : [],
        busyImage: !!(cur && cur.kind === 'image' && cur.inflight.size),
        since: head.since, waiting: queue.length,
      } : null,
      lastUse,
      lastError,
    };
  }

  // ── 认领在跑的引擎 ──
  async function claim() {
    const procs = state.get().procs || [];
    let info = new Map();
    try { info = await procInfo(procs.flatMap((p) => [p.pid, p.wrapper].filter(Boolean))); } catch {}
    const keep = [];
    for (const e of procs) {
      if (await verify(e, info)) keep.push(e);
      else log(`台账里的进程 ${e.pid}（${e.modelId}）已经不在了`);
    }
    state.update((s) => { s.procs = keep; return s; });
    if (cur) return snapshot();
    const models = registry.models();
    let pick = keep.find((e) => models.some((m) => m.id === e.modelId) && (!e.dep || registry.modelAt(e.modelId, e.dep)));
    // 引擎能自己确认的（图像引擎：/health 应答、Key 对、pid 一致）：确认不了就不是自己的——删掉这条台账，不杀、不进「加载中」
    if (pick) {
      const rec0 = registry.modelAt(pick.modelId, pick.dep || '');
      const m0 = rec0 && engines[rec0.kind];
      if (m0?.confirm && !(await m0.confirm(rec0, pick).catch(() => false))) {
        log(`台账里的进程 ${pick.pid}（${pick.modelId}）对不上图像服务，不认领`);
        ledgerDel(pick.pid);
        pick = null;
      }
    }
    let adopted = false;
    // 台账里没有：认一认手工 / 以前的 dimensio 面板起的（同一个模型文件的 llama-server、认得出变体的 Strata）
    if (!pick) {
      // 每一份部署都展开成自己的视图（老版 Strata 按配置文件认、llama.cpp 按模型文件认，认的可能是不在用的那份）
      const views = models.flatMap((m) => (Array.isArray(m.deploys) ? m.deploys.map((d) => registry.modelAt(m.id, d.id)) : [m])).filter(Boolean);
      outer: for (const kind of ['llamacpp', 'strata', 'basalt', 'image']) {
        const mod = engines[kind];
        if (!mod?.running || !views.some((m) => m.kind === kind)) continue;
        const engs = (kind === 'strata' || kind === 'basalt') ? registry.engines().filter((x) => x.kind === kind) : [null];
        for (const eng of engs) {
          let list = [];
          try { list = await mod.running(eng?.channel === 'release' ? models : views, eng); } catch {}
          const known = list.find((r) => r.modelId);
          if (known) { pick = { pid: known.pid, created: known.created, modelId: known.modelId, ...(known.dep ? { dep: known.dep } : {}), kind, port: known.port, startedAt: Date.now(), adopted: true, ...(eng?.channel === 'release' ? { v2: true, home: eng.dir } : {}), ...(kind === 'basalt' ? { dir: eng?.dir || known.dir || '', modelFile: known.modelFile || '' } : {}) }; adopted = true; break outer; }
          if (kind === 'strata' && list.length && eng?.channel !== 'release') deps.notices?.set('strata-port', { level: 'warn', text: `${eng?.port || 8081} 被别的程序占着（认不出在跑哪个 Strata 打包），插件不会动它`, action: { label: '体检', open: 'doctor' } });
        }
      }
    }
    if (!pick) { emit(); return snapshot(); }
    const rec = registry.modelAt(pick.modelId, pick.dep || '') || registry.model(pick.modelId);
    const mod = engines[rec.kind];
    const handle = { pid: pick.pid, created: pick.created, ...(pick.wrapper ? { wrapper: pick.wrapper, wrapperCreated: pick.wrapperCreated } : {}), ...(pick.launcher ? { launcher: pick.launcher, launcherCreated: pick.launcherCreated || 0 } : {}), port: pick.port, kind: rec.kind, ...(pick.v2 ? { v2: true, home: pick.home, adopted: true } : {}), ...(rec.kind === 'basalt' ? { dir: pick.dir || '', modelFile: pick.modelFile || '' } : {}) };
    if (adopted) ledgerAdd({ ...pick });
    let st = await mod.ready(pick.port, { health: rec.command?.health, model: rec, handle });
    if (st && typeof st === 'object') st = 'loading';   // 加载失败的：下面 waitReady 会报出来并清掉
    cur = { id: rec.id, dep: depOf(rec), kind: rec.kind, phase: st === 'ready' ? 'on' : 'loading', handle, port: pick.port, since: Date.now(), by: 'claim', reason: 'claim', loadStart: pick.startedAt || Date.now(), expectMs: expectMsOf(rec), inflight: new Set(), stale: false, cancel: new AbortController(), pct: 0 };
    log(`认领在跑的「${rec.id}」（PID ${pick.pid}，端口 ${pick.port}${adopted ? '，不是插件起的' : ''}）`);
    emit();
    if (cur.phase === 'loading') {
      busy = true;
      waitReady(rec, mod, cur.cancel.signal)
        .then(() => { if (cur?.id === rec.id) { cur.phase = 'on'; cur.pct = 100; cur.since = Date.now(); } })
        .catch((e) => { warn(`认领的「${rec.id}」没能就绪：${e?.message || e}`); if (cur?.id === rec.id) { ledgerDel(pick.pid); cur = null; } })
        .finally(() => { busy = false; emit(); pump(); });
    } else resetIdle();
    return snapshot();
  }

  /** 健康检查：在跑的引擎自己退了 → 清掉。 */
  function healthTick() {
    if (!cur || cur.phase !== 'on' || busy) return;
    const mod = engines[cur.kind];
    if (cur.handle && mod?.isAlive && !mod.isAlive(cur.handle)) {
      const id = cur.id;
      warn(`「${id}」的引擎自己退出了`);
      if (cur.handle?.pid) ledgerDel(cur.handle.pid);
      for (const l of cur.inflight) { try { l.ac.abort(); } catch {} }
      cur = null;
      lastError = { id, message: `「${labelOf(id)}」的引擎自己退出了`, at: Date.now() };
      emit();
      pump();
    }
  }
  if (deps.healthMs !== 0) { healthTimer = setInterval(healthTick, deps.healthMs || 15_000); healthTimer.unref?.(); }

  /** 停用 / 卸载插件：停掉在跑的引擎。 */
  async function stopAll() {
    cancelQueue();
    if (cur?.phase === 'loading') cur.cancel.abort();
    while (busy) await sleep(100);
    if (cur) await unloadInternal('disable', { force: true });
  }

  /**
   * 卸载并等到底（移除模型、删文件前用）：取消加载 / 卸载 → 等槽空出来 → 确认引擎进程都退了（最多 timeoutMs）。
   * 回 { ok, note }；ok 为假 = 没能确认进程已退，调用方别删文件。
   */
  async function unloadWait(id, { timeoutMs = 60_000 } = {}) {
    const end = Date.now() + timeoutMs;
    const pids = new Set();
    const note = () => { const h = cur?.handle; if (cur?.id === id && h) for (const p of [h.pid, h.launcher, h.wrapper]) if (p > 0) pids.add(p); };
    for (const w of queue.filter((x) => x.id === id && x.manual)) { removeWaiter(w); w.reject(new LmError('local_model_busy', '模型被移除了')); }
    note();
    if (cur?.id === id) {
      if (cur.phase === 'loading') cancelLoad();
      else if (cur.phase === 'on') { while (busy && Date.now() < end) { note(); await sleep(100); } if (cur?.id === id && cur.phase === 'on') await runExclusive(() => unloadInternal('remove', { force: true })); }
    }
    while (cur?.id === id && Date.now() < end) { note(); await sleep(100); }
    if (cur?.id === id) return { ok: false, note: `「${labelOf(id)}」${timeoutMs / 1000} 秒内没卸下来` };
    while ([...pids].some((p) => alive(p)) && Date.now() < end) await sleep(100);
    if ([...pids].some((p) => alive(p))) return { ok: false, note: `「${labelOf(id)}」的引擎进程 ${timeoutMs / 1000} 秒内没退` };
    return { ok: true, note: '' };
  }

  /** 插件撤掉（不停引擎）：清定时器，排队的回一句话。 */
  function dispose() {
    disposed = true;
    clearIdle();
    if (healthTimer) clearInterval(healthTimer);
    if (emitTimer) clearTimeout(emitTimer);
    for (const w of [...queue]) { removeWaiter(w); w.reject(new LmError('local_model_unavailable', '本机模型插件停用了')); }
    if (cur?.phase === 'loading') cur.cancel.abort();
  }

  /** 图像生成进度（路由转发期间问 server.py 的 /health 得来）：{ who, step, steps, phase, batchIndex, count }；null = 没在生成。 */
  function setActivity(id, act) {
    if (!cur || cur.id !== id) return;
    const next = act ? { who: act.who || 'api', step: Number(act.step) || 0, steps: Number(act.steps) || 0, phase: String(act.phase || ''), batchIndex: Number(act.batchIndex) || 1, count: Number(act.count) || 1 } : null;
    if (JSON.stringify(next) === JSON.stringify(cur.activity || null)) return;
    cur.activity = next;
    emitSoon();
  }

  /** 这个模型是不是在排队（等显卡空出来）。 */
  function waiting(id) { return queue.some((w) => w.id === id); }

  function setMeasured(m) {
    if (!cur) return;
    if (m?.dedicatedMiB != null) cur.selfMiB = m.dedicatedMiB;
    if (m?.sharedMiB != null) cur.sharedMiB = m.sharedMiB;
    if (m?.ramGB != null) cur.ramGB = m.ramGB;
  }

  return {
    ensure, load, unload, unloadWait, cancelLoad, forceSwitch, cancelQueue, reload, claim, stopAll, dispose,
    snapshot, modelState, missingOf, setMeasured, setActivity, waiting, healthTick,
    policyChanged: () => { resetIdle(); emit(); },
    current: () => (cur ? { id: cur.id, dep: cur.dep || '', phase: cur.phase, port: cur.port, handle: cur.handle, kind: cur.kind } : null),
    externalOk: (id) => extOk.get(id) || null,
    noteExternal: (id, ok) => extOk.set(id, { ok, at: Date.now() }),
    _queue: () => queue.map((w) => ({ id: w.id, who: w.who })),
  };
}
