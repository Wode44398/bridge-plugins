// 图像模型经路由：/image/<id>/health 各状态、/generate 按需加载 + 流式转发 + 请求记录、server.py 忙时 409、客户端断开、
// 和文本模型抢一个显卡槽（文本在跑 → 要图像：等文本在途清零再换；图像在生成 → 要文本：等它做完）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { renameSync } from 'node:fs';
import path from 'node:path';
import { makeImageRig, genBody, IMAGE_MODEL_ID } from './image-helpers.mjs';
import { sleep, sseContent } from './helpers.mjs';
import { readKey } from '../lib/engines/qwen-image.mjs';

test('health：没加载 → unloaded；加载中 → starting/loading；已加载 → 代理 server.py（带 managed）；缺文件 → error', async () => {
  const rig = await makeImageRig({ fake: { loadMs: 900 } });
  try {
    const h0 = await rig.health();
    assert.deepEqual({ service: h0.service, state: h0.state, phase: h0.phase }, { service: 'bridge-qwen-image', state: 'unloaded', phase: 'idle' });
    // Key 不对 401；不是图像模型 404
    assert.equal((await fetch(`${rig.imgBase}/health`)).status, 401);
    assert.equal((await fetch(`${rig.base}/image/nope/health`, { headers: rig.auth })).status, 404);

    rig.supervisor.load(IMAGE_MODEL_ID);
    let loading = null;
    for (let i = 0; i < 40 && !loading; i++) { await sleep(50); const h = await rig.health(); if (h.phase === 'loading') loading = h; }
    assert.ok(loading, '加载中要回 phase:loading');
    assert.equal(loading.state, 'starting');
    assert.equal(typeof loading.pct, 'number');
    assert.equal(loading.steps, 0);
    let on = null;
    for (let i = 0; i < 60 && !on; i++) { await sleep(100); const h = await rig.health(); if (h.state === 'ready') on = h; }
    assert.ok(on, '加载好后要回 server.py 的 ready');
    assert.equal(on.managed, 'local-models');
    assert.equal(on.gpu, 'Fake GPU');
    assert.equal(on.settings.cpuThreads, 4, '起之前按登记的启动参数写了 settings.json');
    assert.ok(on.pid > 0);
    // 台账记的是 server.py 自己的进程号（/health 的 pid）
    assert.equal(rig.state.get().procs[0].pid, on.pid);

    await rig.supervisor.unload();
    // 缺文件
    renameSync(path.join(rig.home, 'model', '.verified.json'), path.join(rig.home, 'model', 'x.json'));
    const he = await rig.health();
    assert.equal(he.state, 'error');
    assert.match(he.error, /缺文件/);
    renameSync(path.join(rig.home, 'model', 'x.json'), path.join(rig.home, 'model', '.verified.json'));
  } finally { await rig.close(); }
});

