// 「帮我装好」状态机（方案 11.4）：体检 → 装引擎 → 下模型 → 加载 → 测速 → 验收 → 给 agent 用。
// 每步有状态、进度；出错停在那一步，给一句修法；再点一次从停下的那步接着来；状态落 <数据目录>/quickstart.json。
// 已经有的就跳过（装过引擎、下过推荐模型、本机已有登记的模型）。
//
// 这里不直接碰 registry / supervisor，全部经 env（api-setup.mjs 按 C1 的 deps 拼好传进来），方便用假的测。
//   env.doctor() → doctor 结果
//   env.engines() → [EngineRecord]；env.smoke(engine) → { ok, note }；env.installEngine({ hw, onProgress, signal }) → EngineRecord（已登记并设为默认）
//   env.recommend(doc) → { default, more }；env.models() → [ModelRecord]；env.fileExists(p) → boolean
//   env.queueDownload(entry, doc) → 下载 id；env.download(id) → 下载任务快照
//   env.registerFromDownload(entry, item, doc) → ModelRecord（已登记）
//   env.load(id, { signal, onProgress }) → 等到就绪；env.bench(id) → { ttft, prefill, decode }
//   env.accept(model, { signal, onStep }) → { pass, results }；env.setAgents(id, agents)
//   env.push(snapshot)（推给页面）；env.file（状态文件路径）；env.noFitInfo(doc) → { ramGB, gpu }（可选）
//
// 推荐为空（第二轮契约 3.9）：体检后这台跑不动清单里的任何一个、本机也没有现成能用的模型 → 不装引擎，直接停在「下模型」一步，
// 出错信息带 reason:'no-fit' 与两条路（actions：接已在跑的服务、自己挑一个），页面据此换空状态。
import { request } from './sources.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

export const STEPS = [
  { id: 'doctor', title: '体检' },
  { id: 'engine', title: '装引擎' },
  { id: 'model', title: '下模型' },
  { id: 'load', title: '加载' },
  { id: 'bench', title: '测速' },
  { id: 'accept', title: '验收' },
  { id: 'agents', title: '给 agent 用' },
];

const blank = () => ({ v: 1, step: null, running: false, steps: STEPS.map((s) => ({ ...s, state: 'todo', note: '', pct: 0 })), error: null, modelId: null, entryId: null, downloadId: null, startedAt: null, doneAt: null });

