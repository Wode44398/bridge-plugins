// 0.4.0：Basalt（NVIDIA Blackwell / RTX 50 系专用）引擎单元测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import {
  checkBlackwell, semver, newerThan, pickAsset, readBasaltHeader,
  matchFamily, kvOptionsFor, basaltCtxMax, catalog,
} from '../lib/basaltbin.mjs';
import * as basaltEng from '../lib/engines/basalt.mjs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createRegistry, cleanModel, flatten } from '../lib/registry.mjs';
import { rewriteBody } from '../lib/thinking.mjs';
import { modelSpec, menuLabel } from '../lib/publish.mjs';
import { basaltEstimate, engineLabel, engineShort, spdOf } from '../lib/deploys.mjs';
import { basaltCandidateFor } from '../lib/api-basalt.mjs';
import { tmpDir } from './helpers.mjs';

/** 构造最小合法 .basalt v2 文件 buffer（64 B header + N * 128 B entry + payload）。 */
function makeBasaltFile(filePath, sections, { version = 2, magic = 'BASALTMF', extraExpected = 0 } = {}) {
  const headerSize = 64;
  const entrySize = 128;
  const tableSize = sections.length * entrySize;
  const payloads = sections.map((s) => Buffer.isBuffer(s.data) ? s.data : Buffer.from(s.data || '', 'utf8'));
  let cursor = headerSize + tableSize;
  const offsets = payloads.map((buf) => {
    const o = cursor;
    cursor += buf.length;
    return o;
  });
  const total = cursor;
  const out = Buffer.alloc(total);
  out.write(magic.slice(0, 8), 0, 'ascii');
  out.writeUInt32LE(version, 8);
  out.writeUInt32LE(sections.length, 12);
  out.writeBigUInt64LE(BigInt(total + extraExpected), 16);
  sections.forEach((s, i) => {
    const off = headerSize + i * entrySize;
    Buffer.from(s.name, 'utf8').copy(out, off, 0, 63);
    out.writeBigUInt64LE(BigInt(offsets[i]), off + 64);
    out.writeBigUInt64LE(BigInt(payloads[i].length), off + 72);
    payloads[i].copy(out, offsets[i]);
  });
  writeFileSync(filePath, out);
  return total;
}

test('checkBlackwell：仅放行 NVIDIA Blackwell (cc >= 12.0) + CUDA 13 + Win x64 / Linux x64|arm64', () => {
  assert.equal(checkBlackwell({ platform: 'win32', arch: 'x64', vendor: 'nvidia', name: 'RTX 5090', cc: 12.0, cuda: '13.5' }).ok, true);
  assert.equal(checkBlackwell({ platform: 'linux', arch: 'arm64', vendor: 'nvidia', name: 'DGX Spark GB10', cc: 12.1, cuda: '13.0' }).ok, true);
  const r40 = checkBlackwell({ platform: 'win32', arch: 'x64', vendor: 'nvidia', name: 'RTX 4090', cc: 8.9, cuda: '13.0' });
  assert.equal(r40.ok, false);
  assert.match(r40.reason, /12\.0|Blackwell/);
  const rCuda = checkBlackwell({ platform: 'win32', arch: 'x64', vendor: 'nvidia', name: 'RTX 5090', cc: 12.0, cuda: '12.8' });
  assert.equal(rCuda.ok, false);
  assert.match(rCuda.reason, /CUDA 13/);
  const rMac = checkBlackwell({ platform: 'darwin', arch: 'arm64', vendor: 'apple', name: 'M4 Max' });
  assert.equal(rMac.ok, false);
  assert.match(rMac.reason, /macOS/);
  const rWinArm = checkBlackwell({ platform: 'win32', arch: 'arm64', vendor: 'nvidia', name: 'RTX 5090', cc: 12.0, cuda: '13.0' });
  assert.equal(rWinArm.ok, false);
  const rNoGpu = checkBlackwell({ platform: 'win32', arch: 'x64' });
  assert.equal(rNoGpu.ok, false);
});

