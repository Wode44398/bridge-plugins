// 路由 + 调度：流式加载期保活、非流式等待与 503、排队切换、空闲卸载、手动强切、客户端断开、错误类型、请求记录。
// 引擎用 test/fake-engine.mjs（普通子进程，测完收掉）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { makeRig, sseContent, sseErrors, sleep } from './helpers.mjs';

const TEXT = '你好，这是假引擎。';

test('鉴权、/health、/v1/models、不认识的模型', async () => {
  const rig = await makeRig({ models: [{ id: 'a', aliases: ['old-a'] }] });
  try {
    assert.deepEqual(await (await fetch(`${rig.base}/health`)).json(), { ok: true });
    const r401 = await fetch(`${rig.base}/v1/models`);
    assert.equal(r401.status, 401);
    const r = await fetch(`${rig.base}/v1/models`, { headers: { 'x-api-key': rig.key } });
    const j = await r.json();
    assert.equal(j.object, 'list');
    assert.deepEqual(j.data.map((x) => [x.id, x.owned_by, x.state]), [['a', 'local', 'idle']]);
    const r404 = await rig.call({ model: 'nope', messages: [] });
    assert.equal(r404.status, 404);
    assert.equal((await r404.json()).error.type, 'model_not_found');
    const other = await fetch(`${rig.base}/v1/embeddings`, { method: 'POST', headers: { authorization: `Bearer ${rig.key}` } });
    assert.equal(other.status, 404);
    assert.equal((await other.json()).error.type, 'not_found');
  } finally { await rig.close(); }
});

test('流式：加载期间先回 200 + 保活注释，就绪后接上引擎的流；别名也认；请求记录带 token 与速度', async () => {
  const rig = await makeRig({ models: [{ id: 'a', loadMs: 1200, aliases: ['old-a'] }], keepaliveMs: 200 });
  try {
    const t0 = Date.now();
    const r = await rig.call({ model: 'old-a', stream: true, messages: [{ role: 'user', content: 'hi' }] }, { headers: { 'x-bridge-agent': 'claude' } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/event-stream/);
    const text = await r.text();
    assert.ok(Date.now() - t0 >= 1000, '要等加载');
    const comments = text.split('\n').filter((l) => l.startsWith(': '));
    assert.ok(comments.length >= 2, `至少两行保活注释，实际：${comments.join(' | ')}`);
    assert.ok(comments.some((c) => /^: (loading \d+%|queued \d+s)$/.test(c)));
    assert.equal(sseContent(text), TEXT);
    assert.match(text, /data: \[DONE\]/);
    const rec = rig.reqlog.list(1)[0];
    assert.equal(rec.who, 'claude');
    assert.equal(rec.model, 'a');
    assert.equal(rec.status, 200);
    assert.ok(rec.loadMs > 500, `loadMs=${rec.loadMs}`);
    assert.equal(rec.outT, [...TEXT].length);
    assert.ok(rec.inT > 0);
    assert.equal(rec.genTps, 100);
    assert.equal(rec.pfTps, 2000);
    assert.ok(rec.ttftMs >= 0);
    assert.equal(rig.reqlog.today().n, 1);
    // 落盘
    assert.ok(readFileSync(rig.paths.requests, 'utf8').includes('"who":"claude"'));
    // 第二次：已就绪，直接转发，没有注释
    const r2 = await rig.call({ model: 'a', stream: true, messages: [] }, { headers: { 'x-bridge-agent': 'dimensio', 'x-bridge-role': 'sub' } });
    const t2 = await r2.text();
    assert.ok(!t2.includes('\n: ') && !t2.startsWith(': '));
    assert.equal(sseContent(t2), TEXT);
    const rec2 = rig.reqlog.list(1)[0];
    assert.equal(rec2.who, 'dimensio');
    assert.equal(rec2.sub, true);
    assert.equal(rec2.loadMs, 0);
  } finally { await rig.close(); }
});

test('非流式：等不到就 503 + Retry-After: 20；就绪后正常转发', async () => {
  const rig = await makeRig({ models: [{ id: 'a', loadMs: 1500 }], nonStreamWaitMs: 400 });
  try {
    const r = await rig.call({ model: 'a', messages: [] });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '20');
    const j = await r.json();
    assert.equal(j.error.type, 'local_model_loading');
    assert.equal(j.error.code, 'local_model_loading');
    // 加载照常进行
    for (let i = 0; i < 40 && rig.supervisor.modelState('a') !== 'on'; i++) await sleep(100);
    assert.equal(rig.supervisor.modelState('a'), 'on');
    const ok = await rig.call({ model: 'a', messages: [] });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).choices[0].message.content, TEXT);
  } finally { await rig.close(); }
});