test('generate：按需加载 → 出图；请求记录（studio、图像、宽高步数张数）；图像模型不进 /v1/models、聊天接口点名它回 400', async () => {
  const rig = await makeImageRig({ fake: { loadMs: 300 } });
  try {
    const r = await rig.generate(genBody({ width: 768, height: 512, steps: 6, count: 2 }));
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.images.length, 2);
    assert.equal(Buffer.from(j.images[0].image, 'base64').subarray(1, 4).toString(), 'PNG');
    const rec = rig.reqlog.list(1)[0];
    assert.equal(rec.who, 'studio');
    assert.equal(rec.kind, 'image');
    assert.equal(rec.model, IMAGE_MODEL_ID);
    assert.deepEqual([rec.width, rec.height, rec.steps, rec.count], [768, 512, 6, 2]);
    assert.equal(rec.status, 200);
    assert.ok(rec.loadMs > 0, '这次是按需加载的');
    assert.equal(rec.inT, null);
    assert.equal(rig.supervisor.snapshot().current.inflight, 0);
    assert.equal(rig.supervisor.snapshot().current.kind, 'image');

    const list = await (await fetch(`${rig.base}/v1/models`, { headers: rig.auth })).json();
    assert.ok(!list.data.some((m) => m.id === IMAGE_MODEL_ID));
    const c = await rig.chat({ model: IMAGE_MODEL_ID, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(c.status, 400);

    // 按需加载关着、没加载 → 409（Studio 认的 { error:'一句话' }）
    await rig.supervisor.unload();
    rig.pol.autoLoad = false;
    const r2 = await rig.generate(genBody());
    assert.equal(r2.status, 409);
    const e2 = await r2.json();
    assert.equal(typeof e2.error, 'string');
    assert.equal(e2.type, 'local_model_not_loaded');
  } finally { await rig.close(); }
});

test('generate 流式转发：请求体边收边转（几 MB 的参考图分两段发，第一段先到 server.py）、几 MB 的回包原样转回', async () => {
  const rig = await makeImageRig({ fake: { loadMs: 100, padKb: 3000 } });
  try {
    rig.supervisor.load(IMAGE_MODEL_ID);
    for (let i = 0; i < 60 && rig.supervisor.snapshot().current?.phase !== 'on'; i++) await sleep(100);
    const big = Buffer.alloc(5 * 1024 * 1024, 7).toString('base64');   // 约 6.7 MB 的 base64
    const body = Buffer.from(JSON.stringify(genBody({ images: [big], steps: 3 })));
    const cut = Math.floor(body.length / 2);
    let part2At = 0;
    const res = await new Promise((resolve, reject) => {
      const u = new URL(`${rig.imgBase}/generate`);
      const req = http.request(u, { method: 'POST', headers: { ...rig.auth, 'x-bridge-agent': 'studio', 'content-type': 'application/json', 'content-length': body.length } }, (r) => {
        const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => resolve({ status: r.statusCode, buf: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.write(body.subarray(0, cut));
      setTimeout(() => { part2At = Date.now(); req.end(body.subarray(cut)); }, 600);
    });
    assert.equal(res.status, 200);
    const j = JSON.parse(res.buf.toString('utf8'));
    assert.ok(Buffer.from(j.images[0].image, 'base64').length > 3000 * 1024, '回包里的大图完整');
    // server.py 收到第一个字节早于客户端发第二段：没有先收齐再转
    const port = rig.supervisor.current().port;
    const last = await (await fetch(`http://127.0.0.1:${port}/debug/last`, { headers: { authorization: 'Bearer ' + readKey(rig.home) } })).json();
    assert.equal(last.bytes, body.length);
    assert.equal(last.images, 1);
    assert.ok(last.firstByteAt < part2At, `第一个字节 ${last.firstByteAt} 应早于第二段 ${part2At}`);
    // 请求记录：参数在参考图后面也认得出
    assert.equal(rig.reqlog.list(1)[0].steps, 3);
  } finally { await rig.close(); }
});

test('server.py 正忙 → 409 原样；客户端断开 → 中止转发、记 499、在途清零；生成期间 current.gen 记着第几步', async () => {
  const rig = await makeImageRig({ fake: { loadMs: 100, stepMs: 40 } });
  try {
    rig.supervisor.load(IMAGE_MODEL_ID);
    for (let i = 0; i < 60 && rig.supervisor.snapshot().current?.phase !== 'on'; i++) await sleep(100);
    const p1 = rig.generate(genBody({ steps: 20 }));
    await sleep(250);
    const r2 = await rig.generate(genBody({ steps: 2 }));
    assert.equal(r2.status, 409);
    assert.match((await r2.json()).error, /busy/i);
    await sleep(300);
    const gen = rig.supervisor.snapshot().current.gen;
    assert.ok(gen && gen.who === 'studio' && gen.steps === 20 && gen.step > 0, JSON.stringify(gen));
    assert.equal((await p1).status, 200);
    assert.equal(rig.supervisor.snapshot().current.gen, undefined, '出完图 gen 清掉');

    const ac = new AbortController();
    const p3 = rig.generate(genBody({ steps: 30 }), { signal: ac.signal }).catch((e) => e);
    await sleep(300);
    ac.abort();
    await p3;
    for (let i = 0; i < 30 && rig.reqlog.list(1)[0].status !== 499; i++) await sleep(50);
    assert.equal(rig.reqlog.list(1)[0].status, 499);
    assert.equal(rig.supervisor.snapshot().current.inflight, 0);
  } finally { await rig.close(); }
});

test('抢槽：文本在回 → 要图像：等文本做完再卸载、起图像；排队期间 health 回 queued', async () => {
  const rig = await makeImageRig({ text: [{ id: 'txt', loadMs: 100, delayMs: 150 }], fake: { loadMs: 200 } });
  try {
    // 文本先跑起来，发一条慢的流式请求（9 块 × 150 ms）
    const tr = rig.chat({ model: 'txt', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    let textDoneAt = 0;
    const tp = tr.then(async (r) => { const t = await r.text(); textDoneAt = Date.now(); return t; });
    for (let i = 0; i < 60 && !(rig.supervisor.snapshot().current?.id === 'txt' && rig.supervisor.snapshot().current.inflight); i++) await sleep(50);
    const ip = rig.generate(genBody({ steps: 3 }));
    await sleep(150);
    const hq = await rig.health();
    // 排队快照：busy 是条数，busyWho 是谁占着，busyImage = 在途里有没有图像生成
    const q = rig.supervisor.snapshot().queue;
    assert.equal(q.busy, 1);
    assert.deepEqual(q.busyWho, ['claude']);
    assert.equal(q.busyImage, false);
    assert.equal(q.who, 'studio');
    assert.equal(hq.state, 'starting');
    assert.equal(hq.phase, 'queued');
    assert.match(hq.note, /txt/);
    const ir = await ip;
    assert.equal(ir.status, 200);
    assert.equal(sseContent(await tp), '你好，这是假引擎。', '文本那条没被打断');
    // 文本那条在路由上的记录：200、没有错；文本引擎是在它记完（放行的 lease 还回来）之后才停的
    const tRec = rig.reqlog.list(5).find((x) => x.model === 'txt');
    assert.equal(tRec.status, 200);
    assert.equal(tRec.error, undefined);
    const stop = rig.eng.stops[0];
    assert.ok(stop && stop.at >= tRec.t - 20 && textDoneAt > 0, `文本引擎在它的请求做完后才停（停 ${stop?.at}，记录 ${tRec.t}）`);
    assert.equal(rig.supervisor.snapshot().current.id, IMAGE_MODEL_ID);
    const rec = rig.reqlog.list(1)[0];
    assert.equal(rec.kind, 'image');
    assert.ok(rec.queueMs > 0, '记下了排队时间');
  } finally { await rig.close(); }
});

test('抢槽：图像在生成 → 要文本：等这张图出完再换；换完 server.py 退了', async () => {
  const rig = await makeImageRig({ text: [{ id: 'txt', loadMs: 100 }], fake: { loadMs: 100, stepMs: 50 } });
  try {
    rig.supervisor.load(IMAGE_MODEL_ID);
    for (let i = 0; i < 60 && rig.supervisor.snapshot().current?.phase !== 'on'; i++) await sleep(100);
    const imgPid = rig.supervisor.current().handle.pid;
    let imageDoneAt = 0;
    const ip = rig.generate(genBody({ steps: 20 })).then(async (r) => { const j = await r.json(); imageDoneAt = Date.now(); return { status: r.status, j }; });
    await sleep(200);
    const trP = rig.chat({ model: 'txt', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    await sleep(150);
    const q = rig.supervisor.snapshot().queue;
    assert.deepEqual([q.busy, q.busyWho, q.busyImage, q.who], [1, ['studio'], true, 'claude']);
    const tr = await trP;
    const text = await tr.text();
    assert.equal(sseContent(text), '你好，这是假引擎。');
    const img = await ip;
    assert.equal(img.status, 200, '图像那张没被打断');
    assert.ok(rig.eng.starts[0].at >= imageDoneAt - 50, `文本引擎在图出完后才起（起 ${rig.eng.starts[0].at}，图出完 ${imageDoneAt}）`);
    const { alive } = await import('../lib/proc.mjs');
    for (let i = 0; i < 30 && alive(imgPid); i++) await sleep(100);
    assert.equal(alive(imgPid), false, '图像服务经 /shutdown 退了');
    assert.equal(rig.supervisor.snapshot().current.id, 'txt');
  } finally { await rig.close(); }
});

test('手动「现在就换」：图像正在生成时中止转发（回 409），server.py 也立刻按 PID 结束（不等这张画完）', async () => {
  const rig = await makeImageRig({ text: [{ id: 'txt', loadMs: 100 }], fake: { loadMs: 100, stepMs: 300 } });
  try {
    rig.supervisor.load(IMAGE_MODEL_ID);
    for (let i = 0; i < 60 && rig.supervisor.snapshot().current?.phase !== 'on'; i++) await sleep(100);
    const ip = rig.generate(genBody({ steps: 20 }));
    await sleep(250);
    const tp = rig.chat({ model: 'txt', messages: [{ role: 'user', content: 'hi' }] });
    await sleep(100);
    const imgPid = rig.supervisor.current().handle.pid;
    const t0 = Date.now();
    rig.supervisor.forceSwitch();
    const ir = await ip;
    assert.equal(ir.status, 409);
    assert.match((await ir.json()).error, /切换或卸载/);
    const tr = await tp;
    assert.equal(tr.status, 200);
    // 20 步 × 300 ms（6 秒）的图还没画完就换过去了：server.py 被强制结束，没等它，也没挂「正在生成」的提示
    assert.ok(Date.now() - t0 < 4000, `换过去用了 ${Date.now() - t0} 毫秒`);
    const { alive } = await import('../lib/proc.mjs');
    assert.equal(alive(imgPid), false);
    assert.equal(rig.notices.has('image-busy'), false);
    assert.equal(rig.supervisor.snapshot().current.id, 'txt');
  } finally { await rig.close(); }
});

test('加载中移除（连文件删）：先取消加载、等引擎进程退了再删；只删安装标记里列的项', async () => {
  const rig = await makeImageRig({ fake: { loadMs: 30_000 } });
  try {
    const { writeFileSync, existsSync } = await import('node:fs');
    const { registerApi } = await import('../lib/api.mjs');
    const { alive } = await import('../lib/proc.mjs');
    // 当成本插件装的：写安装标记（done）
    writeFileSync(path.join(rig.home, '.local-models-install.json'), JSON.stringify({ by: 'local-models', items: ['venv', 'model', 'settings.json', 'runtime.key'], done: true }));
    writeFileSync(path.join(rig.home, 'mine.txt'), '用户自己的');
    const routes = new Map();
    const ctx = { log() {}, warn() {}, route: (m, p, h) => routes.set(`${m} ${p}`, h), http: { host: () => true, json: (res, s, o) => { res.status = s; res.body = o; res.headersSent = true; }, body: async (r) => r.body } };
    registerApi(ctx, { registry: rig.registry, supervisor: rig.supervisor, paths: rig.paths, publish() {}, refresh() {}, view: async (m) => m });
    rig.supervisor.load(IMAGE_MODEL_ID);
    for (let i = 0; i < 50 && !rig.supervisor.current()?.handle; i++) await sleep(100);
    const pid = rig.supervisor.current().handle.pid;
    assert.equal(rig.supervisor.snapshot().current.phase, 'loading');
    const res = { status: 0, body: null, headersSent: false };
    await routes.get('POST /api/plugin/local-models/models/remove')({ body: { id: IMAGE_MODEL_ID, deleteFiles: true }, on() {} }, res, new URL('http://x/'));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(alive(pid), false, '删文件之前引擎进程已经退了');
    assert.equal(res.body.filesKept, false);
    assert.ok(!existsSync(path.join(rig.home, 'model')) && !existsSync(path.join(rig.home, 'venv')));
    assert.ok(existsSync(path.join(rig.home, 'mine.txt')), '标记里没列的不删');
    assert.ok(!existsSync(path.join(rig.home, '.local-models-install.json')));
    assert.equal(rig.supervisor.snapshot().current, null);
  } finally { await rig.close(); }
});