export function createQuickstart(env) {
  let st = readJson(env.file, null);
  if (!st || !Array.isArray(st.steps) || st.steps.length !== STEPS.length) st = blank();
  st.running = false; // 进程重启：上次在跑的算停下了，下次点「接着来」
  // 旧版落盘的步骤状态（error / warn）换成现在的写法
  for (const x of st.steps) { if (x.state === 'error') x.state = 'fail'; else if (x.state === 'warn') { x.state = 'done'; x.warn = true; } else if (x.state === 'run') x.state = 'todo'; }
  let ac = null; let doc = null;

  const save = () => { try { writeJsonAtomic(env.file, st); } catch { /* 落盘失败不影响流程 */ } };
  // 给页面的快照（契约约定的形状）：{ state:'idle'|'run'|'done'|'fail', modelId?, steps:[{ id, title, state:'todo'|'run'|'done'|'fail'|'skip', pct?, note?, error?, fix?, warn? }] }
  // pct 是 0–100；出错那一步带 error（一句话）与 fix（怎么修）；验收没全过算 done + warn。另带 step / running / error / doneAt 这些内部状态。
  const overall = () => (st.running ? 'run' : st.error ? 'fail' : st.doneAt ? 'done' : 'idle');
  const snapshot = () => structuredClone({
    state: overall(), modelId: st.modelId || undefined,
    steps: st.steps.map((x) => ({ id: x.id, title: x.title, state: x.state, ...(x.pct != null ? { pct: x.pct } : {}), ...(x.note ? { note: x.note } : {}), ...(x.warn ? { warn: true } : {}),
      ...(x.state === 'fail' && st.error?.step === x.id ? { error: st.error.text, fix: st.error.fix, ...(st.error.actions ? { actions: st.error.actions } : {}) } : {}) })),
    ...(st.error?.reason ? { reason: st.error.reason, ...(st.error.noFit ? { noFit: st.error.noFit } : {}) } : {}),
    step: st.step, running: st.running, error: st.error, entryId: st.entryId, downloadId: st.downloadId, startedAt: st.startedAt, doneAt: st.doneAt,
  });
  const push = () => { save(); try { env.push?.(snapshot()); } catch { /* 推送失败不影响 */ } };
  const S = (id) => st.steps.find((s) => s.id === id);
  const set = (id, patch) => { Object.assign(S(id), patch); st.step = id; push(); };

  class StepError extends Error { constructor(msg, fix) { super(msg); this.fix = fix; } }

  // 跑不动推荐的、本机也没有现成能用的模型：回 { ramGB, gpu } 说明为什么；跑得动回 null
  async function noFit() {
    if (!doc) doc = await env.doctor();
    const models = env.models() || [];
    const prev = st.modelId && models.find((m) => m.id === st.modelId);
    if (prev && env.fileExists(prev.files?.model)) return null;
    if (models.some((m) => m.kind === 'llamacpp' && env.fileExists(m.files?.model))) return null;
    if (env.recommend(doc)?.default) return null;
    return env.noFitInfo?.(doc) || { ramGB: doc?.hw?.ram?.totalGB ?? null, gpu: null };
  }
  const NO_FIT_ACTIONS = [{ id: 'endpoint', label: '接已在跑的服务', open: 'add' }, { id: 'pick', label: '自己挑一个', open: 'add' }];

  const run = {
    async doctor() {
      doc = await env.doctor();
      const bad = doc.checks.filter((c) => c.ok === 'fail' && ['os', 'disk'].includes(c.id));
      if (bad.length) throw new StepError(`${bad[0].title}：${bad[0].value}`, bad[0].fix);
      const warns = doc.checks.filter((c) => c.ok !== 'ok').length;
      return `${doc.tierLabel || doc.tier}${warns ? `，${warns} 项要留意` : ''}`;
    },
    async engine(signal) {
      const have = (env.engines() || []).filter((e) => e.kind === 'llamacpp');
      for (const e of have) {
        const s = await env.smoke(e);
        if (s.ok) return `已有 llama.cpp ${e.version || ''} ${e.backend || ''}，跳过`.replace(/\s+/g, ' ');
      }
      let rec;
      try {
        rec = await env.installEngine({ hw: doc?.hw, signal, onProgress: (p) => set('engine', { pct: p.pct ?? S('engine').pct, note: p.note || S('engine').note }) });
      } catch (e) {
        if (signal.aborted || e?.name === 'AbortError') throw e;
        const m = String(e?.message || e);
        // 网络不通这类给一句人话和修法，别把 ECONNREFUSED 原样甩给用户
        if (/ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|timeout|超时|连不上|没收到数据/i.test(m)) throw new StepError(`连不上 GitHub，llama.cpp 没下下来（${m.slice(0, 80)}）`, '检查网络，或在 bridge 设置的「出站代理」里配好代理，再点「接着来」');
        throw new StepError(m.slice(0, 300), e?.fix || '照上面的原因处理后点「接着来」；也可以到「引擎」里换个版本装');
      }
      return `装好了 llama.cpp ${rec.version} ${rec.backend}${rec.note && /试过/.test(rec.note) ? `（${rec.note.split('。')[0]}）` : ''}`;
    },
    async model(signal) {
      // 已经登记、文件都在的：之前选好的那个，或任何一个 llama.cpp 模型
      const models = env.models() || [];
      const prev = st.modelId && models.find((m) => m.id === st.modelId);
      if (prev && env.fileExists(prev.files?.model)) return `用已有的 ${prev.label}`;
      const reco = env.recommend(doc);
      const e = reco?.default;
      if (!e) throw new StepError('这台机器没有合适的推荐模型', '可以在「添加模型」里自己挑一个，或接一个已在跑的服务');
      st.entryId = e.id;
      const same = models.find((m) => m.meta?.source?.recommendId === e.id || m.id === e.id);
      if (same && env.fileExists(same.files?.model)) { st.modelId = same.id; return `已有 ${same.label}，跳过下载`; }
      const existing = models.find((m) => m.kind === 'llamacpp' && env.fileExists(m.files?.model));
      if (existing && !st.downloadId) { st.modelId = existing.id; return `本机已有 ${existing.label}，先用它（想换推荐的 ${e.label} 可以在「添加模型」里下）`; }
      if (!st.downloadId || !env.download(st.downloadId) || ['canceled'].includes(env.download(st.downloadId)?.state)) st.downloadId = await env.queueDownload(e, doc);
      set('model', { note: `下载 ${e.label}（${(e.size / 1e9).toFixed(1)} GB）` });
      // 等下载完（下载本身在后台，取消快速开始不会删已下的部分）
      for (;;) {
        if (signal.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
        const it = env.download(st.downloadId);
        if (!it) throw new StepError('下载任务不见了', '再点一次「接着来」会重新排队');
        if (it.state === 'done') break;
        // 出错的任务丢掉，下次重新排队：同一个目标文件的 .part 还在，会从断点接着下
        if (it.state === 'error') { st.downloadId = null; throw new StepError(`下载出错：${it.error}`, '检查网络后点「接着来」，已下的部分会接着下'); }
        if (it.state === 'canceled') { st.downloadId = null; throw new StepError('下载被取消了', '点「接着来」重新下'); }
        set('model', { pct: it.pct || 0, note: `下载 ${e.label}：${(it.pct || 0).toFixed(0)}%${it.bps ? `，${(it.bps / 1048576).toFixed(1)} MB/s` : ''}` });
        await new Promise((r) => setTimeout(r, 1000));
      }
      const rec = await env.registerFromDownload(e, env.download(st.downloadId), doc);
      st.modelId = rec.id;
      return `下好了 ${e.label}`;
    },
    async load(signal) {
      await env.load(st.modelId, { signal, onProgress: (pct) => set('load', { pct }) });
      return '加载好了';
    },
    async bench() {
      const b = await env.bench(st.modelId);
      return `首字 ${(b.ttft / 1000).toFixed(1)} 秒，生成 ${Math.round(b.decode)} 字/秒`;
    },
    async accept(signal) {
      const model = (env.models() || []).find((m) => m.id === st.modelId);
      const r = await env.accept(model, { signal, onStep: (x) => { if (x.state === 'done') set('accept', { note: `${x.title}：${x.pass ? '过' : '没过'}` }); } });
      const n = r.results.filter((x) => x.pass).length;
      if (!r.pass) return { warn: true, note: `${n}/${r.results.length} 题过了（${r.results.filter((x) => !x.pass).map((x) => x.title).join('、')}没过），模型照样能用，详情在模型卡片里` };
      return `${n}/${r.results.length} 题全过`;
    },
    async agents() {
      await env.setAgents(st.modelId, ['claude', 'dimensio']);
      return '已勾给 Claude 和 dimensio';
    },
  };

  async function start() {
    if (st.running) return snapshot();
    if (st.doneAt) { const keep = { modelId: st.modelId }; st = blank(); st.modelId = keep.modelId; }
    st.running = true; st.error = null; st.startedAt = st.startedAt || Date.now();
    ac = new AbortController();
    push();
    (async () => {
      for (const s of STEPS) {
        const cur = S(s.id);
        if (['done', 'skip'].includes(cur.state)) continue;
        if (ac.signal.aborted) break;
        // 体检过了、要装引擎之前：跑不动推荐的就别先装引擎，停在「下模型」给两条路
        if (s.id === 'engine') {
          let nf = null;
          try { nf = await noFit(); } catch { nf = null; }
          if (nf) {
            st.error = { step: 'model', text: '这台电脑跑不动推荐的本机模型', fix: '可以接一个已在跑的服务，或在「添加模型」里自己挑一个', reason: 'no-fit', noFit: nf, actions: NO_FIT_ACTIONS };
            set('model', { state: 'fail', note: st.error.text });
            break;
          }
        }
        set(s.id, { state: 'run', pct: cur.pct || 0, warn: false });
        try {
          const out = await run[s.id](ac.signal);
          const note = typeof out === 'string' ? out : out?.note;
          set(s.id, { state: /跳过/.test(note || '') && !out?.warn ? 'skip' : 'done', ...(out?.warn ? { warn: true } : {}), pct: 100, note });
        } catch (e) {
          if (ac.signal.aborted || e?.name === 'AbortError') { set(s.id, { state: 'todo', note: '已停下，点「接着来」继续' }); break; }
          const fix = e?.fix || '照提示处理后点「接着来」';
          st.error = { step: s.id, text: String(e?.message || e).slice(0, 300), fix };
          set(s.id, { state: 'fail', note: st.error.text });
          break;
        }
      }
      st.running = false;
      if (st.steps.every((x) => ['done', 'skip'].includes(x.state))) st.doneAt = Date.now();
      push();
    })();
    return snapshot();
  }

  // 停下：在跑就停在当前步（下次接着来）；停在出错那步时点「不装了」= 清掉错误，回到没开始的样子（做完的步保留）
  function cancel() {
    if (st.running) { if (ac) ac.abort(); st.running = false; }
    else if (st.error) { for (const x of st.steps) if (x.state === 'fail') Object.assign(x, { state: 'todo', note: '', pct: 0 }); st.error = null; }
    push(); return snapshot();
  }
  function reset() { cancel(); st = blank(); push(); return snapshot(); }

  return { start, cancel, reset, snapshot };
}

/**
 * 经路由测速：流式发一句，量首字时间；生成与预填速度取引擎最后一块的 timings（llama-server 有），没有就按块数估。
 * 返回 { ttft（毫秒）, prefill（token/秒）, decode（token/秒） }。
 */
export async function benchViaRouter({ routerUrl, key, modelId, signal }) {
  const t0 = Date.now(); let ttft = null; let timings = null; let usage = null; let n = 0;
  const r = await request(`${routerUrl.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST', proxy: '', timeoutMs: 300000, signal,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: modelId, stream: true, max_tokens: 256, reasoning_effort: 'off', messages: [{ role: 'user', content: '写一段大约两百字的话，介绍一种你喜欢的水果。' }] }),
  });
  if (r.status >= 400) { const b = []; for await (const c of r.res) b.push(c); throw new Error(`测速请求失败：HTTP ${r.status} ${Buffer.concat(b).toString('utf8').slice(0, 120)}`); }
  let buf = '';
  for await (const c of r.res) {
    buf += c.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim(); if (d === '[DONE]') continue;
      let j; try { j = JSON.parse(d); } catch { continue; }
      if (j.error) throw new Error(j.error.message || '引擎出错');
      const delta = j.choices?.[0]?.delta;
      if (delta && (delta.content || delta.reasoning_content)) { if (ttft == null) ttft = Date.now() - t0; n++; }
      if (j.timings) timings = j.timings;
      if (j.usage) usage = j.usage;
    }
  }
  const total = Date.now() - t0;
  const decode = timings?.predicted_per_second || (n > 1 && ttft != null ? (usage?.completion_tokens || n) / ((total - ttft) / 1000) : 0);
  const prefill = timings?.prompt_per_second || 0;
  return { ttft: ttft ?? total, prefill: Math.round(prefill), decode: Math.round(decode * 10) / 10, at: Date.now() };
}
