#!/usr/bin/env node
// 假引擎：长得像 llama-server 的 OpenAI 兼容服务，测试与页面调试用（不碰显卡）。契约第 7 节。
//
//   node fake-engine.mjs --port 18xxx [--load-ms 3000] [--fail-load] [--name x] [--ctx 32768] [--vision]
//                        [--log 请求体记录.jsonl] [--life-min 10] [--delay-ms 20] [--error context|500]
//
// - 起来后 load-ms 内 /health 回 503（加载中），之后 200；--fail-load = 到点直接退出（模拟加载失败）。
// - /props 回 { default_generation_settings:{ n_ctx }, modalities:{ vision } }；/v1/models 回 --name。
// - /v1/chat/completions：流式按 delay-ms 一块吐「你好，这是假引擎。」，最后一块带 usage 与 timings；
//   带 tools 时第一次回一个 tool_calls；非流式回整段 JSON；请求体原样追加进 --log（测改写用）。
//   --error context = 回 llama-server 的「超出上下文」400；--error 500 = 回 500。
// - 收到 SIGTERM / 被结束即退出；自己活满 life-min 分钟（默认 10）自杀，防孤儿。

import http from 'node:http';
import { appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const flag = (k) => argv.includes('--' + k);

const port = Number(opt('port', '18080'));
const loadMs = Number(opt('load-ms', '3000'));
const failLoad = flag('fail-load');
const name = opt('name', 'fake-model');
const nCtx = Number(opt('ctx', '32768'));
const vision = flag('vision');
const logFile = opt('log', '');
const lifeMin = Number(opt('life-min', '10'));
const delayMs = Number(opt('delay-ms', '20'));
const errMode = opt('error', '');

const born = Date.now();
const TEXT = '你好，这是假引擎。';
let toolCallsDone = 0;

const ready = () => Date.now() - born >= loadMs;
const send = (res, status, obj, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function usageOf(promptN, outN) {
  return {
    usage: { prompt_tokens: promptN, completion_tokens: outN, total_tokens: promptN + outN },
    timings: { prompt_n: promptN, prompt_ms: promptN * 0.5, prompt_per_second: 2000, predicted_n: outN, predicted_ms: outN * 10, predicted_per_second: 100, cache_n: 0 },
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') {
    if (!ready()) return send(res, 503, { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } });
    return send(res, 200, { status: 'ok' });
  }
  if (req.method === 'GET' && url.pathname === '/props') return send(res, 200, { default_generation_settings: { n_ctx: nCtx }, modalities: { vision } });
  if (req.method === 'GET' && url.pathname === '/v1/models') return send(res, 200, { object: 'list', data: [{ id: name, object: 'model', owned_by: 'fake' }] });
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const raw = await readBody(req);
    if (logFile) { try { appendFileSync(logFile, raw.replace(/\r?\n/g, ' ') + '\n'); } catch {} }
    if (!ready()) return send(res, 503, { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } });
    let body = {};
    try { body = JSON.parse(raw); } catch { return send(res, 400, { error: { code: 400, message: 'bad json', type: 'invalid_request_error' } }); }
    if (errMode === 'context') return send(res, 400, { error: { code: 400, message: 'the request exceeds the available context size, try increasing it', type: 'exceed_context_size_error', n_prompt_tokens: 40000, n_ctx: nCtx } });
    if (errMode === '500') return send(res, 500, { error: { code: 500, message: 'fake engine exploded', type: 'server_error' } });
    const model = body.model || name;
    const promptN = Math.max(1, Math.round(raw.length / 4));
    const id = 'chatcmpl-fake-' + Date.now();
    const wantTool = Array.isArray(body.tools) && body.tools.length && toolCallsDone === 0;
    if (wantTool) toolCallsDone++;
    const chars = [...TEXT];
    if (!body.stream) {
      await sleep(delayMs * 2);
      const message = wantTool
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_fake_1', type: 'function', function: { name: body.tools[0]?.function?.name || 'tool', arguments: '{}' } }] }
        : { role: 'assistant', content: TEXT };
      return send(res, 200, { id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message, finish_reason: wantTool ? 'tool_calls' : 'stop' }], ...usageOf(promptN, chars.length) });
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    let gone = false;
    res.on('close', () => { gone = true; });
    const chunk = (delta, finish = null, extra = {}) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
    if (wantTool) {
      res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_fake_1', type: 'function', function: { name: body.tools[0]?.function?.name || 'tool', arguments: '{}' } }] }));
      await sleep(delayMs);
      res.write(chunk({}, 'tool_calls', usageOf(promptN, 5)));
      res.end('data: [DONE]\n\n');
      return;
    }
    res.write(chunk({ role: 'assistant', content: '' }));
    for (const ch of chars) {
      if (gone) return;
      await sleep(delayMs);
      res.write(chunk({ content: ch }));
    }
    res.write(chunk({}, 'stop', usageOf(promptN, chars.length)));
    res.end('data: [DONE]\n\n');
    return;
  }
  send(res, 404, { error: { code: 404, message: 'not found', type: 'not_found_error' } });
});

server.listen(port, '127.0.0.1', () => { console.log(`[fake-engine] ${name} 在 127.0.0.1:${port}，${loadMs} ms 后就绪`); });
server.on('error', (e) => { console.error('[fake-engine] 起不来：', e.message); process.exit(3); });

if (failLoad) setTimeout(() => { console.error('[fake-engine] 模拟加载失败'); process.exit(2); }, loadMs).unref();
setTimeout(() => { console.error('[fake-engine] 活满时限，自己退出'); process.exit(0); }, lifeMin * 60_000).unref();
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => process.exit(0));
