// 进程：脱离进程树（起假引擎 → taskkill /T /F 掉拉起它的 node → 假引擎还活着 → 用台账停掉它）、台账认领、llama-server 参数。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alive, verify, killPid, findFreePort, procInfo, cmdLine, quoteWinArg } from '../lib/proc.mjs';
import { buildArgs, splitArgs, requiredFiles } from '../lib/engines/llamacpp.mjs';
import * as command from '../lib/engines/command.mjs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createStateFile } from '../lib/store.mjs';
import { createRegistry } from '../lib/registry.mjs';
import { createSupervisor } from '../lib/supervisor.mjs';
import * as external from '../lib/engines/external.mjs';
import { FAKE, tmpDir, sleep } from './helpers.mjs';

const WIN = process.platform === 'win32';
const HERE = path.dirname(fileURLToPath(import.meta.url));

async function health(port) {
  try { return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })).status; } catch { return 0; }
}

function launchFromChild(port, mode) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(HERE, 'spawn-detached.mjs'), String(port), mode], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    let buf = '';
    const t = setTimeout(() => { try { c.kill(); } catch {} reject(new Error('拉起进程 20 秒没回话')); }, 20_000);
    c.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { clearTimeout(t); const h = JSON.parse(buf.slice(0, i)); if (h.error) reject(new Error(h.error)); else resolve({ parent: c, h }); }
    });
  });
}

