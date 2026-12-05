// 推荐清单：按体检出来的档位给一个默认、其余放「更多」，并按这台机器的显存把启动参数收到放得下。
// 清单本体在 data/recommend.json（test/live-check.mjs recommend --write 生成：每一项都在 ModelScope 与 Hugging Face 上
// 核过文件名、大小、sha256）。可选从远端拉新清单（setRemote），拉不到用内置的。
// 规则（方案 11.3 / 11.9）：官方量化优先；发布不满两周的不当默认；受限仓库（要同意条款）不当默认；放不下的不当默认。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimate, verdict } from './vram.mjs';
import { getJson } from './sources.mjs';
import { buildNumber } from './llamabin.mjs';

// 测试钩子：LM_RECOMMEND_FILE 指一份同格式的清单（联调时让「帮我装好」下一个几 MB 的小模型，不下 GB 级的真模型）
const BUILTIN = process.env.LM_RECOMMEND_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'recommend.json');
const DAY = 86400000;
const CTX_STEPS = [262144, 196608, 131072, 65536, 32768, 16384, 8192];

let builtin = null; let remote = null;
export function loadList() {
  if (remote) return remote;
  if (!builtin) builtin = JSON.parse(readFileSync(BUILTIN, 'utf8'));
  return builtin;
}
/** 测试 / 远端更新用：换一份清单（null = 回到内置） */
export function setList(l) { remote = l || null; }

/** 从远端拉清单（主会话定地址；格式同 data/recommend.json）。拉不到就保持原样，返回 false。 */
export async function refreshRemote(url, net = {}) {
  if (!url) return false;
  try {
    const j = await getJson(url, { proxy: net.proxy || '', timeoutMs: 15000 });
    if (j?.v === 1 && Array.isArray(j.models) && j.tiers) { remote = j; return true; }
  } catch { /* 用内置的 */ }
  return false;
}

export function entry(id) { return loadList().models.find((m) => m.id === id) || null; }

function tierDef(tier) {
  const t = loadList().tiers[tier] || loadList().tiers.cpu;
  return t.same ? loadList().tiers[t.same] : t;
}

// 分片模型（Qwen4 这类：files.shards 是第一片之后的各片，最后一片是留在内存的 n-gram 表）：权重按各片之和算
const shardsOf = (e) => (Array.isArray(e.files.shards) ? e.files.shards : []);
const modelBytes = (e) => (e.files.model?.size || 0) + shardsOf(e).reduce((s, f) => s + (f.size || 0), 0);
/** 清单条目里所有文件（第一片、其余分片、识图、草稿），给核对与登记来源用。 */
export function allFiles(e) {
  return [e.files.model, ...shardsOf(e), e.files.mmproj, e.files.draft].filter((f) => f && f.path);
}
function sizesOf(e) { return { model: modelBytes(e), mmproj: e.files.mmproj?.size, draft: e.files.draft?.size }; }

/** 这条推荐在给定可用显存下的启动参数：先降上下文，再关投机解码，再关识图。 */
export function fitLaunch(e, availMiB, { margin = 1536 } = {}) {
  const model = { meta: { ...e.meta, sizeBytes: modelBytes(e) }, sizes: sizesOf(e) };
  let l = { ...e.launch };
  const fits = (x) => estimate(model, x).total + margin <= availMiB;
  const tryCtx = (base) => {
    for (const c of CTX_STEPS) {
      if (c > base.ctx) continue;
      const x = { ...base, ctx: c };
      if (fits(x)) return x;
    }
    return null;
  };
  let got = tryCtx(l);
  if (!got && l.spec !== 'off') { l = { ...l, spec: 'off' }; got = tryCtx(l); }
  if (!got && l.vision) { l = { ...l, vision: false }; got = tryCtx(l); }
  const final = got || { ...l, ctx: 8192 };
  const est = estimate(model, final);
  return { launch: final, est, verdict: verdict(est.total, availMiB, margin) };
}

/**
 * 契约：list(hw) → { default, more:[...] }（另带 tier）。
 * hw：doctor 的结果（{ tier, hw:{ gpu, ram } }）或 { tier, gpu, ram }。
 * 每项 = 清单条目 + { fit:{ launch, est, verdict, availMiB }, warn?, engineOk? }。
 * opts：{ now, engineTag（已装的 llama.cpp 版本，检查 minEngine） }
 */
