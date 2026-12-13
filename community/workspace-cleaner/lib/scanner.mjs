import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  normPath,
  pathKey,
  fastWithinKey,
  toFsPath,
  safeId,
  atomicWriteJson,
  safeReadJson,
  hashKey,
  yieldLoop,
  IS_WIN,
} from './utils.mjs';

const MAX_TREE_DEPTH = 4;
const CHILDREN_CAP_BY_DEPTH = [160, 120, 65, 35];
const MAX_NODES_PER_TREE = 6000;
const FOLDED_DIR_NAMES = new Set(['node_modules', '.git', '.hg', '.svn', '__pycache__', '.venv', 'venv']);
const CONCURRENCY = 16;

function capForDepth(depth) {
  return CHILDREN_CAP_BY_DEPTH[Math.min(depth, CHILDREN_CAP_BY_DEPTH.length - 1)] || 35;
}

function fastKey(p) {
  return IS_WIN ? String(p || '').toLowerCase() : String(p || '');
}

async function sumSubtreeFast(dirPath, excludeKeys, signal, progress, deadlineMs = 0) {
  let totalBytes = 0;
  let fileCount = 0;
  let dirCount = 0;
  let latestMtime = 0;
  let ops = 0;
  let timedOut = false;

  const stack = [dirPath];
  while (stack.length > 0) {
    if (signal?.aborted) break;
    if (deadlineMs > 0 && ops % 256 === 0 && Date.now() > deadlineMs) {
      timedOut = true;
      break;
    }
    const cur = stack.pop();
    let dir;
    try {
      dir = await fsp.opendir(toFsPath(cur));
    } catch {
      continue;
    }
    try {
      for await (const dirent of dir) {
        if (signal?.aborted) break;
        if (++ops % 200 === 0) await yieldLoop();
        if (deadlineMs > 0 && ops % 256 === 0 && Date.now() > deadlineMs) {
          timedOut = true;
          break;
        }
        const full = path.join(cur, dirent.name);
        if (excludeKeys.size > 0 && excludeKeys.has(fastKey(full))) continue;
        if (dirent.isSymbolicLink()) continue;

        let st;
        try {
          st = await fsp.lstat(toFsPath(full));
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;

        if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
        if (st.isDirectory()) {
          dirCount++;
          progress.scannedDirs++;
          stack.push(full);
        } else if (st.isFile()) {
          fileCount++;
          progress.scannedFiles++;
          totalBytes += st.size;
          progress.totalBytes += st.size;
        }
      }
    } catch {
      // Ignore transient read errors on Windows locked folders
    }
  }

  return { size: totalBytes, fileCount, dirCount, mtimeMs: latestMtime, partial: timedOut };
}

export async function scanRootTree(rootInfo, scopeId, signal, progress) {
  const rootPath = normPath(rootInfo.path);
  const excludeKeys = new Set((rootInfo.exclude || []).map(pathKey));
  let rootStat;
  try {
    rootStat = await fsp.lstat(toFsPath(rootPath));
  } catch {
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;

  let active = 0;
  let storedNodes = 0;
  const queue = [];

  function runLimited(fn) {
    return new Promise((resolve, reject) => {
      const exec = () => {
        active++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--;
            if (queue.length > 0) queue.shift()();
          });
      };
      if (active < CONCURRENCY) exec();
      else queue.push(exec);
    });
  }

  async function scanDir(curPath, depth, labelOverride) {
    if (signal?.aborted) {
      return {
        path: curPath,
        name: labelOverride || path.basename(curPath) || curPath,
        isDir: true,
        scopeId,
        size: 0,
        fileCount: 0,
        dirCount: 0,
        mtimeMs: 0,
        folded: false,
        children: [],
      };
    }

    progress.currentPath = curPath;
    progress.scannedDirs++;

    const name = labelOverride || path.basename(curPath) || curPath;
    const nameLower = name.toLowerCase();

    // Fold deep subtrees, massive dependency dirs, or once snapshot node budget is reached
    if (
      depth >= MAX_TREE_DEPTH ||
      storedNodes >= MAX_NODES_PER_TREE ||
      (depth >= 1 && FOLDED_DIR_NAMES.has(nameLower))
    ) {
      const agg = await runLimited(() => sumSubtreeFast(curPath, excludeKeys, signal, progress));
      return {
        path: curPath,
        name,
        isDir: true,
        scopeId,
        size: agg.size,
        fileCount: agg.fileCount,
        dirCount: agg.dirCount,
        mtimeMs: agg.mtimeMs,
        folded: true,
        children: [],
      };
    }

    let entries = [];
    try {
      entries = await runLimited(() => fsp.readdir(toFsPath(curPath), { withFileTypes: true }));
    } catch {
      return {
        path: curPath,
        name,
        isDir: true,
        scopeId,
        size: 0,
        fileCount: 0,
        dirCount: 0,
        mtimeMs: 0,
        folded: false,
        accessDenied: true,
        children: [],
      };
    }

    const subDirs = [];
    const files = [];
    let latestMtime = 0;

    for (let i = 0; i < entries.length; i++) {
      if (signal?.aborted) break;
      if (i > 0 && i % 200 === 0) await yieldLoop();
      const dirent = entries[i];
      const full = path.join(curPath, dirent.name);
      if (excludeKeys.size > 0 && excludeKeys.has(fastKey(full))) continue;
      if (dirent.isSymbolicLink()) continue;

      let st;
      try {
        st = await fsp.lstat(toFsPath(full));
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;

      if (st.isDirectory()) {
        subDirs.push({ full, name: dirent.name, mtimeMs: st.mtimeMs });
      } else if (st.isFile()) {
        progress.scannedFiles++;
        progress.totalBytes += st.size;
        files.push({
          path: full,
          name: dirent.name,
          isDir: false,
          scopeId,
          size: st.size,
          fileCount: 1,
          dirCount: 0,
          mtimeMs: st.mtimeMs,
        });
      }
    }

    const dirNodes = await Promise.all(
      subDirs.map((d) =>
        scanDir(d.full, depth + 1, null).then((n) => {
          if (!n.mtimeMs) n.mtimeMs = d.mtimeMs;
          return n;
        })
      )
    );

    let size = 0;
    let fileCount = 0;
    let dirCount = dirNodes.length;

    for (const f of files) {
      size += f.size;
      fileCount += 1;
      if (f.mtimeMs > latestMtime) latestMtime = f.mtimeMs;
    }
    for (const d of dirNodes) {
      size += d.size;
      fileCount += d.fileCount;
      dirCount += d.dirCount;
      if (d.mtimeMs > latestMtime) latestMtime = d.mtimeMs;
    }

    const allChildren = [...dirNodes, ...files].sort((a, b) => b.size - a.size);
    const cap = capForDepth(depth);
    let keptChildren = allChildren;
    let omittedCount = 0;
    let omittedBytes = 0;
    if (allChildren.length > cap) {
      keptChildren = allChildren.slice(0, cap);
      const rest = allChildren.slice(cap);
      omittedCount = rest.length;
      omittedBytes = rest.reduce((s, x) => s + x.size, 0);
    }

    storedNodes += keptChildren.length;

    return {
      path: curPath,
      name,
      isDir: true,
      scopeId,
      size,
      fileCount,
      dirCount,
      mtimeMs: latestMtime || rootStat.mtimeMs,
      folded: false,
      omittedCount,
      omittedBytes,
      children: keptChildren,
    };
  }

  return scanDir(rootPath, 0, rootInfo.label || path.basename(rootPath) || rootPath);
}

// Non-blocking single-level live drill-down with safety time budget so Bridge NEVER freezes
export async function inspectSingleDirLive(dirPath, scopeId) {
  const progress = { scannedFiles: 0, scannedDirs: 0, totalBytes: 0, currentPath: dirPath };
  const ac = new AbortController();
  const np = normPath(dirPath);
  const deadlineMs = Date.now() + 4500; // 4.5s max budget per live drill

  let entries;
  try {
    entries = await fsp.readdir(toFsPath(np), { withFileTypes: true });
  } catch (e) {
    throw new Error(`无法读取目录：${e.message}`);
  }

  const children = [];
  let totalSize = 0;
  let totalFiles = 0;
  let latestMtime = 0;

  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && i % 150 === 0) await yieldLoop();
    const dirent = entries[i];
    const full = path.join(np, dirent.name);
    if (dirent.isSymbolicLink()) continue;
    let st;
    try {
      st = await fsp.lstat(toFsPath(full));
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;

    if (st.isDirectory()) {
      const remaining = deadlineMs - Date.now();
      let agg;
      if (remaining > 200) {
        agg = await sumSubtreeFast(full, new Set(), ac.signal, progress, deadlineMs);
      } else {
        agg = { size: 0, fileCount: 0, dirCount: 0, mtimeMs: st.mtimeMs, partial: true };
      }
      totalSize += agg.size;
      totalFiles += agg.fileCount;
      if (agg.mtimeMs > latestMtime) latestMtime = agg.mtimeMs;
      children.push({
        path: full,
        name: dirent.name,
        isDir: true,
        scopeId,
        size: agg.size,
        fileCount: agg.fileCount,
        dirCount: agg.dirCount,
        mtimeMs: agg.mtimeMs || st.mtimeMs,
        folded: true,
        children: [],
      });
    } else if (st.isFile()) {
      totalSize += st.size;
      totalFiles += 1;
      children.push({
        path: full,
        name: dirent.name,
        isDir: false,
        scopeId,
        size: st.size,
        fileCount: 1,
        dirCount: 0,
        mtimeMs: st.mtimeMs,
      });
    }
  }

  children.sort((a, b) => b.size - a.size);
  return {
    path: np,
    name: path.basename(np) || np,
    isDir: true,
    scopeId,
    size: totalSize,
    fileCount: totalFiles,
    dirCount: children.filter((c) => c.isDir).length,
    mtimeMs: latestMtime,
    folded: false,
    children: children.slice(0, 160),
  };
}

