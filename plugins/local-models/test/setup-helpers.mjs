// C2 测试共用：临时目录、造 GGUF 文件、本地假 HTTP 服务（带 Range）、最小的 CONNECT 代理。
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function tmp(prefix = 'lm-c2-test-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 上偶尔占着 */ } } };
}

// ── 造 GGUF（v3）──────────────────────────────────────────────────────────────
const T = { U32: 4, I32: 5, F32: 6, BOOL: 7, STR: 8, ARR: 9, U64: 10 };
function str(s) { const b = Buffer.from(s, 'utf8'); const n = Buffer.alloc(8); n.writeBigUInt64LE(BigInt(b.length)); return Buffer.concat([n, b]); }
function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; }
function u64(v) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; }
function val(v) {
  if (typeof v === 'string') return [T.STR, str(v)];
  if (typeof v === 'boolean') return [T.BOOL, Buffer.from([v ? 1 : 0])];
  if (typeof v === 'number') return Number.isInteger(v) ? [T.U32, u32(v)] : [T.F32, (() => { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; })()];
  if (Array.isArray(v)) {
    if (typeof v[0] === 'string') return [T.ARR, Buffer.concat([u32(T.STR), u64(v.length), ...v.map(str)])];
    return [T.ARR, Buffer.concat([u32(T.I32), u64(v.length), ...v.map((x) => { const b = Buffer.alloc(4); b.writeInt32LE(x); return b; })])];
  }
  throw new Error('不支持的值');
}
/** kv：{ key: 值 }；tensors：[{ name, dims:[…] }]；pad：头后面再补多少字节（模拟权重） */
export function ggufBuffer(kv, { tensors = [], pad = 1024 } = {}) {
  const parts = [Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(Object.keys(kv).length)];
  for (const [k, v] of Object.entries(kv)) { const [t, b] = val(v); parts.push(str(k), u32(t), b); }
  for (const t of tensors) { parts.push(str(t.name), u32(t.dims.length), ...t.dims.map(u64), u32(0), u64(0)); }
  parts.push(Buffer.alloc(pad));
  return Buffer.concat(parts);
}
export function writeGguf(file, kv, opts) { const b = ggufBuffer(kv, opts); writeFileSync(file, b); return b.length; }

/** 一个像 Qwen3.8 27B 的头（混合注意力：每 4 层一层有 KV） */
export function qwenLikeKv(extra = {}) {
  return {
    'general.architecture': 'qwen35', 'general.name': 'Qwen3.8-27B', 'general.size_label': '27B', 'general.file_type': 15,
    'general.base_model.0.repo_url': 'https://huggingface.co/Qwen/Qwen3.8-27B', 'general.quantized_by': 'Unsloth',
    'general.sampling.temp': 1.0, 'general.sampling.top_p': 0.95, 'general.sampling.top_k': 20,
    'qwen35.block_count': 65, 'qwen35.context_length': 262144, 'qwen35.embedding_length': 5120, 'qwen35.attention.head_count': 24,
    'qwen35.attention.head_count_kv': 4, 'qwen35.attention.key_length': 256, 'qwen35.attention.value_length': 256,
    'qwen35.full_attention_interval': 4, 'qwen35.nextn_predict_layers': 1,
    'tokenizer.ggml.tokens': Array.from({ length: 3000 }, (_, i) => `tok${i}`),
    'tokenizer.chat_template': '{%- if enable_thinking %}{{ reasoning_effort }}{% endif %}',
    ...extra,
  };
}

// ── 假 HTTP 服务 ──────────────────────────────────────────────────────────────
/**
 * routes：{ 'GET /path': (req, res, url) => … }，或「前缀*」。serveFile(res, req, buf, opts) 帮你回带 Range 的文件。
 * 返回 { base, port, close, hits }。
 */
export async function fakeServer(routes) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    hits.push({ method: req.method, path: url.pathname, range: req.headers.range, auth: req.headers.authorization });
    const key = `${req.method} ${url.pathname}`;
    let h = routes[key];
    if (!h) { const p = Object.keys(routes).filter((k) => k.endsWith('*') && key.startsWith(k.slice(0, -1))).sort((a, b) => b.length - a.length)[0]; h = p && routes[p]; }
    if (!h) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); return; }
    try { await h(req, res, url); } catch (e) { if (!res.headersSent) { res.writeHead(500); res.end(String(e)); } }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { base: `http://127.0.0.1:${port}`, port, hits, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

export function sendJson(res, obj, status = 200) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }

/** 回文件，支持 Range。opts：{ ignoreRange, cutAfter（这么多字节后断开） } */
export function serveFile(req, res, buf, { ignoreRange = false, cutAfter = null } = {}) {
  let start = 0; let end = buf.length - 1; let status = 200;
  const m = !ignoreRange && String(req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
  if (m) {
    start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
    if (start >= buf.length) { res.writeHead(416); res.end(); return; }
    status = 206;
  }
  const body = buf.subarray(start, end + 1);
  res.writeHead(status, { 'content-length': body.length, 'content-type': 'application/octet-stream', ...(status === 206 ? { 'content-range': `bytes ${start}-${end}/${buf.length}` } : {}) });
  if (cutAfter != null && cutAfter < body.length) { res.write(body.subarray(0, cutAfter)); setTimeout(() => res.socket?.destroy(), 20); return; }
  res.end(body);
}

/** 最小的 HTTP CONNECT 代理：记下经过它的目标 */
export async function connectProxy() {
  const seen = [];
  const server = http.createServer((req, res) => { res.writeHead(405); res.end(); });
  server.on('connect', (req, sock, head) => {
    seen.push(req.url);
    const [host, port] = req.url.split(':');
    const up = net.connect(Number(port), host, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head?.length) up.write(head); up.pipe(sock); sock.pipe(up); });
    up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}
