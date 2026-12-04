// 图像引擎（第二轮契约 3.2）：Qwen Image 2.1，起的是 Media Studio 那份 server.py（Python、diffusers，约 31 GB 权重 + 独立 venv）。
// 接口同 lib/engines/*.mjs：start / ready / stop / running / isAlive / missingFiles / fileList，另有 target（路由转发用的地址与 Key）。
//
// 模型记录：{ kind:'image', image:{ home, port }, launch:{ dtype, offload, vaeTiling, vaeTileSize, tf32, cpuThreads } }。
//   home 下：venv/（Windows 是 venv\Scripts\python.exe）、model/（.verified.json = 权重下完并校验过）、settings.json、runtime.key。
// server.py：优先用 bridge 程序目录下 Studio 自带的那份（<programRoot>/modules/studio/local-image/server.py），
//   不在就用插件自带的副本（lib/engines/qwen-image/server.py，从 Studio 拷的，协议一致）。
//
// 起：<home>/venv/Scripts/python.exe -u server.py，环境变量 BRIDGE_LOCAL_IMAGE_HOME / BRIDGE_LOCAL_IMAGE_PORT / HF_HUB_OFFLINE / TRANSFORMERS_OFFLINE /
//   PYTHONUNBUFFERED；runtime.key 没有先生成（同 Studio 的写法）；settings.json 按登记的启动参数写（Studio 退回自管时读同一份）。
//   照第一轮的办法跳出 bridge 的进程树（lib/proc.mjs 的 launchDetached），输出进 logs/engine-<id>.log。
//   注意：Windows 上 venv 里的 python.exe 只是个转发器，真正跑 server.py 的是它拉起的子进程。所以进程号以 /health 回的 pid 为准：
//   第一次问到 /health 就把 handle.pid 换成它（原来的记进 handle.launcher），显存、内存、结束都按它来。
// 就绪：/health 的 state 是 ready（busy = 已加载、正在生成，也算就绪）；starting = 加载中；error = 失败（带 error）。
// 停：先 POST /shutdown（带 key）；409 = 正在生成，只能等它出完（每 2 秒再试，最多等 60 分钟）→ 等进程退；超时再按 PID 结束（不带 /T）。
// 认领：端口上 /health 应答、service === 'bridge-qwen-image'（Key 对得上）→ 认成在跑的，PID 取 /health 的 pid。

import path from 'node:path';
import http from 'node:http';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, readdirSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { launchDetached, alive, portFree, procInfo, killWithChildren } from '../proc.mjs';

export const SERVICE = 'bridge-qwen-image';
export const DEFAULT_PORT = 8190;
const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BUNDLED_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'qwen-image');
const BUSY_MAX_MS = 60 * 60_000;

// ── 宿主给的信息与测试钩子 ──
//   programRoot   bridge 程序目录（ctx.runtime.programRoot），找 Studio 自带的 server.py / install.ps1
//   command       测试用：(model, engine, { script, home, port }) → { exe, args } 换掉真的 python（联调实例另认环境变量 LM_IMAGE_FAKE）
//   launch        测试用：换掉 launchDetached（普通子进程，测调度不测脱离进程树）
//   busyMaxMs / exitWaitMs   测试用
const conf = { programRoot: '', command: null, launch: null, busyMaxMs: BUSY_MAX_MS, exitWaitMs: 20_000 };
export function configure(opts = {}) { Object.assign(conf, opts); return { ...conf }; }

