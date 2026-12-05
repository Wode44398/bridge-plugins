// 迁移：第一次启用时把现有部署（dimensio 本机面板管的 E:\LLM、E:\Strata）登记进来。只读不改原来的脚本和 json。
//
// llama.cpp：读 start-qwen.bat（或环境变量 LOCAL_START_SCRIPT 指的）——
//   set LLAMA=… / set MODELS=…、-m / --mmproj / -md、--spec-draft-n-max、--parallel、-ngl、采样（--temp / --top-p / --top-k / --min-p）、
//   QWEN_CTX / CTK / CTV / VISION / MTP 的默认值；再读同目录的 local-ai.json（上下文 / KV / 识图 / MTP，dimensio 面板存的）。
//   → 一条 qwen3.8-27b（label「Qwen3.8 27B」、思考模板 qwen38、默认 xhigh、采样 1.0 / 0.95 / 20 / 0）。
//   脚本里的 llama.cpp 目录登记成默认引擎；同一层的其它 llama.cpp* 目录（留作回滚的旧版本）也登记。
//   模型目录下 DFlash\*.gguf → files.dflash。
// Strata：读 start-strata.bat（或 STRATA_START_SCRIPT）所在目录 + local-ai.json → 引擎 strata（端口 8081）+ 三个变体
//   （id / label / 文件清单照 harness/server/localai.ts 的 STRATA_VARIANTS；strata-flash-iq3s 带别名 strata-orca）。缺文件的照样登记。
// 去向一律只给 dimensio（和以前一样）；老板自己再勾 Claude / Codex。

import path from 'node:path';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';

export const DEFAULT_QWEN_SCRIPT = 'E:\\LLM\\start-qwen.bat';
export const DEFAULT_STRATA_SCRIPT = 'E:\\Strata\\start-strata.bat';

const read = (f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
const readJson = (f) => { try { return JSON.parse(read(f).replace(/^\uFEFF/, '')); } catch { return null; } };
const isFile = (f) => { try { return statSync(f).isFile(); } catch { return false; } };
const isDir = (f) => { try { return statSync(f).isDirectory(); } catch { return false; } };
const sizeOf = (f) => { try { return statSync(f).size; } catch { return 0; } };

// ── start-qwen.bat ──
/** 解析 start-qwen.bat。返回 { llamaDir, model, mmproj, draft, specN, parallel, ngl, sampling, defaults:{ ctx, ctk, ctv, vision, mtp }, port } */
export function parseQwenBat(text) {
  const vars = {};
  const lines = String(text || '').split(/\r?\n/);
  for (const raw of lines) {
    const l = raw.trim();
    let m = /^if\s+not\s+defined\s+(\w+)\s+set\s+"?(\w+)=([^"]*)"?$/i.exec(l);
    if (m) { if (!(m[2].toUpperCase() in vars)) vars[m[2].toUpperCase()] = m[3].trim(); continue; }
    m = /^set\s+"?(\w+)=([^"]*)"?$/i.exec(l);
    if (m && !/_ARGS$/i.test(m[1])) vars[m[1].toUpperCase()] = m[2].trim();
  }
  const expand = (s) => String(s || '').replace(/%(\w+)%/g, (_, k) => vars[k.toUpperCase()] ?? `%${k}%`);
  // 带 ^ 续行的命令拼成一行，另外把 VISION_ARGS / MTP_ARGS 的 set 也拿进来解析
  const joined = text.replace(/\^\r?\n/g, ' ');
  // 「set VISION_ARGS=」先清空、再「if … set VISION_ARGS=--mmproj …」：要有内容的那一行
  const lastSet = (name) => [...joined.matchAll(new RegExp(`set\\s+${name}=(.*)$`, 'gim'))].map((m) => m[1].trim()).filter(Boolean).pop() || '';
  const visionLine = lastSet('VISION_ARGS');
  const mtpLine = lastSet('MTP_ARGS');
  const serverLine = joined.split(/\r?\n/).find((l) => /llama-server(\.exe)?/i.test(l) && /\s-m\s/.test(l)) || '';
  const all = expand([serverLine, visionLine, mtpLine].join(' '));
  const arg = (flag) => {
    const re = new RegExp(`(?:^|\\s)${flag.replace(/[-]/g, '\\-')}\\s+("([^"]*)"|(\\S+))`);
    const m = re.exec(all);
    return m ? (m[2] ?? m[3]) : undefined;
  };
  const exe = /"([^"]*llama-server(?:\.exe)?)"/i.exec(all)?.[1] || '';
  const num = (v, d) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    vars,
    llamaDir: exe ? path.dirname(exe) : expand(vars.LLAMA || ''),
    modelsDir: expand(vars.MODELS || ''),
    model: arg('-m'),
    mmproj: arg('--mmproj'),
    draft: arg('-md'),
    specN: num(arg('--spec-draft-n-max'), 3),
    parallel: num(arg('--parallel'), 1),
    ngl: num(arg('-ngl'), 999),
    port: num(arg('--port'), 8080),
    sampling: { temperature: num(arg('--temp'), null), top_p: num(arg('--top-p'), null), top_k: num(arg('--top-k'), null), min_p: num(arg('--min-p'), null) },
    defaults: {
      ctx: num(vars.QWEN_CTX, 131072),
      ctk: vars.QWEN_CTK || 'q8_0',
      ctv: vars.QWEN_CTV || 'q8_0',
      vision: (vars.QWEN_VISION ?? '1') === '1',
      mtp: (vars.QWEN_MTP ?? '1') === '1',
    },
  };
}

