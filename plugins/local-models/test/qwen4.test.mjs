// Qwen4（35B-A3B）适配：思考档位族 qwen4、MTP 层在主文件里、n-gram 表留在内存（不算显存）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { guessThinking } from '../lib/template.mjs';
import { applyThinking, rewriteBody, QWEN4_OFF_SAMPLING } from '../lib/thinking.mjs';
import { effortValue, modelSpec } from '../lib/publish.mjs';
import { cleanThinking, cleanModel } from '../lib/registry.mjs';
import { buildArgs, requiredFiles } from '../lib/engines/llamacpp.mjs';
import { guessTemplate } from '../lib/engines/external.mjs';
import { estimate } from '../lib/vram.mjs';
import { readGguf } from '../lib/gguf.mjs';
import { recordFromGguf } from '../lib/api-setup.mjs';
import { tmp, writeGguf } from './setup-helpers.mjs';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const QWEN4_OFFICIAL = readFileSync(path.join(FIX, 'qwen4-official.jinja'), 'utf8');
const QWEN4_UNSLOTH = readFileSync(path.join(FIX, 'qwen4-unsloth.jinja'), 'utf8');
const QWEN38_OFFICIAL = readFileSync(path.join(FIX, 'qwen38-official.jinja'), 'utf8');
const QWEN38_UNSLOTH = readFileSync(path.join(FIX, 'qwen38-unsloth.jinja'), 'utf8');

const Q4_THINK = { template: 'qwen4', efforts: ['off', 'low', 'high', 'xhigh'], def: 'high' };
const q4 = (extra = {}) => ({ id: 'q4', kind: 'llamacpp', thinking: { ...Q4_THINK }, sampling: { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0 }, ...extra });

test('认模板：Qwen4 官方 / Unsloth 模板 → qwen4（off / low / high / xhigh，默认 high）；Qwen3.8 的不受影响', () => {
  assert.deepEqual(guessThinking(QWEN4_OFFICIAL), Q4_THINK);
  assert.deepEqual(guessThinking(QWEN4_UNSLOTH), Q4_THINK);
  assert.equal(guessThinking(QWEN38_OFFICIAL).template, 'qwen38');
  assert.equal(guessThinking(QWEN38_UNSLOTH).template, 'qwen38');
  // 列表里有 medium 的不算 Qwen4
  assert.equal(guessThinking("{% if reasoning_effort not in ('low', 'medium', 'xhigh') %}{% endif %}{{ enable_thinking }}").template, 'qwen38');
});

test('qwen4：各档写成模板认的值（medium→high、max→xhigh、minimal→low），关 = enable_thinking:false 且不带档位', () => {
  const want = { off: false, none: false, minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'xhigh', max: 'xhigh' };
  for (const [lv, w] of Object.entries(want)) {
    const out = applyThinking({ reasoning_effort: lv, enable_search: true }, q4());
    const kw = out.chat_template_kwargs;
    assert.equal(out.reasoning_effort, undefined, lv);
    assert.equal(out.enable_search, undefined, lv);
    if (w === false) { assert.equal(kw.enable_thinking, false, lv); assert.equal(kw.reasoning_effort, undefined, lv); }
    else { assert.equal(kw.reasoning_effort, w, lv); assert.notEqual(kw.enable_thinking, false, lv); }
    assert.equal(kw.preserve_thinking, true, lv);
  }
  // 什么都没写 → 默认 high（以前按 qwen38 会发 medium，模板直接报错）
  assert.equal(applyThinking({}, q4()).chat_template_kwargs.reasoning_effort, 'high');
  // 客户端直接在 kwargs 里写 medium 也改成 high
  assert.equal(applyThinking({ chat_template_kwargs: { reasoning_effort: 'medium' } }, q4()).chat_template_kwargs.reasoning_effort, 'high');
  // enable_thinking:false + 别的档位：按关，不留会冲突的 reasoning_effort
  const off = applyThinking({ chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'high' } }, q4()).chat_template_kwargs;
  assert.equal(off.enable_thinking, false); assert.equal(off.reasoning_effort, undefined);
});

