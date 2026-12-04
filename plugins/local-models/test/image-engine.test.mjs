// 图像引擎（lib/engines/qwen-image.mjs）：真的脱离进程树起（launchDetached），起停协议、认领、server.py 正忙时停、加载失败、端口上已有自己的服务时认领。
// 用 test/fake-image.mjs 代替真的 Python；收尾只按自己记下的 PID 停。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { cleanModel } from '../lib/registry.mjs';
import * as qi from '../lib/engines/qwen-image.mjs';
import { alive, killPid, findFreePort, procInfo } from '../lib/proc.mjs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createStateFile } from '../lib/store.mjs';
import { createRegistry } from '../lib/registry.mjs';
import { createSupervisor } from '../lib/supervisor.mjs';
import { tmpDir, sleep } from './helpers.mjs';
import { makeImageHome, plainLauncher, FAKE_IMAGE, IMAGE_MODEL_ID } from './image-helpers.mjs';

const WIN = process.platform === 'win32';
const fakeCmd = (extra = []) => () => ({ exe: process.execPath, args: [FAKE_IMAGE, '--life-min', '2', ...extra] });
async function waitReady(port, model, handle, ms = 8000) {
  const end = Date.now() + ms;
  let st;
  while (Date.now() < end) { st = await qi.ready(port, { model, handle }); if (st === 'ready' || typeof st === 'object') return st; await sleep(100); }
  return st;
}

test('脱离进程树起 → 就绪 → 认领 → /shutdown 停；Key 与 settings.json 按 Studio 的写法落盘', { skip: !WIN && '只在 Windows 上测 CIM' }, async () => {
  const t = tmpDir('lm-p-imgeng-');
  const home = makeImageHome(t.dir);
  const port = await findFreePort(19400 + Math.floor(Math.random() * 200));
  const model = cleanModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home, port }, launch: { dtype: 'float16', vaeTileSize: 512 } });
  qi.configure({ programRoot: '', launch: null, command: fakeCmd(['--load-ms', '400']), exitWaitMs: 5000 });
  let h = null;
  try {
    assert.deepEqual(qi.missingFiles(model, null), []);
    assert.ok(qi.resolveScript(null).endsWith(path.join('qwen-image', 'server.py')), '程序目录没有 Studio 时用插件自带的副本');
    h = await qi.start(model, null, { port, logFile: path.join(t.dir, 'engine.log') });
    assert.ok(h.pid > 0);
    // Key：64 位十六进制；settings.json：登记的启动参数（Studio 认的六个键）
    assert.match(readFileSync(path.join(home, 'runtime.key'), 'utf8'), /^[0-9a-f]{64}$/);
    assert.deepEqual(JSON.parse(readFileSync(path.join(home, 'settings.json'), 'utf8')), { dtype: 'float16', offload: 'model', vaeTiling: true, vaeTileSize: 512, tf32: true, cpuThreads: 8 });
    // 跳出了进程树：拉起它的（cmd 外壳或它自己）父进程不是我们
    const info = await procInfo([h.pid, h.wrapper].filter(Boolean));
    for (const row of info.values()) assert.notEqual(row.ppid, process.pid);
    assert.equal(await waitReady(port, model, h), 'ready');
    assert.ok(qi.isAlive(h));
    // 认领：端口上问 /health，PID 是 server.py 自己的
    const run = await qi.running([model]);
    assert.deepEqual(run.map((x) => [x.modelId, x.port, x.pid]), [[IMAGE_MODEL_ID, port, h.pid]]);
    // 端口上已经有它：再 start 就是认领，不另起
    const again = await qi.start(model, null, { port });
    assert.equal(again.adopted, true);
    assert.equal(again.pid, h.pid);
    await qi.stop(h, { model });
    assert.equal(alive(h.pid), false);
    if (h.wrapper) { for (let i = 0; i < 20 && alive(h.wrapper); i++) await sleep(100); assert.equal(alive(h.wrapper), false); }
    assert.ok(existsSync(path.join(t.dir, 'engine.log')));
    h = null;
  } finally {
    if (h) { await killPid(h.pid); if (h.wrapper) await killPid(h.wrapper); }
    t.cleanup();
  }
});