const kvFrom = (k, v) => (k === 'q4_0' && v === 'q4_0' ? 'q4_0' : k === 'q8_0' && v === 'q4_0' ? 'q8q4' : k === 'f16' ? 'f16' : 'q8_0');
const LLAMA_KVS = ['q8_0', 'q8q4', 'q4_0', 'f16'];

/** llama.cpp 目录的版本：目录名里的 bNNNN；没有就看启动脚本旁的 .bak-bNNNN、脚本注释里的「bA -> bB」。 */
export function llamaVersion(dir, { scriptDir, scriptText } = {}) {
  // 只看最后两层（…\llama.cpp-b11435\bin）：再往上的目录名里碰巧有 b1234 不算
  const parts = path.resolve(dir).split(/[\\/]/).slice(-2);
  for (const p of parts.reverse()) { const m = /\bb(\d{3,6})\b/i.exec(p.replace(/[-_.]/g, ' ')); if (m) return 'b' + m[1]; }
  if (scriptDir) {
    try {
      for (const f of readdirSync(scriptDir)) { const m = /\.bak-b(\d{3,6})$/i.exec(f); if (m) return 'b' + m[1]; }
    } catch {}
  }
  const m = /\bb(\d{3,6})\s*->\s*b\d{3,6}/i.exec(scriptText || '');
  return m ? 'b' + m[1] : 'unknown';
}

export function llamaBackend(dir) {
  let names = [];
  try { names = readdirSync(dir).map((n) => n.toLowerCase()); } catch {}
  if (names.some((n) => /ggml-cuda|cublas/.test(n))) return 'cuda';
  if (names.some((n) => /ggml-hip|rocblas/.test(n))) return 'rocm';
  if (names.some((n) => /ggml-vulkan/.test(n))) return 'vulkan';
  if (names.some((n) => /ggml-metal/.test(n))) return 'metal';
  return names.length ? 'cpu' : 'unknown';
}

const EXE = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';

function llamaEngine(dir, ctx) {
  const version = llamaVersion(dir, ctx);
  const backend = llamaBackend(dir);
  return { id: `llamacpp-${version}-${backend}`.toLowerCase(), kind: 'llamacpp', version, backend, dir, exe: path.join(dir, EXE), managed: false, note: '从 dimensio 的本机部署迁移来的' };
}

