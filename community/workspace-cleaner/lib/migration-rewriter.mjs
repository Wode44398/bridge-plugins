/**
 * Bridge 空间路径迁移 — 纯 Node.js 零依赖路径重映射与配置/索引重写引擎
 *
 * 供两处共用（单一真源）：
 *   1. 维护中心插件在线模块直接 import；
 *   2. `migration-script-gen.mjs` 将本文件内联进离线自包含脚本 `migrate-spaces.mjs`。
 *
 * 设计铁律：
 *   - 仅依赖 Node 内置模块（node:fs / node:path / node:os / node:crypto / node:child_process），零 npm 依赖；
 *   - 单遍最长前缀优先替换，绝不级联；
 *   - 所有 JSON 写入遵循「读原对象 → 最小字段/前缀定向更新 → 保留未知字段 → 写 .tmp 后 rename 原子替换」；
 *   - 任何写入前均经 rollbackRecorder 留存完整原始快照，支持秒级无损回滚。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';

// ── 基础路径工具 ─────────────────────────────────────────────────────────────

export function normPath(p) {
  if (!p || typeof p !== 'string') return '';
  let s = p.trim();
  if (!s) return '';
  if (IS_WIN && s.startsWith('\\\\?\\')) s = s.slice(4);
  s = path.resolve(s);
  if (IS_WIN) {
    if (s.length > 3) s = s.replace(/[\\/]+$/, '');
  } else if (s.length > 1) {
    s = s.replace(/\/+$/, '');
  }
  return s;
}

export function foldPath(p) {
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

export function driveOf(p) {
  const n = normPath(p);
  if (IS_WIN) {
    const m = /^([a-zA-Z]:)/.exec(n);
    return m ? m[1].toUpperCase() : 'UNKNOWN';
  }
  return '/';
}

/**
 * 与 Bridge `app/src/users-migrate.mjs:23` 及 `app/src/runtime/paths.mjs:36` 完全一致的 Claude cwd 编码。
 */
export function encodeCwd(p) {
  return String(p || '').replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * 与 Bridge `desktop/resources/app/workspace-paths.cjs:104-107` 及 `main.cjs:1246` 完全一致的位置 ID 算法。
 */
export function locationIdForPath(root) {
  const resolved = path.resolve(String(root || ''));
  const normalized = IS_WIN ? resolved.toLowerCase() : resolved;
  return `loc-${crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`;
}

// ── 原子文件读写 ─────────────────────────────────────────────────────────────

function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function readJsonStrict(filePath) {
  const raw = fs.readFileSync(toFsPath(filePath), 'utf8');
  return JSON.parse(stripBom(raw));
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    return readJsonStrict(filePath);
  } catch {
    return fallback;
  }
}

function sleepSync(ms) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, Math.max(1, ms));
}

export function atomicWriteText(filePath, text) {
  const fsTarget = toFsPath(filePath);
  fs.mkdirSync(toFsPath(path.dirname(filePath)), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fsTmp = toFsPath(tmp);
  fs.writeFileSync(fsTmp, text, 'utf8');
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(fsTmp, fsTarget);
      return;
    } catch (e) {
      lastErr = e;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e?.code)) break;
      sleepSync(30 * (i + 1));
    }
  }
  try { fs.rmSync(fsTmp, { force: true }); } catch {}
  throw lastErr;
}

export function atomicWriteJson(filePath, obj, indent = 2) {
  atomicWriteText(filePath, JSON.stringify(obj, null, indent));
}

// ── 单遍最长前缀优先路径替换器 ──────────────────────────────────────────────

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildPrefixPattern(basePath) {
  const clean = String(basePath || '').replace(/[\\/]+$/, '');
  const segs = clean.split(/[\\/]+/).filter(Boolean);
  if (!segs.length) return null;
  const drive = /^([A-Za-z]):$/.exec(segs[0] || '');
  const tail = segs.slice(drive ? 1 : 0).map(escRe).join('[\\\\/]+');
  let head = '';
  if (drive) {
    // 兼容 D:\...、D:/...、d:/... 以及 Git Bash 下的 /d/...
    head = tail
      ? `(?:${drive[1]}:|(?<![\\w.])[\\\\/]${drive[1]})[\\\\/]+`
      : `(?:${drive[1]}:|(?<![\\w.])[\\\\/]${drive[1]})`;
  } else if (/^\\\\/.test(clean) || /^\/\//.test(clean)) {
    head = '[\\\\/]{2}';
  } else if (/^[\\/]/.test(clean)) {
    head = '[\\\\/]+';
  }
  const pattern = head + tail;
  const probe = (segs[segs.length - 1] || '').toLowerCase();
  return { pattern, probe };
}

function formatTargetBase(rawTo, style) {
  const clean = String(rawTo || '').replace(/[\\/]+$/, '');
  if (style === 'lowerForward') {
    return { base: clean.replace(/\\/g, '/').toLowerCase(), sep: '/', lower: true };
  }
  if (style === 'lowerNative') {
    const sep = IS_WIN ? '\\' : '/';
    return { base: clean.replace(/[\\/]+/g, sep).toLowerCase(), sep, lower: true };
  }
  if (style === 'forward') {
    return { base: clean.replace(/\\/g, '/'), sep: '/', lower: false };
  }
  const sep = clean.includes('/') && !clean.includes('\\') ? '/' : (clean.includes('\\') ? '\\' : (IS_WIN ? '\\' : '/'));
  return { base: clean, sep, lower: false };
}

/**
 * 创建单遍最长前缀优先的路径重写器（绝不级联）。
 * @param {Array<{ from: string, to: string }>} mappings
 */
