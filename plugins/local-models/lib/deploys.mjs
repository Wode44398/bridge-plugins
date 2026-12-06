// 部署的派生信息：引擎名（带版本）、对比表里的实测数（spd）、新版 Strata 的上下文上限与显存 / 内存估算。
// 页面「部署」一节把每份部署排成一列：上下文、生成、读入、显存、内存、加载、硬盘——数字都从这份部署的 meta 里来
// （测速 bench、加载后量的 calib / ramMeasuredGB、加载用时），没量过的就空着，不编。

import { statSync } from 'node:fs';
import path from 'node:path';
import { isStrata2 } from './registry.mjs';
import { basaltCtxMax, matchFamily as matchBasaltFamily } from './basaltbin.mjs';

const GiB = 1073741824;
const r1 = (v) => Math.round(v * 10) / 10;

/** 「llama.cpp b12977」「Strata 0.2.28」「Strata 0.2.1」「Basalt v0.7.0」。 */
export function engineLabel(d, registry) {
  if (!d) return '';
  const e = d.engine ? registry.engine(d.engine) : null;
  if (d.kind === 'llamacpp') return `llama.cpp ${(e || registry.engine(registry.currentEngine()))?.version || ''}`.trim();
  if (d.kind === 'strata') return `Strata ${e?.version || (isStrata2(d.strata) ? '' : '0.2.1')}`.trim();
  if (d.kind === 'basalt') return `Basalt ${(e || registry.engine(registry.basaltCurrent?.()))?.version || ''}`.trim();
  return '';
}
export const engineShort = (d) => (d?.kind === 'llamacpp' ? 'llama.cpp' : d?.kind === 'strata' ? 'Strata' : d?.kind === 'basalt' ? 'Basalt' : '');

// 新版 Strata 的上下文上限（它自己的说法）：Qwen4 的 GGUF 原生 1M、.strata 三档在发行引擎上到 512K；Flash-Next 训练到 256K
const CTX_MAX = { 'qwen4-35b-a3b': 1_048_576, qwen: 262_144, nvfp4: 262_144, unsloth: 262_144, qwen36: 262_144, 'hy4-flash': 131_072 };
const STRATA_TIERS = ['compact', 'balanced', 'ultra'];
export function strataCtxMax(s = {}) {
  const fam = String(s.family || '').toLowerCase();
  if (fam === 'qwen4-35b-a3b' && STRATA_TIERS.includes(String(s.model || '').toLowerCase())) return 524_288;
  return CTX_MAX[fam] || (s.modelPath ? 262_144 : 262_144);
}

// ── 新版 Strata 的显存 / 内存估算 ──
// 显存：主干 + 识图 + MTP + 最近 32k 的缓存（int8 每 1k 约 10.1 MiB）是固定的，剩下的全给专家缓存（它自己按空闲显存定大小，不会溢出）；
// 内存：专家的副本 + n-gram 表 + 整段上下文的缓存（同样每 1k 约 10.1 MiB）+ 运行开销。
// 常数是 12-05 在 5090 上量的 Qwen4 UD-Q4_K_XL 256k（显存 25.9 GB、strata.exe 工作集 40.6 GB、专家 10240 个 19.92 GiB）；
// Flash-Next 按 Strata 自己的表（IQ3_S 专家区 50.3 GB、要 62 GB 内存）。量过的部署按量到的数校正。
const FAMILY = {
  'qwen4-35b-a3b': { expertsMiB: 20_398, trunkMiB: 4_200, experts: 19.9, ple: 10.7, run: 7.4 },
  qwen: { expertsMiB: 51_507, trunkMiB: 5_200, experts: 50.3, ple: 4.5, run: 7.2 },
  nvfp4: { expertsMiB: 60_000, trunkMiB: 5_600, experts: 58, ple: 4.5, run: 7.5 },
  unsloth: { expertsMiB: 51_507, trunkMiB: 5_200, experts: 50.3, ple: 4.5, run: 7.2 },
  qwen36: { expertsMiB: 19_000, trunkMiB: 3_200, experts: 19, ple: 0, run: 5 },
};
const KV_PER_K_MIB = 10.08;
const KV_K = { int8: 1, q4_0: 0.5, fp16: 2, k8v4: 0.75 };
export function strata2Estimate(rec, launch, { availMiB = null, ramAvailGB = null } = {}) {
  const s = rec?.strata || {};
  const l = { ctx: 262_144, kv: 'int8', vision: true, mtp: 2, parallel: 1, ...(rec?.launch || {}), ...(launch || {}) };
  const f = FAMILY[String(s.family || '').toLowerCase()] || (s.modelPath ? FAMILY.unsloth : FAMILY['qwen4-35b-a3b']);
  const kvK = KV_K[l.kv] || 1;
  const fixed = { trunk: f.trunkMiB, kv: Math.round((Math.min(l.ctx, 32_768) / 1024) * KV_PER_K_MIB * kvK), vision: l.vision ? 920 : 0, mtp: Number(l.mtp) > 0 ? 720 : 0, par: Math.max(0, (Number(l.parallel) || 1) - 1) * 110 };
  const fixedMiB = fixed.trunk + fixed.kv + fixed.vision + fixed.mtp + fixed.par;
  const avail = availMiB ?? 30_000;
  const cacheMiB = Math.max(0, Math.min(f.expertsMiB, avail - fixedMiB - 512));
  const kvGB = ((l.ctx / 1024) * KV_PER_K_MIB * kvK) / 1024;
  const ram = { experts: f.experts, ple: f.ple, kv: r1(kvGB), run: f.run };
  // 量过（同一份部署、同样的上下文）就按量到的工作集校正，上下文不同按缓存的差推
  const m = rec?.meta?.ramMeasuredGB;
  const at = rec?.meta?.calib?.ctx;
  let needGB = ram.experts + ram.ple + ram.kv + ram.run;
  if (Number.isFinite(m) && m > 0) needGB = m + (at ? (((l.ctx - at) / 1024) * KV_PER_K_MIB * kvK) / 1024 : 0);
  return {
    strata2: true, w: fixed.trunk + cacheMiB, kv: fixed.kv, vision: fixed.vision, spec: fixed.mtp,
    total: fixedMiB + cacheMiB, cacheMiB, expertsMiB: f.expertsMiB, fixedMiB, availMiB: avail,
    ram: { ...ram, needGB: r1(needGB), availGB: ramAvailGB ?? null },
    verdict: ramAvailGB != null && needGB > ramAvailGB ? 'over' : cacheMiB >= f.expertsMiB ? 'ok' : 'partial',
  };
}

