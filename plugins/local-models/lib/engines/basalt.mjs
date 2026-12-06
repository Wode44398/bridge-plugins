// Basalt 引擎（jesdga95/basalt，NVIDIA Blackwell sm_120+ / CUDA 13 / Python 3.12+）：
//   起：脱离进程树跑 `bin/basalt serve --model <file.basalt> --host 127.0.0.1 --port <port> ...`
//       （basalt serve 自动选用同目录的 .venv Python 起 serve.server，再拉起真正的 basalt 引擎子进程）。
//   探：GET /health —— 注意！Basalt 启动后 /health 会立刻回 HTTP 200，加载中带 loaded:false, loading:true, percent:0..100；
//       只有 loaded === true 才算就绪！顺便把真实 percent 记在 handle.loadPct 上给进度条用。
//   停：先按 PID 结束 basalt serve，再精确清理同一引擎目录 / 端口上的 python serve.server 与 basalt / basalt-vision 子进程（绝不用 blind taskkill /T）。
//   认：按 serve.server 或 basalt serve 命令行里的 --model 与 --port 对上登记表里的部署。
// 接口同 lib/engines/*.mjs：start / ready / stop / isAlive / running / missingFiles / fileList。

import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { launchDetached, killPid, procsByName, alive, tailFile } from '../proc.mjs';
import { splitArgs } from './llamacpp.mjs';
import { EXE_NAME, exeIn, venvPython, extraEnvForCuda, kvOptionsFor } from '../basaltbin.mjs';