export function createPrefixRewriter(mappings = []) {
  const rules = [];
  const seen = new Set();
  for (const m of mappings || []) {
    if (!m || !m.from || !m.to) continue;
    const from = normPath(m.from);
    const to = normPath(m.to);
    if (!from || !to) continue;
    const key = foldPath(from);
    if (key === foldPath(to) || seen.has(key)) continue;
    seen.add(key);
    const built = buildPrefixPattern(from);
    if (!built) continue;
    rules.push({
      from,
      to,
      pattern: built.pattern,
      probe: built.probe,
      oldSlug: encodeCwd(from),
      newSlug: encodeCwd(to),
    });
  }
  // 最长前缀优先
  rules.sort((a, b) => b.from.length - a.from.length);

  if (!rules.length) {
    return {
      rules: [],
      hasRules: false,
      str: (s) => s,
      value: (v) => v,
      jsonl: (t) => t,
      replaceSlugs: (s) => s,
    };
  }

  const probes = rules.map((r) => r.probe).filter(Boolean);
  const wholeRes = rules.map((r) => new RegExp(`^${r.pattern}(?=$|[\\\\/])`, 'i'));
  const combinedSource = rules.map((r, i) => `(?<r${i}>${r.pattern})`).join('|');
  // 匹配单个前缀（用于检测出现次数）
  const anyPrefixRe = new RegExp(`(?:${rules.map((r) => r.pattern).join('|')})(?=$|[\\\\/\\s"'<>|*?\\x60])`, 'gi');
  // 正文内嵌路径：前缀 + 后续非分隔终止字符的路径段（同 users-migrate.mjs:41）
  const inTextRe = new RegExp(`(?:${combinedSource})(?![^\\\\/\\s"'<>|*?\\x60])((?:[\\\\/][^\\\\/\\s"'<>|*?\\x60]+)*)`, 'gi');

  function fixRest(rest, sep, lower) {
    const replaced = rest.replace(/[\\/]+/g, sep);
    return lower ? replaced.toLowerCase() : replaced;
  }

  function str(input, opts = {}) {
    if (typeof input !== 'string' || !input) return input;
    const low = input.toLowerCase();
    if (probes.length && !probes.some((p) => low.includes(p))) return input;
    const style = opts.style || 'native';

    // 整串是一条单行路径且仅命中一次旧前缀：允许路径后段包含空格（如 "Business project"）
    if (!/[\r\n\t]/.test(input)) {
      const hits = input.match(anyPrefixRe);
      if (hits && hits.length === 1) {
        for (let i = 0; i < rules.length; i++) {
          const m = wholeRes[i].exec(input);
          if (m) {
            const effStyle = style === 'preserve'
              ? (!m[0].includes('\\') && m[0].includes('/')
                ? (m[0] === m[0].toLowerCase() ? 'lowerForward' : 'forward')
                : 'native')
              : style;
            const { base, sep, lower } = formatTargetBase(rules[i].to, effStyle);
            return base + fixRest(input.slice(m[0].length), sep, lower);
          }
        }
      }
    }

    // 多行文本或串内多处出现：单遍联合正则逐一替换，绝不级联
    return input.replace(inTextRe, (...args) => {
      const groups = args[args.length - 1];
      const rest = args[rules.length + 1] || '';
      for (let i = 0; i < rules.length; i++) {
        const matched = groups && groups[`r${i}`];
        if (matched !== undefined) {
          const effStyle = style === 'preserve'
            ? (!matched.includes('\\') && matched.includes('/')
              ? (matched === matched.toLowerCase() ? 'lowerForward' : 'forward')
              : 'native')
            : style;
          const { base, sep, lower } = formatTargetBase(rules[i].to, effStyle);
          return base + fixRest(rest, sep, lower);
        }
      }
      return args[0];
    });
  }

  // Slug 替换器（用于 memoryDir、shared-memory 的 cc/<slug>/、jsonl 里的 projects/<slug>/）
  const slugRules = rules
    .filter((r) => r.oldSlug && r.newSlug && r.oldSlug !== r.newSlug)
    .sort((a, b) => b.oldSlug.length - a.oldSlug.length);
  const slugRe = slugRules.length
    ? new RegExp(
        `(?<![A-Za-z0-9])(?:${slugRules.map((r, i) => `(?<s${i}>${escRe(r.oldSlug)})`).join('|')})(?=$|[-\\\\/\\s"'<>|*?\\x60])`,
        IS_WIN ? 'gi' : 'g'
      )
    : null;

  function replaceSlugs(input) {
    if (!slugRe || typeof input !== 'string' || !input) return input;
    return input.replace(slugRe, (...args) => {
      const groups = args[args.length - 1];
      for (let i = 0; i < slugRules.length; i++) {
        if (groups && groups[`s${i}`] !== undefined) return slugRules[i].newSlug;
      }
      return args[0];
    });
  }

  function value(v, opts = {}) {
    if (typeof v === 'string') {
      let out = str(v, opts);
      if (opts.rewriteSlugs) out = replaceSlugs(out);
      return out;
    }
    if (Array.isArray(v)) return v.map((item) => value(item, opts));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) {
        let nk = str(k, opts);
        if (opts.rewriteSlugs) nk = replaceSlugs(nk);
        out[nk] = value(x, opts);
      }
      return out;
    }
    return v;
  }

  function jsonl(text, opts = {}) {
    return String(text || '')
      .split('\n')
      .map((line) => {
        if (!line.trim()) return line;
        try {
          const orig = JSON.parse(line);
          const next = JSON.stringify(value(orig, opts));
          return next === JSON.stringify(orig) ? line : next;
        } catch {
          return line;
        }
      })
      .join('\n');
  }

  return { rules, hasRules: true, str, value, jsonl, replaceSlugs };
}

// ── 回滚快照记录器 ───────────────────────────────────────────────────────────

const MAX_JSONL_BACKUP_BYTES = 32 * 1024 * 1024; // 32MB 以上超大 jsonl 采用逆向重写回滚

export function createRollbackRecorder(rollbackDir) {
  const filesDir = path.join(rollbackDir, 'files');
  fs.mkdirSync(toFsPath(filesDir), { recursive: true });
  const manifestPath = path.join(rollbackDir, 'manifest.json');
  const existing = readJsonSafe(manifestPath, null);
  const manifest = existing && existing.version === 1
    ? existing
    : {
        version: 1,
        createdAt: Date.now(),
        files: [],
        slugRenames: [],
        inverseJsonlRewrites: [],
        deletedCaches: [],
        frozenDirs: [],
      };
  const backedKeys = new Set((manifest.files || []).map((f) => foldPath(f.originalPath)));

  function backupFile(filePath, { maxBytes = Infinity } = {}) {
    const norm = normPath(filePath);
    const key = foldPath(norm);
    if (backedKeys.has(key)) return { skipped: true };
    const fsPath = toFsPath(norm);
    if (!fs.existsSync(fsPath)) {
      backedKeys.add(key);
      manifest.files.push({ originalPath: norm, backupRel: '', existed: false });
      return { existed: false };
    }
    const st = fs.statSync(fsPath);
    if (st.size > maxBytes) {
      return { tooLarge: true, size: st.size };
    }
    const idx = manifest.files.length + 1;
    const safeName = path.basename(norm).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60);
    const rel = path.join('files', `${String(idx).padStart(4, '0')}-${safeName}`);
    fs.copyFileSync(fsPath, toFsPath(path.join(rollbackDir, rel)));
    backedKeys.add(key);
    manifest.files.push({ originalPath: norm, backupRel: rel, existed: true, size: st.size });
    return { existed: true, backupRel: rel };
  }

  function recordSlugRename(baseDir, fromName, toName) {
    manifest.slugRenames.push({
      baseDir: normPath(baseDir),
      fromName: String(fromName),
      toName: String(toName),
    });
  }

  function recordInverseJsonl(filePath, mappings) {
    manifest.inverseJsonlRewrites.push({
      filePath: normPath(filePath),
      mappings: mappings.map((m) => ({ from: m.to, to: m.from })),
    });
  }

  function recordDeletedCache(filePath) {
    manifest.deletedCaches.push(normPath(filePath));
  }

  function setFrozenDirs(list) {
    manifest.frozenDirs = Array.isArray(list) ? list : [];
  }

  function save() {
    manifest.updatedAt = Date.now();
    atomicWriteJson(manifestPath, manifest, 2);
  }

  return {
    rollbackDir,
    manifestPath,
    manifest,
    backupFile,
    recordSlugRename,
    recordInverseJsonl,
    recordDeletedCache,
    setFrozenDirs,
    save,
  };
}

