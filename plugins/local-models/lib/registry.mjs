// 登记表：models.json（ModelRecord）与 engines.json（EngineRecord），形状见契约 4.1 / 4.2。
// 第二轮（12-04）：多一种 kind 'image'（Qwen Image 2.1，只给 Media Studio 用，见第二轮契约 3.1）与引擎 kind 'qwen-image'；
// models.json 多一个 migrations:[]（做过的迁移步，如 'local-image'；用户之后移除了模型也不会再加回来）。
// 读进来先过 cleanModel / cleanEngine：缺的字段补默认、类型不对的丢掉，坏一条不影响别的。
// 改动一律经这里（upsert / patch / remove），落盘是原子写；onChange 通知调度、发布与页面。

import path from 'node:path';
import { readJson, writeJsonAtomic } from './store.mjs';

export const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ENGINE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const KINDS = ['llamacpp', 'strata', 'external', 'command', 'image'];
export const AGENTS = ['claude', 'dimensio', 'codex', 'agy'];   // agy = Antigravity（bridge 9.73 起能接外接模型）
export const EFFORT_IDS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const TEMPLATES = ['qwen38', 'qwen4', 'enable_thinking', 'reasoning_effort', 'none'];
export const LLAMA_KV = ['q8_0', 'q8q4', 'q4_0', 'f16'];
export const STRATA_KV = ['int8', 'k8v4', 'q4_0'];
export const SPEC = ['off', 'mtp', 'dflash'];
export const BACKENDS = ['cuda', 'vulkan', 'cpu', 'metal', 'rocm', 'unknown'];
export const ENGINE_KINDS = ['llamacpp', 'strata', 'command', 'qwen-image'];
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

