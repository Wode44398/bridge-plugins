// 图像模型测试共用：造一个装好了的 home（假 venv 与校验标记）、用假图像服务换掉真的 Python、组装「文本假引擎 + 图像引擎 + 调度 + 路由」。
// 图像引擎用真的 lib/engines/qwen-image.mjs，只把「起什么程序」（configure.command）和「怎么起」（configure.launch：普通子进程）换掉，
// 测的是调度、路由、起停协议；脱离进程树另有 image-engine.test.mjs 用真的 launchDetached 测一遍。

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createStateFile } from '../lib/store.mjs';
import { createRegistry, IMAGE_MODEL_ID } from '../lib/registry.mjs';
import { createSupervisor } from '../lib/supervisor.mjs';
import { createRouter } from '../lib/router.mjs';
import { createReqLog } from '../lib/reqlog.mjs';
import * as external from '../lib/engines/external.mjs';
import * as qwenImage from '../lib/engines/qwen-image.mjs';
import { alive, findFreePort, killPid } from '../lib/proc.mjs';
import { tmpDir, testEngine, sleep } from './helpers.mjs';

export const FAKE_IMAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-image.mjs');
export { IMAGE_MODEL_ID };

/** 造一个「装好了」的 home：venv 的 python（空文件）、model/.verified.json。回 home。 */
export function makeImageHome(dir, { verified = true } = {}) {
  const home = path.join(dir, 'qwen-image-2.1');
  const py = qwenImage.pythonOf(home);
  mkdirSync(path.dirname(py), { recursive: true });
  writeFileSync(py, '');
  mkdirSync(path.join(home, 'model'), { recursive: true });
  if (verified) writeFileSync(path.join(home, 'model', '.verified.json'), '{"repo":"Qwen/Qwen-Image-2.1","files":1}');
  return home;
}

/** 普通子进程起（测试收得掉）：记下 PID，close 时逐个结束。 */
export function plainLauncher() {
  const pids = new Set();
  const launch = async ({ exe, args, env, cwd }) => {
    const c = spawn(exe, args, { env: { ...process.env, ...env }, cwd, stdio: 'ignore', windowsHide: true });
    await new Promise((resolve, reject) => { c.once('spawn', resolve); c.once('error', reject); });
    pids.add(c.pid);
    c.on('exit', () => pids.delete(c.pid));
    return { pid: c.pid, created: 0 };
  };
  return { launch, pids, async killAll() { for (const p of [...pids]) { if (alive(p)) await killPid(p); } } };
}

/**
 * 组装：临时目录 + 登记表（文本假模型 + 一个图像模型）+ 调度 + 路由（已 listen）。
 *   text：[{ id, loadMs, delayMs }]   文本假引擎（test/fake-engine.mjs）
 *   fake：假图像服务的参数（rig.fake 可在测试里改：下次起的时候用）
 */
export async function makeImageRig({ text = [], policy = {}, fake = {}, imagePollMs = 100 } = {}) {
  const tmp = tmpDir('lm-p-img-');
  const paths = dataPaths(path.join(tmp.dir, 'data'));
  ensureDirs(paths);
  const state = createStateFile(paths.state);
  const registry = createRegistry(paths);
  const pol = { autoLoad: true, autoSwitch: true, idleMinutes: 0, queueMaxMinutes: 10, routerPort: 0, ...policy };
  let port = await findFreePort(19300 + Math.floor(Math.random() * 300));
  for (const m of text) {
    registry.upsertModel({
      id: m.id, label: m.label || m.id, kind: 'command',
      command: { cmd: process.execPath, args: [], port: port++, health: '/health', env: { LOAD_MS: String(m.loadMs ?? 200), DELAY_MS: String(m.delayMs ?? 20) } },
      launch: { ctx: 32768 }, thinking: { template: 'none' }, agents: ['claude'],
    });
  }
  const home = makeImageHome(tmp.dir);
  const imagePort = await findFreePort(port + 50);
  registry.upsertModel({ id: IMAGE_MODEL_ID, label: 'Qwen Image 2.1', kind: 'image', image: { home, port: imagePort }, launch: { cpuThreads: 4 }, meta: { sizeBytes: 31e9, source: { hub: 'install' } } });

  const launcher = plainLauncher();
  const rig = { fake: { loadMs: 300, stepMs: 10, padKb: 0, ...fake } };
  qwenImage.configure({
    programRoot: '',
    launch: launcher.launch,
    command: () => ({ exe: process.execPath, args: [FAKE_IMAGE, '--life-min', '3', '--load-ms', String(rig.fake.loadMs), '--step-ms', String(rig.fake.stepMs), '--pad-kb', String(rig.fake.padKb), ...(rig.fake.failLoad ? ['--fail-load'] : [])] }),
    busyMaxMs: 60_000, exitWaitMs: 5000,
  });
  const eng = testEngine();
  const notices = new Map();
  const supervisor = createSupervisor({
    registry, engines: { command: eng, external, image: qwenImage }, state, paths, policy: () => pol,
    pollMs: 100, healthMs: 0, notices: { set: (id, n) => notices.set(id, n), clear: (id) => notices.delete(id) },
  });
  const reqlog = createReqLog({ file: paths.requests, oldFile: paths.requestsOld });
  const key = 'test-key-img';
  const router = createRouter({ registry, supervisor, reqlog, key: () => key, keepaliveMs: 200, imagePollMs });
  const rport = await router.listen(await findFreePort(19700 + Math.floor(Math.random() * 200)));
  const base = `http://127.0.0.1:${rport}`;
  const auth = { authorization: `Bearer ${key}` };
  Object.assign(rig, {
    tmp, paths, state, registry, supervisor, router, reqlog, eng, pol, key, base, home, imagePort, launcher, notices, auth,
    imgBase: `${base}/image/${IMAGE_MODEL_ID}`,
    health: async () => (await fetch(`${base}/image/${IMAGE_MODEL_ID}/health`, { headers: auth })).json(),
    generate: (body, { headers = {}, signal } = {}) => fetch(`${base}/image/${IMAGE_MODEL_ID}/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-agent': 'studio', ...auth, ...headers }, body: JSON.stringify(body), signal,
    }),
    chat: (body, { headers = {} } = {}) => fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-agent': 'claude', ...auth, ...headers }, body: JSON.stringify(body) }),
    async close() {
      try { await supervisor.stopAll(); } catch {}
      supervisor.dispose();
      await router.close();
      eng.killAll();
      await launcher.killAll();
      await sleep(150);
      tmp.cleanup();
    },
  });
  return rig;
}

export const genBody = (over = {}) => ({ prompt: '一只猫', width: 512, height: 512, steps: 8, seed: 1, cfg: 1, count: 1, negativePrompt: '', useKvCache: true, referenceResolution: 1024, sigmas: null, images: [], transparent: false, ...over });