// ── 内部工具：遍历与 Claude 会话目录重命名 ───────────────────────────────────

function* walkFiles(dir, { skipDirs = new Set() } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(toFsPath(dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (skipDirs.has(e.name.toLowerCase())) continue;
      yield* walkFiles(full, { skipDirs });
    } else if (e.isFile()) {
      yield full;
    }
  }
}

function firstCwdInProjectDir(dir) {
  let entries;
  try {
    entries = fs.readdirSync(toFsPath(dir), { withFileTypes: true });
  } catch {
    return '';
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
    let text;
    try {
      // 仅读前 128KB 查找首条 cwd，避免把 174MB 大文件整份读入内存
      const fd = fs.openSync(toFsPath(path.join(dir, e.name)), 'r');
      try {
        const buf = Buffer.alloc(131072);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        text = buf.subarray(0, n).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.includes('"cwd"')) continue;
      try {
        const j = JSON.parse(line);
        if (typeof j.cwd === 'string' && j.cwd) return j.cwd;
      } catch {}
    }
  }
  return '';
}

function renameClaudeProjectDirs(projectsDir, rw, { candidates = [], recorder = null, rewriteContents = true, recordFiles = false, mappings = [] } = {}) {
  const stats = { renamedDirs: 0, rewrittenFiles: 0, warnings: [] };
  if (!projectsDir || !fs.existsSync(toFsPath(projectsDir))) return stats;
  const known = candidates.filter(Boolean);

  let entries;
  try {
    entries = fs.readdirSync(toFsPath(projectsDir), { withFileTypes: true });
  } catch {
    return stats;
  }

  const touchedDirs = [];
  for (const d of entries) {
    if (!d.isDirectory() || d.isSymbolicLink()) continue;
    const fromDir = path.join(projectsDir, d.name);

    // 优先通过 slug 前缀精确匹配（覆盖无 jsonl 或大目录），再回退到 firstCwd / known candidates
    let nextName = '';
    for (const rule of rw.rules) {
      if (!rule.oldSlug || !rule.newSlug || rule.oldSlug === rule.newSlug) continue;
      const dLow = IS_WIN ? d.name.toLowerCase() : d.name;
      const oLow = IS_WIN ? rule.oldSlug.toLowerCase() : rule.oldSlug;
      if (dLow === oLow || dLow.startsWith(oLow + '-')) {
        nextName = rule.newSlug + d.name.slice(rule.oldSlug.length);
        break;
      }
    }
    if (!nextName) {
      const oldCwd = firstCwdInProjectDir(fromDir) || known.find((c) => encodeCwd(c) === d.name) || '';
      if (oldCwd) {
        const mapped = rw.str(oldCwd);
        if (mapped !== oldCwd) {
          nextName = encodeCwd(mapped);
        }
      }
    }

    if (!nextName || nextName === d.name) continue;
    const toDir = path.join(projectsDir, nextName);
    if (fs.existsSync(toFsPath(toDir))) {
      stats.warnings.push(`Claude 会话目录目标已存在，跳过重命名以防碰撞：${d.name} -> ${nextName}`);
      touchedDirs.push(fromDir);
      continue;
    }
    fs.renameSync(toFsPath(fromDir), toFsPath(toDir));
    if (recorder) recorder.recordSlugRename(projectsDir, d.name, nextName);
    stats.renamedDirs += 1;
    touchedDirs.push(toDir);
  }

  if (rewriteContents) {
    for (const dir of touchedDirs) {
      for (const file of walkFiles(dir)) {
        const isJsonl = file.endsWith('.jsonl');
        if (!isJsonl && !file.endsWith('.json')) continue;
        try {
          const text = fs.readFileSync(toFsPath(file), 'utf8');
          let next;
          if (isJsonl) {
            next = rw.jsonl(text, { rewriteSlugs: true });
          } else {
            const orig = JSON.parse(stripBom(text));
            const val = rw.value(orig, { rewriteSlugs: true });
            next = JSON.stringify(val) === JSON.stringify(orig) ? text : JSON.stringify(val, null, 2);
          }
          if (next !== text) {
            if (recorder && recordFiles) {
              const bk = recorder.backupFile(file, { maxBytes: isJsonl ? MAX_JSONL_BACKUP_BYTES : Infinity });
              if (bk.tooLarge && isJsonl && mappings.length) {
                recorder.recordInverseJsonl(file, mappings);
              }
            }
            atomicWriteText(file, next);
            stats.rewrittenFiles += 1;
          }
        } catch (e) {
          stats.warnings.push(`重写 Claude 会话文件跳过（${path.basename(file)}）：${e?.message || e}`);
        }
      }
    }
  }
  return stats;
}

// ── 专项 JSON 改写助手 ───────────────────────────────────────────────────────

function updateJsonFile(filePath, mutateFn, { recorder = null, indent = 2 } = {}) {
  const fsPath = toFsPath(filePath);
  if (!fs.existsSync(fsPath)) return { changed: false, missing: true };
  const rawText = fs.readFileSync(fsPath, 'utf8');
  const orig = JSON.parse(stripBom(rawText));
  const origSnap = JSON.stringify(orig);
  const next = mutateFn(orig);
  if (next === undefined || JSON.stringify(next) === origSnap) {
    return { changed: false };
  }
  if (recorder) recorder.backupFile(filePath);
  atomicWriteJson(filePath, next, indent);
  return { changed: true };
}

function rewriteRoutinesJson(filePath, rw, recorder = null) {
  return updateJsonFile(filePath, (arr) => {
    if (!Array.isArray(arr)) return undefined;
    let dirty = false;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.cwd === 'string' && item.cwd) {
        const nextCwd = rw.str(item.cwd);
        if (nextCwd !== item.cwd) {
          item.cwd = nextCwd;
          item.threadSessionId = null;
          dirty = true;
        }
      }
    }
    return dirty ? arr : undefined;
  }, { recorder });
}

