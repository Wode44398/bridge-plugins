// 请求体改写：把各家 agent 发来的思考档位、采样参数、并行工具调用、型号名，改成这台引擎、这个模板认的写法（契约 2.4）。
//
// 档位来源（优先级从高到低）：chat_template_kwargs 里已有的 → 顶层 reasoning_effort → reasoning.effort → 模型默认档。
// 写法按模型登记的 thinking.template：
//   qwen38            Qwen3.8 系（llama.cpp 与 Strata 都是）：只认 chat_template_kwargs；off / none → enable_thinking:false，
//                     minimal / low → 'low'（minimal 是「少想一点」不是「不想」，和以前 dimensio 一致），medium → 'medium'，high / xhigh / max → 'xhigh'（模板只认 low / medium / xhigh，发别的会被整个拒掉）。
//                     顶层的 enable_thinking / reasoning_effort / reasoning 删掉，百炼专属的 enable_search / search_options 删掉；
//                     照 dimensio 的 openQwenKwargs：顶层带来的同名键挪进 chat_template_kwargs（已在里面的优先），
//                     并补 preserve_thinking:true（开源 Qwen3.8 模板默认就是它；显式写上，别的客户端关掉也会被照顾到）。
//   qwen4             Qwen4 系：同样只认 chat_template_kwargs，但模板只收 xhigh / high / low / off（默认 high），
//                     别的值（包括 medium）整个请求被拒；enable_thinking:false 与非 off 的档位同时出现也会被拒。
//                     off / none → enable_thinking:false（删 reasoning_effort）；minimal / low → 'low'；medium / high → 'high'；xhigh / max → 'xhigh'。
//                     关思考时请求里没写的采样按官方「不思考」那组补（温度 0.7、top_p 0.8、top_k 20、min_p 0、presence_penalty 1.5）。
//   enable_thinking   只有开关的模板：off → false，其余 true。
//   reasoning_effort  gpt-oss 这类认顶层字段的：off / low → 'low'，medium → 'medium'，high 以上 → 'high'。
//   none              去掉所有思考字段。
// 采样：请求里没有的按模型登记的补；Strata 一定补温度（不带就是贪心解码，Qwen 会逐字循环）。
// 并行工具调用：llama.cpp 带工具且没写时补 true（llama-server 默认 false，一轮只出一个调用）；Strata 一律删掉。
// model：老版 Strata 换成变体的服务名（strata.names[0]；新版不管名字，什么名字都照样答）；已在跑的服务换成对方的型号名；其余原样。
// 新版 Strata 另把档位写到顶层 reasoning_effort（它两处都认），流式补 stream_options.include_usage。

const OFFS = new Set(['off', 'none', 'disabled', 'false']);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 从请求体里读出档位（统一成 off / low / medium / high / xhigh / max 之一；读不到回 ''）。 */
export function levelOf(body) {
  const k = isObj(body?.chat_template_kwargs) ? body.chat_template_kwargs : {};
  const norm = (v) => {
    const s = String(v ?? '').trim().toLowerCase();
    if (!s) return '';
    if (OFFS.has(s)) return 'off';
    if (s === 'minimal') return 'low';
    if (['low', 'medium', 'high', 'xhigh', 'max'].includes(s)) return s;
    return '';
  };
  if (k.enable_thinking === false) return 'off';
  const fromKw = norm(k.reasoning_effort);
  if (fromKw) return fromKw;
  if (body?.enable_thinking === false) return 'off';
  const top = norm(body?.reasoning_effort);
  if (top) return top;
  const r = isObj(body?.reasoning) ? norm(body.reasoning.effort) : '';
  if (r) return r;
  if (isObj(body?.thinking) && body.thinking.type === 'disabled') return 'off';
  return '';
}

function qwenEffort(level) {
  if (level === 'off') return null;
  if (level === 'low') return 'low';
  if (level === 'medium') return 'medium';
  return 'xhigh';
}

function qwen4Effort(level) {
  if (level === 'off') return null;
  if (level === 'low') return 'low';
  if (level === 'xhigh' || level === 'max') return 'xhigh';
  return 'high';
}

// Qwen4 官方给「不思考」的采样（思考时用模型登记的那组：1.0 / 0.95 / 20 / 0）
export const QWEN4_OFF_SAMPLING = Object.freeze({ temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5 });

