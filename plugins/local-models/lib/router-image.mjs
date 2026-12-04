// 路由里图像模型的两个接口（第二轮契约 3.4），Media Studio 被插件接管后打的就是这两个（baseUrl = http://127.0.0.1:<路由端口>/image/<模型 id>）：
//
//   GET  /image/<id>/health     已加载 → 原样代理 server.py 的 /health（加 managed:'local-models'）；
//                               加载中 → { service, state:'starting', phase:'loading', pct, step:0, steps:0 }；
//                               排队   → 同上 phase:'queued' + note（在等谁）；
//                               没加载 → { service, state:'unloaded', phase:'idle' }（随时可用，生成时按需加载）；
//                               缺文件 → { service, state:'error', phase:'idle', error }。
//   POST /image/<id>/generate   记来源（x-bridge-agent，Studio 带 studio）→ 调度 ensure（按需加载 / 排队 / 换模型，同文本）→
//                               请求体流式转给 server.py 的 /generate（带它的 runtime.key；不缓冲，参考图可能几十 MB）→ 回包流式转回。
//                               客户端断开 → 中止转发（server.py 那边照样生成完，只是结果没人要）。不加超时（Studio 自己有）。
//                               错误：没加载且按需加载关着 → 409；排队超时 → 504；server.py 409（忙）→ 409 原样；别的 server.py 错误原样转回。
//
// 错误回包用 Studio 认的形状 { error:'一句话', type }（Studio 的 local-image.mjs 读 data.error 字符串）。
// server.py 认 Content-Length（不认分块传输）：客户端带了长度就边收边转；没带（分块）才先收齐再转（上限 150 MB）。
// 请求记录：{ who, model, kind:'image', count, width, height, steps, durMs, queueMs, loadMs, status, error? }，token / 速度字段留空。
// 转发期间每 2 秒问一次 server.py 的 /health，把第几步记到调度的 current.gen（页面显卡卡上写「Media Studio 正在生成（第 12 / 40 步）」）。

import http from 'node:http';
import { LmError } from './supervisor.mjs';
import { SERVICE, call as imageCall, readKey } from './engines/qwen-image.mjs';

const BODY_LIMIT = 150 * 1024 * 1024;
const AGENTS = new Set(['studio', 'claude', 'dimensio', 'codex', 'agy']);

function send(res, status, obj) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  const text = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}
const errBody = (type, message) => ({ error: message, type });

/**
 * 边转发边从请求体里认出 width / height / steps / count（记请求记录用）。
 * 参考图的 base64 里没有引号和冒号，提示词里的引号都被转义成 \"，所以 `"width":` 只会是真正的键。
 */
export function paramSniffer() {
  const KEYS = ['width', 'height', 'steps', 'count'];
  const out = {};
  let carry = '';
  return {
    feed(chunk) {
      if (KEYS.every((k) => k in out)) return;
      const s = carry + chunk.toString('latin1');
      for (const k of KEYS) {
        if (k in out) continue;
        const m = new RegExp(`"${k}"\\s*:\\s*(\\d+)`).exec(s);
        if (m) out[k] = Number(m[1]);
      }
      carry = s.slice(-48);
    },
    get: () => ({ count: out.count ?? 1, width: out.width ?? null, height: out.height ?? null, steps: out.steps ?? null }),
  };
}

