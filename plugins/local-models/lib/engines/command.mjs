// 自定义命令引擎：一条命令 + 端口 + 健康检查路径（vLLM / SGLang / 别的推理程序；测试里拿它起假引擎）。
// 模型记录的 command：{ cmd, args:[], cwd?, port, health:'/health', env:{} }。
// 输出写进 logs/engine-<id>.log（Windows 套一层 cmd 重定向；台账记的是 cmd 拉起的那个子进程）。

import path from 'node:path';
import { existsSync } from 'node:fs';
import { launchDetached, killPid, alive } from '../proc.mjs';

export function requiredFiles(model) {
  const c = model.command || {};
  // 只有写成绝对路径的程序才查得了在不在（node、python 这类靠 PATH 找的不查）
  return c.cmd && path.isAbsolute(c.cmd) ? [c.cmd] : [];
}

export function missingFiles(model) {
  if (!model.command?.cmd) return ['（没有填命令）'];
  if (!model.command.port) return ['（没有填端口）'];
  return requiredFiles(model).filter((p) => !existsSync(p));
}

export async function start(model, engine, { logFile } = {}) {
  const c = model.command || {};
  const isBat = /\.(bat|cmd)$/i.test(c.cmd || '');
  const h = await launchDetached({ exe: c.cmd, args: c.args || [], env: c.env || {}, cwd: c.cwd || (path.isAbsolute(c.cmd || '') ? path.dirname(c.cmd) : undefined), logFile, bat: isBat, child: !isBat });
  return { ...h, port: c.port, kind: 'command', health: c.health || '/health' };
}

export async function ready(port, { timeoutMs = 1500, health = '/health' } = {}) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${health.startsWith('/') ? health : '/' + health}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) return 'ready';
    return r.status === 503 ? 'loading' : 'down';
  } catch { return 'down'; }
}

export function isAlive(handle) {
  return alive(handle?.pid);
}

export async function stop(handle) {
  if (!handle?.pid) return;
  await killPid(handle.pid);
  if (handle.wrapper) await killPid(handle.wrapper);
}

/** 自定义命令认不出「在跑的」，只靠台账。 */
export async function running() {
  return [];
}

export function fileList(model) {
  const c = model.command || {};
  return c.cmd && path.isAbsolute(c.cmd) ? [{ role: '程序', path: c.cmd, bytes: 0, missing: !existsSync(c.cmd) }] : [];
}
