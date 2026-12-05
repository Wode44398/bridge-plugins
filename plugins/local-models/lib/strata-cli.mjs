// 新版 Strata（0.2.28 起的官方发行版，装在 %LOCALAPPDATA%\Strata）的命令行：找程序、拿版本、跑命令取 JSON。
// 插件不碰它的打包与下载逻辑：认文件用 `strata scan`，算要下什么用 `strata launch --plan`，起停用 `strata launch` / `--stop`，
// 查更新用 `strata update --check`，从它的清单装模型用 `strata install`（setup.py 的控制模式：只下载、准备，不起服务）。
// 这些都带 `--output json`：一行 JSON，`ok` 为假时 `error.message` 是它自己的人话（英文）。
//
// 进程（12-05 实测）：strata launch（python strata.py launch …，就绪后自己退出）
//   → 拉起常驻的 owner host（python -m strata_control.runtime --host launch-<名字>，就绪后它的父进程已经没了）
//   → serve.server（python -m serve.server --engine strata --config %LOCALAPPDATA%\Strata\launch\<名字>.json --port N）
//   → strata.exe（引擎）+ strata-vision.exe（识图）。
// `strata launch --stop` 经 owner host 收掉整条（约 4 秒）；收不掉再按 PID 结束。

import path from 'node:path';
import os from 'node:os';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';

const WIN = process.platform === 'win32';

/** 发行版装在哪（不管装没装）。 */
export function releaseHome(env = process.env) {
  if (env.LM_STRATA_HOME) return env.LM_STRATA_HOME;   // 测试 / 自定义位置
  if (WIN) return env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Strata') : '';
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'strata');
}
const termRoot = (home) => path.join(home, 'terminal', 'current');
/** 命令行入口：Windows 是 strata.cmd（它找自带的 Python 跑 strata.py），别的系统是 strata 脚本。 */
export function cliPath(home) { return path.join(termRoot(home), 'bin', WIN ? 'strata.cmd' : 'strata'); }
export function installed(home) { return !!home && existsSync(cliPath(home)); }