const WIN = process.platform === 'win32';
const VISION_EXE = WIN ? 'basalt-vision.exe' : 'basalt-vision';
const PY_EXES = WIN ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (p) => String(p || '').replace(/\//g, '\\').toLowerCase();

export function exeOf(engine) {
  return engine?.exe || exeIn(engine?.dir || '');
}
export function pythonOf(engine) {
  return engine?.python || venvPython(engine?.dir || '');
}

/** 拼 `basalt serve` 参数。注意：不认识的按模型专属参数会直接让 Basalt 拒启，所以按 model.basalt 能力精确传参。 */
export function buildArgs(model, engine, { port } = {}) {
  const l = model.launch || {};
  const f = model.files || {};
  const b = model.basalt || {};
  const a = ['serve', '--model', f.model, '--alias', model.id, '--host', '127.0.0.1', '--port', String(port || engine?.port || 8083)];

  if (l.ctx) a.push('--max-context', String(l.ctx));
  const allowedKv = kvOptionsFor(b);
  const kv = l.kv && allowedKv.includes(l.kv) ? l.kv : allowedKv[0];
  if (kv) a.push('--kv', kv);

  // 识图：默认 off；dynamic 借用专家缓存末尾槽位，平时零显存占用
  const hasVision = b.hasVision !== false;
  if (l.vision && hasVision) a.push('--vision', 'dynamic');
  else a.push('--vision', 'off');

  // 投机解码：auto = 用包默认（单卡 Qwen4 默认 DFlash 2，Flash-Next 默认 MTP）
  const dr = String(l.drafter || 'auto');
  if (dr === 'off') a.push('--spec', '0');
  else if (dr === 'mtp' && b.hasMtp !== false) a.push('--drafter', 'mtp');
  else if (dr === 'dflash2' && b.hasDflash2) a.push('--drafter', 'dflash2');

  // n-gram / PLE 表（仅 Qwen4 等带 PLE 表的模型传，避免别的架构拒启）
  if (b.hasPle && (l.pleIo === 'ram' || l.pleIo === 'direct')) {
    a.push('--ple-io', l.pleIo);
  }

  // 连续批处理并发上限（v0.7.0 移除了 --batch / --slots / parallel，改用 --max-running 1..64；0 = 自动默认）
  const mr = Number(l.maxRunning) || 0;
  if (mr > 0) a.push('--max-running', String(Math.min(64, Math.max(1, Math.round(mr)))));

  // 自动把 max_tokens 夹到剩余上下文，防止 agent 首轮估算偏大时直接 400（提示词本身超长依然 400）
  if (l.fitMaxTokens !== false) a.push('--fit-max-tokens');

  // 默认采样（请求里带了时以请求为准）
  const s = model.sampling || {};
  if (s.temperature != null) a.push('--temperature', String(s.temperature));
  if (s.top_p != null) a.push('--top-p', String(s.top_p));
  if (s.top_k != null) a.push('--top-k', String(s.top_k));
  if (s.min_p != null) a.push('--min-p', String(s.min_p));

  if (l.extra) a.push(...splitArgs(l.extra));
  return a;
}

export function requiredFiles(model, engine) {
  const out = [exeOf(engine), pythonOf(engine), model?.files?.model];
  return out.filter(Boolean);
}

export function missingFiles(model, engine) {
  if (!engine) return ['（没有可用的 Basalt 引擎）'];
  const out = [];
  const exe = exeOf(engine);
  const py = pythonOf(engine);
  const mf = model?.files?.model;
  if (!exe || !existsSync(exe)) out.push(exe || '（basalt 可执行文件）');
  if (py && !existsSync(py)) out.push(py);
  if (!mf || !existsSync(mf)) out.push(mf || '（.basalt 模型文件）');
  return out;
}

export async function start(model, engine, { port, logFile, binRoot = '' } = {}) {
  const exe = exeOf(engine);
  const p = port || engine?.port || 8083;
  const args = buildArgs(model, engine, { port: p });
  const env = extraEnvForCuda(binRoot);
  const h = await launchDetached({
    exe, args,
    cwd: engine?.dir || path.dirname(path.dirname(exe)),
    env,
    logFile,
    child: false,
  });
  return { ...h, port: p, kind: 'basalt', dir: engine?.dir || '', modelFile: model?.files?.model || '', logFile: logFile || '', loadPct: null };
}

/** 查同一端口上的 serve.server Python 进程与其拉起的 basalt 引擎子进程。 */
export async function findWorkers({ port, dir = '', modelFile = '' } = {}) {
  const [pyRows, engRows] = await Promise.all([
    procsByName(PY_EXES).catch(() => []),
    procsByName([EXE_NAME, VISION_EXE]).catch(() => []),
  ]);
  const dLow = dir ? norm(path.resolve(dir)) : '';
  const mLow = modelFile ? norm(path.resolve(modelFile)) : '';
  const portRe = port ? new RegExp(`--port"?\\s+"?${Number(port)}\\b`) : null;
  const servers = pyRows.filter((r) => {
    const cl = norm(r.cmdline);
    if (!/serve\.server|serve\\server\.py/.test(cl)) return false;
    if (portRe && !portRe.test(r.cmdline || '')) return false;
    if (dLow && !cl.includes(dLow)) return false;
    return true;
  });
  const srvPids = new Set(servers.map((s) => s.pid));
  const launchers = engRows.filter((r) => {
    const cl = norm(r.cmdline);
    if (!/\bserve\b/.test(cl)) return false;
    if (portRe && !portRe.test(r.cmdline || '')) return false;
    if (dLow && !cl.includes(dLow)) return false;
    return true;
  });
  const workers = engRows.filter((r) => {
    if (srvPids.has(r.ppid)) return true;
    const cl = norm(r.cmdline);
    if (/\bserve\b/.test(cl)) return false;
    if (mLow && cl.includes(mLow)) return true;
    if (dLow && cl.includes(dLow) && !launchers.some((x) => x.pid === r.pid)) return true;
    return false;
  });
  return { launchers, servers, workers };
}

/** 找真正占显存/内存的 basalt 引擎子进程 PID（用于 measure()）。 */
export async function enginePidOf(handle) {
  if (!handle) return null;
  const { workers, servers } = await findWorkers({ port: handle.port, dir: handle.dir, modelFile: handle.modelFile }).catch(() => ({ workers: [], servers: [] }));
  const main = workers.find((w) => !/vision/i.test(w.name || '')) || workers[0] || servers[0];
  return main?.pid || handle.pid || null;
}

export async function ready(port, { timeoutMs = 1500, handle } = {}) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (r.status === 503) return 'loading';
    if (r.ok) {
      let j = null;
      try { j = await r.json(); } catch {}
      if (j && typeof j === 'object') {
        if (typeof j.percent === 'number' && Number.isFinite(j.percent) && handle) {
          handle.loadPct = Math.max(0, Math.min(99, Math.round(j.percent)));
        }
        if (j.loaded === true) {
          if (handle) handle.loadPct = 100;
          return 'ready';
        }
        if (j.loading === true || j.loaded === false) return 'loading';
      }
      return 'ready';
    }
    return 'down';
  } catch {
    if (handle?.logFile && handle.pid && !alive(handle.pid)) {
      const lines = tailFile(handle.logFile, 8).map((l) => l.trim()).filter(Boolean);
      const errLine = [...lines].reverse().find((l) => /error:|refused|traceback|fatal|not supported|unknown/i.test(l)) || lines.at(-1);
      if (errLine) return { state: 'error', error: errLine.slice(0, 360) };
    }
    return 'down';
  }
}