test('排队切换：在途请求做完才卸载；新模型就绪后放行排队的', async () => {
  const rig = await makeRig({ models: [{ id: 'a', loadMs: 200, delayMs: 120 }, { id: 'b', loadMs: 200 }], keepaliveMs: 200 });
  try {
    // 先把 a 加载好
    await (await rig.call({ model: 'a', messages: [] })).json();
    const pA = rig.call({ model: 'a', stream: true, messages: [] }).then(async (r) => ({ text: await r.text(), end: Date.now() }));
    await sleep(250);  // a 正在吐字
    assert.equal(rig.supervisor.snapshot().current.inflight, 1);
    const pB = rig.call({ model: 'b', stream: true, messages: [] }, { headers: { 'x-bridge-agent': 'dimensio' } }).then(async (r) => ({ text: await r.text(), end: Date.now() }));
    await sleep(200);
    const snap = rig.supervisor.snapshot();
    assert.equal(snap.current.id, 'a', '在途请求没做完，a 不能卸');
    assert.equal(snap.queue.to, 'b');
    assert.equal(snap.queue.who, 'dimensio');
    assert.equal(snap.queue.busy, 1);
    const [A, B] = await Promise.all([pA, pB]);
    assert.equal(sseContent(A.text), TEXT, 'a 的回复完整');
    assert.equal(sseErrors(A.text).length, 0);
    assert.equal(sseContent(B.text), TEXT);
    assert.ok(B.text.startsWith(': '), 'b 排队期间先回保活注释');
    const stopA = rig.eng.stops[0];
    assert.ok(stopA.at >= A.end - 50, '卸载发生在 a 的请求结束之后');
    assert.equal(rig.supervisor.current().id, 'b');
  } finally { await rig.close(); }
});

test('排队超时 → queue_timeout；自动切换关着 → local_model_busy；按需加载关着 → local_model_not_loaded', async () => {
  const rig = await makeRig({ models: [{ id: 'a', loadMs: 100, delayMs: 200 }, { id: 'b', loadMs: 100 }], policy: { queueMaxMinutes: 0.005 } });
  try {
    await (await rig.call({ model: 'a', messages: [] })).json();
    const pA = rig.call({ model: 'a', stream: true, messages: [] }).then((r) => r.text());   // 约 2 秒
    await sleep(200);
    const r = await rig.call({ model: 'b', messages: [] });
    assert.equal(r.status, 504);
    assert.equal((await r.json()).error.type, 'queue_timeout');
    await pA;
    rig.pol.autoSwitch = false;
    const busy = await rig.call({ model: 'b', messages: [] });
    assert.equal(busy.status, 409);
    const bj = await busy.json();
    assert.equal(bj.error.type, 'local_model_busy');
    assert.match(bj.error.message, /本机正在跑「a」/);
    await rig.supervisor.unload();
    rig.pol.autoLoad = false;
    const nl = await rig.call({ model: 'b', messages: [] });
    assert.equal(nl.status, 409);
    assert.equal((await nl.json()).error.type, 'local_model_not_loaded');
  } finally { await rig.close(); }
});

test('空闲卸载：最后一个请求结束后到点卸载', async () => {
  const rig = await makeRig({ models: [{ id: 'a', loadMs: 100 }], policy: { idleMinutes: 0.01 } });   // 0.6 秒
  try {
    await (await rig.call({ model: 'a', messages: [] })).json();
    assert.equal(rig.supervisor.modelState('a'), 'on');
    await sleep(300);
    assert.equal(rig.supervisor.modelState('a'), 'on', '还没到点');
    await sleep(900);
    assert.equal(rig.supervisor.current(), null, '到点卸载');
    assert.equal(rig.eng.stops.length, 1);
  } finally { await rig.close(); }
});

test('手动强切：中止在途请求，切换马上进行', async () => {
  const rig = await makeRig({ models: [{ id: 'a', loadMs: 100, delayMs: 300 }, { id: 'b', loadMs: 100 }], keepaliveMs: 200 });
  try {
    await (await rig.call({ model: 'a', messages: [] })).json();
    const pA = rig.call({ model: 'a', stream: true, messages: [] }).then((r) => r.text());
    await sleep(300);
    const pB = rig.call({ model: 'b', stream: true, messages: [] }).then((r) => r.text());
    await sleep(200);
    assert.equal(rig.supervisor.current().id, 'a');
    const t = Date.now();
    rig.supervisor.forceSwitch();
    const [A, B] = await Promise.all([pA, pB]);
    assert.ok(Date.now() - t < 2500, '不用等 a 吐完（要 3 秒）');
    const errs = sseErrors(A);
    assert.equal(errs[0]?.type, 'local_model_busy', 'a 的流收到一条中断的错误');
    assert.match(A, /data: \[DONE\]/);
    assert.equal(sseContent(B), TEXT);
    assert.equal(rig.supervisor.current().id, 'b');
  } finally { await rig.close(); }
});