for (const mode of WIN ? ['direct', 'wrapped', 'start'] : ['direct']) {
  test(`脱离进程树（${mode}）：taskkill /T /F 收掉拉起它的 node，假引擎还活着；台账能认、能停`, { timeout: 60_000 }, async () => {
    const port = await findFreePort(18600 + Math.floor(Math.random() * 300));
    const { parent, h } = await launchFromChild(port, mode);
    try {
      assert.ok(h.pid > 0 && h.created > 0, JSON.stringify(h));
      if (mode !== 'direct') assert.ok(h.wrapper > 0, '套了 cmd 的要记下 cmd 的 PID');
      // 引擎的父进程不是拉起它的 node
      const info = await procInfo([h.pid]);
      assert.notEqual(info.get(h.pid)?.ppid, parent.pid);
      // 等它就绪
      for (let i = 0; i < 50 && (await health(port)) !== 200; i++) await sleep(100);
      assert.equal(await health(port), 200);
      // 模拟正式服重启：按进程树收掉「bridge」
      if (WIN) execFileSync('taskkill', ['/PID', String(parent.pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(parent.pid, 'SIGKILL');
      for (let i = 0; i < 30 && alive(parent.pid); i++) await sleep(100);
      assert.equal(alive(parent.pid), false, '「bridge」已经没了');
      await sleep(500);
      assert.equal(alive(h.pid), true, '假引擎还活着');
      assert.equal(await health(port), 200, '还在应答');
      // 台账认领：PID + 创建时间都对得上才算；创建时间对不上不认
      assert.equal(await verify({ pid: h.pid, created: h.created }), true);
      assert.equal(await verify({ pid: h.pid, created: h.created - 60_000 }), false);
      // 用台账停掉（只停这个 PID，不带 /T）
      assert.equal(await killPid(h.pid), true);
      if (h.wrapper) await killPid(h.wrapper);
      assert.equal(alive(h.pid), false);
      assert.equal(await health(port), 0);
    } finally {
      try { parent.kill(); } catch {}
      if (alive(h.pid)) await killPid(h.pid);
      if (h.wrapper && alive(h.wrapper)) await killPid(h.wrapper);
    }
  });
}

test('启动时认领：台账里活着的引擎接着用；PID 对不上的丢掉', { timeout: 60_000 }, async () => {
  const t = tmpDir();
  const port = await findFreePort(18950 + Math.floor(Math.random() * 40));
  const paths = dataPaths(t.dir); ensureDirs(paths);
  const reg = createRegistry(paths);
  reg.upsertModel({ id: 'fake', kind: 'command', command: { cmd: process.execPath, args: [FAKE, '--port', String(port), '--load-ms', '200', '--life-min', '2'], port, health: '/health' }, agents: ['claude'] });
  const pol = { autoLoad: true, autoSwitch: true, idleMinutes: 0, queueMaxMinutes: 10, routerPort: 0 };
  const mk = (state) => createSupervisor({ registry: reg, engines: { command, external, llamacpp: command, strata: command }, state, paths, policy: () => pol, pollMs: 100, healthMs: 0 });
  let s1, s2;
  try {
    const state = createStateFile(paths.state);
    s1 = mk(state);
    s1.load('fake');
    for (let i = 0; i < 60 && s1.modelState('fake') !== 'on'; i++) await sleep(100);
    assert.equal(s1.modelState('fake'), 'on');
    const pid = s1.current().handle.pid;
    const led = state.get().procs;
    assert.equal(led.length, 1);
    assert.equal(led[0].pid, pid);
    assert.equal(led[0].modelId, 'fake');
    assert.ok(led[0].created > 0);
    // 插件撤掉（重载）：引擎留着
    s1.dispose();
    assert.equal(alive(pid), true);
    // 再起一个调度（同一个 state.json），外加一条 PID 对不上的假台账
    const state2 = createStateFile(paths.state);
    state2.update((s) => { s.procs.push({ pid: 999999, created: 1, modelId: 'fake', kind: 'command', port: 1 }); return s; });
    s2 = mk(state2);
    await s2.claim();
    assert.equal(s2.current()?.id, 'fake');
    assert.equal(s2.current().handle.pid, pid);
    assert.equal(s2.modelState('fake'), 'on');
    assert.deepEqual(state2.get().procs.map((p) => p.pid), [pid]);
    // 停用：停掉引擎、台账清空
    await s2.stopAll();
    assert.equal(alive(pid), false);
    assert.deepEqual(state2.get().procs, []);
  } finally {
    s1?.dispose(); s2?.dispose();
    const pid = createStateFile(paths.state).get().procs[0]?.pid;
    if (pid) await killPid(pid);
    t.cleanup();
  }
});

test('llama-server 参数：照 start-qwen.bat 全部搬过来', () => {
  const model = {
    id: 'qwen3.8-27b', kind: 'llamacpp',
    files: { model: 'E:\\m\\a.gguf', mmproj: 'E:\\m\\mm.gguf', draft: 'E:\\m\\mtp.gguf', dflash: 'E:\\m\\df.gguf' },
    launch: { ctx: 131072, kv: 'q8q4', vision: true, spec: 'mtp', specN: 3, ngl: 999, parallel: 1, extra: '--ubatch-size 512 --alias "my model"' },
    sampling: { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0 },
    meta: { template: { override: 'qwen3.8-27b.jinja' } },
  };
  const a = buildArgs(model, { exe: 'E:\\llama\\llama-server.exe' }, { port: 8080, logFile: 'E:\\logs\\x.log', templatesDir: 'E:\\data\\templates' });
  const s = a.join(' ');
  for (const frag of ['-m E:\\m\\a.gguf', '--mmproj E:\\m\\mm.gguf', '-md E:\\m\\mtp.gguf --spec-type draft-mtp --spec-draft-n-max 3', '--parallel 1', '-c 131072', '-ngl 999', '-fa 1',
    '--cache-type-k q8_0 --cache-type-v q4_0', '--jinja', '--reasoning-preserve', '--chat-template-file E:\\data\\templates\\qwen3.8-27b.jinja',
    '--temp 1 --top-p 0.95 --top-k 20 --min-p 0', '--host 127.0.0.1 --port 8080', '--log-file E:\\logs\\x.log', '--ubatch-size 512']) assert.ok(s.includes(frag), `缺：${frag}\n${s}`);
  assert.ok(a.includes('my model'), '额外参数里引号括起来的算一个');
  // DFlash
  const b = buildArgs({ ...model, launch: { ...model.launch, spec: 'dflash', vision: false, kv: 'q4_0' }, meta: {} }, {}, { port: 1 }).join(' ');
  assert.ok(b.includes('-md E:\\m\\df.gguf --spec-type draft-dflash'));
  assert.ok(!b.includes('--mmproj'));
  assert.ok(b.includes('--cache-type-k q4_0 --cache-type-v q4_0'));
  // 关投机解码
  assert.ok(!buildArgs({ ...model, launch: { ...model.launch, spec: 'off' } }, {}, { port: 1 }).includes('-md'));
  assert.deepEqual(splitArgs('-a 1 "b c" d'), ['-a', '1', 'b c', 'd']);
  // 要的文件：程序、模型、识图、草稿、模板
  const req = requiredFiles(model, { exe: 'E:\\llama\\llama-server.exe' }, { templatesDir: 'E:\\t' });
  assert.deepEqual(req, ['E:\\llama\\llama-server.exe', 'E:\\m\\a.gguf', 'E:\\m\\mm.gguf', 'E:\\m\\mtp.gguf', 'E:\\t\\qwen3.8-27b.jinja']);
});

test('命令行拼接：cmd 那层的 set 与引号；Windows 参数加引号', () => {
  const line = cmdLine({ exe: 'C:\\Program Files\\x.exe', args: ['--a', 'b c', 'E:\\p'], env: { A: '1', B: 'x y' }, logFile: 'C:\\l.log', tag: 't1' });
  assert.equal(line, 'cmd.exe /d /s /c "set "LM_TAG=t1"&& set "A=1"&& set "B=x y"&& "C:\\Program Files\\x.exe" --a "b c" E:\\p >> "C:\\l.log" 2>&1"');
  assert.throws(() => cmdLine({ exe: 'x', args: ['50%'] }), /百分号/);
  assert.equal(quoteWinArg('a b'), '"a b"');
  assert.equal(quoteWinArg('a"b'), '"a\\"b"');
  assert.equal(quoteWinArg('C:\\dir\\'), 'C:\\dir\\');
  assert.equal(quoteWinArg('C:\\my dir\\'), '"C:\\my dir\\\\"');
});
