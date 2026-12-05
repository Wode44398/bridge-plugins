// 自动调参（方案 11.5）：第一次用保守的 32k 上下文起 → 读真实显存 → 按「剩余 − 安全余量 1.5 GB」反推能开多大
// → 取 32k / 64k / 128k / 192k / 256k 里放得下的最大一档（不超过训练上限）→ 交给 supervisor 按新参数重起一次。
// 之后发现借了系统内存（WDDM 的共享占用比基线涨了，速度会腰斩）就降一档。用户手动改过参数（userTuned）一律不动。
//
// 怎么知道是「第一次」：plan() 给的起步上下文是 START（32k）；afterLoad 只在 ctx === START 时往上调，
// 调过之后 ctx 不再是 32k，就只会往下降。降回 32k 的那次会带上 metaPatch.autotune.cap，之后不再往上调（防来回折腾）。
import { kvPer1k, gpuInfo } from './vram.mjs';

export const START = 32768;
export const STEPS = [32768, 65536, 131072, 196608, 262144];
export const MARGIN_MIB = 1536;
// 共享占用（借的系统内存）的正常基线：约 400–650 MiB；比基线多 300 MiB 以上算溢出
export const SHARED_BASE_MIB = 650;
export const SHARED_SLACK_MIB = 300;

/**
 * 真借了多少系统内存（MiB）：共享占用比基线多出 SHARED_SLACK_MIB 以上才算，没超就是 0。
 * 和 afterLoad 的降档判断同一个口径；页面的「借了内存、速度减半」只看它——Windows 下共享占用常年有两三百 MiB，那不算借。
 */
export function spillOf(model, sharedMiB) {
  if (!(sharedMiB > 0)) return 0;
  const base = model?.meta?.autotune?.baseSharedMiB ?? SHARED_BASE_MIB;
  return sharedMiB > base + SHARED_SLACK_MIB ? Math.round(sharedMiB - base) : 0;
}

/** 契约：plan(model, gpu) → launch。没显卡（cpu / metal 也照样按 32k 起）。 */
export function plan(model, gpu = null) {
  const l = { ...(model?.launch || {}) };
  if (model?.userTuned) return l;
  const train = model?.meta?.ctxTrain || 262144;
  const cap = model?.meta?.autotune?.cap;
  l.ctx = Math.min(START, train, cap || Infinity);
  // 卡很小（< 6 GB）时连 32k 都未必放得下，先按 16k 起
  if (gpu && gpu.backend !== 'none' && gpu.totalMiB && gpu.totalMiB < 6144) l.ctx = Math.min(l.ctx, 16384);
  return l;
}

/**
 * 契约：afterLoad(model, measured) → { launch?, reason? }（返回 launch 就由 supervisor 按它重起一次）。
 * measured：{ selfMiB | dedicatedMiB（引擎进程独占）, sharedMiB（借的系统内存，Windows 才有）, gpu:{ totalMiB, usedMiB },
 *            baseSharedMiB?（这台机器的共享占用基线，没有按 650） }
 * 另可能返回 metaPatch（{ autotune:{ … } }），请 C1 合并进 model.meta。
 * 没给 gpu 就自己现读一次整卡占用（不走缓存：加载前的读数没算上这个模型）。返回 Promise。
 */
export async function afterLoad(model, measured = {}) {
  if (!model || model.userTuned) return {};
  const l = { ...(model.launch || {}) };
  const ctx = l.ctx || START;
  const train = model.meta?.ctxTrain || 262144;
  const per1k = kvPer1k(model.meta || {}, l.kv || 'q8_0');
  const shared = measured.sharedMiB;
  const base = measured.baseSharedMiB ?? model.meta?.autotune?.baseSharedMiB ?? SHARED_BASE_MIB;

  // 1) 借了系统内存：降一档
  if (shared != null && shared > base + SHARED_SLACK_MIB) {
    const lower = [...STEPS].reverse().find((s) => s < ctx);
    if (!lower) return { reason: `显存不够，已经借了 ${Math.round((shared - base) / 1024 * 10) / 10} GB 系统内存（会变慢），上下文已经是最小档，试试关掉识图或投机解码` };
    return {
      launch: { ...l, ctx: lower },
      reason: `显存不够、借了 ${((shared - base) / 1024).toFixed(1)} GB 系统内存（生成会慢一半），上下文从 ${ctx / 1024}k 降到 ${lower / 1024}k`,
      metaPatch: { autotune: { ...(model.meta?.autotune || {}), at: Date.now(), from: ctx, to: lower, ...(lower === START ? { cap: START } : {}) } },
    };
  }

  // 2) 第一次（32k 起步）：按剩余显存往上调
  if (ctx !== START || model.meta?.autotune?.cap) return {};
  let g = measured.gpu;
  if (!g) { try { g = await gpuInfo({ fresh: true }); } catch { g = null; } }
  g = g || {};
  if (!(g.totalMiB > 0) || g.usedMiB == null) return {};
  const free = g.totalMiB - g.usedMiB - MARGIN_MIB;
  if (free <= 0) return {};
  const maxCtx = ctx + (free / per1k) * 1024;
  const target = [...STEPS].reverse().find((s) => s <= maxCtx && s <= train) || ctx;
  if (target <= ctx) return {};
  return {
    launch: { ...l, ctx: target },
    reason: `显存还剩约 ${((g.totalMiB - g.usedMiB) / 1024).toFixed(1)} GB，上下文从 ${ctx / 1024}k 开到 ${target / 1024}k（留 1.5 GB 余量）`,
    metaPatch: { autotune: { ...(model.meta?.autotune || {}), at: Date.now(), from: ctx, to: target, ...(shared != null ? { baseSharedMiB: Math.round(shared) } : {}) } },
  };
}