export function isAlive(handle) {
  return alive(handle?.pid);
}

export async function stop(handle) {
  if (!handle) return;
  const { launchers, servers, workers } = await findWorkers({ port: handle.port, dir: handle.dir, modelFile: handle.modelFile }).catch(() => ({ launchers: [], servers: [], workers: [] }));
  // 先停最外层（launcher / handle.pid / wrapper），再停 Python server，最后补杀引擎子进程，确保显卡和端口彻底释放
  const first = [...new Set([handle.pid, handle.wrapper, ...launchers.map((x) => x.pid)].filter((p) => p > 0))];
  for (const p of first) if (alive(p)) await killPid(p);
  const rest = [...new Set([...servers.map((x) => x.pid), ...workers.map((x) => x.pid)].filter((p) => p > 0 && !first.includes(p)))];
  for (let i = 0; i < 12 && rest.some((p) => alive(p)); i++) await sleep(200);
  for (const p of rest) if (alive(p)) await killPid(p);
}

/** 认在跑的 Basalt 服务：[{ pid, created, port, modelFile, modelId?, dep? }]。 */
export async function running(models = [], engine = null) {
  const dLow = engine?.dir ? norm(path.resolve(engine.dir)) : '';
  const rows = await procsByName([EXE_NAME, ...PY_EXES]).catch(() => []);
  const out = [];
  const seenPort = new Set();
  for (const r of rows) {
    const cl = r.cmdline || '';
    const isServe = /\bbasalt(?:\.exe)?"?\s+serve\b/i.test(cl) || /serve\.server/i.test(cl);
    if (!isServe) continue;
    if (dLow && !norm(cl).includes(dLow)) continue;
    const fm = /(?:--model|\bserve)\s+("([^"]+\.basalt)"|(\S+\.basalt))/i.exec(cl);
    const modelFile = fm ? (fm[2] || fm[3]) : '';
    if (!modelFile) continue;
    const port = Number(/--port\s+"?(\d+)/.exec(cl)?.[1]) || engine?.port || 8083;
    if (seenPort.has(port)) continue;
    seenPort.add(port);
    const hit = models.find((x) => x.kind === 'basalt' && x.files?.model && norm(path.resolve(x.files.model)) === norm(path.resolve(modelFile)));
    out.push({
      pid: r.pid, created: r.created || 0, port, modelFile,
      dir: engine?.dir || '',
      ...(hit ? { modelId: hit.id, ...(hit.dep ? { dep: hit.dep } : {}) } : {}),
    });
  }
  return out;
}

const sizeOf = (f) => { try { return statSync(f).size; } catch { return 0; } };

/** 页面「文件」一节：单文件 .basalt 包。 */
export function fileList(model) {
  const p = model?.files?.model;
  if (!p) return [];
  const b = model.basalt || {};
  const inside = ['权重', '分词'];
  if (b.hasVision) inside.push('识图');
  if (b.hasDflash2) inside.push('DFlash 2');
  else if (b.hasMtp) inside.push('MTP');
  if (b.hasPle) inside.push('n-gram 表');
  return [{
    role: '打包文件',
    path: p,
    bytes: sizeOf(p),
    missing: !existsSync(p),
    note: `单文件含${inside.join('、')}`,
  }];
}