/** deps：registry、supervisor、reqlog、warn；pollMs（问进度的间隔，默认 2000）。 */
export function createImageRoutes(deps) {
  const { registry, supervisor, reqlog } = deps;
  const warn = deps.warn || (() => {});
  const pollMs = deps.pollMs ?? 2000;

  const imageModel = (id) => { const m = registry.model(String(id || '').toLowerCase()); return m && m.kind === 'image' ? m : null; };
  const labelOf = (id) => registry.model(id)?.label || id;

  async function health(req, res, id) {
    const rec = imageModel(id);
    if (!rec) return send(res, 404, errBody('model_not_found', `没有这个图像模型：${String(id).slice(0, 64)}`));
    const base = { service: SERVICE };
    const missing = supervisor.missingOf(rec);
    if (missing.length) return send(res, 200, { ...base, state: 'error', phase: 'idle', step: 0, steps: 0, error: `「${rec.label}」缺文件：${missing.slice(0, 3).join('、')}` });
    const s = supervisor.snapshot();
    const cur = s.current;
    if (cur && cur.id === rec.id && cur.phase === 'on') {
      // Studio 问 /health 只等 2.5 秒：这边最多等 1.8 秒，问不到回「加载中」
      const up = await imageCall(cur.port, readKey(rec.image?.home || ''), 'GET', '/health', { timeoutMs: 1800 });
      if (up.status === 200 && up.json?.service === SERVICE) return send(res, 200, { ...up.json, managed: 'local-models' });
      return send(res, 200, { ...base, state: 'starting', phase: 'loading', pct: 99, step: 0, steps: 0, note: '图像服务没有回应，稍等' });
    }
    if (cur && cur.id === rec.id && cur.phase === 'loading') return send(res, 200, { ...base, state: 'starting', phase: 'loading', pct: cur.pct || 0, step: 0, steps: 0 });
    if (supervisor.waiting(rec.id)) {
      const note = cur && cur.id !== rec.id
        ? `排队等显卡：本机正在跑「${labelOf(cur.id)}」${cur.inflight ? `，手上还有 ${cur.inflight} 个请求` : ''}`
        : '排队等显卡';
      return send(res, 200, { ...base, state: 'starting', phase: 'queued', pct: 0, step: 0, steps: 0, note });
    }
    const out = { ...base, state: 'unloaded', phase: 'idle', step: 0, steps: 0 };
    if (s.lastError?.id === rec.id) out.lastError = s.lastError.message;
    return send(res, 200, out);
  }

  async function generate(req, res, id) {
    const t0 = Date.now();
    const rec = imageModel(id);
    const raw = String(req.headers['x-bridge-agent'] || '').toLowerCase();
    const who = AGENTS.has(raw) ? raw : 'api';
    const sniff = paramSniffer();
    const base = { who, sub: false, model: rec?.id || String(id || '').slice(0, 64), kind: 'image', inT: null, outT: null, pfTps: null, genTps: null, ttftMs: null, queueMs: 0, loadMs: 0 };
    const record = (patch) => { try { reqlog?.add({ ...base, ...sniff.get(), ...patch, durMs: Date.now() - t0 }); } catch {} };
    if (!rec) { send(res, 404, errBody('model_not_found', `没有这个图像模型：${String(id).slice(0, 64)}`)); req.resume(); return; }

    const client = new AbortController();
    res.on('close', () => { if (!res.writableFinished) client.abort(); });

    // ── 等调度放行（不加超时：排队上限照运行方式，Studio 那头另有总超时）──
    let lease;
    try {
      lease = await supervisor.ensure(rec.id, { who, signal: client.signal });
    } catch (e) {
      req.resume();
      if (client.signal.aborted) { record({ status: 499, error: 'client_closed', queueMs: Date.now() - t0 }); return; }
      const status = e instanceof LmError ? e.status : 502;
      const type = e instanceof LmError ? e.type : 'engine_error';
      send(res, status, errBody(type, String(e?.message || e)));
      record({ status, error: type, queueMs: Date.now() - t0 });
      return;
    }
    const loadMs = lease.loadMs || 0;
    const queueMs = Math.max(0, (lease.waitedMs || 0) - loadMs);
    const target = lease.target || {};
    const port = Number(new URL(target.baseUrl || 'http://127.0.0.1:0').port) || 0;

    // ── 生成进度：每 2 秒问一次 ──
    let poll = null;
    if (port && target.apiKey) {
      poll = setInterval(() => {
        imageCall(port, target.apiKey, 'GET', '/health', { timeoutMs: 1500 }).then((h) => {
          if (h.status === 200 && h.json?.state === 'busy') supervisor.setActivity(rec.id, { who, step: h.json.step, steps: h.json.steps, phase: h.json.phase, batchIndex: h.json.batchIndex, count: h.json.count });
        }).catch(() => {});
      }, pollMs);
      poll.unref?.();
      supervisor.setActivity(rec.id, { who, step: 0, steps: 0, phase: 'encoding', ...sniff.get() });
    }

    let status = 200;
    let error;
    try {
      const out = await forward({ req, res, port, key: target.apiKey, sniff, signal: AbortSignal.any([client.signal, lease.signal]) });
      status = out.status;
      error = out.error;
    } catch (e) {
      if (client.signal.aborted) { status = 499; error = 'client_closed'; }
      else if (lease.signal.aborted) { status = 409; error = 'local_model_busy'; send(res, 409, errBody(error, '本机模型被切换或卸载了，这张图中断了，可以重试')); }
      else { status = 502; error = 'engine_error'; send(res, 502, errBody(error, `连不上图像服务：${e?.message || e}`)); warn(`转发给「${rec.id}」出错：${e?.message || e}`); }
    } finally {
      if (poll) clearInterval(poll);
      supervisor.setActivity(rec.id, null);
      lease.release();
      record({ status, queueMs, loadMs, ...(error ? { error } : {}) });
    }
  }

  return { health, generate };
}

