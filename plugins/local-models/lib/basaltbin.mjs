// Basalt（jesdga95/basalt）引擎管理、官方清单、.basalt 文件头读取与硬件检查。
//
// 硬件要求（官方 docs/platforms.md）：
//   - NVIDIA Blackwell 显卡：Windows x64 / Linux x64 须 sm_120（cc >= 12.0）；Linux Arm64（DGX Spark）须 sm_121（cc >= 12.1）
//   - CUDA 13 运行库（cudart / cuBLAS；驱动 R580+）
//   - Python 3.12+（装在引擎根目录的 .venv 里，bin/basalt serve 会自动使用它）
// 官方发布包命名（每个都带 digest: sha256:...）：
//   basalt-vX.Y.Z-windows-x64.zip / basalt-vX.Y.Z-linux-x64.tar.gz / basalt-vX.Y.Z-linux-arm64.tar.gz
// .basalt v2 文件头（tools/model_file.py）：
//   64 字节 HEADER (<8sIIQ40s>) + count 个 128 字节 ENTRY (<64sQQ32s16s>)；含 JSON 格式的 meta 节与 vision/mmproj、dflash2、mtp/* 等节。

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, openSync, readSync, closeSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readdir, rm, stat, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { request, getJson, routeFor } from './sources.mjs';
import { extract, moveDir } from './llamabin.mjs';

const WIN = process.platform === 'win32';
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const GH = { api: process.env.LM_BASALT_API || 'https://api.github.com/repos/jesdga95/basalt' };
export const EXE_NAME = WIN ? 'basalt.exe' : 'basalt';
export const DEFAULT_PORT = 8083;

// ── 清单 ─────────────────────────────────────────────────────────────────────
let catalogCache = null;
export function catalog() {
  if (!catalogCache) {
    try { catalogCache = JSON.parse(readFileSync(path.join(HERE, '..', 'data', 'basalt-catalog.json'), 'utf8')); }
    catch { catalogCache = { basalt: '', families: [] }; }
  }
  return catalogCache;
}
export function _resetCatalog() { catalogCache = null; }

/** 按架构或名字匹配 Basalt 清单里的家族。 */
export function matchFamily({ arch = '', name = '', family = '' } = {}) {
  const fams = catalog().families || [];
  const fk = String(family || '').trim().toLowerCase();
  if (fk) {
    const hit = fams.find((f) => f.k === fk);
    if (hit) return hit;
  }
  const a = String(arch || '').trim().toLowerCase();
  if (a) {
    const hit = fams.find((f) => (f.arch || []).map((x) => x.toLowerCase()).includes(a));
    if (hit) return hit;
  }
  const s = String(name || '').toLowerCase();
  if (!s) return null;
  if (/qwen[-_ .]?4.*35b|qwen4exp/.test(s)) return fams.find((f) => f.k === 'qwen4-35b-a3b') || null;
  if (/qwen[-_ .]?3\.?8.*(flash[-_ .]?next|fn\b)/.test(s)) return fams.find((f) => f.k === 'qwen38-flash-next') || null;
  if (/qwen[-_ .]?3\.?8.*27b/.test(s)) return fams.find((f) => f.k === 'qwen38-27b') || null;
  if (/qwen[-_ .]?3\.?6.*35b/.test(s)) return fams.find((f) => f.k === 'qwen36-35b-a3b') || null;
  if (/gemma[-_ .]?4/.test(s)) return fams.find((f) => f.k === 'gemma-4') || null;
  if (/inkling[-_ .]?2/.test(s)) return fams.find((f) => f.k === 'inkling-2-mini') || null;
  if (/hy4[-_ .]?flash|hunyuan/.test(s)) return fams.find((f) => f.k === 'hy4-flash') || null;
  if (/deepseek[-_ .]?v?4\.?1/.test(s)) return fams.find((f) => f.k === 'deepseek-v4.1-flash') || null;
  return null;
}

