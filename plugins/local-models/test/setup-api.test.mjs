// api-setup.mjs：用假的 ctx、C1 真的登记表（临时目录）、假的调度，和本地假 ModelScope。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { registerSetupRoutes, slugId, findAccessories, estimateRepo } from '../lib/api-setup.mjs';
import { HUBS } from '../lib/sources.mjs';
import { GH } from '../lib/llamabin.mjs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createRegistry } from '../lib/registry.mjs';
import { tmp, sleep, fakeServer, sendJson, serveFile, ggufBuffer, qwenLikeKv, writeGguf } from './setup-helpers.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const MAIN = ggufBuffer(qwenLikeKv({ 'general.name': 'R', 'tokenizer.chat_template': '{% if enable_thinking %}x{% endif %}' }), { pad: 200000 });
const MM = ggufBuffer({ 'general.architecture': 'clip', 'general.type': 'mmproj' }, { pad: 50000 });
let remoteSha = sha(MAIN);
let srv; const savedHubs = {}; const savedGh = GH.api;
let t; let ctx; let registry; let api; const routes = new Map(); const events = []; const schedules = []; const notices = new Map(); const loads = [];

function msFiles() {
  return { Code: 200, Success: true, Data: { Files: [
    { Type: 'blob', Path: 'R-Q4_K_M.gguf', Size: MAIN.length, Sha256: remoteSha },
    { Type: 'blob', Path: 'R-Q8_0.gguf', Size: MAIN.length * 2, Sha256: 'c'.repeat(64) },
    { Type: 'blob', Path: 'mmproj-F16.gguf', Size: MM.length, Sha256: sha(MM) },
    { Type: 'blob', Path: 'README.md', Size: 10, Sha256: 'd'.repeat(64) },
  ] } };
}

before(async () => {
  srv = await fakeServer({
    'GET /api/v1/models/o/R-GGUF/repo/files': (req, res) => sendJson(res, msFiles()),
    'GET /api/v1/models/o/R-GGUF': (req, res) => sendJson(res, { Code: 200, Data: { License: 'apache-2.0', CreatedTime: 1700000000, LastUpdatedTime: 1700000000, BaseModel: ['Qwen/R'], IsAccessible: 1 } }),
    'GET /models/o/R-GGUF/resolve/master/R-Q4_K_M.gguf': (req, res) => serveFile(req, res, MAIN),
    'GET /models/o/R-GGUF/resolve/master/mmproj-F16.gguf': (req, res) => serveFile(req, res, MM),
  });
  for (const k of ['ms', 'hf', 'mirror']) { savedHubs[k] = HUBS[k].base; HUBS[k].base = srv.base; }
  GH.api = `${srv.base}/gh`; // 定时任务里查 llama.cpp 新版：本地 404，不出网
  t = tmp('lm-c2-api-');
  const paths = dataPaths(path.join(t.dir, 'data')); ensureDirs(paths);
  registry = createRegistry(paths);
  const store = new Map();
  store.set('doctor', { at: new Date().toISOString(), tier: '16g', tierLabel: '16 GB 显卡', checks: [], hw: { platform: process.platform, arch: 'x64', gpu: { vendor: 'nvidia', totalMiB: 16376, backend: 'cuda', cuda: '13.5', cc: 8.9 }, ram: { totalGB: 32 } } });
  store.set('localDirs', []);
  // 上回查到的最新版（存的时候还没装它，newer 是 true）：装上以后页面不该再提示下载它
  store.set('llamacppLatest', { tag: 'b200', date: '2026-12-04', newer: true, stable: null, checkedAt: 1 });
  ctx = {
    dataDir: paths.root, log() {}, warn() {},
    route: (m, p, h) => { if (routes.has(`${m} ${p}`)) throw new Error('重复登记 ' + p); routes.set(`${m} ${p}`, h); },
    http: { host: () => true, json: (res, s, o) => { res.status = s; res.body = o; res.headersSent = true; }, body: async (req) => req.body },
    bus: { toPage: (type, p) => events.push([type, p]) },
    store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    net: { proxy: () => '' },
    schedule: (id, when, fn) => { schedules.push({ id, when, fn }); return { runNow: fn }; },
    notify: () => {}, onDispose: () => {},
  };
  const deps = {
    registry, paths,
    supervisor: { load: (id) => loads.push(id), snapshot: () => ({ current: null }) },
    policy: () => ({ modelDir: path.join(t.dir, 'models'), routerPort: 8090 }),
    routerInfo: () => ({ url: 'http://127.0.0.1:1/v1', port: 1, key: 'k' }),
    publish: () => {}, refresh: () => {}, view: async (m) => ({ ...m, state: 'off' }),
    notices: { set: (id, n) => notices.set(id, n), clear: (id) => notices.delete(id) },
    setup: { downloads: null, quickstart: null, latestEngine: null },
  };
  api = await registerSetupRoutes(ctx, deps);
  ctx._deps = deps;
});
after(async () => { GH.api = savedGh; for (const k of Object.keys(savedHubs)) HUBS[k].base = savedHubs[k]; api?.downloads.stop(); await srv.close(); t.cleanup(); });

