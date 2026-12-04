// 页面接口里第二轮的部分（假 ctx、真的登记表）：图像模型的改参数 / 测速 / 去向 / 移除（迁移来的不删文件、插件装的才删），
// image/install 的回包形状、image/register 的校验；已在跑的服务认出 vLLM（上下文、思考写法）、记下引擎、详情里改思考写法；推荐为空的原因。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpDir } from './helpers.mjs';
import { makeImageHome, IMAGE_MODEL_ID } from './image-helpers.mjs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createRegistry } from '../lib/registry.mjs';
import { registerApi } from '../lib/api.mjs';
import { registerImageApi, IMAGE_CATALOG } from '../lib/api-image.mjs';
import { noFitInfo } from '../lib/api-setup.mjs';
import { probe } from '../lib/engines/external.mjs';
import * as R from '../lib/recommend.mjs';

let t, registry, routes, ctx, deps, sup, srv, srvBase;
const events = [];

before(async () => {
  t = tmpDir('lm-p-api-');
  const paths = dataPaths(path.join(t.dir, 'data')); ensureDirs(paths);
  registry = createRegistry(paths);
  routes = new Map();
  ctx = {
    dataDir: paths.root, runtime: { dataRoot: path.join(t.dir, 'root') },
    log() {}, warn() {}, onDispose() {},
    has: (n) => n === 'ops.call',
    ops: { call: async (n) => { if (n !== 'studio.local_image') throw Object.assign(new Error('x'), { code: 'not_found' }); return { installed: true, home: path.join(t.dir, 'studio-home'), port: 8190 }; } },
    route: (m, p, h) => routes.set(`${m} ${p}`, h),
    http: { host: () => true, json: (res, s, o) => { res.status = s; res.body = o; res.headersSent = true; }, body: async (req) => req.body },
  };
  sup = { cur: null, snapCur: null, reloads: [], unloads: 0,
    current: () => sup.cur, snapshot: () => ({ current: sup.snapCur }), reload: (id) => { sup.reloads.push(id); return true; },
    unload: async () => { sup.unloads++; sup.cur = null; }, unloadWait: async () => { sup.unloads++; sup.cur = null; return { ok: true, note: '' }; }, load() {}, noteExternal() {} };
  deps = {
    registry, supervisor: sup, paths, publish() {}, refresh() {}, view: async (m) => ({ ...m }), emit: (type, p) => events.push([type, p]),
    policy: () => ({}), routerInfo: () => ({ url: '', port: 0, key: 'k' }),
  };
  const api = registerApi(ctx, deps);
  deps.route = api.route;
  registerImageApi(ctx, { ...deps, dataRoot: ctx.runtime.dataRoot, installerOpts: { prereq: async () => ({ python: { id: 'python', title: 'Python', ok: 'ok', value: 'Python 3.12.4（py -3）', exe: 'py', args: ['-3'] }, git: { id: 'git', title: 'git', ok: 'ok', value: 'git 2.47' } }) } });
  // 假 vLLM
  srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: '/models/Qwen3-8B', object: 'model', owned_by: 'vllm', max_model_len: 40960 }, { id: 'openai/gpt-oss-20b', owned_by: 'vllm', max_model_len: 131072 }] })); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  srvBase = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => { await new Promise((r) => srv.close(r)); t.cleanup(); });

async function call(method, sub, body, query = '') {
  const h = routes.get(`${method} /api/plugin/local-models/${sub}`);
  assert.ok(h, `没有登记 ${method} ${sub}`);
  const res = { status: 0, body: null, headersSent: false };
  await h({ body: body || {}, on() {} }, res, new URL(`http://x/api/plugin/local-models/${sub}${query}`));
  return res;
}

test('图像模型：改启动参数（校验同 Studio、写回 settings.json、在跑就重新加载、正在生成 409）；测速 400、去向不动、没有思考写法', async () => {
  const home = makeImageHome(path.join(t.dir, 'm1'));
  registry.upsertModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home, port: 8190 }, meta: { source: { hub: 'migrate' } } });
  let r = await call('POST', 'models/update', { id: IMAGE_MODEL_ID, patch: { launch: { vaeTileSize: 300 } } });
  assert.equal(r.status, 400);
  r = await call('POST', 'models/update', { id: IMAGE_MODEL_ID, patch: { launch: { offload: 'sequential' }, label: '千问画图' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.model.launch.offload, 'sequential');
  assert.equal(r.body.model.label, '千问画图');
  assert.equal(r.body.reload, false);
  assert.equal(JSON.parse(readFileSync(path.join(home, 'settings.json'), 'utf8')).offload, 'sequential');
  // 在跑：重新加载；正在生成：409
  sup.cur = { id: IMAGE_MODEL_ID, phase: 'on' }; sup.snapCur = { id: IMAGE_MODEL_ID, inflight: 0 };
  r = await call('POST', 'models/update', { id: IMAGE_MODEL_ID, patch: { launch: { tf32: false } } });
  assert.equal(r.body.reload, true);
  assert.deepEqual(sup.reloads, [IMAGE_MODEL_ID]);
  sup.snapCur = { id: IMAGE_MODEL_ID, inflight: 1, gen: { step: 3, steps: 40 } };
  r = await call('POST', 'models/update', { id: IMAGE_MODEL_ID, patch: { launch: { tf32: true } } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /等这张出完/);
  sup.cur = null; sup.snapCur = null;
  assert.equal((await call('POST', 'models/update', { id: IMAGE_MODEL_ID, patch: { thinking: { template: 'qwen38' } } })).status, 400);
  r = await call('POST', 'models/bench', { id: IMAGE_MODEL_ID });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, '图像模型不用这个');
  await call('POST', 'models/agents', { ids: [IMAGE_MODEL_ID], agents: ['claude'], mode: 'set' });
  assert.deepEqual(registry.model(IMAGE_MODEL_ID).agents, ['studio']);
  // 估算：没量过回 null
  r = await call('GET', 'estimate', null, `?id=${IMAGE_MODEL_ID}`);
  assert.equal(r.body.total, null);
});

