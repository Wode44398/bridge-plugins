// 从 GitHub 装 llama.cpp（ggml-org/llama.cpp 官方发布包）。
//
// 12-04 实测的发布方式与资产命名（别再假设 releases/latest 就是构建包）：
//   - 每次构建一个发布，tag 是 b<数字>（b12973…），都标成 prerelease；
//   - releases/latest 指向「稳定版」v1.1.0 这类语义化版本，它本身只带一个 nightly-tag.txt，内容是它对应的构建 tag（v1.1.0 → b12774）；
//   - 资产（每个都带 digest: sha256:…）：
//       Windows  llama-<tag>-bin-win-{cpu|vulkan|cuda-12.4|cuda-13.5|rocm-10.0|sycl|openvino-…}-{x64|arm64}.zip
//                CUDA 运行库另一个包，名字里没有 tag：cudart-llama-bin-win-cuda-<版本>-<架构>.zip
//       Linux    llama-<tag>-bin-ubuntu-{x64|arm64|vulkan-x64|vulkan-arm64|cuda-12.8-x64|cuda-13.5-x64|cuda-13.5-arm64|rocm-10.0-x64}.tar.gz
//                CUDA 运行库：cudart-llama-<tag>-bin-ubuntu-cuda-<版本>-<架构>.tar.gz
//       macOS    llama-<tag>-bin-macos-{arm64|x64}.tar.gz（arm64 自带 Metal）
//     CUDA 小版本会跟着变（b11435 是 13.4，b12774 是 13.5），挑包时按正则取版本号，不写死。
// 挑包：N 卡 → 驱动支持的最高 CUDA 以内、最新的那个 cuda 包（算力 < 7.5 的老卡不用 CUDA 13，13 不支持它们）+ 同版本 cudart；
//       AMD / Intel → vulkan；Mac arm64 → macos-arm64（metal）；Mac x64 → macos-x64（cpu）；兜底 cpu。
// 装法：下载（直连优先）→ 核 sha256 → 解压到临时目录 → 找 llama-server → `--version` 冒烟 → `--list-devices` 看显卡认没认
//       → 改名成 <dir>/<tag>-<backend>/。GPU 版起不来按 cuda → vulkan → cpu 退一档，并记下原因。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, chmod, cp } from 'node:fs/promises';
import path from 'node:path';
import { request, getJson, getText, routeFor } from './sources.mjs';

const WIN = process.platform === 'win32';
// 测试可以改成本地假服务（单测直接改 GH.api；联调起的 bridge 实例用环境变量 LM_LLAMACPP_API）
export const GH = { api: process.env.LM_LLAMACPP_API || 'https://api.github.com/repos/ggml-org/llama.cpp' };
const EXE = (platform = process.platform) => (platform === 'win32' ? 'llama-server.exe' : 'llama-server');

export function buildNumber(tag) { const m = String(tag || '').match(/^b(\d+)$/); return m ? Number(m[1]) : 0; }
/** a 比 b 新（都按 b<数字> 比；认不出的算 0） */
export function newerThan(a, b) { return buildNumber(a) > buildNumber(b); }

function mapAssets(rel) {
  return (rel?.assets || []).map((a) => ({ name: a.name, size: a.size, sha256: String(a.digest || '').replace(/^sha256:/, '') || null, url: a.browser_download_url }));
}

async function gh(url, net) {
  const r = routeFor('github', net);
  const opts = { headers: { accept: 'application/vnd.github+json', ...(net?.githubToken ? { authorization: `Bearer ${net.githubToken}` } : {}) }, timeoutMs: 15000, signal: net?.signal };
  try { return await getJson(url, { ...opts, proxy: r.proxy }); } catch (e) {
    if (e?.status && e.status !== 403) throw e;
    if (r.alt === r.proxy) throw e;
    return getJson(url, { ...opts, proxy: r.alt });
  }
}

/**
 * 契约：latest() → { tag, date, assets }。
 * channel：'stable'（默认，releases/latest 的稳定版指向的构建）| 'nightly'（最新一次构建）。
 * 稳定版查不到（没有 nightly-tag.txt 之类）就退到最新构建。
 */
