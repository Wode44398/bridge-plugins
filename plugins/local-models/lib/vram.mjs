// 显存：读数 + 估算 + 加载后校准。
//
// 读数
//   整卡：N 卡走 nvidia-smi（几十毫秒）。AMD / Intel：Windows 读注册表 HardwareInformation.qwMemorySize（总量），
//         已用读性能计数器「GPU Adapter Memory」；Linux 读 sysfs mem_info_vram_total / used（amdgpu），退到 rocm-smi。
//         Mac：统一内存，按系统给 GPU 的上限（约 3/4，16 GB 及以下约 2/3）算总量。
//   进程：Windows 的 nvidia-smi 按进程一律 N/A（WDDM），只能读性能计数器「GPU Process Memory」——要起一次 PowerShell，
//         照 harness/server/localai.ts 的 localGpuInfo；Linux 用 nvidia-smi --query-compute-apps。
//         sharedMiB 是「借的系统内存」：WDDM 显存不够时静默借内存、速度腰斩，比基线（约 400–650 MiB）涨了就是溢出。
// 估算（MiB）
//   已知模型用实测拟合：Qwen3.8 27B（qwen35、65 层、5120 宽）进程独占 = 基础 19220（含识图 1136、MTP 2272）
//   + 每 1k 上下文 q8_0 44 / q4_0 28（64k–256k 四点严格线性）。拟合用的是 17,559,178,144 字节的旧文件，新文件按差值补。
//   其余从 GGUF 头推：权重 ≈ 文件大小（保守：词嵌入其实留在内存里），KV = 有 KV 的层 × KV 头 × (K 维 + V 维) × 每元素字节，
//   再乘 1.3 加 4 MiB/1k（计算缓冲随上下文涨；用 27B 的实测反推的系数）。混合注意力（Qwen3.5+ 的线性注意力层）
//   只算有 KV 的那几层；推不出层数就按全部层算（偏大、保守）。
//   Qwen4：n-gram 表（meta.pleBytes，单独一个分片）由 llama.cpp 留在内存，不算显存；MTP 层在主文件里（meta.mtpBuiltin），
//   投机解码只多草稿那一路的缓存与计算缓冲（先按 600 MiB，加载后有校准就用实测）。
//   校准：加载后量到的真实占用记下来（meta.calib），同一组 kv / 识图 / 草稿设置下优先用它，上下文不同按 KV 斜率推。
import { execFile } from 'node:child_process';
import os from 'node:os';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const MiB = 1048576;

function run(file, args, { timeout = 8000, encoding = 'utf8' } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, windowsHide: true, encoding, maxBuffer: 32 << 20 }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); } else resolve(stdout);
    });
  });
}
function ps(script, timeout = 12000) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout });
}

// 测试用：替换命令执行（假硬件）
let runner = { run, ps };
export function _setRunner(r) { runner = r ? { ...{ run, ps }, ...r } : { run, ps }; cache.clear(); }

const cache = new Map();
async function cached(key, ms, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.v;
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  return v;
}

// ── N 卡 ─────────────────────────────────────────────────────────────────────
/** nvidia-smi 的每张卡：[{ name, totalMiB, usedMiB, driver, cc, cuda }]（cuda = 驱动支持的最高 CUDA 版本，如 '13.5'） */
export async function nvidiaGpus({ fresh = false } = {}) {
  return cached('nvsmi', fresh ? 0 : 3000, async () => {
    let csv;
    try { csv = await runner.run('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,driver_version,compute_cap', '--format=csv,noheader,nounits'], { timeout: 6000 }); } catch { return []; }
    const gpus = String(csv).split(/\r?\n/).filter((l) => l.trim()).map((l) => {
      const [name, total, used, driver, cc] = l.split(',').map((s) => s.trim());
      return { name, totalMiB: Number(total) || 0, usedMiB: Number(used) || 0, driver, cc: Number(cc) || null };
    }).filter((g) => g.name && g.totalMiB > 0);
    if (!gpus.length) return [];
    // 表头里的 CUDA 版本：老驱动写「CUDA Version: 12.4」，新驱动（621.x）写「CUDA UMD Version: 13.5」
    try {
      const head = await runner.run('nvidia-smi', [], { timeout: 6000 });
      const m = String(head).match(/CUDA (?:UMD )?Version:\s*([\d.]+)/i);
      if (m) for (const g of gpus) g.cuda = m[1];
    } catch { /* 读不到就按驱动版本推 */ }
    for (const g of gpus) if (!g.cuda) g.cuda = cudaFromDriver(g.driver);
    return gpus;
  });
}