/** Studio 自带的那份脚本目录（在就用），否则插件自带的副本目录。 */
export function scriptDirs() {
  const out = [];
  if (conf.programRoot) out.push(path.join(conf.programRoot, 'modules', 'studio', 'local-image'));
  out.push(BUNDLED_DIR);
  return out;
}
/** 找一个文件（server.py / install.ps1 …）：先 Studio 的，再插件自带的。回 { file, bundled } 或 null。 */
export function findScript(name) {
  for (const d of scriptDirs()) {
    const f = path.join(d, name);
    if (existsSync(f)) return { file: f, bundled: d === BUNDLED_DIR };
  }
  return null;
}
/** 这台引擎实际用哪份 server.py：引擎记录里写的还在就用它，否则现找。 */
export function resolveScript(engine) {
  if (engine?.script && existsSync(engine.script)) return engine.script;
  return findScript('server.py')?.file || '';
}
/** 给 engines.json 的引擎记录（index 启动时 / 登记图像模型时写一次）。 */
export function engineRecord() {
  const s = findScript('server.py');
  return { id: 'qwen-image', kind: 'qwen-image', script: s?.file || '', managed: !!s?.bundled };
}

export const pythonOf = (home) => path.join(home || '', 'venv', WIN ? 'Scripts\\python.exe' : 'bin/python');
const keyFile = (home) => path.join(home, 'runtime.key');
const settingsFile = (home) => path.join(home, 'settings.json');
export const verifiedFile = (home) => path.join(home, 'model', '.verified.json');

/** 读 Key（没有回 ''）。 */
export function readKey(home) {
  try { return readFileSync(keyFile(home), 'utf8').trim(); } catch { return ''; }
}
/** Key 不在先生成（同 Studio：32 字节十六进制，wx 防止两边同时写）。 */
export function ensureKey(home) {
  const k = readKey(home);
  if (k) return k;
  mkdirSync(home, { recursive: true });
  try { writeFileSync(keyFile(home), randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); } catch (e) { if (e?.code !== 'EEXIST') throw e; }
  return readKey(home);
}
/** 读 home/settings.json（没有 / 坏了回 null）。 */
export function readSettings(home) {
  try { const j = JSON.parse(readFileSync(settingsFile(home), 'utf8').replace(/^﻿/, '')); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; }
}
/** 写 home/settings.json（同 Studio 的 atomicSettings：先写 .tmp 再改名）。只写 Studio 认的六个键。 */
export function writeSettings(home, launch) {
  const keys = ['dtype', 'offload', 'vaeTiling', 'vaeTileSize', 'tf32', 'cpuThreads'];
  const data = {};
  for (const k of keys) if (launch?.[k] !== undefined) data[k] = launch[k];
  mkdirSync(home, { recursive: true });
  const f = settingsFile(home);
  writeFileSync(f + '.tmp', JSON.stringify(data, null, 2) + '\n');
  renameSync(f + '.tmp', f);
}

/** home 下装好没有：venv 的 python 在、权重校验过。 */
export function installed(home) {
  return !!home && existsSync(pythonOf(home)) && existsSync(verifiedFile(home));
}

/** 目录大小（字节；model/ 下几十个文件，登记时算一次记进 meta.sizeBytes）。 */
export function dirBytes(dir, depth = 0) {
  let n = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 8) n += dirBytes(p, depth + 1); } else { try { n += statSync(p).size; } catch {} }
    }
  } catch {}
  return n;
}

// ── 跟 server.py 说话 ──
/** 带 Key 打一下 server.py：{ status, json } 或 { status:0 }（连不上）。 */
export function call(port, key, method, p, { timeoutMs = 2500, body } = {}) {
  return new Promise((resolve) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { authorization: 'Bearer ' + key, ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {} resolve({ status: res.statusCode || 0, json }); });
      res.on('error', () => resolve({ status: 0, json: null }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ status: 0, json: null }));
    req.end(payload);
  });
}

/** server.py 的 /health 原样（连不上、Key 不对、不是它 → null）。 */
export async function health(model, { port, timeoutMs } = {}) {
  const home = model?.image?.home;
  const key = home && readKey(home);
  if (!key) return null;
  const r = await call(port || model.image.port || DEFAULT_PORT, key, 'GET', '/health', { timeoutMs });
  if (r.status !== 200 || r.json?.service !== SERVICE) return null;
  return r.json;
}

