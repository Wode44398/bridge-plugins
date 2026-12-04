import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createQuickstart, benchViaRouter, STEPS } from '../lib/quickstart.mjs';
import { tmp, sleep, fakeServer } from './setup-helpers.mjs';

function fakeEnv(dir, over = {}) {
  const calls = []; const pushed = [];
  let engines = []; const models = []; const dl = new Map();
  const env = {
    file: path.join(dir, 'quickstart.json'),
    push: (s) => pushed.push(s),
    doctor: async () => ({ tier: '24g', tierLabel: '24 GB 显卡', checks: [{ id: 'os', title: '系统', ok: 'ok', value: 'x' }], hw: { gpu: { vendor: 'nvidia' } } }),
    engines: () => engines,
    smoke: async () => ({ ok: true }),
    installEngine: async ({ onProgress }) => { calls.push('install'); onProgress?.({ pct: 50, note: '下载中' }); const e = { id: 'llamacpp-b1-cuda', kind: 'llamacpp', version: 'b1', backend: 'cuda' }; engines = [e]; return e; },
    recommend: () => ({ default: { id: 'qwen3.8-27b', label: 'Qwen3.8 27B', size: 2e10 } }),
    models: () => models,
    fileExists: (p) => !!p,
    queueDownload: async () => { calls.push('queue'); dl.set('d1', { id: 'd1', state: 'running', pct: 0 }); setTimeout(() => dl.set('d1', { id: 'd1', state: 'running', pct: 50, bps: 1 << 20 }), 50); setTimeout(() => dl.set('d1', { id: 'd1', state: 'done', pct: 100 }), 1300); return 'd1'; },
    download: (id) => dl.get(id),
    registerFromDownload: async (e) => { calls.push('register'); const m = { id: e.id, label: e.label, kind: 'llamacpp', files: { model: 'x.gguf' }, agents: [] }; models.push(m); return m; },
    load: async () => { calls.push('load'); },
    bench: async () => ({ ttft: 400, prefill: 2000, decode: 95.4 }),
    accept: async () => ({ pass: true, results: [{ id: 'tool', title: '调用工具', pass: true }] }),
    setAgents: async (id, a) => { calls.push(`agents:${a.join(',')}`); },
    ...over,
  };
  return { env, calls, pushed, models };
}
async function until(qs, fn, ms = 8000) { const t0 = Date.now(); while (!fn(qs.snapshot())) { if (Date.now() - t0 > ms) throw new Error('等不到：' + JSON.stringify(qs.snapshot().steps.map((s) => `${s.id}:${s.state}`))); await sleep(30); } return qs.snapshot(); }

test('一路走完：体检 → 装引擎 → 下模型 → 加载 → 测速 → 验收 → 勾给 Claude 和 dimensio；状态落盘、推页面', async () => {
  const t = tmp();
  try {
    const f = fakeEnv(t.dir);
    const qs = createQuickstart(f.env);
    qs.start();
    const s = await until(qs, (x) => !x.running && x.doneAt);
    assert.deepEqual(s.steps.map((x) => x.state), ['done', 'done', 'done', 'done', 'done', 'done', 'done']);
    assert.deepEqual(f.calls, ['install', 'queue', 'register', 'load', 'agents:claude,dimensio']);
    assert.match(s.steps.find((x) => x.id === 'bench').note, /首字 0\.4 秒，生成 95 字\/秒/);
    assert.ok(f.pushed.some((p) => (p.steps.find((x) => x.id === 'model').note || '').includes('50%')));
    assert.equal(JSON.parse(readFileSync(f.env.file, 'utf8')).modelId, 'qwen3.8-27b');
    assert.equal(STEPS.length, 7);
  } finally { t.cleanup(); }
});

test('已有能用的引擎、已有登记的模型：跳过', async () => {
  const t = tmp();
  try {
    const f = fakeEnv(t.dir, { engines: () => [{ id: 'e', kind: 'llamacpp', version: 'b11435', backend: 'cuda' }] });
    f.models.push({ id: 'qwen3.8-27b', label: 'Qwen3.8 27B', kind: 'llamacpp', files: { model: 'E:/LLM/x.gguf' }, meta: { source: { hub: 'migrate' } } });
    const qs = createQuickstart(f.env);
    qs.start();
    const s = await until(qs, (x) => !x.running && x.doneAt);
    assert.equal(s.steps.find((x) => x.id === 'engine').state, 'skip');
    assert.equal(s.steps.find((x) => x.id === 'model').state, 'skip');
    assert.ok(!f.calls.includes('install') && !f.calls.includes('queue'));
  } finally { t.cleanup(); }
});

