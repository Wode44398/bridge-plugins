// 图像模型的数据面：登记表（kind image、去向固定 studio、启动参数规整与严格校验、migrations 落盘）、
// 发布（文本服务不带图像、图像服务的 spec）、迁移第二步（假的 ctx.ops.call）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.mjs';
import { makeImageHome, IMAGE_MODEL_ID } from './image-helpers.mjs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createRegistry, cleanModel, cleanEngine, checkImageLaunch, IMAGE_DEFAULTS } from '../lib/registry.mjs';
import { buildSpec, buildImageSpec } from '../lib/publish.mjs';
import { migrateLocalImage, imageRecord } from '../lib/migrate.mjs';

test('登记表：图像模型去向固定 studio、启动参数宽松规整；图像引擎记录；严格校验同 Studio', () => {
  const m = cleanModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home: 'E:\\LLM\\qwen-image-2.1', port: '8190' }, launch: { dtype: 'float16', vaeTileSize: 999, junk: 1, cpuThreads: 40 }, agents: ['claude'], thinking: { template: 'qwen38' } });
  assert.equal(m.kind, 'image');
  assert.equal(m.engine, 'qwen-image');
  assert.deepEqual(m.image, { home: 'E:\\LLM\\qwen-image-2.1', port: 8190 });
  assert.deepEqual(m.launch, { ...IMAGE_DEFAULTS, dtype: 'float16' });
  assert.deepEqual(m.agents, ['studio']);
  assert.equal(m.thinking.template, 'none');
  assert.equal(cleanModel({ id: 'x', kind: 'image', image: { home: 'relative\\dir' } }).image.home, '', '只认绝对路径');
  const e = cleanEngine({ id: 'qwen-image', kind: 'qwen-image', script: 'C:\\b\\server.py', managed: true, addedAt: 5 });
  assert.deepEqual(e, { id: 'qwen-image', kind: 'qwen-image', addedAt: 5, script: 'C:\\b\\server.py', managed: true });
  // 严格校验：合并在现有参数上；不认识的键、不合规的值都 400
  assert.deepEqual(checkImageLaunch({ offload: 'sequential', vaeTileSize: 768 }, m.launch), { ...m.launch, offload: 'sequential', vaeTileSize: 768 });
  for (const bad of [{ dtype: 'fp8' }, { offload: 'layer' }, { vaeTiling: 1 }, { vaeTileSize: 300 }, { tf32: 'yes' }, { cpuThreads: 0 }, { cpuThreads: 2.5 }, { nope: true }]) {
    assert.throws(() => checkImageLaunch(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
});

test('登记表：migrations 落盘，重读、整表替换（saveAll）都保留', () => {
  const t = tmpDir('lm-p-data-');
  try {
    const paths = dataPaths(t.dir); ensureDirs(paths);
    const r = createRegistry(paths);
    assert.deepEqual(r.migrations(), []);
    r.addMigration('local-image');
    r.addMigration('local-image');
    r.saveAll([{ id: 'a', kind: 'llamacpp', files: { model: 'C:\\a.gguf' } }]);
    const j = JSON.parse(readFileSync(paths.models, 'utf8'));
    assert.deepEqual(j.migrations, ['local-image']);
    assert.deepEqual(createRegistry(paths).migrations(), ['local-image']);
    assert.equal(createRegistry(paths).models().length, 1);
  } finally { t.cleanup(); }
});

test('发布：文本服务不带图像模型；图像服务只在有图像模型、能用、bridge 认 studio 接管键时发', () => {
  const img = cleanModel({ id: IMAGE_MODEL_ID, label: 'Qwen Image 2.1', kind: 'image', image: { home: 'E:\\x', port: 8190 } });
  const txt = cleanModel({ id: 'tiny', kind: 'llamacpp', files: { model: 'E:\\t.gguf' }, agents: ['claude'] });
  const usable = () => true;
  const s = buildSpec({ models: [img, txt], usable, loadedId: IMAGE_MODEL_ID, routerUrl: 'http://127.0.0.1:8090/v1', key: 'k' });
  assert.deepEqual(s.models.map((m) => m.id), ['tiny']);
  assert.equal(buildSpec({ models: [img], usable, routerUrl: 'http://127.0.0.1:8090/v1', key: 'k' }), null, '只有图像模型：文本服务不发');
  const imageUrl = (id) => `http://127.0.0.1:8090/image/${id}`;
  const spec = buildImageSpec({ models: [txt, img], usable, loadedId: IMAGE_MODEL_ID, imageUrl, key: 'k', canTakeover: true });
  assert.deepEqual(spec, {
    id: 'image', name: '本机模型 · 图像', protocol: 'openai', baseUrl: 'http://127.0.0.1:8090/image/qwen-image-2.1-local',
    apiKey: 'k', authStyle: 'bearer', agents: [], takeover: { studio: 'local' },
    models: [{ id: IMAGE_MODEL_ID, label: 'Qwen Image 2.1', local: true, loaded: true }],
  });
  assert.equal(buildImageSpec({ models: [img], usable, loadedId: '', imageUrl, key: 'k', canTakeover: true }).models[0].loaded, false);
  assert.equal(buildImageSpec({ models: [img], usable, imageUrl, key: 'k', canTakeover: false }), null, '老 bridge 不认 studio 键：不发，Studio 照旧自己管');
  assert.equal(buildImageSpec({ models: [img], usable: () => false, imageUrl, key: 'k', canTakeover: true }), null, '缺文件不发');
  assert.equal(buildImageSpec({ models: [txt], usable, imageUrl, key: 'k', canTakeover: true }), null);
  assert.equal(buildImageSpec({ models: [img], usable, imageUrl: () => '', key: 'k', canTakeover: true }), null, '路由没起来不发');
});

test('迁移第二步：问 studio.local_image → 装好了就登记（启动参数读 home/settings.json）、记上 local-image；没 ops.call / 读操作不在 → 下次再试', async () => {
  const t = tmpDir('lm-p-data-');
  try {
    const paths = dataPaths(path.join(t.dir, 'data')); ensureDirs(paths);
    const reg = createRegistry(paths);
    const home = makeImageHome(t.dir);
    writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ dtype: 'float16', offload: 'sequential', vaeTiling: false, vaeTileSize: 512, tf32: false, cpuThreads: 12 }));
    writeFileSync(path.join(home, 'model', 'w.safetensors'), Buffer.alloc(1000));
    // 老 bridge：没有 ops.call
    let r = await migrateLocalImage({ registry: reg, ops: { has: () => false } });
    assert.equal(r.retry, true);
    // 读操作不在（Studio 没开）
    const calls = [];
    r = await migrateLocalImage({ registry: reg, ops: { has: () => true, call: async (n) => { calls.push(n); throw Object.assign(new Error('没有操作'), { code: 'not_found' }); } } });
    assert.equal(r.retry, true);
    assert.deepEqual(calls, ['studio.local_image']);
    assert.deepEqual(reg.migrations(), [], '没问到不记');
    // 问到了、装好了
    const ops = { has: () => true, call: async () => ({ installed: true, home, port: 8191, settings: { dtype: 'bfloat16' }, state: 'off' }) };
    r = await migrateLocalImage({ registry: reg, ops });
    assert.equal(r.done, true);
    assert.equal(r.registered, true);
    const m = reg.model(IMAGE_MODEL_ID);
    assert.equal(m.kind, 'image');
    assert.deepEqual(m.image, { home, port: 8191 });
    assert.deepEqual(m.launch, { dtype: 'float16', offload: 'sequential', vaeTiling: false, vaeTileSize: 512, tf32: false, cpuThreads: 12 });
    assert.deepEqual(m.agents, ['studio']);
    assert.equal(m.meta.source.hub, 'migrate');
    assert.ok(m.meta.sizeBytes >= 1000);
    assert.deepEqual(reg.migrations(), ['local-image']);
    // 用户移除了：不会再加回来
    reg.removeModel(IMAGE_MODEL_ID);
    r = await migrateLocalImage({ registry: reg, ops });
    assert.equal(r.done, false);
    assert.equal(reg.model(IMAGE_MODEL_ID), null);
  } finally { t.cleanup(); }
});