export async function latest({ channel = 'stable', net = {} } = {}) {
  if (channel === 'stable') {
    try {
      const st = await gh(`${GH.api}/releases/latest`, net);
      const tagAsset = (st.assets || []).find((a) => a.name === 'nightly-tag.txt');
      let tag = /^b\d+$/.test(st.tag_name) ? st.tag_name : null;
      if (!tag && tagAsset) {
        const r = routeFor('github', net);
        tag = (await getText(tagAsset.browser_download_url, { proxy: r.proxy, timeoutMs: 15000, signal: net.signal })).trim();
      }
      if (/^b\d+$/.test(tag || '')) {
        const rel = await gh(`${GH.api}/releases/tags/${tag}`, net);
        return { tag, date: rel.published_at, assets: mapAssets(rel), stable: st.tag_name, channel: 'stable' };
      }
    } catch (e) { if (channel === 'stable' && net.strict) throw e; }
  }
  const rels = await gh(`${GH.api}/releases?per_page=10`, net);
  const rel = (Array.isArray(rels) ? rels : []).find((r) => /^b\d+$/.test(r.tag_name) && (r.assets || []).length > 5);
  if (!rel) throw new Error('GitHub 上没找到 llama.cpp 的发布包');
  return { tag: rel.tag_name, date: rel.published_at, assets: mapAssets(rel), channel: 'nightly' };
}

/** 指定 tag 的发布 */
export async function release(tag, { net = {} } = {}) {
  const rel = await gh(`${GH.api}/releases/tags/${tag}`, net);
  return { tag: rel.tag_name, date: rel.published_at, assets: mapAssets(rel) };
}

const verNum = (v) => { const [a, b] = String(v || '0').split('.').map(Number); return (a || 0) * 100 + (b || 0); };

/**
 * 按硬件挑包。hw：{ platform, arch, vendor:'nvidia'|'amd'|'intel'|'apple'|null, cuda:'13.5', cc:12.0 }
 * 返回候选（按优先顺序）：[{ backend, main:asset, extra:[asset], why }]
 */
export function pickAssets(assets, hw = {}) {
  const platform = hw.platform || process.platform; const arch = hw.arch === 'arm64' ? 'arm64' : 'x64';
  const by = (re) => assets.find((a) => re.test(a.name));
  const out = [];
  if (platform === 'darwin') {
    const a = by(new RegExp(`-bin-macos-${arch}\\.tar\\.gz$`));
    if (a) out.push({ backend: arch === 'arm64' ? 'metal' : 'cpu', main: a, extra: [], why: arch === 'arm64' ? 'Mac（Apple 芯片）用自带 Metal 的版本' : 'Intel Mac 用 CPU 版' });
    return out;
  }
  const osTag = platform === 'win32' ? 'win' : 'ubuntu';
  const ext = platform === 'win32' ? 'zip' : 'tar\\.gz';
  if (hw.vendor === 'nvidia') {
    const re = new RegExp(`^llama-b\\d+-bin-${osTag}-cuda-(\\d+\\.\\d+)-${arch}\\.${ext}$`);
    const cands = assets.map((a) => ({ a, v: a.name.match(re)?.[1] })).filter((x) => x.v)
      .filter((x) => !hw.cuda || verNum(x.v) <= verNum(hw.cuda))
      .filter((x) => !(hw.cc && hw.cc < 7.5 && verNum(x.v) >= 1300))
      .sort((x, y) => verNum(y.v) - verNum(x.v));
    for (const c of cands) {
      const cudart = assets.find((a) => new RegExp(`^cudart-llama-(?:b\\d+-)?bin-${osTag}-cuda-${c.v.replace('.', '\\.')}-${arch}\\.${ext}$`).test(a.name));
      out.push({ backend: 'cuda', variant: c.v, main: c.a, extra: cudart ? [cudart] : [], why: `N 卡，驱动支持 CUDA ${hw.cuda || '?'}，用 CUDA ${c.v} 版` });
    }
    if (!cands.length && hw.cuda) out.push({ skip: 'cuda', why: `驱动只支持到 CUDA ${hw.cuda}，没有对得上的 CUDA 包，改用 Vulkan` });
  }
  const vk = by(new RegExp(`^llama-b\\d+-bin-${osTag}-vulkan-${arch}\\.${ext}$`));
  if (vk && hw.vendor && hw.vendor !== 'apple') out.push({ backend: 'vulkan', main: vk, extra: [], why: hw.vendor === 'nvidia' ? 'CUDA 版不行时退到 Vulkan' : `${hw.vendor === 'amd' ? 'AMD' : 'Intel'} 显卡用 Vulkan 版` });
  const cpu = by(platform === 'win32' ? new RegExp(`^llama-b\\d+-bin-win-cpu-${arch}\\.zip$`) : new RegExp(`^llama-b\\d+-bin-ubuntu-${arch}\\.tar\\.gz$`));
  if (cpu) out.push({ backend: 'cpu', main: cpu, extra: [], why: hw.vendor ? '显卡版都不行时退到 CPU 版' : '没有能用的显卡，用 CPU 版' });
  return out.filter((x) => !x.skip);
}

