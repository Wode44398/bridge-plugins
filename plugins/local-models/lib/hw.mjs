// 体检：这台机器能不能跑本机模型、该装哪种引擎、推荐哪一档模型。
// 每项 { id, title, ok:'ok'|'warn'|'fail', value, fix? }，value / fix 都写人话。
// 档位 tier：cpu / 8g / 12g / 16g / 24g / 32g+ / mac-8 / mac-16 / mac-24 / mac-32 / mac-64 / mac-128。
import os from 'node:os';
import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { statfs, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { listGpus, ramInfo } from './vram.mjs';
import { measureNet } from './sources.mjs';

const WIN = process.platform === 'win32';
const GB = 2 ** 30;

function runPs(script, timeout = 15000) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout, windowsHide: true, maxBuffer: 16 << 20 }, (e, out) => (e ? reject(e) : resolve(out)));
  });
}

// ── 容器 ─────────────────────────────────────────────────────────────────────
export function inContainer() {
  if (WIN) return null;
  try { if (existsSync('/.dockerenv') || existsSync('/run/.containerenv')) return 'docker'; } catch { /* 读不到 */ }
  try {
    const cg = readFileSync('/proc/1/cgroup', 'utf8');
    if (/docker|kubepods|containerd|libpod/.test(cg)) return /kubepods/.test(cg) ? 'kubernetes' : 'docker';
  } catch { /* 不是 Linux */ }
  if (process.env.container) return process.env.container;
  return null;
}

// ── 系统名 ───────────────────────────────────────────────────────────────────
export function osLabel() {
  const arch = os.arch();
  if (WIN) {
    const build = Number(os.release().split('.')[2] || 0);
    return `Windows ${build >= 22000 ? '11' : '10'} ${arch}`;
  }
  if (process.platform === 'darwin') return `macOS ${os.release()} ${arch}`;
  let name = 'Linux';
  try { const r = readFileSync('/etc/os-release', 'utf8'); name = r.match(/^PRETTY_NAME="?([^"\n]+)/m)?.[1] || name; } catch { /* 没有 os-release */ }
  return `${name} ${arch}`;
}

// ── 档位 ─────────────────────────────────────────────────────────────────────
/** gpu：主力卡（listGpus 的第一张非核显）；ramGB：内存。 */
export function tierOf({ gpu, ramGB, platform = process.platform, arch = os.arch() } = {}) {
  if (platform === 'darwin') {
    if (arch !== 'arm64') return 'cpu';
    const mem = gpu?.unifiedGB || ramGB || 8;
    for (const t of [8, 16, 24, 32, 64]) if (mem <= t + 1) return `mac-${t}`;
    return 'mac-128';
  }
  const v = gpu && !gpu.integrated && gpu.backend !== 'none' ? gpu.totalMiB / 1024 : 0;
  if (v < 6) return 'cpu';
  if (v < 10) return '8g';
  if (v < 14) return '12g';
  if (v < 20) return '16g';
  if (v < 28) return '24g';
  return '32g+';
}

export const TIER_LABEL = {
  cpu: '只用 CPU', '8g': '8 GB 显卡', '12g': '12 GB 显卡', '16g': '16 GB 显卡', '24g': '24 GB 显卡', '32g+': '32 GB 及以上显卡',
  'mac-8': 'Mac 8 GB', 'mac-16': 'Mac 16 GB', 'mac-24': 'Mac 24 GB', 'mac-32': 'Mac 32 GB', 'mac-64': 'Mac 64 GB', 'mac-128': 'Mac 128 GB 以上',
};

// ── 磁盘 ─────────────────────────────────────────────────────────────────────
export async function diskFree(dir) {
  let p = path.resolve(dir);
  // 目录还没建：往上找到存在的那一级
  while (!existsSync(p)) { const up = path.dirname(p); if (up === p) break; p = up; }
  try { const s = await statfs(p); return { freeGB: +(s.bavail * s.bsize / GB).toFixed(1), totalGB: +(s.blocks * s.bsize / GB).toFixed(1) }; } catch { return null; }
}

export async function writable(dir) {
  try {
    await mkdir(dir, { recursive: true });
    const f = path.join(dir, `.lm-write-test-${process.pid}`);
    await writeFile(f, 'ok'); await rm(f, { force: true });
    return true;
  } catch { return false; }
}

