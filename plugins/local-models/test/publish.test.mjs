// 发布 spec：缺文件不发、loaded 标记、规格写全、默认模型、没有可发的就撤掉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSpec, modelSpec, createPublisher } from '../lib/publish.mjs';
import { cleanModel as cleanStored, flatten } from '../lib/registry.mjs';
// 0.3.0 起 cleanModel 回存盘的样子（分部署）；发布拿的是拍平成在用那份的视图
const cleanModel = (r) => flatten(cleanStored(r));

const qwen = cleanModel({
  id: 'qwen3.8-27b', label: 'Qwen3.8 27B', kind: 'llamacpp', engine: 'llamacpp-b11435-cuda',
  files: { model: 'E:\\LLM\\m.gguf', mmproj: 'E:\\LLM\\mmproj.gguf', draft: 'E:\\LLM\\mtp.gguf' },
  launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp' },
  thinking: { template: 'qwen38', efforts: ['off', 'low', 'medium', 'xhigh'], def: 'xhigh' },
  maxOut: 32768, agents: ['dimensio'],
});
const strata = cleanModel({
  id: 'strata-flash-iq3s', label: 'Strata · 官方 IQ3_S', kind: 'strata', engine: 'strata',
  strata: { variant: 'flash-iq3s', env: 'official', names: ['strata-flash-iq3s'], required: [], mmproj: '..\\x.gguf' },
  launch: { ctx: 65536, vision: false }, thinking: { template: 'qwen38', def: 'medium' }, agents: ['dimensio', 'claude'], aliases: ['strata-orca'],
});
const missing = cleanModel({ id: 'gone', kind: 'llamacpp', files: { model: 'E:\\nope.gguf' }, agents: ['claude'] });
const plain = cleanModel({ id: 'tiny', kind: 'llamacpp', files: { model: 'E:\\t.gguf' }, launch: { ctx: 8192, vision: true }, maxOut: 65536, thinking: { template: 'none' }, agents: [] });

test('规格写全：上下文 / 输出上限 / 识图 / 思考档位表 / 默认档 / local / loaded / aliases', () => {
  const s = modelSpec(qwen, { loaded: true });
  assert.equal(s.id, 'qwen3.8-27b');
  assert.equal(s.label, 'Qwen3.8 27B · llama.cpp', '菜单里的名字带在用那份部署的引擎');
  assert.deepEqual(s.agents, ['dimensio']);
  assert.equal(s.contextWindow, 131072);
  assert.equal(s.maxOutput, 32768);
  assert.equal(s.vision, true);
  assert.equal(s.video, false);
  assert.equal(s.audio, false);
  assert.equal(s.thinking, 'effort');
  assert.deepEqual(s.efforts, [
    { id: 'off', name: '关', value: { chat_template_kwargs: { enable_thinking: false } } },
    { id: 'low', name: 'low', value: { chat_template_kwargs: { reasoning_effort: 'low' } } },
    { id: 'medium', name: 'medium', value: { chat_template_kwargs: { reasoning_effort: 'medium' } } },
    { id: 'xhigh', name: 'xhigh', value: { chat_template_kwargs: { reasoning_effort: 'xhigh' } } },
  ]);
  assert.equal(s.effortDefault, 'xhigh');
  assert.equal(s.cacheTtl, 0);
  assert.equal(s.local, true);
  assert.equal(s.loaded, true);
  const st = modelSpec(strata, { loaded: false });
  assert.equal(st.loaded, false);
  assert.deepEqual(st.aliases, ['strata-orca']);
  assert.equal(st.contextWindow, 65536);
  assert.equal(st.vision, false);
  assert.equal(st.effortDefault, 'medium');
  // 识图开着但没有识图模块 → false；输出上限不超过上下文；没有思考 → thinking none
  const p = modelSpec(plain);
  assert.equal(p.vision, false);
  assert.equal(p.maxOutput, 8192);
  assert.equal(p.thinking, 'none');
  assert.deepEqual(p.efforts, []);
});

test('buildSpec：缺文件的不发、默认模型优先已加载的、服务级字段照契约', () => {
  const usable = (m) => m.id !== 'gone';
  const s = buildSpec({ models: [missing, qwen, strata], usable, loadedId: 'strata-flash-iq3s', routerUrl: 'http://127.0.0.1:8090/v1', key: 'k', members: true });
  assert.deepEqual(s.models.map((m) => m.id), ['qwen3.8-27b', 'strata-flash-iq3s']);
  assert.equal(s.defaultModel, 'strata-flash-iq3s');
  assert.equal(s.models.find((m) => m.id === 'strata-flash-iq3s').loaded, true);
  assert.equal(s.models.find((m) => m.id === 'qwen3.8-27b').loaded, false);
  assert.equal(s.id, 'default');
  assert.equal(s.name, '本机模型');
  assert.equal(s.protocol, 'openai');
  assert.equal(s.baseUrl, 'http://127.0.0.1:8090/v1');
  assert.equal(s.apiKey, 'k');
  assert.equal(s.authStyle, 'bearer');
  assert.deepEqual(s.agents, ['claude', 'dimensio', 'codex', 'agy']);
  assert.equal(s.members, true);
  assert.equal(s.timeoutSec, 1800);
  assert.equal(s.retries, 2);
  assert.equal(s.logo, '');
  assert.deepEqual(s.takeover, { dimensio: 'local' });
  assert.deepEqual(s.compat, { promptCaching: false, stripBetas: true, slimBody: true, replayReasoning: true });
  // 没加载的：默认取第一个有去向的
  assert.equal(buildSpec({ models: [plain, qwen], usable: () => true, loadedId: '', routerUrl: 'http://x/v1', key: 'k' }).defaultModel, 'qwen3.8-27b');
  // 一个能发的都没有 / 路由没起来 → null
  assert.equal(buildSpec({ models: [missing], usable, routerUrl: 'http://x/v1', key: 'k' }), null);
  assert.equal(buildSpec({ models: [qwen], usable, routerUrl: '', key: 'k' }), null);
});

test('createPublisher：内容没变不重复登记；没有可发的就撤掉；再有了重新登记', () => {
  const calls = [];
  let disposed = 0;
  const ctx = { models: { provide: (spec) => { calls.push(['provide', spec.models.length]); return { update: (p) => calls.push(['update', p.models.length]), dispose: () => { disposed++; } }; } } };
  let spec = buildSpec({ models: [qwen], usable: () => true, routerUrl: 'http://x/v1', key: 'k' });
  const pub = createPublisher(ctx, () => spec);
  pub.sync(); pub.sync();
  assert.deepEqual(calls, [['provide', 1]]);
  spec = buildSpec({ models: [qwen, strata], usable: () => true, routerUrl: 'http://x/v1', key: 'k' });
  pub.sync();
  assert.deepEqual(calls.at(-1), ['update', 2]);
  spec = null;
  pub.sync();
  assert.equal(disposed, 1);
  assert.equal(pub.active, false);
  spec = buildSpec({ models: [qwen], usable: () => true, routerUrl: 'http://x/v1', key: 'k' });
  pub.sync();
  assert.deepEqual(calls.at(-1), ['provide', 1]);
});