/** 同一层里的其它 llama.cpp 目录（E:\LLM\llama.cpp\bin 这类，留作回滚的旧版本）。 */
function siblingLlamaDirs(mainDir) {
  const out = [];
  const top = path.dirname(path.dirname(mainDir)); // …\llama.cpp-b11435\bin → …
  try {
    for (const n of readdirSync(top)) {
      if (!/^llama\.?cpp/i.test(n)) continue;
      for (const d of [path.join(top, n, 'bin'), path.join(top, n)]) {
        if (isFile(path.join(d, EXE)) && path.resolve(d) !== path.resolve(mainDir)) { out.push(d); break; }
      }
    }
  } catch {}
  return out;
}

function qwenRecord(p, settings, engineId, extras) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const ctx = Number.isFinite(s.ctx) ? s.ctx : p.defaults.ctx;
  const kv = LLAMA_KVS.includes(s.kv) ? s.kv : kvFrom(p.defaults.ctk, p.defaults.ctv);
  const vision = typeof s.vision === 'boolean' ? s.vision : p.defaults.vision;
  const mtp = typeof s.mtp === 'boolean' ? s.mtp : p.defaults.mtp;
  const files = { model: p.model };
  if (p.mmproj) files.mmproj = p.mmproj;
  if (p.draft) files.draft = p.draft;
  if (extras.dflash) files.dflash = extras.dflash;
  const samp = p.sampling || {};
  return {
    id: 'qwen3.8-27b',
    label: 'Qwen3.8 27B',
    kind: 'llamacpp',
    engine: engineId,
    files,
    launch: { ctx, kv, vision: vision && !!p.mmproj, spec: mtp && p.draft ? 'mtp' : 'off', specN: p.specN || 3, ngl: p.ngl ?? 999, parallel: p.parallel || 1, extra: '' },
    sampling: { temperature: samp.temperature ?? 1.0, top_p: samp.top_p ?? 0.95, top_k: samp.top_k ?? 20, min_p: samp.min_p ?? 0 },
    thinking: { template: 'qwen38', efforts: ['off', 'low', 'medium', 'xhigh'], def: 'xhigh' },
    maxOut: 32768,
    agents: ['dimensio'],
    aliases: [],
    userTuned: true,   // 老板在 dimensio 面板里调过的参数，不让自动调参改
    meta: { arch: 'qwen3.8', params: '27B', quant: /UD-Q4_K_XL/i.test(p.model || '') ? 'UD-Q4_K_XL' : /(Q\d[_A-Z0-9]*)/i.exec(path.basename(p.model || ''))?.[1] || '', sizeBytes: sizeOf(p.model), source: qwenSource(p.model) },
  };
}

// 本机这份 Qwen3.8 27B 是从 ModelScope 的 unsloth/Qwen3.8-27B-GGUF 下的（文件名对得上才这么认）：记下来源，每日核对就能发现作者重传。
// 只比大小、不算 17 GB 的 sha256；migrated:true 让「迁移来的目录」照样算数（默认存放位置、本机文件扫描）。
export const QWEN_REPO = { hub: 'modelscope', repo: 'unsloth/Qwen3.8-27B-GGUF', file: 'Qwen3.8-27B-UD-Q4_K_XL.gguf' };
export function qwenSource(model) {
  if (!model || path.basename(model).toLowerCase() !== QWEN_REPO.file.toLowerCase()) return { hub: 'migrate' };
  return { hub: QWEN_REPO.hub, repo: QWEN_REPO.repo, files: [{ path: QWEN_REPO.file, size: sizeOf(model) }], official: false, migrated: true };
}

// 从 GGUF 头抄进 meta 的结构字段（显存估算要：kvLayers = 混合注意力里真有 KV 的层数，valueDim / embd 算 KV 与计算缓冲）
const GGUF_META_KEYS = ['arch', 'params', 'quant', 'ctxTrain', 'layers', 'kvLayers', 'kvHeads', 'headDim', 'valueDim', 'embd'];
function ggufMeta(g) {
  const out = {};
  for (const k of GGUF_META_KEYS) if (g?.[k] != null && g[k] !== '') out[k] = g[k];
  return out;
}