test('迁移第二步：Studio 没装 → 不登记但记上；已经迁移过文本模型的登记表（没有 migrations 字段）照样跑', async () => {
  const t = tmpDir('lm-p-data-');
  try {
    const paths = dataPaths(t.dir); ensureDirs(paths);
    writeFileSync(paths.models, JSON.stringify({ v: 1, models: [{ id: 'qwen3.8-27b', kind: 'llamacpp', files: { model: 'E:\\LLM\\q.gguf' }, agents: ['dimensio'] }] }));
    const reg = createRegistry(paths);
    const r = await migrateLocalImage({ registry: reg, ops: { has: () => true, call: async () => ({ installed: false, home: 'E:\\LLM\\qwen-image-2.1', port: 8190 }) } });
    assert.equal(r.done, true);
    assert.equal(r.registered, false);
    assert.equal(reg.models().length, 1);
    assert.deepEqual(createRegistry(paths).migrations(), ['local-image']);
    // imageRecord：launch 读不到 settings.json 时为空（登记表补默认）
    const rec = cleanModel(imageRecord({ home: path.join(t.dir, 'none'), hub: 'install', sizeBytes: 5 }));
    assert.deepEqual(rec.launch, IMAGE_DEFAULTS);
    assert.equal(rec.meta.source.hub, 'install');
  } finally { t.cleanup(); }
});