test('qwen4 关思考：没写的采样按官方「不思考」那组补，写了的不动；开思考用登记的那组', () => {
  const off = rewriteBody({ reasoning_effort: 'none', temperature: 0.2 }, q4());
  assert.equal(off.temperature, 0.2);
  assert.equal(off.top_p, QWEN4_OFF_SAMPLING.top_p);
  assert.equal(off.presence_penalty, 1.5);
  const on = rewriteBody({ reasoning_effort: 'high' }, q4());
  assert.equal(on.temperature, 1); assert.equal(on.top_p, 0.95); assert.equal(on.presence_penalty, undefined);
});

test('发布的档位表与登记表规整：qwen4 默认 high，菜单值与路由一致', () => {
  assert.deepEqual(effortValue('qwen4', 'off'), { chat_template_kwargs: { enable_thinking: false } });
  assert.deepEqual(effortValue('qwen4', 'medium'), { chat_template_kwargs: { reasoning_effort: 'high' } });
  assert.deepEqual(effortValue('qwen4', 'max'), { chat_template_kwargs: { reasoning_effort: 'xhigh' } });
  assert.deepEqual(effortValue('qwen4', 'minimal'), { chat_template_kwargs: { reasoning_effort: 'low' } });
  assert.deepEqual(cleanThinking({ template: 'qwen4' }), Q4_THINK);
  assert.equal(cleanThinking({ template: 'qwen4', def: 'medium' }).def, 'high');
  const spec = modelSpec(cleanModel({ id: 'q4', kind: 'llamacpp', files: { model: 'E:\\m\\a.gguf' }, thinking: Q4_THINK, launch: { ctx: 131072 } }));
  assert.equal(spec.effortDefault, 'high');
  assert.deepEqual(spec.efforts.map((e) => e.id), ['off', 'low', 'high', 'xhigh']);
  assert.equal(guessTemplate('Qwen/Qwen4-35B-A3B'), 'qwen4');
  assert.equal(guessTemplate('qwen3-4b'), 'enable_thinking');
});

const Q4_MODEL = {
  id: 'qwen4-35b-a3b', kind: 'llamacpp',
  files: { model: 'E:\\LLM\\models\\Qwen4\\Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf', mmproj: 'E:\\LLM\\models\\Qwen4\\mmproj-BF16.gguf' },
  launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp', specN: 2, ngl: 999, parallel: 1, extra: '' },
  sampling: {},
  meta: { arch: 'qwen4exp', layers: 41, kvLayers: 10, kvHeads: 2, headDim: 256, valueDim: 256, embd: 2048, mtpBuiltin: true, pleBytes: 11520258048, sizeBytes: 35184587040, fileSizes: { model: 35184587040, mmproj: 902822144 } },
};

test('llama.cpp 参数：MTP 层在主文件里不带 -md；n-gram 表钉在内存；额外参数里自己写了就不重复', () => {
  const a = buildArgs(Q4_MODEL, {}, { port: 9 });
  const s = a.join(' ');
  assert.ok(!a.includes('-md'));
  assert.match(s, /--spec-type draft-mtp --spec-draft-n-max 2/);
  assert.match(s, /-ot per_layer_token_embd=CPU/);
  const b = buildArgs({ ...Q4_MODEL, launch: { ...Q4_MODEL.launch, extra: '-ot per_layer_token_embd=CUDA0' } }, {}, { port: 9 }).join(' ');
  assert.equal((b.match(/per_layer_token_embd/g) || []).length, 1);
  // 不缺 MTP 文件
  const req = requiredFiles(Q4_MODEL, { exe: 'E:\\x\\llama-server.exe' });
  assert.ok(!req.some((p) => /MTP/.test(p)));
  // 没有 mtpBuiltin、也没有草稿文件：照旧不开（并报缺）
  const plain = { ...Q4_MODEL, meta: {} };
  assert.ok(!buildArgs(plain, {}, { port: 9 }).includes('--spec-type'));
  assert.ok(requiredFiles(plain, { exe: 'x' }).some((p) => /MTP/.test(p)));
  assert.ok(!buildArgs(plain, {}, { port: 9 }).includes('-ot'));
});