/**
 * 每次启用都跑：早先迁移进来、那时还没有这些字段的记录补上（来源仓库、GGUF 头里的 kvLayers / valueDim / embd）。
 * 只补缺的，不覆盖已有的；补过一次之后什么都不做。回补了几条。
 */
export async function backfill({ registry, readGguf } = {}) {
  let n = 0;
  for (const m of registry.models()) {
    if (m.kind !== 'llamacpp' || !m.files?.model) continue;
    const src = m.meta?.source;
    const patch = {};
    if (src?.hub === 'migrate' && !src.repo) { const q = qwenSource(m.files.model); if (q.repo) patch.source = q; }
    if (readGguf && (src?.hub === 'migrate' || src?.migrated) && m.meta?.kvLayers == null && isFile(m.files.model)) {
      try { const g = ggufMeta(await readGguf(m.files.model)); for (const k of ['kvLayers', 'valueDim', 'embd', 'kvHeads', 'headDim', 'layers', 'ctxTrain']) if (g[k] != null && m.meta?.[k] == null) patch[k] = g[k]; } catch {}
    }
    if (Object.keys(patch).length) { registry.patchModel(m.id, { meta: patch }); n++; }
  }
  return n;
}

// ── Strata（照 harness/server/localai.ts 的 STRATA_VARIANTS）──
const DATA = '..\\Strata-data';
const MTP_RT = [`${DATA}\\mtp\\rt\\experts.bin`, `${DATA}\\mtp\\rt\\draft_vocab.bin`];
const MMPROJ = `${DATA}\\models\\mmproj-Qwen3.8-Flash-Next-BF16.gguf`;
const IQ3S = `${DATA}\\models\\IQ3_S\\Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-0000`;
const ORCA = `${DATA}\\models\\orca\\Qwen3.8-Flash-Next-Uncensored-IQ3_XXS-0000`;
const NVFP4 = `${DATA}\\models\\nvidia--Qwen3.8-Flash-Next-FP4-Local\\prepared`;
export const STRATA_VARIANTS = [
  {
    id: 'flash-iq3s', model: 'strata-flash-iq3s', label: 'Strata · 官方 IQ3_S', env: 'official',
    configs: ['strata-flash.json', 'strata-iq3_s.json'], names: ['strata-flash-iq3s', 'qwen3.8-flash-next-iq3_s'],
    files: ['engine\\strata.exe', `${IQ3S}1-of-00002.gguf`, `${IQ3S}2-of-00002.gguf`, `${DATA}\\packs\\iq3_s\\tokenizer\\vocab.json`, ...MTP_RT],
    mmproj: MMPROJ, aliases: ['strata-orca'], quant: 'IQ3_S',
  },
  {
    id: 'orca-iq3xxs', model: 'strata-orca-iq3xxs', label: 'Strata · Orca 无审查 IQ3_XXS', env: 'orca',
    configs: ['strata-orca.json'], names: ['strata-orca-iq3xxs', 'orcarouter-qwen3.8-flash-next-uncensored-iq3_xxs'],
    files: ['engine\\strata.exe', `${ORCA}1-of-00002.gguf`, `${ORCA}2-of-00002.gguf`, `${DATA}\\packs\\orca-iq3_xxs\\tokenizer\\vocab.json`, ...MTP_RT],
    mmproj: `${DATA}\\models\\orca\\mmproj-Qwen3.8-Flash-Next-Uncensored-F16.gguf`, aliases: [], quant: 'IQ3_XXS',
  },
  {
    id: 'flash-nvfp4', model: 'strata-flash-nvfp4', label: 'Strata · NVIDIA NVFP4（QAD）', env: 'nvfp4',
    configs: ['strata-nvfp4.json', 'strata-nvfp4-nvfp4-qad.json'], names: ['strata-flash-nvfp4', 'qwen3.8-flash-next-nvfp4-nvfp4-qad'],
    files: ['engine\\strata.exe', `${NVFP4}\\pack.done`, `${NVFP4}\\pack\\tokenizer\\vocab.json`, `${NVFP4}\\dense.gguf`, `${NVFP4}\\ple-nvfp4.gguf`,
      `${NVFP4}\\dense.gguf.done`, `${NVFP4}\\ple-nvfp4.gguf.done`, `${NVFP4}\\draft.done`, `${NVFP4}\\mtp\\rt\\experts.bin`, `${NVFP4}\\mtp\\rt\\draft_vocab.bin`],
    mmproj: MMPROJ, aliases: [], quant: 'NVFP4',
  },
];
// 专家常驻内存（GB，Strata 首次加载锁下的「专家区」）：IQ3_S 与 Orca 约 49.8、NVFP4 约 68（本机实测）
export const STRATA_RAM_GB = { 'flash-iq3s': 49.8, 'orca-iq3xxs': 49.8, 'flash-nvfp4': 68 };
const STRATA_CTX = [65536, 131072, 262144];
const STRATA_KVS = ['int8', 'k8v4', 'q4_0'];

