import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const IS_WIN = process.platform === 'win32';

export function normPath(p) {
  if (!p || typeof p !== 'string') return '';
  let s = p.trim();
  if (!s) return '';
  if (IS_WIN && s.startsWith('\\\\?\\')) s = s.slice(4);
  s = path.resolve(s);
  // Strip trailing slash except drive root like C:\ or POSIX /
  if (IS_WIN) {
    if (s.length > 3 && (s.endsWith('\\') || s.endsWith('/'))) {
      s = s.replace(/[\\/]+$/, '');
    }
  } else if (s.length > 1 && s.endsWith('/')) {
    s = s.replace(/\/+$/, '');
  }
  return s;
}

export function pathKey(p) {
  const n = normPath(p);
  return IS_WIN ? n.toLowerCase() : n;
}

export function toFsPath(p) {
  const n = normPath(p);
  if (!IS_WIN || !n) return n;
  if (n.length >= 240 && !n.startsWith('\\\\?\\')) {
    if (n.startsWith('\\\\')) return '\\\\?\\UNC\\' + n.slice(2);
    return '\\\\?\\' + n;
  }
  return n;
}

export function within(root, target) {
  const r = pathKey(root);
  const t = pathKey(target);
  return fastWithinKey(r, t);
}

export function fastWithinKey(parentKey, childKey) {
  if (!parentKey || !childKey) return false;
  if (parentKey === childKey) return true;
  const sep = IS_WIN ? '\\' : '/';
  const prefix = parentKey.endsWith(sep) ? parentKey : parentKey + sep;
  return childKey.startsWith(prefix);
}

export function keyPrefix(k) {
  if (!k) return '';
  const sep = IS_WIN ? '\\' : '/';
  return k.endsWith(sep) ? k : k + sep;
}

export function yieldLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

export function driveOf(p) {
  const n = normPath(p);
  if (IS_WIN) {
    const m = /^([a-zA-Z]:)/.exec(n);
    return m ? m[1].toUpperCase() : 'UNKNOWN';
  }
  return '/';
}

export function isDriveRoot(p) {
  const n = normPath(p);
  if (!n) return true;
  if (IS_WIN) return /^[a-zA-Z]:\\?$/.test(n);
  return n === '/';
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = n / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}

export function daysSince(mtimeMs, now = Date.now()) {
  if (!mtimeMs || !Number.isFinite(mtimeMs)) return 0;
  return Math.max(0, Math.floor((now - mtimeMs) / 86_400_000));
}

export function safeId(prefix = '') {
  const rand = crypto.randomBytes(6).toString('hex');
  return prefix ? `${prefix}-${Date.now().toString(36)}-${rand}` : `${Date.now().toString(36)}-${rand}`;
}

export function hashKey(str) {
  return crypto.createHash('sha1').update(String(str)).digest('hex').slice(0, 16);
}

export function safeReadJsonSync(filePath, fallback = null) {
  try {
    const text = fs.readFileSync(toFsPath(filePath), 'utf8');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export async function safeReadJson(filePath, fallback = null) {
  try {
    const text = await fsp.readFile(toFsPath(filePath), 'utf8');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export async function atomicWriteJson(filePath, data, pretty = false) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(toFsPath(dir), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  await fsp.writeFile(toFsPath(tmp), payload, 'utf8');
  await fsp.rename(toFsPath(tmp), toFsPath(filePath));
}

export function existsDirSync(p) {
  try {
    const st = fs.lstatSync(toFsPath(p));
    return st.isDirectory();
  } catch {
    return false;
  }
}

export function existsAnySync(p) {
  try {
    fs.lstatSync(toFsPath(p));
    return true;
  } catch {
    return false;
  }
}

export function isAdminWho(who) {
  return Boolean(who && (who.kind === 'admin' || who.kind === 'host'));
}

export function identOf(who, usersRoot) {
  if (!who) return null;
  if (isAdminWho(who)) {
    return {
      isAdmin: true,
      ownerKey: 'host',
      userId: 'host',
      userName: String(who.name || who.login || '管理员'),
      memberRoot: '',
    };
  }
  if (who.kind === 'user') {
    const id = String(who.user || who.id || '').trim();
    const rawRoot = who.cwd ? String(who.cwd) : (id && usersRoot ? path.join(usersRoot, id) : '');
    const memberRoot = rawRoot ? normPath(rawRoot) : '';
    if (!id || !memberRoot) return null;
    return {
      isAdmin: false,
      ownerKey: `user:${id}`,
      userId: id,
      userName: String(who.name || who.login || id),
      memberRoot,
    };
  }
  return null;
}

export function dedupeTopPaths(paths) {
  const clean = [];
  const seen = new Set();
  for (const raw of paths) {
    const p = normPath(raw);
    if (!p) continue;
    const k = pathKey(p);
    if (seen.has(k)) continue;
    seen.add(k);
    clean.push(p);
  }
  // Sort shortest first so parent comes before children
  clean.sort((a, b) => a.length - b.length);
  const out = [];
  for (const p of clean) {
    if (out.some((parent) => within(parent, p))) continue;
    out.push(p);
  }
  return out;
}

export function resolvePreferredDataRoot() {
  if (!IS_WIN) {
    return normPath(os.homedir() || '/tmp');
  }
  for (const drv of ['D:', 'E:', 'C:']) {
    if (existsDirSync(`${drv}\\`)) return drv;
  }
  return 'C:';
}

export function resolveDefaultQuarantineDir(cfg = {}) {
  const raw = String(cfg?.quarantineDir || '').trim();
  if (raw) return normPath(raw);
  const base = resolvePreferredDataRoot();
  return IS_WIN ? normPath(`${base}\\BridgeCleanerTrash`) : normPath(path.join(base, 'BridgeCleanerTrash'));
}

export function resolveDefaultBackupDir(cfg = {}) {
  const raw = String(cfg?.backupDir || '').trim();
  if (raw) return normPath(raw);
  if (!IS_WIN) {
    const qDir = resolveDefaultQuarantineDir(cfg);
    return normPath(path.join(path.dirname(qDir), 'BridgeBackups'));
  }
  const qDir = resolveDefaultQuarantineDir(cfg);
  const qDrv = /^([A-Za-z]:)/.exec(qDir)?.[1];
  const drv = qDrv && existsDirSync(`${qDrv}\\`) ? qDrv : resolvePreferredDataRoot();
  return normPath(`${drv}\\BridgeBackups`);
}