/** 驱动版本 → 支持的最高 CUDA（只在读不到表头时兜底，按 NVIDIA 的最低驱动表取保守值）。 */
export function cudaFromDriver(driver) {
  const v = parseFloat(driver);
  if (!v) return null;
  if (v >= 580) return '13.0';
  if (v >= 570) return '12.8';
  if (v >= 550) return '12.4';
  if (v >= 525) return '12.0';
  if (v >= 450) return '11.0';
  return null;
}

// ── Windows 注册表：所有显示适配器 ────────────────────────────────────────────
const CLASS_KEY = String.raw`HKLM\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}`;
const VENDORS = { '10de': 'nvidia', '1002': 'amd', '8086': 'intel', '106b': 'apple', '5143': 'qualcomm' };

/** [{ name, vendor, totalMiB, driver, integrated }]；虚拟显示器（Root\…）不要 */
export async function windowsAdapters() {
  if (!WIN && !runner._fakeWin) return [];
  return cached('winreg', 60000, async () => {
    let out;
    try { out = await runner.run('reg', ['query', CLASS_KEY, '/s'], { timeout: 8000, encoding: 'latin1' }); } catch (e) { out = e?.stdout || ''; }
    return parseRegAdapters(String(out));
  });
}

export function parseRegAdapters(text) {
  const blocks = String(text).split(/\r?\n(?=HKEY_)/);
  const list = [];
  for (const b of blocks) {
    const head = b.split(/\r?\n/)[0];
    if (!/\\\d{4}\s*$/.test(head)) continue;
    const val = (k) => { const m = b.match(new RegExp(`^\\s+${k.replace(/\./g, '\\.')}\\s+REG_\\w+\\s+(.*)$`, 'mi')); return m ? m[1].trim() : null; };
    const name = val('DriverDesc'); const dev = val('MatchingDeviceId') || '';
    if (!name || !/^pci\\/i.test(dev)) continue;
    const ven = (dev.match(/ven_([0-9a-f]{4})/i)?.[1] || '').toLowerCase();
    const q = val('HardwareInformation.qwMemorySize');
    let bytes = q ? Number(BigInt(q.startsWith('0x') ? q : `0x${q}`)) : 0;
    if (!bytes) { const d = val('HardwareInformation.MemorySize'); if (d && /^0x/i.test(d)) bytes = Number(d); }
    const vendor = VENDORS[ven] || 'other';
    const totalMiB = Math.round(bytes / MiB);
    // 核显：AMD「Radeon(TM) Graphics」/ Intel UHD、Iris，或显存报得很小（≤ 2 GB 多半是从内存划的）
    const integrated = /^AMD Radeon\(TM\) Graphics$|Radeon\(TM\) \d{3,4}M|UHD|Iris|Intel\(R\) Graphics|Intel\(R\) Arc\(TM\) Graphics$/i.test(name) || (vendor !== 'nvidia' && totalMiB > 0 && totalMiB <= 2048);
    list.push({ name, vendor, totalMiB, driver: val('DriverVersion'), integrated });
  }
  return list;
}