export function strataRecords(engine, settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const launch = {
    ctx: STRATA_CTX.includes(s.ctx) ? s.ctx : 131072,
    kv: STRATA_KVS.includes(s.kv) ? s.kv : 'int8',
    vision: typeof s.vision === 'boolean' ? s.vision : false,
    stream: typeof s.stream === 'boolean' ? s.stream : true,
  };
  const abs = (rel) => path.resolve(engine.dir, rel.replace(/[\\/]+/g, path.sep));
  return STRATA_VARIANTS.map((v) => ({
    id: v.model,
    label: v.label,
    kind: 'strata',
    engine: engine.id,
    files: { model: abs(v.files.find((f) => /\.gguf$/i.test(f)) || v.files[1]) },
    strata: { variant: v.id, env: v.env, configs: [...v.configs], names: [...v.names], required: [...v.files], mmproj: v.mmproj },
    launch,
    sampling: { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: null },
    thinking: { template: 'qwen38', efforts: ['off', 'low', 'medium', 'xhigh'], def: 'medium' },
    maxOut: 32768,
    agents: ['dimensio'],
    aliases: [...v.aliases],
    userTuned: true,
    meta: { arch: 'qwen3.8-flash-next', params: '125B-A6B', quant: v.quant, ramGB: STRATA_RAM_GB[v.id], source: { hub: 'strata' } },
  }));
}

/**
 * 找出现有部署，回要登记的东西（不写盘）：{ models:[], engines:[], current, notes:[一句一条] }。
 * env：环境变量（测试里给临时目录）；qwenScript / strataScript 显式给就用给的。
 */
export function discover({ env = process.env, qwenScript, strataScript } = {}) {
  const out = { models: [], engines: [], current: '', notes: [] };
  const qs = qwenScript || env.LOCAL_START_SCRIPT?.trim() || DEFAULT_QWEN_SCRIPT;
  if (isFile(qs)) {
    const text = read(qs);
    const p = parseQwenBat(text);
    const settingsFile = env.LOCAL_AI_SETTINGS?.trim() || path.join(path.dirname(qs), 'local-ai.json');
    const settings = readJson(settingsFile);
    if (p.llamaDir && p.model) {
      // 在用的那个只看目录名（.bak-bNNNN 说的是被换下来的旧版本）
      const main = llamaEngine(p.llamaDir, {});
      out.engines.push(main);
      out.current = main.id;
      for (const d of siblingLlamaDirs(p.llamaDir)) {
        const e = llamaEngine(d, { scriptDir: path.dirname(qs), scriptText: text });
        if (!out.engines.some((x) => x.id === e.id)) out.engines.push({ ...e, note: '旧版本，留作回滚' });
      }
      let dflash = '';
      const modelsDir = p.modelsDir || path.dirname(p.model);
      try {
        const dd = path.join(modelsDir, 'DFlash');
        const g = isDir(dd) ? readdirSync(dd).filter((n) => /\.gguf$/i.test(n)).sort() : [];
        if (g.length) dflash = path.join(dd, g[0]);
      } catch {}
      const rec = qwenRecord(p, settings, main.id, { dflash });
      out.models.push(rec);
      out.notes.push(`llama.cpp：${out.engines.filter((e) => e.kind === 'llamacpp').map((e) => `${e.version}（${e.dir}）`).join('、')}；模型 qwen3.8-27b（上下文 ${rec.launch.ctx}、KV ${rec.launch.kv}、识图${rec.launch.vision ? '开' : '关'}、投机解码 ${rec.launch.spec}${dflash ? '、带 DFlash 草稿' : ''}）`);
    } else out.notes.push(`读不懂 ${qs}（没找到 llama.cpp 目录或模型文件），跳过`);
  }
  const ss = strataScript || env.STRATA_START_SCRIPT?.trim() || DEFAULT_STRATA_SCRIPT;
  if (isFile(ss)) {
    const dir = path.dirname(ss);
    const engine = { id: 'strata', kind: 'strata', dir, dataDir: path.resolve(dir, '..', 'Strata-data'), startScript: ss, port: 8081 };
    out.engines.push(engine);
    const settings = readJson(env.STRATA_AI_SETTINGS?.trim() || path.join(dir, 'local-ai.json'));
    const recs = strataRecords(engine, settings);
    out.models.push(...recs);
    const missing = recs.filter((r) => [...r.strata.required, ...(r.launch.vision ? [r.strata.mmproj] : [])].some((f) => !existsSync(path.resolve(dir, f.replace(/[\\/]+/g, path.sep)))));
    out.notes.push(`Strata（${dir}）：${recs.map((r) => r.id).join('、')}${missing.length ? `；缺文件的：${missing.map((r) => r.id).join('、')}` : ''}`);
  }
  return out;
}

