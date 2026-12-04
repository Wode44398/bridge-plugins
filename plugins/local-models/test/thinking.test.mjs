// 请求体改写：四种模板 × 各档、档位来源优先级、采样补齐、Strata / llama.cpp 的差异。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rewriteBody, applyThinking, levelOf } from '../lib/thinking.mjs';

const model = (template, extra = {}) => ({
  id: 'm', kind: 'llamacpp',
  thinking: { template, efforts: ['off', 'low', 'medium', 'xhigh'], def: 'xhigh' },
  sampling: { temperature: null, top_p: null, top_k: null, min_p: null },
  ...extra,
});
const LEVELS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

test('qwen38：各档写进 chat_template_kwargs（minimal 按 low），顶层思考字段删掉', () => {
  const want = { off: false, none: false, minimal: 'low', low: 'low', medium: 'medium', high: 'xhigh', xhigh: 'xhigh', max: 'xhigh' };
  for (const lv of LEVELS) {
    const out = applyThinking({ reasoning_effort: lv, reasoning: { effort: 'low' }, enable_search: true, search_options: {} }, model('qwen38'));
    const kw = out.chat_template_kwargs;
    if (want[lv] === false) { assert.equal(kw.enable_thinking, false, lv); assert.equal(kw.reasoning_effort, undefined, lv); }
    else { assert.equal(kw.reasoning_effort, want[lv], lv); assert.notEqual(kw.enable_thinking, false, lv); }
    assert.equal(kw.preserve_thinking, true, '补 preserve_thinking');
    for (const k of ['reasoning_effort', 'reasoning', 'enable_thinking', 'enable_search', 'search_options']) assert.equal(k in out, false, `${lv}：顶层 ${k} 应删掉`);
  }
});

test('enable_thinking：off / none → false，其余（含 minimal）→ true', () => {
  for (const lv of LEVELS) {
    const out = applyThinking({ reasoning_effort: lv }, model('enable_thinking'));
    assert.equal(out.chat_template_kwargs.enable_thinking, !['off', 'none'].includes(lv), lv);
    assert.equal(out.reasoning_effort, undefined);
  }
});

