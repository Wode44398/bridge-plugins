// 已在跑的服务（Ollama、LM Studio、局域网另一台机器）：不起进程，只登记地址。不占显卡槽，能连上就算可用。
// 模型记录的 external：{ baseUrl（带 /v1）, apiKey?, remote（对方的型号名）}。

export function requiredFiles() { return []; }
export function missingFiles(model) { return model.external?.baseUrl ? [] : ['（没有填地址）']; }

const authHeaders = (key) => (key ? { authorization: `Bearer ${key}` } : {});

/** 探一下：/models 回 200 = 能用。baseUrl 是带 /v1 的根。 */
export async function ready(baseUrl, { apiKey, timeoutMs = 3000 } = {}) {
  try {
    const r = await fetch(`${String(baseUrl).replace(/\/+$/, '')}/models`, { headers: authHeaders(apiKey), signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? 'ready' : 'down';
  } catch { return 'down'; }
}

/**
 * 认引擎（第二轮契约 3.8）：/v1/models 的 owned_by 是 vllm / sglang，或条目带 max_model_len → vLLM / SGLang；
 * Ollama 报 owned_by 'library'（或端口 11434），LM Studio 报 'organization_owner'（或端口 1234）。认不出回 ''。
 */
export function detectEngine(list, baseUrl = '') {
  const owners = list.map((m) => String(m?.owned_by || '').toLowerCase());
  if (owners.includes('sglang')) return 'sglang';
  if (owners.includes('vllm')) return 'vllm';
  if (list.some((m) => Number.isFinite(Number(m?.max_model_len)) && m.max_model_len !== null)) return 'vllm';
  let port = '';
  try { port = new URL(baseUrl).port; } catch {}
  if (owners.includes('library') || owners.includes('ollama') || port === '11434') return 'ollama';
  if (owners.includes('organization_owner') || port === '1234') return 'lmstudio';
  return '';
}

/** 思考写法按型号名猜（详情里可改）：Qwen4 → qwen4；Qwen3.8 / 3.6 / Flash-Next → qwen38；Qwen3 / QwQ / GLM-4.5–4.9 / DeepSeek-R1 → enable_thinking；gpt-oss → reasoning_effort；其余 none。 */
export function guessTemplate(name) {
  const n = String(name || '').toLowerCase();
  if (/qwen-?4(?![\d])/.test(n)) return 'qwen4';
  if (/qwen3\.8|qwen3\.6|flash-next/.test(n)) return 'qwen38';
  if (/qwen3|qwq|glm-4\.[5-9]|deepseek-r1/.test(n)) return 'enable_thinking';
  if (/gpt-oss/.test(n)) return 'reasoning_effort';
  return 'none';
}

/** 探一个地址，列出它报的模型：{ ok, baseUrl, engine, models:[{ remote, label, contextWindow?, template }] } 或 { ok:false, note }。 */
export async function probe(url, key) {
  let base = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) return { ok: false, note: '地址要以 http:// 或 https:// 开头' };
  const tries = /\/v1$/.test(base) ? [base] : [base + '/v1', base];
  let last = '';
  for (const b of tries) {
    try {
      const r = await fetch(`${b}/models`, { headers: authHeaders(key), signal: AbortSignal.timeout(5000) });
      if (r.status === 401 || r.status === 403) return { ok: false, note: '对方要 Key，或 Key 不对' };
      if (!r.ok) { last = `对方回了 ${r.status}`; continue; }
      const j = await r.json().catch(() => null);
      const list = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
      const engine = detectEngine(list, b);
      const models = [];
      for (const m of list) {
        const remote = String(m?.id || m?.name || m?.model || '');
        if (!remote) continue;
        const ctx = Number(m?.max_model_len);
        // label：去掉路径前缀（vLLM 常把本机目录当型号名报：/models/Qwen3-8B）
        const label = remote.replace(/\\/g, '/').split('/').filter(Boolean).pop() || remote;
        models.push({ remote, label, ...(Number.isFinite(ctx) && ctx > 0 ? { contextWindow: Math.round(ctx) } : {}), template: guessTemplate(remote) });
      }
      return { ok: true, baseUrl: b, engine, models };
    } catch (e) { last = e?.name === 'TimeoutError' ? '5 秒没有回应' : '连不上'; }
  }
  return { ok: false, note: last || '连不上' };
}

export async function start() { throw new Error('已在跑的服务不由插件启动'); }
export async function stop() {}
export async function running() { return []; }
export function isAlive() { return true; }
export function fileList() { return []; }
