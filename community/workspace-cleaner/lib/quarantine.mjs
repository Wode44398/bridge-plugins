import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  normPath,
  pathKey,
  toFsPath,
  within,
  driveOf,
  isDriveRoot,
  safeId,
  safeReadJson,
  atomicWriteJson,
  existsAnySync,
  yieldLoop,
  resolveDefaultQuarantineDir,
} from './utils.mjs';

export function validateQuarantineDir(rawDir, runtimeCtx = {}) {
  const p = normPath(rawDir);
  if (!p) throw new Error('隔离区路径不能为空');
  if (isDriveRoot(p)) throw new Error('隔离区不能直接设为磁盘根目录（例如 C:\\ 或 D:\\）');

  const forbidden = [
    { path: runtimeCtx.dataRoot, label: 'Bridge 核心数据目录' },
    { path: runtimeCtx.usersRoot, label: '普通用户空间根目录' },
    { path: runtimeCtx.systemDir, label: '多用户账号系统目录' },
    { path: runtimeCtx.backupDir, label: '服务备份目录' },
    { path: runtimeCtx.vaultPath, label: '管理员主工作空间' },
    { path: runtimeCtx.pluginDataDir, label: '插件持久化数据目录' },
    ...(runtimeCtx.workspaceRoots || []).map((w) => ({
      path: w?.path,
      label: `工作空间根目录（${w?.path || ''}）`,
    })),
  ].filter((x) => x.path);

  for (const f of forbidden) {
    if (within(f.path, p) || within(p, f.path)) {
      throw new Error(`隔离区不能与 ${f.label} 重叠或互相包含：${f.path}`);
    }
  }
  return p;
}

async function measureEntry(targetPath) {
  let bytes = 0;
  let files = 0;
  let st;
  try {
    st = await fsp.lstat(toFsPath(targetPath));
  } catch {
    return { bytes: 0, files: 0, isDir: false, exists: false };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { bytes: st.isFile() ? st.size : 0, files: 1, isDir: false, exists: true };
  }

  const stack = [targetPath];
  let ops = 0;
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(toFsPath(cur), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of entries) {
      if (++ops % 200 === 0) await yieldLoop();
      const full = path.join(cur, d.name);
      if (d.isSymbolicLink()) continue;
      let cst;
      try {
        cst = await fsp.lstat(toFsPath(full));
      } catch {
        continue;
      }
      if (cst.isSymbolicLink()) continue;
      if (cst.isDirectory()) stack.push(full);
      else if (cst.isFile()) {
        bytes += cst.size;
        files += 1;
      }
    }
  }
  return { bytes, files, isDir: true, exists: true };
}

async function copyEntrySafe(src, dst, onBytes) {
  const st = await fsp.lstat(toFsPath(src));
  if (st.isSymbolicLink()) return { copiedBytes: 0, copiedFiles: 0 };

  if (!st.isDirectory()) {
    await fsp.mkdir(toFsPath(path.dirname(dst)), { recursive: true });
    await fsp.copyFile(toFsPath(src), toFsPath(dst));
    if (onBytes) onBytes(st.size);
    return { copiedBytes: st.size, copiedFiles: 1 };
  }

  await fsp.mkdir(toFsPath(dst), { recursive: true });
  let copiedBytes = 0;
  let copiedFiles = 0;
  const entries = await fsp.readdir(toFsPath(src), { withFileTypes: true });
  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && i % 100 === 0) await yieldLoop();
    const d = entries[i];
    if (d.isSymbolicLink()) continue;
    const s = path.join(src, d.name);
    const t = path.join(dst, d.name);
    const res = await copyEntrySafe(s, t, onBytes);
    copiedBytes += res.copiedBytes;
    copiedFiles += res.copiedFiles;
  }
  return { copiedBytes, copiedFiles };
}