test('semver 解析、版本比较与发布包资产挑选', () => {
  assert.deepEqual(semver('v0.7.0'), [0, 7, 0]);
  assert.equal(newerThan('v0.7.1', 'v0.7.0'), true);
  assert.equal(newerThan('v0.7.0', 'v0.7.0'), false);
  assert.equal(newerThan('v0.6.9', 'v0.7.0'), false);
  assert.equal(newerThan('v1.0.0', 'v0.99.0'), true);

  const assets = [
    { name: 'basalt-v0.7.0-windows-x64.zip', size: 113e6 },
    { name: 'basalt-v0.7.0-linux-x64.tar.gz', size: 110e6 },
    { name: 'basalt-v0.7.0-linux-arm64.tar.gz', size: 108e6 },
    { name: 'basalt-v0.7.0-SHA256SUMS.txt', size: 512 },
  ];
  assert.equal(pickAsset(assets, { platform: 'win32', arch: 'x64' })?.name, 'basalt-v0.7.0-windows-x64.zip');
  assert.equal(pickAsset(assets, { platform: 'linux', arch: 'x64' })?.name, 'basalt-v0.7.0-linux-x64.tar.gz');
  assert.equal(pickAsset(assets, { platform: 'linux', arch: 'arm64' })?.name, 'basalt-v0.7.0-linux-arm64.tar.gz');
  assert.equal(pickAsset(assets, { platform: 'darwin', arch: 'arm64' }), null);
});

test('readBasaltHeader：解析 v2 节表与轻量 meta、识别截断/非法头/无审查社区包', () => {
  const t = tmpDir();
  try {
    const f1 = path.join(t.dir, 'Qwen4-35B-A3B-NVFP4.basalt');
    const bigMeta = JSON.stringify({
      format: 'basalt',
      version: 2,
      name: 'Qwen4-35B-A3B',
      license: { name: 'Apache License 2.0' },
      gguf_kv: { 'general.architecture': 'qwen4exp', 'qwen4exp.context_length': 1048576 },
      tensors: { 'per_layer_token_embd.weight': { shape: [1] } },
      conversions: { huge: 'x'.repeat(1024) },
    });
    makeBasaltFile(f1, [
      { name: 'dense', data: 'abc' },
      { name: 'vision/mmproj', data: 'v' },
      { name: 'dflash2', data: 'd' },
      { name: 'mtp/dense', data: 'm' },
      { name: 'meta', data: bigMeta },
    ]);
    const r1 = readBasaltHeader(f1);
    assert.equal(r1.version, 2);
    assert.equal(r1.truncated, false);
    assert.equal(r1.family, 'qwen4-35b-a3b');
    assert.equal(r1.arch, 'qwen4exp');
    assert.equal(r1.template, 'qwen4');
    assert.equal(r1.ctxMax, 1048576);
    assert.equal(r1.hasVision, true);
    assert.equal(r1.hasDflash2, true);
    assert.equal(r1.hasMtp, true);
    assert.equal(r1.hasPle, true);
    assert.equal(r1.uncensored, false);
    assert.equal(r1.meta.name, 'Qwen4-35B-A3B');
    assert.equal(r1.meta.conversions, undefined, 'meta 摘要不能带原始巨型 conversions/tensors');

    // 无审查社区包
    const f2 = path.join(t.dir, 'Qwen4-35B-A3B-Heretic-NVFP4.basalt');
    makeBasaltFile(f2, [{ name: 'dense', data: 'a' }]);
    const r2 = readBasaltHeader(f2);
    assert.equal(r2.uncensored, true);
    assert.match(r2.label, /Heretic/i);

    // 截断检测
    const f3 = path.join(t.dir, 'partial.basalt');
    makeBasaltFile(f3, [{ name: 'dense', data: 'a' }], { extraExpected: 4096 });
    assert.equal(readBasaltHeader(f3).truncated, true);

    // 非法 magic
    const fBad = path.join(t.dir, 'bad.basalt');
    makeBasaltFile(fBad, [], { magic: 'GGUF0000' });
    assert.throws(() => readBasaltHeader(fBad), /BASALTMF/);

    // 不支持的版本
    const fV1 = path.join(t.dir, 'v1.basalt');
    makeBasaltFile(fV1, [], { version: 1 });
    assert.throws(() => readBasaltHeader(fV1), /v1/);
  } finally {
    t.cleanup();
  }
});