test('移除图像模型：没有安装标记的一律不删（带了 deleteFiles、记成 install 也不删，回 filesKept）；有标记只删标记里列的项', async () => {
  const home = registry.model(IMAGE_MODEL_ID).image.home;
  let r = await call('POST', 'models/remove', { id: IMAGE_MODEL_ID, deleteFiles: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.filesKept, true);
  assert.deepEqual(r.body.deleted, []);
  assert.ok(existsSync(path.join(home, 'model', '.verified.json')));
  // 记成 install 但目录里没有标记：照样不删
  const home2 = makeImageHome(path.join(t.dir, 'm2'));
  registry.upsertModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home: home2 }, meta: { source: { hub: 'install' } } });
  r = await call('POST', 'models/remove', { id: IMAGE_MODEL_ID, deleteFiles: true });
  assert.equal(r.body.filesKept, true);
  assert.ok(existsSync(path.join(home2, 'model')));
  // 有标记：只删标记里列的（列了 ../ 这种越界的也不认）、再删标记；home 里还有别的就留着 home
  writeFileSync(path.join(home2, 'runtime.key'), 'k');
  writeFileSync(path.join(home2, 'keep-me.txt'), '用户自己放的');
  writeFileSync(path.join(home2, '.local-models-install.json'), JSON.stringify({ by: 'local-models', items: ['venv', 'model', 'runtime.key', '..', '../m1'], done: true }));
  registry.upsertModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home: home2 }, meta: { source: { hub: 'install' } } });
  r = await call('POST', 'models/remove', { id: IMAGE_MODEL_ID, deleteFiles: true });
  assert.equal(r.body.filesKept, false);
  assert.ok(!existsSync(path.join(home2, 'venv')) && !existsSync(path.join(home2, 'model')) && !existsSync(path.join(home2, 'runtime.key')));
  assert.ok(!existsSync(path.join(home2, '.local-models-install.json')));
  assert.ok(existsSync(path.join(home2, 'keep-me.txt')), '标记里没列的不删');
  assert.ok(existsSync(path.join(t.dir, 'm1')), '越界的名字不认');
  assert.equal(registry.model(IMAGE_MODEL_ID), null);
});

test('image/install：任务状态 + platform / home / found / python / catalog；image/register 校验与 409；目录已装好时 install 直接登记', async () => {
  let r = await call('GET', 'image/install');
  assert.equal(r.status, 200);
  const b = r.body;
  for (const k of ['state', 'pct', 'note', 'logTail', 'error', 'platform', 'home', 'found', 'python', 'catalog']) assert.ok(k in b, k);
  assert.equal(b.state, 'idle');
  assert.equal(b.platform, process.platform);
  assert.equal(b.home, path.join(t.dir, 'studio-home'), '建议装到 Studio 现在用的目录');
  assert.equal(b.found, null);
  assert.deepEqual(b.python, { id: 'python', title: 'Python', ok: 'ok', value: 'Python 3.12.4（py -3）' });
  assert.deepEqual(b.catalog, IMAGE_CATALOG);
  assert.equal(b.registered, false);
  // Studio 的目录装好了 → found
  const studioHome = makeImageHome(path.join(t.dir, 'x'));
  ctx.ops.call = async () => ({ installed: true, home: studioHome, port: 8190 });
  r = await call('GET', 'image/install');
  assert.equal(r.body.found, studioHome);
  // register：缺 python / 缺校验标记 → 400
  const bare = path.join(t.dir, 'bare'); mkdirSync(path.join(bare, 'model'), { recursive: true });
  r = await call('POST', 'image/register', { home: bare });
  assert.equal(r.status, 400); assert.match(r.body.error, /Python 环境/);
  const half = makeImageHome(path.join(t.dir, 'half'), { verified: false });
  r = await call('POST', 'image/register', { home: half });
  assert.equal(r.status, 400); assert.match(r.body.error, /校验/);
  r = await call('POST', 'image/register', { home: 'rel' });
  assert.equal(r.status, 400);
  r = await call('POST', 'image/register', { home: studioHome });
  assert.equal(r.status, 200);
  assert.equal(r.body.model.kind, 'image');
  assert.equal(r.body.model.meta.source.hub, 'migrate', '不是插件自己装的目录：记成 migrate（移除时不删）');
  assert.ok(registry.engines().some((e) => e.kind === 'qwen-image'), '登记了图像引擎记录');
  assert.equal((await call('POST', 'image/register', { home: studioHome })).status, 409);
  r = await call('GET', 'image/install');
  assert.equal(r.body.registered, true);
  assert.equal(r.body.found, null);
  registry.removeModel(IMAGE_MODEL_ID);
  // install 指到已经装好的目录：不跑脚本，直接登记
  r = await call('POST', 'image/install', { home: studioHome });
  assert.equal(r.body.registered, true);
  registry.removeModel(IMAGE_MODEL_ID);
});

