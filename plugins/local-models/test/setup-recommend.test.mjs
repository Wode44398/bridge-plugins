import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as R from '../lib/recommend.mjs';
import { cleanModel } from '../lib/registry.mjs';

afterEach(() => R.setList(null));

const NOW = Date.parse('2026-12-04T00:00:00Z');
const gpu = (gb, backend = 'cuda') => ({ totalMiB: Math.round(gb * 1024), backend });

test('内置清单：每档都有默认、每个文件都有大小与 sha256、两个站的仓库都写了', () => {
  const l = R.loadList();
  assert.equal(l.v, 1);
  const ids = new Set(l.models.map((m) => m.id));
  for (const [tier, t] of Object.entries(l.tiers)) {
    const d = t.same ? l.tiers[t.same] : t;
    assert.ok(ids.has(d.default), `${tier} 的默认不在清单里`);
    for (const x of d.more) assert.ok(ids.has(x), `${tier} 的 ${x} 不在清单里`);
  }
  for (const m of l.models) {
    assert.ok(m.repo.ms && m.repo.hf, m.id);
    for (const f of Object.values(m.files)) { assert.match(f.sha256, /^[0-9a-f]{64}$/, `${m.id} ${f.path}`); assert.ok(f.size > 0); }
    assert.ok(['qwen38', 'enable_thinking', 'reasoning_effort', 'none'].includes(m.thinking.template));
    assert.ok(Array.isArray(m.tested));
    assert.equal(typeof m.official, 'boolean');
    assert.match(m.minEngine, /^b\d+$/);
  }
  // 至少覆盖：只有 CPU、8 GB、16 GB、24–32 GB
  for (const t of ['cpu', '8g', '16g', '24g', '32g+']) assert.ok(l.tiers[t]);
  assert.equal(l.tiers['32g+'].default, 'qwen3.8-27b');
});

test('按档位挑默认，并把启动参数收到放得下', () => {
  const big = R.list({ tier: '32g+', gpu: gpu(31.8) }, { now: NOW });
  assert.equal(big.default.id, 'qwen3.8-27b');
  assert.equal(big.default.fit.launch.ctx, 131072);
  assert.equal(big.default.fit.verdict, 'ok');
  const g24 = R.list({ tier: '24g', gpu: gpu(24) }, { now: NOW });
  assert.equal(g24.default.id, 'qwen3.8-27b');
  assert.ok(g24.default.fit.launch.ctx < 131072, '24 GB 卡上上下文要收小');
  const g8 = R.list({ tier: '8g', gpu: gpu(8) }, { now: NOW });
  assert.equal(g8.default.id, 'qwen3.5-9b-q4');
  assert.notEqual(g8.default.fit.verdict, 'over');
  const cpu = R.list({ tier: 'cpu', gpu: null, ram: { totalGB: 16 } }, { now: NOW });
  assert.equal(cpu.default.id, 'qwen3.5-2b');
  const mac = R.list({ tier: 'mac-32', gpu: { totalMiB: 24576, backend: 'metal', unified: true } }, { now: NOW });
  assert.equal(mac.default.id, 'qwen3.8-27b');
  assert.ok(g24.more.every((x) => Array.isArray(x.warn)));
});

function fakeList(models, def = 'a') {
  return { v: 1, tiers: { '16g': { default: def, more: models.map((m) => m.id).filter((x) => x !== def) } }, models };
}
const mk = (id, extra = {}) => ({
  id, label: id, repo: { ms: `o/${id}`, hf: `o/${id}` }, official: false, quantizedBy: 'X', baseRepo: 'Base/M', gated: false,
  files: { model: { path: `${id}.gguf`, size: 5e9, sha256: 'a'.repeat(64) } }, publishedAt: '2026-06-01T00:00:00Z', minEngine: 'b10729',
  meta: { arch: 'llama', layers: 32, kvHeads: 8, headDim: 128, ctxTrain: 131072 }, thinking: { template: 'none', efforts: [], def: '' },
  sampling: { temperature: 0.7 }, launch: { ctx: 32768, kv: 'q8_0', vision: false, spec: 'off' }, maxOut: 8192, tested: [], ...extra,
});

test('发布不满两周的不当默认、受限仓库不当默认、放不下的不当默认', () => {
  R.setList(fakeList([mk('a', { publishedAt: '2026-11-28T00:00:00Z' }), mk('b', { gated: true }), mk('c', { files: { model: { path: 'c.gguf', size: 40e9, sha256: 'b'.repeat(64) } } }), mk('d')]));
  const r = R.list({ tier: '16g', gpu: gpu(16) }, { now: NOW });
  assert.equal(r.default.id, 'd');
  const a = r.more.find((x) => x.id === 'a');
  assert.ok(a.warn.includes('发布不到两周，先观察'));
  assert.ok(r.more.find((x) => x.id === 'c').warn.includes('这张卡放不下'));
});

test('同一个基座有官方量化又放得下：官方的优先；引擎太旧给提示', () => {
  R.setList(fakeList([mk('a'), mk('off', { official: true })]));
  const r = R.list({ tier: '16g', gpu: gpu(16) }, { now: NOW, engineTag: 'b9000' });
  assert.equal(r.default.id, 'off');
  assert.ok(r.default.warn.some((w) => /升级引擎/.test(w)));
});

test('转成下载任务与登记记录（登记记录要能过 C1 的校验）', () => {
  const e = R.entry('qwen3.8-27b');
  const job = R.toDownload(e, { hub: 'ms', dir: path.resolve('/models') });
  assert.equal(job.repo, 'unsloth/Qwen3.8-27B-GGUF');
  assert.deepEqual(job.files.map((f) => f.role), ['model', 'mmproj', 'draft']);
  assert.equal(job.dir, path.join(path.resolve('/models'), 'Qwen3.8-27B'));
  const noAcc = R.toDownload(e, { hub: 'hf', dir: path.resolve('/m'), withMmproj: false, withDraft: false });
  assert.equal(noAcc.files.length, 1);
  const rec = R.toRecord(e, { paths: { model: path.resolve('/m/a.gguf'), mmproj: path.resolve('/m/mmproj.gguf') }, engine: 'llamacpp-b12774-cuda' });
  assert.equal(rec.launch.spec, 'off', '没下 MTP 头就不开投机解码');
  assert.equal(rec.launch.vision, true);
  assert.equal(rec.meta.source.hub, 'modelscope');
  assert.equal(rec.meta.source.files.length, 3);
  const clean = cleanModel(rec);
  assert.ok(clean, 'C1 的 cleanModel 收得下');
  assert.equal(clean.thinking.template, 'qwen38');
  assert.equal(clean.sampling.temperature, 1);
});
