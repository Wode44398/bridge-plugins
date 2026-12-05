// 资产命名用 12-04 录的真实发布（fixtures/gh-*.json）；安装用本地假 GitHub + 「改名成 llama-server 的 node」：
// 它 --version 能跑、--list-devices 会报错（列不出显卡）——正好模拟「CUDA / Vulkan 版认不出显卡，退到 CPU 版」。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, copyFileSync, mkdirSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import * as L from '../lib/llamabin.mjs';
import { fakeServer, sendJson, serveFile, tmp, FIX } from './setup-helpers.mjs';

const fx = (n) => JSON.parse(readFileSync(path.join(FIX, n), 'utf8'));
const REL = fx('gh-release-b12774.json');
const assets = REL.assets.map((a) => ({ name: a.name, size: a.size, sha256: a.digest.replace('sha256:', ''), url: a.browser_download_url }));

test('挑包：N 卡按驱动支持的 CUDA 版本挑、带 cudart；老卡不用 CUDA 13；AMD / Intel 用 Vulkan；Mac；兜底 CPU', () => {
  const names = (hw) => L.pickAssets(assets, hw).map((c) => [c.backend, c.main.name, ...c.extra.map((e) => e.name)].join(' '));
  assert.deepEqual(names({ platform: 'win32', arch: 'x64', vendor: 'nvidia', cuda: '13.5', cc: 12 }), [
    'cuda llama-b12774-bin-win-cuda-13.5-x64.zip cudart-llama-bin-win-cuda-13.5-x64.zip',
    'cuda llama-b12774-bin-win-cuda-12.4-x64.zip cudart-llama-bin-win-cuda-12.4-x64.zip',
    'vulkan llama-b12774-bin-win-vulkan-x64.zip', 'cpu llama-b12774-bin-win-cpu-x64.zip',
  ]);
  assert.equal(names({ platform: 'win32', arch: 'x64', vendor: 'nvidia', cuda: '12.8', cc: 8.6 })[0], 'cuda llama-b12774-bin-win-cuda-12.4-x64.zip cudart-llama-bin-win-cuda-12.4-x64.zip');
  assert.equal(names({ platform: 'win32', arch: 'x64', vendor: 'nvidia', cuda: '13.0', cc: 6.1 })[0].split(' ')[1], 'llama-b12774-bin-win-cuda-12.4-x64.zip', 'Pascal 卡不用 CUDA 13');
  assert.equal(names({ platform: 'win32', arch: 'x64', vendor: 'nvidia', cuda: '11.8', cc: 7.5 })[0].split(' ')[0], 'vulkan', '驱动太旧没有对得上的 CUDA 包');
  assert.deepEqual(names({ platform: 'win32', arch: 'x64', vendor: 'amd' }), ['vulkan llama-b12774-bin-win-vulkan-x64.zip', 'cpu llama-b12774-bin-win-cpu-x64.zip']);
  assert.deepEqual(names({ platform: 'win32', arch: 'arm64', vendor: null }), ['cpu llama-b12774-bin-win-cpu-arm64.zip']);
  assert.equal(names({ platform: 'linux', arch: 'x64', vendor: 'nvidia', cuda: '13.0', cc: 8.9 })[0], 'cuda llama-b12774-bin-ubuntu-cuda-12.8-x64.tar.gz cudart-llama-b12774-bin-ubuntu-cuda-12.8-x64.tar.gz');
  assert.equal(names({ platform: 'linux', arch: 'x64', vendor: 'intel' })[0], 'vulkan llama-b12774-bin-ubuntu-vulkan-x64.tar.gz');
  assert.deepEqual(names({ platform: 'darwin', arch: 'arm64', vendor: 'apple' }), ['metal llama-b12774-bin-macos-arm64.tar.gz']);
  assert.deepEqual(names({ platform: 'darwin', arch: 'x64' }), ['cpu llama-b12774-bin-macos-x64.tar.gz']);
});

test('版本号比较', () => {
  assert.equal(L.buildNumber('b12774'), 12774);
  assert.equal(L.newerThan('b12973', 'b12774'), true);
  assert.equal(L.newerThan('b11435', 'b12774'), false);
  assert.equal(L.buildNumber('v1.1.0'), 0);
});