// Shrinks any bloated legacy v1 snapshot on load so RAM & event loop stay light
export async function compactSnapshotIfNeeded(snap) {
  if (!snap || !Array.isArray(snap.scopes)) return { snap, compacted: false };
  if (snap.version >= 2) return { snap, compacted: false };

  let visited = 0;
  async function trimNode(node, depth, budget) {
    visited++;
    if (visited % 400 === 0) await yieldLoop();
    if (!node || !node.isDir || !Array.isArray(node.children)) return;

    if (depth >= MAX_TREE_DEPTH || budget.count >= MAX_NODES_PER_TREE) {
      node.folded = true;
      node.children = [];
      return;
    }

    const cap = capForDepth(depth);
    if (node.children.length > cap) {
      const rest = node.children.slice(cap);
      node.omittedCount = (node.omittedCount || 0) + rest.length;
      node.omittedBytes = (node.omittedBytes || 0) + rest.reduce((s, x) => s + (x.size || 0), 0);
      node.children = node.children.slice(0, cap);
    }
    budget.count += node.children.length;

    for (let i = 0; i < node.children.length; i++) {
      await trimNode(node.children[i], depth + 1, budget);
    }
  }

  for (const sc of snap.scopes) {
    for (const t of sc.trees || []) {
      await trimNode(t, 0, { count: 0 });
    }
  }
  snap.version = 2;
  return { snap, compacted: true };
}

