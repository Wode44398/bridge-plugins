// 登记表：models.json（ModelRecord）与 engines.json（EngineRecord），形状见契约 4.1 / 4.2。
// 第二轮（12-04）：多一种 kind 'image'（Qwen Image 2.1，只给 Media Studio 用，见第二轮契约 3.1）与引擎 kind 'qwen-image'；
// models.json 多一个 migrations:[]（做过的迁移步，如 'local-image'；用户之后移除了模型也不会再加回来）。
// 读进来先过 cleanModel / cleanEngine：缺的字段补默认、类型不对的丢掉，坏一条不影响别的。
// 改动一律经这里（upsert / patch / remove），落盘是原子写；onChange 通知调度、发布与页面。
//
// 第三轮（0.3.0，12-05）：一个模型 = 一份权重；用哪个引擎、哪份文件、什么参数去跑它 = 一份「部署」。
//   存盘：{ id, label, agents, aliases, sampling, thinking, maxOut, pending?, meta（模型层：架构、上下文训练长度…）, deploys:[部署], active }
//   部署：{ id, kind:'llamacpp'|'strata', engine, build, files, launch, strata?, userTuned, trial?, meta（这一份的：量化、大小、测速、校准、验收…）, addedAt }
//   读出来的一律是「拍平」的样子：顶层的 kind / engine / files / launch / strata / userTuned 就是在用的那份（active），meta 是两层合并的，
//   另带 deploys（全部）、active、dep（拍平用的是哪一份）。老代码照旧读 m.kind / m.launch / m.meta.bench，不用分辨有几份部署。
//   写回时按键拆开：部署那几个键与 DEP_META 里的 meta 键归到「这一份」（raw.dep，没给就是 active），别的归模型。
//   已在跑的服务（external）、自定义命令（command）、图像模型（image）只有一种跑法，不分部署，照旧是拍平存的老样子。
//   路由与调度认 `<模型 id>@<部署 id>`：试一份新部署时点名那一份（agent 不会这么写）。

import path from 'node:path';
import { readJson, writeJsonAtomic } from './store.mjs';

export const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ENGINE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const DEPLOY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
// 分部署的几种引擎；别的（external / command / image）只有一种跑法
export const DEPLOY_KINDS = ['llamacpp', 'strata', 'basalt'];
// 部署那一层的字段（别的都是模型的）
const DEP_KEYS = ['kind', 'engine', 'build', 'files', 'launch', 'strata', 'basalt', 'userTuned', 'trial'];
// meta 里属于「这一份部署」的键（量化、文件大小、测速、校准、验收、模板核对、来源仓库…）；别的（架构、训练上下文、层数…）是权重本身的
export const DEP_META = ['quant', 'sizeBytes', 'fileSizes', 'bench', 'calib', 'accepted', 'ramGB', 'ramMeasuredGB', 'mtpBuiltin', 'pleBytes', 'template', 'autotune', 'source', 'ctxMax', 'error'];
/** `qwen4-35b-a3b@strata` → { id, dep }；不带 @ 的 dep 为 ''。 */
export function splitRef(name) {
  const s = String(name || '').trim().toLowerCase();
  const i = s.lastIndexOf('@');
  return i > 0 ? { id: s.slice(0, i), dep: s.slice(i + 1) } : { id: s, dep: '' };
}
export const KINDS = ['llamacpp', 'strata', 'basalt', 'external', 'command', 'image'];
export const AGENTS = ['claude', 'dimensio', 'codex', 'agy'];   // agy = Antigravity（bridge 9.73 起能接外接模型）
export const EFFORT_IDS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const TEMPLATES = ['qwen38', 'qwen4', 'enable_thinking', 'reasoning_effort', 'none'];
export const LLAMA_KV = ['q8_0', 'q8q4', 'q4_0', 'f16'];
export const STRATA_KV = ['int8', 'k8v4', 'q4_0'];
export const BASALT_KV = ['int8', 'fp16', 'fp8', 'q4_0', 'k8v4', 'nvfp4'];
export const BASALT_DRAFTER = ['auto', 'dflash2', 'mtp', 'off'];
export const SPEC = ['off', 'mtp', 'dflash'];
export const BACKENDS = ['cuda', 'vulkan', 'cpu', 'metal', 'rocm', 'unknown'];
export const ENGINE_KINDS = ['llamacpp', 'strata', 'basalt', 'command', 'qwen-image'];
export const EXTERNAL_ENGINES = ['vllm', 'sglang', 'ollama', 'lmstudio'];

// ── 图像模型（Qwen Image 2.1）的启动参数：同 Studio 的 home/settings.json（local-image.mjs 的 DEFAULT_SETTINGS / normalizeSettings）──
export const IMAGE_MODEL_ID = 'qwen-image-2.1-local';
export const IMAGE_DEFAULTS = Object.freeze({ dtype: 'bfloat16', offload: 'model', vaeTiling: true, vaeTileSize: 256, tf32: true, cpuThreads: 8 });
const IMAGE_ENUM = { dtype: ['bfloat16', 'float16'], offload: ['model', 'sequential'], vaeTileSize: [256, 512, 768] };

