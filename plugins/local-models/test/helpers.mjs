// C1 测试共用：临时数据目录、测试用引擎（普通子进程起假引擎，测完一并收掉）、组装调度 + 路由。

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createStateFile } from '../lib/store.mjs';
import { createRegistry } from '../lib/registry.mjs';
import { createSupervisor } from '../lib/supervisor.mjs';
import { createRouter } from '../lib/router.mjs';
import { createReqLog } from '../lib/reqlog.mjs';
import * as command from '../lib/engines/command.mjs';
import * as external from '../lib/engines/external.mjs';
import { alive, findFreePort } from '../lib/proc.mjs';

export const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-engine.mjs');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function tmpDir(prefix = 'lm-test-') {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir: d, cleanup: () => { try { rmSync(d, { recursive: true, force: true }); } catch {} } };
}

/** 测试用引擎：接口同 lib/engines/*.mjs，但用普通子进程（测的是调度不是脱离进程树）。model.command.test = { loadMs, args } */
export function testEngine({ delayMs = 20 } = {}) {
  const kids = new Set();
  const starts = [];
  const stops = [];
  return {
    kids, starts, stops,
    missingFiles: () => [],
    async start(model, engine, { port }) {
      const t = model.command?.env || {};
      const args = [FAKE, '--port', String(port), '--load-ms', String(t.LOAD_MS ?? 300), '--name', model.id, '--delay-ms', String(t.DELAY_MS ?? delayMs), '--life-min', '3', ...(model.command?.args || [])];
      const c = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
      kids.add(c);
      c.on('exit', () => kids.delete(c));
      starts.push({ id: model.id, at: Date.now() });
      return { pid: c.pid, created: 0, port, kind: 'command' };
    },
    ready: command.ready,
    isAlive: (h) => alive(h?.pid),
    async stop(h) {
      stops.push({ pid: h?.pid, at: Date.now() });
      try { process.kill(h.pid); } catch {}
      for (let i = 0; i < 50 && alive(h.pid); i++) await sleep(50);
    },
    running: async () => [],
    killAll() { for (const c of kids) { try { c.kill(); } catch {} } },
  };
}

/** 组装一套：临时目录 + 登记表 + 调度 + 路由（已 listen）。models：[{ id, loadMs, delayMs, args, ... }] */
export async function makeRig({ models = [], policy = {}, keepaliveMs = 200, nonStreamWaitMs = 280_000, routerOpts = {} } = {}) {
  const tmp = tmpDir();
  const paths = dataPaths(tmp.dir);
  ensureDirs(paths);
  const state = createStateFile(paths.state);
  const registry = createRegistry(paths);
  const pol = { autoLoad: true, autoSwitch: true, idleMinutes: 0, queueMaxMinutes: 10, routerPort: 0, ...policy };
  let port = await findFreePort(19100 + Math.floor(Math.random() * 600));
  for (const m of models) {
    registry.upsertModel({
      id: m.id, label: m.label || m.id, kind: 'command',
      command: { cmd: process.execPath, args: m.args || [], port: m.port || port++, health: '/health', env: { LOAD_MS: String(m.loadMs ?? 300), DELAY_MS: String(m.delayMs ?? 20) } },
      launch: { ctx: m.ctx || 131072 },
      sampling: m.sampling || {},
      thinking: m.thinking || { template: 'qwen38', efforts: ['off', 'low', 'medium', 'xhigh'], def: 'xhigh' },
      agents: m.agents || ['claude'],
      aliases: m.aliases || [],
    });
  }
  const eng = testEngine();
  const events = [];
  const supervisor = createSupervisor({
    registry, engines: { command: eng, external, llamacpp: eng, strata: eng }, state, paths, policy: () => pol,
    pollMs: 100, healthMs: 0, onChange: () => events.push(Date.now()),
  });
  const reqlog = createReqLog({ file: paths.requests, oldFile: paths.requestsOld });
  const key = 'test-key-123';
  const router = createRouter({ registry, supervisor, reqlog, key: () => key, keepaliveMs, nonStreamWaitMs, ...routerOpts });
  const rport = await router.listen(await findFreePort(19800 + Math.floor(Math.random() * 150)));
  const base = `http://127.0.0.1:${rport}`;
  const call = (body, { headers = {}, signal } = {}) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers }, body: JSON.stringify(body), signal,
  });
  return {
    tmp, paths, state, registry, supervisor, router, reqlog, eng, pol, key, base, call, events,
    async close() {
      supervisor.dispose();
      await router.close();
      eng.killAll();
      await sleep(100);
      tmp.cleanup();
    },
  };
}

/** 读完一个 SSE 响应，回原文。 */
export async function readText(res) {
  return await res.text();
}

/** SSE 原文里的正文（拼起来的 content）。 */
export function sseContent(text) {
  let s = '';
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const d = line.slice(5).trim();
    if (d === '[DONE]') continue;
    try { s += JSON.parse(d)?.choices?.[0]?.delta?.content || ''; } catch {}
  }
  return s;
}

export function sseErrors(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try { const j = JSON.parse(line.slice(5).trim()); if (j?.error) out.push(j.error); } catch {}
  }
  return out;
}