export function list(hw = {}, opts = {}) {
  const tier = hw.tier || 'cpu';
  const gpu = hw.hw?.gpu ?? hw.gpu ?? null;
  const ram = hw.hw?.ram ?? hw.ram ?? null;
  const now = opts.now ?? Date.now();
  // 可用：有独显按显存（扣掉桌面与别的程序常驻的约 4%、至少 600 MiB），只有 CPU 按内存的 60%
  const onGpu = gpu && gpu.backend !== 'none' && !tier.startsWith('cpu') && gpu.totalMiB;
  const availMiB = onGpu
    ? Math.round(gpu.unified ? gpu.totalMiB : gpu.totalMiB - Math.max(600, gpu.totalMiB * 0.04))
    : Math.round((ram?.totalGB || 8) * 1024 * 0.6);
  // 安全余量：16 GB 以上的卡留 1.5 GB，小卡留 0.75 GB（小卡上 1.5 GB 太奢侈，按 1.5 GB 留 8 GB 卡几乎什么都放不下）
  const margin = availMiB >= 15000 ? 1536 : 768;
  const def = tierDef(tier);
  const decorate = (e) => {
    if (!e) return null;
    const f = fitLaunch(e, availMiB, { margin });
    const warns = [];
    if (now - Date.parse(e.publishedAt) < 14 * DAY) warns.push('发布不到两周，先观察');
    if (e.gated) warns.push('要先在 Hugging Face 上同意条款');
    if (!e.official) warns.push(`社区量化（${e.quantizedBy}）`);
    if (f.verdict === 'over') warns.push('这张卡放不下');
    if (opts.engineTag && e.minEngine && buildNumber(opts.engineTag) && buildNumber(opts.engineTag) < buildNumber(e.minEngine)) warns.push(`要 llama.cpp ${e.minEngine} 以上，先升级引擎`);
    return { ...e, fit: { ...f, availMiB }, warn: warns };
  };
  const pool = [def.default, ...(def.more || [])].map(entry).filter(Boolean).map(decorate);
  const okForDefault = (x) => x.fit.verdict !== 'over' && !x.gated && now - Date.parse(x.publishedAt) >= 14 * DAY;
  // 同一个基座模型有官方量化又能放下：官方的优先
  const officialFirst = (a, b) => Number(b.official) - Number(a.official);
  let chosen = pool.find((x) => x.id === def.default && okForDefault(x));
  if (chosen && !chosen.official) {
    const off = pool.find((x) => x.official && x.baseRepo && x.baseRepo === chosen.baseRepo && okForDefault(x));
    if (off) chosen = off;
  }
  if (!chosen) chosen = [...pool].sort(officialFirst).find(okForDefault) || null;
  const more = pool.filter((x) => x !== chosen);
  return { tier, availMiB, default: chosen, more };
}

/** 推荐条目 → 下载任务（download.queue 的入参）。hub：'ms' | 'hf'；dir：模型总目录。 */
export function toDownload(e, { hub = 'ms', dir, withMmproj = true, withDraft = true } = {}) {
  const folder = e.repo[hub === 'hf' ? 'hf' : 'ms'].split('/')[1].replace(/-GGUF$/i, '');
  const files = [{ ...e.files.model, role: 'model' }, ...shardsOf(e).map((f) => ({ ...f, role: 'shard' }))];
  if (withMmproj && e.files.mmproj) files.push({ ...e.files.mmproj, role: 'mmproj' });
  if (withDraft && e.files.draft) files.push({ ...e.files.draft, role: 'draft' });
  return { hub: hub === 'hf' ? 'hf' : 'ms', repo: e.repo[hub === 'hf' ? 'hf' : 'ms'], dir: path.join(dir, folder), files, label: e.label, modelId: e.id, extra: { entryId: e.id } };
}

/**
 * 推荐条目 + 下好的文件 → ModelRecord 草稿（C1 的 registry.upsertModel 收）。
 * paths：{ model, mmproj?, draft? } 本机绝对路径；launch：fitLaunch 算好的。
 */
export function toRecord(e, { paths, engine = '', launch, hub = 'ms' } = {}) {
  const l = { ...(launch || e.launch) };
  if (!paths?.mmproj) l.vision = false;
  if (!paths?.draft && l.spec === 'mtp' && !e.meta?.mtpBuiltin) l.spec = 'off';   // MTP 层在主文件里的不用草稿文件
  return {
    id: e.id, label: e.label, kind: 'llamacpp', engine,
    files: { model: paths.model, ...(paths.mmproj ? { mmproj: paths.mmproj } : {}), ...(paths.draft ? { draft: paths.draft } : {}) },
    launch: { ctx: l.ctx, kv: l.kv || 'q8_0', vision: !!l.vision, spec: l.spec || 'off', specN: l.specN || (e.meta?.mtpBuiltin ? 2 : 3), ngl: 999, parallel: 1, extra: '' },
    sampling: { temperature: e.sampling?.temperature ?? null, top_p: e.sampling?.top_p ?? null, top_k: e.sampling?.top_k ?? null, min_p: e.sampling?.min_p ?? null },
    thinking: { template: e.thinking.template, efforts: e.thinking.efforts, def: e.thinking.def },
    maxOut: e.maxOut,
    agents: [],
    aliases: [],
    userTuned: false,
    meta: {
      ...e.meta, sizeBytes: modelBytes(e),
      fileSizes: sizesOf(e),
      source: {
        hub: hub === 'hf' ? 'huggingface' : 'modelscope', repo: e.repo[hub === 'hf' ? 'hf' : 'ms'],
        files: allFiles(e).map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
        official: e.official, publishedAt: e.publishedAt, checkedAt: new Date().toISOString(),
        templateRepo: e.baseRepo || null, recommendId: e.id,
      },
    },
  };
}