// ── 下载 + 校验 ─────────────────────────────────────────────────────────────
async function downloadAsset(asset, dest, { net = {}, onBytes, signal } = {}) {
  const r = routeFor('github', net);
  const tryOnce = async (proxy) => {
    const resp = await request(asset.url, { proxy, timeoutMs: 30000, signal });
    if (resp.status >= 400) { resp.res.resume(); throw Object.assign(new Error(`HTTP ${resp.status}`), { status: resp.status }); }
    const hash = createHash('sha256');
    await new Promise((resolve, reject) => {
      const out = createWriteStream(dest);
      let idle = setTimeout(() => resp.res.destroy(new Error('30 秒没收到数据')), 30000);
      resp.res.on('data', (c) => { clearTimeout(idle); idle = setTimeout(() => resp.res.destroy(new Error('30 秒没收到数据')), 30000); hash.update(c); onBytes?.(c.length); });
      resp.res.on('error', (e) => { clearTimeout(idle); out.destroy(); reject(e); });
      resp.res.pipe(out);
      out.on('finish', () => { clearTimeout(idle); resolve(); });
      out.on('error', reject);
    });
    const got = hash.digest('hex');
    if (asset.sha256 && got !== asset.sha256) throw Object.assign(new Error(`${asset.name} 校验没通过（sha256 对不上）`), { fatal: true });
    const size = (await stat(dest)).size;
    if (asset.size && size !== asset.size) throw new Error(`${asset.name} 大小不对（${size}，应为 ${asset.size}）`);
  };
  try { await tryOnce(r.proxy); } catch (e) {
    if (signal?.aborted || e?.fatal || r.alt === r.proxy) throw e;
    await tryOnce(r.alt);
  }
}