function rewritePermissionModesJson(filePath, rw, recorder = null) {
  return updateJsonFile(filePath, (obj) => {
    if (!obj || typeof obj !== 'object') return undefined;
    let dirty = false;
    if (obj.folders && typeof obj.folders === 'object' && !Array.isArray(obj.folders)) {
      const nextFolders = {};
      for (const [k, v] of Object.entries(obj.folders)) {
        const nk = rw.str(k, { style: 'lowerForward' });
        if (nk !== k) dirty = true;
        nextFolders[nk] = v;
      }
      obj.folders = nextFolders;
    }
    if (Array.isArray(obj.bypassAcks)) {
      obj.bypassAcks = obj.bypassAcks.map((item) => {
        if (typeof item !== 'string') return item;
        const ni = rw.str(item, { style: 'lowerForward' });
        if (ni !== item) dirty = true;
        return ni;
      });
    }
    return dirty ? obj : undefined;
  }, { recorder });
}

function rewriteWorkspaceCleanerStore(filePath, rw, recorder = null) {
  return updateJsonFile(filePath, (obj) => {
    if (!obj || typeof obj !== 'object') return undefined;
    let dirty = false;
    if (Array.isArray(obj.protections)) {
      for (const p of obj.protections) {
        if (p && typeof p.path === 'string') {
          const np = rw.str(p.path);
          if (np !== p.path) {
            p.path = np;
            dirty = true;
          }
        }
      }
    }
    if (Array.isArray(obj.extraDirs)) {
      obj.extraDirs = obj.extraDirs.map((d) => {
        if (typeof d === 'string') {
          const nd = rw.str(d);
          if (nd !== d) dirty = true;
          return nd;
        }
        if (d && typeof d.path === 'string') {
          const nd = rw.str(d.path);
          if (nd !== d.path) {
            dirty = true;
            return { ...d, path: nd };
          }
        }
        return d;
      });
    }
    if (Array.isArray(obj.aiCache)) {
      for (const c of obj.aiCache) {
        if (!c || typeof c !== 'object') continue;
        if (typeof c.path === 'string') {
          const np = rw.str(c.path);
          if (np !== c.path) {
            c.path = np;
            dirty = true;
          }
        }
        if (typeof c.pathKey === 'string') {
          const nk = rw.str(c.pathKey, { style: 'lowerNative' });
          if (nk !== c.pathKey) {
            c.pathKey = nk;
            dirty = true;
          }
        }
      }
    }
    return dirty ? obj : undefined;
  }, { recorder, indent: 1 });
}

function rewriteQuarantineManifest(quarantineDir, rw, recorder = null) {
  if (!quarantineDir) return { changed: false, missing: true };
  const filePath = path.join(quarantineDir, 'manifest.json');
  return updateJsonFile(filePath, (obj) => {
    if (!obj || typeof obj !== 'object' || !Array.isArray(obj.items)) return undefined;
    let dirty = false;
    for (const item of obj.items) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.originalPath === 'string') {
        const np = rw.str(item.originalPath);
        if (np !== item.originalPath) {
          item.originalPath = np;
          item.originalDrive = driveOf(np);
          dirty = true;
        }
      }
    }
    return dirty ? obj : undefined;
  }, { recorder });
}

function rewriteAgySessionsMeta(filePath, rw, recorder = null) {
  return updateJsonFile(filePath, (obj) => {
    if (!obj || typeof obj !== 'object' || !obj.sessions || typeof obj.sessions !== 'object') return undefined;
    let dirty = false;
    for (const sess of Object.values(obj.sessions)) {
      if (!sess || typeof sess !== 'object') continue;
      if (typeof sess.cwd === 'string') {
        const nextCwd = rw.str(sess.cwd);
        if (nextCwd !== sess.cwd) {
          sess.cwd = nextCwd;
          dirty = true;
        }
      }
      if (Array.isArray(sess.additionalDirectories)) {
        sess.additionalDirectories = sess.additionalDirectories.map((d) => {
          if (typeof d !== 'string') return d;
          const nd = rw.str(d);
          if (nd !== d) dirty = true;
          return nd;
        });
      }
      if (Array.isArray(sess.userMedia)) {
        sess.userMedia = sess.userMedia.map((m) => {
          if (typeof m === 'string') {
            const nm = rw.str(m);
            if (nm !== m) dirty = true;
            return nm;
          }
          if (m && typeof m === 'object') {
            const nextM = rw.value(m);
            if (JSON.stringify(nextM) !== JSON.stringify(m)) dirty = true;
            return nextM;
          }
          return m;
        });
      }
    }
    return dirty ? obj : undefined;
  }, { recorder });
}

// ── 成员目录 .bridge 改写（同 users-migrate.mjs 口径）────────────────────────

/**
 * 改写单个成员目录下的 `.bridge/`（成员工作区业务文件 0 字节改动）。
 * 注意：此函数仅作用于迁移后的新盘目录 `<newUsersRoot>/<accountId>`，旧盘原件在冻结目录保持不动。
 */
