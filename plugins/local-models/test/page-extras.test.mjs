// 给页面补的后端字段：提示条按钮形状、文件清单、Strata 的内存估算、待确认（pending）记录、测速 / 验收的来源。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cleanAction } from '../index.mjs';
import { strataEstimate } from '../lib/api.mjs';
import * as strata from '../lib/engines/strata.mjs';
import * as llamacpp from '../lib/engines/llamacpp.mjs';
import { strataRecords, STRATA_RAM_GB } from '../lib/migrate.mjs';
import { cleanModel as cleanStored, flatten } from '../lib/registry.mjs';
// 0.3.0 起 cleanModel 回存盘的样子（分部署）；这些测试要的是拍平成在用那份的视图
const cleanModel = (r) => flatten(cleanStored(r));
import { makeRig, tmpDir } from './helpers.mjs';

test('提示条按钮：只收约定的 open / call 形状', () => {
  assert.deepEqual(cleanAction({ label: '看看', open: 'model:qwen3.8-27b' }), { label: '看看', open: 'model:qwen3.8-27b' });
  assert.deepEqual(cleanAction({ label: '升级', open: 'engine:llamacpp', call: 'engines/llamacpp/install', body: { tag: 'b1' }, done: '开始装了' }),
    { label: '升级', open: 'engine:llamacpp', call: 'engines/llamacpp/install', body: { tag: 'b1' }, done: '开始装了' });
  assert.deepEqual(cleanAction({ open: 'doctor' }), { label: '去看看', open: 'doctor' });
  assert.equal(cleanAction({ label: 'x', open: 'http://evil' }), null);
  assert.equal(cleanAction({ label: 'x', call: '../../api/x' }), null);
  assert.equal(cleanAction(null), null);
});

test('文件清单：llama.cpp 分片 / 识图 / MTP / 草稿；Strata 按用途分类、缺的标出来；ramGB', () => {
  const t = tmpDir();
  try {
    const d = path.join(t.dir, 'm');
    mkdirSync(d, { recursive: true });
    for (const f of ['w-00001-of-00002.gguf', 'w-00002-of-00002.gguf', 'mm.gguf']) writeFileSync(path.join(d, f), 'abcd');
    const m = cleanModel({ id: 'a', kind: 'llamacpp', files: { model: path.join(d, 'w-00001-of-00002.gguf'), mmproj: path.join(d, 'mm.gguf'), draft: path.join(d, 'mtp.gguf'), dflash: path.join(d, 'df.gguf') } });
    const fl = llamacpp.fileList(m, {});
    assert.deepEqual(fl.map((x) => [x.role, path.basename(x.path), x.bytes, x.missing]), [
      ['权重', 'w-00001-of-00002.gguf', 4, false], ['权重', 'w-00002-of-00002.gguf', 4, false], ['识图模块', 'mm.gguf', 4, false], ['MTP 头', 'mtp.gguf', 0, true], ['草稿模型', 'df.gguf', 0, true],
    ]);
    const eng = { id: 'strata', kind: 'strata', dir: path.join(t.dir, 'Strata'), port: 8081 };
    const recs = strataRecords(eng, {});
    assert.deepEqual(recs.map((r) => r.meta.ramGB), [49.8, 49.8, 68]);
    assert.equal(STRATA_RAM_GB['flash-nvfp4'], 68);
    const roles = strata.fileList(cleanModel(recs[2]), eng).map((x) => x.role);
    for (const r of ['引擎程序', '转换完成标记', '分词表', '稠密层', 'PLE 表', 'MTP 头', '识图模块']) assert.ok(roles.includes(r), `${r}：${roles.join('、')}`);
    assert.ok(strata.fileList(cleanModel(recs[0]), eng).every((x) => x.missing));
    assert.ok(strata.fileList(cleanModel(recs[0]), eng).filter((x) => x.role === '权重').length === 2);
  } finally { t.cleanup(); }
});

test('Strata 估算：常驻 + KV 流式的内存、能给专家缓存的显存', () => {
  const m = cleanModel(strataRecords({ id: 'strata', kind: 'strata', dir: 'E:\\Strata' }, {})[0]);
  const e = strataEstimate(m, { ctx: 131072, kv: 'int8', stream: true, vision: false }, { availMiB: 30000, freeBytes: 80e9 });
  assert.equal(e.ram.residentGB, 49.8);
  assert.equal(e.ram.streamGB, 1.8);
  assert.equal(e.ram.needGB, 51.6);
  assert.equal(e.ram.availGB, 80);
  assert.ok(e.ram.cacheMiB > 20000 && e.ram.cacheMiB < 30000);
  assert.equal(e.verdict, 'ok');
  // 不流式：KV 全在显存，内存只要常驻那份；k8v4 不支持流式
  const k = strataEstimate(m, { ctx: 131072, kv: 'k8v4', stream: true }, { availMiB: 30000, freeBytes: 80e9 });
  assert.equal(k.ram.streamGB, 0);
  assert.ok(k.ram.cacheMiB < e.ram.cacheMiB);
  // 内存不够 → over；在跑模型占的内存算回可用
  assert.equal(strataEstimate(m, {}, { availMiB: 30000, freeBytes: 20e9 }).verdict, 'over');
  assert.equal(strataEstimate(m, {}, { availMiB: 30000, freeBytes: 20e9, curRamGB: 50 }).verdict, 'ok');
  // 显存几乎没了 → over
  assert.equal(strataEstimate(m, {}, { availMiB: 2000, freeBytes: 80e9 }).verdict, 'over');
});

test('待确认（pending）：登记表存得下、路由不放行、/v1/models 标 unavailable；测速 / 验收记成 bench / accept', async () => {
  const rig = await makeRig({ models: [{ id: 'a', loadMs: 50 }, { id: 'p', loadMs: 50 }] });
  try {
    const p = rig.registry.patchModel('p', { pending: true });
    assert.equal(p.pending, true);
    assert.equal(rig.registry.patchModel('a', { label: 'A' }).pending, undefined);
    const r = await rig.call({ model: 'p', messages: [] });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error.message, /还没保存/);
    assert.throws(() => rig.supervisor.load('p'), /还没保存/);
    const list = await (await fetch(`${rig.base}/v1/models`, { headers: { authorization: `Bearer ${rig.key}` } })).json();
    assert.equal(list.data.find((x) => x.id === 'p').state, 'unavailable');
    // 保存 = 去掉 pending
    assert.equal(rig.registry.patchModel('p', { pending: false }).pending, undefined);
    for (const who of ['bench', 'accept']) {
      await (await rig.call({ model: 'a', messages: [] }, { headers: { 'x-bridge-agent': who } })).json();
      assert.equal(rig.reqlog.list(1)[0].who, who);
    }
  } finally { await rig.close(); }
});