/**
 * 第一次启用时调：models.json 不存在、上一个版本为空 → 登记现有部署。回一句说明（没东西可迁也回）。
 * registry：lib/registry.mjs；readGguf：C2 的 gguf.readGguf（可选，读不到不影响）。
 */
export async function migrate({ registry, previousVersion, modelsFileExists, env, qwenScript, strataScript, readGguf, log } = {}) {
  if (previousVersion != null || modelsFileExists) return { done: false, note: '' };
  const d = discover({ env, qwenScript, strataScript });
  if (!d.models.length && !d.engines.length) {
    registry.saveAll([]);
    const note = '第一次启用：没找到以前的本机部署（E:\\LLM、E:\\Strata），登记表从空的开始';
    log?.(note);
    return { done: true, note, models: 0 };
  }
  if (readGguf) {
    for (const m of d.models.filter((x) => x.kind === 'llamacpp' && x.files.model && isFile(x.files.model))) {
      try {
        const g = await readGguf(m.files.model);
        if (g) m.meta = { ...m.meta, ...ggufMeta(g), sizeBytes: g.sizeBytes || m.meta.sizeBytes };
      } catch {}
    }
  }
  registry.saveEnginesAll(d.engines, d.current);
  registry.saveAll(d.models);
  const note = `第一次启用，登记了以前的本机部署（只读，原来的脚本和 local-ai.json 都没动）：${d.notes.join('；')}。去向先只给 dimensio。`;
  log?.(note);
  return { done: true, note, models: d.models.length, engines: d.engines.length };
}