// ── Linux：amdgpu / Intel 的 sysfs ──────────────────────────────────────────
async function linuxDrmGpus() {
  const out = [];
  let cards = [];
  try { cards = (await readdir('/sys/class/drm')).filter((n) => /^card\d+$/.test(n)); } catch { return out; }
  for (const c of cards) {
    const dev = path.join('/sys/class/drm', c, 'device');
    const rd = async (f) => { try { return (await readFile(path.join(dev, f), 'utf8')).trim(); } catch { return null; } };
    const ven = (await rd('vendor'))?.replace(/^0x/, '').toLowerCase();
    const vendor = VENDORS[ven] || 'other';
    if (vendor === 'nvidia') continue; // 走 nvidia-smi
    const total = Number(await rd('mem_info_vram_total')) || 0;
    const used = Number(await rd('mem_info_vram_used')) || 0;
    if (!vendor || vendor === 'other') continue;
    out.push({ name: vendor === 'amd' ? 'AMD GPU' : 'Intel GPU', vendor, totalMiB: Math.round(total / MiB), usedMiB: Math.round(used / MiB), integrated: total > 0 && total <= 2 << 30 });
  }
  // 名字：rocm-smi 有就补上
  if (out.some((g) => g.vendor === 'amd')) {
    try {
      const j = JSON.parse(await runner.run('rocm-smi', ['--showproductname', '--json'], { timeout: 5000 }));
      const names = Object.values(j).map((x) => x['Card series'] || x['Card SKU']).filter(Boolean);
      out.filter((g) => g.vendor === 'amd').forEach((g, i) => { if (names[i]) g.name = names[i]; });
    } catch { /* 没装 rocm-smi */ }
  }
  return out;
}

// ── Mac ─────────────────────────────────────────────────────────────────────
async function macGpu() {
  let chip = 'Apple Silicon';
  try { chip = (await runner.run('sysctl', ['-n', 'machdep.cpu.brand_string'], { timeout: 3000 })).trim() || chip; } catch { /* 用默认名 */ }
  const totalGB = os.totalmem() / 2 ** 30;
  // macOS 给 GPU 的默认上限（recommendedMaxWorkingSetSize）：大内存约 3/4，16 GB 及以下约 2/3
  const ratio = totalGB > 16 ? 0.75 : 0.66;
  const totalMiB = Math.round((os.totalmem() / MiB) * ratio);
  const usedMiB = Math.round((os.totalmem() - os.freemem()) / MiB * ratio);
  return { name: chip, vendor: 'apple', totalMiB, usedMiB: Math.min(usedMiB, totalMiB), unified: true, integrated: false, unifiedGB: Math.round(totalGB) };
}

/**
 * 所有能用来跑模型的显卡（独显在前）。每项 { name, vendor, totalMiB, usedMiB?, driver?, cuda?, cc?, integrated, backend }
 * backend：nvidia → cuda，amd / intel → vulkan，Mac arm64 → metal。
 */
export async function listGpus({ fresh = false } = {}) {
  if (MAC && !runner._fakeWin) {
    if (os.arch() === 'arm64') return [{ ...(await macGpu()), backend: 'metal' }];
    return [];
  }
  const nv = (await nvidiaGpus({ fresh })).map((g) => ({ ...g, vendor: 'nvidia', integrated: false, backend: 'cuda' }));
  let others = [];
  if (WIN || runner._fakeWin) others = (await windowsAdapters()).filter((a) => a.vendor !== 'nvidia' && a.vendor !== 'other');
  else if (process.platform === 'linux') others = await linuxDrmGpus();
  others = others.map((g) => ({ ...g, backend: 'vulkan' }));
  // nvidia-smi 不在但注册表里有 N 卡（驱动坏了 / 没装全）：列出来，backend 记 vulkan
  if (!nv.length && (WIN || runner._fakeWin)) {
    const regNv = (await windowsAdapters()).filter((a) => a.vendor === 'nvidia');
    others.unshift(...regNv.map((g) => ({ ...g, backend: 'vulkan', smiMissing: true })));
  }
  const all = [...nv, ...others];
  return all.sort((a, b) => Number(a.integrated) - Number(b.integrated) || b.totalMiB - a.totalMiB);
}

/** 契约：gpuInfo() → { name, totalMiB, usedMiB, driver?, backend } —— 主力那张卡；没有就 backend:'none'。 */
export async function gpuInfo({ fresh = false } = {}) {
  const gpus = await listGpus({ fresh });
  const g = gpus.find((x) => !x.integrated) || null;
  if (!g) return { name: '', totalMiB: 0, usedMiB: 0, backend: 'none' };
  let usedMiB = g.usedMiB;
  if (usedMiB == null && WIN && g.backend === 'vulkan') usedMiB = await adapterUsedMiB().catch(() => null);
  return { name: g.name, totalMiB: g.totalMiB, usedMiB: usedMiB ?? 0, ...(g.driver ? { driver: g.driver } : {}), ...(g.cuda ? { cuda: g.cuda } : {}), backend: g.backend, ...(g.unified ? { unified: true } : {}) };
}

