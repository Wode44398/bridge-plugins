// 网络相关用录制的真实响应（test/fixtures/，12-04 从 ModelScope / Hugging Face 录的）+ 本地假服务。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import * as S from '../lib/sources.mjs';
import { fakeServer, sendJson, serveFile, connectProxy, ggufBuffer, qwenLikeKv, FIX } from './setup-helpers.mjs';

const fx = (n) => JSON.parse(readFileSync(path.join(FIX, n), 'utf8'));
let srv; let proxy; const saved = {}; const savedTargets = { ...S.SPEED_TARGETS };
const HEAD = ggufBuffer(qwenLikeKv(), { pad: 4 << 20 });
const BIG = Buffer.alloc(6 << 20, 7);

before(async () => {
  srv = await fakeServer({
    'GET /api/v1/models/unsloth/Qwen3.5-2B-GGUF/repo/files': (req, res) => sendJson(res, fx('ms-files-qwen35-2b.json')),
    'GET /api/v1/models/unsloth/Qwen3.5-2B-GGUF': (req, res) => sendJson(res, fx('ms-info-qwen35-2b.json')),
    'GET /api/v1/models/nobody/none/repo/files': (req, res) => sendJson(res, { Code: 10010205001, Message: '获取模型目录树失败，信息：record not found', Success: false }),
    'GET /api/models/unsloth/Qwen3.5-2B-GGUF/tree/main': (req, res) => sendJson(res, fx('hf-tree-qwen35-2b.json')),
    'GET /api/models/unsloth/Qwen3.5-2B-GGUF': (req, res) => sendJson(res, fx('hf-info-qwen35-2b.json')),
    'GET /openapi/v1/models': (req, res) => sendJson(res, fx('ms-search-qwen38.json')),
    'GET /api/models': (req, res) => sendJson(res, fx('hf-search-qwen38.json')),
    // 模型文件：HF 式的跨站跳转（resolve → cdn），保留 Range
    'GET /unsloth/Qwen3.5-2B-GGUF/resolve/main/*': (req, res) => { res.writeHead(302, { location: '/cdn/blob' }); res.end(); },
    'GET /models/unsloth/Qwen3.5-2B-GGUF/resolve/master/*': (req, res) => serveFile(req, res, HEAD),
    'GET /cdn/blob': (req, res) => serveFile(req, res, HEAD),
    'GET /big': (req, res) => serveFile(req, res, BIG),
  });
  proxy = await connectProxy();
  for (const k of ['ms', 'hf', 'mirror']) { saved[k] = S.HUBS[k].base; S.HUBS[k].base = srv.base; }
});
after(async () => {
  for (const k of Object.keys(saved)) S.HUBS[k].base = saved[k];
  Object.assign(S.SPEED_TARGETS, savedTargets);
  await srv.close(); await proxy.close();
});

test('列文件：ModelScope 与 Hugging Face 的录制响应解析成同一份（路径、大小、sha256 一致）', async () => {
  const ms = await S.listFiles('ms', 'unsloth/Qwen3.5-2B-GGUF');
  const hf = await S.listFiles('hf', 'unsloth/Qwen3.5-2B-GGUF');
  const pick = (l) => l.filter((f) => f.path.endsWith('.gguf')).map((f) => `${f.path}|${f.size}|${f.sha256}`).sort();
  assert.ok(pick(ms).length > 20);
  assert.deepEqual(pick(ms), pick(hf));
  const q4 = ms.find((f) => f.path === 'Qwen3.5-2B-UD-Q4_K_XL.gguf');
  assert.match(q4.sha256, /^[0-9a-f]{64}$/);
  await assert.rejects(S.listFiles('ms', 'nobody/none'), /找不到|record not found/);
});

test('仓库信息：许可、创建时间、基座、是否受限', async () => {
  const ms = await S.repoInfo('ms', 'unsloth/Qwen3.5-2B-GGUF');
  const hf = await S.repoInfo('hf', 'unsloth/Qwen3.5-2B-GGUF');
  assert.equal(ms.license, 'apache-2.0'); assert.equal(hf.license, 'apache-2.0');
  assert.equal(ms.baseModel, 'Qwen/Qwen3.5-2B'); assert.equal(hf.baseModel, 'Qwen/Qwen3.5-2B');
  assert.equal(hf.gated, false); assert.ok(Date.parse(ms.createdAt) > 0);
});

test('搜仓库：ModelScope 的 openapi 与 HF 的 /api/models；官方 / 社区分得开', async () => {
  const ms = await S.search('ms', 'Qwen3.8');
  assert.ok(ms.some((x) => x.repo === 'unsloth/Qwen3.8-27B-GGUF'));
  assert.ok(ms.every((x) => /gguf/i.test(x.repo) || x.repo));
  const hf = await S.search('hf', 'Qwen3.8');
  assert.ok(hf.length > 0);
  assert.equal(S.isOfficialRepo('Qwen/Qwen3-4B-GGUF'), true);
  assert.equal(S.isOfficialRepo('unsloth/Qwen3.8-27B-GGUF', 'Qwen/Qwen3.8-27B'), false);
  assert.equal(S.isOfficialRepo('Qwen/Qwen3-4B-GGUF', 'Qwen/Qwen3-4B'), true);
});