async function call(method, sub, { query = {}, body } = {}) {
  const h = routes.get(`${method} /api/plugin/local-models/${sub}`);
  assert.ok(h, `没有登记 ${method} ${sub}`);
  const url = new URL(`http://x/api/plugin/local-models/${sub}?${new URLSearchParams(query)}`);
  const res = { status: 0, body: null, headersSent: false };
  await h({ body: body || {}, on() {} }, res, url);
  if (res.status >= 400) { const e = new Error(res.body?.error || `HTTP ${res.status}`); e.status = res.status; throw e; }
  return res.body;
}

test('登记了契约第 5 节里归 C2 的接口；定时任务只登一次；三个钩子都接上了', () => {
  for (const r of ['GET doctor', 'GET recommend', 'GET sources/search', 'GET sources/repo', 'POST downloads/start', 'GET downloads', 'POST downloads/cancel', 'POST downloads/finish',
    'GET local/scan', 'POST local/probe', 'POST local/dirs', 'POST engines/llamacpp/check', 'POST engines/llamacpp/install', 'POST quickstart/start', 'POST quickstart/cancel', 'GET quickstart', 'POST models/accept', 'POST models/template']) {
    const [m, p] = r.split(' ');
    assert.ok(routes.has(`${m} /api/plugin/local-models/${p}`), r);
  }
  assert.ok(!routes.has('GET /api/plugin/local-models/estimate'), 'estimate 归 C1 的 api.mjs');
  assert.equal(schedules.length, 1); assert.deepEqual(schedules[0].when, { daily: '05:17', label: '核对模型文件与 llama.cpp 新版' });
  const d = ctx._deps.setup;
  assert.equal(typeof d.downloads, 'function'); assert.equal(typeof d.quickstart, 'function'); assert.equal(typeof d.latestEngine, 'function');
  assert.ok(Array.isArray(d.quickstart().steps));
});

test('「GitHub 上有新版」按现在登记着的版本现算，不信存下的 newer', () => {
  const d = ctx._deps.setup;
  assert.equal(d.latestEngine().newer, true, '一个 llama.cpp 都没有');
  registry.upsertEngine({ id: 'llamacpp-b150-cuda', kind: 'llamacpp', version: 'b150', backend: 'cuda', dir: t.dir, managed: false });
  assert.equal(d.latestEngine().newer, true, '装着的比它旧');
  registry.upsertEngine({ id: 'llamacpp-b200-cuda', kind: 'llamacpp', version: 'b200', backend: 'cuda', variant: '13.5', dir: t.dir, managed: true, fellBack: [{ backend: 'cuda', variant: '13.5', note: 'x' }, { backend: 'weird', note: 'y' }] });
  assert.equal(d.latestEngine().newer, false, '刚装上这一版');
  assert.equal(d.latestEngine().tag, 'b200');
  // 登记表留住 variant / fellBack（认不出的后端记 unknown）
  const e = registry.engine('llamacpp-b200-cuda');
  assert.equal(e.variant, '13.5');
  assert.deepEqual(e.fellBack, [{ backend: 'cuda', variant: '13.5', note: 'x' }, { backend: 'unknown', note: 'y' }]);
  for (const id of ['llamacpp-b150-cuda', 'llamacpp-b200-cuda']) registry.removeEngine(id);
});

