import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, afterLoad, START } from '../lib/autotune.mjs';

const qwen27 = (launch = {}, extra = {}) => ({
  id: 'qwen3.8-27b', userTuned: false,
  launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp', specN: 3, ...launch },
  meta: { arch: 'qwen35', params: '27B', layers: 65, embd: 5120, kvLayers: 16, kvHeads: 4, headDim: 256, ctxTrain: 262144, sizeBytes: 17659407264 },
  ...extra,
});

test('plan：第一次保守地用 32k 起；用户改过的不动；不超过训练上限；小卡 16k 起', async () => {
  assert.equal(plan(qwen27()).ctx, START);
  assert.equal(plan(qwen27({}, { userTuned: true })).ctx, 131072);
  const tiny = qwen27(); tiny.meta.ctxTrain = 8192;
  assert.equal(plan(tiny).ctx, 8192);
  assert.equal(plan(qwen27(), { totalMiB: 4096, backend: 'cuda' }).ctx, 16384);
});

test('afterLoad：32k 起来后按剩余显存反推（5090：基础 + 32k ≈ 20.6 GB，剩 6 GB → 128k）', async () => {
  // 5090 总 32607，别的程序 5000，模型 32k 时自己 20628 → 已用 25628，剩 6979 − 1536 = 5443 → 每 1k 44 → +123k → 128k 档
  const r = await afterLoad(qwen27({ ctx: START }), { dedicatedMiB: 20628, sharedMiB: 500, gpu: { totalMiB: 32607, usedMiB: 25628 } });
  assert.equal(r.launch.ctx, 131072);
  assert.match(r.reason, /32k 开到 128k/);
  assert.equal(r.metaPatch.autotune.baseSharedMiB, 500);
});

test('afterLoad：空闲大卡也不超过训练上限', async () => {
  const m = qwen27({ ctx: START }); m.meta.ctxTrain = 65536;
  const r = await afterLoad(m, { gpu: { totalMiB: 98304, usedMiB: 21000 } });
  assert.equal(r.launch.ctx, 65536);
});

test('afterLoad：剩得不多就不动；不是 32k 起步的不往上调', async () => {
  assert.deepEqual(await afterLoad(qwen27({ ctx: START }), { gpu: { totalMiB: 24564, usedMiB: 22500 } }), {});
  assert.deepEqual(await afterLoad(qwen27({ ctx: 65536 }), { gpu: { totalMiB: 98304, usedMiB: 30000 } }), {});
});

test('afterLoad：借了系统内存就降一档；降回 32k 后封顶，不再往上调', async () => {
  const r = await afterLoad(qwen27({ ctx: 131072 }), { sharedMiB: 2400, gpu: { totalMiB: 32607, usedMiB: 32500 } });
  assert.equal(r.launch.ctx, 65536);
  assert.match(r.reason, /借了 .* 系统内存/);
  const r2 = await afterLoad(qwen27({ ctx: 65536 }), { sharedMiB: 2400 });
  assert.equal(r2.launch.ctx, START);
  assert.equal(r2.metaPatch.autotune.cap, START);
  const capped = qwen27({ ctx: START }, { meta: { ...qwen27().meta, autotune: { cap: START } } });
  assert.deepEqual(await afterLoad(capped, { sharedMiB: 500, gpu: { totalMiB: 98304, usedMiB: 20000 } }), {});
  assert.equal(plan(capped).ctx, START);
});

test('afterLoad：共享占用在基线以内不算溢出；用户改过的一律不动', async () => {
  assert.equal((await afterLoad(qwen27({ ctx: 131072 }), { sharedMiB: 800 })).launch, undefined);
  assert.deepEqual(await afterLoad(qwen27({ ctx: 131072 }, { userTuned: true }), { sharedMiB: 9000 }), {});
});