/** 产品版本（0.2.28）：strata_cli/__init__.py 的 PRODUCT_VERSION；读不到回 ''。 */
export function productVersion(home) {
  try { return /PRODUCT_VERSION\s*=\s*["']([^"']+)["']/.exec(readFileSync(path.join(termRoot(home), 'strata_cli', '__init__.py'), 'utf8'))?.[1] || ''; } catch { return ''; }
}
/** 终端（Control）的版本（0.1.75.0）。 */
export function controlVersion(home) {
  try { return readFileSync(path.join(termRoot(home), 'VERSION'), 'utf8').trim().slice(0, 40); } catch { return ''; }
}
const BUILD_NAME = { cuda13: 'CUDA 13', cuda12: 'CUDA 12', rdna2: 'ROCm', rdna3: 'ROCm', rx9070: 'ROCm', metal: 'Metal', sycl: 'SYCL' };
const SHAPE_NAME = { q4_lite: 'Qwen4 引擎' };
/** 装着的引擎组件：components/engine/<版本>-<平台>-<后端>-<变体>、components/shapes/<形状>/engine/<版本>-…（各取最新的一个）。 */
export function componentParts(home) {
  const out = [];
  const newest = (dir) => {
    let names = [];
    try { names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && /^\d/.test(d.name)).map((d) => d.name); } catch {}
    const ver = (n) => n.split('-')[0].split('.').map(Number);
    names.sort((a, b) => { const x = ver(a), y = ver(b); for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; });
    return names.pop() || '';
  };
  const describe = (name, folder) => {
    const parts = folder.split('-');
    return { name, version: parts[0], build: BUILD_NAME[parts[parts.length - 1]] || parts.slice(3).join(' ').toUpperCase() };
  };
  const g = newest(path.join(home, 'components', 'engine'));
  if (g) out.push(describe('通用引擎', g));
  let shapes = [];
  try { shapes = readdirSync(path.join(home, 'components', 'shapes'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch {}
  for (const s of shapes) { const v = newest(path.join(home, 'components', 'shapes', s, 'engine')); if (v) out.push(describe(SHAPE_NAME[s] || `${s} 引擎`, v)); }
  return out;
}
/** Strata 记着的数据目录与旧安装目录（%APPDATA%\Strata\settings.json：data_dir / installs）。 */
export function strataSettings(env = process.env) {
  const f = WIN ? (env.APPDATA ? path.join(env.APPDATA, 'Strata', 'settings.json') : '') : path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'strata', 'settings.json');
  try { const j = JSON.parse(readFileSync(f, 'utf8').replace(/^﻿/, '')); return { dataDir: typeof j.data_dir === 'string' ? j.data_dir : '', installs: Array.isArray(j.installs) ? j.installs.filter((x) => typeof x === 'string') : [] }; } catch { return { dataDir: '', installs: [] }; }
}

/** 跑一条 strata 命令：直接调自带的 Python（不经 cmd，参数里的空格、中文照原样）。回 { code, stdout, stderr }。 */
export function runCli(home, args, { timeout = 120_000, signal } = {}) {
  const root = termRoot(home);
  const py = WIN ? path.join(root, 'python', 'python.exe') : '';
  let file; let argv;
  if (py && existsSync(py)) { file = py; argv = [path.join(root, 'strata.py'), ...args]; }
  else { file = cliPath(home); argv = args; }
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1', PYTHONIOENCODING: 'utf-8' };
  delete env.PYTHONHOME; delete env.PYTHONPATH;
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(file, argv, { timeout, windowsHide: true, maxBuffer: 32 << 20, env, encoding: 'utf8', cwd: root },
        (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') || (err && !stdout ? String(err.message || '') : '') }));
    } catch (e) { resolve({ code: 127, stdout: '', stderr: String(e?.message || e) }); return; }
    signal?.addEventListener?.('abort', () => { try { child.kill(); } catch {} }, { once: true });
  });
}

/** 跑一条要很久的 strata 命令（strata install 下模型），一行一行交给 onLine（进度）。回 { code }。 */
export function runCliStream(home, args, { timeout = 3600_000, signal, onLine } = {}) {
  const root = termRoot(home);
  const py = WIN ? path.join(root, 'python', 'python.exe') : '';
  const useCmd = !(py && existsSync(py));
  const file = useCmd ? cliPath(home) : py;
  const argv = useCmd ? args : [path.join(root, 'strata.py'), ...args];
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' };
  delete env.PYTHONHOME; delete env.PYTHONPATH;
  return new Promise((resolve) => {
    let child;
    try { child = spawn(file, argv, { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ code: 127, error: String(e?.message || e) }); return; }
    let buf = '';
    const feed = (c) => { buf += c.toString('utf8'); const parts = buf.split(/\r\n|\r|\n/); buf = parts.pop(); for (const l of parts) if (l.trim()) { try { onLine?.(l); } catch {} } };
    child.stdout.on('data', feed); child.stderr.on('data', feed);
    const t = setTimeout(() => { try { child.kill(); } catch {} }, timeout);
    const abort = () => { try { child.kill(); } catch {} };
    signal?.addEventListener?.('abort', abort, { once: true });
    child.on('close', (code) => { clearTimeout(t); signal?.removeEventListener?.('abort', abort); if (buf.trim()) { try { onLine?.(buf); } catch {} } resolve({ code: code ?? 1 }); });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: 127, error: String(e?.message || e) }); });
  });
}

/** stdout 里最后一个完整的 JSON 对象（前面可能有人话）。 */
export function lastJson(text) {
  const t = String(text || '').trim();
  try { return JSON.parse(t); } catch {}
  const lines = t.split(/\r?\n/).reverse();
  for (const l of lines) { const s = l.trim(); if (s.startsWith('{')) { try { return JSON.parse(s); } catch {} } }
  return null;
}