test('显存估算：n-gram 表不算显存；内置 MTP 只多草稿那一路', () => {
  const e = estimate(Q4_MODEL);
  const wGiB = (e.w - 450) / 1024;
  assert.ok(wGiB > 21.5 && wGiB < 22.5, `权重 ${wGiB.toFixed(2)} GiB`);   // 35.18 GB − 11.52 GB ≈ 22.0 GiB
  assert.equal(e.spec, 600);
  assert.ok(e.total < 27 * 1024, `合计 ${e.total} MiB`);
  const noPle = estimate({ ...Q4_MODEL, meta: { ...Q4_MODEL.meta, pleBytes: 0 } });
  assert.ok(noPle.w - e.w > 10000);
});

test('读头：分片里的 n-gram 表字节数与内置 MTP；登记草稿默认开 MTP、草稿 2 个', async () => {
  const t = tmp();
  try {
    const kv = {
      'general.architecture': 'qwen4exp', 'general.name': 'Qwen4-35B-A3B', 'split.count': 2, 'split.no': 0,
      'qwen4exp.block_count': 41, 'qwen4exp.context_length': 1048576, 'qwen4exp.embedding_length': 2048,
      'qwen4exp.attention.head_count': 16, 'qwen4exp.attention.head_count_kv': 2, 'qwen4exp.attention.key_length': 256,
      'qwen4exp.attention.value_length': 256, 'qwen4exp.full_attention_interval': 4, 'qwen4exp.nextn_predict_layers': 1,
      'tokenizer.chat_template': QWEN4_OFFICIAL,
    };
    const f1 = path.join(t.dir, 'Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf');
    const f2 = path.join(t.dir, 'Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf');
    writeGguf(f1, kv, { tensors: [{ name: 'blk.0.ffn_up_exps.weight', dims: [64, 64] }, { name: 'blk.40.nextn.eh_proj.weight', dims: [32, 16] }] });
    writeGguf(f2, { 'split.no': 1, 'split.count': 2 }, { tensors: [{ name: 'per_layer_token_embd.weight', dims: [128, 1000] }] });
    const g = await readGguf(f1);
    assert.equal(g.mtpBuiltin, true);
    assert.equal(g.pleBytes, 128 * 1000 * 4);   // 造的张量是 F32
    assert.equal(g.kvLayers, 10);
    const rec = await recordFromGguf({ id: 'qwen4-35b-a3b', file: f1, info: g });
    assert.equal(rec.launch.spec, 'mtp');
    assert.equal(rec.launch.specN, 2);
    assert.equal(rec.thinking.template, 'qwen4');
    assert.equal(rec.thinking.def, 'high');
    assert.equal(rec.meta.mtpBuiltin, true);
    assert.equal(rec.meta.pleBytes, 512000);
    // 只有 nextn_predict_layers、MTP 头另放文件的（Qwen3.8）：不算内置
    const f3 = path.join(t.dir, 'Qwen3.8-27B-Q4_K_M.gguf');
    writeGguf(f3, { 'general.architecture': 'qwen35', 'qwen35.nextn_predict_layers': 1 }, { tensors: [{ name: 'blk.0.attn_q.weight', dims: [8, 8] }] });
    const g3 = await readGguf(f3);
    assert.equal(g3.mtpBuiltin, false); assert.equal(g3.pleBytes, 0);
  } finally { t.cleanup(); }
});