test('出错停在那一步、给修法；修好后再点从这一步接着来', async () => {
  const t = tmp();
  try {
    let fail = true;
    const f = fakeEnv(t.dir, {
      installEngine: async () => { if (fail) { const e = new Error('llama.cpp 装不上：cuda——没认出显卡；cpu——下载失败'); throw e; } return { id: 'x', kind: 'llamacpp', version: 'b1', backend: 'cpu' }; },
    });
    const qs = createQuickstart(f.env);
    qs.start();
    let s = await until(qs, (x) => !x.running && x.error);
    assert.equal(s.error.step, 'engine'); assert.match(s.error.text, /装不上/); assert.ok(s.error.fix);
    assert.equal(s.steps[0].state, 'done'); assert.equal(s.steps[1].state, 'fail'); assert.equal(s.state, 'fail'); assert.match(s.steps[1].error, /装不上/); assert.ok(s.steps[1].fix); assert.equal(s.steps[2].state, 'todo');
    // 进程重启后接着来（读落盘的状态）
    fail = false;
    const qs2 = createQuickstart(f.env);
    assert.equal(qs2.snapshot().steps[1].state, 'fail');
    qs2.start();
    s = await until(qs2, (x) => !x.running && x.doneAt);
    assert.equal(s.error, null);
  } finally { t.cleanup(); }
});

test('体检过不去（磁盘写不进）：停在体检；验收没全过只标黄、不算失败；可以取消', async () => {
  const t = tmp();
  try {
    const f = fakeEnv(t.dir, { doctor: async () => ({ tier: 'cpu', checks: [{ id: 'disk', title: '模型存放位置', ok: 'fail', value: 'D:\\x（写不进去）', fix: '换一个目录' }] }) });
    const qs = createQuickstart(f.env);
    qs.start();
    const s = await until(qs, (x) => !x.running && x.error);
    assert.equal(s.error.step, 'doctor'); assert.equal(s.error.fix, '换一个目录');

    const t2 = tmp();
    try {
      const g = fakeEnv(t2.dir, { accept: async () => ({ pass: false, results: [{ id: 'tool', title: '调用工具', pass: false }, { id: 'writing', title: '中文写作', pass: true }] }) });
      const q2 = createQuickstart(g.env);
      q2.start();
      const s2 = await until(q2, (x) => !x.running && x.doneAt);
      const a = s2.steps.find((x) => x.id === 'accept');
      assert.equal(a.state, 'done'); assert.equal(a.warn, true); assert.match(a.note, /1\/2 题过了（调用工具没过）/);

      const h = fakeEnv(t2.dir + '-c', { load: (id, { signal }) => new Promise((res, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('已取消'), { name: 'AbortError' })))) });
      const q3 = createQuickstart({ ...h.env, file: path.join(t2.dir, 'q3.json') });
      q3.start();
      await until(q3, (x) => x.steps.find((y) => y.id === 'load').state === 'run');
      q3.cancel();
      const s3 = await until(q3, (x) => !x.running && x.steps.find((y) => y.id === 'load').state === 'todo');
      assert.match(s3.steps.find((y) => y.id === 'load').note, /接着来/);
    } finally { t2.cleanup(); }
  } finally { t.cleanup(); }
});

test('经路由测速：取首字时间与引擎报的速度', async () => {
  const srv = await fakeServer({
    'POST /v1/chat/completions': async (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      await sleep(30);
      for (const c of ['你', '好']) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { completion_tokens: 2 }, timings: { prompt_per_second: 1880.5, predicted_per_second: 103.27 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    },
  });
  try {
    const b = await benchViaRouter({ routerUrl: `${srv.base}/v1`, key: 'k', modelId: 'm' });
    assert.ok(b.ttft >= 20); assert.equal(b.prefill, 1881); assert.equal(b.decode, 103.3);
  } finally { await srv.close(); }
});

test('装引擎连不上网：给一句人话和修法；停在出错那步点「不装了」= 清掉错误回到没开始（做完的步保留）', async () => {
  const t = tmp();
  try {
    const f = fakeEnv(t.dir, { installEngine: async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }); } });
    const qs = createQuickstart(f.env);
    qs.start();
    const s = await until(qs, (x) => !x.running && x.error);
    const eng = s.steps.find((x) => x.id === 'engine');
    assert.equal(s.state, 'fail'); assert.equal(eng.state, 'fail');
    assert.match(eng.error, /连不上 GitHub/); assert.match(eng.fix, /代理/);
    const c = qs.cancel();
    assert.equal(c.state, 'idle'); assert.equal(c.error, null);
    assert.equal(c.steps.find((x) => x.id === 'engine').state, 'todo');
    assert.equal(c.steps.find((x) => x.id === 'doctor').state, 'done');
  } finally { t.cleanup(); }
});