test('已在跑的服务：认出 vLLM（上下文、按型号猜思考写法）；登记时记下引擎与上下文；详情里改思考写法；图像模型不认', async () => {
  const pr = await probe(srvBase, '');
  assert.equal(pr.ok, true);
  assert.equal(pr.engine, 'vllm');
  assert.deepEqual(pr.models, [
    { remote: '/models/Qwen3-8B', label: 'Qwen3-8B', contextWindow: 40960, template: 'enable_thinking' },
    { remote: 'openai/gpt-oss-20b', label: 'gpt-oss-20b', contextWindow: 131072, template: 'reasoning_effort' },
  ]);
  const r = await call('POST', 'endpoints/add', { url: srvBase, engine: 'vllm', models: pr.models.map((m) => ({ ...m })) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const [a, b] = r.body.models;
  assert.equal(a.external.engine, 'vllm');
  assert.equal(a.launch.ctx, 40960);
  assert.equal(a.thinking.template, 'enable_thinking');
  assert.equal(b.thinking.template, 'reasoning_effort');
  // 改思考写法：档位表按新写法重排
  const u = await call('POST', 'models/update', { id: a.id, patch: { thinking: { template: 'qwen38' } } });
  assert.equal(u.status, 200);
  assert.equal(u.body.model.thinking.template, 'qwen38');
  assert.deepEqual(u.body.model.thinking.efforts, ['off', 'low', 'medium', 'xhigh']);
  assert.equal((await call('POST', 'models/update', { id: a.id, patch: { thinking: { template: 'bogus' } } })).status, 400);
  // 只改默认档照旧
  assert.equal((await call('POST', 'models/update', { id: a.id, patch: { thinking: { def: 'low' } } })).body.model.thinking.def, 'low');
});

test('推荐为空：清单里没有放得下的 → default 为空；原因带内存与显卡', () => {
  // 1 GB 内存、没有显卡：清单里最小的也放不下
  const doc = { tier: 'cpu', hw: { gpu: null, ram: { totalGB: 1 } } };
  assert.equal(R.list(doc).default, null);
  assert.deepEqual(noFitInfo(doc), { reason: 'no-fit', ramGB: 1, gpu: null });
  assert.ok(R.list({ tier: 'cpu', hw: { gpu: null, ram: { totalGB: 4 } } }).default, '4 GB 还有小模型可推');
  assert.deepEqual(noFitInfo({ hw: { gpu: { name: 'GTX 1050', totalMiB: 2048, backend: 'cuda' }, ram: { totalGB: 8 } } }), { reason: 'no-fit', ramGB: 8, gpu: { name: 'GTX 1050', totalMiB: 2048 } });
});

void events;

test('目录写法：Studio 回的正斜杠 home 登记时规范成本机写法；老记录读出来也规范；image/register 同样', async () => {
  const winish = (p) => p.replace(/\\/g, '/');
  const home = makeImageHome(path.join(t.dir, 'slash'));
  // 老记录：models.json 里存的是正斜杠
  registry.upsertModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home: winish(home) } });
  assert.equal(registry.model(IMAGE_MODEL_ID).image.home, path.resolve(home));
  registry.removeModel(IMAGE_MODEL_ID);
  const r = await call('POST', 'image/register', { home: winish(home) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.model.image.home, path.resolve(home));
  registry.removeModel(IMAGE_MODEL_ID);
  // 迁移第二步
  const { migrateLocalImage } = await import('../lib/migrate.mjs');
  const { createRegistry: mk } = await import('../lib/registry.mjs');
  const p2 = dataPaths(path.join(t.dir, 'data-slash')); ensureDirs(p2);
  const reg2 = mk(p2);
  await migrateLocalImage({ registry: reg2, ops: { has: () => true, call: async () => ({ installed: true, home: winish(home), port: 8190 }) } });
  assert.equal(reg2.model(IMAGE_MODEL_ID).image.home, path.resolve(home));
});