/**
 * 把客户端的请求体流式转给 server.py 的 /generate，回包流式转回。回 { status, error? }；连不上 / 中止抛错。
 * 客户端带了 Content-Length 就边收边转；没带（分块）先收齐再转（server.py 只认 Content-Length）。
 */
function forward({ req, res, port, key, sniff, signal }) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; signal.removeEventListener?.('abort', onAbort); fn(v); };
    const len = Number(req.headers['content-length']);
    const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
    let up = null;
    const onAbort = () => {
      try { up?.destroy(Object.assign(new Error('已中止'), { name: 'AbortError' })); } catch {}
      try { req.unpipe?.(); req.resume(); } catch {}
      finish(reject, Object.assign(new Error('已中止'), { name: 'AbortError' }));
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });

    const open = (contentLength) => {
      up = http.request({ host: '127.0.0.1', port, path: '/generate', method: 'POST', headers: { ...headers, 'content-length': contentLength } }, (ur) => {
        const st = ur.statusCode || 502;
        if (st === 200) {
          const h = { 'content-type': ur.headers['content-type'] || 'application/json' };
          if (ur.headers['content-length']) h['content-length'] = ur.headers['content-length'];
          res.writeHead(200, h);
          ur.pipe(res);
          ur.on('end', () => finish(resolve, { status: 200 }));
          ur.on('error', (e) => finish(reject, e));
          ur.on('aborted', () => finish(reject, new Error('图像服务的回包中途断了')));
          return;
        }
        // 出错：回包很小，收齐了原样转回（server.py 的 409 / 500 都是 { error }），记下原因
        const chunks = [];
        ur.on('data', (c) => { if (chunks.length < 64) chunks.push(c); });
        ur.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let msg = '';
          try { const j = JSON.parse(text); msg = typeof j?.error === 'string' ? j.error : j?.error?.message || ''; } catch {}
          if (!res.headersSent) {
            res.writeHead(st, { 'content-type': ur.headers['content-type'] || 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
            res.end(text);
          }
          finish(resolve, { status: st, error: st === 409 ? 'local_model_busy' : 'engine_error', message: msg });
        });
        ur.on('error', (e) => finish(reject, e));
      });
      up.on('error', (e) => finish(reject, e));
    };

    if (Number.isFinite(len) && len > 0) {
      if (len > BODY_LIMIT) { req.resume(); send(res, 413, errBody('invalid_request_error', '请求体太大')); return finish(resolve, { status: 413, error: 'too_large' }); }
      open(len);
      req.on('data', (c) => sniff.feed(c));
      req.pipe(up);
      req.on('aborted', () => { try { up.destroy(); } catch {} });
    } else {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > BODY_LIMIT) { req.destroy(); send(res, 413, errBody('invalid_request_error', '请求体太大')); finish(resolve, { status: 413, error: 'too_large' }); return; }
        sniff.feed(c); chunks.push(c);
      });
      req.on('end', () => {
        if (done) return;
        const body = Buffer.concat(chunks);
        open(body.length);
        up.end(body);
      });
      req.on('error', (e) => finish(reject, e));
    }
  });
}
