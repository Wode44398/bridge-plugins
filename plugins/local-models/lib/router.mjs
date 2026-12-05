// 模型路由（契约第 2 节）：插件自己起的 OpenAI 兼容端点，只听 127.0.0.1，三个 agent 和外部脚本都打它。
//   GET  /health                 { ok:true }（不要求鉴权）
//   GET  /v1/models              全部登记的模型 + 状态（loaded / loading / idle / unavailable）
//   POST /v1/chat/completions    按 model（也认 aliases）找记录 → 调度 ensure → 改写请求体 → 转给引擎
//   其余                         404，OpenAI 形状的错误
// 鉴权：Authorization: Bearer <key> 或 x-api-key，不对 401。
// 谁在调：x-bridge-agent: claude | dimensio | codex（没有记 api）；x-bridge-role: sub = dimensio 子 agent 的轮。
//
// 没加载 / 在跑别的：
//   流式    先回 200 + text/event-stream，每 5 秒一行 SSE 注释（`: queued 12s` / `: loading 35%`），就绪后把引擎的流原样接上；
//           中途失败写 data: {"error":{…}} 再 data: [DONE]。
//   非流式  不回响应头，最多等 280 秒；超时回 503 + Retry-After: 20；出错一律非 200（Claude 代理把 200 + error 当空回复）。
// 客户端断开 → 中止排队等待与发往引擎的请求，在途计数减一。
// 转发用 node:http（不用全局 fetch：它等响应头、两块之间都只等 5 分钟，长提示词的非流式请求会被它掐断）。
// 第二轮：图像模型（Qwen Image 2.1，只给 Media Studio）走另外两个接口 /image/<id>/health、/image/<id>/generate（lib/router-image.mjs）；
// 它不是聊天模型：/v1/models 里不列，/v1/chat/completions 点名它回 400。

import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual } from 'node:crypto';
import { LmError } from './supervisor.mjs';
import { rewriteBody } from './thinking.mjs';
import { sseWatcher, parseUsage } from './reqlog.mjs';
import { createImageRoutes } from './router-image.mjs';

// bench / accept：插件自己的测速与验收（页面显示成「测速」「验收」）
const AGENTS = new Set(['claude', 'dimensio', 'codex', 'agy', 'studio', 'bench', 'accept']);
const BODY_LIMIT = 100 * 1024 * 1024;
const CTX_ERR = /exceed[s]?\b.*context|context.*exceed|context_length|exceed_context_size|maximum context|context (size|window|length)|too many tokens|prompt is too long/i;

const errJson = (type, message) => ({ error: { message, type, code: type } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  const text = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('请求体太大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sameKey(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

/** POST 到引擎，回 { status, headers, res（IncomingMessage）}。signal 中止 = 断开。 */
export function postUpstream(url, { headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, (res) => resolve({ status: res.statusCode || 0, headers: res.headers, res }));
    req.on('error', reject);
    const onAbort = () => { req.destroy(Object.assign(new Error('已中止'), { name: 'AbortError' })); };
    if (signal) {
      if (signal.aborted) onAbort();
      else {
        signal.addEventListener('abort', onAbort, { once: true });
        // 请求一了结（回包读完 / 出错 / 被中止都会发 close）就摘掉监听。调用方给的是 AbortSignal.any 组合出来的信号：
        // Node 会把挂着 abort 监听的组合信号放进内部的强引用集合，直到它真的触发才放；正常跑完的请求永远不触发，
        // 不摘的话 onAbort → req → 回包 → chat() 整个作用域连同进出两份请求体（长上下文每份几十 MB）都钉死在内存里。
        // 12-05 正式服就是这样被 Claude 走本机模型跑 50 万 token 的长对话撑爆堆、OOM 崩掉的。
        req.once('close', () => signal.removeEventListener('abort', onAbort));
      }
    }
    req.end(body);
  });
}

function readAll(res, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on('data', (c) => { size += c.length; if (size <= limit) chunks.push(c); });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('连接断了')));
  });
}

function engineMessage(text) {
  try {
    const j = JSON.parse(text);
    const e = j?.error;
    if (typeof e === 'string') return e;
    if (e?.message) return String(e.message);
    if (j?.message) return String(j.message);
    if (j?.detail) return typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail);
  } catch {}
  return String(text || '').slice(0, 400);
}