// ── 引擎接口 ──
export function requiredFiles(model, engine) {
  const home = model?.image?.home || '';
  if (!home) return [];
  return [pythonOf(home), verifiedFile(home), resolveScript(engine) || path.join(BUNDLED_DIR, 'server.py')];
}

export function missingFiles(model, engine) {
  if (!model?.image?.home) return ['（没有填模型目录）'];
  if (!resolveScript(engine)) return ['（找不到 server.py）'];
  return requiredFiles(model, engine).filter((p) => !existsSync(p));
}

/** 页面「文件」一节：权重目录、Python 环境、服务程序。权重的大小用登记时记下的（31 GB 的目录每次快照都去量太慢）。 */
export function fileList(model, engine) {
  const home = model?.image?.home || '';
  if (!home) return [];
  const script = resolveScript(engine);
  return [
    { role: '权重', path: path.join(home, 'model'), bytes: Number(model.meta?.sizeBytes) || 0, missing: !existsSync(verifiedFile(home)) },
    { role: 'Python 环境', path: path.join(home, 'venv'), bytes: 0, missing: !existsSync(pythonOf(home)) },
    { role: '服务程序', path: script || path.join(BUNDLED_DIR, 'server.py'), bytes: 0, missing: !script },
  ];
}

/** 路由转发用：server.py 的地址与 Key。 */
export function target(model, port) {
  return { baseUrl: `http://127.0.0.1:${port}`, apiKey: readKey(model?.image?.home || '') };
}

function commandOf(model, engine, ctx) {
  if (conf.command) return conf.command(model, engine, ctx);
  // 联调用的测试实例：LM_IMAGE_FAKE 指 test/fake-image.mjs，用 node 跑它代替真的 Python（不碰显卡）
  if (process.env.LM_IMAGE_FAKE) return { exe: process.execPath, args: [process.env.LM_IMAGE_FAKE, '--life-min', '5'] };
  return { exe: pythonOf(ctx.home), args: ['-u', ctx.script] };
}

export async function start(model, engine, { port, logFile } = {}) {
  const home = model?.image?.home;
  if (!home) throw new Error('没有填模型目录');
  const script = resolveScript(engine);
  if (!script) throw new Error('找不到 server.py');
  port = port || model.image.port || DEFAULT_PORT;
  ensureKey(home);
  writeSettings(home, model.launch || {});
  // 端口上已经有一个：是同一个 home 的 server.py（Key 对得上，比如 Studio 以前自己起的）就认领，别的程序占着就报
  if (!(await portFree(port))) {
    const h = await health(model, { port });
    if (h) { const pid = Number(h.pid) || 0; return { pid, created: await createdOf(pid), port, kind: 'image', adopted: true }; }
    throw new Error(`端口 ${port} 被别的程序占着`);
  }
  const { exe, args } = commandOf(model, engine, { script, home, port });
  const env = { BRIDGE_LOCAL_IMAGE_HOME: home, BRIDGE_LOCAL_IMAGE_PORT: String(port), HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONUNBUFFERED: '1' };
  const launch = conf.launch || launchDetached;
  const h = await launch({ exe, args, env, cwd: home, logFile, child: true });
  return { ...h, port, kind: 'image' };
}

/**
 * 'ready' | 'loading' | 'down'，或 { state:'error', error }（server.py 加载失败：进程还活着，但不会好了）。
 * opts.handle：问到 /health 的 pid 就把 handle.pid 换成它（Windows venv 的 python.exe 是转发器，见文件头）。
 */
export async function ready(port, { model, handle, timeoutMs = 1500 } = {}) {
  const h = await health(model, { port, timeoutMs });
  if (!h) return 'down';
  const pid = Number(h.pid) || 0;
  if (handle && pid && handle.pid !== pid) {
    // 换成真进程号，连它的创建时间一起记（台账靠 PID + 创建时间认进程，防进程号被复用后认错）
    if (handle.pid && !handle.launcher) { handle.launcher = handle.pid; handle.launcherCreated = handle.created || 0; }
    handle.pid = pid;
    handle.created = await createdOf(pid);
  }
  if (h.state === 'ready' || h.state === 'busy') return 'ready';
  if (h.state === 'error') return { state: 'error', error: String(h.error || '加载失败').slice(0, 300) };
  return 'loading';
}

