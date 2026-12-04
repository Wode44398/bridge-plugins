// 自动验收：经插件自己的路由（和 agent 走同一条路）跑一小套固定题，挡住「没跑对」——模板抄错、思考开关不灵、
// 上下文被静默截断、采样不对导致复读（方案 11.9 第 5 条）。
//   tool      调一次工具：给 get_weather，要求它调用
//   think-off 思考关：off 档不该出思考内容
//   think-on  思考开：要有思考内容、答案对
//   needle    长文找暗号：默认约 16k token 的填充文本，中间藏一个暗号（上下文不够就按上下文的六成缩）
//   writing   一段中文：非空、是中文、没有复读
// 每题 { id, title, pass, note, ms }；可中止（signal）、逐题回调（onStep）。全过 pass=true，否则模型照样能用、页面标黄。
import { request } from './sources.mjs';

export const TESTS = [
  { id: 'tool', title: '调用工具' },
  { id: 'think-off', title: '关掉思考' },
  { id: 'think-on', title: '打开思考' },
  { id: 'needle', title: '长文找暗号' },
  { id: 'writing', title: '中文写作' },
];

async function chat(routerUrl, key, body, { signal, timeoutMs = 300000 } = {}) {
  const url = `${routerUrl.replace(/\/+$/, '')}/chat/completions`;
  const ac = new AbortController();
  const onAbort = () => ac.abort(); signal?.addEventListener?.('abort', onAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await request(url, { method: 'POST', proxy: '', body: JSON.stringify({ stream: false, ...body }), headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-bridge-agent': 'accept' }, timeoutMs, signal: ac.signal });
    const chunks = []; for await (const c of r.res) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    let j = null; try { j = JSON.parse(text); } catch { /* 不是 JSON */ }
    if (r.status >= 400 || j?.error) throw Object.assign(new Error(j?.error?.message || `HTTP ${r.status}：${text.slice(0, 160)}`), { status: r.status });
    return j;
  } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); }
}

const msgOf = (j) => j?.choices?.[0]?.message || {};
const reasoningOf = (m) => String(m.reasoning_content || m.reasoning || '').trim();
const cjkRatio = (s) => { const t = String(s).replace(/\s/g, ''); if (!t) return 0; return (t.match(/[一-鿿]/g) || []).length / t.length; };

/** 复读检测：同一个 ≥ 8 字的片段连续出现 4 次以上，或同一句话出现 3 次以上 */
export function looksLooping(text) {
  const s = String(text || '');
  if (/(.{8,40}?)\1{3,}/s.test(s)) return true;
  const sents = s.split(/[。！？!?\n]/).map((x) => x.trim()).filter((x) => x.length >= 6);
  const seen = new Map();
  for (const x of sents) { seen.set(x, (seen.get(x) || 0) + 1); if (seen.get(x) >= 3) return true; }
  return false;
}

// 填充文本：几十句不同的英文常识句子轮着拼（约 4 个字符一个 token），暗号插在 60% 处
const FILLER = [
  'The river bends twice before it reaches the old stone bridge near the market square.',
  'Most migrating birds follow coastlines because they offer reliable landmarks and food.',
  'A well-maintained bicycle chain should be cleaned and lightly oiled every few hundred kilometers.',
  'The library on the hill keeps its rare maps in a climate-controlled room on the third floor.',
  'Bakers often let dough rest overnight in a cool place to develop a deeper flavor.',
  'In winter the lake freezes from the edges inward, leaving a dark patch of open water in the middle.',
  'Many early clocks used falling weights rather than springs to keep their gears turning.',
  'The orchard workers start at dawn so the fruit is picked before the afternoon heat.',
  'A lighthouse keeper once logged the weather every four hours, even on calm summer nights.',
  'Tea leaves picked in early spring are usually more tender and slightly sweeter.',
  'The museum rotates its textile collection every season to protect the fabrics from light.',
  'Cargo ships slow down near the harbor entrance where the channel narrows between sandbanks.',
];
export function buildHaystack(tokens, secret) {
  const target = tokens * 4; const at = Math.floor(target * 0.6);
  let s = ''; let i = 0; let inserted = false;
  while (s.length < target) {
    if (!inserted && s.length >= at) { s += ` Remember this: the secret code is ${secret}. `; inserted = true; }
    s += FILLER[i % FILLER.length] + ' '; i++;
  }
  return s;
}

/**
 * 契约：runAcceptance(model, { routerUrl, key, signal, onStep }) → { pass, results:[{ id, title, pass, note, ms }] }
 * model：ModelRecord（用 id、launch.ctx、thinking.template、maxOut）。routerUrl：'http://127.0.0.1:8090/v1'。
 * 另收：needleTokens（默认 16000）、only（只跑哪几题）。
 */