test('按量化分组：配件（识图、MTP）单列，分片合成一项', () => {
  const files = [
    { path: 'M-UD-Q4_K_XL.gguf', size: 100, sha256: 'a' }, { path: 'mmproj-F16.gguf', size: 10, sha256: 'b' },
    { path: 'MTP/mtp-M-Q4_0.gguf', size: 5, sha256: 'c' }, { path: 'BF16/M-BF16-00002-of-00002.gguf', size: 50, sha256: 'e' },
    { path: 'BF16/M-BF16-00001-of-00002.gguf', size: 50, sha256: 'd' }, { path: 'imatrix_unsloth.gguf', size: 1, sha256: 'x' }, { path: 'README.md', size: 1 },
  ];
  const g = S.groupFiles(files);
  assert.deepEqual(g.quants.map((q) => q.q), ['UD-Q4_K_XL', 'BF16']);
  assert.deepEqual(g.quants[1].files, ['BF16/M-BF16-00001-of-00002.gguf', 'BF16/M-BF16-00002-of-00002.gguf']);
  assert.deepEqual(g.quants[1].sha256, ['d', 'e']);
  assert.deepEqual(g.acc.map((a) => a.role).sort(), ['mmproj', 'mtp']);
  assert.equal(S.accRole('eagle3-gpt-oss-20b-Q8_0.gguf'), 'draft');
});

test('远程读 GGUF 头（Range 取开头，跟随跳转）', async () => {
  const g = await S.remoteGguf('hf', 'unsloth/Qwen3.5-2B-GGUF', 'Qwen3.5-2B-UD-Q4_K_XL.gguf', {}, { totalSize: 123 });
  assert.equal(g.arch, 'qwen35'); assert.equal(g.kvLayers, 16); assert.equal(g.sizeBytes, 123);
  const ranged = srv.hits.filter((h) => h.path === '/cdn/blob');
  assert.ok(ranged.length && ranged.every((h) => /^bytes=0-/.test(h.range)), '跳转后还带着 Range');
});

test('走 HTTP 代理（CONNECT 隧道）；直连不经过代理', async () => {
  proxy.seen.length = 0;
  const viaProxy = await S.getJson(`${srv.base}/api/models/unsloth/Qwen3.5-2B-GGUF`, { proxy: proxy.url });
  assert.equal(viaProxy.id, 'unsloth/Qwen3.5-2B-GGUF');
  assert.equal(proxy.seen.length, 1);
  await S.getJson(`${srv.base}/api/models/unsloth/Qwen3.5-2B-GGUF`, { proxy: '' });
  assert.equal(proxy.seen.length, 1);
  await assert.rejects(S.request(`${srv.base}/x`, { proxy: 'socks5://127.0.0.1:1' }), /只支持 http 代理/);
});

test('线路：没测过时 GitHub / ModelScope 直连、HF 有代理走代理；首选不通换另一条', async () => {
  assert.deepEqual(S.routeFor('github', { proxy: 'http://p:1' }), { proxy: '', alt: 'http://p:1' });
  assert.deepEqual(S.routeFor('hf', { proxy: 'http://p:1' }), { proxy: 'http://p:1', alt: '' });
  assert.deepEqual(S.routeFor('ms', { proxy: 'http://p:1', netPlan: { ms: { via: 'proxy' } } }), { proxy: 'http://p:1', alt: '' });
  assert.equal(S.effectiveHub('hf', { hf: { via: 'direct', mirror: true } }), 'mirror');
  const tried = [];
  const r = await S.withRoute('github', { proxy: 'http://p:1' }, async (p) => { tried.push(p); if (!p) throw new Error('ECONNRESET'); return 'ok'; });
  assert.equal(r, 'ok'); assert.deepEqual(tried, ['', 'http://p:1']);
});

test('测速：直连、走代理各一次，挑快的；huggingface.co 不通改走 hf-mirror', async () => {
  Object.assign(S.SPEED_TARGETS, { github: `${srv.base}/big`, ms: `${srv.base}/big`, hf: `${srv.base}/nope-404`, mirror: `${srv.base}/big` });
  const r = await S.measureNet({ proxy: proxy.url, bytes: 2 << 20, windowMs: 2000 });
  assert.ok(r.results.github.direct.ok && r.results.github.proxy.ok);
  assert.ok(r.plan.github.mbps > 0);
  assert.equal(r.results.hf.direct.ok, false);
  assert.equal(r.plan.hf.mirror, true);
});