/** 跑一条带 --output json 的命令：回解析好的对象；ok 为假抛它自己的话。 */
export async function cliJson(home, args, opts = {}) {
  const r = await runCli(home, args, opts);
  const j = lastJson(r.stdout);
  if (!j) throw Object.assign(new Error(`Strata 没回 JSON（${(r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300) || `退出码 ${r.code}`}）`), { status: 502 });
  if (j.ok === false) throw Object.assign(new Error(String(j.error?.message || j.error || 'Strata 报错').slice(0, 500)), { status: 400, strata: j });
  return j;
}

// ── launch 的参数 ──
const ctxArg = (n) => String(Math.max(8192, Math.round(Number(n) || 262144)));
/**
 * 一份新版 Strata 部署 → `strata launch` 的参数（不含 --plan / --yes 这类动作开关）。
 *   strata：{ family, model, modelPath?, customLabel?, drafting? }；launch：{ ctx, kv, vision, mtp, parallel }
 */
export function launchArgs(strata, launch, port) {
  const s = strata || {};
  const l = launch || {};
  const a = ['launch'];
  if (s.family) a.push('--family', s.family);
  if (s.customId) {
    // 自己的权重、已经由 installOwnArgs 装成一份「自定义」：按它的 id 起，文件与准备好的引擎视图都写在它自己的运行配置里。
    // 0.2.28 的 launch 不给名字时按「档位 + 上下文」起 profile（ud-q4_k_xl-256k），会和官方那份撞名、照官方的配置起——
    // 所以一律带 --save-preset 给它一个自己的名字（profile = launch-<名字>）。
    a.push('--model', s.customId, '--save-preset', s.preset || s.customLabel || s.customId);
  } else {
    if (s.model) a.push('--model', s.model);
    if (s.modelPath) a.push('--model-path', s.modelPath);
    if (s.customLabel) a.push('--custom-label', s.customLabel);
  }
  a.push('--context', ctxArg(l.ctx));
  if (l.kv) a.push('--kv', l.kv);
  a.push('--vision', l.vision === false ? 'off' : 'on');
  a.push('--parallel', String(Math.max(1, Math.min(16, Number(l.parallel) || 1))));
  const mtp = Number.isFinite(Number(l.mtp)) ? Number(l.mtp) : 2;
  // Qwen4 的自定义版本：Strata 0.2.28 按运行配置的 model_name 判断能不能开 MTP（qwen4_family.mtp_ready），
  // 自定义名不认 → launch 把 qwen4_mtp 删掉、serve 也不加 --mtp，只剩后缀草稿。草稿层就在文件旁边（setup 准备的 / 从官方硬链接的 mtp-rt，
  // 从 Qwen 官方仓库取、和权重无关），按官方那份的起法直接经 --set 交给引擎：--mtp <rt> --spec K --spec-min-p 0.5（K 默认 3，同官方）。
  // 草稿只是提议、主模型逐个核对，答案不变；12-05 实测 Heretic 接受率 69–81%，生成快 37–55%。
  const rt = s.customId && s.family === 'qwen4-35b-a3b' && s.modelPath ? path.join(s.modelPath, 'mtp-rt') : '';
  if (mtp <= 0) a.push('--mtp', 'off');
  else if (rt && existsSync(path.join(rt, 'dense.bin'))) {
    a.push('--mtp', 'on', '--set', `mtp=${rt}`, '--set', `spec=${mtp === 2 ? 3 : mtp}`, '--set', 'spec-min-p=0.5');
  } else {
    a.push('--mtp', 'on');
    if (mtp !== 2) a.push('--set', `spec=${mtp}`);
  }
  // Flash-Next 默认的 DFlash2 草稿要另下 0.34 GB：除非点名要它，一律用 MTP
  if (s.drafting === 'dflash2') a.push('--drafting', 'dflash2');
  else if (s.family && s.family !== 'qwen4-35b-a3b') a.push('--drafting', 'mtp');
  else if (!s.family && s.modelPath) a.push('--drafting', 'mtp');
  a.push('--port', String(port || 8082), '--access', 'local', '--no-api-key', '--tune', 'skip');
  return a;
}