export function rewriteUserBridgeDir(userDir, rw, { oldUserRoot = '' } = {}) {
  const sysDir = path.join(userDir, '.bridge');
  const stats = { renamedDirs: 0, rewrittenFiles: 0, deletedCaches: 0, warnings: [] };
  if (!fs.existsSync(toFsPath(sysDir))) return stats;

  // 1. 收集候选路径并重命名 .bridge/claude/projects/<slug>
  const quickJson = readJsonSafe(path.join(sysDir, 'claude-quick.json'), {});
  const projsJson = readJsonSafe(path.join(sysDir, 'claude-projects.json'), {});
  const candidates = [
    oldUserRoot,
    quickJson?.path,
    ...(Array.isArray(projsJson?.projects) ? projsJson.projects.map((p) => p?.path) : []),
  ].filter(Boolean);

  const claudeProjectsDir = path.join(sysDir, 'claude', 'projects');
  const projRes = renameClaudeProjectDirs(claudeProjectsDir, rw, {
    candidates,
    rewriteContents: false, // 下面统一遍历 .bridge 改写全部 json/jsonl（跳过 quickchat/uploads/media）
  });
  stats.renamedDirs += projRes.renamedDirs;
  stats.warnings.push(...projRes.warnings);

  // 2. 删除可重建的搜索索引缓存
  for (const relCache of ['claude-search-index.json', path.join('agy', 'search-index.json')]) {
    const cacheFile = path.join(sysDir, relCache);
    if (fs.existsSync(toFsPath(cacheFile))) {
      try {
        fs.rmSync(toFsPath(cacheFile), { force: true });
        stats.deletedCaches += 1;
      } catch {}
    }
  }

  // 3. 专项处理 routines.json、claude-permission-modes.json、agy/sessions-meta.json
  const handled = new Set();
  const routinesPath = path.join(sysDir, 'routines.json');
  if (fs.existsSync(toFsPath(routinesPath))) {
    if (rewriteRoutinesJson(routinesPath, rw).changed) stats.rewrittenFiles += 1;
    handled.add(foldPath(routinesPath));
  }
  const permPath = path.join(sysDir, 'claude-permission-modes.json');
  if (fs.existsSync(toFsPath(permPath))) {
    if (rewritePermissionModesJson(permPath, rw).changed) stats.rewrittenFiles += 1;
    handled.add(foldPath(permPath));
  }
  const agyMetaPath = path.join(sysDir, 'agy', 'sessions-meta.json');
  if (fs.existsSync(toFsPath(agyMetaPath))) {
    if (rewriteAgySessionsMeta(agyMetaPath, rw).changed) stats.rewrittenFiles += 1;
    handled.add(foldPath(agyMetaPath));
  }

  // 4. 遍历 .bridge 其余 .json / .jsonl，明确跳过 quickchat / uploads / media（用户内容区不动）
  const skipPrefixes = ['quickchat', 'uploads', 'media'].map((n) => foldPath(path.join(sysDir, n)) + (IS_WIN ? '\\' : '/'));
  for (const file of walkFiles(sysDir)) {
    const fLow = foldPath(file);
    if (handled.has(fLow)) continue;
    if (skipPrefixes.some((p) => fLow.startsWith(p))) continue;
    const isJsonl = file.endsWith('.jsonl');
    if (!isJsonl && !file.endsWith('.json')) continue;
    try {
      const text = fs.readFileSync(toFsPath(file), 'utf8');
      let next;
      if (isJsonl) {
        next = rw.jsonl(text, { rewriteSlugs: true });
      } else {
        const orig = JSON.parse(stripBom(text));
        const val = rw.value(orig, { rewriteSlugs: true });
        next = JSON.stringify(val) === JSON.stringify(orig) ? text : JSON.stringify(val, null, 2);
      }
      if (next !== text) {
        atomicWriteText(file, next);
        stats.rewrittenFiles += 1;
      }
    } catch (e) {
      stats.warnings.push(`成员配置改写跳过（${path.relative(sysDir, file)}）：${e?.message || e}`);
    }
  }
  return stats;
}

// ── Git Worktree 双向修复 ────────────────────────────────────────────────────

