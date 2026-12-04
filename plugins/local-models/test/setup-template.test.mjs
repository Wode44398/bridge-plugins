import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { checkTemplate, normalizeTemplate, guessThinking, intentionalFix, repoFromUrl } from '../lib/template.mjs';
import { HUBS } from '../lib/sources.mjs';
import { tmp, writeGguf, qwenLikeKv, fakeServer, FIX } from './setup-helpers.mjs';

const OFFICIAL = readFileSync(path.join(FIX, 'qwen38-official.jinja'), 'utf8');
const UNSLOTH = readFileSync(path.join(FIX, 'qwen38-unsloth.jinja'), 'utf8');
let srv; const saved = {};

before(async () => {
  srv = await fakeServer({
    // ModelScope 上的官方仓库：Org/Same 模板一致、Org/Diff 不一致、Org/Cfg 只有 tokenizer_config.json
    'GET /models/Org/Same/resolve/master/chat_template.jinja': (req, res) => { res.end('{%- if x %}\n  hello   {{ y }}\n{%- endif %}'); },
    'GET /models/Org/Diff/resolve/master/chat_template.jinja': (req, res) => { res.end(OFFICIAL); },
    'GET /models/Org/Cfg/resolve/master/tokenizer_config.json': (req, res) => { res.end(JSON.stringify({ chat_template: [{ name: 'default', template: 'CFG {{ x }}' }] })); },
  });
  for (const k of ['ms', 'hf', 'mirror']) { saved[k] = HUBS[k].base; HUBS[k].base = srv.base; }
});
after(async () => { for (const k of Object.keys(saved)) HUBS[k].base = saved[k]; await srv.close(); });

test('规范化空白后比；从地址里认仓库', () => {
  assert.equal(normalizeTemplate('﻿a\r\n  b\t\tc  '), 'a b c');
  assert.equal(repoFromUrl('https://huggingface.co/Qwen/Qwen3.8-27B'), 'Qwen/Qwen3.8-27B');
  assert.equal(repoFromUrl('https://www.modelscope.cn/models/Qwen/Qwen3.8-27B'), 'Qwen/Qwen3.8-27B');
  assert.equal(repoFromUrl('Qwen/Qwen3-4B'), 'Qwen/Qwen3-4B');
  assert.equal(repoFromUrl(''), null);
});

test('从模板推思考写法', () => {
  assert.equal(guessThinking(OFFICIAL).template, 'qwen38');
  assert.equal(guessThinking('{% if enable_thinking %}<think>{% endif %}').template, 'enable_thinking');
  assert.equal(guessThinking('{{ reasoning_effort | default("medium") }}').template, 'reasoning_effort');
  assert.equal(guessThinking('{{ messages }}').template, 'none');
});

test('Unsloth 注明修过的模板：认出来、保留，不换官方的', () => {
  assert.match(intentionalFix(UNSLOTH, OFFICIAL), /Unsloth fixes/);
  assert.equal(intentionalFix(OFFICIAL, OFFICIAL), null);
});

test('对照：一致 / 不一致（存官方的）/ 有意修过（保留）/ 只有 tokenizer_config / 没写原仓库', async () => {
  const t = tmp();
  try {
    const f = path.join(t.dir, 'm-Q4_K_M.gguf');
    const tplDir = path.join(t.dir, 'templates');
    writeGguf(f, qwenLikeKv({ 'tokenizer.chat_template': '{%- if x %} hello {{ y }} {%- endif %}' }));
    let r = await checkTemplate({ id: 'a', files: { model: f } }, { officialRepo: 'Org/Same', templatesDir: tplDir });
    assert.equal(r.same, true); assert.equal(r.file, undefined);

    r = await checkTemplate({ id: 'b', files: { model: f } }, { officialRepo: 'Org/Diff', templatesDir: tplDir });
    assert.equal(r.same, false); assert.equal(r.file, 'b.jinja');
    assert.equal(readFileSync(path.join(tplDir, 'b.jinja'), 'utf8'), OFFICIAL);
    assert.match(r.note, /generation/, '官方模板里的 {% generation %} 要提醒一句');

    writeGguf(f, qwenLikeKv({ 'tokenizer.chat_template': UNSLOTH }));
    r = await checkTemplate({ id: 'c', files: { model: f } }, { officialRepo: 'Org/Diff', templatesDir: tplDir });
    assert.equal(r.same, false); assert.equal(r.keep, true); assert.equal(r.file, undefined);
    assert.ok(!existsSync(path.join(tplDir, 'c.jinja')));

    writeGguf(f, qwenLikeKv({ 'tokenizer.chat_template': 'plain {{ x }}' }));
    r = await checkTemplate({ id: 'd', files: { model: f } }, { officialRepo: 'Org/Cfg', templatesDir: tplDir });
    assert.equal(r.same, false); assert.equal(readFileSync(path.join(tplDir, 'd.jinja'), 'utf8'), 'CFG {{ x }}');

    r = await checkTemplate({ id: 'e', files: { model: f } }, { officialRepo: 'Org/Missing', templatesDir: tplDir });
    assert.equal(r.same, true); assert.match(r.note, /没取到/);

    const g = path.join(t.dir, 'nobase.gguf');
    writeGguf(g, { 'general.architecture': 'x', 'tokenizer.chat_template': 'x' });
    r = await checkTemplate({ id: 'f', files: { model: g } }, { templatesDir: tplDir });
    assert.equal(r.same, true); assert.match(r.note, /没写原模型仓库/);
  } finally { t.cleanup(); }
});