/** 某个家族允许的 KV 缓存格式与默认值。 */
export function kvOptionsFor(familyOrBasalt) {
  const b = typeof familyOrBasalt === 'object' ? familyOrBasalt : { family: familyOrBasalt };
  if (Array.isArray(b?.kvChoices) && b.kvChoices.length) return b.kvChoices;
  const fam = matchFamily({ family: b?.family });
  return fam?.kvChoices?.length ? [...fam.kvChoices] : ['int8', 'fp16'];
}

export function basaltCtxMax(b = {}) {
  if (Number(b?.ctxMax) >= 8192) return Number(b.ctxMax);
  const fam = matchFamily({ family: b?.family });
  return fam?.ctxMax || 262_144;
}

// ── 版本比较 ─────────────────────────────────────────────────────────────────
export function semver(tag) {
  const m = String(tag || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}
export function newerThan(a, b) {
  const x = semver(a); const y = semver(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}
export function normTag(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  return /^v\d/.test(s) ? s : /^\d+\.\d+/.test(s) ? `v${s}` : s;
}

// ── 硬件检查（Blackwell sm_120+ / CUDA 13）────────────────────────────────────
const verNum = (v) => { const [a, b] = String(v || '0').split('.').map(Number); return (a || 0) * 100 + (b || 0); };

/** hw：{ platform, arch, vendor, cc, cuda, driver, name } → { ok, reason?, warn? } */
export function checkBlackwell(hw = {}) {
  const platform = hw.platform || process.platform;
  const arch = hw.arch || process.arch;
  if (platform === 'darwin') return { ok: false, reason: 'Basalt 只支持 NVIDIA Blackwell 显卡，不支持 macOS' };
  if (platform === 'win32' && arch !== 'x64') return { ok: false, reason: 'Basalt 预编译包在 Windows 上只提供 x64 版' };
  if (platform === 'linux' && arch !== 'x64' && arch !== 'arm64') return { ok: false, reason: `Basalt 预编译包不支持 ${arch} 架构` };
  if (hw.vendor && hw.vendor !== 'nvidia') return { ok: false, reason: 'Basalt 只支持 NVIDIA Blackwell（RTX 50 系）显卡' };
  if (hw.cc != null && Number(hw.cc) < 12.0) return { ok: false, reason: `当前显卡算力 ${hw.cc}，Basalt 硬要求 Blackwell（sm_120 / RTX 50 系，算力 12.0+）` };
  if (hw.cuda && verNum(hw.cuda) < 1300) return { ok: false, reason: `当前驱动只支持到 CUDA ${hw.cuda}，Basalt 需要 CUDA 13（R580+ 驱动）` };
  if (!hw.name && hw.cc == null) return { ok: false, reason: '没读到 NVIDIA 显卡信息' };
  return { ok: true };
}

// ── .basalt v2 文件头解析（纯 Node，不启 Python）─────────────────────────────
const MAGIC = 'BASALTMF';
const HEADER_SIZE = 64;
const ENTRY_SIZE = 128;
const MAX_SECTIONS = 511;

/**
 * 读 .basalt 单文件头与 meta 节（< 1 ms）。
 * 返回：{ version, sizeBytes, expectedBytes, truncated, sections, meta, family, build, label, arch, template, ctxMax, hasVision, hasDflash2, hasMtp, hasPle, kvChoices, kvDefault, sampling }
 */
export function readBasaltHeader(file) {
  const st = statSync(file);
  const fd = openSync(file, 'r');
  try {
    const hbuf = Buffer.alloc(HEADER_SIZE);
    if (readSync(fd, hbuf, 0, HEADER_SIZE, 0) < HEADER_SIZE) throw new Error('文件太短，不是 .basalt 包');
    const magic = hbuf.subarray(0, 8).toString('ascii');
    if (magic !== MAGIC) throw new Error('文件头不是 BASALTMF（不是有效的 .basalt 包）');
    const version = hbuf.readUInt32LE(8);
    const count = hbuf.readUInt32LE(12);
    const expectedBytes = Number(hbuf.readBigUInt64LE(16));
    if (version !== 2) throw new Error(`暂只支持 .basalt v2 格式（这个是 v${version}）`);
    if (count > MAX_SECTIONS) throw new Error(`节数量异常（${count}）`);
    const tbuf = Buffer.alloc(count * ENTRY_SIZE);
    if (count > 0 && readSync(fd, tbuf, 0, tbuf.length, HEADER_SIZE) < tbuf.length) throw new Error('节表不完整');
    const sections = {};
    for (let i = 0; i < count; i++) {
      const off = i * ENTRY_SIZE;
      const rawName = tbuf.subarray(off, off + 64);
      const nul = rawName.indexOf(0);
      const name = rawName.subarray(0, nul >= 0 ? nul : 64).toString('utf8');
      const sOffBig = tbuf.readBigUInt64LE(off + 64);
      const sLen = Number(tbuf.readBigUInt64LE(off + 72));
      if (name) sections[name] = { offset: Number(sOffBig), offsetBig: sOffBig, size: sLen };
    }
    let rawMeta = {};
    const ms = sections.meta;
    if (ms && ms.size > 0 && ms.size <= 32 * 1024 * 1024 && ms.offset + ms.size <= st.size) {
      const mbuf = Buffer.alloc(ms.size);
      readSync(fd, mbuf, 0, ms.size, ms.offsetBig);
      try { rawMeta = JSON.parse(mbuf.toString('utf8')) || {}; } catch {}
    }
    const kv = rawMeta.gguf_kv && typeof rawMeta.gguf_kv === 'object' ? rawMeta.gguf_kv : {};
    const names = Object.keys(sections);
    const base = path.basename(file, path.extname(file));
    const arch = String(rawMeta.arch || rawMeta.architecture || rawMeta['general.architecture'] || kv['general.architecture'] || rawMeta.model_type || '').toLowerCase();
    const modelName = String(rawMeta.name || rawMeta.model_name || rawMeta['general.name'] || kv['general.name'] || base);
    const fam = matchFamily({ arch, name: `${modelName} ${base}` });
    const hasVision = !!(rawMeta.vision || names.some((n) => n === 'vision/mmproj' || n.startsWith('vision/') || n === 'vision'));
    const hasDflash2 = !!(rawMeta.dflash2 || names.some((n) => n === 'dflash2' || n.startsWith('dflash2/')));
    const hasMtp = !!(rawMeta.mtp || names.some((n) => n === 'mtp' || n.startsWith('mtp/')));
    const hasPle = !!(fam?.hasPle
      || (rawMeta.tensors && Object.keys(rawMeta.tensors).some((k) => /per_layer_token_embd/i.test(k)))
      || names.some((n) => /ple|engram|ngram/i.test(n)));
    const catBuild = fam?.builds?.find((b) => b.file.toLowerCase() === path.basename(file).toLowerCase() || (b.bytes && b.bytes === st.size));
    const quantGuess = catBuild?.title || guessBasaltQuant(base);
    const uncensored = /heretic|uncensored|abliterat|obliterat|orca|parasyte/i.test(`${modelName} ${base}`);
    const proto = String(rawMeta.chat_protocol || rawMeta['tokenizer.chat_protocol'] || kv['tokenizer.chat_protocol'] || '').toLowerCase();
    const template = proto === 'qwen4' ? 'qwen4' : fam?.template || (/qwen4/i.test(`${modelName} ${base}`) ? 'qwen4' : /qwen3/i.test(`${modelName} ${base}`) ? 'qwen38' : 'none');
    const kvCtx = (arch && kv[`${arch}.context_length`]) || Object.entries(kv).find(([k]) => k.endsWith('.context_length'))?.[1];
    const ctxMax = Number(rawMeta.max_context || rawMeta.context_length || kvCtx || fam?.ctxMax || 262_144);
    const kvSamp = {
      temperature: kv['general.sampling.temp'] ?? null,
      top_p: kv['general.sampling.top_p'] ?? null,
      top_k: kv['general.sampling.top_k'] ?? null,
      min_p: kv['general.sampling.min_p'] ?? null,
    };
    // meta 只留轻量摘要（原始 meta 含全量 tensors/conversions，可达十余 MB，不能原样回前端）
    const meta = {};
    if (rawMeta.format) meta.format = rawMeta.format;
    if (rawMeta.version != null) meta.version = rawMeta.version;
    if (rawMeta.name) meta.name = rawMeta.name;
    if (arch) meta.arch = arch;
    if (kvCtx) meta.context_length = Number(kvCtx);
    if (rawMeta.license?.name) meta.license = rawMeta.license.name;
    return {
      version,
      sizeBytes: st.size,
      expectedBytes,
      truncated: expectedBytes > 0 && st.size < expectedBytes,
      sections: names,
      meta,
      family: fam?.k || '',
      build: quantGuess,
      label: uncensored ? cleanLabel(base) : (fam?.title || cleanLabel(modelName)),
      arch: arch || fam?.arch?.[0] || 'basalt',
      template,
      ctxMax,
      uncensored,
      hasVision,
      hasDflash2,
      hasMtp,
      hasPle,
      kvChoices: fam?.kvChoices ? [...fam.kvChoices] : ['int8', 'fp16'],
      kvDefault: fam?.kvDefault || 'int8',
      sampling: fam?.sampling || kvSamp,
    };
  } finally {
    closeSync(fd);
  }
}

function guessBasaltQuant(base) {
  const m = /(QUASAR-NVFP4|NVFP4-DQ\d+(?:_K)?|NVFP4-MX\d+|NVFP4-F8|NVFP4|UD-I?Q\d_[A-Z0-9]+|I?Q\d_[A-Z0-9]+|F8|FP8|BF16)/i.exec(base);
  return m ? m[1].toUpperCase() : 'basalt';
}
function cleanLabel(s) {
  return String(s || '').replace(/\.basalt$/i, '').replace(/-(?:NVFP4|QUASAR|UD-I?Q\d_[A-Z0-9]+|I?Q\d_[A-Z0-9]+|F8|FP8).*$/i, '').replace(/[-_]+/g, ' ').trim() || s;
}

/** 递归扫描目录下的 .basalt 文件（最多 depth 层，跳过隐藏/缓存目录）。 */
export async function scanBasalt(dir, depth = 3) {
  const out = [];
  if (!dir || !existsSync(dir)) return out;
  async function walk(cur, d) {
    let ents;
    try { ents = await readdir(cur, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '.venv') continue;
      const p = path.join(cur, e.name);
      if (e.isFile() && /\.basalt$/i.test(e.name)) {
        try { const s = await stat(p); if (s.size > 1024 * 1024) out.push({ path: p, bytes: s.size }); } catch {}
      } else if (e.isDirectory() && d > 0) {
        await walk(p, d - 1);
      }
    }
  }
  await walk(path.resolve(dir), depth);
  return out;
}

// ── GitHub 发布页 ─────────────────────────────────────────────────────────────
function mapAssets(rel) {
  return (rel?.assets || []).map((a) => ({
    name: a.name,
    size: a.size,
    sha256: String(a.digest || '').replace(/^sha256:/, '') || null,
    url: a.browser_download_url,
  }));
}

async function gh(url, net) {
  const r = routeFor('github', net);
  const opts = {
    headers: { accept: 'application/vnd.github+json', ...(net?.githubToken ? { authorization: `Bearer ${net.githubToken}` } : {}) },
    timeoutMs: 15000,
    signal: net?.signal,
  };
  try { return await getJson(url, { ...opts, proxy: r.proxy }); }
  catch (e) {
    if (e?.status && e.status !== 403) throw e;
    if (r.alt === r.proxy) throw e;
    return getJson(url, { ...opts, proxy: r.alt });
  }
}

export async function latest({ net = {} } = {}) {
  const rel = await gh(`${GH.api}/releases/latest`, net);
  if (!rel?.tag_name) throw new Error('GitHub 上没找到 Basalt 的发布包');
  return { tag: normTag(rel.tag_name), date: rel.published_at || '', assets: mapAssets(rel) };
}

export async function release(tag, { net = {} } = {}) {
  const t = normTag(tag);
  const rel = await gh(`${GH.api}/releases/tags/${t}`, net);
  return { tag: normTag(rel.tag_name), date: rel.published_at || '', assets: mapAssets(rel) };
}

export function pickAsset(assets, { platform = process.platform, arch = process.arch } = {}) {
  const list = Array.isArray(assets) ? assets : [];
  if (platform === 'win32' && arch === 'x64') return list.find((a) => /^basalt-v[\d.]+-windows-x64\.zip$/i.test(a.name)) || null;
  if (platform === 'linux' && arch === 'x64') return list.find((a) => /^basalt-v[\d.]+-linux-x64\.tar\.gz$/i.test(a.name)) || null;
  if (platform === 'linux' && arch === 'arm64') return list.find((a) => /^basalt-v[\d.]+-linux-arm64\.tar\.gz$/i.test(a.name)) || null;
  return null;
}

// ── Python 3.12+ 与 CUDA 13 运行库查找 ────────────────────────────────────────
function sh(file, args, { timeout = 60_000, cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, cwd, env: env ? { ...process.env, ...env } : process.env, windowsHide: true, maxBuffer: 16 << 20 }, (e, stdout, stderr) => {
      if (e) { e.stdout = stdout; e.stderr = stderr; reject(e); }
      else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export function venvPython(dir) {
  return dir ? path.join(dir, WIN ? '.venv\\Scripts\\python.exe' : '.venv/bin/python') : '';
}
export function exeIn(dir) {
  if (!dir) return '';
  const a = path.join(dir, 'bin', EXE_NAME);
  if (existsSync(a)) return a;
  const b = path.join(dir, EXE_NAME);
  return existsSync(b) ? b : a;
}
export function managedDir(dataDir) {
  return path.join(dataDir, 'bin', 'basalt');
}

/** 找系统里的 Python >= 3.12：{ exe, version } | null。 */
export async function findPython312() {
  const cands = [];
  if (WIN) {
    const la = process.env.LOCALAPPDATA || '';
    for (const v of ['314', '313', '312']) {
      if (la) cands.push(path.join(la, 'Programs', 'Python', `Python${v}`, 'python.exe'));
      cands.push(`C:\\Program Files\\Python${v}\\python.exe`, `C:\\Python${v}\\python.exe`);
    }
    cands.push('python.exe', 'python');
  } else {
    cands.push('python3.13', 'python3.12', 'python3', 'python');
  }
  const seen = new Set();
  for (const c of cands) {
    if (seen.has(c)) continue;
    seen.add(c);
    if (path.isAbsolute(c) && !existsSync(c)) continue;
    try {
      const { stdout } = await sh(c, ['-c', 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}|{sys.executable}")'], { timeout: 8000 });
      const [ver, exe] = stdout.trim().split('|');
      const [maj, min] = String(ver || '').split('.').map(Number);
      if (maj > 3 || (maj === 3 && min >= 12)) return { exe: exe || c, version: ver };
    } catch {}
  }
  if (WIN) {
    for (const v of ['-3.13', '-3.12']) {
      try {
        const { stdout } = await sh('py', [v, '-c', 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}|{sys.executable}")'], { timeout: 8000 });
        const [ver, exe] = stdout.trim().split('|');
        const [maj, min] = String(ver || '').split('.').map(Number);
        if (maj > 3 || (maj === 3 && min >= 12)) return { exe, version: ver };
      } catch {}
    }
  }
  return null;
}

/** 收集可能装着 CUDA 13 运行库（cudart / cuBLAS）的目录（Windows 用；不报错）。 */
export function cuda13Dirs(extraBinRoot = '') {
  const dirs = [];
  if (WIN) {
    const base = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'NVIDIA GPU Computing Toolkit', 'CUDA');
    if (existsSync(base)) {
      try {
        const vers = readdirSync(base).filter((n) => /^v13\./i.test(n)).sort().reverse();
        for (const v of vers) {
          for (const sub of ['bin\\x64', 'bin']) {
            const d = path.join(base, v, sub);
            if (existsSync(d)) dirs.push(d);
          }
        }
      } catch {}
    }
    if (extraBinRoot) {
      const llama = path.join(extraBinRoot, 'llama.cpp');
      if (existsSync(llama)) {
        try {
          for (const n of readdirSync(llama)) {
            const d = path.join(llama, n);
            if (existsSync(path.join(d, 'cudart64_13.dll')) || existsSync(path.join(d, 'cudart64_130.dll'))) dirs.push(d);
          }
        } catch {}
      }
    }
  } else {
    for (const d of ['/usr/local/cuda-13/lib64', '/usr/local/cuda/lib64']) if (existsSync(d)) dirs.push(d);
  }
  return [...new Set(dirs)];
}

/** 供 basalt.exe / serve 启动时用的 PATH 补齐（仅返回安全无引号/百分号的 PATH）。 */
export function extraEnvForCuda(extraBinRoot = '') {
  const add = cuda13Dirs(extraBinRoot).filter((d) => !/["%\r\n]/.test(d));
  if (!add.length) return {};
  if (WIN) {
    const cur = String(process.env.PATH || process.env.Path || '');
    const low = cur.toLowerCase();
    const miss = add.filter((d) => !low.includes(d.toLowerCase()));
    if (!miss.length) return {};
    const joined = [...miss, cur].filter(Boolean).join(';');
    if (/["%\r\n]/.test(joined)) return {};
    return { PATH: joined };
  }
  const cur = String(process.env.LD_LIBRARY_PATH || '');
  return { LD_LIBRARY_PATH: [...add, cur].filter(Boolean).join(':') };
}

// ── 冒烟检查 ─────────────────────────────────────────────────────────────────
export async function smoke(engine, { extraBinRoot = '' } = {}) {
  const dir = engine?.dir || '';
  const exe = engine?.exe || exeIn(dir);
  if (!exe || !existsSync(exe)) return { ok: false, note: '找不到 basalt 可执行文件（文件被删了，或被杀毒软件隔离了）' };
  const env = extraEnvForCuda(extraBinRoot);
  let version = '';
  try {
    const { stdout, stderr } = await sh(exe, ['--version'], { timeout: 30_000, cwd: dir || path.dirname(exe), env });
    const text = `${stdout}\n${stderr}`.trim();
    version = normTag(text.match(/v?(\d+\.\d+\.\d+)/)?.[1] || text.split(/\r?\n/)[0] || '');
  } catch (e) {
    const msg = `${e?.stderr || ''}${e?.stdout || ''}`.trim().split(/\r?\n/).slice(-2).join(' ') || e?.message;
    if (e?.code === 3221225781 || /0xc0000135|cudart|cublas|dll/i.test(String(msg))) {
      return { ok: false, note: '启动不了：缺 CUDA 13 运行库（cudart / cuBLAS）或 VC++ 运行库' };
    }
    return { ok: false, note: `启动不了：${String(msg).slice(0, 180)}` };
  }
  const py = engine?.python || venvPython(dir);
  if (!py || !existsSync(py)) return { ok: false, version, note: '缺少 Python 3.12+ 虚拟环境（.venv）' };
  try {
    await sh(py, ['-c', 'import sys,numpy,jinja2,regex,yaml,tqdm,PIL,pypdf,psutil; assert sys.version_info>=(3,12)'], { timeout: 20_000, cwd: dir });
  } catch (e) {
    return { ok: false, version, note: `Python 环境依赖不齐：${String(e?.stderr || e?.message || '').trim().slice(0, 160)}` };
  }
  return { ok: true, version, python: py, note: `Basalt ${version || ''} 就绪` };
}

// ── 下载并安装 ────────────────────────────────────────────────────────────────
async function downloadAsset(asset, dest, { net = {}, onBytes, signal } = {}) {
  const r = routeFor('github', net);
  const tryOnce = async (proxy) => {
    const resp = await request(asset.url, { proxy, timeoutMs: 30_000, signal });
    if (resp.status >= 400) { resp.res.resume(); throw Object.assign(new Error(`HTTP ${resp.status}`), { status: resp.status }); }
    const hash = createHash('sha256');
    await new Promise((resolve, reject) => {
      const out = createWriteStream(dest);
      let idle = setTimeout(() => resp.res.destroy(new Error('30 秒没收到数据')), 30_000);
      resp.res.on('data', (c) => { clearTimeout(idle); idle = setTimeout(() => resp.res.destroy(new Error('30 秒没收到数据')), 30_000); hash.update(c); onBytes?.(c.length); });
      resp.res.on('error', (e) => { clearTimeout(idle); out.destroy(); reject(e); });
      resp.res.pipe(out);
      out.on('finish', () => { clearTimeout(idle); resolve(); });
      out.on('error', reject);
    });
    const got = hash.digest('hex');
    if (asset.sha256 && got !== asset.sha256) throw Object.assign(new Error(`${asset.name} 校验没通过（sha256 对不上）`), { fatal: true });
    const sz = (await stat(dest)).size;
    if (asset.size && sz !== asset.size) throw new Error(`${asset.name} 大小不对（${sz}，应为 ${asset.size}）`);
  };
  try { await tryOnce(r.proxy); }
  catch (e) {
    if (signal?.aborted || e?.fatal || r.alt === r.proxy) throw e;
    await tryOnce(r.alt);
  }
}

async function sha256File(f) {
  const h = createHash('sha256');
  await new Promise((resolve, reject) => { const s = createReadStream(f); s.on('data', (c) => h.update(c)); s.on('end', resolve); s.on('error', reject); });
  return h.digest('hex');
}

/**
 * 安装指定或最新版 Basalt 到 `<dir>/<tag>`，建 `.venv` 并冒烟。
 * onStep({ step:'dl'|'extract'|'venv'|'smoke', pct?, note? })
 */
export async function install({ tag, dir, binRoot = '', net = {}, rel, signal, onStep, hw } = {}) {
  if (!dir) throw new Error('没给安装目录');
  if (hw) {
    const chk = checkBlackwell(hw);
    if (!chk.ok) throw new Error(chk.reason);
  }
  const say = (x) => { try { onStep?.(x); } catch {} };
  const py = await findPython312();
  if (!py) throw new Error('没找到 Python 3.12 或更高版本：basalt serve 需要 Python 3.12+');
  const r = rel || (tag ? await release(tag, { net: { ...net, signal } }) : await latest({ net: { ...net, signal } }));
  const asset = pickAsset(r.assets);
  if (!asset) throw new Error(`${r.tag} 里没有适合当前系统（${process.platform}/${process.arch}）的 Basalt 预编译包`);

  await mkdir(dir, { recursive: true });
  const final = path.join(dir, r.tag);
  const tmp = path.join(dir, `.tmp-${r.tag}-${process.pid}`);
  const dl = path.join(dir, '.dl');
  const archive = path.join(dl, asset.name);
  await rm(tmp, { recursive: true, force: true });
  await mkdir(dl, { recursive: true });

  try {
    let cached = false;
    try { cached = (await stat(archive)).size === asset.size && (!asset.sha256 || (await sha256File(archive)) === asset.sha256); } catch {}
    if (!cached) {
      let got = 0;
      say({ step: 'dl', pct: 0, note: `下载 ${asset.name}（${(asset.size / 1048576).toFixed(0)} MB）` });
      await downloadAsset(asset, archive, {
        net, signal,
        onBytes: (n) => {
          got += n;
          const pct = asset.size ? Math.min(1, got / asset.size) : null;
          say({ step: 'dl', pct, note: `${(got / 1048576).toFixed(0)} / ${(asset.size / 1048576).toFixed(0)} MB` });
        },
      });
    }
    say({ step: 'dl', done: true, note: 'sha256 校验通过' });
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });

    say({ step: 'extract', note: '正在解压…' });
    await extract(archive, tmp);
    let src = tmp;
    const ents = await readdir(tmp, { withFileTypes: true });
    const sub = ents.find((e) => e.isDirectory() && existsSync(path.join(tmp, e.name, 'bin', EXE_NAME)));
    if (sub) src = path.join(tmp, sub.name);
    if (!existsSync(path.join(src, 'bin', EXE_NAME))) throw new Error('压缩包里没找到 bin/basalt');
    if (!WIN) {
      for (const n of ['basalt', 'basalt-bench', 'basalt-probe', 'basalt-vision']) {
        await chmod(path.join(src, 'bin', n), 0o755).catch(() => {});
      }
    }
    say({ step: 'extract', done: true, note: r.tag });
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });

    say({ step: 'venv', note: `Python ${py.version} 创建 .venv 并安装依赖…` });
    const venvDir = path.join(src, '.venv');
    await sh(py.exe, ['-m', 'venv', venvDir], { timeout: 120_000, cwd: src });
    const pip = path.join(venvDir, WIN ? 'Scripts\\pip.exe' : 'bin/pip');
    const pipEnv = net?.proxy ? { HTTP_PROXY: net.proxy, HTTPS_PROXY: net.proxy } : undefined;
    const req = path.join(src, 'requirements.txt');
    if (existsSync(req)) {
      await sh(pip, ['install', '--disable-pip-version-check', '-q', '-r', req], { timeout: 600_000, cwd: src, env: pipEnv });
    }
    say({ step: 'venv', done: true, note: `Python ${py.version}` });
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });

    say({ step: 'smoke', note: '试运行 basalt --version 与依赖检查…' });
    const pr = await smoke({ dir: src, exe: path.join(src, 'bin', EXE_NAME), python: venvPython(src) }, { extraBinRoot: binRoot });
    if (!pr.ok) throw new Error(pr.note);

    await rm(final, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    await moveDir(src, final);
    if (src !== tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
    await rm(dl, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
    say({ step: 'smoke', done: true, note: `Basalt ${r.tag} 就绪` });

    return {
      id: `basalt-${r.tag.toLowerCase()}`,
      kind: 'basalt',
      version: r.tag,
      dir: final,
      exe: path.join(final, 'bin', EXE_NAME),
      python: venvPython(final),
      port: DEFAULT_PORT,
      managed: true,
      addedAt: Date.now(),
    };
  } catch (e) {
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
    throw e;
  }
}

/** 扫描插件托管目录（<dataDir>/bin/basalt/*）以及常见本机目录里已装好的 Basalt，自动补登记。 */
export async function detectBasalt({ registry, dataDir, binRoot = '' } = {}) {
  const found = [];
  const roots = [];
  if (dataDir) {
    const m = managedDir(dataDir);
    if (existsSync(m)) {
      try {
        for (const e of readdirSync(m, { withFileTypes: true })) {
          if (e.isDirectory() && !e.name.startsWith('.')) roots.push({ dir: path.join(m, e.name), managed: true });
        }
      } catch {}
    }
  }
  const common = WIN
    ? [path.join(process.env.LOCALAPPDATA || '', 'Basalt'), 'E:\\Basalt', 'C:\\Basalt']
    : [path.join(os.homedir(), '.local', 'share', 'basalt'), path.join(os.homedir(), 'basalt')];
  for (const d of common) if (d && existsSync(d)) roots.push({ dir: d, managed: false });

  const existing = registry.engines().filter((e) => e.kind === 'basalt');
  const norm = (p) => path.resolve(String(p || '')).toLowerCase();
  for (const { dir, managed } of roots) {
    const exe = exeIn(dir);
    if (!existsSync(exe)) continue;
    const py = venvPython(dir);
    if (!existsSync(py)) continue;
    const hit = existing.find((e) => norm(e.dir) === norm(dir));
    if (hit) { found.push(hit); continue; }
    let version = normTag(path.basename(dir));
    if (!/^v\d+\.\d+/.test(version)) {
      try {
        const s = await smoke({ dir, exe, python: py }, { extraBinRoot: binRoot });
        if (s.version) version = s.version;
      } catch {}
    }
    const baseId = `basalt-${(version || path.basename(dir)).toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`;
    const rec = registry.upsertEngine({
      id: baseId, kind: 'basalt', version: version || 'unknown',
      dir, exe, python: py, port: DEFAULT_PORT, managed,
    });
    found.push(rec);
  }
  return found;
}

/** 递归算目录字节数（同步，不抛错）。 */
export function dirBytes(dir, depth = 6) {
  let n = 0;
  if (!dir || depth < 0) return 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) n += dirBytes(p, depth - 1);
      else { try { n += statSync(p).size; } catch {} }
    }
  } catch {}
  return n;
}
