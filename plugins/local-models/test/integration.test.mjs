// 集成：用真实的 bridge 插件宿主跑一次（隔离的测试实例：临时数据根、不鉴权、不跑定时任务、不起 dimensio / codex / studio）。
// 默认跳过（要起一整个 bridge，十几秒）；LM_IT=1 才跑：
//   LM_IT=1 node --test test/integration.test.mjs
// BRIDGE_PROGRAM 指 bridge 程序目录（必填，没设就跳过）。迁移读的启动脚本指到不存在的路径，不碰真的 E:\LLM / E:\Strata。
// 收尾只按自己记下的 PID 停：bridge 测试实例、假引擎（经接口卸载，兜底按台账 PID）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, openSync, existsSync, readFileSync, cpSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir, sleep, FAKE, sseContent } from './helpers.mjs';
import { findFreePort, alive, killPid } from '../lib/proc.mjs';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROGRAM = process.env.BRIDGE_PROGRAM || '';
const RUN = process.env.LM_IT === '1' && existsSync(path.join(PROGRAM, 'src', 'server.mjs'));

test('真实 bridge 宿主：插件 active、state 接口、路由、发布、假引擎经路由出字', { skip: !RUN && '设 LM_IT=1 才跑', timeout: 180_000 }, async () => {
  const t = tmpDir('lm-it-');
  const dataRoot = path.join(t.dir, 'data');
  mkdirSync(dataRoot, { recursive: true });
  for (const d of ['vault', 'users']) mkdirSync(path.join(t.dir, d), { recursive: true });
  // 插件放进临时副本再登记：被测的 bridge 版本低于清单要求（worktree 还是 9.71）时只在副本里放宽，不改插件目录
  const pluginCopy = path.join(t.dir, 'local-models');
  cpSync(PLUGIN_DIR, pluginCopy, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src) });
  const man = JSON.parse(readFileSync(path.join(pluginCopy, 'bridge-plugin.json'), 'utf8'));
  man.engines.bridge = '>=9.0';
  writeFileSync(path.join(pluginCopy, 'bridge-plugin.json'), JSON.stringify(man, null, 2));
  writeFileSync(path.join(dataRoot, 'plugins.json'), JSON.stringify({ version: 1, plugins: {}, local: [pluginCopy] }, null, 2));
  const port = await findFreePort(18900 + Math.floor(Math.random() * 80));
  const routerWant = await findFreePort(19050 + Math.floor(Math.random() * 40));
  // 路由端口经插件配置给（不占正式服可能在用的 8090）
  const st = JSON.parse(readFileSync(path.join(dataRoot, 'plugins.json'), 'utf8'));
  st.plugins['local-models'] = { config: { routerPort: routerWant, idleMinutes: 0 } };
  writeFileSync(path.join(dataRoot, 'plugins.json'), JSON.stringify(st, null, 2));
  const logFd = openSync(path.join(t.dir, 'bridge.log'), 'a');
  const env = {
    ...process.env,
    PORT: String(port), BRIDGE_NO_AUTH: '1', BRIDGE_DATA_ROOT: dataRoot, VAULT_PATH: path.join(t.dir, 'vault'), BRIDGE_USERS_ROOT: path.join(t.dir, 'users'),
    BRIDGE_NO_ROUTINES: '1', BRIDGE_CLAUDE_IN_CHROME: '0', BRIDGE_MODULES_SKIP: 'dimensio,codex,studio',
    LOCAL_START_SCRIPT: path.join(t.dir, 'no-such', 'start-qwen.bat'), STRATA_START_SCRIPT: path.join(t.dir, 'no-such', 'start-strata.bat'),
  };
  const bridge = spawn(process.execPath, ['src/server.mjs'], { cwd: PROGRAM, env, stdio: ['ignore', logFd, logFd], windowsHide: true });
  const suicide = setTimeout(() => { try { execFileSync('taskkill', ['/PID', String(bridge.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }, 170_000);
  const base = `http://127.0.0.1:${port}`;
  const api = (p, body) => fetch(`${base}/api/plugin/local-models/${p}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let enginePid = 0;
  try {
    // 等插件起来
    let state = null;
    for (let i = 0; i < 120; i++) {
      await sleep(500);
      if (bridge.exitCode != null) throw new Error('bridge 退出了：\n' + readFileSync(path.join(t.dir, 'bridge.log'), 'utf8').slice(-3000));
      try { const r = await api('state'); if (r.ok) { state = await r.json(); break; } } catch {}
    }
    assert.ok(state, '插件的 state 接口没起来：\n' + readFileSync(path.join(t.dir, 'bridge.log'), 'utf8').slice(-3000));
    const plugins = await (await fetch(`${base}/api/plugins`)).json();
    const me = (plugins.plugins || plugins.list || plugins).find?.((p) => p.id === 'local-models');
    assert.equal(me?.status, 'active', JSON.stringify(me));
    assert.equal(state.router.port, routerWant);
    assert.match(state.router.url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(state.models.length, 0, '迁移指到不存在的脚本：登记表是空的');
    assert.equal(state.policy.autoLoad, true);
    assert.equal(typeof state.multiUser, 'boolean');
    const { key } = await (await api('router/key')).json();
    assert.ok(key.length > 20);
    assert.equal(state.router.keyTail, key.slice(-4));
    const health = await (await fetch(`http://127.0.0.1:${routerWant}/health`)).json();
    assert.deepEqual(health, { ok: true });

    // 登记一个 command 引擎的假模型
    const fport = await findFreePort(19120 + Math.floor(Math.random() * 40));
    const add = await api('models/add', { record: { id: 'fake-it', label: '假引擎', kind: 'command', command: { cmd: process.execPath, args: [FAKE, '--port', String(fport), '--load-ms', '800', '--life-min', '3'], port: fport, health: '/health' }, launch: { ctx: 32768 }, thinking: { template: 'qwen38', efforts: ['off', 'low', 'medium', 'xhigh'], def: 'medium' }, agents: ['claude', 'dimensio'] } });
    assert.equal(add.status, 200, await add.clone().text());
    assert.equal((await add.json()).model.state, 'off');

    // 发布进了模型服务表
    await sleep(600);
    const hub = await (await fetch(`${base}/api/model-hub`)).json();
    const svc = (hub.plugins || []).find((p) => p.plugin === '本机模型' || p.id === 'local-models/default');
    assert.ok(svc, '模型中心里看得到插件服务：' + JSON.stringify(hub.plugins));
    assert.equal(svc.protocol, 'openai');
    assert.equal(svc.models, 1);

    // 经路由出字（流式：没加载 → 保活注释 → 正文）
    const r = await fetch(`http://127.0.0.1:${routerWant}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-bridge-agent': 'claude' }, body: JSON.stringify({ model: 'fake-it', stream: true, messages: [{ role: 'user', content: '你好' }] }) });
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.equal(sseContent(text), '你好，这是假引擎。');
    assert.ok(text.startsWith(': '), '加载期间先回保活注释');
    const s2 = await (await api('state')).json();
    assert.equal(s2.current?.id, 'fake-it');
    assert.equal(s2.current?.phase, 'on');
    assert.equal(s2.today.n, 1);
    const reqs = await (await api('requests?limit=5')).json();
    assert.equal(reqs.items[0].who, 'claude');
    assert.equal(reqs.items[0].outT, 9);
    const st2 = JSON.parse(readFileSync(path.join(dataRoot, 'plugin-data', 'local-models', 'state.json'), 'utf8'));
    enginePid = st2.procs?.[0]?.pid || 0;
    assert.ok(enginePid > 0);
    // 引擎不是 bridge 的子孙：父进程不是 bridge
    const { procInfo } = await import('../lib/proc.mjs');
    const info = await procInfo([enginePid, st2.procs[0].wrapper].filter(Boolean));
    for (const row of info.values()) assert.notEqual(row.ppid, bridge.pid);

    // 重载插件（宿主写 ctx.disposeReason='reload'）：引擎留着，重载后认领回来
    const rl = await fetch(`${base}/api/plugins/reload`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'local-models' }) });
    assert.equal(rl.status, 200, await rl.clone().text());
    let s3 = null;
    for (let i = 0; i < 60; i++) { await sleep(250); try { const x = await (await api('state')).json(); if (x.current?.id === 'fake-it' && x.current.phase === 'on') { s3 = x; break; } } catch {} }
    assert.ok(alive(enginePid), '重载插件不停引擎');
    assert.ok(s3, '重载后认领回在跑的假引擎');

    // 卸载
    assert.equal((await api('unload', {})).status, 200);
    for (let i = 0; i < 40 && alive(enginePid); i++) await sleep(100);
    assert.equal(alive(enginePid), false);
    enginePid = 0;

    // 停用插件（ctx.disposeReason='disable'）：在跑的引擎一并停掉
    assert.equal((await api('load', { id: 'fake-it' })).status, 200);
    for (let i = 0; i < 80; i++) { await sleep(150); const x = await (await api('state')).json(); if (x.current?.phase === 'on') break; }
    enginePid = JSON.parse(readFileSync(path.join(dataRoot, 'plugin-data', 'local-models', 'state.json'), 'utf8')).procs?.[0]?.pid || 0;
    assert.ok(enginePid > 0 && alive(enginePid));
    const off = await fetch(`${base}/api/plugins/toggle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'local-models', enabled: false }) });
    assert.equal(off.status, 200, await off.clone().text());
    for (let i = 0; i < 60 && alive(enginePid); i++) await sleep(100);
    assert.equal(alive(enginePid), false, '停用插件要停引擎');
    enginePid = 0;
  } finally {
    clearTimeout(suicide);
    if (enginePid && alive(enginePid)) await killPid(enginePid);
    try { execFileSync('taskkill', ['/PID', String(bridge.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    for (let i = 0; i < 30 && alive(bridge.pid); i++) await sleep(100);
    await sleep(300);
    // LM_IT_LOG=1：把 bridge 日志里本插件的行打出来（看迁移、C2 模块加载有没有报错）
    if (process.env.LM_IT_LOG === '1') { try { console.log(readFileSync(path.join(t.dir, 'bridge.log'), 'utf8').split(/\r?\n/).filter((l) => /local-models/.test(l)).join('\n')); } catch {} }
    t.cleanup();
  }
});