test('推荐：按存着的体检结果（16 GB）', async () => {
  const r = await call('GET', 'recommend');
  assert.equal(r.tier, '16g'); assert.equal(r.default.id, 'qwen3.5-9b-q8'); assert.ok(r.more.length);
  // 页面读的形状：repo 是字符串（ModelScope 的），两边的在 repos 里；gb 是 GB
  assert.equal(typeof r.default.repo, 'string'); assert.equal(r.default.repos.ms, r.default.repo); assert.ok(r.default.gb > 1);
});

test('仓库详情：按量化分组、标推荐、估显存', async () => {
  const r = await call('GET', 'sources/repo', { query: { hub: 'ms', repo: 'o/R-GGUF' } });
  assert.deepEqual(r.quants.map((q) => q.q), ['Q4_K_M', 'Q8_0']);
  assert.ok(r.quants.find((q) => q.q === 'Q4_K_M').rec);
  assert.ok(r.quants.every((q) => q.est > 0 && ['ok', 'tight', 'over'].includes(q.verdict)));
  assert.equal(r.acc[0].role, 'mmproj');
  assert.equal(r.arch, 'qwen35'); assert.equal(r.thinking.template, 'enable_thinking');
  await assert.rejects(call('GET', 'sources/repo', { query: { hub: 'ms', repo: 'bad name' } }), /作者\/仓库/);
});

test('下载 → 下完登记成「待确认」→ 保存（改名、勾去向、保存并加载）', async () => {
  const { id } = await call('POST', 'downloads/start', { body: { hub: 'ms', repo: 'o/R-GGUF', quant: 'Q4_K_M', acc: { mmproj: true } } });
  let m;
  for (let i = 0; i < 200; i++) { m = registry.models().find((x) => x.meta?.source?.repo === 'o/R-GGUF'); if (m) break; await sleep(50); }
  assert.ok(m, '下完自动登记');
  assert.equal(m.pending, true);
  assert.equal(m.thinking.template, 'enable_thinking');
  assert.ok(m.files.mmproj && m.launch.vision);
  assert.equal(m.meta.source.files.length, 2);
  const list = await call('GET', 'downloads');
  assert.equal(list.items[0].state, 'done'); assert.equal(list.items[0].files.length, 2);
  // 下完带识别结果（形状同 local/probe）：GGUF 头 + 建议的 files
  const det = list.items[0].detect;
  assert.ok(det, '下完的任务带 detect'); assert.equal(det.arch, 'qwen35'); assert.equal(det.hasTemplate, true); assert.equal(det.chatTemplate, undefined);
  assert.ok(det.files.model.endsWith('R-Q4_K_M.gguf') && det.files.mmproj.endsWith('mmproj-F16.gguf'));
  assert.ok(events.some(([type]) => type === 'download'));
  const r = await call('POST', 'downloads/finish', { body: { id, label: '我的模型', modelId: 'my-r', agents: ['claude'], load: true } });
  assert.equal(r.model.id, 'my-r'); assert.equal(r.model.label, '我的模型'); assert.equal(r.model.pending, undefined);
  assert.deepEqual(registry.model('my-r').agents, ['claude']);
  assert.ok(!registry.model(m.id) || m.id === 'my-r');
  assert.deepEqual(loads, ['my-r']);
});

test('每天的核对：作者重新上传 → remoteChanged + 提示条；对上了就清掉', async () => {
  remoteSha = 'e'.repeat(64);
  const out = await schedules[0].fn({});
  assert.deepEqual(out.changed, ['my-r']);
  assert.equal(registry.model('my-r').meta.source.remoteChanged, true);
  assert.match(notices.get('remote-my-r').text, /作者.*重新上传了文件.*添加模型 › 下载/);
  remoteSha = sha(MAIN);
  await schedules[0].fn({});
  assert.equal(registry.model('my-r').meta.source.remoteChanged, false);
  assert.ok(!notices.has('remote-my-r'));
});