test('basalt.buildArgs：按模型能力精确拼参数（PLE / vision / drafter / maxRunning / fitMaxTokens）', () => {
  const engine = { id: 'basalt-v0.7.0', port: 8083, dir: 'C:\\basalt' };
  const qwen4 = {
    id: 'qwen4-35b-a3b',
    files: { model: 'E:\\LLM\\Qwen4-35B-A3B-NVFP4.basalt' },
    basalt: { family: 'qwen4-35b-a3b', hasVision: true, hasDflash2: true, hasMtp: true, hasPle: true, kvChoices: ['int8', 'fp16'] },
    launch: { ctx: 262144, kv: 'int8', vision: true, drafter: 'auto', pleIo: 'ram', maxRunning: 0, fitMaxTokens: true, extra: '' },
    sampling: { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0 },
  };
  const a1 = basaltEng.buildArgs(qwen4, engine, { port: 8083 });
  assert.equal(a1[0], 'serve');
  assert.ok(a1.includes('--alias') && a1[a1.indexOf('--alias') + 1] === 'qwen4-35b-a3b');
  assert.ok(a1.includes('--max-context') && a1[a1.indexOf('--max-context') + 1] === '262144');
  assert.ok(a1.includes('--kv') && a1[a1.indexOf('--kv') + 1] === 'int8');
  assert.ok(a1.includes('--vision') && a1[a1.indexOf('--vision') + 1] === 'dynamic');
  assert.ok(a1.includes('--ple-io') && a1[a1.indexOf('--ple-io') + 1] === 'ram');
  assert.ok(a1.includes('--fit-max-tokens'));
  assert.ok(!a1.includes('--batch') && !a1.includes('--slots'), 'v0.7.0 已移除 --batch / --slots');
  assert.ok(!a1.includes('--max-running'), 'maxRunning=0 时交由引擎自动决定');
  assert.ok(!a1.includes('--spec') && !a1.includes('--drafter'), 'drafter=auto 时走包默认');

  // 关投机解码 + 限并发 + 非 PLE 模型不传 --ple-io + 不支持的 KV 回退首选项
  const dense = {
    id: 'qwen38-27b',
    files: { model: 'E:\\LLM\\Qwen3.8-27B-NVFP4.basalt' },
    basalt: { family: 'qwen38-27b', hasVision: false, hasDflash2: false, hasMtp: false, hasPle: false, kvChoices: ['fp16'] },
    launch: { ctx: 131072, kv: 'int8', vision: true, drafter: 'off', pleIo: 'ram', maxRunning: 4, fitMaxTokens: false, extra: '--vram-reserve-mib 1024' },
  };
  const a2 = basaltEng.buildArgs(dense, engine, { port: 8085 });
  assert.equal(a2[a2.indexOf('--port') + 1], '8085');
  assert.equal(a2[a2.indexOf('--kv') + 1], 'fp16');
  assert.equal(a2[a2.indexOf('--vision') + 1], 'off');
  assert.equal(a2[a2.indexOf('--spec') + 1], '0');
  assert.equal(a2[a2.indexOf('--max-running') + 1], '4');
  assert.ok(!a2.includes('--ple-io'), '无 PLE 表的模型绝不传 --ple-io');
  assert.ok(!a2.includes('--fit-max-tokens'));
  assert.ok(a2.includes('--vram-reserve-mib'));

  // 强制 MTP / DFlash 2
  const aMtp = basaltEng.buildArgs({ ...qwen4, launch: { ...qwen4.launch, drafter: 'mtp' } }, engine);
  assert.equal(aMtp[aMtp.indexOf('--drafter') + 1], 'mtp');
  const aDf = basaltEng.buildArgs({ ...qwen4, launch: { ...qwen4.launch, drafter: 'dflash2' } }, engine);
  assert.equal(aDf[aDf.indexOf('--drafter') + 1], 'dflash2');
});