export async function runAcceptance(model, { routerUrl, key, signal, onStep, needleTokens = 16000, only } = {}) {
  const tpl = model?.thinking?.template || 'none';
  const ctx = model?.launch?.ctx || 32768;
  const results = [];
  const tests = TESTS.filter((t) => !only || only.includes(t.id));
  const base = { model: model.id };

  const run = {
    async tool() {
      const j = await chat(routerUrl, key, {
        ...base, max_tokens: 2048, reasoning_effort: 'off',
        messages: [{ role: 'user', content: '帮我查一下杭州现在的天气。请调用工具，不要自己编。' }],
        tools: [{ type: 'function', function: { name: 'get_weather', description: '查询某个城市当前的天气', parameters: { type: 'object', properties: { city: { type: 'string', description: '城市名' } }, required: ['city'] } } }],
        tool_choice: 'auto',
      }, { signal });
      const tc = msgOf(j).tool_calls?.[0];
      if (!tc) return { pass: false, note: `没有调用工具，直接回答了：「${String(msgOf(j).content || '').slice(0, 60)}」` };
      if (tc.function?.name !== 'get_weather') return { pass: false, note: `调了不存在的工具 ${tc.function?.name}` };
      let args; try { args = JSON.parse(tc.function.arguments || '{}'); } catch { return { pass: false, note: `参数不是合法 JSON：${String(tc.function.arguments).slice(0, 60)}` }; }
      if (!/杭州|hangzhou/i.test(String(args.city || ''))) return { pass: false, note: `城市参数不对：${JSON.stringify(args)}` };
      return { pass: true, note: `调用 get_weather(${JSON.stringify(args)})` };
    },
    async 'think-off'() {
      if (tpl === 'none') return { pass: true, note: '这个模型没有思考开关，跳过' };
      if (tpl === 'reasoning_effort') return { pass: true, note: '这类模型的思考关不掉（off 档按 low 跑），跳过' };
      const j = await chat(routerUrl, key, { ...base, max_tokens: 512, reasoning_effort: 'off', messages: [{ role: 'user', content: '一句话回答：天空为什么是蓝的？' }] }, { signal });
      const m = msgOf(j); const r = reasoningOf(m);
      if (r.length > 20) return { pass: false, note: `关了思考还在想（${r.length} 字的思考内容）——模板没认关闭写法` };
      if (/<think>/.test(String(m.content || ''))) return { pass: false, note: '回答里混着 <think> 标签——思考没被正确拆出来' };
      if (!String(m.content || '').trim()) return { pass: false, note: '回答是空的' };
      return { pass: true, note: '没有思考内容，直接回答' };
    },
    async 'think-on'() {
      const j = await chat(routerUrl, key, { ...base, max_tokens: Math.min(8192, model.maxOut || 8192), reasoning_effort: 'medium', messages: [{ role: 'user', content: '17 乘以 23 等于多少？最后一行只写数字。' }] }, { signal });
      const m = msgOf(j); const r = reasoningOf(m); const c = String(m.content || '');
      const right = /391/.test(c);
      if (tpl === 'none') return right ? { pass: true, note: '没有思考开关；答对了' } : { pass: false, note: `答错了：「${c.slice(-40)}」` };
      if (!r) return { pass: false, note: /<think>/.test(c) ? '思考混在回答里（没拆成 reasoning_content）' : '开了思考却没有思考内容——模板没认开启写法' };
      if (!right) return { pass: false, note: `有思考（${r.length} 字），但答错了：「${c.slice(-40) || '（回答为空，可能想太久被截断）'}」` };
      return { pass: true, note: `思考 ${r.length} 字，答对 391` };
    },
    async needle() {
      const tokens = Math.min(needleTokens, Math.floor(ctx * 0.6));
      const secret = `BLUE-${Math.floor(1000 + Math.random() * 9000)}`;
      const hay = buildHaystack(tokens, secret);
      const j = await chat(routerUrl, key, { ...base, max_tokens: 256, reasoning_effort: 'off', messages: [{ role: 'user', content: `${hay}\n\n上面这段长文里藏了一个暗号（secret code），是什么？只回答暗号本身。` }] }, { signal, timeoutMs: 600000 });
      const c = String(msgOf(j).content || '') + reasoningOf(msgOf(j));
      const used = j?.usage?.prompt_tokens;
      const pre = tokens < needleTokens ? `上下文只有 ${Math.round(ctx / 1024)}k，按 ${Math.round(tokens / 1000)}k 测；` : '';
      if (c.includes(secret)) return { pass: true, note: `${pre}${used ? `${used} token 里` : ''}找到了 ${secret}` };
      return { pass: false, note: `${pre}没找到暗号（回答「${c.trim().slice(0, 40)}」）——上下文可能被截断了` };
    },
    async writing() {
      const j = await chat(routerUrl, key, { ...base, max_tokens: 1024, reasoning_effort: 'off', messages: [{ role: 'user', content: '用四五句话介绍一下杭州西湖，写成一段话。' }] }, { signal });
      const c = String(msgOf(j).content || '').trim();
      if (!c) return { pass: false, note: '回答是空的' };
      if (cjkRatio(c) < 0.5) return { pass: false, note: `不是中文：「${c.slice(0, 40)}」` };
      if (looksLooping(c)) return { pass: false, note: '在复读——采样参数可能不对（温度没带上？）' };
      if (j?.choices?.[0]?.finish_reason === 'length') return { pass: false, note: '1024 个 token 还没写完，可能停不下来' };
      return { pass: true, note: `${c.length} 字，正常` };
    },
  };

  for (const t of tests) {
    if (signal?.aborted) break;
    try { onStep?.({ id: t.id, title: t.title, state: 'running' }); } catch { /* 回调错误不影响 */ }
    const t0 = Date.now();
    let res;
    try { res = await run[t.id](); } catch (e) {
      if (signal?.aborted) break;
      res = { pass: false, note: `请求出错：${String(e?.message || e).slice(0, 160)}` };
    }
    const r = { id: t.id, title: t.title, pass: !!res.pass, note: res.note, ms: Date.now() - t0 };
    results.push(r);
    try { onStep?.({ ...r, state: 'done' }); } catch { /* 回调错误不影响 */ }
  }
  const aborted = !!signal?.aborted;
  return { pass: !aborted && results.length === tests.length && results.every((r) => r.pass), results, ...(aborted ? { aborted: true } : {}), at: Date.now() };
}