/** 宽松规整（读登记表用）：不认识的键丢掉、不合规的值回默认。 */
export function cleanImageLaunch(l) {
  const r = isObj(l) ? l : {};
  const out = { ...IMAGE_DEFAULTS };
  for (const k of ['dtype', 'offload', 'vaeTileSize']) if (IMAGE_ENUM[k].includes(r[k])) out[k] = r[k];
  for (const k of ['vaeTiling', 'tf32']) if (typeof r[k] === 'boolean') out[k] = r[k];
  if (Number.isInteger(r.cpuThreads) && r.cpuThreads >= 1 && r.cpuThreads <= 32) out.cpuThreads = r.cpuThreads;
  return out;
}

/** 严格校验（页面改参数用，规则同 Studio 的 normalizeSettings）：在现有参数上合并改动，不合规抛 400。 */
export function checkImageLaunch(patch, base = IMAGE_DEFAULTS) {
  if (!isObj(patch)) throw Object.assign(new Error('启动参数要是一个对象'), { status: 400 });
  const unknown = Object.keys(patch).filter((k) => !(k in IMAGE_DEFAULTS));
  if (unknown.length) throw Object.assign(new Error(`图像模型没有这个参数：${unknown.join('、')}`), { status: 400 });
  const r = { ...cleanImageLaunch(base), ...patch };
  const bad = [];
  if (!IMAGE_ENUM.dtype.includes(r.dtype)) bad.push('精度只能是 bfloat16 或 float16');
  if (!IMAGE_ENUM.offload.includes(r.offload)) bad.push('显存卸载只能是按模型（model）或按层（sequential）');
  if (typeof r.vaeTiling !== 'boolean') bad.push('VAE 分块要是开关');
  if (!IMAGE_ENUM.vaeTileSize.includes(r.vaeTileSize)) bad.push('VAE 块大小只能是 256、512、768');
  if (typeof r.tf32 !== 'boolean') bad.push('TF32 要是开关');
  if (!Number.isInteger(r.cpuThreads) || r.cpuThreads < 1 || r.cpuThreads > 32) bad.push('CPU 线程要是 1–32 的整数');
  if (bad.length) throw Object.assign(new Error(bad.join('；')), { status: 400 });
  return r;
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = 400) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = (v, lo, hi, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
const numOrNull = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const absOrEmpty = (v) => { const s = str(v, 1000); return s && path.isAbsolute(s) ? s : ''; };
const uniq = (a) => [...new Set(a)];

function cleanSampling(s) {
  const r = isObj(s) ? s : {};
  return { temperature: numOrNull(r.temperature), top_p: numOrNull(r.top_p), top_k: numOrNull(r.top_k), min_p: numOrNull(r.min_p) };
}

export function cleanThinking(t) {
  const r = isObj(t) ? t : {};
  const template = TEMPLATES.includes(r.template) ? r.template : 'none';
  if (template === 'none') return { template, efforts: [], def: '' };
  let efforts = Array.isArray(r.efforts) ? uniq(r.efforts.filter((e) => EFFORT_IDS.includes(e))) : [];
  if (!efforts.length) efforts = template === 'enable_thinking' ? ['off', 'medium'] : template === 'qwen4' ? ['off', 'low', 'high', 'xhigh'] : ['off', 'low', 'medium', 'xhigh'];
  const pref = template === 'qwen4' ? 'high' : 'medium';   // Qwen4 模板的默认档是 high（没有 medium）
  const def = efforts.includes(r.def) ? r.def : efforts.includes(pref) ? pref : efforts[efforts.length - 1];
  return { template, efforts, def };
}

// 新版 Strata（0.2.28 起的官方发行版，经 `strata launch` 起）的缓存格式
export const STRATA2_KV = ['int8', 'q4_0', 'fp16', 'k8v4'];
function cleanLaunch(kind, l, files, v2 = false) {
  const r = isObj(l) ? l : {};
  if (kind === 'strata' && v2) {
    return {
      ctx: int(r.ctx, 8192, 1_048_576, 262_144),
      kv: STRATA2_KV.includes(r.kv) ? r.kv : 'int8',
      vision: bool(r.vision, true),
      mtp: int(r.mtp, 0, 3, 2),
      parallel: int(r.parallel, 1, 16, 1),
    };
  }
  if (kind === 'strata') {
    return {
      ctx: int(r.ctx, 4096, 1_048_576, 131_072),
      kv: STRATA_KV.includes(r.kv) ? r.kv : 'int8',
      vision: bool(r.vision, false),
      stream: bool(r.stream, true),
    };
  }
  if (kind === 'basalt') {
    return {
      ctx: int(r.ctx, 8192, 1_048_576, 262_144),
      kv: BASALT_KV.includes(r.kv) ? r.kv : 'int8',
      vision: bool(r.vision, true),
      drafter: BASALT_DRAFTER.includes(r.drafter) ? r.drafter : 'auto',
      pleIo: r.pleIo === 'direct' ? 'direct' : 'ram',
      maxRunning: int(r.maxRunning, 0, 64, 0),
      fitMaxTokens: bool(r.fitMaxTokens, true),
      extra: str(r.extra, 1000),
    };
  }
  if (kind === 'external') return { ctx: int(r.ctx, 1024, 4_194_304, 32_768), vision: bool(r.vision, false) };
  const out = {
    ctx: int(r.ctx, 512, 4_194_304, 32_768),
    kv: LLAMA_KV.includes(r.kv) ? r.kv : 'q8_0',
    vision: bool(r.vision, !!files?.mmproj),
    spec: SPEC.includes(r.spec) ? r.spec : (files?.draft ? 'mtp' : 'off'),
    specN: int(r.specN, 1, 16, 3),
    ngl: int(r.ngl, 0, 999, 999),
    parallel: int(r.parallel, 1, 16, 1),
    extra: str(r.extra, 1000),
  };
  if (kind === 'command') return { ...out, ctx: int(r.ctx, 512, 4_194_304, 32_768) };
  return out;
}

function cleanFiles(f0) {
  const f = isObj(f0) ? f0 : {};
  const files = {};
  for (const k of ['model', 'mmproj', 'draft', 'dflash']) { const v = absOrEmpty(f[k]); if (v) files[k] = v; }
  return files;
}

// Strata 的部署信息。老版（E:\Strata，经 start-strata.bat 起）：variant / env / configs / names / required / mmproj；
// 新版（官方发行版，经 `strata launch` 起）：family / model（strata launch 的 --family / --model）、modelPath（--model-path，用自己的文件）、
// customLabel、customId / preset（自己的权重装成的「自定义」：按 id 起、带自己的 preset 名，见 strata-cli 的 launchArgs）、files（这一份用到的文件：{ role, path, bytes, same?（几份部署共用的同一个文件的键）, prep?（Strata 自己准备的）}）、
// drafting（'mtp' | 'dflash2' | ''）、profile（strata launch 起出来的 profile 名，第一次加载后记下）。
export function isStrata2(s) { return !!(s && (s.family || s.model)); }
function cleanStrata(s0) {
  const s = isObj(s0) ? s0 : {};
  const list = (a, max = 40) => (Array.isArray(a) ? a.map((x) => str(x, 400)).filter(Boolean).slice(0, max) : []);
  if (s.family || s.model) {
    const files = Array.isArray(s.files) ? s.files.filter(isObj).slice(0, 40).map((x) => ({
      role: str(x.role, 40) || '文件', path: str(x.path, 1000), bytes: Number.isFinite(Number(x.bytes)) ? Number(x.bytes) : 0,
      ...(str(x.same, 80) ? { same: str(x.same, 80) } : {}), ...(x.prep === true ? { prep: true } : {}), ...(str(x.note, 80) ? { note: str(x.note, 80) } : {}),
    })).filter((x) => x.path) : [];
    return {
      family: str(s.family, 60), model: str(s.model, 60),
      ...(absOrEmpty(s.modelPath) ? { modelPath: absOrEmpty(s.modelPath) } : {}),
      ...(str(s.customLabel, 80) ? { customLabel: str(s.customLabel, 80) } : {}),
      ...(str(s.customId, 120) ? { customId: str(s.customId, 120) } : {}),
      ...(str(s.preset, 80) ? { preset: str(s.preset, 80) } : {}),
      ...(['mtp', 'dflash2'].includes(s.drafting) ? { drafting: s.drafting } : {}),
      ...(str(s.profile, 80) ? { profile: str(s.profile, 80) } : {}),
      files,
    };
  }
  return {
    variant: str(s.variant, 40),
    env: str(s.env, 40),
    configs: list(s.configs),
    names: list(s.names),
    required: list(s.required),
    mmproj: str(s.mmproj, 400),
  };
}

const pick = (o, keys) => { const out = {}; for (const k of keys) if (isObj(o) && o[k] !== undefined) out[k] = structuredClone(o[k]); return out; };
const omit = (o, keys) => { const out = {}; if (isObj(o)) for (const [k, v] of Object.entries(o)) if (!keys.includes(k) && v !== undefined) out[k] = structuredClone(v); return out; };

function cleanBasalt(b0) {
  const b = isObj(b0) ? b0 : {};
  const kvs = Array.isArray(b.kvChoices) ? b.kvChoices.filter((k) => BASALT_KV.includes(k)) : [];
  return {
    ...(str(b.family, 60) ? { family: str(b.family, 60) } : {}),
    ...(str(b.build, 60) ? { build: str(b.build, 60) } : {}),
    ...(str(b.repo, 160) ? { repo: str(b.repo, 160) } : {}),
    ...(str(b.file, 200) ? { file: str(b.file, 200) } : {}),
    ...(typeof b.hasVision === 'boolean' ? { hasVision: b.hasVision } : {}),
    ...(typeof b.hasDflash2 === 'boolean' ? { hasDflash2: b.hasDflash2 } : {}),
    ...(typeof b.hasMtp === 'boolean' ? { hasMtp: b.hasMtp } : {}),
    ...(typeof b.hasPle === 'boolean' ? { hasPle: b.hasPle } : {}),
    ...(typeof b.dense === 'boolean' ? { dense: b.dense } : {}),
    ...(Number.isFinite(Number(b.ctxMax)) && Number(b.ctxMax) >= 8192 ? { ctxMax: int(b.ctxMax, 8192, 4_194_304, 262_144) } : {}),
    ...(kvs.length ? { kvChoices: uniq(kvs) } : {}),
  };
}

/** 一份部署。fallbackId：没给 id 时用的（老的拍平记录升级成部署时用引擎类型当 id）。 */
export function cleanDeploy(raw, { fallbackId } = {}) {
  if (!isObj(raw)) return null;
  const kind = DEPLOY_KINDS.includes(raw.kind) ? raw.kind : 'llamacpp';
  let id = str(raw.id, 32).toLowerCase();
  if (!DEPLOY_ID_RE.test(id)) id = fallbackId || kind;
  const files = cleanFiles(raw.files);
  const s = kind === 'strata' ? cleanStrata(raw.strata) : null;
  const ba = kind === 'basalt' ? cleanBasalt(raw.basalt) : null;
  return {
    id, kind, engine: str(raw.engine, 64), build: str(raw.build, 60), files,
    ...(s ? { strata: s } : {}),
    ...(ba ? { basalt: ba } : {}),
    launch: cleanLaunch(kind, raw.launch, files, isStrata2(s)),
    userTuned: raw.userTuned === true,
    ...(raw.trial === true ? { trial: true } : {}),
    meta: isObj(raw.meta) ? structuredClone(raw.meta) : {},
    addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now(),
  };
}

/**
 * 一条模型记录（存盘的样子）。认三种进来的东西：
 *   存盘的（有 deploys、顶层没有 kind）；拍平的视图改过之后写回的（有 deploys、顶层带 kind 等部署字段：写进 raw.dep 那一份，没给就是 active）；
 *   老的拍平记录（没有 deploys：llama.cpp / Strata 升级成一份部署，别的照旧）。
 */
export function cleanModel(raw) {
  if (!isObj(raw)) return null;
  const id = str(raw.id, 64).toLowerCase();
  if (!MODEL_ID_RE.test(id)) return null;
  const hasDeps = Array.isArray(raw.deploys) && raw.deploys.length > 0;
  const kind0 = KINDS.includes(raw.kind) ? raw.kind : hasDeps ? '' : 'llamacpp';
  if (!DEPLOY_KINDS.includes(kind0) && kind0 !== '') return cleanFlatModel(raw, id, kind0);
  // ── 分部署的模型 ──
  let deploys = [];
  if (hasDeps) {
    const seen = new Set();
    for (const d0 of raw.deploys) {
      const d = cleanDeploy(d0);
      if (!d) continue;
      let did = d.id; let n = 2;
      while (seen.has(did)) did = `${d.id}-${n++}`.slice(0, 32);
      d.id = did; seen.add(did);
      deploys.push(d);
    }
  }
  let modelMeta;
  if (!deploys.length) {
    // 老记录：顶层就是唯一的那份部署
    const d = cleanDeploy({ ...pick(raw, DEP_KEYS), id: raw.dep || kind0, kind: kind0 || 'llamacpp', meta: pick(raw.meta, DEP_META) }, { fallbackId: kind0 || 'llamacpp' });
    if (d.kind === 'llamacpp' && !d.build) d.build = String(raw.meta?.quant || '').slice(0, 60);
    deploys = [d];
    modelMeta = omit(raw.meta, DEP_META);
  } else if (KINDS.includes(raw.kind)) {
    // 拍平的视图写回：顶层的部署字段与 meta 里属于部署的键归到「这一份」
    const target = deploys.find((d) => d.id === raw.dep) || deploys.find((d) => d.id === raw.active) || deploys[0];
    const merged = { ...target };
    for (const k of DEP_KEYS) if (raw[k] !== undefined) merged[k] = raw[k];
    if (raw.trial !== true) delete merged.trial;
    merged.meta = pick(raw.meta, DEP_META);
    const d = cleanDeploy({ ...merged, id: target.id });
    deploys[deploys.indexOf(target)] = d;
    modelMeta = omit(raw.meta, DEP_META);
  } else modelMeta = isObj(raw.meta) ? structuredClone(raw.meta) : {};
  const active = deploys.some((d) => d.id === raw.active && !d.trial) ? raw.active : (deploys.find((d) => !d.trial) || deploys[0]).id;
  const rec = { id, label: str(raw.label, 80) || id };
  fillModelLevel(rec, raw, id);
  rec.meta = modelMeta;
  rec.deploys = deploys;
  rec.active = active;
  return rec;
}

function fillModelLevel(rec, raw, id) {
  rec.sampling = cleanSampling(raw.sampling);
  rec.thinking = cleanThinking(raw.thinking);
  rec.maxOut = int(raw.maxOut, 256, 1_048_576, 32_768);
  rec.agents = Array.isArray(raw.agents) ? AGENTS.filter((a) => raw.agents.includes(a)) : [];
  rec.aliases = Array.isArray(raw.aliases) ? uniq(raw.aliases.map((a) => str(a, 64).toLowerCase()).filter((a) => MODEL_ID_RE.test(a) && a !== id)).slice(0, 8) : [];
  // 待确认：后台下载完、用户还没点「保存」（C2 的 downloads/finish 落记录时写 pending:true，保存时去掉）。不发布、路由不放行
  if (raw.pending === true) rec.pending = true;
  const now = Date.now();
  rec.addedAt = Number.isFinite(raw.addedAt) ? raw.addedAt : now;
  rec.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : now;
}

/** 拍平的视图：顶层是 depId 那一份（没给 = 在用的那份），meta 两层合并，另带 deploys / active / dep。不分部署的模型原样复制。 */
export function flatten(rec, depId) {
  if (!rec) return null;
  if (!Array.isArray(rec.deploys)) return structuredClone(rec);
  const d = rec.deploys.find((x) => x.id === depId) || rec.deploys.find((x) => x.id === rec.active) || rec.deploys[0];
  const { deploys, active, meta, ...top } = rec;
  const out = structuredClone(top);
  for (const k of DEP_KEYS) if (d[k] !== undefined) out[k] = structuredClone(d[k]);
  out.meta = { ...structuredClone(meta || {}), ...structuredClone(d.meta || {}) };
  out.deploys = structuredClone(deploys);
  out.active = active;
  out.dep = d.id;
  return out;
}

// 已在跑的服务、自定义命令、图像模型：只有一种跑法，照旧拍平存
function cleanFlatModel(raw, id, kind) {
  const files = cleanFiles(raw.files);
  const rec = {
    id,
    label: str(raw.label, 80) || id,
    kind,
    ...(kind !== 'external' ? { engine: str(raw.engine, 64) } : {}),
    files,
  };
  if (kind === 'image') return cleanImageModel(raw, rec);
  if (kind === 'external') {
    const e = isObj(raw.external) ? raw.external : {};
    rec.external = { baseUrl: str(e.baseUrl, 400).replace(/\/+$/, ''), ...(str(e.apiKey, 400) ? { apiKey: str(e.apiKey, 400) } : {}), remote: str(e.remote, 200) || id,
      // 探到的是哪种服务（vLLM / SGLang / Ollama / LM Studio；认不出不写）
      ...(EXTERNAL_ENGINES.includes(e.engine) ? { engine: e.engine } : {}) };
  }
  if (kind === 'command') {
    const c = isObj(raw.command) ? raw.command : {};
    const env = {};
    if (isObj(c.env)) for (const [k, v] of Object.entries(c.env)) if (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && typeof v === 'string') env[k] = v.slice(0, 2000);
    rec.command = {
      cmd: str(c.cmd, 1000),
      args: Array.isArray(c.args) ? c.args.map((a) => String(a).slice(0, 2000)).slice(0, 100) : [],
      ...(str(c.cwd, 1000) ? { cwd: str(c.cwd, 1000) } : {}),
      port: int(c.port, 1, 65535, 0),
      health: str(c.health, 200) || '/health',
      env,
    };
  }
  rec.launch = cleanLaunch(kind, raw.launch, files);
  fillModelLevel(rec, raw, id);
  rec.userTuned = raw.userTuned === true;
  rec.meta = isObj(raw.meta) ? structuredClone(raw.meta) : {};
  return rec;
}

// 图像模型：home 下有 venv/、model/、settings.json、runtime.key；去向固定只给 Media Studio（agents 不能改）。
// 文本模型那些字段（采样、思考、别名……）留空壳，别的代码照旧能读。
function cleanImageModel(raw, rec) {
  const im = isObj(raw.image) ? raw.image : {};
  rec.engine = rec.engine || 'qwen-image';
  rec.files = {};
  // 目录规范成本机写法（Studio 的读操作回的是 E:/LLM/qwen-image-2.1 这种正斜杠写法；老记录读出来也规范一次），页面显示、比较目录才对得上
  const home = absOrEmpty(im.home);
  rec.image = { home: home ? path.resolve(home) : '', port: int(im.port, 1, 65535, 8190) };
  rec.launch = cleanImageLaunch(raw.launch);
  rec.sampling = cleanSampling(null);
  rec.thinking = cleanThinking({ template: 'none' });
  rec.maxOut = 32_768;
  rec.agents = ['studio'];
  rec.aliases = [];
  rec.userTuned = true;
  rec.meta = isObj(raw.meta) ? structuredClone(raw.meta) : {};
  const now = Date.now();
  rec.addedAt = Number.isFinite(raw.addedAt) ? raw.addedAt : now;
  rec.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : now;
  return rec;
}

export function cleanEngine(raw) {
  if (!isObj(raw)) return null;
  const id = str(raw.id, 64).toLowerCase();
  if (!ENGINE_ID_RE.test(id)) return null;
  const kind = ENGINE_KINDS.includes(raw.kind) ? raw.kind : 'llamacpp';
  const base = { id, kind, addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now(), ...(str(raw.note, 400) ? { note: str(raw.note, 400) } : {}) };
  // 图像引擎：script = 用的哪份 server.py（Studio 自带的那份，或插件自带的副本）；managed = 用的是插件自带的副本
  if (kind === 'qwen-image') return { ...base, script: str(raw.script, 1000), managed: raw.managed === true };
  if (kind === 'strata') {
    // channel：'source' = 以前从源码装的（E:\Strata，经 start-strata.bat 起）；'release' = 官方发行版（%LOCALAPPDATA%\Strata，经 strata launch 起）
    const release = raw.channel === 'release';
    return {
      ...base,
      channel: release ? 'release' : 'source',
      version: str(raw.version, 40) || (release ? 'unknown' : ''),
      dir: str(raw.dir, 1000),
      dataDir: str(raw.dataDir, 1000),
      ...(release ? {} : { startScript: str(raw.startScript, 1000) }),
      port: int(raw.port, 1, 65535, release ? 8082 : 8081),
      managed: raw.managed === true,
      ...(isObj(raw.parts) ? { parts: structuredClone(raw.parts) } : {}),
    };
  }
  if (kind === 'basalt') {
    const dir = str(raw.dir, 1000);
    const win = process.platform === 'win32';
    return {
      ...base,
      version: str(raw.version, 40) || 'unknown',
      dir,
      exe: str(raw.exe, 1000) || (dir ? path.join(dir, 'bin', win ? 'basalt.exe' : 'basalt') : ''),
      python: str(raw.python, 1000) || (dir ? path.join(dir, win ? '.venv\\Scripts\\python.exe' : '.venv/bin/python') : ''),
      port: int(raw.port, 1, 65535, 8083),
      managed: raw.managed === true,
    };
  }
  if (kind === 'command') return { ...base, dir: str(raw.dir, 1000) };
  const dir = str(raw.dir, 1000);
  // variant：同一种后端的哪个包（CUDA 13.5 / 12.4）；fellBack：插件装的时候前面没装上的几种（页面拼「CUDA 13.5 没装上」，note 是原因）
  const variant = str(raw.variant, 20);
  const fellBack = Array.isArray(raw.fellBack) ? raw.fellBack.filter(isObj).slice(0, 6).map((x) => ({
    backend: BACKENDS.includes(x.backend) ? x.backend : 'unknown',
    ...(str(x.variant, 20) ? { variant: str(x.variant, 20) } : {}),
    note: str(x.note, 200),
  })) : [];
  return {
    ...base,
    version: str(raw.version, 40) || 'unknown',
    backend: BACKENDS.includes(raw.backend) ? raw.backend : 'unknown',
    ...(variant ? { variant } : {}),
    dir,
    exe: str(raw.exe, 1000) || (dir ? path.join(dir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server') : ''),
    managed: raw.managed === true,
    ...(fellBack.length ? { fellBack } : {}),
  };
}

/**
 * 登记表。files = dataPaths(...)。
 * 返回的对象都是副本：改要经 upsert / patch，别直接改返回值。
 */
export function createRegistry(files, { onChange } = {}) {
  let models = [];
  let engines = [];
  let current = '';
  let strataCurrent = '';   // 新加 Strata 部署默认用哪一版（Strata 页「版本」里选中的那个）
  let basaltCurrent = '';   // 新加 Basalt 部署默认用哪一版（Basalt 页「版本」里选中的那个）
  let migrations = [];
  const listeners = new Set(onChange ? [onChange] : []);

  function load() {
    const m = readJson(files.models, null);
    models = (Array.isArray(m?.models) ? m.models : []).map(cleanModel).filter(Boolean);
    migrations = Array.isArray(m?.migrations) ? uniq(m.migrations.filter((x) => typeof x === 'string' && x).map((x) => x.slice(0, 40))) : [];
    const seen = new Set();
    models = models.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
    const e = readJson(files.engines, null);
    engines = (Array.isArray(e?.engines) ? e.engines : []).map(cleanEngine).filter(Boolean);
    current = typeof e?.current === 'string' ? e.current : '';
    strataCurrent = typeof e?.strataCurrent === 'string' ? e.strataCurrent : '';
    basaltCurrent = typeof e?.basaltCurrent === 'string' ? e.basaltCurrent : '';
    fixCurrent();
  }
  function fixCurrent() {
    if (!engines.some((x) => x.id === current && x.kind === 'llamacpp')) current = engines.find((x) => x.kind === 'llamacpp')?.id || '';
    if (!engines.some((x) => x.id === strataCurrent && x.kind === 'strata')) strataCurrent = (engines.find((x) => x.kind === 'strata' && x.channel === 'release') || engines.find((x) => x.kind === 'strata'))?.id || '';
    if (!engines.some((x) => x.id === basaltCurrent && x.kind === 'basalt')) basaltCurrent = engines.find((x) => x.kind === 'basalt')?.id || '';
  }
  const saveModels = () => writeJsonAtomic(files.models, { v: 2, migrations, models });
  const saveEngines = () => writeJsonAtomic(files.engines, { v: 1, engines, current, ...(strataCurrent ? { strataCurrent } : {}), ...(basaltCurrent ? { basaltCurrent } : {}) });
  const emit = (what) => { for (const fn of listeners) { try { fn(what); } catch {} } };
  const notFound = () => Object.assign(new Error('没有这个模型'), { status: 404 });
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

  load();

  // 存一条（存盘的样子）：别名查重、落盘、通知
  function store(rec, { silent } = {}) {
    const taken = new Set(models.filter((x) => x.id !== rec.id).flatMap((x) => [x.id, ...x.aliases]));
    rec.aliases = rec.aliases.filter((a) => !taken.has(a));
    if (taken.has(rec.id)) throw bad(`「${rec.id}」已经是别的模型的别名`, 409);
    const i = models.findIndex((x) => x.id === rec.id);
    if (i >= 0) models[i] = rec; else models.push(rec);
    saveModels();
    if (!silent) emit('models');
    return rec;
  }
  const findRec = (n) => models.find((x) => x.id === n) || models.find((x) => x.aliases.includes(n));

  const api = {
    reload() { load(); emit('reload'); },
    exists: () => !!readJson(files.models, null),
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    /** 全部模型，拍平成在用的那份部署。 */
    models: () => models.map((m) => flatten(m)),
    /** 存盘的样子（迁移、测试用）。 */
    records: () => models.map((m) => structuredClone(m)),
    /** 做过的迁移步（'local-image' 这类）。 */
    migrations: () => [...migrations],
    addMigration(name) { if (!migrations.includes(name)) { migrations.push(String(name).slice(0, 40)); saveModels(); } },
    model: (id) => { const m = models.find((x) => x.id === id); return m ? flatten(m) : null; },
    /** 拍平成指定的那份部署（没有这份回 null；不分部署的模型 dep 给空串照样回）。 */
    modelAt(id, dep) {
      const m = models.find((x) => x.id === id);
      if (!m) return null;
      if (!dep || !Array.isArray(m.deploys)) return flatten(m);
      return m.deploys.some((d) => d.id === dep) ? flatten(m, dep) : null;
    },
    /** 按 id 找，再按 aliases 找（路由收到的 model 字段走这个）；`<id>@<部署>` 点名一份部署。 */
    find(name) {
      const { id, dep } = splitRef(name);
      if (!id) return null;
      const m = findRec(id);
      if (!m) return null;
      if (dep) return Array.isArray(m.deploys) && m.deploys.some((d) => d.id === dep) ? flatten(m, dep) : null;
      return flatten(m);
    },
    upsertModel(raw, { silent } = {}) {
      const prev = models.find((x) => x.id === String(raw?.id || '').toLowerCase());
      const rec = cleanModel({ ...raw, addedAt: prev?.addedAt ?? raw?.addedAt, updatedAt: Date.now() });
      if (!rec) throw bad('模型记录不合法：id 只能用小写字母、数字、点、下划线、连字符');
      // 老的拍平记录写到已有的分部署模型上（下载完确认、本机文件登记这类）：只换那一份部署，别的部署留着
      if (prev && Array.isArray(prev.deploys) && Array.isArray(rec.deploys) && !Array.isArray(raw?.deploys)) {
        const d = rec.deploys[0];
        const tid = prev.deploys.some((x) => x.id === raw?.dep) ? raw.dep : prev.active;
        rec.deploys = prev.deploys.map((x) => (x.id === tid ? { ...d, id: tid } : structuredClone(x)));
        rec.active = prev.active;
        rec.meta = { ...structuredClone(prev.meta || {}), ...rec.meta };
      }
      return flatten(store(rec, { silent }));
    },
    /** 合并改动（launch / sampling / thinking / meta 这类对象按一层合并）。部署那层的字段改的是在用的那份。 */
    patchModel(id, patch) {
      return api.patchDeploy(id, '', patch);
    },
    /** 改指定的那份部署（dep 为空 = 在用的那份）；模型层的字段照样能一起改。 */
    patchDeploy(id, dep, patch) {
      const cur = models.find((x) => x.id === id);
      if (!cur) throw notFound();
      const view = flatten(cur, dep || undefined);
      const next = { ...view };
      for (const [k, v] of Object.entries(patch || {})) {
        if (k === 'id' || k === 'deploys' || k === 'dep') continue;
        next[k] = isObj(v) && isObj(view[k]) ? { ...view[k], ...v } : v;
      }
      return api.upsertModel(next);
    },
    /** 加一份部署（不改在用的那份；activate 为真才换过去）。回拍平成新部署的视图。 */
    addDeploy(id, dep, { activate = false } = {}) {
      const cur = models.find((x) => x.id === id);
      if (!cur) throw notFound();
      if (!Array.isArray(cur.deploys)) throw bad('这个模型不分部署');
      const d = cleanDeploy(dep);
      if (!d) throw bad('部署记录不合法');
      let did = d.id; let n = 2;
      while (cur.deploys.some((x) => x.id === did)) did = `${d.id}-${n++}`.slice(0, 32);
      d.id = did;
      const next = structuredClone(cur);
      next.deploys.push(d);
      if (activate && !d.trial) next.active = d.id;
      next.updatedAt = Date.now();
      store(next);
      return flatten(next, d.id);
    },
    /** 移掉一份部署（在用的那份、唯一的那份不能移）。回拍平的模型。 */
    removeDeploy(id, dep) {
      const cur = models.find((x) => x.id === id);
      if (!cur) throw notFound();
      if (!Array.isArray(cur.deploys) || !cur.deploys.some((d) => d.id === dep)) throw bad('没有这份部署', 404);
      if (cur.active === dep) throw bad('在用的那份不能移除：先改用别的');
      const next = structuredClone(cur);
      next.deploys = next.deploys.filter((d) => d.id !== dep);
      next.updatedAt = Date.now();
      store(next);
      return flatten(next);
    },
    /** 换在用的那份部署。回拍平的模型（新的那份）。 */
    setActive(id, dep) {
      const cur = models.find((x) => x.id === id);
      if (!cur) throw notFound();
      const d = Array.isArray(cur.deploys) && cur.deploys.find((x) => x.id === dep);
      if (!d) throw bad('没有这份部署', 404);
      const next = structuredClone(cur);
      next.active = dep;
      for (const x of next.deploys) if (x.id === dep) delete x.trial;
      next.updatedAt = Date.now();
      store(next);
      return flatten(next);
    },
    removeModel(id) {
      const i = models.findIndex((x) => x.id === id);
      if (i < 0) return null;
      const [gone] = models.splice(i, 1);
      saveModels();
      emit('models');
      return flatten(gone);
    },
    saveAll(list) { models = list.map(cleanModel).filter(Boolean); saveModels(); emit('models'); },

    engines: () => engines.map((e) => structuredClone(e)),
    engine: (id) => { const e = engines.find((x) => x.id === id); return e ? structuredClone(e) : null; },
    currentEngine: () => current,
    /** 新加的 Strata 部署默认用哪一版。 */
    strataCurrent: () => strataCurrent,
    selectStrata(id) {
      const e = engines.find((x) => x.id === id);
      if (!e || e.kind !== 'strata') throw bad('没有这个 Strata', 404);
      strataCurrent = id;
      saveEngines();
      emit('engines');
    },
    /** 新加的 Basalt 部署默认用哪一版。 */
    basaltCurrent: () => basaltCurrent,
    selectBasalt(id) {
      const e = engines.find((x) => x.id === id);
      if (!e || e.kind !== 'basalt') throw bad('没有这个 Basalt', 404);
      basaltCurrent = id;
      saveEngines();
      emit('engines');
    },
    upsertEngine(raw) {
      const rec = cleanEngine(raw);
      if (!rec) throw Object.assign(new Error('引擎记录不合法'), { status: 400 });
      const i = engines.findIndex((x) => x.id === rec.id);
      if (i >= 0) engines[i] = { ...rec, addedAt: engines[i].addedAt }; else engines.push(rec);
      // 新装的官方发行版：新加的 Strata / Basalt 部署默认用它
      if (i < 0 && rec.kind === 'strata' && rec.channel === 'release') strataCurrent = rec.id;
      if (i < 0 && rec.kind === 'basalt' && rec.managed) basaltCurrent = rec.id;
      fixCurrent();
      saveEngines();
      emit('engines');
      return structuredClone(rec);
    },
    removeEngine(id) {
      const i = engines.findIndex((x) => x.id === id);
      if (i < 0) return null;
      const [gone] = engines.splice(i, 1);
      fixCurrent();
      saveEngines();
      emit('engines');
      return gone;
    },
    selectEngine(id) {
      const e = engines.find((x) => x.id === id);
      if (!e || e.kind !== 'llamacpp') throw Object.assign(new Error('没有这个 llama.cpp 引擎'), { status: 404 });
      current = id;
      saveEngines();
      emit('engines');
    },
    /** 模型实际用哪台引擎：记录里写的那台还在就用它；llama.cpp 记录里的不在了退到「默认」那台。 */
    engineFor(model) {
      if (!model || model.kind === 'external') return null;
      const e = engines.find((x) => x.id === model.engine);
      if (e) return structuredClone(e);
      if (model.kind === 'llamacpp') { const c = engines.find((x) => x.id === current); return c ? structuredClone(c) : null; }
      if (model.kind === 'basalt') { const c = engines.find((x) => x.id === basaltCurrent); return c ? structuredClone(c) : null; }
      if (model.kind === 'command') return { id: 'command', kind: 'command', dir: '' };
      // 图像模型：登记了图像引擎就用它（记着用哪份 server.py）；没登记也能跑——引擎模块自己找 server.py
      if (model.kind === 'image') { const q = engines.find((x) => x.kind === 'qwen-image'); return q ? structuredClone(q) : { id: 'qwen-image', kind: 'qwen-image', script: '', managed: false }; }
      return null;
    },
    saveEnginesAll(list, cur) { engines = list.map(cleanEngine).filter(Boolean); current = cur || current; fixCurrent(); saveEngines(); emit('engines'); },
  };
  return api;
}