// ── Basalt 的显存 / 内存估算 ──
// 识图走 --vision dynamic（平时借用专家缓存末尾槽位，静态显存 0）；PLE n-gram 表仅在 --ple-io ram 时常驻内存，direct 从 SSD 按需读。
const BASALT_KV_K = { int8: 1, fp8: 1, q4_0: 0.5, nvfp4: 0.5, k8v4: 0.77, fp16: 2 };
export function basaltEstimate(rec, launch, { availMiB = null, ramAvailGB = null } = {}) {
  const b = rec?.basalt || {};
  const fam = matchBasaltFamily({ family: b.family, arch: rec?.meta?.arch, name: rec?.label || rec?.id });
  const e = fam?.est || { expertsMiB: 18_800, fixedMiB: 3_600, kvPerKMiB: 10.1, pleGB: 0, runGB: 5.0 };
  const l = { ctx: 262_144, kv: fam?.kvDefault || 'int8', vision: true, drafter: 'auto', pleIo: 'ram', ...(rec?.launch || {}), ...(launch || {}) };
  const kvK = BASALT_KV_K[l.kv] || 1;
  const kvMiB = Math.round(((l.ctx || 262_144) / 1024) * e.kvPerKMiB * kvK);
  const draftMiB = l.drafter === 'off' ? 0 : (b.hasDflash2 || fam?.hasDflash2) ? 700 : 400;
  const fixedMiB = e.fixedMiB + draftMiB + Math.min(kvMiB, e.expertsMiB > 0 ? Math.max(kvMiB, 0) : kvMiB);
  const avail = availMiB ?? 30_000;
  const dense = !!(b.dense || fam?.dense || e.expertsMiB === 0);
  const cacheMiB = dense ? 0 : Math.max(0, Math.min(e.expertsMiB, avail - (e.fixedMiB + draftMiB + Math.min(kvMiB, 4096)) - 700));
  const sameKind = rec?.kind === 'basalt';
  const totalVram = dense
    ? (sameKind && rec?.meta?.calib?.vramMiB && rec?.meta?.calib?.ctx === l.ctx ? rec.meta.calib.vramMiB : e.fixedMiB + draftMiB + kvMiB)
    : (e.fixedMiB + draftMiB + Math.min(kvMiB, Math.max(512, avail - e.fixedMiB - draftMiB - cacheMiB - 700)) + cacheMiB);
  const spillExpertsGB = dense ? 0 : r1(Math.max(0, e.expertsMiB - cacheMiB) / 1024);
  const pleGB = (b.hasPle || fam?.hasPle) && l.pleIo === 'ram' ? (e.pleGB || 10.7) : 0;
  const kvRamGB = dense ? 0 : r1(Math.max(0, kvMiB - Math.min(kvMiB, 4096)) / 1024);
  const ram = { experts: spillExpertsGB, ple: pleGB, kv: kvRamGB, run: e.runGB || 5.0 };
  let needGB = ram.experts + ram.ple + ram.kv + ram.run;
  const m = sameKind ? rec?.meta?.ramMeasuredGB : null;
  const at = sameKind ? rec?.meta?.calib?.ctx : null;
  if (Number.isFinite(m) && m > 0 && at) {
    const pleDelta = ((b.hasPle || fam?.hasPle) && rec?.launch?.pleIo !== l.pleIo) ? (l.pleIo === 'ram' ? (e.pleGB || 10.7) : -(e.pleGB || 10.7)) : 0;
    needGB = Math.max(2, m + pleDelta + (((l.ctx - at) / 1024) * e.kvPerKMiB * kvK) / 1024);
  }
  const verdict = dense
    ? (totalVram > avail ? 'over' : totalVram > avail - 1024 ? 'tight' : 'ok')
    : (ramAvailGB != null && needGB > ramAvailGB ? 'over' : cacheMiB >= e.expertsMiB ? 'ok' : 'partial');
  return {
    basalt: true, dense,
    w: (dense ? e.fixedMiB : e.fixedMiB + cacheMiB),
    kv: dense ? kvMiB : Math.min(kvMiB, 4096),
    vision: 0, spec: draftMiB,
    total: Math.round(totalVram),
    cacheMiB: Math.round(cacheMiB),
    expertsMiB: e.expertsMiB,
    fixedMiB: Math.round(e.fixedMiB + draftMiB + (dense ? kvMiB : Math.min(kvMiB, 4096))),
    availMiB: avail,
    ram: { ...ram, needGB: r1(needGB), availGB: ramAvailGB ?? null },
    verdict,
  };
}

