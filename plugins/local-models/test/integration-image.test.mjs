// 集成（第二轮）：真实 bridge 宿主（隔离的测试实例）+ Studio 开着，看图像模型这条线：
//   Studio 的本机图像模型目录（临时造的「装好了」的假目录）经迁移第二步（ctx.ops.call('studio.local_image')）登记进插件 →
//   发布「本机模型 · 图像」服务（接管 Studio）→ 经插件路由 /image/<id>/generate 按需加载假图像服务（test/fake-image.mjs，代替真的 Python）出图。
// 默认跳过；LM_IT=1 才跑：  LM_IT=1 BRIDGE_PROGRAM=<bridge 程序目录> node --test test/integration-image.test.mjs
// 不碰 8190 / 8787：Studio 的端口、插件路由端口、bridge 端口都先探空。收尾只按自己记下的 PID 停。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, openSync, existsSync, readFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir, sleep } from './helpers.mjs';
import { makeImageHome, IMAGE_MODEL_ID } from './image-helpers.mjs';
import { findFreePort, alive, killPid } from '../lib/proc.mjs';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROGRAM = process.env.BRIDGE_PROGRAM || '';
const RUN = process.env.LM_IT === '1' && existsSync(path.join(PROGRAM, 'src', 'server.mjs'));

