import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, writeFileSync } from 'node:fs';
import { readGguf, readGgufBuffer, describeGguf, quantFromName, scanGguf, splitParts } from '../lib/gguf.mjs';
import { tmp, writeGguf, ggufBuffer, qwenLikeKv } from './setup-helpers.mjs';

test('读头：架构、层数、混合注意力的 KV 层、模板、采样、量化（文件名优先）', async () => {
  const t = tmp();
  try {
    const f = path.join(t.dir, 'Qwen3.8-27B-UD-Q4_K_XL.gguf');
    writeGguf(f, qwenLikeKv(), { tensors: [{ name: 'a', dims: [10, 20] }, { name: 'b', dims: [5] }] });
    const g = await readGguf(f);
    assert.equal(g.arch, 'qwen35');
    assert.equal(g.params, '27B');
    assert.equal(g.paramCount, 205);
    assert.equal(g.quant, 'UD-Q4_K_XL');
    assert.equal(g.fileType, 15);
    assert.equal(g.ctxTrain, 262144);
    assert.equal(g.layers, 65);
    assert.equal(g.kvHeads, 4);
    assert.equal(g.kvLayers, 16); // 65 层每 4 层一层全注意力
    assert.equal(g.headDim, 256);
    assert.equal(g.embd, 5120);
    assert.match(g.chatTemplate, /reasoning_effort/);
    assert.equal(g.baseRepo, 'https://huggingface.co/Qwen/Qwen3.8-27B');
    assert.deepEqual(g.sampling, { temperature: 1, top_p: 0.95, top_k: 20, min_p: null });
    assert.equal(g.mtpLayers, 1);
    assert.equal(g.kind, 'model');
    assert.equal(g.splitCount, 1);
  } finally { t.cleanup(); }
});

test('每层 KV 头数是数组时只数有 KV 的层；识图模块、草稿按名字 / 元数据认', async () => {
  const t = tmp();
  try {
    const f = path.join(t.dir, 'm-Q8_0.gguf');
    writeGguf(f, { 'general.architecture': 'x', 'x.block_count': 4, 'x.attention.head_count': 8, 'x.embedding_length': 512, 'x.attention.head_count_kv': [2, 0, 2, 0] });
    const g = await readGguf(f);
    assert.equal(g.kvLayers, 2); assert.equal(g.kvHeads, 2); assert.equal(g.headDim, 64);
    const mm = path.join(t.dir, 'mmproj-F16.gguf');
    writeGguf(mm, { 'general.architecture': 'clip', 'general.type': 'mmproj' });
    assert.equal((await readGguf(mm)).kind, 'mmproj');
    const d = path.join(t.dir, 'mtp-x-Q4_0.gguf');
    writeGguf(d, { 'general.architecture': 'x' });
    assert.equal((await readGguf(d)).kind, 'draft');
  } finally { t.cleanup(); }
});

test('分片：读第一片，大小按各片求和；扫目录只列第一片', async () => {
  const t = tmp();
  try {
    const a = path.join(t.dir, 'big-Q4_K_M-00001-of-00002.gguf');
    const b = path.join(t.dir, 'big-Q4_K_M-00002-of-00002.gguf');
    const n1 = writeGguf(a, { 'general.architecture': 'x', 'split.count': 2 });
    writeFileSync(b, Buffer.alloc(5000));
    const g = await readGguf(a);
    assert.equal(g.splitCount, 2);
    assert.equal(g.sizeBytes, n1 + 5000);
    assert.equal((await splitParts(a)).length, 2);
    const list = await scanGguf(t.dir);
    assert.equal(list.length, 1);
    assert.equal(path.basename(list[0].path), 'big-Q4_K_M-00001-of-00002.gguf');
  } finally { t.cleanup(); }
});

test('大词表（字符串数组按长度跳过）也读得快；不是 GGUF 报人话', async () => {
  const t = tmp();
  try {
    const f = path.join(t.dir, 'v.gguf');
    writeGguf(f, { 'general.architecture': 'x', 'tokenizer.ggml.tokens': Array.from({ length: 200000 }, (_, i) => `t${i}`), 'z.after': 'ok' });
    const t0 = Date.now();
    const g = await readGguf(f);
    assert.equal(g.arch, 'x');
    assert.ok(Date.now() - t0 < 3000);
    const bad = path.join(t.dir, 'bad.gguf');
    writeFileSync(bad, 'hello world, not gguf');
    await assert.rejects(readGguf(bad), /不是 GGUF/);
  } finally { t.cleanup(); }
});

test('只拿到文件开头一段（远程读头）也能读出键值表', async () => {
  const buf = ggufBuffer(qwenLikeKv(), { tensors: Array.from({ length: 50 }, (_, i) => ({ name: `t${i}`, dims: [4096, 4096] })), pad: 0 });
  const cut = buf.subarray(0, buf.length - 200); // 张量表被截断
  const raw = await readGgufBuffer(cut, { totalSize: 17e9, tensors: true });
  const g = describeGguf(raw, { file: 'Qwen3.8-27B-UD-Q4_K_XL.gguf', sizeBytes: 17e9 });
  assert.equal(g.layers, 65); assert.equal(g.sizeBytes, 17e9); assert.equal(g.paramCount, null);
});

test('量化名：Unsloth 的 UD-、IQ4_NL_XL、MXFP4_MOE', () => {
  assert.equal(quantFromName('Qwen3.8-27B-UD-Q4_K_XL.gguf'), 'UD-Q4_K_XL');
  assert.equal(quantFromName('Qwen3.6-35B-A3B-UD-IQ4_NL_XL.gguf'), 'UD-IQ4_NL_XL');
  assert.equal(quantFromName('Qwen3.6-35B-A3B-MXFP4_MOE.gguf'), 'MXFP4_MOE');
  assert.equal(quantFromName('gpt-oss-20b-MXFP4.gguf'), 'MXFP4');
  assert.equal(quantFromName('Qwen3-4B-Q4_K_M.gguf'), 'Q4_K_M');
  assert.equal(quantFromName('mtp-Qwen3.8-27B-Q4_0.gguf'), 'Q4_0');
  assert.equal(quantFromName('model.gguf'), null);
});

const REAL = 'E:/LLM/models/Qwen3.8-27B/Qwen3.8-27B-UD-Q4_K_XL.gguf';
test('本机真文件（有就测，只读头）', { skip: !existsSync(REAL) }, async () => {
  const g = await readGguf(REAL);
  assert.equal(g.arch, 'qwen35'); assert.equal(g.layers, 65); assert.equal(g.kvLayers, 16); assert.equal(g.quant, 'UD-Q4_K_XL');
  assert.ok(g.headerBytes < 16 << 20);
});