/** Windows 上各个盘的剩余空间：[{ root:'E:\\', freeGB }]，从大到小。 */
export async function drives() {
  if (!WIN) return [];
  const out = [];
  for (const c of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${c}:\\`;
    if (!existsSync(root)) continue;
    const d = await diskFree(root);
    if (d && d.totalGB > 0) out.push({ root, ...d });
  }
  return out.sort((a, b) => b.freeGB - a.freeGB);
}

/**
 * 模型放哪：配置里写了就用；否则迁移来的 E:\LLM\models（在就用）；否则剩余空间最大的那块盘上的 LocalModels\；
 * 非 Windows：~/LocalModels（数据根所在盘），容器里用数据目录下的 models/。
 */
export async function defaultModelDir({ configured = '', dataDir = '', migrated = [] } = {}) {
  if (configured) return { dir: configured, why: '设置里指定的' };
  for (const m of migrated) if (m && existsSync(m)) return { dir: m, why: '原来就放在这里' };
  if (WIN) {
    const ds = await drives();
    if (ds.length) return { dir: path.join(ds[0].root, 'LocalModels'), why: `${ds[0].root.slice(0, 2)} 盘剩余空间最大（${ds[0].freeGB} GB）` };
  }
  if (inContainer() && dataDir) return { dir: path.join(dataDir, 'models'), why: '在容器里，放进数据目录（记得挂卷）' };
  return { dir: path.join(os.homedir(), 'LocalModels'), why: '用户目录下' };
}

// ── 端口 ─────────────────────────────────────────────────────────────────────
export function portFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.createServer(); s.unref();
    s.once('error', () => resolve(false));
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)));
  });
}

// ── 杀毒软件（只查 Windows Defender；查不了就不报这项）─────────────────────────
export async function defenderHits(needles = ['llama', 'ggml']) {
  if (!WIN) return null;
  try {
    const out = await runPs(`$d=Get-MpThreatDetection -ErrorAction Stop; $d | % { ($_.Resources -join ' | ') + "\`t" + $_.InitialDetectionTime.ToString('s') }`);
    const hits = String(out).split(/\r?\n/).filter(Boolean).filter((l) => needles.some((n) => l.toLowerCase().includes(n.toLowerCase())));
    return hits.map((l) => { const [res, at] = l.split('\t'); return { res: res.slice(0, 300), at }; });
  } catch { return null; }
}

// ── 体检 ─────────────────────────────────────────────────────────────────────
const check = (id, title, ok, value, fix) => ({ id, title, ok, value, ...(fix ? { fix } : {}) });

/**
 * 契约：doctor({ quick }) → { checks, tier, summary }（另带 hw / net / modelDir，给推荐与装引擎用）。
 * opts：{ quick, modelDir（配置里的）, dataDir, migratedDirs, routerPort, routerOwnPort（插件自己的路由已经在这个端口上）,
 *         proxy（ctx.net.proxy()）, engines（已装的引擎记录，可省）, signal, _gpus / _ram（测试注入）}
 * quick：跳过测速与杀毒软件检查（1 秒内回）。
 */
export async function doctor(opts = {}) {
  const { quick = false, signal } = opts;
  const checks = [];
  const platform = opts._platform || process.platform;
  const arch = opts._arch || os.arch();
  const container = opts._container !== undefined ? opts._container : inContainer();

  // 系统
  const supported = (platform === 'win32' && ['x64', 'arm64'].includes(arch)) || (platform === 'linux' && ['x64', 'arm64'].includes(arch)) || platform === 'darwin';
  checks.push(check('os', '系统', supported ? 'ok' : 'fail', opts._osLabel || osLabel(),
    supported ? null : '这个系统 / 架构没有现成的 llama.cpp 包。可以在「添加模型 › 已在跑的服务」里接别的电脑上跑着的模型'));

  // 显卡
  const gpus = opts._gpus || await listGpus().catch(() => []);
  const gpu = gpus.find((g) => !g.integrated) || null;
  const ram = opts._ram || ramInfo();
  if (container) checks.push(check('container', '运行环境', gpu ? 'ok' : 'warn', `在 ${container === 'kubernetes' ? 'Kubernetes' : 'Docker'} 容器里`,
    gpu ? null : '容器里看不到显卡。N 卡要装 NVIDIA Container Toolkit，再在 docker-compose 的这个服务下加：\n  deploy:\n    resources:\n      reservations:\n        devices:\n          - driver: nvidia\n            count: all\n            capabilities: [gpu]\n然后重建容器。AMD 卡把 /dev/kfd 和 /dev/dri 透进去（devices: ["/dev/kfd", "/dev/dri"]）。'));
  if (!gpu) {
    checks.push(check('gpu', '显卡', 'warn', gpus.length ? `只有核显（${gpus[0].name}）` : '没找到能用的显卡',
      '只能用 CPU 跑小模型，回答会比较慢（几到十几个字每秒）。有显卡的电脑在局域网里的话，可以在那台上跑模型，再在「添加模型 › 已在跑的服务」里接过来'));
  } else {
    const gb = (gpu.totalMiB / 1024).toFixed(gpu.totalMiB % 1024 ? 1 : 0);
    let ok = gpu.totalMiB >= 6 * 1024 ? 'ok' : 'warn';
    let value = gpu.unified ? `${gpu.name}，统一内存可给模型约 ${gb} GB` : `${gpu.name}，显存 ${gb} GB`;
    let fix = ok === 'warn' ? '显存不到 6 GB：只推荐很小的模型，大一点的会放不下或很慢' : null;
    if (gpu.vendor === 'nvidia') {
      value += gpu.driver ? `，驱动 ${gpu.driver}` : '';
      if (gpu.smiMissing) { ok = 'warn'; fix = '认出了 N 卡，但 nvidia-smi 不能用（驱动没装好？）。先到 NVIDIA 官网装最新驱动；不装也能用 Vulkan 版，只是慢一些'; }
      else if (parseFloat(gpu.driver) < 550) { ok = 'warn'; fix = `驱动 ${gpu.driver} 太旧，装不了 CUDA 版的引擎（要 550 以上，建议 580 以上）。会先用 Vulkan 版；升级驱动后在「引擎」里重装一次更快`; }
    }
    checks.push(check('gpu', '显卡', ok, value, fix));
  }

  // 内存
  const ramOk = ram.totalGB >= 16 ? 'ok' : 'warn';
  checks.push(check('ram', '内存', ramOk, `${ram.totalGB} GB（已用 ${ram.usedGB} GB）`, ramOk === 'warn' ? '内存不到 16 GB：加载模型时系统可能变卡，只推荐小模型' : null));

  // 模型目录：剩余空间、能不能写
  const md = await defaultModelDir({ configured: opts.modelDir, dataDir: opts.dataDir, migrated: opts.migratedDirs || [] });
  const free = await diskFree(md.dir);
  const canWrite = opts._writable !== undefined ? opts._writable : await writable(md.dir);
  if (!canWrite) checks.push(check('disk', '模型存放位置', 'fail', `${md.dir}（写不进去）`, '这个目录没有写入权限。到插件设置的「模型存放位置」换一个有权限的文件夹'));
  else if (free && free.freeGB < 20) checks.push(check('disk', '模型存放位置', 'warn', `${md.dir}，剩 ${free.freeGB} GB`, '剩余空间不到 20 GB，下一个中等模型就满了。清理一下，或在设置里把「模型存放位置」换到空的盘'));
  else checks.push(check('disk', '模型存放位置', 'ok', `${md.dir}${free ? `，剩 ${free.freeGB} GB` : ''}（${md.why}）`));

  // 端口
  if (opts.routerPort) {
    const p = Number(opts.routerPort);
    const ok = opts.routerOwnPort === p || opts._portFree === true || (opts._portFree === undefined && await portFree(p));
    checks.push(check('port', '模型路由端口', ok ? 'ok' : 'warn', ok ? `${p} 可用` : `${p} 被别的程序占着`, ok ? null : `会自动顺延到下一个空端口，不影响使用。想固定就在设置里换一个端口`));
  }

  // 网络（测速：直连、走代理各一次）
  let netRes = null;
  if (!quick) {
    netRes = opts._net || await measureNet({ proxy: opts.proxy || '', signal }).catch(() => null);
    if (netRes) {
      const fmt = (site) => {
        const p = netRes.plan[site];
        if (!p) return '连不上';
        return `${p.mirror ? '经 hf-mirror ' : ''}${p.via === 'proxy' ? '走代理' : '直连'} ${p.mbps >= 1 ? p.mbps.toFixed(0) : p.mbps.toFixed(2)} MB/s`;
      };
      checks.push(check('net-github', '下载引擎（GitHub）', netRes.plan.github ? (netRes.plan.github.mbps < 1 ? 'warn' : 'ok') : 'fail', fmt('github'),
        !netRes.plan.github ? '连不上 GitHub：装不了引擎。在 bridge 的「设置 › 网络」里配一个能用的代理，或手动下好 llama.cpp 后在「引擎」里指过去'
          : netRes.plan.github.mbps < 1 ? 'GitHub 很慢，装引擎要等一会儿' : null));
      const ms = netRes.plan.ms; const hf = netRes.plan.hf;
      const bestModel = Math.max(ms?.mbps || 0, hf?.mbps || 0);
      checks.push(check('net-models', '下载模型（ModelScope / Hugging Face）', bestModel > 0 ? (bestModel < 2 ? 'warn' : 'ok') : 'fail',
        `ModelScope ${fmt('ms')}；Hugging Face ${fmt('hf')}`,
        bestModel === 0 ? '两个模型站都连不上：只能用本机已有的模型文件，或接已在跑的服务' : bestModel < 2 ? '下载会很慢（几 GB 的模型要几十分钟以上）' : null));
    }
    const hits = opts._defender !== undefined ? opts._defender : await defenderHits();
    if (Array.isArray(hits)) {
      checks.push(check('antivirus', '杀毒软件', hits.length ? 'warn' : 'ok', hits.length ? `Windows Defender 拦过 ${hits.length} 次引擎文件` : '没拦过引擎文件',
        hits.length ? `Defender 把 llama.cpp 的文件当成威胁隔离过（${hits[0].res.slice(0, 120)}）。到「Windows 安全中心 › 病毒和威胁防护 › 保护历史记录」里还原，并把插件数据目录加进排除项` : null));
    }
  }

  // 已装引擎
  if (Array.isArray(opts.engines)) {
    const ll = opts.engines.filter((e) => e.kind === 'llamacpp');
    checks.push(check('engine', '引擎', ll.length ? 'ok' : 'warn', ll.length ? ll.map((e) => `llama.cpp ${e.version || ''} ${e.backend || ''}`.trim()).join('、') : '还没装 llama.cpp', ll.length ? null : '点「帮我装好」或在「引擎」里装一个（自动挑适合这张卡的版本）'));
  }

  // 图像模型（Qwen Image 2.1）要的 Python ≥ 3.11 与 git：只在要装图像模型时查（opts.python，页面「添加模型 › 图像模型」带上）
  if (opts.python) {
    const { pythonCheck, gitCheck } = await import('./image-install.mjs');
    for (const c of [await pythonCheck({ platform }), await gitCheck()]) checks.push(check(c.id, c.title, c.ok, c.value, c.fix || null));
  }

  const tier = tierOf({ gpu, ramGB: ram.totalGB, platform, arch });
  const fails = checks.filter((c) => c.ok === 'fail').length;
  const warns = checks.filter((c) => c.ok === 'warn').length;
  const summary = fails ? `有 ${fails} 项过不去，先照提示修一下` : `${TIER_LABEL[tier] || tier}${warns ? `，${warns} 项要留意` : '，都没问题'}`;
  return {
    checks, tier, tierLabel: TIER_LABEL[tier] || tier, summary,
    hw: { platform, arch, container: container || null, gpus, gpu, ram },
    modelDir: md.dir,
    ...(netRes ? { net: netRes } : {}),
    at: new Date().toISOString(),
  };
}

// 读 doctor 结果里给装引擎用的那部分
export function engineHints(doc) {
  const g = doc?.hw?.gpu;
  return {
    platform: doc?.hw?.platform || process.platform,
    arch: doc?.hw?.arch || os.arch(),
    vendor: g?.vendor || null,
    cuda: g?.cuda || null,
    cc: g?.cc || null,
    driver: g?.driver || null,
  };
}

