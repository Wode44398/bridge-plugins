// 迁移：在临时目录里造一份 E:\LLM / E:\Strata 的结构（不读真目录），看登记出来的东西。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.mjs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createRegistry } from '../lib/registry.mjs';
import { migrate, discover, parseQwenBat, backfill } from '../lib/migrate.mjs';
import * as strataEng from '../lib/engines/strata.mjs';

const touch = (f, text = 'x') => { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, text); };

function makeFixture(root) {
  const LLM = path.join(root, 'LLM');
  const models = path.join(LLM, 'models', 'Qwen3.8-27B');
  const bat = [
    '@echo off',
    'REM (2026-10-06: b10729 -> b11435, +5-8% decode on this card; old build kept in E:\\LLM\\llama.cpp\\bin to roll back.',
    `set LLAMA=${path.join(LLM, 'llama.cpp-b11435', 'bin')}`,
    `set MODELS=${models}`,
    '',
    'if not defined QWEN_CTX set QWEN_CTX=131072',
    'if not defined QWEN_CTK set QWEN_CTK=q8_0',
    'if not defined QWEN_CTV set QWEN_CTV=q8_0',
    'if not defined QWEN_VISION set QWEN_VISION=1',
    'if not defined QWEN_MTP set QWEN_MTP=1',
    '',
    'set VISION_ARGS=',
    'if "%QWEN_VISION%"=="1" set VISION_ARGS=--mmproj "%MODELS%\\mmproj-F16.gguf"',
    'set MTP_ARGS=',
    'if "%QWEN_MTP%"=="1" set MTP_ARGS=-md "%MODELS%\\MTP\\mtp-Qwen3.8-27B-Q4_0.gguf" --spec-type draft-mtp --spec-draft-n-max 3',
    '',
    '"%LLAMA%\\llama-server.exe" ^',
    '  -m "%MODELS%\\Qwen3.8-27B-UD-Q4_K_XL.gguf" ^',
    '  %MTP_ARGS% ^',
    '  %VISION_ARGS% ^',
    '  --parallel 1 ^',
    '  -c %QWEN_CTX% ^',
    '  -ngl 999 ^',
    '  -fa 1 ^',
    '  --cache-type-k %QWEN_CTK% ^',
    '  --cache-type-v %QWEN_CTV% ^',
    '  --jinja ^',
    '  --reasoning-preserve ^',
    '  --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 ^',
    '  --host 127.0.0.1 --port 8080',
    '',
  ].join('\r\n');
  touch(path.join(LLM, 'start-qwen.bat'), bat);
  touch(path.join(LLM, 'start-qwen.bat.bak-b10729'), 'old');
  touch(path.join(LLM, 'local-ai.json'), JSON.stringify({ ctx: 65536, kv: 'q8q4', vision: false, mtp: true }));
  for (const d of ['llama.cpp-b11435', 'llama.cpp']) { touch(path.join(LLM, d, 'bin', 'llama-server.exe')); touch(path.join(LLM, d, 'bin', 'ggml-cuda.dll')); }
  touch(path.join(models, 'Qwen3.8-27B-UD-Q4_K_XL.gguf'), 'GGUF0123456789');
  touch(path.join(models, 'mmproj-F16.gguf'));
  touch(path.join(models, 'MTP', 'mtp-Qwen3.8-27B-Q4_0.gguf'));
  touch(path.join(models, 'DFlash', 'Qwen3.8-27B-DFlash2-Q4_K_M.gguf'));

  const S = path.join(root, 'Strata');
  const D = path.join(root, 'Strata-data');
  touch(path.join(S, 'start-strata.bat'), '@echo off\r\nREM fixture\r\n');
  touch(path.join(S, 'local-ai.json'), JSON.stringify({ ctx: 262144, kv: 'k8v4', vision: true, stream: false }));
  // 官方 IQ3_S 齐全（含识图模块）；Orca 只有一个分片；NVFP4 什么都没有
  touch(path.join(S, 'engine', 'strata.exe'));
  touch(path.join(D, 'models', 'IQ3_S', 'Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00001-of-00002.gguf'));
  touch(path.join(D, 'models', 'IQ3_S', 'Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00002-of-00002.gguf'));
  touch(path.join(D, 'packs', 'iq3_s', 'tokenizer', 'vocab.json'));
  touch(path.join(D, 'mtp', 'rt', 'experts.bin'));
  touch(path.join(D, 'mtp', 'rt', 'draft_vocab.bin'));
  touch(path.join(D, 'models', 'mmproj-Qwen3.8-Flash-Next-BF16.gguf'));
  touch(path.join(D, 'models', 'orca', 'Qwen3.8-Flash-Next-Uncensored-IQ3_XXS-00001-of-00002.gguf'));
  return { LLM, S, D, models, bat };
}

