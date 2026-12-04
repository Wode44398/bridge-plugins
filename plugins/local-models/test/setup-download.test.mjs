import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync, statSync } from 'node:fs';
import { createDownloads, safeDest } from '../lib/download.mjs';
import { HUBS } from '../lib/sources.mjs';
import { fakeServer, serveFile, tmp, sleep } from './setup-helpers.mjs';

const A = randomBytes(3 << 20); const B = randomBytes(700 << 10);
const sha = (b) => createHash('sha256').update(b).digest('hex');
let srv; const saved = {}; const mode = { cutFirst: 0, ignoreRange: false, slow: false };

before(async () => {
  srv = await fakeServer({
    'GET /models/o/r/resolve/master/a.gguf': async (req, res) => {
      if (mode.slow) { serveFile(req, res, A, { cutAfter: 64 << 10 }); return; }
      if (mode.cutFirst > 0) { mode.cutFirst--; serveFile(req, res, A, { cutAfter: 1 << 20 }); return; }
      serveFile(req, res, A, { ignoreRange: mode.ignoreRange });
    },
    'GET /models/o/r/resolve/master/sub/b.gguf': (req, res) => serveFile(req, res, B),
    'GET /models/o/r/resolve/master/gone.gguf': (req, res) => { res.writeHead(404); res.end(); },
    'GET /o/r/resolve/main/a.gguf': (req, res) => serveFile(req, res, A),
  });
  for (const k of ['ms', 'hf', 'mirror']) { saved[k] = HUBS[k].base; HUBS[k].base = srv.base; }
});
after(async () => { for (const k of Object.keys(saved)) HUBS[k].base = saved[k]; await srv.close(); });

async function waitState(dls, id, states, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const it = dls.get(id);
    if (it && states.includes(it.state)) return it;
    if (Date.now() - t0 > ms) throw new Error(`等不到 ${states}（现在 ${it?.state} ${it?.error || ''}）`);
    await sleep(50);
  }
}
const job = (dir, files) => ({ hub: 'ms', repo: 'o/r', dir, files, modelId: 'm1' });

test('下两个文件：核大小与 sha256、.part 改名、进度回调、落盘', async () => {
  const t = tmp();
  try {
    const progress = []; const done = [];
    const dls = createDownloads({ file: path.join(t.dir, 'downloads.json'), onProgress: (id, p) => progress.push(p), onDone: (id) => done.push(id) });
    const id = dls.queue(job(t.dir, [{ path: 'a.gguf', size: A.length, sha256: sha(A) }, { path: 'sub/b.gguf', size: B.length, sha256: sha(B), role: 'mmproj' }]));
    const it = await waitState(dls, id, ['done', 'error']);
    assert.equal(it.state, 'done', it.error);
    assert.ok(readFileSync(path.join(t.dir, 'a.gguf')).equals(A));
    assert.ok(readFileSync(path.join(t.dir, 'sub', 'b.gguf')).equals(B));
    assert.ok(!existsSync(path.join(t.dir, 'a.gguf.part')));
    assert.deepEqual(done, [id]);
    assert.equal(it.pct, 100);
    const disk = JSON.parse(readFileSync(path.join(t.dir, 'downloads.json'), 'utf8'));
    assert.equal(disk.items[0].state, 'done');
    // 同一个任务再排一次：文件都在、sha 对，直接完成
    const id2 = dls.queue(job(t.dir, [{ path: 'a.gguf', size: A.length, sha256: sha(A) }]));
    assert.equal((await waitState(dls, id2, ['done', 'error'])).state, 'done');
    dls.stop();
  } finally { t.cleanup(); }
});

test('断线自动重试并从断点接着下（Range）', async () => {
  const t = tmp();
  try {
    mode.cutFirst = 2;
    const dls = createDownloads({ file: path.join(t.dir, 'd.json'), retryBaseMs: 30 });
    const id = dls.queue(job(t.dir, [{ path: 'a.gguf', size: A.length, sha256: sha(A) }]));
    const it = await waitState(dls, id, ['done', 'error']);
    assert.equal(it.state, 'done', it.error);
    assert.ok(readFileSync(path.join(t.dir, 'a.gguf')).equals(A));
    const ranges = srv.hits.filter((h) => h.path === '/models/o/r/resolve/master/a.gguf' && h.range).map((h) => h.range);
    assert.ok(ranges.some((r) => r !== 'bytes=0-' && /^bytes=\d+-$/.test(r)), '续传带了 Range');
    dls.stop();
  } finally { mode.cutFirst = 0; t.cleanup(); }
});