// ── 第三步（0.3.0）：一个模型多份部署 ──
// 老记录读进来时 registry 已经把每条升级成「一份部署」了；这一步只做一次（migrations 记 'deploys-v2'）：
//   ① 老版 Strata 的三条按权重并回模型：Flash-Next 的 IQ3_S 与 NVFP4 是同一份权重的两种量化 → 一个模型「Qwen3.8 Flash-Next 125B」的两份部署；
//      Orca 改过权重（无审查）→ 单独一个模型「Qwen3.8 Flash-Next 125B Orca 无审查」。旧 id 都留作别名（老会话照旧找得到），去向取并集。
//   ② 名字里不再带引擎（菜单里会自动加「· llama.cpp / · Strata」）：老名字里的「 · 」换掉。
export const MERGE_PLAN = [
  { id: 'qwen3.8-flash-next', label: 'Qwen3.8 Flash-Next 125B', from: [{ id: 'strata-flash-iq3s', dep: 'iq3s', build: 'GSQ-RCO IQ3_S' }, { id: 'strata-flash-nvfp4', dep: 'nvfp4', build: 'NVFP4（QAD）' }] },
  { id: 'qwen3.8-flash-next-orca', label: 'Qwen3.8 Flash-Next 125B Orca 无审查', from: [{ id: 'strata-orca-iq3xxs', dep: 'iq3xxs', build: 'IQ3_XXS' }] },
];
export function migrateDeploys({ registry, log } = {}) {
  if (registry.migrations().includes('deploys-v2')) return { done: false };
  const notes = [];
  const recs = registry.records();
  for (const plan of MERGE_PLAN) {
    const parts = plan.from.map((f) => ({ f, r: recs.find((x) => x.id === f.id) })).filter((x) => x.r && Array.isArray(x.r.deploys));
    if (!parts.length || registry.model(plan.id)) continue;
    const first = parts[0].r;
    const deploys = parts.map(({ f, r }) => {
      const d = r.deploys.find((x) => x.id === r.active) || r.deploys[0];
      return { ...structuredClone(d), id: f.dep, build: f.build, meta: { ...(d.meta || {}), quant: d.meta?.quant || f.build } };
    });
    const agents = [...new Set(parts.flatMap(({ r }) => r.agents || []))];
    const aliases = [...new Set(parts.flatMap(({ r }) => [r.id, ...(r.aliases || [])]))].slice(0, 8);
    for (const { r } of parts) registry.removeModel(r.id);
    registry.upsertModel({
      id: plan.id, label: plan.label, agents, aliases, sampling: first.sampling, thinking: first.thinking, maxOut: first.maxOut,
      meta: first.meta || {}, deploys, active: deploys[0].id, addedAt: first.addedAt,
    });
    notes.push(`${parts.map(({ r }) => r.id).join('、')} → ${plan.id}（${deploys.length} 份部署）`);
  }
  for (const m of registry.models()) {
    if (/\s·\s/.test(m.label)) { const label = m.label.replace(/\s·\s/g, ' '); registry.patchModel(m.id, { label }); notes.push(`「${m.label}」改名「${label}」`); }
  }
  registry.addMigration('deploys-v2');
  const note = notes.length ? `一个模型多份部署：${notes.join('；')}` : '';
  if (note) log?.(note);
  return { done: true, note };
}

// ── 新版 Strata（官方发行版）：在不在、什么版本 ──
// 装在 %LOCALAPPDATA%\Strata（终端 + 引擎组件）；引擎记录 id 固定 'strata-release'（升级不换 id，部署照旧指着它），version 每次启用时现读。
// 以前从源码装的那份（E:\Strata）记成 channel:'source'、版本读它 git 的标签（读不到就空着）。
export const RELEASE_ENGINE_ID = 'strata-release';
export async function detectStrata({ registry, cli, run, managed } = {}) {
  const home = cli.releaseHome();
  const have = registry.engine(RELEASE_ENGINE_ID);
  if (cli.installed(home)) {
    const st = cli.strataSettings();
    const rec = { id: RELEASE_ENGINE_ID, kind: 'strata', channel: 'release', version: cli.productVersion(home) || have?.version || 'unknown', dir: home, dataDir: st.dataDir || have?.dataDir || '', port: have?.port || 8082, managed: managed ?? have?.managed ?? false, parts: { control: cli.controlVersion(home), engines: cli.componentParts(home) }, ...(have?.note ? { note: have.note } : {}) };
    const changed = !have || have.version !== rec.version || have.dir !== rec.dir || have.dataDir !== rec.dataDir || have.managed !== rec.managed || JSON.stringify(have.parts || null) !== JSON.stringify(rec.parts);
    if (changed) registry.upsertEngine(rec);
  }
  // 老版：补上版本号（git describe 一次，记下就不再读）
  for (const e of registry.engines().filter((x) => x.kind === 'strata' && x.channel !== 'release' && !x.version)) {
    let v = '';
    try { const r = await run('git', ['-C', e.dir, 'describe', '--tags', '--abbrev=0'], { timeout: 10_000 }); v = /v?(\d+\.\d+\.\d+)/.exec(r.stdout || '')?.[1] || ''; } catch {}
    registry.upsertEngine({ ...e, version: v || '0.2.1', note: e.note || '以前从源码装的' });
  }
  return registry.engine(RELEASE_ENGINE_ID);
}

