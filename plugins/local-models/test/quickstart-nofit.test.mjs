// 「帮我装好」遇到推荐为空：体检后直接停在「下模型」一步给两条路，不先装引擎；本机已有能用的模型时照常往下走。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createQuickstart } from '../lib/quickstart.mjs';
import { tmp, sleep } from './setup-helpers.mjs';

function env(dir, over = {}) {
  const calls = [];
  const e = {
    file: path.join(dir, 'quickstart.json'), push: () => {},
    doctor: async () => { calls.push('doctor'); return { tier: 'cpu', tierLabel: '只有 CPU', checks: [{ id: 'os', title: '系统', ok: 'ok', value: 'x' }], hw: { gpu: null, ram: { totalGB: 1 } } }; },
    engines: () => [], smoke: async () => ({ ok: false }),
    installEngine: async () => { calls.push('install'); return { id: 'e', kind: 'llamacpp', version: 'b1', backend: 'cpu' }; },
    recommend: () => ({ default: null, more: [] }),
    noFitInfo: () => ({ ramGB: 1, gpu: null }),
    models: () => [], fileExists: (p) => !!p,
    queueDownload: async () => { calls.push('queue'); return 'd'; }, download: () => null,
    registerFromDownload: async () => null, load: async () => {}, bench: async () => ({ ttft: 1, decode: 1 }), accept: async () => ({ pass: true, results: [] }), setAgents: async () => {},
    ...over,
  };
  return { env: e, calls };
}
async function until(qs, fn, ms = 5000) { const t0 = Date.now(); while (!fn(qs.snapshot())) { if (Date.now() - t0 > ms) throw new Error('等不到：' + JSON.stringify(qs.snapshot())); await sleep(20); } return qs.snapshot(); }

test('推荐为空：体检完停在「下模型」，带 reason no-fit 与两条路；不装引擎、不排下载；再点还是停在那', async () => {
  const t = tmp('lm-p-qs-');
  try {
    const f = env(t.dir);
    const qs = createQuickstart(f.env);
    qs.start();
    const s = await until(qs, (x) => !x.running && x.state === 'fail');
    assert.deepEqual(s.steps.map((x) => `${x.id}:${x.state}`).slice(0, 3), ['doctor:done', 'engine:todo', 'model:fail']);
    assert.equal(s.reason, 'no-fit');
    assert.deepEqual(s.noFit, { ramGB: 1, gpu: null });
    const m = s.steps.find((x) => x.id === 'model');
    assert.match(m.error, /跑不动推荐的本机模型/);
    assert.deepEqual(m.actions.map((a) => a.id), ['endpoint', 'pick']);
    assert.deepEqual(f.calls, ['doctor'], '没装引擎、没排下载');
    // 接着来：还是停在这（体检做过了，重新问一次体检结果）
    qs.start();
    const s2 = await until(qs, (x) => !x.running && x.state === 'fail');
    assert.equal(s2.reason, 'no-fit');
    assert.ok(!f.calls.includes('install'));
    // 「不装了」：清掉错误
    assert.equal(qs.cancel().reason, undefined);
  } finally { t.cleanup(); }
});

test('推荐为空但本机已经有能用的 llama.cpp 模型：照常装引擎往下走', async () => {
  const t = tmp('lm-p-qs-');
  try {
    const f = env(t.dir, { models: () => [{ id: 'mine', label: 'Mine', kind: 'llamacpp', files: { model: 'C:\\m.gguf' } }] });
    const qs = createQuickstart(f.env);
    qs.start();
    await until(qs, (x) => !x.running);
    assert.ok(f.calls.includes('install'));
    assert.equal(qs.snapshot().reason, undefined);
  } finally { t.cleanup(); }
});