// Windows 非 N 卡的已用显存：所有适配器里最大的那个「Dedicated Usage」
async function adapterUsedMiB() {
  const out = await runner.ps(`$s=(Get-Counter '\\GPU Adapter Memory(*)\\Dedicated Usage' -ErrorAction SilentlyContinue).CounterSamples; ($s | Measure-Object CookedValue -Maximum).Maximum`);
  const v = Number(String(out).trim());
  return v > 0 ? Math.round(v / MiB) : null;
}

/** 契约：processVram(pid) → { dedicatedMiB, sharedMiB } | null */
export async function processVram(pid) {
  pid = Number(pid);
  if (!pid) return null;
  if (WIN || runner._fakeWin) {
    try {
      const out = await runner.ps(`$s=(Get-Counter '\\GPU Process Memory(pid_${pid}_*)\\*' -ErrorAction SilentlyContinue).CounterSamples;` +
        `$d=($s|?{$_.Path -like '*dedicated usage'}|Measure-Object CookedValue -Sum).Sum;` +
        `$h=($s|?{$_.Path -like '*shared usage'}|Measure-Object CookedValue -Sum).Sum;"$d,$h"`, 10000);
      const [d, h] = String(out).trim().split(',').map(Number);
      if (!(d > 0)) return null;
      return { dedicatedMiB: Math.round(d / MiB), sharedMiB: Math.round((h || 0) / MiB) };
    } catch { return null; }
  }
  try {
    const out = await runner.run('nvidia-smi', ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits'], { timeout: 6000 });
    let sum = 0;
    for (const l of String(out).split(/\r?\n/)) { const [p, m] = l.split(',').map((s) => Number(s.trim())); if (p === pid) sum += m || 0; }
    return sum > 0 ? { dedicatedMiB: sum, sharedMiB: 0 } : null;
  } catch { return null; }
}

/** 契约：otherProcs() → [{ name, mib }]（占显存的别的进程，≥ 100 MiB，从大到小；excludePids 里的不算） */
export async function otherProcs({ excludePids = [], minMiB = 100 } = {}) {
  const skip = new Set(excludePids.map(Number));
  let rows = [];
  if (WIN || runner._fakeWin) {
    // 只看主力那张卡（「GPU Adapter Memory」里已用最多的 luid）；按进程的「Dedicated Usage」是提交量，
    // 加起来常比整卡已用还多（dwm 动辄报 8 GB），所以按整卡已用等比例缩一下，免得页面上显得离谱。
    try {
      const out = await runner.ps(`$a=(Get-Counter '\\GPU Adapter Memory(*)\\Dedicated Usage' -ErrorAction SilentlyContinue).CounterSamples|Sort-Object CookedValue -Descending|Select-Object -First 1;` +
        `$l=($a.InstanceName -replace '^.*?(luid_0x[0-9a-f]+_0x[0-9a-f]+).*$','$1');"ADAPTER\`t$l\`t$([math]::Round($a.CookedValue/1MB))";` +
        `$s=(Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage' -ErrorAction SilentlyContinue).CounterSamples|?{$_.CookedValue -gt 0 -and $_.InstanceName -like "*$l*"};` +
        `$g=$s|%{ if($_.InstanceName -match 'pid_(\\d+)_'){ [pscustomobject]@{p=[int]$matches[1];v=$_.CookedValue} } }|Group-Object p|%{ [pscustomobject]@{p=[int]$_.Name;v=($_.Group|Measure-Object v -Sum).Sum} };` +
        `$g|%{ $n=(Get-Process -Id $_.p -ErrorAction SilentlyContinue).ProcessName; "$($_.p)\`t$n\`t$([math]::Round($_.v/1MB))" }`, 15000);
      const lines = String(out).split(/\r?\n/).map((l) => l.split('\t')).filter((x) => x.length === 3);
      const adapterUsed = Number(lines.find((x) => x[0] === 'ADAPTER')?.[2]) || 0;
      rows = lines.filter((x) => x[0] !== 'ADAPTER').map(([p, n, m]) => ({ pid: Number(p), name: n || `pid ${p}`, mib: Number(m) }));
      // 单个进程报的比整卡已用还多 = 计数器读数不可信（12-05 实见 bridge-client 报 320 GB），丢掉，别让它把别人的摊薄
      if (adapterUsed > 0) rows = rows.filter((r) => !(r.mib > adapterUsed));
      const sum = rows.reduce((s, r) => s + (r.mib || 0), 0);
      if (adapterUsed > 0 && sum > adapterUsed) for (const r of rows) r.mib = Math.round(r.mib * adapterUsed / sum);
    } catch { return []; }
  } else {
    try {
      const out = await runner.run('nvidia-smi', ['--query-compute-apps=pid,process_name,used_memory', '--format=csv,noheader,nounits'], { timeout: 6000 });
      rows = String(out).split(/\r?\n/).map((l) => l.split(',').map((s) => s.trim())).filter((x) => x.length >= 3).map(([p, n, m]) => ({ pid: Number(p), name: path.basename(n), mib: Number(m) }));
    } catch { return []; }
  }
  // 同名进程合并（浏览器几十个子进程）
  const by = new Map();
  for (const r of rows) {
    if (skip.has(r.pid) || !(r.mib > 0)) continue;
    const k = r.name.replace(/\.exe$/i, '');
    by.set(k, (by.get(k) || 0) + r.mib);
  }
  return [...by.entries()].map(([name, mib]) => ({ name, mib })).filter((x) => x.mib >= minMiB).sort((a, b) => b.mib - a.mib).slice(0, 12);
}

/** 契约：ramInfo() → { totalGB, usedGB } */
export function ramInfo() {
  const t = os.totalmem(); const f = os.freemem();
  return { totalGB: +(t / 2 ** 30).toFixed(1), usedGB: +((t - f) / 2 ** 30).toFixed(1) };
}

// ── 估算 ─────────────────────────────────────────────────────────────────────
const KV_BYTES = { f16: [2, 2], q8_0: [1.0625, 1.0625], q8q4: [1.0625, 0.5625], q4_0: [0.5625, 0.5625] };
// Qwen3.8 27B 实测拟合（进程独占，识图 + MTP 全开）
const QWEN38_27B = { base: 19220, vision: 1136, mtp: 2272, per1k: { q8_0: 44, q4_0: 28, q8q4: 36, f16: 80 }, refBytes: 17559178144 };

const calibs = new Map(); // 模型 id → [{ ctx, kv, vision, spec, vramMiB, at }]
let onCalibrate = null;
/** C1 / api-setup 注入：校准结果怎么落盘（一般是 registry.patchModel(id, { meta:{ calib } })）。 */
export function configureVram({ saveCalib } = {}) { onCalibrate = saveCalib || null; }

function isQwen38_27b(meta) {
  return meta && meta.arch === 'qwen35' && meta.layers === 65 && (meta.embd === 5120 || meta.embd == null) && /27B/i.test(String(meta.params || ''));
}

/** 每 1k 上下文的 KV（MiB），推不出层数就按 64 层 × 8 头 × 128 维（偏大）。 */
export function kvPer1k(meta = {}, kv = 'q8_0') {
  if (isQwen38_27b(meta)) return QWEN38_27B.per1k[kv] ?? QWEN38_27B.per1k.q8_0;
  const [kb, vb] = KV_BYTES[kv] || KV_BYTES.q8_0;
  const layers = meta.kvLayers || meta.layers || 64;
  const heads = meta.kvHeads || 8;
  const kd = meta.headDim || 128; const vd = meta.valueDim || kd;
  // 滑窗模型（大部分层只缓存窗口内的 token）也按全长算：保守
  const bytes = layers * heads * (kd * kb + vd * vb) * 1024;
  return bytes / MiB * 1.3 + 4;
}

/**
 * 契约：estimate(model, launch) → { w, kv, vision, spec, total }（MiB）。
 * model：ModelRecord（meta 来自 GGUF 头；files 的大小用 meta.sizeBytes / meta.fileSizes）。也可以直接传 { meta, sizes:{ model, mmproj, draft, dflash } }。
 * launch：{ ctx, kv, vision, spec }；没给就用 model.launch。
 */
export function estimate(model = {}, launch) {
  const l = { ctx: 32768, kv: 'q8_0', vision: false, spec: 'off', ...(model.launch || {}), ...(launch || {}) };
  const meta = model.meta || {};
  const sizes = { ...(meta.fileSizes || {}), ...(model.sizes || {}) };
  const modelBytes = sizes.model ?? meta.sizeBytes ?? 0;
  const kvMiB = Math.round((l.ctx / 1024) * kvPer1k(meta, l.kv));
  let w; let vision = 0; let spec = 0;
  if (isQwen38_27b(meta)) {
    w = QWEN38_27B.base - QWEN38_27B.vision - QWEN38_27B.mtp + Math.round(((modelBytes || QWEN38_27B.refBytes) - QWEN38_27B.refBytes) / MiB);
    if (l.vision) vision = QWEN38_27B.vision;
    if (l.spec === 'mtp') spec = QWEN38_27B.mtp;
  } else {
    // 权重按文件全算 + 固定开销（CUDA 上下文、计算缓冲的底）；留在内存的 n-gram 表（Qwen4）扣掉
    const ple = meta.pleBytes > 0 ? meta.pleBytes : 0;
    w = Math.round(Math.max(0, modelBytes - ple) / MiB) + 450;
    if (l.vision) vision = Math.round((sizes.mmproj ?? 900 * MiB) / MiB) + 250;
    // MTP 层在主文件里的：权重已经算在 w 里，只多草稿那一路的缓存与计算缓冲
    if (l.spec === 'mtp') spec = meta.mtpBuiltin && !sizes.draft ? 600 : Math.round((sizes.draft ?? 1300 * MiB) / MiB) + 950;
    if (l.spec === 'dflash') spec = Math.round((sizes.dflash ?? 1100 * MiB) / MiB) + 500;
  }
  if (l.spec === 'dflash' && isQwen38_27b(meta)) spec = Math.round((sizes.dflash ?? 1143006816) / MiB) + 500;
  let total = w + kvMiB + vision + spec;
  // 有校准：同 kv / 识图 / 草稿设置的真实值优先，上下文不同按斜率推
  const pts = (calibs.get(model.id) || []).concat(meta.calib ? [meta.calib] : []);
  const same = pts.filter((p) => p && p.kv === l.kv && !!p.vision === !!l.vision && (p.spec || 'off') === (l.spec || 'off') && p.vramMiB > 0);
  let calibrated = false;
  if (same.length) {
    const p = same.sort((a, b) => Math.abs(a.ctx - l.ctx) - Math.abs(b.ctx - l.ctx))[0];
    total = Math.round(p.vramMiB + ((l.ctx - p.ctx) / 1024) * kvPer1k(meta, l.kv));
    calibrated = true;
  }
  return { w, kv: kvMiB, vision, spec, total, ...(calibrated ? { calibrated: true } : {}) };
}

/**
 * 契约：calibrate(modelId, launch, measured)。measured：{ dedicatedMiB, sharedMiB?, loadMs? } 或数字。
 * 记进内存，并经 configureVram 注入的 saveCalib 落进 meta.calib。返回记下的那条。
 */
export function calibrate(modelId, launch = {}, measured = {}) {
  const v = typeof measured === 'number' ? measured : measured.dedicatedMiB ?? measured.vramMiB;
  if (!modelId || !(v > 0)) return null;
  const rec = { vramMiB: Math.round(v), ctx: launch.ctx, kv: launch.kv, vision: !!launch.vision, spec: launch.spec || 'off', ...(measured.loadMs ? { loadMs: measured.loadMs } : {}), ...(measured.sharedMiB != null ? { sharedMiB: measured.sharedMiB } : {}), at: Date.now() };
  const list = (calibs.get(modelId) || []).filter((p) => !(p.ctx === rec.ctx && p.kv === rec.kv && p.vision === rec.vision && p.spec === rec.spec));
  list.push(rec); calibs.set(modelId, list.slice(-8));
  try { onCalibrate?.(modelId, rec); } catch { /* 落盘失败不影响 */ }
  return rec;
}

/** 放不放得下：avail = 卡总量 − 别的进程占用；余量 1.5 GB。 */
export function verdict(totalMiB, availMiB, marginMiB = 1536) {
  if (!(availMiB > 0)) return 'over';
  if (totalMiB + marginMiB <= availMiB) return 'ok';
  if (totalMiB <= availMiB) return 'tight';
  return 'over';
}