// ── 假 GitHub ──
let srv; let t; const savedApi = L.GH.api; let zipBuf; let cudartBuf;
const WIN = process.platform === 'win32';
const plat = WIN ? 'win' : process.platform === 'darwin' ? 'macos' : 'ubuntu';
const arch = os.arch() === 'arm64' ? 'arm64' : 'x64';
const ext = WIN ? 'zip' : 'tar.gz';

before(async () => {
  t = tmp('lm-c2-bin-');
  // 包：bin/llama-server(.exe)（其实是 node）
  const stage = path.join(t.dir, 'stage', 'bin'); mkdirSync(stage, { recursive: true });
  const exe = path.join(stage, WIN ? 'llama-server.exe' : 'llama-server');
  copyFileSync(process.execPath, exe); if (!WIN) chmodSync(exe, 0o755);
  const tarExe = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const zip = path.join(t.dir, `pkg.${ext}`);
  execFileSync(tarExe, WIN ? ['-a', '-c', '-f', zip, '-C', path.join(t.dir, 'stage'), 'bin'] : ['-czf', zip, '-C', path.join(t.dir, 'stage'), 'bin']);
  zipBuf = readFileSync(zip);
  const cs = path.join(t.dir, 'cstage'); mkdirSync(cs); writeFileSync(path.join(cs, WIN ? 'cudart64_13.dll' : 'libcudart.so.13'), 'x');
  const cz = path.join(t.dir, `cudart.${ext}`);
  execFileSync(tarExe, WIN ? ['-a', '-c', '-f', cz, '-C', cs, '.'] : ['-czf', cz, '-C', cs, '.']);
  cudartBuf = readFileSync(cz);
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const mk = (name, buf) => ({ name, size: buf.length, digest: `sha256:${sha(buf)}`, browser_download_url: `${srv.base}/dl/${name}` });
  const relFor = () => ({
    tag_name: 'b100', published_at: '2026-12-01T00:00:00Z', prerelease: true,
    assets: [
      mk(`llama-b100-bin-${plat}-cuda-13.5-${arch}.${ext}`, zipBuf), mk(WIN ? `cudart-llama-bin-win-cuda-13.5-${arch}.zip` : `cudart-llama-b100-bin-${plat}-cuda-13.5-${arch}.${ext}`, cudartBuf),
      mk(`llama-b100-bin-${plat}-vulkan-${arch}.${ext}`, zipBuf), mk(WIN ? `llama-b100-bin-win-cpu-${arch}.zip` : `llama-b100-bin-${plat}-${arch}.${ext}`, zipBuf),
      ...Array.from({ length: 6 }, (_, i) => mk(`filler-${i}.txt`, Buffer.from('x'))),
    ],
  });
  srv = await fakeServer({
    'GET /repos/x/releases/latest': (req, res) => sendJson(res, { tag_name: 'v9.9.0', assets: [{ name: 'nightly-tag.txt', browser_download_url: `${srv.base}/dl/nightly-tag.txt` }] }),
    'GET /repos/x/releases/tags/b100': (req, res) => sendJson(res, relFor()),
    'GET /repos/x/releases': (req, res) => sendJson(res, [{ ...relFor(), tag_name: 'b101' }, relFor()]),
    'GET /dl/nightly-tag.txt': (req, res) => { res.end('b100\n'); },
    'GET /dl/*': (req, res, url) => {
      const n = decodeURIComponent(url.pathname.slice(4));
      serveFile(req, res, n.startsWith('cudart') ? cudartBuf : zipBuf);
    },
  });
  L.GH.api = `${srv.base}/repos/x`;
});
after(async () => { L.GH.api = savedApi; await srv.close(); t.cleanup(); });

test('最新版：稳定版（releases/latest 的 nightly-tag.txt）指到构建 tag；nightly 取最新构建', async () => {
  const st = await L.latest();
  assert.equal(st.tag, 'b100'); assert.equal(st.stable, 'v9.9.0'); assert.equal(st.channel, 'stable');
  assert.ok(st.assets.every((a) => a.sha256 && a.url));
  const nt = await L.latest({ channel: 'nightly' });
  assert.equal(nt.tag, 'b101');
});