test('推荐清单：Qwen4 两个分片都下、登记成内置 MTP、32 GB 卡上 128k 放得下；发布不满两周不当默认', async () => {
  const R = await import('../lib/recommend.mjs');
  const e = R.entry('qwen4-35b-a3b');
  assert.ok(e, '清单里有 qwen4-35b-a3b');
  assert.equal(e.thinking.template, 'qwen4');
  assert.equal(e.meta.mtpBuiltin, true);
  assert.ok(e.meta.pleBytes > 11e9);
  assert.equal(R.allFiles(e).length, 3);
  const job = R.toDownload(e, { dir: 'E:\models' });
  assert.deepEqual(job.files.map((f) => f.role), ['model', 'shard', 'mmproj']);
  const rec = R.toRecord(e, { paths: { model: 'E:\models\Qwen4\a-00001-of-00002.gguf', mmproj: 'E:\models\Qwen4\mmproj-F16.gguf' } });
  assert.equal(rec.launch.spec, 'mtp'); assert.equal(rec.launch.specN, 2);
  assert.equal(rec.meta.sizeBytes, e.files.model.size + e.files.shards[0].size);
  assert.equal(rec.meta.source.files.length, 3);
  const fit = R.fitLaunch(e, Math.round(31.8 * 1024) - 1304, { margin: 1536 });
  assert.equal(fit.launch.ctx, 131072); assert.notEqual(fit.verdict, 'over');
  const l = R.list({ tier: '32g+', gpu: { totalMiB: Math.round(31.8 * 1024), backend: 'cuda' } }, { now: Date.parse('2026-12-05T00:00:00Z') });
  const q = l.more.find((x) => x.id === 'qwen4-35b-a3b');
  assert.ok(q && q.warn.includes('发布不到两周，先观察'));
});

test('页面读数：共享占用在 Windows 基线内不算借内存；按进程计数器报出比整卡还大的值丢掉', async () => {
  const { spillOf } = await import('../lib/autotune.mjs');
  assert.equal(spillOf({}, 258), 0);              // 12-05 实见：Qwen4 在跑、没溢出时共享占用 192–258 MiB
  assert.equal(spillOf({}, 900), 0);              // 650 基线 + 300 余量以内
  assert.equal(spillOf({}, 1200), 550);
  assert.equal(spillOf({ meta: { autotune: { baseSharedMiB: 192 } } }, 600), 408);
  assert.equal(spillOf(null, null), 0);
  const V = await import('../lib/vram.mjs');
  try {
    V._setRunner({ _fakeWin: true, run: async () => '', ps: async () => 'ADAPTER\tluid_0x0_0x1\t29000\n69988\tbridge-client\t328455\n13212\tllama-server\t27130\n3260\tdwm\t2100\n' });
    const o = await V.otherProcs({ excludePids: [13212] });
    assert.ok(!o.some((x) => x.name === 'bridge-client'), JSON.stringify(o));
    const dwm = o.find((x) => x.name === 'dwm');
    assert.ok(dwm && dwm.mib > 1500 && dwm.mib <= 2100, JSON.stringify(o));
  } finally { V._setRunner(null); }
});

test('从仓库估显存：分片量化扣掉最后一片（n-gram 表）；MTP 层在主文件里时不把单放的 MTP 头算成草稿', async () => {
  const { pleOf } = await import('../lib/api-setup.mjs');
  const files = [{ path: 'Q/a-00001-of-00002.gguf', size: 23e9 }, { path: 'Q/a-00002-of-00002.gguf', size: 11.5e9 }];
  const q = { files: files.map((f) => f.path) };
  assert.equal(pleOf(q, files, true), 11.5e9);
  assert.equal(pleOf(q, files, false), 0);
  assert.equal(pleOf({ files: ['one.gguf'] }, files, true), 0);
});

test('页面文件列表：最后一片标成「n-gram 表 · 放内存」，MTP 头标「在权重文件里」', async () => {
  const { fileList } = await import('../lib/engines/llamacpp.mjs');
  const l = fileList(Q4_MODEL, {});
  assert.deepEqual(l.map((x) => [x.role, x.note || '']), [['权重', ''], ['n-gram 表', '放内存'], ['MTP 头', '在权重文件里'], ['识图模块', '']]);
  assert.match(l[1].path, /-00002-of-00002\.gguf$/);
  const plain = fileList({ ...Q4_MODEL, meta: {} }, {});
  assert.deepEqual(plain.map((x) => x.role), ['权重', '权重', '识图模块']);
});