test('basalt.ready：HTTP 200 且 loaded:false 视为 loading 并写 handle.loadPct；仅 loaded:true 才 ready', async () => {
  let payload = { loaded: false, loading: true, percent: 42.4, service: 'basalt' };
  let status = 200;
  const srv = http.createServer((req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const handle = { loadPct: null };
    assert.equal(await basaltEng.ready(port, { handle }), 'loading');
    assert.equal(handle.loadPct, 42);

    payload = { loaded: true, loading: false, percent: 100, service: 'basalt' };
    assert.equal(await basaltEng.ready(port, { handle }), 'ready');
    assert.equal(handle.loadPct, 100);

    status = 503;
    assert.equal(await basaltEng.ready(port, { handle }), 'loading');
  } finally {
    srv.close();
  }
});

test('registry / publish / deploys：多部署登记、默认 basalt 引擎切换、菜单名与估算', () => {
  const t = tmpDir();
  try {
    const paths = dataPaths(t.dir); ensureDirs(paths);
    const reg = createRegistry(paths);
    reg.upsertEngine({ id: 'basalt-v0.7.0', kind: 'basalt', version: 'v0.7.0', dir: 'C:\\b7', exe: 'C:\\b7\\bin\\basalt.exe', managed: true });
    assert.equal(reg.basaltCurrent(), 'basalt-v0.7.0');
    reg.upsertEngine({ id: 'basalt-v0.8.0', kind: 'basalt', version: 'v0.8.0', dir: 'C:\\b8', exe: 'C:\\b8\\bin\\basalt.exe', managed: true });
    assert.equal(reg.basaltCurrent(), 'basalt-v0.8.0');
    reg.selectBasalt('basalt-v0.7.0');
    assert.equal(reg.basaltCurrent(), 'basalt-v0.7.0');

    const m = cleanModel({
      id: 'qwen4-35b-a3b', label: 'Qwen4 35B-A3B',
      kind: 'basalt', engine: 'basalt-v0.7.0',
      files: { model: 'E:\\LLM\\Qwen4-35B-A3B-NVFP4.basalt' },
      basalt: { family: 'qwen4-35b-a3b', build: 'nvfp4', hasVision: true, hasDflash2: true, hasMtp: true, hasPle: true, ctxMax: 1048576, kvChoices: ['int8', 'fp16'] },
      launch: { ctx: 262144, kv: 'int8', vision: true, drafter: 'auto', pleIo: 'ram', maxRunning: 0, fitMaxTokens: true },
      thinking: { template: 'qwen4' }, agents: ['claude', 'dimensio'],
    });
    reg.upsertModel(m);
    const flat = reg.model('qwen4-35b-a3b');
    assert.equal(flat.kind, 'basalt');
    assert.equal(flat.basalt.hasDflash2, true);
    assert.equal(reg.engineFor({ kind: 'basalt', engine: 'missing' })?.id, 'basalt-v0.7.0');

    assert.equal(engineLabel(flat, reg), 'Basalt v0.7.0');
    assert.equal(engineShort(flat), 'Basalt');
    assert.equal(menuLabel(flat), 'Qwen4 35B-A3B · Basalt');
    const spec = modelSpec(flat);
    assert.equal(spec.vision, true);
    assert.equal(spec.contextWindow, 262144);
    assert.equal(basaltCtxMax(flat.basalt), 1048576);
    assert.equal(spdOf(flat).ctxMax, 1048576);

    const estRam = basaltEstimate(flat, { ctx: 262144, kv: 'int8', pleIo: 'ram' }, { availMiB: 30000, ramAvailGB: 80 });
    const estSsd = basaltEstimate(flat, { ctx: 262144, kv: 'int8', pleIo: 'direct' }, { availMiB: 30000, ramAvailGB: 80 });
    assert.equal(estRam.basalt, true);
    assert.ok(estRam.ram.needGB > estSsd.ram.needGB, 'pleIo=ram 应比 direct 多占 n-gram 内存');
    // 当传入的 rec 是 Strata 部署时，绝不能把 Strata 的 ramMeasuredGB 误当作 Basalt 实测校准
    const estFromStrata = basaltEstimate({ ...flat, kind: 'strata', meta: { arch: 'qwen4exp', ramMeasuredGB: 39.3, calib: { ctx: 262144, vramMiB: 26000 } } }, { ctx: 262144, kv: 'int8', pleIo: 'ram' }, { availMiB: 30000, ramAvailGB: 80 });
    assert.equal(estFromStrata.ram.needGB, estRam.ram.needGB);
  } finally {
    t.cleanup();
  }
});

test('thinking.rewriteBody：Basalt 映射 preserve_thinking→preserve_reasoning、写顶层 reasoning_effort 与 include_usage', () => {
  const m = { id: 'qwen4-35b-a3b', kind: 'basalt', thinking: { template: 'qwen4' } };
  const on = rewriteBody({
    model: 'qwen4-35b-a3b',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
    reasoning_effort: 'high',
    chat_template_kwargs: { preserve_thinking: true },
  }, m);
  assert.equal(on.temperature, 1.0);
  assert.equal(on.reasoning_effort, 'high');
  assert.equal(on.chat_template_kwargs?.preserve_reasoning, true);
  assert.equal(on.stream_options?.include_usage, true);

  const off = rewriteBody({
    model: 'qwen4-35b-a3b',
    messages: [{ role: 'user', content: 'hi' }],
    reasoning_effort: 'none',
  }, m);
  assert.equal(off.reasoning_effort, 'none');
  assert.equal(off.chat_template_kwargs?.enable_thinking, false);
});

test('basaltCandidateFor：官方 Qwen4 推荐候选，跳过 Heretic/无审查模型，非 Blackwell 返回 null', () => {
  const t = tmpDir();
  try {
    const paths = dataPaths(t.dir); ensureDirs(paths);
    const reg = createRegistry(paths);
    const blackwell = { platform: 'win32', arch: 'x64', vendor: 'nvidia', name: 'RTX 5090', cc: 12.0, cuda: '13.5' };
    const ada = { platform: 'win32', arch: 'x64', vendor: 'nvidia', name: 'RTX 4090', cc: 8.9, cuda: '13.0' };
    const baseModel = {
      id: 'qwen4-35b-a3b', label: 'Qwen4 35B-A3B',
      meta: { arch: 'qwen4exp' },
      deploys: [{ id: 'llamacpp', kind: 'llamacpp' }],
    };
    const needEng = basaltCandidateFor(baseModel, { registry: reg, hw: blackwell, availMiB: 30000 });
    assert.equal(needEng?.engineKind, 'basalt');
    assert.equal(needEng?.status, 'need-engine');

    reg.upsertEngine({ id: 'basalt-v0.7.0', kind: 'basalt', version: 'v0.7.0', dir: 'C:\\b7', exe: 'C:\\b7\\bin\\basalt.exe', managed: true });
    const ok = basaltCandidateFor(baseModel, { registry: reg, hw: blackwell, availMiB: 30000 });
    assert.equal(ok?.status, 'ok');
    assert.equal(ok?.family, 'qwen4-35b-a3b');

    assert.equal(basaltCandidateFor(baseModel, { registry: reg, hw: ada, availMiB: 22000 }), null);
    const heretic = { ...baseModel, id: 'qwen4-35b-a3b-heretic', label: 'Qwen4 35B-A3B Heretic' };
    assert.equal(basaltCandidateFor(heretic, { registry: reg, hw: blackwell, availMiB: 30000 }), null, '无审查模型不自动推荐官方包');

    const already = { ...baseModel, deploys: [...baseModel.deploys, { id: 'basalt', kind: 'basalt' }] };
    assert.equal(basaltCandidateFor(already, { registry: reg, hw: blackwell, availMiB: 30000 }), null);
    const trialing = { ...baseModel, deploys: [...baseModel.deploys, { id: 'basalt', kind: 'basalt', trial: true }] };
    assert.equal(basaltCandidateFor(trialing, { registry: reg, hw: blackwell, availMiB: 30000 }), null, '试用中也隐藏虚线候选列');
  } finally {
    t.cleanup();
  }
});

test('basalt-catalog.json 数据完整性', () => {
  const cat = catalog();
  assert.ok(Array.isArray(cat.families) && cat.families.length >= 6);
  const q4 = matchFamily({ arch: 'qwen4exp', name: 'Qwen4 35B-A3B' });
  assert.equal(q4?.k, 'qwen4-35b-a3b');
  assert.deepEqual(kvOptionsFor({ family: 'qwen4-35b-a3b' }), ['int8', 'fp16']);
});