function cleanLaunch(kind, l, files) {
  const r = isObj(l) ? l : {};
  if (kind === 'strata') {
    return {
      ctx: int(r.ctx, 4096, 1_048_576, 131_072),
      kv: STRATA_KV.includes(r.kv) ? r.kv : 'int8',
      vision: bool(r.vision, false),
      stream: bool(r.stream, true),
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

export function cleanModel(raw) {
  if (!isObj(raw)) return null;
  const id = str(raw.id, 64).toLowerCase();
  if (!MODEL_ID_RE.test(id)) return null;
  const kind = KINDS.includes(raw.kind) ? raw.kind : 'llamacpp';
  const f = isObj(raw.files) ? raw.files : {};
  const files = {};
  for (const k of ['model', 'mmproj', 'draft', 'dflash']) { const v = absOrEmpty(f[k]); if (v) files[k] = v; }
  const rec = {
    id,
    label: str(raw.label, 80) || id,
    kind,
    ...(kind !== 'external' ? { engine: str(raw.engine, 64) } : {}),
    files,
  };
  if (kind === 'image') return cleanImageModel(raw, rec);
  if (kind === 'strata') {
    const s = isObj(raw.strata) ? raw.strata : {};
    const list = (a, max = 40) => (Array.isArray(a) ? a.map((x) => str(x, 400)).filter(Boolean).slice(0, max) : []);
    rec.strata = {
      variant: str(s.variant, 40),
      env: str(s.env, 40),
      configs: list(s.configs),
      names: list(s.names),
      required: list(s.required),
      mmproj: str(s.mmproj, 400),
    };
  }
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
  rec.sampling = cleanSampling(raw.sampling);
  rec.thinking = cleanThinking(raw.thinking);
  rec.maxOut = int(raw.maxOut, 256, 1_048_576, 32_768);
  rec.agents = Array.isArray(raw.agents) ? AGENTS.filter((a) => raw.agents.includes(a)) : [];
  rec.aliases = Array.isArray(raw.aliases) ? uniq(raw.aliases.map((a) => str(a, 64).toLowerCase()).filter((a) => MODEL_ID_RE.test(a) && a !== id)).slice(0, 8) : [];
  rec.userTuned = raw.userTuned === true;
  // 待确认：后台下载完、用户还没点「保存」（C2 的 downloads/finish 落记录时写 pending:true，保存时去掉）。不发布、路由不放行
  if (raw.pending === true) rec.pending = true;
  rec.meta = isObj(raw.meta) ? structuredClone(raw.meta) : {};
  const now = Date.now();
  rec.addedAt = Number.isFinite(raw.addedAt) ? raw.addedAt : now;
  rec.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : now;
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
    return {
      ...base,
      dir: str(raw.dir, 1000),
      dataDir: str(raw.dataDir, 1000),
      startScript: str(raw.startScript, 1000),
      port: int(raw.port, 1, 65535, 8081),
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
    fixCurrent();
  }
  function fixCurrent() {
    if (!engines.some((x) => x.id === current && x.kind === 'llamacpp')) current = engines.find((x) => x.kind === 'llamacpp')?.id || '';
  }
  const saveModels = () => writeJsonAtomic(files.models, { v: 1, migrations, models });
  const saveEngines = () => writeJsonAtomic(files.engines, { v: 1, engines, current });
  const emit = (what) => { for (const fn of listeners) { try { fn(what); } catch {} } };

  load();

  const api = {
    reload() { load(); emit('reload'); },
    exists: () => !!readJson(files.models, null),
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    models: () => models.map((m) => structuredClone(m)),
    /** 做过的迁移步（'local-image' 这类）。 */
    migrations: () => [...migrations],
    addMigration(name) { if (!migrations.includes(name)) { migrations.push(String(name).slice(0, 40)); saveModels(); } },
    model: (id) => { const m = models.find((x) => x.id === id); return m ? structuredClone(m) : null; },
    /** 按 id 找，再按 aliases 找（路由收到的 model 字段走这个）。 */
    find(name) {
      const n = String(name || '').trim().toLowerCase();
      if (!n) return null;
      const m = models.find((x) => x.id === n) || models.find((x) => x.aliases.includes(n));
      return m ? structuredClone(m) : null;
    },
    upsertModel(raw, { silent } = {}) {
      const prev = models.find((x) => x.id === String(raw?.id || '').toLowerCase());
      const rec = cleanModel({ ...raw, addedAt: prev?.addedAt ?? raw?.addedAt, updatedAt: Date.now() });
      if (!rec) throw Object.assign(new Error('模型记录不合法：id 只能用小写字母、数字、点、下划线、连字符'), { status: 400 });
      // 别名不能和别的模型的 id / 别名撞
      const taken = new Set(models.filter((x) => x.id !== rec.id).flatMap((x) => [x.id, ...x.aliases]));
      rec.aliases = rec.aliases.filter((a) => !taken.has(a));
      if (taken.has(rec.id)) throw Object.assign(new Error(`「${rec.id}」已经是别的模型的别名`), { status: 409 });
      const i = models.findIndex((x) => x.id === rec.id);
      if (i >= 0) models[i] = rec; else models.push(rec);
      saveModels();
      if (!silent) emit('models');
      return structuredClone(rec);
    },
    /** 合并改动（launch / sampling / thinking / meta 这类对象按一层合并）。 */
    patchModel(id, patch) {
      const cur = models.find((x) => x.id === id);
      if (!cur) throw Object.assign(new Error('没有这个模型'), { status: 404 });
      const next = { ...cur };
      for (const [k, v] of Object.entries(patch || {})) {
        if (k === 'id') continue;
        next[k] = isObj(v) && isObj(cur[k]) ? { ...cur[k], ...v } : v;
      }
      return api.upsertModel(next);
    },
    removeModel(id) {
      const i = models.findIndex((x) => x.id === id);
      if (i < 0) return null;
      const [gone] = models.splice(i, 1);
      saveModels();
      emit('models');
      return gone;
    },
    saveAll(list) { models = list.map(cleanModel).filter(Boolean); saveModels(); emit('models'); },

    engines: () => engines.map((e) => structuredClone(e)),
    engine: (id) => { const e = engines.find((x) => x.id === id); return e ? structuredClone(e) : null; },
    currentEngine: () => current,
    upsertEngine(raw) {
      const rec = cleanEngine(raw);
      if (!rec) throw Object.assign(new Error('引擎记录不合法'), { status: 400 });
      const i = engines.findIndex((x) => x.id === rec.id);
      if (i >= 0) engines[i] = { ...rec, addedAt: engines[i].addedAt }; else engines.push(rec);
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
      if (model.kind === 'command') return { id: 'command', kind: 'command', dir: '' };
      // 图像模型：登记了图像引擎就用它（记着用哪份 server.py）；没登记也能跑——引擎模块自己找 server.py
      if (model.kind === 'image') { const q = engines.find((x) => x.kind === 'qwen-image'); return q ? structuredClone(q) : { id: 'qwen-image', kind: 'qwen-image', script: '', managed: false }; }
      return null;
    },
    saveEnginesAll(list, cur) { engines = list.map(cleanEngine).filter(Boolean); current = cur || current; fixCurrent(); saveEngines(); emit('engines'); },
  };
  return api;
}