// ── 对比表里的数 ──
const sizeOf = (p) => { try { return statSync(p).size; } catch { return 0; } };
const inode = (p) => { try { const s = statSync(p, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return ''; } };

/** 一份部署用到的文件（role / path / bytes / prep）：llama.cpp 看 files（分片全算），新版 Strata 看登记时记下的清单，老版 Strata 看 fileList。 */
export function depFiles(view, engineMods, registry, opts = {}) {
  if (view.kind === 'strata' && isStrata2(view.strata)) return (view.strata.files || []).map((f) => ({ ...f, bytes: sizeOf(f.path) || f.bytes || 0 }));
  try { return engineMods[view.kind]?.fileList?.(view, registry.engineFor(view), opts) || []; } catch { return []; }
}

/**
 * spd：{ ctx, ctxMax, ctxNote?, zh?, think?, prefill?, vramGB?, ramGB?, loadSec?, diskGB, prepGB?, at? }
 *   llamaMaxCtx(view) → 这份 llama.cpp 部署按现在的参数最多放得下多少上下文（估算；可选）
 *   files：depFiles 的结果；shared：几份部署共用的文件（inode 相同）不算进「硬盘」
 */
export function spdOf(view, { files = [], shared = new Set(), loadMs = null, llamaMax = null } = {}) {
  const m = view.meta || {};
  const b = m.bench || {};
  const l = view.launch || {};
  const v2 = view.kind === 'strata' && isStrata2(view.strata);
  const ctxMax = v2 ? strataCtxMax(view.strata) : view.kind === 'basalt' ? basaltCtxMax(view.basalt) : view.kind === 'llamacpp' ? (llamaMax || m.ctxTrain || l.ctx) : (m.ctxTrain || l.ctx);
  let disk = 0; let prep = 0;
  for (const f of files) {
    if (f.prep) { prep += f.bytes || 0; continue; }
    if (f.missing || f.gone) continue;
    const k = inode(f.path);
    if (k && shared.has(k)) continue;
    disk += f.bytes || 0;
  }
  const at = b.at || m.calib?.at || null;
  return {
    ctx: l.ctx || null,
    ctxMax: ctxMax || null,
    ...(view.kind === 'llamacpp' && llamaMax && llamaMax <= (l.ctx || 0) ? { ctxNote: '再大会溢出' } : {}),
    ...(Number(b.decode) > 0 ? { zh: Math.round(b.decode) } : {}),
    ...(Number(b.think) > 0 ? { think: Math.round(b.think) } : {}),
    ...(Number(b.prefill) > 0 && b.prefillTokens >= 2000 ? { prefill: Math.round(b.prefill) } : {}),
    ...(Number(m.calib?.vramMiB) > 0 ? { vramGB: r1(m.calib.vramMiB / 1024) } : {}),
    ...(Number(m.ramMeasuredGB) > 0 ? { ramGB: r1(m.ramMeasuredGB) } : v2 ? {} : Number(m.ramGB) > 0 ? { ramGB: r1(m.ramGB) } : {}),
    ...(Number(loadMs) > 0 ? { loadSec: Math.round(loadMs / 1000) } : Number(m.calib?.loadMs) > 0 ? { loadSec: Math.round(m.calib.loadMs / 1000) } : {}),
    diskGB: r1(disk / 1e9),
    ...(prep ? { prepGB: r1(prep / 1e9) } : {}),
    ...(at ? { at } : {}),
  };
}

/** 一个模型里几份部署共用的同一个文件（硬链接 / 同一路径）：inode 的集合。 */
export function sharedInodes(filesByDep) {
  const count = new Map();
  for (const files of filesByDep) {
    const seen = new Set();
    for (const f of files) { if (f.prep) continue; const k = inode(f.path); if (k && !seen.has(k)) { seen.add(k); count.set(k, (count.get(k) || 0) + 1); } }
  }
  return new Set([...count].filter(([, n]) => n > 1).map(([k]) => k));
}
/** 文件属于共用的那几个：给页面标「和 X 那份共用」。 */
export const isShared = (shared, p) => { const k = inode(p); return !!k && shared.has(k); };
export const fileInode = inode;
export const GB = (bytes) => r1(bytes / 1e9);
export { GiB, path };