test('插件重启后接着下：上次在跑的回到排队，从 .part 续传', async () => {
  const t = tmp();
  try {
    const file = path.join(t.dir, 'd.json');
    mode.slow = true;
    const dls = createDownloads({ file, retryBaseMs: 5000 });
    const id = dls.queue(job(t.dir, [{ path: 'a.gguf', size: A.length, sha256: sha(A) }]));
    for (let i = 0; i < 100 && !(existsSync(path.join(t.dir, 'a.gguf.part')) && statSync(path.join(t.dir, 'a.gguf.part')).size > 0); i++) await sleep(30);
    dls.stop(); await sleep(100);
    const partSize = statSync(path.join(t.dir, 'a.gguf.part')).size;
    assert.ok(partSize > 0 && partSize < A.length);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).items[0].state, 'queued');
    mode.slow = false;
    const again = createDownloads({ file });
    again.start();
    const it = await waitState(again, id, ['done', 'error']);
    assert.equal(it.state, 'done', it.error);
    assert.ok(readFileSync(path.join(t.dir, 'a.gguf')).equals(A));
    again.stop();
  } finally { mode.slow = false; t.cleanup(); }
});

test('服务器不认 Range：从头下，结果照样对', async () => {
  const t = tmp();
  try {
    writeFileSync(path.join(t.dir, 'a.gguf.part'), A.subarray(0, 1000));
    mode.ignoreRange = true;
    const dls = createDownloads({ file: path.join(t.dir, 'd.json') });
    const id = dls.queue(job(t.dir, [{ path: 'a.gguf', size: A.length, sha256: sha(A) }]));
    assert.equal((await waitState(dls, id, ['done', 'error'])).state, 'done');
    assert.ok(readFileSync(path.join(t.dir, 'a.gguf')).equals(A));
    dls.stop();
  } finally { mode.ignoreRange = false; t.cleanup(); }
});

test('sha256 对不上：删掉重下一次，还不对就报错（人话）', async () => {
  const t = tmp();
  try {
    const dls = createDownloads({ file: path.join(t.dir, 'd.json') });
    const id = dls.queue(job(t.dir, [{ path: 'a.gguf', size: A.length, sha256: 'f'.repeat(64) }]));
    const it = await waitState(dls, id, ['done', 'error']);
    assert.equal(it.state, 'error');
    assert.match(it.error, /校验没通过/);
    assert.ok(!existsSync(path.join(t.dir, 'a.gguf')));
    dls.stop();
  } finally { t.cleanup(); }
});

test('源站 404 直接报错不重试；取消会删掉半截文件；同一时间只下一个', async () => {
  const t = tmp();
  try {
    const dls = createDownloads({ file: path.join(t.dir, 'd.json'), retryBaseMs: 10 });
    const bad = dls.queue(job(t.dir, [{ path: 'gone.gguf', size: 10, sha256: null }]));
    const it = await waitState(dls, bad, ['error']);
    assert.match(it.error, /找不到/);
    mode.slow = true;
    const a = dls.queue({ ...job(t.dir, [{ path: 'a.gguf', size: A.length, sha256: sha(A) }]), modelId: 'x' });
    const b = dls.queue({ ...job(path.join(t.dir, 'b'), [{ path: 'sub/b.gguf', size: B.length, sha256: sha(B) }]), modelId: 'y' });
    await waitState(dls, a, ['running']);
    assert.equal(dls.get(b).state, 'queued');
    await dls.cancel(a);
    assert.equal(dls.get(a).state, 'canceled');
    mode.slow = false;
    assert.equal((await waitState(dls, b, ['done', 'error'])).state, 'done');
    assert.ok(!existsSync(path.join(t.dir, 'a.gguf.part')));
    dls.stop();
  } finally { mode.slow = false; t.cleanup(); }
});

test('HF 的仓库按 /resolve/main 下；路径不能跳出目标目录', async () => {
  const t = tmp();
  try {
    const dls = createDownloads({ file: path.join(t.dir, 'd.json') });
    const id = dls.queue({ ...job(t.dir, [{ path: 'a.gguf', size: A.length, sha256: sha(A) }]), hub: 'hf' });
    assert.equal((await waitState(dls, id, ['done', 'error'])).state, 'done');
    assert.ok(srv.hits.some((h) => h.path === '/o/r/resolve/main/a.gguf'));
    assert.equal(safeDest(t.dir, '../../evil.gguf'), path.join(t.dir, 'evil.gguf'));
    dls.stop();
  } finally { t.cleanup(); }
});