test('ready：/health 的 pid 和起的不一样（venv 的 python.exe 是转发器）→ handle.pid 换成它、原来的记 launcher；加载失败回 error', async () => {
  const t = tmpDir('lm-p-imgeng-');
  const home = makeImageHome(t.dir);
  const port = await findFreePort(19400 + Math.floor(Math.random() * 200));
  const model = cleanModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home, port } });
  const L = plainLauncher();
  qi.configure({ programRoot: '', launch: L.launch, command: fakeCmd(['--load-ms', '200', '--fail-load']), exitWaitMs: 3000 });
  try {
    const h = await qi.start(model, null, { port });
    const fake = { pid: 999999, created: 123, port };
    let st = 'down';
    for (let i = 0; i < 60 && typeof st !== 'object'; i++) { await sleep(100); st = await qi.ready(port, { model, handle: fake }); }
    assert.equal(fake.pid, h.pid);
    assert.equal(fake.launcher, 999999);
    assert.equal(fake.created, (await procInfo([h.pid])).get(h.pid).created, '换号后记的是真进程的创建时间');
    assert.equal(fake.launcherCreated, 123);
    assert.equal(typeof st, 'object');
    assert.equal(st.state, 'error');
    assert.match(st.error, /CUDA/);
    await qi.stop(h, { model });
    assert.equal(alive(h.pid), false);
    // Key 不对（别人的 server.py）→ down
    assert.equal(await qi.ready(port, { model: { image: { home: t.dir, port } } }), 'down');
  } finally { await L.killAll(); t.cleanup(); }
});

test('stop：正在生成（/shutdown 回 409）→ onBusy(true)、等这张出完再停、onBusy(false)；生成照常返回', async () => {
  const t = tmpDir('lm-p-imgeng-');
  const home = makeImageHome(t.dir);
  const port = await findFreePort(19400 + Math.floor(Math.random() * 200));
  const model = cleanModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home, port } });
  const L = plainLauncher();
  qi.configure({ programRoot: '', launch: L.launch, command: fakeCmd(['--load-ms', '100', '--step-ms', '60']), exitWaitMs: 3000 });
  try {
    const h = await qi.start(model, null, { port });
    assert.equal(await waitReady(port, model, h), 'ready');
    const key = qi.readKey(home);
    const gen = fetch(`http://127.0.0.1:${port}/generate`, { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'x', width: 256, height: 256, steps: 25 }) });
    await sleep(200);
    const busy = [];
    const t0 = Date.now();
    await qi.stop(h, { model, onBusy: (on) => busy.push([on, Date.now() - t0]) });
    assert.deepEqual(busy.map((x) => x[0]), [true, false]);
    assert.ok(busy[1][1] > 800, '等了这张图');
    assert.equal((await gen).status, 200);
    assert.equal(alive(h.pid), false);
  } finally { await L.killAll(); t.cleanup(); }
});

test('调度认领：bridge 重启后（台账里没有）端口上认出在跑的 server.py，台账记它的 PID；文件清单与缺文件', async () => {
  const t = tmpDir('lm-p-imgeng-');
  const home = makeImageHome(t.dir);
  const port = await findFreePort(19400 + Math.floor(Math.random() * 200));
  const L = plainLauncher();
  qi.configure({ programRoot: '', launch: L.launch, command: fakeCmd(['--load-ms', '100']), exitWaitMs: 3000 });
  const paths = dataPaths(path.join(t.dir, 'data')); ensureDirs(paths);
  const registry = createRegistry(paths);
  registry.upsertModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home, port }, meta: { sizeBytes: 31e9 } });
  const model = registry.model(IMAGE_MODEL_ID);
  let sup = null;
  try {
    const h = await qi.start(model, null, { port });
    assert.equal(await waitReady(port, model, h), 'ready');
    const state = createStateFile(paths.state);
    sup = createSupervisor({ registry, engines: { image: qi }, state, paths, policy: () => ({ idleMinutes: 0 }), pollMs: 100, healthMs: 0 });
    await sup.claim();
    const s = sup.snapshot();
    assert.equal(s.current?.id, IMAGE_MODEL_ID);
    assert.equal(s.current.phase, 'on');
    assert.equal(s.current.pid, h.pid);
    assert.equal(state.get().procs[0].pid, h.pid);
    // 文件清单：权重（登记时记的大小）、Python 环境、服务程序
    const fl = qi.fileList(model, registry.engineFor(model));
    assert.deepEqual(fl.map((x) => [x.role, x.missing]), [['权重', false], ['Python 环境', false], ['服务程序', false]]);
    assert.equal(fl[0].bytes, 31e9);
    // 停用插件 → 停掉
    await sup.stopAll();
    assert.equal(alive(h.pid), false);
    // 缺 venv：missingFiles 报出来
    const m2 = cleanModel({ id: 'x', kind: 'image', image: { home: path.join(t.dir, 'nope'), port } });
    assert.ok(qi.missingFiles(m2, null).some((f) => /python/i.test(f)));
    assert.deepEqual(qi.missingFiles(cleanModel({ id: 'y', kind: 'image', image: {} }), null), ['（没有填模型目录）']);
  } finally { sup?.dispose(); await L.killAll(); t.cleanup(); }
});