const ctxLabel = (n) => (n >= 1024 ? `${Math.round(n / 1024)}k` : String(n));

/**
 * deps：registry、supervisor、reqlog、key()（当前路由 Key）、log / warn；
 *   keepaliveMs（保活注释间隔，默认 5000）、nonStreamWaitMs（非流式最多等多久，默认 280000）、quickMs（多快拿到就不先回头，默认 50）
 */
export function createRouter(deps) {
  const { registry, supervisor, reqlog } = deps;
  const keepaliveMs = deps.keepaliveMs ?? 5000;
  const nonStreamWaitMs = deps.nonStreamWaitMs ?? 280_000;
  const quickMs = deps.quickMs ?? 50;
  const warn = deps.warn || (() => {});
  let server = null;
  let port = 0;
  const sockets = new Set();

  const image = createImageRoutes({ registry, supervisor, reqlog, warn, pollMs: deps.imagePollMs });

  function modelsList() {
    return registry.models().filter((m) => m.kind !== 'image').map((m) => {
      const st = supervisor.modelState(m.id);
      const missing = m.pending || supervisor.missingOf(m).length > 0;
      return { id: m.id, object: 'model', owned_by: 'local', state: missing ? 'unavailable' : st === 'on' ? 'loaded' : st === 'loading' ? 'loading' : 'idle' };
    });
  }

  async function chat(req, res) {
    const t0 = Date.now();
    const who = AGENTS.has(String(req.headers['x-bridge-agent'] || '').toLowerCase()) ? String(req.headers['x-bridge-agent']).toLowerCase() : 'api';
    const sub = String(req.headers['x-bridge-role'] || '').toLowerCase() === 'sub';
    const rec0 = { who, sub, model: '', inT: null, outT: null, pfTps: null, genTps: null, ttftMs: null, durMs: 0, queueMs: 0, loadMs: 0, status: 200 };
    const record = (patch) => { try { reqlog?.add({ ...rec0, ...patch, durMs: Date.now() - t0 }); } catch {} };

    let body;
    try { body = JSON.parse(await readBody(req)); } catch (e) {
      sendJson(res, e?.status || 400, errJson('invalid_request_error', e?.status === 413 ? '请求体太大' : '请求体不是合法 JSON'));
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) { sendJson(res, 400, errJson('invalid_request_error', '请求体要是一个对象')); return; }
    const rec = registry.find(body.model);
    rec0.model = rec?.id || String(body.model || '').slice(0, 64);
    // 哪一份部署答的（「llama.cpp b12977」「Strata 0.2.28」），请求记录里给页面看
    if (rec?.dep) { try { rec0.dep = deps.depLabel?.(rec) || rec.dep; } catch {} }
    if (!rec) {
      sendJson(res, 404, errJson('model_not_found', `没有这个模型：${String(body.model || '（没写）').slice(0, 64)}`));
      record({ status: 404, error: 'model_not_found' });
      return;
    }
    if (rec.kind === 'image') {
      sendJson(res, 400, errJson('invalid_request_error', `「${rec.label}」是图像模型，只给 Media Studio 用，不走聊天接口`));
      record({ status: 400, error: 'invalid_request_error' });
      return;
    }

    const stream = body.stream === true;
    const client = new AbortController();
    res.on('close', () => { if (!res.writableFinished) client.abort(); });
    let sse = false;
    let keepalive = null;
    const startSse = () => {
      if (sse || res.headersSent) return;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no', connection: 'keep-alive' });
      res.flushHeaders?.();
      sse = true;
    };
    const note = () => {
      const s = supervisor.snapshot();
      if (s.current && s.current.id === rec.id && s.current.phase === 'loading') return `loading ${s.current.pct}%`;
      return `queued ${Math.round((Date.now() - t0) / 1000)}s`;
    };
    const sseError = (type, message) => {
      try { res.write(`data: ${JSON.stringify(errJson(type, message))}\n\n`); res.end('data: [DONE]\n\n'); } catch {}
    };
    const fail = (err) => {
      const type = err instanceof LmError ? err.type : 'engine_error';
      const msg = String(err?.message || err);
      if (sse) sseError(type, msg);
      else sendJson(res, err instanceof LmError ? err.status : 502, errJson(type, msg), type === 'local_model_loading' ? { 'retry-after': '20' } : {});
      return type;
    };

    // ── 等调度放行 ──
    let lease = null;
    const waitSignal = stream ? client.signal : AbortSignal.any([client.signal, AbortSignal.timeout(nonStreamWaitMs)]);
    // 带上是哪份部署：点名「模型@部署」（试新部署时测速）要等的是那一份，不能被当成在用的那份把它换下去
    const settled = supervisor.ensure(rec.dep ? `${rec.id}@${rec.dep}` : rec.id, { who, sub, signal: waitSignal }).then((l) => ({ l }), (e) => ({ e }));
    let got = null;
    if (stream) {
      got = await Promise.race([settled, sleep(quickMs).then(() => null)]);
      if (!got) {
        startSse();
        try { res.write(`: ${note()}\n\n`); } catch {}
        keepalive = setInterval(() => { try { res.write(`: ${note()}\n\n`); } catch {} }, keepaliveMs);
        got = await settled;
      }
    } else got = await settled;
    if (keepalive) { clearInterval(keepalive); keepalive = null; }
    if (got.e) {
      const e = got.e;
      if (client.signal.aborted) { record({ status: 499, error: 'client_closed' }); return; }
      if (e?.name === 'AbortError' || e?.name === 'TimeoutError') {
        // 非流式等满 280 秒
        const s = supervisor.snapshot();
        const what = s.current?.id === rec.id && s.current.phase === 'loading' ? `正在加载（${s.current.pct}%）` : '在排队';
        const type = fail(new LmError('local_model_loading', `「${rec.label}」${what}，过一会儿再试`));
        record({ status: 503, error: type, queueMs: Date.now() - t0 });
        return;
      }
      const type = fail(e);
      record({ status: e instanceof LmError ? e.status : 502, error: type, queueMs: Date.now() - t0 });
      return;
    }
    lease = got.l;
    const loadMs = lease.loadMs || 0;
    const queueMs = Math.max(0, (lease.waitedMs || 0) - loadMs);

    // ── 转发给引擎 ──
    const fwd = AbortSignal.any([client.signal, lease.signal]);
    const out = rewriteBody(body, rec);
    const target = lease.target;
    const headers = { 'content-type': 'application/json', accept: stream ? 'text/event-stream' : 'application/json', ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}) };
    const tSend = Date.now();
    let status = 200;
    let error;
    let usage = { inT: null, outT: null, pfTps: null, genTps: null };
    let ttftMs = null;
    try {
      const up = await postUpstream(`${target.baseUrl.replace(/\/+$/, '')}/chat/completions`, { headers, body: JSON.stringify(out), signal: fwd });
      if (up.status !== 200) {
        const text = await readAll(up.res).catch(() => '');
        const msg = engineMessage(text);
        let err;
        if ([400, 413, 422, 500].includes(up.status) && CTX_ERR.test(text)) {
          const ctx = rec.launch?.ctx || 0;
          err = new LmError('context_length_exceeded', `提示词加输出上限超过了这个模型的上下文${ctx ? ' ' + ctxLabel(ctx) : ''}，调大上下文或压缩对话`);
        } else err = new LmError('engine_error', `引擎回了 ${up.status}：${msg || '没有说明'}`);
        status = err.status; error = fail(err);
      } else if (stream) {
        startSse();
        const w = sseWatcher();
        await new Promise((resolve) => {
          up.res.on('data', (c) => {
            w.feed(c);
            if (!res.write(c)) { up.res.pause(); res.once('drain', () => up.res.resume()); }
          });
          up.res.on('end', resolve);
          up.res.on('error', resolve);
          up.res.on('aborted', resolve);
          up.res.on('close', resolve);
        });
        const r = w.done();
        usage = r.usage;
        if (r.firstAt) ttftMs = r.firstAt - tSend;
        // 引擎没给 timings（新版 Strata 只给 usage）：按首字时间和结束时间自己算
        const tEnd = Date.now();
        if (usage.genTps == null && usage.outT > 1 && r.firstAt) usage.genTps = Math.round(((usage.outT - 1) / Math.max(0.001, (tEnd - r.firstAt) / 1000)) * 10) / 10;
        if (usage.pfTps == null && usage.inT > 0 && r.firstAt) usage.pfTps = Math.round((usage.inT / Math.max(0.001, (r.firstAt - tSend) / 1000)) * 10) / 10;
        if (lease.signal.aborted && !client.signal.aborted) { error = 'local_model_busy'; status = 409; sseError('local_model_busy', '本机模型被手动切换了，这条回复中断了'); }
        else if (!r.sawDone && !res.writableEnded) { error = 'engine_error'; status = 502; sseError('engine_error', '引擎的回复中途断了'); }
        else if (r.error) { error = 'engine_error'; status = 502; try { res.end(); } catch {} }
        else { try { res.end(); } catch {} }
      } else {
        const text = await readAll(up.res);
        let j = null;
        try { j = JSON.parse(text); } catch {}
        if (j) usage = parseUsage(j);
        ttftMs = Date.now() - tSend;
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      }
    } catch (e) {
      if (client.signal.aborted) { status = 499; error = 'client_closed'; }
      else if (lease.signal.aborted) { status = 409; error = fail(new LmError('local_model_busy', '本机模型被手动切换了，这条请求中断了')); }
      else { status = 502; error = fail(new LmError('engine_error', `连不上引擎：${e?.message || e}`)); warn(`转发给「${rec.id}」出错：${e?.message || e}`); }
    } finally {
      lease.release();
      record({ ...usage, ttftMs, queueMs, loadMs, status, ...(error ? { error } : {}) });
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'GET' && p === '/health') return sendJson(res, 200, { ok: true });
    const auth = String(req.headers.authorization || '');
    const given = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : String(req.headers['x-api-key'] || '').trim();
    if (!sameKey(given, deps.key())) return sendJson(res, 401, errJson('invalid_api_key', 'Key 不对'));
    if (req.method === 'GET' && p === '/v1/models') return sendJson(res, 200, { object: 'list', data: modelsList() });
    if (req.method === 'POST' && p === '/v1/chat/completions') return chat(req, res);
    const im = /^\/image\/([a-z0-9][a-z0-9._-]{0,63})\/(health|generate)$/i.exec(p);
    if (im && req.method === 'GET' && im[2] === 'health') return image.health(req, res, im[1]);
    if (im && req.method === 'POST' && im[2] === 'generate') return image.generate(req, res, im[1]);
    return sendJson(res, 404, errJson('not_found', `没有这个接口：${req.method} ${p}`));
  }

  return {
    get port() { return port; },
    get url() { return port ? `http://127.0.0.1:${port}/v1` : ''; },
    /** 图像模型的地址（发布给 Studio 的 baseUrl）：http://127.0.0.1:<端口>/image/<模型 id> */
    imageUrl(id) { return port ? `http://127.0.0.1:${port}/image/${id}` : ''; },
    /** 从 want 起找一个能听的端口（被占顺延，最多往后 50 个）。回真正听上的端口。 */
    async listen(want) {
      if (server) await this.close();
      for (let p = want; p < want + 50 && p <= 65535; p++) {
        const s = http.createServer((req, res) => { handle(req, res).catch((e) => { warn('路由出错：' + (e?.message || e)); if (!res.headersSent) sendJson(res, 500, errJson('server_error', '路由内部出错')); else try { res.end(); } catch {} }); });
        s.keepAliveTimeout = 65_000;
        s.headersTimeout = 70_000;
        s.requestTimeout = 0;
        s.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
        const ok = await new Promise((resolve) => {
          s.once('error', () => resolve(false));
          s.listen({ port: p, host: '127.0.0.1', exclusive: true }, () => resolve(true));
        });
        if (ok) { server = s; port = p; return p; }
      }
      throw new Error(`${want} 往后 50 个端口都被占了，模型路由起不来`);
    },
    async close() {
      const s = server;
      server = null; port = 0;
      if (!s) return;
      await new Promise((resolve) => { s.close(() => resolve()); for (const c of sockets) { try { c.destroy(); } catch {} } sockets.clear(); setTimeout(resolve, 2000).unref?.(); });
    },
  };
}