function sh(file, args, { timeout = 60000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, cwd, windowsHide: true, maxBuffer: 16 << 20 }, (e, stdout, stderr) => {
      if (e) { e.stdout = stdout; e.stderr = stderr; reject(e); } else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// Windows 10 起自带的 bsdtar 能解 zip；别用 PATH 里的 tar（可能是 Git 带的 GNU tar，解不了 zip）
function tarExe() { return WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar'; }

export async function extract(archive, dir) {
  await mkdir(dir, { recursive: true });
  if (/\.zip$/i.test(archive) && !WIN) {
    try { await sh('unzip', ['-q', '-o', archive, '-d', dir], { timeout: 300000 }); return; } catch { /* 没 unzip 再试 tar */ }
  }
  await sh(tarExe(), ['-xf', archive, '-C', dir], { timeout: 300000 });
}

async function findExe(dir, name, depth = 4) {
  const ents = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of ents) if (e.isFile() && e.name === name) return path.join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of ents) if (e.isDirectory()) { const f = await findExe(path.join(dir, e.name), name, depth - 1); if (f) return f; }
  return null;
}

/**
 * 契约：smoke(engine) → { ok, note }（另给 version、devices）。
 * 跑 `llama-server --version`，再 `--list-devices`：GPU 版要能列出对应的显卡，否则算失败（多半是驱动 / 运行库不对）。
 */
export async function smoke(engine) {
  const exe = engine?.exe || (engine?.dir ? path.join(engine.dir, EXE()) : '');
  if (!exe || !existsSync(exe)) return { ok: false, note: '找不到 llama-server（文件被删了，或被杀毒软件隔离了）' };
  let version = '';
  try {
    const { stdout, stderr } = await sh(exe, ['--version'], { timeout: 30000, cwd: path.dirname(exe) });
    const text = `${stdout}\n${stderr}`;
    // 新格式「version: 0.6.0-dev (build 11435, commit 43fe9c642)」，老格式「version: 4567 (abc1234)」
    const build = text.match(/\(build (\d+)/i)?.[1] || text.match(/version:\s*(\d+)\s*\(/i)?.[1];
    version = build ? `b${build}` : (text.match(/version:\s*(.+)/i)?.[1] || '').trim();
  } catch (e) {
    const msg = `${e?.stderr || ''}${e?.stdout || ''}`.trim().split(/\r?\n/).slice(-2).join(' ') || e?.message;
    const code = e?.code;
    // Windows：0xC0000135 = 缺 DLL（多半是 CUDA 运行库没装上）
    if (code === 3221225781 || /0xc0000135|dll/i.test(String(msg))) return { ok: false, note: '启动不了：缺运行库（CUDA 包没带全或 VC++ 运行库没装）' };
    return { ok: false, note: `启动不了：${String(msg).slice(0, 160)}` };
  }
  let devices = [];
  try {
    const { stdout, stderr } = await sh(exe, ['--list-devices'], { timeout: 60000, cwd: path.dirname(exe) });
    devices = `${stdout}\n${stderr}`.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^(CUDA|Vulkan|ROCm|Metal|SYCL|MTL|BLAS)\d*\s*:/i.test(l));
  } catch { /* 老版本没有 --list-devices */ }
  const backend = engine?.backend;
  const want = { cuda: /^CUDA/i, vulkan: /^Vulkan/i, rocm: /^ROCm/i, metal: /^(Metal|MTL)/i }[backend];
  if (want && !devices.some((d) => want.test(d))) {
    return { ok: false, version, devices, note: `${backend.toUpperCase()} 版没认出显卡（驱动太旧或不支持这张卡）` };
  }
  return { ok: true, version, devices, note: devices.length ? `能用：${devices[0]}` : '能用（CPU）' };
}

/**
 * 契约：install({ tag, backend, dir, onProgress, signal }) → EngineRecord。
 * 另收：hw（选包用，见 pickAssets）、net（{ proxy, netPlan }）、rel（已查好的发布，省一次 API）、fallback（默认 true：没指定 backend 时失败自动退档）。
 * onProgress({ pct, note, state, backend })。失败抛错，err.attempts = [{ backend, note }]。
 */
export async function install({ tag, backend, dir, onProgress, signal, hw = {}, net = {}, rel, fallback = true } = {}) {
  if (!dir) throw new Error('没给安装目录');
  const say = (x) => { try { onProgress?.(x); } catch { /* 回调错误不影响安装 */ } };
  say({ pct: 0, state: 'running', note: '查最新版本' });
  const r = rel || (tag ? await release(tag, { net: { ...net, signal } }) : await latest({ net: { ...net, signal } }));
  let cands = pickAssets(r.assets, hw);
  if (backend) cands = cands.filter((c) => c.backend === backend);
  if (!fallback || backend) cands = cands.slice(0, 1);
  if (!cands.length) throw new Error(backend ? `${r.tag} 里没有适合这台机器的 ${backend} 版` : `${r.tag} 里没有适合这台机器的包`);
  await mkdir(dir, { recursive: true });
  const attempts = [];
  for (const c of cands) {
    if (signal?.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
    const final = path.join(dir, `${r.tag}-${c.backend}`);
    const tmp = path.join(dir, `.tmp-${r.tag}-${c.backend}-${process.pid}`);
    const dl = path.join(dir, '.dl');
    try {
      await rm(tmp, { recursive: true, force: true });
      await mkdir(dl, { recursive: true });
      const files = [c.main, ...c.extra];
      const total = files.reduce((s, a) => s + (a.size || 0), 0); let got = 0;
      say({ pct: 1, state: 'running', backend: c.backend, note: `下载 ${c.main.name}（${(total / 1048576).toFixed(0)} MB）：${c.why}` });
      for (const a of files) {
        const dest = path.join(dl, a.name);
        let ok = false;
        try { ok = (await stat(dest)).size === a.size && a.sha256 && (await sha256File(dest)) === a.sha256; } catch { ok = false; }
        if (ok) { got += a.size; continue; }
        await downloadAsset(a, dest, { net, signal, onBytes: (n) => { got += n; say({ pct: Math.min(80, Math.round(got / total * 80)), state: 'running', backend: c.backend, note: `下载中 ${(got / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB` }); } });
      }
      say({ pct: 82, state: 'running', backend: c.backend, note: '解压' });
      for (const a of files) await extract(path.join(dl, a.name), tmp);
      const exe = await findExe(tmp, EXE(hw.platform));
      if (!exe) throw new Error('包里没找到 llama-server');
      const binDir = path.dirname(exe);
      // cudart 包解到了根目录、主程序在子目录时，把 DLL 挪到主程序旁边
      if (binDir !== tmp) for (const e of await readdir(tmp, { withFileTypes: true })) if (e.isFile() && /\.(dll|so(\.\d+)*)$/i.test(e.name)) await rename(path.join(tmp, e.name), path.join(binDir, e.name)).catch(() => {});
      if (!WIN) for (const e of await readdir(binDir)) if (/^llama-|\.so/.test(e)) await chmod(path.join(binDir, e), 0o755).catch(() => {});
      say({ pct: 90, state: 'running', backend: c.backend, note: '试运行' });
      const probe = await smoke({ exe, backend: c.backend });
      if (!probe.ok) throw new Error(probe.note);
      await rm(final, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      await moveDir(tmp, final);
      const exeFinal = path.join(final, path.relative(tmp, exe));
      // 装好了：下载缓存整个清掉（含前面退档那几种的包，留着只占地方）
      await rm(dl, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
      // 不再把冒烟输出和报错原文写进 note（页面会把 note 当一句话显示）：退档记成结构化的 fellBack，页面自己拼「CUDA 13.5 没装上」
      const rec = {
        id: `llamacpp-${r.tag}-${c.backend}`, kind: 'llamacpp', version: r.tag, backend: c.backend, ...(c.variant ? { variant: c.variant } : {}),
        dir: path.dirname(exeFinal), exe: exeFinal, managed: true, addedAt: Date.now(),
        ...(attempts.length ? { fellBack: attempts } : {}),
      };
      say({ pct: 100, state: 'done', backend: c.backend, tag: r.tag, note: `装好了：llama.cpp ${r.tag} ${c.backend}${c.variant ? ` ${c.variant}` : ''}` });
      return rec;
    } catch (e) {
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
      if (e?.name === 'AbortError' || signal?.aborted) throw e;
      attempts.push({ backend: c.backend, ...(c.variant ? { variant: c.variant } : {}), note: String(e?.message || e).slice(0, 200) });
      say({ pct: 0, state: 'running', backend: c.backend, note: `${c.backend} 版不行：${attempts.at(-1).note}${cands.indexOf(c) < cands.length - 1 ? '，换下一种' : ''}` });
    }
  }
  const err = new Error(`llama.cpp 装不上：${attempts.map((x) => `${x.backend}${x.variant ? ` ${x.variant}` : ''}——${x.note}`).join('；')}`);
  err.attempts = attempts;
  say({ pct: 0, state: 'error', note: err.message });
  throw err;
}

/**
 * 临时目录 → 正式目录。Windows 上刚跑过 llama-server（冒烟）的目录，进程句柄没放干净或杀毒软件在扫新执行过的 exe 时，
 * 改名会 EPERM / EACCES / EBUSY——12-05 真机装 b12977 时 CUDA 13.5 包就因此被当成「装不上」，白白退到 12.4。
 * 隔一会儿重试（默认最多约 17 秒）；还不行就复制过去再删临时目录（删不掉就留着，不算失败）。tries / waitMs 给测试缩短用。
 */
export async function moveDir(from, to, { tries = 12, waitMs = 250 } = {}) {
  for (let i = 0; ; i++) {
    try { await rename(from, to); return 'rename'; } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e?.code)) throw e;
      if (i >= tries) break;
      await new Promise((r) => setTimeout(r, Math.min(waitMs * (i + 1), 2000)));
    }
  }
  try { await cp(from, to, { recursive: true, force: true }); } catch (e) { await rm(to, { recursive: true, force: true }).catch(() => {}); throw e; }
  await rm(from, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
  return 'copy';
}

async function sha256File(f) {
  const h = createHash('sha256');
  await new Promise((resolve, reject) => { const s = createReadStream(f); s.on('data', (c) => h.update(c)); s.on('end', resolve); s.on('error', reject); });
  return h.digest('hex');
}

/** 插件自己装的引擎放这里：<dataDir>/bin/llama.cpp */
export function managedDir(dataDir) { return path.join(dataDir, 'bin', 'llama.cpp'); }

/** 本机已有的 llama-server（迁移 / 手动指定前探一下）：给目录，找 exe 并冒烟 */
export async function probeDir(dir) {
  const exe = await findExe(dir, EXE(), 3);
  if (!exe) return { ok: false, note: '这个目录里没有 llama-server' };
  const s = await smoke({ exe });
  const backend = s.devices?.some((d) => /^CUDA/i.test(d)) ? 'cuda' : s.devices?.some((d) => /^Vulkan/i.test(d)) ? 'vulkan' : s.devices?.some((d) => /^(Metal|MTL)/i.test(d)) ? 'metal' : s.ok ? 'cpu' : 'unknown';
  return { ...s, exe, dir: path.dirname(exe), backend, version: /^b\d+$/.test(s.version || '') ? s.version : null };
}