/**
 * 自己的权重（微调版）第一次：经 `strata install`（参数原样交给 setup.py）装成一份「自定义」。
 * 不能用 `strata launch --model-path … --custom-label …`：0.2.28 的 launch 认「你自己的文件」用的是旧指纹表，它不认 Qwen4，
 * 于是不给这份分自定义 id，照官方那份的运行配置起——跑的是官方权重（12-05 真机踩到）。setup 自己是认的，会写一份
 * strata-<系列>-custom-<名字>.json，引擎视图按 --prepared-beside-files 准备在文件旁边（不和官方那份共用）。
 *   own：{ family, model, dir（文件夹，文件已是清单里的名字）, label, dataDir? }；launch：{ ctx, kv, vision, mtp }
 */
export function installOwnArgs(own, launch = {}) {
  const l = launch || {};
  const a = ['install', '--yes', '--no-start', '--family', own.family, '--model', own.model, '--gguf-dir', own.dir, '--custom-label', own.label,
    '--prepared-beside-files', '--context', ctxArg(l.ctx), '--vision', l.vision === false ? 'no' : 'yes', '--mtp', Number(l.mtp) <= 0 ? 'off' : 'on'];
  if (l.kv) a.push('--kv', l.kv);
  if (own.dataDir) a.push('--data-dir', own.dataDir);
  return a;
}
/** 装好的自定义版本：[{ id, label, family, model, config, dir }]（`strata models list` + 读它的运行配置认文件夹）。 */
export async function customBuilds(home, opts = {}) {
  const j = await cliJson(home, ['models', 'list', '--output', 'json'], { timeout: 120_000, ...opts });
  const out = [];
  for (const r of j.models || []) {
    if (!r?.custom || !r.id) continue;
    const conf = r.source_config ? readRunConfig(r.source_config) : null;
    out.push({ id: r.id, label: r.display_name || r.name || '', family: r.base_family || '', model: r.base_model || '', config: r.source_config || '', dir: conf?.own_gguf_dir || conf?.custom_source || '' });
  }
  return out;
}

export const scan = (home, dir, opts) => cliJson(home, ['scan', dir, '--output', 'json'], { timeout: 120_000, ...opts });
export const plan = (home, strata, launch, port, opts) => cliJson(home, [...launchArgs(strata, launch, port), '--plan', '--output', 'json'], { timeout: 120_000, ...opts });
export const status = (home, opts) => cliJson(home, ['launch', '--status', '--output', 'json'], { timeout: 60_000, ...opts });
export const updateCheck = (home, opts) => cliJson(home, ['update', '--check', '--output', 'json'], { timeout: 180_000, ...opts });
/** 停在跑的 launch（经 owner host 排空再停）。回 { code, text }。 */
export async function stopLaunch(home, opts = {}) {
  const r = await runCli(home, ['launch', '--stop'], { timeout: 90_000, ...opts });
  return { code: r.code, text: (r.stdout + r.stderr).trim().slice(-400) };
}

// ── 读 launch 写出的运行配置 ──
/** serve.server 命令行里的 --config 路径。 */
export function configOfCmd(cmdline) {
  const m = /--config"?\s+("([^"]+)"|(\S+))/i.exec(String(cmdline || ''));
  return m ? (m[2] || m[3] || '').replace(/^"|"$/g, '') : '';
}
export function readRunConfig(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return null; }
}
/** 这个运行配置是不是发行版写的（在 %LOCALAPPDATA%\Strata\launch 下）。 */
export const isReleaseConfig = (home, file) => !!home && !!file && path.resolve(file).toLowerCase().startsWith(path.join(home, 'launch').toLowerCase());

/** 目录占多少（字节，最多往下 6 层）。 */
export function dirBytes(dir, depth = 0) {
  let n = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 6) n += dirBytes(p, depth + 1); } else { try { n += statSync(p).size; } catch {} }
    }
  } catch {}
  return n;
}