test('客户端断开：排队等待被撤掉、在途计数归零', async () => {
  const rig = await makeRig({ models: [{ id: 'a', loadMs: 100, delayMs: 300 }, { id: 'b', loadMs: 100 }], keepaliveMs: 200 });
  try {
    await (await rig.call({ model: 'a', messages: [] })).json();
    // 在途中断开
    const ac = new AbortController();
    const r = await rig.call({ model: 'a', stream: true, messages: [] }, { signal: ac.signal });
    await sleep(400);
    assert.equal(rig.supervisor.snapshot().current.inflight, 1);
    ac.abort();
    try { await r.text(); } catch {}
    for (let i = 0; i < 20 && rig.supervisor.snapshot().current.inflight; i++) await sleep(50);
    assert.equal(rig.supervisor.snapshot().current.inflight, 0);
    // 排队中断开：先占住 a，再让 b 排队，然后断开 b
    const pA = rig.call({ model: 'a', stream: true, messages: [] }).then((x) => x.text());
    await sleep(200);
    const ac2 = new AbortController();
    const rb = rig.call({ model: 'b', stream: true, messages: [] }, { signal: ac2.signal }).then((x) => x.text()).catch(() => 'aborted');
    await sleep(400);
    assert.equal(rig.supervisor._queue().length, 1);
    ac2.abort();
    await rb;
    for (let i = 0; i < 20 && rig.supervisor._queue().length; i++) await sleep(50);
    assert.equal(rig.supervisor._queue().length, 0, '断开的排队请求被撤掉');
    await pA;
    assert.equal(rig.supervisor.current().id, 'a', '没人要 b 了，不切换');
    const last = rig.reqlog.list(5);
    assert.ok(last.some((x) => x.status === 499), '记一条客户端断开');
  } finally { await rig.close(); }
});

test('引擎说超出上下文 → 400 context_length_exceeded；引擎 500 → 502 engine_error；流式中途失败写 error 再 [DONE]', async () => {
  const rig = await makeRig({ models: [{ id: 'c', loadMs: 100, args: ['--error', 'context'], ctx: 131072 }, { id: 'e', loadMs: 100, args: ['--error', '500'] }, { id: 'f', loadMs: 500, args: ['--fail-load'] }], keepaliveMs: 100 });
  try {
    const r = await rig.call({ model: 'c', messages: [] });
    assert.equal(r.status, 400);
    const j = await r.json();
    assert.equal(j.error.type, 'context_length_exceeded');
    assert.match(j.error.message, /128k/);
    const r2 = await rig.call({ model: 'e', messages: [] });
    assert.equal(r2.status, 502);
    assert.equal((await r2.json()).error.type, 'engine_error');
    // 加载失败：流式先回了头，之后写错误事件
    const r3 = await rig.call({ model: 'f', stream: true, messages: [] });
    assert.equal(r3.status, 200);
    const t3 = await r3.text();
    assert.equal(sseErrors(t3)[0]?.type, 'local_model_unavailable');
    assert.match(t3, /data: \[DONE\]\s*$/);
    // 非流式加载失败：非 200
    const r4 = await rig.call({ model: 'f', messages: [] });
    assert.equal(r4.status, 502);
    assert.equal((await r4.json()).error.type, 'local_model_unavailable');
  } finally { await rig.close(); }
});

test('转发前按模板改写请求体（引擎收到的就是改好的）', async () => {
  const rig = await makeRig({ models: [{ id: 'a', loadMs: 50 }] });
  try {
    const log = path.join(rig.tmp.dir, 'body.jsonl');
    rig.registry.patchModel('a', { command: { ...rig.registry.model('a').command, args: ['--log', log] }, sampling: { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0 } });
    await (await rig.call({ model: 'a', reasoning_effort: 'high', messages: [{ role: 'user', content: 'x' }] })).json();
    assert.ok(existsSync(log));
    const got = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').pop());
    assert.equal(got.chat_template_kwargs.reasoning_effort, 'xhigh');
    assert.equal(got.reasoning_effort, undefined);
    assert.equal(got.temperature, 1);
    assert.equal(got.top_k, 20);
  } finally { await rig.close(); }
});