test('解析 start-qwen.bat：目录、文件、固定参数、默认值', () => {
  const t = tmpDir();
  try {
    const f = makeFixture(t.dir);
    const p = parseQwenBat(f.bat);
    assert.equal(p.llamaDir, path.join(f.LLM, 'llama.cpp-b11435', 'bin'));
    assert.equal(p.model, path.join(f.models, 'Qwen3.8-27B-UD-Q4_K_XL.gguf'));
    assert.equal(p.mmproj, path.join(f.models, 'mmproj-F16.gguf'));
    assert.equal(p.draft, path.join(f.models, 'MTP', 'mtp-Qwen3.8-27B-Q4_0.gguf'));
    assert.equal(p.specN, 3);
    assert.equal(p.parallel, 1);
    assert.equal(p.ngl, 999);
    assert.deepEqual(p.sampling, { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0 });
    assert.deepEqual(p.defaults, { ctx: 131072, ctk: 'q8_0', ctv: 'q8_0', vision: true, mtp: true });
  } finally { t.cleanup(); }
});

test('第一次启用：登记 qwen3.8-27b、两个 llama.cpp、Strata 与三个变体；只读不改原文件', async () => {
  const t = tmpDir();
  try {
    const f = makeFixture(t.dir);
    const before = readFileSync(path.join(f.LLM, 'start-qwen.bat'), 'utf8') + readFileSync(path.join(f.LLM, 'local-ai.json'), 'utf8') + readFileSync(path.join(f.S, 'local-ai.json'), 'utf8');
    const data = path.join(t.dir, 'data');
    const paths = dataPaths(data); ensureDirs(paths);
    const reg = createRegistry(paths);
    const logs = [];
    const env = { LOCAL_START_SCRIPT: path.join(f.LLM, 'start-qwen.bat'), STRATA_START_SCRIPT: path.join(f.S, 'start-strata.bat') };
    const r = await migrate({ registry: reg, previousVersion: null, modelsFileExists: false, env, log: (m) => logs.push(m) });
    assert.equal(r.done, true);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /qwen3\.8-27b/);
    assert.match(logs[0], /strata-flash-iq3s/);
    reg.reload();

    // 引擎
    const engines = reg.engines();
    const ids = engines.map((e) => e.id).sort();
    assert.deepEqual(ids, ['llamacpp-b10729-cuda', 'llamacpp-b11435-cuda', 'strata']);
    assert.equal(reg.currentEngine(), 'llamacpp-b11435-cuda');
    const main = reg.engine('llamacpp-b11435-cuda');
    assert.equal(main.exe, path.join(f.LLM, 'llama.cpp-b11435', 'bin', 'llama-server.exe'));
    assert.equal(main.backend, 'cuda');
    const st = reg.engine('strata');
    assert.equal(st.port, 8081);
    assert.equal(st.startScript, path.join(f.S, 'start-strata.bat'));
    assert.equal(st.dataDir, f.D);

    // qwen3.8-27b：参数来自 local-ai.json，文件来自脚本，DFlash 挂上
    const q = reg.model('qwen3.8-27b');
    assert.equal(q.label, 'Qwen3.8 27B');
    assert.equal(q.kind, 'llamacpp');
    assert.equal(q.engine, 'llamacpp-b11435-cuda');
    assert.equal(q.files.model, path.join(f.models, 'Qwen3.8-27B-UD-Q4_K_XL.gguf'));
    assert.equal(q.files.mmproj, path.join(f.models, 'mmproj-F16.gguf'));
    assert.equal(q.files.draft, path.join(f.models, 'MTP', 'mtp-Qwen3.8-27B-Q4_0.gguf'));
    assert.equal(q.files.dflash, path.join(f.models, 'DFlash', 'Qwen3.8-27B-DFlash2-Q4_K_M.gguf'));
    assert.deepEqual(q.launch, { ctx: 65536, kv: 'q8q4', vision: false, spec: 'mtp', specN: 3, ngl: 999, parallel: 1, extra: '' });
    assert.deepEqual(q.sampling, { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0 });
    assert.deepEqual(q.thinking, { template: 'qwen38', efforts: ['off', 'low', 'medium', 'xhigh'], def: 'xhigh' });
    assert.deepEqual(q.agents, ['dimensio']);
    // 来源：ModelScope 上 unsloth 的仓库（只比大小，每日核对才能发现作者重传）
    assert.deepEqual(q.meta.source, { hub: 'modelscope', repo: 'unsloth/Qwen3.8-27B-GGUF', files: [{ path: 'Qwen3.8-27B-UD-Q4_K_XL.gguf', size: 14 }], official: false, migrated: true });

    // Strata 三个变体
    const s = reg.models().filter((m) => m.kind === 'strata');
    assert.deepEqual(s.map((m) => m.id), ['strata-flash-iq3s', 'strata-orca-iq3xxs', 'strata-flash-nvfp4']);
    assert.deepEqual(s.map((m) => m.label), ['Strata · 官方 IQ3_S', 'Strata · Orca 无审查 IQ3_XXS', 'Strata · NVIDIA NVFP4（QAD）']);
    const iq = s[0];
    assert.deepEqual(iq.aliases, ['strata-orca']);
    assert.equal(iq.thinking.def, 'medium');
    assert.deepEqual(iq.agents, ['dimensio']);
    assert.equal(iq.strata.env, 'official');
    assert.deepEqual(iq.strata.configs, ['strata-flash.json', 'strata-iq3_s.json']);
    assert.equal(iq.strata.names[0], 'strata-flash-iq3s');
    assert.deepEqual(iq.launch, { ctx: 262144, kv: 'k8v4', vision: true, stream: false });
    assert.equal(s[1].strata.env, 'orca');
    assert.equal(s[2].strata.env, 'nvfp4');
    // 缺文件的照样登记，缺什么查得出来
    assert.deepEqual(strataEng.missingFiles(iq, st), []);
    assert.ok(strataEng.missingFiles(s[1], st).length > 0);
    assert.ok(strataEng.missingFiles(s[2], st).length >= 9);
    // 启动 Strata 时的环境变量
    assert.deepEqual(strataEng.envOf(iq), { STRATA_VARIANT: 'official', STRATA_CTX: '262144', STRATA_KV: 'k8v4', STRATA_VISION: '1', STRATA_STREAM: '0', STRATA_NOPAUSE: '1' });

    // 原文件一个字没动
    const after = readFileSync(path.join(f.LLM, 'start-qwen.bat'), 'utf8') + readFileSync(path.join(f.LLM, 'local-ai.json'), 'utf8') + readFileSync(path.join(f.S, 'local-ai.json'), 'utf8');
    assert.equal(after, before);
  } finally { t.cleanup(); }
});