/** 进程的创建时间（毫秒，查不到 0）。 */
export async function createdOf(pid) {
  if (!(pid > 0)) return 0;
  try { return (await procInfo([pid])).get(pid)?.created || 0; } catch { return 0; }
}

/**
 * 认领前确认台账里这条确实是自己的 server.py：/health 应答、service 对、Key 对得上（health() 已核）、pid 与台账一致。
 * 不应答 = 不是自己的（调度据此删掉这条台账，不杀、不进「加载中」）。
 */
export async function confirm(model, entry) {
  const h = await health(model, { port: entry?.port || model?.image?.port || DEFAULT_PORT });
  return !!h && Number(h.pid) === Number(entry?.pid);
}

export function isAlive(handle) {
  return alive(handle?.pid);
}

/**
 * 停。opts：
 *   model
 *   onBusy(true|false)   server.py 正在生成（/shutdown 回 409）时 onBusy(true)，等它出完；停完 onBusy(false)
 *   force                强制：只试一次 /shutdown（3 秒）；回 409 或不应答就立刻按 PID 结束（停用插件、「现在就换」、取消加载用）
 * /shutdown 回 200 才等它自己退（超时再结束）；没应答（还没起来 / 已经挂了）直接结束。
 * 按 PID 结束时连子进程一起（venv 的转发器还没换到真进程号时，server.py 是它的子进程），子进程核对创建时间，不用 /T。
 */
export async function stop(handle, { model, onBusy, force = false } = {}) {
  if (!handle) return;
  const home = model?.image?.home || handle.home || '';
  const key = home ? readKey(home) : '';
  const port = handle.port || model?.image?.port || DEFAULT_PORT;
  let waited = false;
  try {
    let accepted = false;
    if (key) {
      const end = Date.now() + (conf.busyMaxMs ?? BUSY_MAX_MS);
      for (;;) {
        const r = await call(port, key, 'POST', '/shutdown', { body: {}, timeoutMs: 3000 });
        if (r.status === 200) { accepted = true; break; }
        if (r.status !== 409 || force) break;
        if (!waited) { waited = true; try { onBusy?.(true); } catch {} }
        if (Date.now() > end) break;
        await sleep(2000);
      }
    }
    // 肯停的：等它自己退（模型在后台线程加载，/shutdown 后主线程收尾就退）；超时、不肯停、没应答 → 按 PID 结束
    if (accepted) {
      const until = Date.now() + (conf.exitWaitMs ?? 20_000);
      while (handle.pid && alive(handle.pid) && Date.now() < until) await sleep(200);
    }
    await killHandle(handle);
  } finally {
    if (waited) { try { onBusy?.(false); } catch {} }
  }
}

/** 按 PID 结束这个引擎的几个进程（真进程、转发器、cmd 外壳），各自连子进程一起；只认创建时间对得上的子进程。 */
export async function killHandle(handle) {
  for (const [pid, created] of [[handle.pid, handle.created], [handle.launcher, handle.launcherCreated], [handle.wrapper, handle.wrapperCreated]]) {
    if (pid > 0 && alive(pid)) await killWithChildren(pid, { created: created || 0 });
  }
}

/** 认在跑的：每个图像模型的端口上问 /health（Key 对得上、是 bridge-qwen-image）。[{ pid, created, port, modelId }] */
export async function running(models = []) {
  const out = [];
  for (const m of models) {
    if (m.kind !== 'image' || !m.image?.home) continue;
    const port = m.image.port || DEFAULT_PORT;
    const h = await health(m, { port });
    if (h && Number(h.pid) > 0) out.push({ pid: Number(h.pid), created: await createdOf(Number(h.pid)), port, modelId: m.id });
  }
  return out;
}