test('本机文件：扫目录（配件挂在主模型下）、探一个文件给出登记草稿', async () => {
  const dir = path.join(t.dir, 'local'); mkdirSync(path.join(dir, 'Foo', 'MTP'), { recursive: true }); mkdirSync(path.join(dir, 'Foo', 'DFlash'), { recursive: true });
  writeGguf(path.join(dir, 'Foo', 'Foo-UD-Q4_K_XL.gguf'), qwenLikeKv({ 'general.name': 'Foo' }));
  writeGguf(path.join(dir, 'Foo', 'mmproj-F16.gguf'), { 'general.architecture': 'clip' });
  writeGguf(path.join(dir, 'Foo', 'MTP', 'mtp-Foo-Q4_0.gguf'), { 'general.architecture': 'qwen35' });
  writeGguf(path.join(dir, 'Foo', 'DFlash', 'Foo-Q8_0.gguf'), { 'general.architecture': 'qwen35' });   // DFlash 目录里的草稿：文件名不带 dflash
  await call('POST', 'local/dirs', { body: { add: dir } });
  const s = await call('GET', 'local/scan');
  assert.ok(s.dirs.includes(dir));
  const item = s.items.find((x) => x.path.endsWith('Foo-UD-Q4_K_XL.gguf'));
  assert.ok(item); assert.equal(item.registered, false); assert.equal(item.arch, 'qwen35');
  assert.ok(item.acc.mmproj && item.acc.draft);
  assert.ok(!s.items.some((x) => /mmproj|mtp-/.test(path.basename(x.path)) || /DFlash/.test(x.path)));
  const p = await call('POST', 'local/probe', { body: { path: item.path } });
  // 建议的 files：同目录的识图模块、MTP、DFlash 草稿都认出来
  assert.equal(p.files.model, item.path);
  assert.match(p.files.mmproj, /mmproj-F16/); assert.match(p.files.draft, /mtp-Foo/); assert.match(p.files.dflash, /DFlash[\\/]Foo-Q8_0/);
  assert.equal(p.record.files.dflash, p.files.dflash);
  assert.equal(p.hasTemplate, true); assert.equal(p.thinking.template, 'qwen38'); assert.equal(p.thinking.def, 'medium');   // Qwen3.8 系新装默认 medium
  assert.equal(p.record.launch.spec, 'mtp'); assert.equal(p.record.launch.vision, true); assert.equal(p.record.launch.ctx, 32768);
  assert.equal(p.record.thinking.template, 'qwen38');
  assert.ok(p.est.total > 0);
  const missing = await call('POST', 'local/probe', { body: { path: path.join(dir, 'none.gguf') } });
  assert.match(missing.error, /不存在/);
});

test('小工具：id 规整、找配件', () => {
  assert.equal(slugId('Qwen3.8-27B-UD-Q4_K_XL.gguf'), 'qwen3.8-27b-ud-q4_k_xl');
  assert.equal(slugId('???'), 'model');
  const f = path.join('/m', 'A', 'a-Q4_K_M.gguf');
  const acc = findAccessories(f, [f, path.join('/m', 'A', 'mmproj-BF16.gguf'), path.join('/m', 'A', 'mmproj-F16.gguf'), path.join('/m', 'A', 'MTP', 'mtp-a.gguf'), path.join('/m', 'B', 'mmproj-F16.gguf')]);
  assert.equal(path.basename(acc.mmproj), 'mmproj-F16.gguf'); assert.match(acc.draft, /mtp-a/); assert.equal(acc.dflash, null);
});

test('估算没下的仓库：列远端文件、读一个量化的头，按仓库缓存', async () => {
  const a = await estimateRepo({ hub: 'ms', repo: 'o/R-GGUF', quant: 'Q4_K_M', launch: { ctx: 32768, kv: 'q8_0', vision: true, spec: 'off' }, net: {} });
  const b = await estimateRepo({ hub: 'ms', repo: 'o/R-GGUF', quant: 'Q8_0', launch: { ctx: 32768, kv: 'q8_0', vision: true, spec: 'off' }, net: {} });
  assert.ok(a.total > 0 && b.total > a.total, '大的量化估得多');
  assert.ok(a.vision > 0, '仓库里有识图模块就算上');
});

test('手动核对远端：remote/check 跑一遍同一个任务', async () => {
  const r = await call('POST', 'remote/check');
  assert.ok(Array.isArray(r.changed));
});
