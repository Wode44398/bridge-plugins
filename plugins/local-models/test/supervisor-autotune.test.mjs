// 调度接 C2 的自动调参：afterLoad 是异步的；返回的 metaPatch 合并进 meta，返回新 launch 就按新参数重起一次；只对 llama.cpp。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpDir, testEngine, sleep } from './helpers.mjs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createStateFile } from '../lib/store.mjs';
import { createRegistry } from '../lib/registry.mjs';
import { createSupervisor } from '../lib/supervisor.mjs';
import * as external from '../lib/engines/external.mjs';
import { findFreePort } from '../lib/proc.mjs';

async function rig(kind, afterLoad) {
  const t = tmpDir();
  const paths = dataPaths(t.dir); ensureDirs(paths);
  const state = createStateFile(paths.state);
  const registry = createRegistry(paths);
  const port = await findFreePort(19400 + Math.floor(Math.random() * 300));
  registry.upsertModel({
    id: 'm1', label: 'M1', kind,
    ...(kind === 'command' ? { command: { cmd: process.execPath, args: [], port, health: '/health', env: { LOAD_MS: '100' } } } : { files: { model: 'C:\\x\\m1.gguf' } }),
    launch: { ctx: 32768 }, thinking: { template: 'none' },
  });
  const eng = testEngine();
  const calls = [];
  const supervisor = createSupervisor({
    registry, engines: { command: eng, external, llamacpp: eng, strata: eng }, state, paths,
    policy: () => ({ autoLoad: true, autoSwitch: true, idleMinutes: 0, routerPort: 0 }), pollMs: 50, healthMs: 0, llamaPortBase: port,
    hooks: { afterLoad: async (model, info) => { calls.push({ ctx: model.launch.ctx, loadMs: info.loadMs, tune: info.tune }); await sleep(30); return afterLoad(calls.length, model); } },
  });
  const onAt = async (n, ms = 8000) => { const t0 = Date.now(); while (!(supervisor.current()?.phase === 'on' && eng.starts.length >= n)) { if (Date.now() - t0 > ms) throw new Error('等不到加载好'); await sleep(30); } };
  return { t, registry, supervisor, eng, calls, onAt, close: async () => { supervisor.dispose(); eng.killAll(); await sleep(80); t.cleanup(); } };
}

test('llama.cpp：调参回新 launch + metaPatch → 合并进 meta、按新参数重起一次；第二次只回 metaPatch 就不再重起', async () => {
  const r = await rig('llamacpp', (n) => (n === 1
    ? { launch: { ctx: 131072 }, reason: '显存还剩不少', metaPatch: { autotune: { from: 32768, to: 131072 } } }
    : { metaPatch: { autotune: { from: 32768, to: 131072, checked: true } } }));
  try {
    r.supervisor.load('m1');
    await r.onAt(2);
    for (let i = 0; i < 100 && r.calls.length < 2; i++) await sleep(30);
    await sleep(150);
    const m = r.registry.model('m1');
    assert.equal(m.launch.ctx, 131072);
    assert.equal(m.userTuned, false);                     // 自动调的不算用户改过
    assert.deepEqual(m.meta.autotune, { from: 32768, to: 131072, checked: true });
    assert.equal(r.eng.starts.length, 2);                 // 只重起了一次
    assert.deepEqual(r.calls.map((c) => c.ctx), [32768, 131072]);
  } finally { await r.close(); }
});

test('不是 llama.cpp：metaPatch 照样合并，但不按新参数重起', async () => {
  const r = await rig('command', () => ({ launch: { ctx: 65536 }, metaPatch: { autotune: { seen: 1 } } }));
  try {
    r.supervisor.load('m1');
    await r.onAt(1);
    for (let i = 0; i < 100 && !r.registry.model('m1').meta.autotune; i++) await sleep(30);
    await sleep(200);
    assert.deepEqual(r.registry.model('m1').meta.autotune, { seen: 1 });
    assert.equal(r.registry.model('m1').launch.ctx, 32768);
    assert.equal(r.eng.starts.length, 1);
  } finally { await r.close(); }
});

test('用户手动改过参数（userTuned）：不调', async () => {
  const r = await rig('llamacpp', () => ({ launch: { ctx: 131072 } }));
  try {
    r.registry.patchModel('m1', { userTuned: true });
    r.supervisor.load('m1');
    await r.onAt(1);
    await sleep(300);
    // 0.3.0 起照样调（要量显存 / 内存记进部署），但 tune 为假：回了新参数也不重起
    assert.ok(r.calls.every((c) => c.tune === false));
    assert.equal(r.eng.starts.length, 1);
  } finally { await r.close(); }
});
