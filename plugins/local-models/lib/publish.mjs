// 发布给 agent（契约第 1 节）：登记表 → ctx.models.provide 的 spec。插件只登记一个服务「本机模型」，每个模型自己带 agents。
// 缺文件、正在下载、引擎不在（已在跑的服务连不上）的模型不发布；一个都没有就撤掉服务。
// 规格必须写全（contextWindow / maxOutput / vision / thinking / efforts / effortDefault）：qwen3.8-27b 这类 id 会被共用型号表
// 认成百炼上的 Qwen3.8（思考参数放顶层、上下文 1M、能看视频），不写全就按错的来。
// 加载 / 卸载 / 改参数 / 改去向后 sync()：内容没变不重复登记（每次登记两边都会刷新一遍）。
// 第二轮：图像模型不进「本机模型」这个服务，另登记一个「本机模型 · 图像」（buildImageSpec）：agents 为空（不给任何聊天 agent），
// takeover: { studio:'local' } 接管 Media Studio 的本机图像模型（local 方言）；只在有图像模型、文件齐、bridge 认 studio 接管键时发。

const EFFORT_NAME = { off: '关', none: '关', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

/** 一个档位在这个模板下写进请求体的值（与 lib/thinking.mjs 同一张表；路由收到后还会再按模板改写一遍）。 */
export function effortValue(template, id) {
  const off = ['off', 'none'].includes(id);   // minimal 按 low（少想一点）
  if (template === 'qwen38') {
    if (off) return { chat_template_kwargs: { enable_thinking: false } };
    return { chat_template_kwargs: { reasoning_effort: id === 'low' || id === 'minimal' ? 'low' : id === 'medium' ? 'medium' : 'xhigh' } };
  }
  if (template === 'qwen4') {   // 模板只认 xhigh / high / low / off
    if (off) return { chat_template_kwargs: { enable_thinking: false } };
    return { chat_template_kwargs: { reasoning_effort: id === 'low' || id === 'minimal' ? 'low' : id === 'xhigh' || id === 'max' ? 'xhigh' : 'high' } };
  }
  if (template === 'enable_thinking') return { chat_template_kwargs: { enable_thinking: !off } };
  if (template === 'reasoning_effort') return { reasoning_effort: off || id === 'low' || id === 'minimal' ? 'low' : id === 'medium' ? 'medium' : 'high' };
  return {};
}

// 第三轮（0.3.0）：名字按模型起，菜单里另带在用那份部署的引擎——「Qwen4 35B-A3B · Strata / Basalt」；换了部署名字跟着换，id 不变。
const ENGINE_SHORT = { llamacpp: 'llama.cpp', strata: 'Strata', basalt: 'Basalt' };
export const menuLabel = (rec) => (ENGINE_SHORT[rec?.kind] ? `${rec.label} · ${ENGINE_SHORT[rec.kind]}` : rec?.label || '');
function visionFile(rec) {
  if (rec.kind === 'external') return true;
  if (rec.kind === 'basalt') return rec.basalt?.hasVision !== false;
  if (rec.kind === 'strata') {
    if (rec.strata?.family || rec.strata?.model) return (rec.strata.files || []).some((f) => /识图|mmproj|vision/i.test(`${f.role} ${f.path}`));
    return !!rec.strata?.mmproj;
  }
  return !!rec.files?.mmproj;
}

/** 一条记录（拍平成在用的那份部署）→ 发布的模型规格。 */
export function modelSpec(rec, { loaded } = {}) {
  const t = rec.thinking || { template: 'none', efforts: [], def: '' };
  const ctx = rec.launch?.ctx || rec.meta?.ctxTrain || 32768;
  const hasVisionFile = visionFile(rec);
  const spec = {
    id: rec.id,
    label: menuLabel(rec),
    agents: [...(rec.agents || [])],
    contextWindow: ctx,
    maxOutput: Math.min(rec.maxOut || 32768, ctx),
    vision: !!(rec.launch?.vision && hasVisionFile),
    video: false,   // 显式写死：共用型号表会把 qwen3.8-27b 认成能看视频，dimensio 照发 video_url 给 llama.cpp 整个请求 400
    audio: false,
    cacheTtl: 0,
    local: rec.kind !== 'external',
    loaded: rec.kind === 'external' ? true : !!loaded,
    ...(rec.aliases?.length ? { aliases: [...rec.aliases] } : {}),
  };
  if (t.template === 'none' || !t.efforts?.length) {
    spec.thinking = 'none';
    spec.efforts = [];
  } else {
    spec.thinking = 'effort';
    spec.efforts = t.efforts.map((id) => ({ id, name: EFFORT_NAME[id] || id, value: effortValue(t.template, id) }));
    spec.effortDefault = t.efforts.includes(t.def) ? t.def : t.efforts[0];
  }
  return spec;
}

/**
 * 整个服务的 spec；没有能发布的模型回 null。
 *   models       登记表（registry.models()）
 *   usable(rec)  这个模型能不能发布（不缺文件、不在下载、引擎在）
 *   loadedId     此刻已加载的模型 id
 *   routerUrl    http://127.0.0.1:<端口>/v1
 *   key          路由 Key
 *   members      运行方式里的「成员也能用」
 */
export function buildSpec({ models, usable, loadedId, routerUrl, key, members }) {
  if (!routerUrl) return null;
  const list = (models || []).filter((m) => { try { return m.kind !== 'image' && usable(m); } catch { return false; } }).map((m) => modelSpec(m, { loaded: m.id === loadedId }));
  if (!list.length) return null;
  const withAgents = list.filter((m) => m.agents.length);
  const def = list.find((m) => m.loaded && m.agents.length) || withAgents[0] || list[0];
  return {
    id: 'default',
    name: '本机模型',
    protocol: 'openai',
    baseUrl: routerUrl,
    apiKey: key,
    authStyle: 'bearer',
    agents: ['claude', 'dimensio', 'codex', 'agy'],
    members: !!members,
    defaultModel: def.id,
    timeoutSec: 1800,
    retries: 2,
    logo: '',
    takeover: { dimensio: 'local' },
    compat: { promptCaching: false, stripBetas: true, slimBody: true, replayReasoning: true },
    models: list,
  };
}

/**
 * 图像服务的 spec；没有能发布的图像模型、或这台 bridge 不认 studio 接管键（canTakeover 为假）回 null。
 *   imageUrl(id)  http://127.0.0.1:<路由端口>/image/<模型 id>（路由没起来回 ''）
 */
export function buildImageSpec({ models, usable, loadedId, imageUrl, key, canTakeover }) {
  if (!canTakeover) return null;
  const rec = (models || []).find((m) => { try { return m.kind === 'image' && usable(m); } catch { return false; } });
  const baseUrl = rec ? imageUrl(rec.id) : '';
  if (!rec || !baseUrl) return null;
  return {
    id: 'image',
    name: '本机模型 · 图像',
    protocol: 'openai',
    baseUrl,
    apiKey: key,
    authStyle: 'bearer',
    agents: [],
    takeover: { studio: 'local' },
    models: [{ id: rec.id, label: rec.label, local: true, loaded: rec.id === loadedId }],
  };
}

/** 登记 / 更新 / 撤掉。ctx.models.provide 不在（老 bridge）时什么也不做。 */
export function createPublisher(ctx, getSpec, { warn } = {}) {
  let svc = null;
  let last = '';
  return {
    sync() {
      let spec = null;
      try { spec = getSpec(); } catch (e) { warn?.('算发布内容出错：' + (e?.message || e)); return; }
      if (!spec) {
        if (svc) { try { svc.dispose(); } catch {} svc = null; last = ''; }
        return;
      }
      const text = JSON.stringify(spec);
      if (text === last && svc) return;
      try {
        if (svc) { const { id: _id, ...patch } = spec; svc.update(patch); }
        else if (ctx.models?.provide) svc = ctx.models.provide(spec);
        last = text;
      } catch (e) {
        warn?.('发布模型服务出错：' + (e?.message || e));
        try { svc?.dispose(); } catch {}
        svc = null; last = '';
      }
    },
    dispose() { if (svc) { try { svc.dispose(); } catch {} svc = null; last = ''; } },
    get active() { return !!svc; },
    get lastSpec() { return last ? JSON.parse(last) : null; },
  };
}