async function moveSafe(src, dst, onBytes) {
  await fsp.mkdir(toFsPath(path.dirname(dst)), { recursive: true });
  const sameDrive = driveOf(src) === driveOf(dst);
  if (sameDrive) {
    try {
      await fsp.rename(toFsPath(src), toFsPath(dst));
      return { mode: 'rename' };
    } catch (e) {
      if (e.code !== 'EXDEV') throw e;
    }
  }
  // Cross-drive verified copy -> remove source
  const before = await measureEntry(src);
  const copied = await copyEntrySafe(src, dst, onBytes);
  if (before.files > 0 && copied.copiedFiles < before.files) {
    // Clean partial destination before throwing so source remains intact
    await fsp.rm(toFsPath(dst), { recursive: true, force: true }).catch(() => {});
    throw new Error(`跨盘校验未通过（源 ${before.files} 个文件，复制 ${copied.copiedFiles} 个），已保留原文件`);
  }
  await fsp.rm(toFsPath(src), { recursive: true, force: true });
  return { mode: 'cross-drive-move', copiedBytes: copied.copiedBytes };
}

export function createQuarantineManager(getConfig, getRuntimeCtx) {
  function rootDir() {
    return resolveDefaultQuarantineDir(getConfig());
  }

  function retentionDays() {
    const cfg = getConfig();
    return Math.max(1, Math.min(90, Number(cfg?.quarantineDays) || 7));
  }

  function manifestPath() {
    return path.join(rootDir(), 'manifest.json');
  }

  async function loadManifest() {
    const j = await safeReadJson(manifestPath(), { version: 1, items: [] });
    return Array.isArray(j?.items) ? j.items : [];
  }

  async function saveManifest(items) {
    await atomicWriteJson(manifestPath(), { version: 1, updatedAt: Date.now(), items });
  }

  async function purgeExpired() {
    const items = await loadManifest();
    const now = Date.now();
    const kept = [];
    let purgedCount = 0;
    let purgedBytes = 0;

    for (const item of items) {
      if (item.expireAt && Number(item.expireAt) <= now) {
        try {
          if (item.itemDir && existsAnySync(item.itemDir)) {
            await fsp.rm(toFsPath(item.itemDir), { recursive: true, force: true });
          }
          purgedCount++;
          purgedBytes += Number(item.size || 0);
        } catch {
          // Keep entry if deletion temporarily failed so next pass retries
          kept.push(item);
        }
      } else {
        kept.push(item);
      }
    }

    if (purgedCount > 0) {
      await saveManifest(kept);
    }
    return { purgedCount, purgedBytes, remaining: kept };
  }

  async function listVisible(ident) {
    const { purgedCount, purgedBytes, remaining } = await purgeExpired();
    const visible = ident.isAdmin
      ? remaining
      : remaining.filter((it) => it.ownerId === ident.userId);
    visible.sort((a, b) => (b.movedAt || 0) - (a.movedAt || 0));
    const totalBytes = visible.reduce((s, it) => s + Number(it.size || 0), 0);
    return {
      quarantineDir: rootDir(),
      retentionDays: retentionDays(),
      autoPurgedCount: purgedCount,
      autoPurgedBytes: purgedBytes,
      totalBytes,
      items: visible,
    };
  }

  async function executeCleanTask(task, ident, request, helpers) {
    const { paths, permanent = false, overrideMemberLock = false, reasons = {} } = request;
    const runtimeCtx = getRuntimeCtx();
    const qRoot = validateQuarantineDir(rootDir(), runtimeCtx);
    const keepDays = retentionDays();
    const { scopes, protections } = helpers;

    const protectionList = protections.listAll();
    const scopeRootKeys = new Set();
    if (runtimeCtx.dataRoot) scopeRootKeys.add(pathKey(runtimeCtx.dataRoot));
    if (runtimeCtx.usersRoot) scopeRootKeys.add(pathKey(runtimeCtx.usersRoot));
    if (runtimeCtx.systemDir) scopeRootKeys.add(pathKey(runtimeCtx.systemDir));
    if (runtimeCtx.vaultPath) scopeRootKeys.add(pathKey(runtimeCtx.vaultPath));
    for (const w of runtimeCtx.workspaceRoots || []) scopeRootKeys.add(pathKey(w.path));
    if (!ident.isAdmin && ident.memberRoot) scopeRootKeys.add(pathKey(ident.memberRoot));

    const hardLockMap = runtimeCtx.hardLockedEntries || [];
    const manifest = await loadManifest();

    const uniquePaths = [];
    const seen = new Set();
    for (const raw of paths || []) {
      const np = normPath(raw);
      if (!np) continue;
      const k = pathKey(np);
      if (seen.has(k)) continue;
      seen.add(k);
      uniquePaths.push(np);
    }

    // Remove nested children when parent is already selected
    uniquePaths.sort((a, b) => a.length - b.length);
    const topPaths = [];
    for (const p of uniquePaths) {
      if (topPaths.some((parent) => within(parent, p))) continue;
      topPaths.push(p);
    }

    task.totalItems = topPaths.length;

    for (let i = 0; i < topPaths.length; i++) {
      const targetPath = topPaths[i];
      task.currentPath = targetPath;
      task.processedItems = i;

      try {
        // 1. Permission boundary check
        if (!ident.isAdmin) {
          if (!within(ident.memberRoot, targetPath) || pathKey(ident.memberRoot) === pathKey(targetPath)) {
            throw new Error('无权清理自己工作空间之外的路径或根目录本身');
          }
        } else {
          const inAnyScope = scopes.some((sc) => (sc.roots || []).some((r) => within(r.path, targetPath)));
          if (!inAnyScope) {
            throw new Error('路径不在已纳管的扫描域范围内，已拒绝操作');
          }
        }

        // 2. Scope root check
        if (scopeRootKeys.has(pathKey(targetPath))) {
          throw new Error('扫描域根目录不可整目录清理');
        }

        // 3. Hard lock check (never bypassable)
        for (const entry of hardLockMap) {
          if (entry.pathKey === pathKey(targetPath) || within(entry.path, targetPath) || within(targetPath, entry.path)) {
            throw new Error(`系统硬保护拒绝：${entry.reason}`);
          }
        }

        // 4. Protection check
        const prot = protections.getEffectiveProtection(targetPath, protectionList);
        if (prot?.locked) {
          if (prot.adminLocked) {
            throw new Error('该目录已被管理员锁定保护，请先解除保护后再清理');
          }
          if (prot.memberLocked && (!ident.isAdmin || !overrideMemberLock)) {
            throw new Error(`该目录已被成员保护（${prot.memberNote || '暂不清理'}），需确认覆盖或先解锁`);
          }
        }

        // 5. Measure target
        const stat = await measureEntry(targetPath);
        if (!stat.exists) {
          throw new Error('文件或目录已不存在');
        }

        if (permanent) {
          await fsp.rm(toFsPath(targetPath), { recursive: true, force: true });
          task.freedBytes += stat.bytes;
          task.succeeded.push({
            path: targetPath,
            size: stat.bytes,
            mode: 'permanent',
          });
        } else {
          const itemId = safeId('q');
          const bucket = ident.isAdmin ? 'host' : path.join('users', ident.userId);
          const itemDir = path.join(qRoot, bucket, itemId);
          const payloadPath = path.join(itemDir, 'payload');

          const moveRes = await moveSafe(targetPath, payloadPath, (chunk) => {
            task.movedBytes += chunk;
          });
          if (moveRes.mode === 'rename') {
            task.movedBytes += stat.bytes;
          }

          const now = Date.now();
          const entry = {
            id: itemId,
            name: path.basename(targetPath) || targetPath,
            originalPath: targetPath,
            originalDrive: driveOf(targetPath),
            isDir: stat.isDir,
            size: stat.bytes,
            fileCount: stat.files,
            ownerId: ident.userId,
            ownerName: ident.userName,
            ownerIsAdmin: ident.isAdmin,
            itemDir,
            payloadPath,
            reason: String(reasons[targetPath] || '').slice(0, 200),
            movedAt: now,
            expireAt: now + keepDays * 86_400_000,
            moveMode: moveRes.mode,
          };
          manifest.push(entry);
          await saveManifest(manifest);

          task.freedBytes += stat.bytes;
          task.succeeded.push({
            id: itemId,
            path: targetPath,
            size: stat.bytes,
            mode: moveRes.mode,
          });
        }
      } catch (e) {
        const code = e?.code ? ` (${e.code})` : '';
        const friendly =
          e?.code === 'EBUSY' || e?.code === 'EPERM' || e?.code === 'EACCES'
            ? `文件正被其他程序占用或权限不足${code}，已跳过`
            : `${e?.message || String(e)}`;
        task.failed.push({ path: targetPath, error: friendly });
      }
    }

    task.processedItems = topPaths.length;
    task.currentPath = '';
    task.status = 'done';
    task.finishedAt = Date.now();
    return task;
  }

  async function restoreItem(ident, { id, conflict = 'ask' }) {
    const manifest = await loadManifest();
    const idx = manifest.findIndex((it) => it.id === id);
    if (idx < 0) throw new Error('未找到对应的隔离记录');
    const item = manifest[idx];

    if (!ident.isAdmin && item.ownerId !== ident.userId) {
      throw new Error('无权还原其他用户的隔离项');
    }
    if (!item.payloadPath || !existsAnySync(item.payloadPath)) {
      manifest.splice(idx, 1);
      await saveManifest(manifest);
      throw new Error('隔离区中的原始文件已丢失，已清理失效记录');
    }

    let dest = normPath(item.originalPath);
    if (!ident.isAdmin && !within(ident.memberRoot, dest)) {
      throw new Error('目标还原路径超出当前用户工作空间范围');
    }

    if (existsAnySync(dest)) {
      if (conflict === 'ask') {
        return { conflict: true, id: item.id, originalPath: dest };
      }
      if (conflict === 'overwrite') {
        await fsp.rm(toFsPath(dest), { recursive: true, force: true });
      } else if (conflict === 'rename') {
        const dir = path.dirname(dest);
        const ext = item.isDir ? '' : path.extname(dest);
        const base = item.isDir ? path.basename(dest) : path.basename(dest, ext);
        let n = 1;
        do {
          dest = path.join(dir, `${base} (已还原${n > 1 ? ' ' + n : ''})${ext}`);
          n++;
        } while (existsAnySync(dest) && n < 1000);
      }
    }

    await moveSafe(item.payloadPath, dest);
    await fsp.rm(toFsPath(item.itemDir), { recursive: true, force: true }).catch(() => {});

    manifest.splice(idx, 1);
    await saveManifest(manifest);
    return { restored: true, id: item.id, restoredPath: dest, size: item.size };
  }

  async function purgeItems(ident, { ids = [], all = false }) {
    const manifest = await loadManifest();
    const idSet = new Set(Array.isArray(ids) ? ids : []);
    const kept = [];
    let deletedCount = 0;
    let freedBytes = 0;
    const failed = [];

    for (const item of manifest) {
      const canTouch = ident.isAdmin || item.ownerId === ident.userId;
      const shouldDelete = canTouch && (all || idSet.has(item.id));
      if (!shouldDelete) {
        kept.push(item);
        continue;
      }
      try {
        if (item.itemDir && existsAnySync(item.itemDir)) {
          await fsp.rm(toFsPath(item.itemDir), { recursive: true, force: true });
        }
        deletedCount++;
        freedBytes += Number(item.size || 0);
      } catch (e) {
        kept.push(item);
        failed.push({ id: item.id, name: item.name, error: e?.message || String(e) });
      }
    }

    await saveManifest(kept);
    return { deletedCount, freedBytes, failed };
  }

  return {
    rootDir,
    retentionDays,
    purgeExpired,
    listVisible,
    executeCleanTask,
    restoreItem,
    purgeItems,
  };
}

export function createCleanTask(ownerKey, permanent) {
  return {
    id: safeId('clean'),
    kind: 'clean',
    ownerKey,
    permanent: Boolean(permanent),
    status: 'running',
    totalItems: 0,
    processedItems: 0,
    movedBytes: 0,
    freedBytes: 0,
    currentPath: '',
    succeeded: [],
    failed: [],
    startedAt: Date.now(),
    finishedAt: null,
    error: null,
    toPublic() {
      return {
        id: this.id,
        kind: this.kind,
        permanent: this.permanent,
        status: this.status,
        totalItems: this.totalItems,
        processedItems: this.processedItems,
        movedBytes: this.movedBytes,
        freedBytes: this.freedBytes,
        currentPath: this.currentPath,
        succeeded: this.succeeded,
        failed: this.failed,
        startedAt: this.startedAt,
        finishedAt: this.finishedAt,
        error: this.error,
      };
    },
  };
}