export function repairGitWorktrees(adminTarget, rw, { recorder = null, runGitRepair = true } = {}) {
  const stats = { rewrittenPointerFiles: 0, rewrittenGitdirFiles: 0, repairedRepos: 0, warnings: [] };
  if (!adminTarget || !fs.existsSync(toFsPath(adminTarget))) return stats;

  const SKIP_WALK = new Set(['node_modules', '.venv', 'venv', '__pycache__', 'inetcache', 'content.ie5', '$recycle.bin']);
  const mainRepos = new Set();

  function walk(dir, depth) {
    if (depth > 12) return;
    let entries;
    try {
      entries = fs.readdirSync(toFsPath(dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const low = e.name.toLowerCase();
      if (low === '.git') {
        if (e.isFile()) {
          // Worktree 指针文件：gitdir: D:/AIWORK/repo/.git/worktrees/wt
          try {
            const text = fs.readFileSync(toFsPath(full), 'utf8');
            const next = text.replace(/^(\s*gitdir:\s*)(.+)$/im, (_, prefix, rawPath) => {
              const style = rawPath.includes('/') && !rawPath.includes('\\') ? 'forward' : 'native';
              return prefix + rw.str(rawPath.trim(), { style });
            });
            if (next !== text) {
              if (recorder) recorder.backupFile(full);
              atomicWriteText(full, next);
              stats.rewrittenPointerFiles += 1;
            }
          } catch (err) {
            stats.warnings.push(`改写 worktree .git 失败（${full}）：${err?.message || err}`);
          }
        } else if (e.isDirectory()) {
          const wtRoot = path.join(full, 'worktrees');
          if (fs.existsSync(toFsPath(wtRoot))) {
            mainRepos.add(dir);
            let wts = [];
            try { wts = fs.readdirSync(toFsPath(wtRoot), { withFileTypes: true }); } catch {}
            for (const wt of wts) {
              if (!wt.isDirectory()) continue;
              const gitdirFile = path.join(wtRoot, wt.name, 'gitdir');
              if (!fs.existsSync(toFsPath(gitdirFile))) continue;
              try {
                const text = fs.readFileSync(toFsPath(gitdirFile), 'utf8');
                const trimmed = text.trim();
                const style = trimmed.includes('/') && !trimmed.includes('\\') ? 'forward' : 'native';
                const nextTrimmed = rw.str(trimmed, { style });
                if (nextTrimmed !== trimmed) {
                  if (recorder) recorder.backupFile(gitdirFile);
                  atomicWriteText(gitdirFile, nextTrimmed + (text.endsWith('\n') ? '\n' : ''));
                  stats.rewrittenGitdirFiles += 1;
                }
              } catch (err) {
                stats.warnings.push(`改写 gitdir 失败（${gitdirFile}）：${err?.message || err}`);
              }
            }
          }
        }
        continue; // 不深入 .git 内部其它文件
      }
      if (e.isDirectory() && !SKIP_WALK.has(low)) {
        walk(full, depth + 1);
      }
    }
  }

  walk(adminTarget, 0);

  if (runGitRepair && mainRepos.size > 0) {
    for (const repoDir of mainRepos) {
      try {
        const res = spawnSync('git', ['-C', repoDir, 'worktree', 'repair'], {
          shell: false,
          windowsHide: true,
          timeout: 15_000,
          encoding: 'utf8',
        });
        if (res.status === 0) {
          stats.repairedRepos += 1;
        } else {
          stats.warnings.push(`git worktree repair 未返回 0（${repoDir}）：${(res.stderr || res.stdout || '').trim().slice(0, 200)}`);
        }
      } catch (err) {
        stats.warnings.push(`调用 git worktree repair 异常（${repoDir}）：${err?.message || err}`);
      }
    }
  }
  return stats;
}

// ── 主入口：应用全量配置与索引改写 ───────────────────────────────────────────

function extractPlanBridge(plan) {
  const b = plan?.paths || plan?.bridge || {};
  const dataRoot = normPath(b.dataRoot || '');
  const bridgeParentRoot = normPath(b.bridgeParentRoot || (dataRoot ? path.dirname(dataRoot) : ''));
  const configDir = normPath(b.configDir || (bridgeParentRoot ? path.join(bridgeParentRoot, 'config') : ''));
  const homeDir = normPath(b.homeDir || os.homedir());
  const pluginDataDir = normPath(b.pluginDataDir || (dataRoot ? path.join(dataRoot, 'plugin-data', 'workspace-cleaner') : ''));
  const quarantineDir = normPath(b.quarantineDir || '');
  return { dataRoot, bridgeParentRoot, configDir, homeDir, pluginDataDir, quarantineDir };
}

/**
 * 执行所有配置、项目表、插件数据、Claude 会话及 Git worktree 改写。
 * 严格遵循单遍最长前缀优先：
 *   - 独立迁本地插件时，仅重写命中插件源路径的条目，绝不碰 `vaultPath` 与其它管理员项目；
 *   - 插件 + 管理员双迁分盘时，插件映射前缀天然长于 `vaultPath`，单遍即精准落至 `pluginsTarget` 与 `adminTarget`。
 * 写前自动向 `rollbackDir` 留存完整原文件快照与重命名记录。
 */
export function applyMigrationRewrites(plan, { rollbackDir, runGitRepair = true, log = () => {} } = {}) {
  if (!plan || typeof plan !== 'object') throw new Error('无效的迁移计划 plan');
  const env = extractPlanBridge(plan);
  if (!env.dataRoot) throw new Error('迁移计划缺少 paths.dataRoot');

  const recorder = createRollbackRecorder(rollbackDir);
  const usersEnabled = Boolean(plan.users?.enabled && plan.users.source && plan.users.target);
  const adminEnabled = Boolean(plan.admin?.enabled && plan.admin.source && plan.admin.target);
  const pluginMoves = (plan.plugins?.enabled && Array.isArray(plan.plugins.moves) ? plan.plugins.moves : [])
    .filter((m) => m && m.exists !== false && !m.alreadyAtTarget && m.src && m.dst && foldPath(m.src) !== foldPath(m.dst))
    .map((m) => ({ ...m, src: normPath(m.src), dst: normPath(m.dst) }));
  const pluginsEnabled = pluginMoves.length > 0;

  // 主机侧单遍最长前缀映射（插件映射 + 可选管理员映射）
  const hostMappings = [];
  for (const pm of pluginMoves) {
    hostMappings.push({ from: pm.src, to: pm.dst });
  }
  if (adminEnabled) {
    hostMappings.push({ from: normPath(plan.admin.source), to: normPath(plan.admin.target) });
  }
  const usersMappings = usersEnabled
    ? [{ from: normPath(plan.users.source), to: normPath(plan.users.target) }]
    : [];
  const allMappings = [...hostMappings, ...usersMappings];

  const rw = createPrefixRewriter(allMappings);
  const hostRw = hostMappings.length ? createPrefixRewriter(hostMappings) : null;
  const adminRw = adminEnabled ? createPrefixRewriter([{ from: plan.admin.source, to: plan.admin.target }]) : null;
  const usersRw = usersEnabled ? createPrefixRewriter(usersMappings) : null;

  const summary = {
    updatedFiles: [],
    deletedCaches: [],
    claudeAdmin: null,
    memberStats: { processedMembers: 0, renamedDirs: 0, rewrittenFiles: 0, deletedCaches: 0 },
    worktrees: { rewrittenPointerFiles: 0, rewrittenGitdirFiles: 0, repairedRepos: 0, warnings: [] },
    pluginMovesCount: pluginMoves.length,
    warnings: [],
  };

  const noteUpdate = (filePath, res) => {
    if (res && res.changed) summary.updatedFiles.push(normPath(filePath));
  };

  try {
  // 1. data/config.json（核心配置：仅改 vaultPath / usersRoot / systemDir，完整保留其余字段与密钥；
  //    仅迁插件且不迁管理员时绝不碰 vaultPath）
  if (adminEnabled || usersEnabled) {
    const configPath = path.join(env.dataRoot, 'config.json');
    noteUpdate(configPath, updateJsonFile(configPath, (cfg) => {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
        throw new Error('data/config.json 格式非法，拒绝改写');
      }
      let dirty = false;
      if (adminEnabled) {
        const curVault = typeof cfg.vaultPath === 'string' ? normPath(cfg.vaultPath) : '';
        const nextVault = curVault ? adminRw.str(curVault) : normPath(plan.admin.target);
        if (nextVault && nextVault !== cfg.vaultPath) {
          cfg.vaultPath = nextVault;
          dirty = true;
        }
      }
      if (usersEnabled) {
        const targetUsers = normPath(plan.users.target);
        if (cfg.usersRoot !== targetUsers) {
          cfg.usersRoot = targetUsers;
          dirty = true;
        }
        if (plan.users.keepSystemDirLocal) {
          const keepSys = normPath(plan.users.newSystemDir || plan.users.oldSystemDir || path.join(plan.users.source, '_system'));
          if (cfg.systemDir !== keepSys) {
            cfg.systemDir = keepSys;
            dirty = true;
          }
        } else {
          // 1B：_system 随 usersRoot 迁入 <newUsersRoot>/_system
          const expectedDefault = path.join(targetUsers, '_system');
          const wantedSys = normPath(plan.users.newSystemDir || expectedDefault);
          if (foldPath(wantedSys) === foldPath(expectedDefault)) {
            if ('systemDir' in cfg) {
              delete cfg.systemDir;
              dirty = true;
            }
          } else if (cfg.systemDir !== wantedSys) {
            cfg.systemDir = wantedSys;
            dirty = true;
          }
        }
      }
      return dirty ? cfg : undefined;
    }, { recorder }));
  }

  // 2. 主机侧（管理员空间 &/或 本地插件）统一单遍最长前缀改写
  if (hostRw && hostRw.hasRules) {
    log(`  [配置改写] 处理主机侧配置与索引（管理员=${adminEnabled ? '是' : '否'}，本地插件=${pluginMoves.length} 个）…`);

    // 2.1 config/workspaces.json（改 path 并按 Bridge main.cjs 公式重算 locationIdForPath）
    const wsConfigPath = path.join(env.configDir, 'workspaces.json');
    noteUpdate(wsConfigPath, updateJsonFile(wsConfigPath, (obj) => {
      if (!obj || !Array.isArray(obj.locations)) return undefined;
      let dirty = false;
      for (const loc of obj.locations) {
        if (!loc || typeof loc.path !== 'string') continue;
        const np = hostRw.str(loc.path);
        if (np !== loc.path) {
          loc.path = np;
          loc.id = locationIdForPath(np);
          dirty = true;
        }
      }
      return dirty ? obj : undefined;
    }, { recorder }));

    // 2.2 data/plugins.json -> local[]（单遍最长前缀：插件映射优先命中，含维护中心自身）
    const pluginsPath = path.join(env.dataRoot, 'plugins.json');
    noteUpdate(pluginsPath, updateJsonFile(pluginsPath, (obj) => {
      if (!obj || !Array.isArray(obj.local)) return undefined;
      let dirty = false;
      obj.local = obj.local.map((p) => {
        if (typeof p !== 'string') return p;
        const np = hostRw.str(p);
        if (np !== p) dirty = true;
        return np;
      });
      return dirty ? obj : undefined;
    }, { recorder }));

    // 2.3 项目表：claude-projects.json / agy-projects.json / codex-projects.json
    for (const fname of ['claude-projects.json', 'agy-projects.json', 'codex-projects.json']) {
      const fp = path.join(env.dataRoot, fname);
      noteUpdate(fp, updateJsonFile(fp, (obj) => {
        if (!obj || typeof obj !== 'object') return undefined;
        let dirty = false;
        if (Array.isArray(obj.projects)) {
          for (const p of obj.projects) {
            if (p && typeof p.path === 'string') {
              const np = hostRw.str(p.path);
              if (np !== p.path) {
                p.path = np;
                dirty = true;
              }
            }
          }
        }
        if (Array.isArray(obj.dismissedPaths)) {
          obj.dismissedPaths = obj.dismissedPaths.map((d) => {
            if (typeof d !== 'string') return d;
            const nd = hostRw.str(d, { style: 'lowerNative' });
            if (nd !== d) dirty = true;
            return nd;
          });
        }
        return dirty ? obj : undefined;
      }, { recorder }));
    }

    // 2.4 data/claude-permission-modes.json（小写正斜杠格式）
    noteUpdate(
      path.join(env.dataRoot, 'claude-permission-modes.json'),
      rewritePermissionModesJson(path.join(env.dataRoot, 'claude-permission-modes.json'), hostRw, recorder)
    );

    // 2.5 data/collab-spaces.json（含 memoryDir 里的 Claude slug）
    const collabPath = path.join(env.dataRoot, 'collab-spaces.json');
    noteUpdate(collabPath, updateJsonFile(collabPath, (obj) => {
      if (!obj || !Array.isArray(obj.spaces)) return undefined;
      let dirty = false;
      for (const sp of obj.spaces) {
        if (!sp || typeof sp !== 'object') continue;
        if (typeof sp.path === 'string') {
          const np = hostRw.str(sp.path);
          if (np !== sp.path) {
            sp.path = np;
            dirty = true;
          }
        }
        if (typeof sp.memoryDir === 'string') {
          const nm = hostRw.replaceSlugs(hostRw.str(sp.memoryDir));
          if (nm !== sp.memoryDir) {
            sp.memoryDir = nm;
            dirty = true;
          }
        }
      }
      return dirty ? obj : undefined;
    }, { recorder }));

    // 2.6 data/routines.json（改 cwd 并置空 threadSessionId）
    noteUpdate(
      path.join(env.dataRoot, 'routines.json'),
      rewriteRoutinesJson(path.join(env.dataRoot, 'routines.json'), hostRw, recorder)
    );

    // 2.7 plugin-data/shared-memory/store.json & claude-collab/store.json
    const sharedMemPath = path.join(env.dataRoot, 'plugin-data', 'shared-memory', 'store.json');
    noteUpdate(sharedMemPath, updateJsonFile(sharedMemPath, (obj) => {
      const next = hostRw.value(obj, { rewriteSlugs: true });
      return JSON.stringify(next) === JSON.stringify(obj) ? undefined : next;
    }, { recorder, indent: 1 }));

    const claudeCollabPath = path.join(env.dataRoot, 'plugin-data', 'claude-collab', 'store.json');
    noteUpdate(claudeCollabPath, updateJsonFile(claudeCollabPath, (obj) => {
      const next = hostRw.value(obj, { rewriteSlugs: true });
      return JSON.stringify(next) === JSON.stringify(obj) ? undefined : next;
    }, { recorder, indent: 1 }));

    // 2.8 管理员 ~/.claude/projects/ 重命名与内容重写 + ~/.claude.json
    const claudeBase = process.env.CLAUDE_CONFIG_DIR
      ? normPath(process.env.CLAUDE_CONFIG_DIR)
      : path.join(env.homeDir, '.claude');
    const adminClaudeProjects = path.join(claudeBase, 'projects');
    log('  [配置改写] 处理宿主 Claude 会话目录与索引…');
    const candidates = [
      ...pluginMoves.map((m) => m.src),
      ...(adminEnabled ? [normPath(plan.admin.source)] : []),
    ];
    const claudeAdminRes = renameClaudeProjectDirs(adminClaudeProjects, hostRw, {
      candidates,
      recorder,
      rewriteContents: true,
      recordFiles: true,
      mappings: hostMappings,
    });
    summary.claudeAdmin = claudeAdminRes;
    summary.warnings.push(...claudeAdminRes.warnings);

    const claudeJsonPath = path.join(env.homeDir, '.claude.json');
    if (fs.existsSync(toFsPath(claudeJsonPath))) {
      noteUpdate(claudeJsonPath, updateJsonFile(claudeJsonPath, (obj) => {
        if (!obj || typeof obj !== 'object') return undefined;
        let dirty = false;
        if (obj.projects && typeof obj.projects === 'object' && !Array.isArray(obj.projects)) {
          const nextProjects = {};
          for (const [k, v] of Object.entries(obj.projects)) {
            const nk = hostRw.str(k, { style: 'preserve' });
            const nv = hostRw.value(v, { style: 'preserve' });
            if (nk !== k || JSON.stringify(nv) !== JSON.stringify(v)) dirty = true;
            nextProjects[nk] = nv;
          }
          obj.projects = nextProjects;
        }
        return dirty ? obj : undefined;
      }, { recorder }));
    }

    // 2.9 删除搜索索引缓存让重启重建
    for (const relCache of ['claude-search-index.json', path.join('agy', 'search-index.json')]) {
      const cf = path.join(env.dataRoot, relCache);
      if (fs.existsSync(toFsPath(cf))) {
        try {
          fs.rmSync(toFsPath(cf), { force: true });
          recorder.recordDeletedCache(cf);
          summary.deletedCaches.push(normPath(cf));
        } catch {}
      }
    }

    // 2.10 Git worktree 双向路径修复（分别作用于迁移后的新盘目标目录）
    const wtTargets = [];
    if (adminEnabled) wtTargets.push(normPath(plan.admin.target));
    for (const pm of pluginMoves) wtTargets.push(pm.dst);
    if (wtTargets.length > 0) {
      log('  [配置改写] 扫描并修复迁移目标内 Git worktree…');
      for (const dir of wtTargets) {
        const wtRes = repairGitWorktrees(dir, hostRw, { recorder: null, runGitRepair });
        summary.worktrees.rewrittenPointerFiles += wtRes.rewrittenPointerFiles;
        summary.worktrees.rewrittenGitdirFiles += wtRes.rewrittenGitdirFiles;
        summary.worktrees.repairedRepos += wtRes.repairedRepos;
        summary.worktrees.warnings.push(...wtRes.warnings);
      }
      summary.warnings.push(...summary.worktrees.warnings);
    }
  }

  // 3. data/agy/sessions-meta.json（同时覆盖管理员与用户路径命中）
  const agyMetaGlobal = path.join(env.dataRoot, 'agy', 'sessions-meta.json');
  noteUpdate(agyMetaGlobal, rewriteAgySessionsMeta(agyMetaGlobal, rw, recorder));

  // 4. 维护中心自身数据与隔离区清单（同时覆盖管理员与用户路径映射）
  const cleanerStorePath = path.join(env.pluginDataDir, 'store.json');
  noteUpdate(cleanerStorePath, rewriteWorkspaceCleanerStore(cleanerStorePath, rw, recorder));
  if (env.quarantineDir) {
    noteUpdate(
      path.join(env.quarantineDir, 'manifest.json'),
      rewriteQuarantineManifest(env.quarantineDir, rw, recorder)
    );
  }

  // 5. 普通用户空间专属改写
  if (usersEnabled) {
    log('  [配置改写] 处理普通用户空间各成员 .bridge 配置与会话索引…');
    const targetUsersRoot = normPath(plan.users.target);
    const sourceUsersRoot = normPath(plan.users.source);

    // 5.1 遍历新盘下的成员目录，改写各自的 .bridge
    let ents = [];
    try {
      ents = fs.readdirSync(toFsPath(targetUsersRoot), { withFileTypes: true });
    } catch {}
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      if (e.name.startsWith('_') || e.name.toLowerCase() === 'node_modules') continue;
      const memberDir = path.join(targetUsersRoot, e.name);
      if (!fs.existsSync(toFsPath(path.join(memberDir, '.bridge')))) continue;
      const res = rewriteUserBridgeDir(memberDir, usersRw, {
        oldUserRoot: path.join(sourceUsersRoot, e.name),
      });
      summary.memberStats.processedMembers += 1;
      summary.memberStats.renamedDirs += res.renamedDirs;
      summary.memberStats.rewrittenFiles += res.rewrittenFiles;
      summary.memberStats.deletedCaches += res.deletedCaches;
      summary.warnings.push(...res.warnings);
    }

    // 5.2 plugin-data/miaow-motion/store.json（命中旧 usersRoot 的 workDir 等）
    const mmStorePath = path.join(env.dataRoot, 'plugin-data', 'miaow-motion', 'store.json');
    noteUpdate(mmStorePath, updateJsonFile(mmStorePath, (obj) => {
      if (!obj || typeof obj !== 'object') return undefined;
      let dirty = false;
      for (const [k, v] of Object.entries(obj)) {
        if (!v || typeof v !== 'object') continue;
        if (typeof v.workDir === 'string') {
          const nw = usersRw.str(v.workDir);
          if (nw !== v.workDir) {
            v.workDir = nw;
            dirty = true;
          }
        }
        if (k === 'lastDeny' && typeof v.reason === 'string') {
          const nr = usersRw.str(v.reason);
          if (nr !== v.reason) {
            v.reason = nr;
            dirty = true;
          }
        }
      }
      return dirty ? obj : undefined;
    }, { recorder, indent: 1 }));
  }

  } finally {
    // 无论中途是否抛错，均将已留存的快照与目录重命名清单落盘，确保异常自动回退能完整还原已改写项
    try { recorder.save(); } catch {}
  }
  return { summary, rollbackManifest: recorder.manifest };
}

