// 请求记录（契约 2.5）：每次请求一条 { t, who, sub, model, inT, outT, pfTps, genTps, ttftMs, durMs, queueMs, loadMs, status, error? }。
// 内存留最近 500 条；追加进 requests.jsonl（满 2 MB 轮转成 requests.1.jsonl）；另记当天累计 { date, n, inT, outT }。
// token 与速度取引擎最后一块里的 usage / timings（llama-server 的 timings.prompt_per_second / predicted_per_second）。

import { appendFileSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';

const MAX_MEM = 500;
const MAX_BYTES = 2 * 1024 * 1024;

export const localDate = (t = Date.now()) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

/**
 * 从引擎回的一块（流式的最后一块，或非流式的整段）里取 token 与速度。
 * 返回 { inT, outT, pfTps, genTps }，取不到的为 null。
 */
export function parseUsage(obj) {
  const u = obj?.usage || {};
  const t = obj?.timings || {};
  const inT = num(u.prompt_tokens) ?? (num(t.prompt_n) != null ? num(t.prompt_n) + (num(t.cache_n) || 0) : null);
  const outT = num(u.completion_tokens) ?? num(t.predicted_n);
  let pfTps = num(t.prompt_per_second);
  let genTps = num(t.predicted_per_second);
  if (pfTps == null && num(t.prompt_n) && num(t.prompt_ms)) pfTps = (t.prompt_n / t.prompt_ms) * 1000;
  if (genTps == null && num(t.predicted_n) && num(t.predicted_ms)) genTps = (t.predicted_n / t.predicted_ms) * 1000;
  return { inT, outT, pfTps: round1(pfTps), genTps: round1(genTps) };
}

/**
 * 边转发边看 SSE：喂进去原始字节，记下第一块正文的时间与最后见到的 usage / timings。
 * done() → { usage: parseUsage 的结果, firstAt, sawDone, error }
 */
export function sseWatcher() {
  let buf = '';
  let firstAt = 0;
  let last = null;
  let sawDone = false;
  let error = null;
  const line = (l) => {
    if (!l.startsWith('data:')) return;
    const d = l.slice(5).trim();
    if (d === '[DONE]') { sawDone = true; return; }
    let j;
    try { j = JSON.parse(d); } catch { return; }
    if (j?.error) error = j.error;
    const delta = j?.choices?.[0]?.delta;
    if (!firstAt && delta && (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls)) firstAt = Date.now();
    if (j?.usage || j?.timings) last = { usage: j.usage || last?.usage, timings: j.timings || last?.timings };
  };
  return {
    feed(chunk) {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
      if (buf.length > 1 << 20) buf = buf.slice(-(1 << 16));
    },
    done() { if (buf) line(buf.trim()); buf = ''; return { usage: parseUsage(last || {}), firstAt, sawDone, error }; },
  };
}

export function createReqLog({ file, oldFile, onAdd } = {}) {
  let items = [];
  let today = { date: localDate(), n: 0, inT: 0, outT: 0 };
  // 启动时读回最近的记录（今天的累计也从里面算）
  try {
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-MAX_MEM);
    items = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {}
  for (const r of items) if (localDate(r.t) === today.date) { today.n++; today.inT += r.inT || 0; today.outT += r.outT || 0; }

  function rotate() {
    try {
      if (statSync(file).size < MAX_BYTES) return;
      try { rmSync(oldFile, { force: true }); } catch {}
      renameSync(file, oldFile);
    } catch {}
  }

  return {
    add(rec) {
      const r = { t: Date.now(), ...rec };
      items.push(r);
      if (items.length > MAX_MEM) items = items.slice(-MAX_MEM);
      const d = localDate(r.t);
      if (today.date !== d) today = { date: d, n: 0, inT: 0, outT: 0 };
      today.n++; today.inT += r.inT || 0; today.outT += r.outT || 0;
      if (file) {
        try { appendFileSync(file, JSON.stringify(r) + '\n'); rotate(); } catch {}
      }
      try { onAdd?.(r); } catch {}
      return r;
    },
    list(limit = 50) { return items.slice(-Math.max(1, Math.min(MAX_MEM, limit))).reverse(); },
    today() { const d = localDate(); if (today.date !== d) today = { date: d, n: 0, inT: 0, outT: 0 }; return { ...today }; },
    last() { return items[items.length - 1] || null; },
  };
}