// ── 第二步：Media Studio 的本机图像模型（第二轮契约 3.6）──
// 已经迁移过文本模型的正式服也要跑：models.json 的 migrations 里没有 'local-image' 时，经 ctx.ops.call('studio.local_image') 问 Studio
// 它的图像模型装在哪（home / port / settings / installed）。装好了 → 登记一条图像模型（启动参数读 home/settings.json）。
// 不管登没登记，问到了就把 'local-image' 记上：用户之后移除了不会再加回来。
// 读操作不在（老 bridge、Studio 没开）→ 跳过，下次启用再试；问出错同样不记。

/** 一条图像模型记录（迁移、全新安装、页面上「登记」都用它）。launch 不给就读 home/settings.json。 */
export function imageRecord({ home, port = 8190, launch, hub = 'migrate', sizeBytes } = {}) {
  home = path.resolve(home);   // 正斜杠写法改成本机写法
  let l = launch;
  if (!l) { try { l = JSON.parse(readFileSync(path.join(home, 'settings.json'), 'utf8').replace(/^﻿/, '')); } catch { l = null; } }
  return {
    id: IMAGE_ID, label: 'Qwen Image 2.1', kind: 'image', engine: 'qwen-image',
    image: { home, port: Number(port) || 8190 },
    launch: l || {},
    agents: ['studio'],
    meta: { sizeBytes: sizeBytes ?? dirBytesOf(path.join(home, 'model')), source: { hub } },
  };
}
const IMAGE_ID = 'qwen-image-2.1-local';
function dirBytesOf(dir, depth = 0) {
  let n = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 8) n += dirBytesOf(p, depth + 1); } else n += sizeOf(p);
    }
  } catch {}
  return n;
}

/**
 * ops：{ has(name), call(name, args) }（index 用 ctx.has / ctx.ops.call 拼）。回 { done, registered?, retry?, note }。
 *   done        这一步做完了（'local-image' 已记上）
 *   retry       没问到（读操作不在 / 出错），下次再试
 */
export async function migrateLocalImage({ registry, ops, log } = {}) {
  if (registry.migrations().includes('local-image')) return { done: false, note: '' };
  if (!ops?.has?.('ops.call') || typeof ops.call !== 'function') return { done: false, retry: true, note: '这台 bridge 没有 ops.call，图像模型的迁移下次再试' };
  let info;
  try { info = await ops.call('studio.local_image', {}); }
  catch (e) {
    const note = e?.code === 'not_found' ? '没有 studio.local_image 这个读操作（Studio 没开或 bridge 太旧），图像模型的迁移下次再试' : `问 Studio 的本机图像模型出错：${e?.message || e}，下次再试`;
    return { done: false, retry: true, note };
  }
  let registered = false;
  let note = 'Media Studio 没装本机图像模型，不用迁';
  if (info?.installed && typeof info.home === 'string' && path.isAbsolute(info.home) && !registry.model(IMAGE_ID)) {
    const rec = imageRecord({ home: info.home, port: info.port, launch: readSettingsOr(info.home, info.settings), hub: 'migrate' });
    registry.upsertModel(rec);
    registered = true;
    note = `登记了 Media Studio 的本机图像模型（${info.home}，端口 ${rec.image.port}），只给 Media Studio 用`;
  } else if (registry.model(IMAGE_ID)) note = '图像模型已经登记过了';
  registry.addMigration('local-image');
  log?.(note);
  return { done: true, registered, note };
}
function readSettingsOr(home, fallback) {
  try { return JSON.parse(readFileSync(path.join(home, 'settings.json'), 'utf8').replace(/^﻿/, '')); } catch { return fallback && typeof fallback === 'object' ? fallback : undefined; }
}
