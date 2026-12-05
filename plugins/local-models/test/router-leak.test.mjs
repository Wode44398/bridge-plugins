// 回归（12-05 正式服 OOM）：postUpstream 给 AbortSignal.any 组合信号挂的 abort 监听，请求了结后必须摘掉。
// Node 会把挂着 abort 监听的组合信号钉在内部强引用集合里直到它触发；正常跑完的请求永远不触发，
// 不摘就把 onAbort → req → 回包 → chat() 作用域连同两份请求体一起钉死（长上下文每份几十 MB，半小时撑爆 4.7 GB 堆）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getEventListeners } from 'node:events';
import { postUpstream } from '../lib/router.mjs';

const listeners = (s) => getEventListeners(s, 'abort').length;
const waitClose = (req) => new Promise((r) => setImmediate(r)).then(() => new Promise((r) => setTimeout(r, 30)));

function engine() {
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers.accept === 'text/event-stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"x"}}]}\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        const t = JSON.stringify({ ok: true, got: Buffer.concat(chunks).length });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(t) });
        res.end(t);
      }
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}/v1/chat/completions` })));
}

const drain = (res) => new Promise((resolve) => { res.on('data', () => {}); res.on('end', resolve); res.on('close', resolve); });

test('非流式 / 流式回包读完后，组合信号上不再挂 abort 监听', async () => {
  const { srv, url } = await engine();
  try {
    for (const accept of ['application/json', 'text/event-stream']) {
      const a = new AbortController(), b = new AbortController();
      const signal = AbortSignal.any([a.signal, b.signal]);
      const up = await postUpstream(url, { headers: { 'content-type': 'application/json', accept }, body: JSON.stringify({ big: 'x'.repeat(1 << 20) }), signal });
      assert.equal(up.status, 200);
      assert.equal(listeners(signal), 1, '请求进行中监听要在（客户端断开得能中止）');
      await drain(up.res);
      await waitClose();
      assert.equal(listeners(signal), 0, `${accept}：回包读完后监听没摘`);
    }
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

test('连不上引擎：报错后也摘掉监听', async () => {
  const a = new AbortController(), b = new AbortController();
  const signal = AbortSignal.any([a.signal, b.signal]);
  await assert.rejects(postUpstream('http://127.0.0.1:1/v1/chat/completions', { headers: {}, body: '{}', signal }));
  await waitClose();
  assert.equal(listeners(signal), 0);
});

test('客户端断开仍能中止在途请求', async () => {
  const srv = http.createServer(() => {});   // 永不回包
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const a = new AbortController(), b = new AbortController();
    const signal = AbortSignal.any([a.signal, b.signal]);
    const p = postUpstream(`http://127.0.0.1:${srv.address().port}/x`, { headers: {}, body: '{}', signal });
    setTimeout(() => a.abort(), 50);
    await assert.rejects(p, (e) => e.name === 'AbortError');
    await waitClose();
    assert.equal(listeners(signal), 0);
  } finally { srv.closeAllConnections?.(); srv.close(); }
});
