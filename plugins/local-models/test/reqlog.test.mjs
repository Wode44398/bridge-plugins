// 请求记录：token / 速度解析、SSE 旁听、内存上限与落盘轮转、当天累计；登记表的校验与原子写。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseUsage, sseWatcher, createReqLog } from '../lib/reqlog.mjs';
import { createRegistry, cleanModel } from '../lib/registry.mjs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { tmpDir } from './helpers.mjs';

test('parseUsage：usage 优先，timings 兜底，速度取 timings', () => {
  assert.deepEqual(parseUsage({ usage: { prompt_tokens: 100, completion_tokens: 20 }, timings: { prompt_per_second: 1234.56, predicted_per_second: 98.76 } }), { inT: 100, outT: 20, pfTps: 1234.6, genTps: 98.8 });
  // 没有 usage：prompt_n + cache_n、predicted_n；没有 per_second 按毫秒算
  assert.deepEqual(parseUsage({ timings: { prompt_n: 10, cache_n: 90, prompt_ms: 5, predicted_n: 50, predicted_ms: 500 } }), { inT: 100, outT: 50, pfTps: 2000, genTps: 100 });
  assert.deepEqual(parseUsage({}), { inT: null, outT: null, pfTps: null, genTps: null });
});

test('sseWatcher：首块正文时间、最后的 usage、[DONE]、错误；跨块拆开的行也认', () => {
  const w = sseWatcher();
  w.feed(': loading 50%\n\n');
  w.feed('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\ndata: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n');
  w.feed('\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3},"timi');
  w.feed('ngs":{"predicted_per_second":50}}\n\ndata: [DONE]\n\n');
  const d = w.done();
  assert.ok(d.firstAt > 0);
  assert.equal(d.sawDone, true);
  assert.deepEqual(d.usage, { inT: 7, outT: 3, pfTps: null, genTps: 50 });
  const e = sseWatcher();
  e.feed('data: {"error":{"message":"x","type":"engine_error"}}\n\n');
  assert.equal(e.done().error.type, 'engine_error');
});

test('请求记录：内存 500 条、落盘满 2 MB 轮转、当天累计、重开读回来', () => {
  const t = tmpDir();
  try {
    const file = path.join(t.dir, 'requests.jsonl');
    const old = path.join(t.dir, 'requests.1.jsonl');
    const pushed = [];
    const log = createReqLog({ file, oldFile: old, onAdd: (r) => pushed.push(r) });
    const pad = 'x'.repeat(4000);
    for (let i = 0; i < 600; i++) log.add({ who: 'claude', model: 'm', inT: 10, outT: 2, status: 200, pad });
    assert.equal(pushed.length, 600);
    assert.equal(log.list(1000).length, 500);
    assert.equal(log.list(3).length, 3);
    assert.equal(log.today().n, 600);
    assert.equal(log.today().inT, 6000);
    assert.equal(log.today().outT, 1200);
    assert.ok(existsSync(old), '满 2 MB 轮转');
    assert.ok(statSync(file).size < 2 * 1024 * 1024);
    const again = createReqLog({ file, oldFile: old });
    assert.ok(again.list(500).length > 0);
    assert.equal(again.list(1)[0].who, 'claude');
  } finally { t.cleanup(); }
});

test('登记表：坏记录丢掉、id 规范、别名不撞、原子写没有残留临时文件', () => {
  const t = tmpDir();
  try {
    const paths = dataPaths(t.dir); ensureDirs(paths);
    const reg = createRegistry(paths);
    assert.equal(cleanModel({ id: 'Bad Id!' }), null);
    assert.equal(cleanModel({ id: 'UPPER' }).id, 'upper');
    const a = reg.upsertModel({ id: 'a', kind: 'llamacpp', files: { model: 'E:\\a.gguf', mmproj: 'relative.gguf' }, agents: ['claude', 'nobody'], aliases: ['old-a', 'a'] });
    assert.deepEqual(a.files, { model: 'E:\\a.gguf' }, '相对路径不收');
    assert.deepEqual(a.agents, ['claude']);
    assert.deepEqual(a.aliases, ['old-a'], '别名不能是自己');
    assert.equal(a.launch.ctx, 32768);
    assert.equal(a.launch.spec, 'off');
    const b = reg.upsertModel({ id: 'b', kind: 'llamacpp', aliases: ['old-a', 'old-b'] });
    assert.deepEqual(b.aliases, ['old-b'], '别人用了的别名去掉');
    assert.throws(() => reg.upsertModel({ id: 'old-a' }), /别名/);
    assert.equal(reg.find('OLD-A').id, 'a');
    const p = reg.patchModel('a', { launch: { ctx: 65536 } });
    assert.equal(p.launch.ctx, 65536);
    assert.equal(p.launch.kv, 'q8_0', '一层合并');
    reg.upsertEngine({ id: 'llamacpp-b1-cuda', kind: 'llamacpp', dir: 'E:\\l' });
    assert.equal(reg.currentEngine(), 'llamacpp-b1-cuda');
    assert.equal(reg.engineFor(reg.model('a')).id, 'llamacpp-b1-cuda', '记录里的引擎不在了退到默认那台');
    assert.ok(readdirSync(t.dir).every((f) => !f.endsWith('.tmp')));
    const j = JSON.parse(readFileSync(paths.models, 'utf8'));
    assert.equal(j.v, 2, '0.3.0 起存盘是分部署的样子');
    assert.equal(j.models.length, 2);
  } finally { t.cleanup(); }
});