test('reasoning_effort：写顶层 low / medium / high', () => {
  const want = { off: 'low', none: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' };
  for (const lv of LEVELS) {
    const out = applyThinking({ chat_template_kwargs: { reasoning_effort: lv }, reasoning: { effort: 'x' } }, model('reasoning_effort'));
    assert.equal(out.reasoning_effort, want[lv], lv);
    assert.equal(out.reasoning, undefined);
    assert.equal(out.chat_template_kwargs, undefined, 'kwargs 里的档位挪走后空了就删');
  }
});

test('none：去掉所有思考字段，留下别的 kwargs', () => {
  const out = applyThinking({ reasoning_effort: 'high', reasoning: { effort: 'high' }, enable_thinking: true, chat_template_kwargs: { enable_thinking: true, foo: 1 } }, model('none'));
  assert.deepEqual(out.chat_template_kwargs, { foo: 1 });
  for (const k of ['reasoning_effort', 'reasoning', 'enable_thinking']) assert.equal(k in out, false);
});

test('档位来源优先级：kwargs > 顶层 reasoning_effort > reasoning.effort > 模型默认', () => {
  assert.equal(levelOf({ chat_template_kwargs: { reasoning_effort: 'low' }, reasoning_effort: 'high', reasoning: { effort: 'medium' } }), 'low');
  assert.equal(levelOf({ chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'high' }), 'off');
  assert.equal(levelOf({ reasoning_effort: 'high', reasoning: { effort: 'medium' } }), 'high');
  assert.equal(levelOf({ reasoning: { effort: 'medium' } }), 'medium');
  assert.equal(levelOf({}), '');
  // 没写档：按模型默认 xhigh
  assert.equal(applyThinking({}, model('qwen38')).chat_template_kwargs.reasoning_effort, 'xhigh');
  // 默认档是 medium 的模型
  const m = model('qwen38'); m.thinking.def = 'medium';
  assert.equal(applyThinking({}, m).chat_template_kwargs.reasoning_effort, 'medium');
  // 顶层 preserve_thinking 挪进 kwargs，kwargs 里已有的优先
  assert.equal(applyThinking({ preserve_thinking: false }, model('qwen38')).chat_template_kwargs.preserve_thinking, false);
  assert.equal(applyThinking({ preserve_thinking: false, chat_template_kwargs: { preserve_thinking: true } }, model('qwen38')).chat_template_kwargs.preserve_thinking, true);
});

test('采样：请求里没有的按登记的补；有的不动', () => {
  const m = model('qwen38', { sampling: { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0 } });
  const out = rewriteBody({ model: 'm', temperature: 0.2 }, m);
  assert.equal(out.temperature, 0.2);
  assert.equal(out.top_p, 0.95);
  assert.equal(out.top_k, 20);
  assert.equal(out.min_p, 0);
});

test('Strata：删 parallel_tool_calls、一定补温度、model 换成服务名', () => {
  const m = { ...model('qwen38'), kind: 'strata', strata: { names: ['strata-flash-iq3s', 'x'] } };
  const out = rewriteBody({ model: 'strata-orca', parallel_tool_calls: true, tools: [{ type: 'function', function: { name: 'a' } }] }, m);
  assert.equal('parallel_tool_calls' in out, false);
  assert.equal(out.temperature, 1.0);
  assert.equal(out.model, 'strata-flash-iq3s');
  // dimensio 发来的样子：kwargs 里带档、parallel_tool_calls:true；Strata 也补 preserve_thinking、删 parallel_tool_calls
  const d = rewriteBody({ model: 'strata-flash-iq3s', parallel_tool_calls: true, chat_template_kwargs: { reasoning_effort: 'medium' } }, m);
  assert.deepEqual(d.chat_template_kwargs, { reasoning_effort: 'medium', preserve_thinking: true });
  assert.equal('parallel_tool_calls' in d, false);
  // 登记了温度就用登记的
  m.sampling = { temperature: 0.7 };
  assert.equal(rewriteBody({ model: 'x' }, m).temperature, 0.7);
});

test('llama.cpp：带工具且没写 parallel_tool_calls 补 true；写了不动；model 原样', () => {
  const m = model('qwen38');
  const tools = [{ type: 'function', function: { name: 'a' } }];
  assert.equal(rewriteBody({ model: 'qwen3.8-27b', tools }, m).parallel_tool_calls, true);
  assert.equal(rewriteBody({ model: 'qwen3.8-27b', tools, parallel_tool_calls: false }, m).parallel_tool_calls, false);
  assert.equal('parallel_tool_calls' in rewriteBody({ model: 'qwen3.8-27b' }, m), false);
  assert.equal(rewriteBody({ model: 'qwen3.8-27b' }, m).model, 'qwen3.8-27b');
});

test('已在跑的服务：model 换成对方的型号名', () => {
  const m = { ...model('none'), kind: 'external', external: { baseUrl: 'http://x/v1', remote: 'llama3:8b' } };
  assert.equal(rewriteBody({ model: 'llama3-8b' }, m).model, 'llama3:8b');
});

test('发布的档位表：minimal 按 low 写', async () => {
  const { effortValue } = await import('../lib/publish.mjs');
  assert.deepEqual(effortValue('qwen38', 'minimal'), { chat_template_kwargs: { reasoning_effort: 'low' } });
  assert.deepEqual(effortValue('enable_thinking', 'minimal'), { chat_template_kwargs: { enable_thinking: true } });
  assert.deepEqual(effortValue('reasoning_effort', 'minimal'), { reasoning_effort: 'low' });
  assert.deepEqual(effortValue('qwen38', 'none'), { chat_template_kwargs: { enable_thinking: false } });
});