test('server.py 优先用 bridge 程序目录下 Studio 自带的那份，不在用插件自带的副本；引擎记录写明用的哪份', async () => {
  const t = tmpDir('lm-p-imgeng-');
  try {
    const studio = path.join(t.dir, 'prog', 'modules', 'studio', 'local-image');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(studio, { recursive: true });
    writeFileSync(path.join(studio, 'server.py'), '# studio');
    qi.configure({ programRoot: path.join(t.dir, 'prog') });
    assert.equal(qi.resolveScript(null), path.join(studio, 'server.py'));
    assert.deepEqual(qi.engineRecord(), { id: 'qwen-image', kind: 'qwen-image', script: path.join(studio, 'server.py'), managed: false });
    // install.ps1 Studio 那边没有 → 插件自带的
    assert.ok(qi.findScript('install.ps1').bundled);
    qi.configure({ programRoot: path.join(t.dir, 'nope') });
    assert.equal(qi.engineRecord().managed, true);
    assert.ok(existsSync(qi.engineRecord().script));
  } finally { qi.configure({ programRoot: '' }); t.cleanup(); }
});


// ── 审查修正（12-04）──
const FAKE_LAUNCHER = path.join(path.dirname(FAKE_IMAGE), 'fake-launcher.mjs');

test('换号：/health 的真进程号连创建时间一起记进 handle 与台账；台账里的进程号被复用（/health 不应答）时不认领、不杀、删掉这条', async () => {
  const t = tmpDir('lm-p-imgeng-');
  const home = makeImageHome(t.dir);
  const port = await findFreePort(19400 + Math.floor(Math.random() * 200));
  const L = plainLauncher();
  const pidfile = path.join(t.dir, 'child.pid');
  qi.configure({ programRoot: '', launch: L.launch, command: () => ({ exe: process.execPath, args: [FAKE_LAUNCHER, '--pidfile', pidfile, '--', FAKE_IMAGE, '--life-min', '2', '--load-ms', '100'] }), exitWaitMs: 3000 });
  const paths = dataPaths(path.join(t.dir, 'data')); ensureDirs(paths);
  const registry = createRegistry(paths);
  registry.upsertModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home, port } });
  const state = createStateFile(paths.state);
  let sup = null;
  try {
    sup = createSupervisor({ registry, engines: { image: qi }, state, paths, policy: () => ({ idleMinutes: 0 }), pollMs: 100, healthMs: 0 });
    sup.load(IMAGE_MODEL_ID);
    for (let i = 0; i < 80 && sup.snapshot().current?.phase !== 'on'; i++) await sleep(100);
    const h = sup.current().handle;
    const child = Number(readFileSync(pidfile, 'utf8'));
    assert.equal(h.pid, child, '换成了转发器拉起的子进程');
    assert.ok(h.launcher > 0 && h.launcher !== child);
    const realCreated = (await procInfo([child])).get(child)?.created;
    assert.ok(realCreated > 0);
    assert.equal(h.created, realCreated);
    const led = state.get().procs[0];
    assert.deepEqual([led.pid, led.created, led.launcher], [child, realCreated, h.launcher]);
    await sup.stopAll();
    sup.dispose(); sup = null;
    assert.equal(alive(child), false);
    // 进程号被复用：台账里写一个活着但不是图像服务的进程（这个测试进程自己），创建时间对得上
    const me = (await procInfo([process.pid])).get(process.pid);
    state.update((s) => { s.procs = [{ pid: process.pid, created: me.created, modelId: IMAGE_MODEL_ID, kind: 'image', port }]; return s; });
    sup = createSupervisor({ registry, engines: { image: qi }, state, paths, policy: () => ({ idleMinutes: 0 }), pollMs: 100, healthMs: 0 });
    await sup.claim();
    assert.equal(sup.snapshot().current, null, '不认领、不进「加载中」');
    assert.deepEqual(state.get().procs, [], '这条台账删掉了');
    assert.ok(alive(process.pid));
  } finally { sup?.dispose(); await L.killAll(); t.cleanup(); }
});