// ── 回滚：还原配置快照与重命名的 Claude 项目目录 ────────────────────────────

export function rollbackConfigSnapshots(rollbackDir, { log = () => {} } = {}) {
  const manifestPath = path.join(rollbackDir, 'manifest.json');
  const manifest = readJsonSafe(manifestPath, null);
  if (!manifest || manifest.version !== 1) {
    throw new Error(`找不到有效的回滚清单：${manifestPath}`);
  }
  const result = { restoredFiles: 0, restoredSlugDirs: 0, inverseJsonlFiles: 0, warnings: [] };

  // 1. 逆向恢复超大 jsonl（如有）
  for (const item of [...(manifest.inverseJsonlRewrites || [])].reverse()) {
    try {
      if (!item?.filePath || !fs.existsSync(toFsPath(item.filePath))) continue;
      const invRw = createPrefixRewriter(item.mappings || []);
      const text = fs.readFileSync(toFsPath(item.filePath), 'utf8');
      const next = invRw.jsonl(text, { rewriteSlugs: true });
      if (next !== text) {
        atomicWriteText(item.filePath, next);
        result.inverseJsonlFiles += 1;
      }
    } catch (e) {
      result.warnings.push(`逆向恢复 jsonl 失败（${item?.filePath}）：${e?.message || e}`);
    }
  }

  // 2. 还原全部已备份原文件（逆序）
  for (const rec of [...(manifest.files || [])].reverse()) {
    try {
      if (!rec.existed) {
        if (fs.existsSync(toFsPath(rec.originalPath))) {
          fs.rmSync(toFsPath(rec.originalPath), { force: true });
        }
        continue;
      }
      const backupFile = path.join(rollbackDir, rec.backupRel);
      if (!fs.existsSync(toFsPath(backupFile))) {
        result.warnings.push(`回滚快照缺失：${backupFile}`);
        continue;
      }
      const data = fs.readFileSync(toFsPath(backupFile));
      fs.mkdirSync(toFsPath(path.dirname(rec.originalPath)), { recursive: true });
      const tmp = `${rec.originalPath}.rb-${process.pid}.tmp`;
      fs.writeFileSync(toFsPath(tmp), data);
      fs.renameSync(toFsPath(tmp), toFsPath(rec.originalPath));
      result.restoredFiles += 1;
    } catch (e) {
      result.warnings.push(`还原文件失败（${rec.originalPath}）：${e?.message || e}`);
    }
  }

  // 3. 还原被重命名的 .claude/projects/<slug> 目录（逆序）
  for (const ren of [...(manifest.slugRenames || [])].reverse()) {
    const curDir = path.join(ren.baseDir, ren.toName);
    const origDir = path.join(ren.baseDir, ren.fromName);
    try {
      if (fs.existsSync(toFsPath(curDir)) && !fs.existsSync(toFsPath(origDir))) {
        fs.renameSync(toFsPath(curDir), toFsPath(origDir));
        result.restoredSlugDirs += 1;
      }
    } catch (e) {
      result.warnings.push(`还原 Claude 会话目录失败（${ren.toName} -> ${ren.fromName}）：${e?.message || e}`);
    }
  }

  log(`  [回滚] 已还原配置/文件 ${result.restoredFiles} 个、Claude 会话目录 ${result.restoredSlugDirs} 个`);
  return result;
}