/** 档位改写（不动采样等别的字段）。返回新对象。 */
export function applyThinking(body, model) {
  const out = { ...body };
  const t = model?.thinking || { template: 'none' };
  const template = t.template || 'none';
  let level = levelOf(body);
  const hadKw = isObj(body.chat_template_kwargs);
  const kw = hadKw ? { ...body.chat_template_kwargs } : {};
  if (!level) {
    // 只写了 enable_thinking:true 没写档：按模型默认档，默认档是关就退到 medium
    if (kw.enable_thinking === true || body.enable_thinking === true) level = t.def && !OFFS.has(t.def) ? normDef(t.def) : 'medium';
    else level = normDef(t.def) || '';
  }
  const dropTop = () => { delete out.reasoning_effort; delete out.reasoning; delete out.enable_thinking; delete out.thinking; };

  if (template === 'qwen38' || template === 'qwen4') {
    // openQwenKwargs：顶层的同名键挪进 kwargs（kwargs 里已有的优先；enable_thinking / reasoning_effort 已经折算进 level），
    // 百炼专属字段删掉
    if ('preserve_thinking' in body && !('preserve_thinking' in kw)) kw.preserve_thinking = body.preserve_thinking;
    delete out.enable_search; delete out.search_options; delete out.preserve_thinking;
    dropTop();
    const eff = level ? (template === 'qwen4' ? qwen4Effort(level) : qwenEffort(level)) : null;
    if (level === 'off') { kw.enable_thinking = false; delete kw.reasoning_effort; }
    else if (eff) { kw.reasoning_effort = eff; if (kw.enable_thinking === false) delete kw.enable_thinking; }
    if (!('preserve_thinking' in kw)) kw.preserve_thinking = true;
    out.chat_template_kwargs = kw;
    return out;
  }
  if (template === 'enable_thinking') {
    dropTop();
    delete kw.reasoning_effort;
    if (level) kw.enable_thinking = level !== 'off';
    if (Object.keys(kw).length) out.chat_template_kwargs = kw; else delete out.chat_template_kwargs;
    return out;
  }
  if (template === 'reasoning_effort') {
    dropTop();
    delete kw.reasoning_effort; delete kw.enable_thinking;
    if (level) out.reasoning_effort = level === 'off' || level === 'low' ? 'low' : level === 'medium' ? 'medium' : 'high';
    if (Object.keys(kw).length) out.chat_template_kwargs = kw; else delete out.chat_template_kwargs;
    return out;
  }
  // none：去掉所有思考字段
  dropTop();
  delete kw.reasoning_effort; delete kw.enable_thinking; delete kw.preserve_thinking;
  if (Object.keys(kw).length) out.chat_template_kwargs = kw; else delete out.chat_template_kwargs;
  return out;
}

function normDef(d) {
  const s = String(d || '').toLowerCase();
  if (!s) return '';
  if (OFFS.has(s)) return 'off';
  if (s === 'minimal') return 'low';
  return ['low', 'medium', 'high', 'xhigh', 'max'].includes(s) ? s : '';
}

/** 完整改写：档位 + 采样 + 并行工具调用 + 型号名。 */
export function rewriteBody(body, model) {
  let out = applyThinking(body || {}, model);
  const kind = model?.kind;
  const s = model?.sampling || {};
  if (model?.thinking?.template === 'qwen4' && out.chat_template_kwargs?.enable_thinking === false) {
    for (const [k, v] of Object.entries(QWEN4_OFF_SAMPLING)) if (out[k] == null) out[k] = v;
  }
  for (const k of ['temperature', 'top_p', 'top_k', 'min_p']) {
    if (out[k] == null && s[k] != null) out[k] = s[k];
  }
  if (kind === 'strata') {
    if (out.temperature == null) out.temperature = 1.0;
    delete out.parallel_tool_calls;
    if (model.strata?.family || model.strata?.model) {
      // 新版（发行版）：顶层的 reasoning_effort 它认（none / low / medium / high / xhigh），kwargs 里的照留；
      // 流式要它在最后一块带 usage（不然请求记录里没有 token 数和速度）
      const kw = out.chat_template_kwargs || {};
      if (kw.enable_thinking === false) out.reasoning_effort = 'none';
      else if (kw.reasoning_effort) out.reasoning_effort = kw.reasoning_effort;
      if (out.stream === true && !(out.stream_options && typeof out.stream_options === 'object')) out.stream_options = { include_usage: true };
    } else {
      const name = model.strata?.names?.[0];
      if (name) out.model = name;
    }
  } else if (kind === 'basalt') {
    if (out.temperature == null) out.temperature = 1.0;
    const kw = isObj(out.chat_template_kwargs) ? { ...out.chat_template_kwargs } : {};
    // Basalt 的 serve/frontend.py 认 chat_template_kwargs.preserve_reasoning（不认 preserve_thinking），同时认顶层 reasoning_effort
    if ('preserve_thinking' in kw && !('preserve_reasoning' in kw)) kw.preserve_reasoning = !!kw.preserve_thinking;
    if (kw.enable_thinking === false) out.reasoning_effort = 'none';
    else if (kw.reasoning_effort) out.reasoning_effort = kw.reasoning_effort;
    if (Object.keys(kw).length) out.chat_template_kwargs = kw;
    if (out.stream === true && !(out.stream_options && typeof out.stream_options === 'object')) out.stream_options = { include_usage: true };
  } else if (kind === 'llamacpp') {
    if (Array.isArray(out.tools) && out.tools.length && out.parallel_tool_calls === undefined) out.parallel_tool_calls = true;
  } else if (kind === 'external') {
    if (model.external?.remote) out.model = model.external.remote;
  }
  return out;
}