test('取消加载（/health 还没应答、没换到真进程号）：转发器和它拉起的 server.py 子进程一起结束，没有孤儿', async () => {
  const t = tmpDir('lm-p-imgeng-');
  const home = makeImageHome(t.dir);
  const port = await findFreePort(19400 + Math.floor(Math.random() * 200));
  const L = plainLauncher();
  const pidfile = path.join(t.dir, 'child.pid');
  qi.configure({ programRoot: '', launch: L.launch, command: () => ({ exe: process.execPath, args: [FAKE_LAUNCHER, '--pidfile', pidfile, '--', FAKE_IMAGE, '--life-min', '2', '--listen-delay-ms', '30000'] }), exitWaitMs: 3000 });
  const paths = dataPaths(path.join(t.dir, 'data')); ensureDirs(paths);
  const registry = createRegistry(paths);
  registry.upsertModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home, port } });
  const sup = createSupervisor({ registry, engines: { image: qi }, state: createStateFile(paths.state), paths, policy: () => ({ idleMinutes: 0 }), pollMs: 100, healthMs: 0 });
  try {
    sup.load(IMAGE_MODEL_ID);
    for (let i = 0; i < 50 && !existsSync(pidfile); i++) await sleep(100);
    await sleep(300);
    const launcher = sup.current().handle.pid;
    const child = Number(readFileSync(pidfile, 'utf8'));
    assert.ok(alive(launcher) && alive(child));
    sup.cancelLoad();
    for (let i = 0; i < 80 && sup.snapshot().current; i++) await sleep(100);
    assert.equal(sup.snapshot().current, null);
    for (let i = 0; i < 30 && (alive(child) || alive(launcher)); i++) await sleep(100);
    assert.equal(alive(child), false, 'server.py 子进程不留孤儿');
    assert.equal(alive(launcher), false);
  } finally { sup.dispose(); await L.killAll(); try { const c = Number(readFileSync(pidfile, 'utf8')); if (alive(c)) await killPid(c); } catch {} t.cleanup(); }
});

test('强制停：正在生成（/shutdown 回 409）也立刻按 PID 结束，不等这张画完', async () => {
  const t = tmpDir('lm-p-imgeng-');
  const home = makeImageHome(t.dir);
  const port = await findFreePort(19400 + Math.floor(Math.random() * 200));
  const model = cleanModel({ id: IMAGE_MODEL_ID, kind: 'image', image: { home, port } });
  const L = plainLauncher();
  qi.configure({ programRoot: '', launch: L.launch, command: fakeCmd(['--load-ms', '100', '--step-ms', '200']), exitWaitMs: 3000 });
  try {
    const h = await qi.start(model, null, { port });
    assert.equal(await waitReady(port, model, h), 'ready');
    const gen = fetch(`http://127.0.0.1:${port}/generate`, { method: 'POST', headers: { authorization: 'Bearer ' + qi.readKey(home), 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'x', width: 256, height: 256, steps: 50 }) }).then((r) => r.status, () => 'aborted');
    await sleep(300);
    const busy = [];
    const t0 = Date.now();
    await qi.stop(h, { model, force: true, onBusy: (on) => busy.push(on) });
    assert.ok(Date.now() - t0 < 4000, `强制停用了 ${Date.now() - t0} 毫秒`);
    assert.deepEqual(busy, [], '强制停不等、不挂提示');
    assert.equal(alive(h.pid), false);
    assert.equal(await gen, 'aborted', '这张图没画完');
  } finally { await L.killAll(); t.cleanup(); }
});