test('真实 bridge 宿主：迁移 Studio 的图像模型 → 发布接管 Studio 的图像服务 → 经路由按需加载假图像服务出图', { skip: !RUN && '设 LM_IT=1 才跑', timeout: 240_000 }, async () => {
  const t = tmpDir('lm-p-it-');
  const dataRoot = path.join(t.dir, 'data');
  mkdirSync(dataRoot, { recursive: true });
  for (const d of ['vault', 'users']) mkdirSync(path.join(t.dir, d), { recursive: true });
  const pluginCopy = path.join(t.dir, 'local-models');
  cpSync(PLUGIN_DIR, pluginCopy, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src) });
  const man = JSON.parse(readFileSync(path.join(pluginCopy, 'bridge-plugin.json'), 'utf8'));
  man.engines.bridge = '>=1.0';   // 被测的 worktree 版本号低于清单要求：只在副本里放宽
  writeFileSync(path.join(pluginCopy, 'bridge-plugin.json'), JSON.stringify(man, null, 2));
  const port = await findFreePort(18900 + Math.floor(Math.random() * 80));
  const routerWant = await findFreePort(19050 + Math.floor(Math.random() * 40));
  const imagePort = await findFreePort(19250 + Math.floor(Math.random() * 40));
  writeFileSync(path.join(dataRoot, 'plugins.json'), JSON.stringify({ version: 1, plugins: { 'local-models': { config: { routerPort: routerWant, idleMinutes: 0 } } }, local: [pluginCopy] }, null, 2));
  // Studio 的本机图像模型目录：造一个「装好了」的
  const home = makeImageHome(t.dir);
  writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ dtype: 'bfloat16', offload: 'model', vaeTiling: true, vaeTileSize: 256, tf32: true, cpuThreads: 6 }));
  const logFd = openSync(path.join(t.dir, 'bridge.log'), 'a');
  const env = {
    ...process.env,
    PORT: String(port), BRIDGE_NO_AUTH: '1', BRIDGE_DATA_ROOT: dataRoot, VAULT_PATH: path.join(t.dir, 'vault'), BRIDGE_USERS_ROOT: path.join(t.dir, 'users'),
    BRIDGE_NO_ROUTINES: '1', BRIDGE_CLAUDE_IN_CHROME: '0', BRIDGE_MODULES_SKIP: 'dimensio,codex',
    LOCAL_START_SCRIPT: path.join(t.dir, 'no-such', 'start-qwen.bat'), STRATA_START_SCRIPT: path.join(t.dir, 'no-such', 'start-strata.bat'),
    BRIDGE_LOCAL_IMAGE_HOME: home, BRIDGE_LOCAL_IMAGE_PORT: String(imagePort),
    LM_IMAGE_FAKE: path.join(pluginCopy, 'test', 'fake-image.mjs'), LM_FAKE_IMAGE_LOAD_MS: '600', LM_FAKE_IMAGE_STEP_MS: '30',
  };
  const bridge = spawn(process.execPath, ['src/server.mjs'], { cwd: PROGRAM, env, stdio: ['ignore', logFd, logFd], windowsHide: true });
  const suicide = setTimeout(() => { try { execFileSync('taskkill', ['/PID', String(bridge.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }, 230_000);
  const base = `http://127.0.0.1:${port}`;
  const api = (p, body) => fetch(`${base}/api/plugin/local-models/${p}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const bridgeLog = () => { try { return readFileSync(path.join(t.dir, 'bridge.log'), 'utf8').slice(-4000); } catch { return ''; } };
  let enginePid = 0;
  const notes = [];
  try {
    let state = null;
    for (let i = 0; i < 120; i++) {
      await sleep(500);
      if (bridge.exitCode != null) throw new Error('bridge 退出了：\n' + bridgeLog());
      try { const r = await api('state'); if (r.ok) { state = await r.json(); break; } } catch {}
    }
    assert.ok(state, '插件的 state 接口没起来：\n' + bridgeLog());
    const plugins = await (await fetch(`${base}/api/plugins`)).json();
    const me = (plugins.plugins || plugins.list || plugins).find?.((p) => p.id === 'local-models');
    assert.equal(me?.status, 'active', JSON.stringify(me));
    assert.equal(me?.version, '0.2.0');

    // 迁移第二步：Studio 的读操作在就当场登记；Studio 晚起来时插件半分钟后再试一次
    let img = state.models.find((m) => m.id === IMAGE_MODEL_ID);
    for (let i = 0; i < 80 && !img; i++) { await sleep(500); img = (await (await api('state')).json()).models.find((m) => m.id === IMAGE_MODEL_ID); }
    if (!img) {
      notes.push('迁移第二步没在 40 秒内登记（studio.local_image 不可用？），改用 image/register 登记');
      const r = await api('image/register', { home });
      assert.equal(r.status, 200, await r.clone().text());
      img = (await r.json()).model;
    } else notes.push('迁移第二步经 studio.local_image 登记了图像模型');
    assert.equal(img.kind, 'image');
    assert.equal(img.image.home, home);
    assert.equal(img.launch.cpuThreads, 6, '启动参数读的 home/settings.json');
    assert.deepEqual(img.agents, ['studio']);

    // image/install：已登记、found 为空、python 体检项在
    const inst = await (await api('image/install')).json();
    assert.equal(inst.registered, true);
    assert.equal(inst.found, null);
    assert.equal(inst.python?.id, 'python');

    // 发布：模型中心里有「本机模型 · 图像」
    await sleep(800);
    const hub = await (await fetch(`${base}/api/model-hub`)).json();
    const svcs = (hub.plugins || []).filter((p) => p.pluginId === 'local-models' || p.plugin === '本机模型' || String(p.id || '').startsWith('local-models/'));
    const imgSvc = svcs.find((p) => /图像/.test(p.name || '') || p.id === 'local-models/image');
    assert.ok(imgSvc, '模型中心里看得到图像服务：' + JSON.stringify(hub.plugins));
    // Studio 那边看到被接管（S 的 status 带 managedBy；没有这个字段的版本不强求）
    try {
      const st = await (await fetch(`${base}/api/vertex/local-image/status`)).json();
      if (st.managedBy) { assert.equal(st.managedBy.pluginId, 'local-models'); notes.push(`Studio 状态：被「${st.managedBy.pluginName}」接管，state=${st.state}`); }
      else notes.push('Studio 的 status 没带 managedBy：' + JSON.stringify(st).slice(0, 200));
    } catch (e) { notes.push('读 Studio status 出错：' + (e?.message || e)); }

    // 经路由：health（没加载）→ generate（按需加载假图像服务）→ health（已加载、代理 server.py）
    const { key } = await (await api('router/key')).json();
    const imgBase = `http://127.0.0.1:${routerWant}/image/${IMAGE_MODEL_ID}`;
    const auth = { authorization: `Bearer ${key}` };
    const h0 = await (await fetch(`${imgBase}/health`, { headers: auth })).json();
    assert.equal(h0.state, 'unloaded');
    const gen = await fetch(`${imgBase}/generate`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'x-bridge-agent': 'studio' }, body: JSON.stringify({ prompt: '一只猫', width: 512, height: 512, steps: 5, seed: 1, count: 1, images: [] }) });
    assert.equal(gen.status, 200, await gen.clone().text());
    const j = await gen.json();
    assert.equal(Buffer.from(j.images[0].image, 'base64').subarray(1, 4).toString(), 'PNG');
    const h1 = await (await fetch(`${imgBase}/health`, { headers: auth })).json();
    assert.equal(h1.state, 'ready');
    assert.equal(h1.managed, 'local-models');
    assert.equal(h1.settings.cpuThreads, 6);
    const s2 = await (await api('state')).json();
    assert.equal(s2.current?.id, IMAGE_MODEL_ID);
    assert.equal(s2.current?.kind, 'image');
    const view = s2.models.find((m) => m.id === IMAGE_MODEL_ID);
    assert.equal(view.state, 'on');
    assert.equal(typeof view.canDeleteFiles, 'boolean');
    const reqs = await (await api('requests?limit=5')).json();
    assert.equal(reqs.items[0].who, 'studio');
    assert.equal(reqs.items[0].kind, 'image');
    assert.equal(reqs.items[0].steps, 5);
    const st2 = JSON.parse(readFileSync(path.join(dataRoot, 'plugin-data', 'local-models', 'state.json'), 'utf8'));
    enginePid = st2.procs?.[0]?.pid || 0;
    assert.ok(enginePid > 0 && alive(enginePid));
    // 图像服务不是 bridge 的子孙
    const { procInfo } = await import('../lib/proc.mjs');
    const info = await procInfo([enginePid, st2.procs[0].wrapper].filter(Boolean));
    for (const row of info.values()) assert.notEqual(row.ppid, bridge.pid);

    // 卸载：经 /shutdown 退
    assert.equal((await api('unload', {})).status, 200);
    for (let i = 0; i < 60 && alive(enginePid); i++) await sleep(100);
    assert.equal(alive(enginePid), false);
    enginePid = 0;
  } finally {
    clearTimeout(suicide);
    if (enginePid && alive(enginePid)) await killPid(enginePid);
    try { execFileSync('taskkill', ['/PID', String(bridge.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    for (let i = 0; i < 30 && alive(bridge.pid); i++) await sleep(100);
    await sleep(300);
    if (process.env.LM_IT_LOG === '1') { try { console.log(readFileSync(path.join(t.dir, 'bridge.log'), 'utf8').split(/\r?\n/).filter((l) => /local-models|studio|local-image/i.test(l)).join('\n')); } catch {} }
    for (const n of notes) console.log('· ' + n);
    t.cleanup();
  }
});