test('安装：CUDA、Vulkan 版认不出显卡就退档，最后 CPU 版装好；记下退档原因；装到 <tag>-<backend>/', { timeout: 120000 }, async () => {
  const dir = path.join(t.dir, 'install');
  const notes = [];
  const rec = await L.install({ dir, hw: { platform: process.platform, arch: os.arch(), vendor: 'nvidia', cuda: '13.5', cc: 12 }, onProgress: (p) => notes.push(p) });
  assert.equal(rec.backend, 'cpu');
  assert.equal(rec.id, 'llamacpp-b100-cpu');
  assert.equal(rec.managed, true);
  assert.ok(existsSync(rec.exe));
  assert.ok(rec.exe.startsWith(path.join(dir, 'b100-cpu')));
  // 退档记成结构化的 fellBack（带 CUDA 包版本），不再把报错原文和冒烟输出拼进 note
  assert.equal(rec.note, undefined);
  assert.deepEqual(rec.fellBack.map((x) => [x.backend, x.variant]), [['cuda', '13.5'], ['vulkan', undefined]]);
  assert.match(rec.fellBack[0].note, /CUDA 版没认出显卡/);
  assert.match(rec.fellBack[1].note, /VULKAN 版没认出显卡/);
  assert.ok(notes.some((n) => /换下一种/.test(n.note)));
  assert.equal(notes.at(-1).state, 'done');
  assert.equal(notes.at(-1).tag, 'b100', 'done 事件带 tag（页面提示「llama.cpp b100 装好了」）');
  assert.ok(!existsSync(path.join(dir, 'b100-cuda')), '失败的那档不留半截');
  assert.ok(!existsSync(path.join(dir, '.dl')), '装好后下载缓存（含退档那几种的包）清掉');
  const s = await L.smoke(rec);
  assert.equal(s.ok, true);
});

test('指定 backend 就只装那一种，不退档；失败抛出原因', { timeout: 60000 }, async () => {
  const dir = path.join(t.dir, 'install2');
  await assert.rejects(L.install({ dir, backend: 'vulkan', hw: { platform: process.platform, arch: os.arch(), vendor: 'amd' } }), (e) => /装不上/.test(e.message) && e.attempts.length === 1);
});

// 12-05 真机：冒烟刚跑完，临时目录还被占着，改名报 EPERM，CUDA 13.5 被当成「装不上」退到了 12.4。
// 用「目录里有文件开着」复现（Windows 上目录里有打开的句柄就改不了名，报 EPERM）。
test('改名被占：等一会儿重试；一直被占就复制过去', { skip: !WIN, timeout: 30000 }, async () => {
  const { openSync, closeSync, readFileSync: rf } = await import('node:fs');
  const mk = (name) => { const d = path.join(t.dir, name); mkdirSync(path.join(d, 'sub'), { recursive: true }); writeFileSync(path.join(d, 'sub', 'a.txt'), 'hi'); return d; };
  // 0.6 秒后放手：重试改名成功
  const a = mk('mv-a'); const fa = openSync(path.join(a, 'sub', 'a.txt'), 'r');
  setTimeout(() => closeSync(fa), 600);
  assert.equal(await L.moveDir(a, path.join(t.dir, 'mv-a2')), 'rename');
  assert.equal(rf(path.join(t.dir, 'mv-a2', 'sub', 'a.txt'), 'utf8'), 'hi');
  assert.ok(!existsSync(a));
  // 一直不放手：退到复制，正式目录完整；临时目录删不掉就留着，不算失败
  const b = mk('mv-b'); const fb = openSync(path.join(b, 'sub', 'a.txt'), 'r');
  try {
    assert.equal(await L.moveDir(b, path.join(t.dir, 'mv-b2'), { tries: 2, waitMs: 50 }), 'copy');
    assert.equal(rf(path.join(t.dir, 'mv-b2', 'sub', 'a.txt'), 'utf8'), 'hi');
  } finally { closeSync(fb); }
  // 别的错误照常抛
  await assert.rejects(L.moveDir(path.join(t.dir, 'nope'), path.join(t.dir, 'nope2')), (e) => e.code === 'ENOENT');
});

test('冒烟：文件不在就说清楚', async () => {
  const s = await L.smoke({ exe: path.join(t.dir, 'nope', 'llama-server.exe') });
  assert.equal(s.ok, false); assert.match(s.note, /找不到/);
});