export function findNodeInScopes(scopesResult, targetPath) {
  const tk = pathKey(targetPath);
  for (const sc of scopesResult || []) {
    for (const root of sc.trees || []) {
      const found = findInNode(root, tk);
      if (found) return { node: found, scope: sc, breadcrumb: buildBreadcrumb(root, tk) };
    }
  }
  return null;
}

function findInNode(node, tk) {
  if (!node) return null;
  const nk = fastKey(node.path);
  if (nk === tk) return node;
  if (!node.isDir || !Array.isArray(node.children)) return null;
  for (let i = 0; i < node.children.length; i++) {
    const ch = node.children[i];
    const ck = fastKey(ch.path);
    if (ck === tk) return ch;
    if (ch.isDir && fastWithinKey(ck, tk)) {
      const hit = findInNode(ch, tk);
      if (hit) return hit;
    }
  }
  return null;
}

function buildBreadcrumb(root, tk) {
  const trail = [];
  function walk(node) {
    if (!node) return false;
    trail.push({ name: node.name, path: node.path });
    const nk = fastKey(node.path);
    if (nk === tk) return true;
    if (node.isDir && Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        const ch = node.children[i];
        const ck = fastKey(ch.path);
        if (ck === tk || (ch.isDir && fastWithinKey(ck, tk))) {
          if (walk(ch)) return true;
        }
      }
    }
    trail.pop();
    return false;
  }
  walk(root);
  return trail;
}

export function removePathsFromSnapshot(snapshot, removedPathKeys) {
  if (!snapshot || !Array.isArray(snapshot.scopes) || !removedPathKeys.size) return snapshot;

  function prune(node) {
    if (!node.isDir || !Array.isArray(node.children)) return node;
    const kept = [];
    for (const ch of node.children) {
      if (removedPathKeys.has(fastKey(ch.path))) continue;
      kept.push(prune(ch));
    }
    node.children = kept;
    if (!node.folded) {
      node.size = kept.reduce((s, x) => s + (x.size || 0), 0) + (node.omittedBytes || 0);
      node.fileCount = kept.reduce((s, x) => s + (x.fileCount || 0), 0) + (node.omittedCount || 0);
    }
    return node;
  }

  for (const sc of snapshot.scopes) {
    sc.trees = (sc.trees || [])
      .filter((t) => !removedPathKeys.has(fastKey(t.path)))
      .map(prune);
    sc.totalBytes = sc.trees.reduce((s, t) => s + (t.size || 0), 0);
  }
  return snapshot;
}

export function createSnapshotStore(pluginDataDir) {
  const dir = path.join(pluginDataDir, 'snapshots');

  function fileOf(ownerKey) {
    return path.join(dir, `${hashKey(ownerKey)}.json`);
  }

  async function load(ownerKey) {
    return safeReadJson(fileOf(ownerKey), null);
  }

  async function save(ownerKey, snapshot) {
    // Compact JSON (pretty = false) avoids multi-second stringify & V8 GC stalls
    await atomicWriteJson(fileOf(ownerKey), snapshot, false);
  }

  return { load, save };
}

export function createScanTask(ownerKey) {
  const ac = new AbortController();
  return {
    id: safeId('scan'),
    kind: 'scan',
    ownerKey,
    status: 'running',
    scannedFiles: 0,
    scannedDirs: 0,
    totalBytes: 0,
    currentPath: '',
    startedAt: Date.now(),
    finishedAt: null,
    error: null,
    controller: ac,
    toPublic() {
      return {
        id: this.id,
        kind: this.kind,
        status: this.status,
        scannedFiles: this.scannedFiles,
        scannedDirs: this.scannedDirs,
        totalBytes: this.totalBytes,
        currentPath: this.currentPath,
        startedAt: this.startedAt,
        finishedAt: this.finishedAt,
        error: this.error,
      };
    },
  };
}
