// JSON 文件读写：一律原子写（先写同目录的临时文件，再改名覆盖），写到一半断电也不会留下半截文件。
// 读坏了（不存在 / 不是 JSON）回默认值，不抛。

import path from 'node:path';
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export function readJson(file, fallback = null) {
  try {
    const text = readFileSync(file, 'utf8').replace(/^﻿/, '');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  try { mkdirSync(dir, { recursive: true }); } catch {}
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  try {
    renameSync(tmp, file);
  } catch (e) {
    // Windows 上目标文件正被别的进程读着时改名偶尔失败：退一步直接覆盖写
    try { writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8'); } finally { try { rmSync(tmp, { force: true }); } catch {} }
    if (!existsSync(file)) throw e;
  }
}

/**
 * state.json 的读写：{ v:1, routerPort, routerKey, procs:[台账], loadMs:{ 模型 id: 毫秒 }, … }。
 * 内存里一份，改了立刻落盘（这个文件很小，改得也不勤）。
 */
export function createStateFile(file) {
  let cur = readJson(file, null);
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) cur = {};
  cur = { v: 1, procs: [], loadMs: {}, ...cur };
  if (!Array.isArray(cur.procs)) cur.procs = [];
  if (!cur.loadMs || typeof cur.loadMs !== 'object') cur.loadMs = {};
  return {
    get: () => cur,
    patch(p) {
      cur = { ...cur, ...p };
      writeJsonAtomic(file, cur);
      return cur;
    },
    update(fn) {
      const next = fn(structuredClone(cur)) || cur;
      cur = next;
      writeJsonAtomic(file, cur);
      return cur;
    },
  };
}