test('不是第一次 / models.json 已在：不迁移；什么都没找到：登记表从空的开始', async () => {
  const t = tmpDir();
  try {
    const paths = dataPaths(path.join(t.dir, 'data')); ensureDirs(paths);
    const reg = createRegistry(paths);
    const env = { LOCAL_START_SCRIPT: path.join(t.dir, 'nope.bat'), STRATA_START_SCRIPT: path.join(t.dir, 'nope2.bat') };
    assert.equal((await migrate({ registry: reg, previousVersion: '0.1.0', modelsFileExists: false, env })).done, false);
    assert.equal((await migrate({ registry: reg, previousVersion: null, modelsFileExists: true, env })).done, false);
    const r = await migrate({ registry: reg, previousVersion: null, modelsFileExists: false, env });
    assert.equal(r.done, true);
    assert.equal(r.models, 0);
    assert.ok(existsSync(paths.models));
    assert.equal(discover({ env }).models.length, 0);
  } finally { t.cleanup(); }
});

test('GGUF 头里的 KV 结构抄进 meta；早先迁移的记录补上来源与 KV 结构', async () => {
  const t = tmpDir();
  try {
    const f = makeFixture(t.dir);
    const paths = dataPaths(path.join(t.dir, 'data')); ensureDirs(paths);
    const reg = createRegistry(paths);
    const env = { LOCAL_START_SCRIPT: path.join(f.LLM, 'start-qwen.bat'), STRATA_START_SCRIPT: path.join(t.dir, 'nope.bat') };
    const head = { arch: 'qwen35', params: '27B', quant: 'UD-Q4_K_XL', ctxTrain: 262144, layers: 64, kvLayers: 16, kvHeads: 4, headDim: 256, valueDim: 256, embd: 5120, sizeBytes: 14 };
    await migrate({ registry: reg, previousVersion: null, modelsFileExists: false, env, readGguf: async () => head });
    const q = reg.model('qwen3.8-27b');
    for (const k of ['kvLayers', 'valueDim', 'embd', 'kvHeads', 'headDim', 'layers', 'ctxTrain']) assert.equal(q.meta[k], head[k], k);

    // 老版本迁移进来的：来源只有 hub:'migrate'、没有 kvLayers
    reg.patchModel('qwen3.8-27b', { meta: { source: { hub: 'migrate' }, kvLayers: undefined, valueDim: undefined, embd: undefined } });
    assert.equal(await backfill({ registry: reg, readGguf: async () => head }), 1);
    const b = reg.model('qwen3.8-27b');
    assert.equal(b.meta.source.repo, 'unsloth/Qwen3.8-27B-GGUF');
    assert.equal(b.meta.kvLayers, 16); assert.equal(b.meta.embd, 5120);
    assert.equal(b.thinking.def, 'xhigh');   // 迁移来的思考档不动
    assert.equal(await backfill({ registry: reg, readGguf: async () => head }), 0);   // 补过不再动
  } finally { t.cleanup(); }
});
