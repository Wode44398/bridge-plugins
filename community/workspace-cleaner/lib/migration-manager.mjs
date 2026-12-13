import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  normPath,
  pathKey,
  toFsPath,
  within,
  isDriveRoot,
  existsAnySync,
  existsDirSync,
  safeReadJson,
  safeReadJsonSync,
  atomicWriteJson,
  safeId,
  formatBytes,
  yieldLoop,
  IS_WIN,
} from './utils.mjs';
import { resolveBackupDir, validateBackupDir } from './backup-manager.mjs';
import {
  runMigrationPreflight,
  readRuntimePaths,
  detectDrivesWithSpace,
} from './migration-preflight.mjs';
import { writeMigrationBundleFiles } from './migration-script-gen.mjs';

const MIGRATION_ID_RE = /^bridge-migration-[a-zA-Z0-9_-]{4,64}$/;
const FROZEN_LOCK_STATUSES = new Set(['cutover_done', 'verified', 'committed']);
const DELETABLE_RECORD_STATUSES = new Set(['draft', 'bundle_ready', 'presynced', 'rolled_back', 'cleaned']);

export function resolveMigrationsRoot(backupDir) {
  const root = normPath(backupDir);
  if (!root) return '';
  return normPath(path.join(root, 'migrations'));
}

export function resolveSafeMigrationDir(backupDir, id) {
  const cleanId = String(id || '').trim();
  if (!MIGRATION_ID_RE.test(cleanId)) {
    throw new Error('非法的迁移记录 ID');
  }
  const root = resolveMigrationsRoot(backupDir);
  if (!root) throw new Error('未配置有效的备份目录');
  const target = normPath(path.join(root, cleanId));
  if (!within(root, target) || pathKey(root) === pathKey(target)) {
    throw new Error('迁移记录路径越界');
  }
  return target;
}

function makeMigrationId(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  const rand = crypto.randomBytes(2).toString('hex');
  return `bridge-migration-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${rand}`;
}

function extractFrozenEntries(state) {
  const raw = Array.isArray(state?.frozenDirs)
    ? state.frozenDirs
    : (Array.isArray(state?.cutover?.frozenDirs) ? state.cutover.frozenDirs : []);
  const out = [];
  for (const item of raw) {
    if (!item) continue;
    if (typeof item === 'string') {
      const p = normPath(item);
      if (p) out.push({ kind: 'unknown', source: '', target: '', frozenDir: p, cleaned: false });
    } else if (typeof item === 'object') {
      const p = normPath(item.frozenDir || item.frozen || '');
      if (p) {
        out.push({
          kind: item.kind || 'unknown',
          ...(item.pluginId ? { pluginId: item.pluginId } : {}),
          source: normPath(item.source || item.original || ''),
          target: normPath(item.target || ''),
          frozenDir: p,
          cleaned: Boolean(item.cleaned),
        });
      }
    }
  }
  return out;
}

/**
 * Lightweight synchronous reader used by lib/scopes.mjs to hard-lock frozen migrated directories.
 * Returns deduplicated absolute paths of uncleaned frozen directories in active post-cutover migrations.
 */
export function listMigrationFrozenDirsSync(backupDir) {
  const root = resolveMigrationsRoot(backupDir);
  if (!root || !existsDirSync(root)) return [];
  const seen = new Set();
  const dirs = [];
  let entries = [];
  try {
    entries = fs.readdirSync(toFsPath(root), { withFileTypes: true });
  } catch {
    return [];
  }
  for (const e of entries) {
    if (!e.isDirectory() || !MIGRATION_ID_RE.test(e.name)) continue;
    const st = safeReadJsonSync(path.join(root, e.name, 'state.json'), null);
    if (!st || !FROZEN_LOCK_STATUSES.has(st.status)) continue;
    for (const f of extractFrozenEntries(st)) {
      if (f.cleaned || !f.frozenDir) continue;
      const k = pathKey(f.frozenDir);
      if (seen.has(k)) continue;
      seen.add(k);
      dirs.push(f.frozenDir);
    }
  }
  return dirs;
}

function normalizeStateForRead(st, bundleDir) {
  if (!st || typeof st !== 'object') return null;
  const frozenDirs = extractFrozenEntries(st).map((f) => ({
    ...f,
    exists: Boolean(f.frozenDir && existsDirSync(f.frozenDir)),
  }));
  const hist = Array.isArray(st.history) ? st.history : [];
  const rawPre = st.presync || {};
  let filesTotal = Number(rawPre.filesTotal || 0);
  let bytesTotal = Number(rawPre.bytesTotal || 0);
  if (filesTotal <= 0 && (st.status === 'presynced' || rawPre.status === 'done' || rawPre.lastRunAt)) {
    let maxHistFiles = 0;
    let maxHistBytes = 0;
    for (const h of hist) {
      if (h && h.event === 'presync_done') {
        const hf = Number(h.filesTotal || h.filesCopied || 0);
        const hb = Number(h.bytesTotal || h.bytesCopied || 0);
        if (hf > maxHistFiles) maxHistFiles = hf;
        if (hb > maxHistBytes) maxHistBytes = hb;
      }
    }
    const estFiles =
      (st.users?.enabled ? Number(st.users.estimatedFiles || 0) : 0) +
      (st.plugins?.enabled ? Number(st.plugins.estimatedFiles || 0) : 0) +
      (st.admin?.enabled ? Number(st.admin.estimatedFiles || 0) : 0);
    const estBytes =
      (st.users?.enabled ? Number(st.users.estimatedBytes || 0) : 0) +
      (st.plugins?.enabled ? Number(st.plugins.estimatedBytes || 0) : 0) +
      (st.admin?.enabled ? Number(st.admin.estimatedBytes || 0) : 0);
    filesTotal = maxHistFiles > 0 ? maxHistFiles : estFiles;
    bytesTotal = maxHistBytes > 0 ? maxHistBytes : estBytes;
  }
  const filesCopied = Number(rawPre.filesCopied || 0);
  const bytesCopied = Number(rawPre.bytesCopied || 0);
  const upToDate = typeof rawPre.upToDate === 'boolean'
    ? rawPre.upToDate
    : (st.status === 'presynced' && filesCopied === 0 && filesTotal > 0);
  return {
    schemaVersion: 1,
    id: st.id || path.basename(bundleDir),
    status: st.status || 'bundle_ready',
    createdAt: Number(st.createdAt || 0),
    updatedAt: Number(st.updatedAt || st.createdAt || 0),
    note: String(st.note || ''),
    bundleDir: normPath(st.bundleDir || bundleDir),
    options: st.options || {},
    users: st.users || { enabled: false },
    plugins: st.plugins || { enabled: false, moves: [] },
    admin: st.admin || { enabled: false },
    presync: {
      status: rawPre.status || 'none',
      lastRunAt: rawPre.lastRunAt || null,
      filesCopied,
      bytesCopied,
      filesTotal,
      bytesTotal,
      filesSkipped: Number(rawPre.filesSkipped || 0),
      bytesSkipped: Number(rawPre.bytesSkipped || 0),
      upToDate,
      runCount: Number(rawPre.runCount || (rawPre.lastRunAt ? 1 : 0)),
      durationMs: Number(rawPre.durationMs || 0),
      error: rawPre.error || null,
    },
    cutover: st.cutover || {
      appliedAt: null,
      rolledBackAt: null,
      verifiedAt: null,
      committedAt: null,
      cleanedAt: null,
      freedBytes: 0,
      summary: null,
      rewrites: null,
    },
    frozenDirs,
    history: hist,
    hasPendingCleanup: frozenDirs.some((f) => !f.cleaned && f.exists),
  };
}

export async function listMigrations(backupDir) {
  const root = resolveMigrationsRoot(backupDir);
  if (!root || !existsDirSync(root)) return [];
  let entries = [];
  try {
    entries = await fsp.readdir(toFsPath(root), { withFileTypes: true });
  } catch {
    return [];
  }
  const items = [];
  for (const e of entries) {
    if (!e.isDirectory() || !MIGRATION_ID_RE.test(e.name)) continue;
    const bundleDir = normPath(path.join(root, e.name));
    const st = await safeReadJson(path.join(bundleDir, 'state.json'), null);
    if (!st) continue;
    const norm = normalizeStateForRead(st, bundleDir);
    if (norm) items.push(norm);
  }
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return items;
}

export function getPendingMigrationVerifySync(backupDir) {
  const root = resolveMigrationsRoot(backupDir);
  if (!root || !existsDirSync(root)) return null;
  let entries = [];
  try {
    entries = fs.readdirSync(toFsPath(root), { withFileTypes: true });
  } catch {
    return null;
  }
  let latest = null;
  for (const e of entries) {
    if (!e.isDirectory() || !MIGRATION_ID_RE.test(e.name)) continue;
    const bundleDir = normPath(path.join(root, e.name));
    const st = safeReadJsonSync(path.join(bundleDir, 'state.json'), null);
    if (!st || st.status !== 'cutover_done') continue;
    if (!latest || (Number(st.updatedAt || st.createdAt || 0) > Number(latest.updatedAt || latest.createdAt || 0))) {
      latest = normalizeStateForRead(st, bundleDir);
    }
  }
  return latest;
}

export async function getPendingMigrationVerify(backupDir) {
  const list = await listMigrations(backupDir);
  return list.find((m) => m.status === 'cutover_done') || null;
}

export async function getMigrationOverview(runtimeCtx, cfg = {}, tasks = null) {
  const cur = readRuntimePaths(runtimeCtx, cfg);
  const backupDir = resolveBackupDir(cfg);
  const migrationsRoot = resolveMigrationsRoot(backupDir);
  const [drives, migrations] = await Promise.all([
    detectDrivesWithSpace(),
    listMigrations(backupDir),
  ]);
  const pendingVerify = migrations.find((m) => m.status === 'cutover_done') || null;
  let activeTask = null;
  if (tasks && typeof tasks.values === 'function') {
    const running = [...tasks.values()].find(
      (t) => (t.kind === 'migration-presync' || t.kind === 'migration-cleanup') && t.status === 'running'
    );
    if (running) activeTask = typeof running.toPublic === 'function' ? running.toPublic() : running;
  }

  return {
    current: {
      usersRoot: cur.usersRoot,
      systemDir: cur.systemDir,
      systemDirIsInsideUsersRoot: cur.systemDirIsInsideUsersRoot,
      vaultPath: cur.vaultPath,
      bridgePort: cur.port,
      backupDir,
      migrationsRoot,
      localPlugins: cur.localPlugins.map((p) => ({
        id: p.id,
        name: p.name,
        path: p.path,
        insideAdminVault: p.insideAdminVault,
        exists: p.exists,
      })),
      drives,
    },
    migrations,
    pendingVerify,
    activeTask,
  };
}

function buildLockedPlanJson({ id, createdAt, note, preflight }) {
  const { options, current, newSystemDir } = preflight.plan;
  const uSpace = preflight.spaces.users;
  const pSpace = preflight.spaces.plugins;
  const aSpace = preflight.spaces.admin;

  const moves = (pSpace.moves || []).map((pm) => ({
    id: pm.id,
    name: pm.name,
    src: pm.src,
    dst: pm.dst,
    exists: Boolean(pm.exists),
    insideAdminVault: Boolean(pm.insideAdminVault),
    alreadyAtTarget: Boolean(pm.alreadyAtTarget),
    estimatedFiles: Number(pm.estimatedFiles || 0),
    estimatedBytes: Number(pm.estimatedBytes || 0),
  }));

  return {
    schemaVersion: 1,
    id,
    createdAt,
    note: String(note || '').trim().slice(0, 160),
    bridgePort: current.port,
    paths: {
      dataRoot: current.dataRoot,
      configDir: current.configDir,
      programRoot: current.programRoot,
      homeDir: current.homeDir,
      pluginDataDir: current.pluginDataDir,
      quarantineDir: current.quarantineDir,
      backupDir: current.backupDir,
    },
    options: {
      migrateUsers: Boolean(options.migrateUsers),
      usersTarget: options.usersTarget || '',
      keepSystemDirLocal: Boolean(options.keepSystemDirLocal),
      excludeUsersRootNodeModules: Boolean(options.excludeUsersRootNodeModules),
      migratePlugins: Boolean(options.migratePlugins),
      pluginsTarget: options.pluginsTarget || '',
      selectedPlugins: Array.isArray(options.selectedPlugins) ? options.selectedPlugins : null,
      migrateAdmin: Boolean(options.migrateAdmin),
      adminTarget: options.adminTarget || '',
    },
    users: {
      enabled: Boolean(options.migrateUsers),
      source: uSpace.source || '',
      target: uSpace.target || '',
      keepSystemDirLocal: Boolean(options.keepSystemDirLocal),
      oldSystemDir: uSpace.oldSystemDir || current.systemDir || '',
      newSystemDir: newSystemDir || '',
      oldSystemInOldUsers: Boolean(uSpace.oldSystemInOldUsers),
      excludeUsersRootNodeModules: Boolean(options.excludeUsersRootNodeModules),
      estimatedFiles: Number(uSpace.stats?.totalFiles || 0),
      estimatedBytes: Number(uSpace.stats?.totalBytes || 0),
    },
    plugins: {
      enabled: Boolean(options.migratePlugins),
      target: pSpace.target || '',
      estimatedFiles: Number(pSpace.stats?.totalFiles || 0),
      estimatedBytes: Number(pSpace.stats?.totalBytes || 0),
      moves: options.migratePlugins ? moves : [],
    },
    admin: {
      enabled: Boolean(options.migrateAdmin),
      source: aSpace.source || '',
      target: aSpace.target || '',
      excludedSubdirs: Array.isArray(aSpace.excludedSubdirs) ? aSpace.excludedSubdirs : [],
      estimatedFiles: Number(aSpace.stats?.totalFiles || 0),
      estimatedBytes: Number(aSpace.stats?.totalBytes || 0),
    },
  };
}

const PRE_CUTOVER_REUSE_STATUSES = new Set(['draft', 'bundle_ready', 'presynced']);

function selectedPluginsSig(sel) {
  if (!Array.isArray(sel)) return '*';
  return [...new Set(sel.map((p) => pathKey(p)).filter(Boolean))].sort().join('|');
}

function isSameMigrationOptions(a = {}, b = {}) {
  if (Boolean(a.migrateUsers) !== Boolean(b.migrateUsers)) return false;
  if (a.migrateUsers) {
    if (pathKey(a.usersTarget) !== pathKey(b.usersTarget)) return false;
    if (Boolean(a.keepSystemDirLocal) !== Boolean(b.keepSystemDirLocal)) return false;
    if (Boolean(a.excludeUsersRootNodeModules) !== Boolean(b.excludeUsersRootNodeModules)) return false;
  }
  if (Boolean(a.migratePlugins) !== Boolean(b.migratePlugins)) return false;
  if (a.migratePlugins) {
    if (pathKey(a.pluginsTarget) !== pathKey(b.pluginsTarget)) return false;
    if (selectedPluginsSig(a.selectedPlugins) !== selectedPluginsSig(b.selectedPlugins)) return false;
  }
  if (Boolean(a.migrateAdmin) !== Boolean(b.migrateAdmin)) return false;
  if (a.migrateAdmin) {
    if (pathKey(a.adminTarget) !== pathKey(b.adminTarget)) return false;
  }
  return true;
}

export async function createOrUpdateMigrationBundle({ migrationId, plan: rawPlan, note } = {}, runtimeCtx, cfg = {}) {
  const backupDir = validateBackupDir(resolveBackupDir(cfg), runtimeCtx);
  let effectivePlan = rawPlan;
  const cleanId = String(migrationId || '').trim();
  if (!effectivePlan && cleanId) {
    const existingDir = resolveSafeMigrationDir(backupDir, cleanId);
    const existingSt = await safeReadJson(path.join(existingDir, 'state.json'), null);
    if (existingSt?.options) effectivePlan = existingSt.options;
  }
  const preflight = await runMigrationPreflight(effectivePlan, runtimeCtx, cfg);
  if (!preflight.ok) {
    const msg = preflight.blockers.map((b) => b.message).join('；');
    const err = new Error(`预检未通过，无法生成迁移包：${msg}`);
    err.preflight = preflight;
    throw err;
  }

  const now = Date.now();
  let id = cleanId;
  let bundleDir = '';
  let existingState = null;
  let reusedBundle = false;

  if (id) {
    bundleDir = resolveSafeMigrationDir(backupDir, id);
    existingState = await safeReadJson(path.join(bundleDir, 'state.json'), null);
    if (existingState && ['cutover_done', 'verified', 'committed', 'cleaned'].includes(existingState.status)) {
      throw new Error(`迁移任务 ${id} 已处于「${existingState.status}」状态，不可覆盖其迁移包，请新建一条迁移任务。`);
    }
  } else {
    // Deduplicate: reuse most recent pre-cutover bundle sharing the exact same active targets/options
    const existingList = await listMigrations(backupDir);
    const match = existingList.find(
      (m) => PRE_CUTOVER_REUSE_STATUSES.has(m.status) && isSameMigrationOptions(m.options, preflight.plan.options)
    );
    if (match) {
      id = match.id;
      bundleDir = resolveSafeMigrationDir(backupDir, id);
      existingState = await safeReadJson(path.join(bundleDir, 'state.json'), null);
      reusedBundle = true;
    } else {
      id = makeMigrationId(now);
      bundleDir = resolveSafeMigrationDir(backupDir, id);
      while (existsAnySync(bundleDir)) {
        id = makeMigrationId(Date.now());
        bundleDir = resolveSafeMigrationDir(backupDir, id);
      }
    }
  }

  await fsp.mkdir(toFsPath(bundleDir), { recursive: true });
  const createdAt = existingState?.createdAt || now;
  const finalNote = note !== undefined ? String(note || '').trim().slice(0, 160) : String(existingState?.note || '');
  const lockedPlan = buildLockedPlanJson({ id, createdAt, note: finalNote, preflight });

  await atomicWriteJson(path.join(bundleDir, 'plan.json'), lockedPlan, true);

  const prevStatus = existingState?.status || 'bundle_ready';
  const nextStatus = prevStatus === 'presynced' ? 'presynced' : 'bundle_ready';
  const nextState = {
    schemaVersion: 1,
    id,
    status: nextStatus,
    createdAt,
    updatedAt: now,
    note: finalNote,
    bundleDir,
    options: lockedPlan.options,
    users: lockedPlan.users,
    plugins: lockedPlan.plugins,
    admin: lockedPlan.admin,
    presync: existingState?.presync || {
      status: 'none',
      lastRunAt: null,
      filesCopied: 0,
      bytesCopied: 0,
      durationMs: 0,
      error: null,
    },
    cutover: existingState?.cutover || {
      appliedAt: null,
      rolledBackAt: null,
      verifiedAt: null,
      committedAt: null,
      cleanedAt: null,
      freedBytes: 0,
      summary: null,
      rewrites: null,
    },
    frozenDirs: Array.isArray(existingState?.frozenDirs) ? existingState.frozenDirs : [],
    history: [
      ...(Array.isArray(existingState?.history) ? existingState.history : []),
      { at: now, event: existingState ? 'bundle_refreshed' : 'bundle_created', status: nextStatus },
    ].slice(-40),
  };

  await atomicWriteJson(path.join(bundleDir, 'state.json'), nextState, true);

  const genRes = await writeMigrationBundleFiles(bundleDir, lockedPlan);
  const files = Array.isArray(genRes?.files)
    ? genRes.files
    : ['migrate-spaces.mjs', '一键执行切换.bat', '一键回滚迁移.bat', 'README-空间迁移说明.txt'];

  return {
    migration: normalizeStateForRead(nextState, bundleDir),
    plan: lockedPlan,
    preflight,
    bundleDir,
    files,
    reusedBundle,
  };
}

function createMigrationTask(ownerKey, kind, stage) {
  const controller = new AbortController();
  return {
    id: safeId(kind === 'migration-cleanup' ? 'mig-clean' : 'mig-sync'),
    kind,
    ownerKey,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    stage: stage || '准备中...',
    processedFiles: 0,
    totalFiles: 0,
    writtenBytes: 0,
    currentPath: '',
    result: null,
    error: null,
    controller,
    toPublic() {
      return {
        id: this.id,
        kind: this.kind,
        status: this.status,
        startedAt: this.startedAt,
        finishedAt: this.finishedAt,
        stage: this.stage,
        processedFiles: this.processedFiles,
        totalFiles: this.totalFiles,
        writtenBytes: this.writtenBytes,
        currentPath: this.currentPath,
        result: this.result,
        error: this.error,
      };
    },
  };
}

function parseRobocopyStats(output) {
  let filesTotal = 0;
  let filesCopied = 0;
  let filesSkipped = 0;
  let bytesTotal = 0;
  let bytesCopied = 0;
  let bytesSkipped = 0;
  // Supports both English ("Files :" / "Bytes :") and Chinese Windows ("文件 :" / "字节 :") with /BYTES
  // Columns: Total   Copied   Skipped   Mismatch   FAILED   Extras
  const filesMatch = /^\s*(?:Files|文件)\s*:\s*(\d+)\s+(\d+)(?:\s+(\d+))?/im.exec(output);
  if (filesMatch) {
    filesTotal = Number(filesMatch[1]) || 0;
    filesCopied = Number(filesMatch[2]) || 0;
    filesSkipped = filesMatch[3] !== undefined ? (Number(filesMatch[3]) || 0) : Math.max(0, filesTotal - filesCopied);
  }
  const bytesMatch = /^\s*(?:Bytes|字节)\s*:\s*(\d+)\s+(\d+)(?:\s+(\d+))?/im.exec(output);
  if (bytesMatch) {
    bytesTotal = Number(bytesMatch[1]) || 0;
    bytesCopied = Number(bytesMatch[2]) || 0;
    bytesSkipped = bytesMatch[3] !== undefined ? (Number(bytesMatch[3]) || 0) : Math.max(0, bytesTotal - bytesCopied);
  }
  return { filesTotal, filesCopied, filesSkipped, bytesTotal, bytesCopied, bytesSkipped };
}

function runRobocopyPresync({ src, dst, excludeDirs = [], excludeFiles = [], signal }) {
  return new Promise((resolve, reject) => {
    if (!IS_WIN) {
      return reject(new Error('当前仅支持 Windows 平台调用 robocopy.exe 执行跨盘预同步'));
    }
    const args = [
      normPath(src),
      normPath(dst),
      '/E',
      '/COPY:DAT',
      '/DCOPY:DAT',
      '/SL',
      '/R:2',
      '/W:3',
      '/MT:16',
      '/BYTES',
      '/NFL',
      '/NDL',
      '/NP',
      '/NJH',
    ];
    if (excludeDirs.length > 0) {
      args.push('/XD', ...excludeDirs);
    }
    if (excludeFiles.length > 0) {
      args.push('/XF', ...excludeFiles);
    }

    const child = spawn('robocopy.exe', args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    const appendCap = (cur, chunk) => {
      const next = cur + chunk.toString('utf8');
      return next.length > 32768 ? next.slice(-32768) : next;
    };
    child.stdout.on('data', (d) => { stdout = appendCap(stdout, d); });
    child.stderr.on('data', (d) => { stderr = appendCap(stderr, d); });

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try { child.kill(); } catch {}
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (aborted) {
        return reject(Object.assign(new Error('预同步已取消'), { aborted: true }));
      }
      const exitCode = Number(code ?? 16);
      const stats = parseRobocopyStats(stdout);
      if (exitCode <= 7) {
        resolve({ exitCode, ...stats, stdout });
      } else {
        const tail = (stderr || stdout).trim().split(/\r?\n/).slice(-6).join(' | ');
        reject(new Error(`robocopy 同步失败（退出码 ${exitCode}）：${tail || '请检查目标盘权限或文件占用'}。提示：若有文件正被 Bridge/浏览器占用，不影响直接执行离线冷切换脚本`));
      }
    });
  });
}

export async function startPresyncTask(
  ownerKey,
  { migrationId, plan: rawPlan, note } = {},
  runtimeCtx,
  cfg = {},
  tasks,
  hooks = {}
) {
  if (tasks) {
    const runningPresync = [...tasks.values()].find(
      (t) => t.kind === 'migration-presync' && t.status === 'running'
    );
    if (runningPresync) {
      return { task: runningPresync.toPublic(), reused: true };
    }
    const runningCleanup = [...tasks.values()].find(
      (t) => t.kind === 'migration-cleanup' && t.status === 'running'
    );
    if (runningCleanup) {
      throw new Error('当前正在执行旧目录释放任务，请等待清理完成后再启动在线热预同步。');
    }
  }

  // First ensure preflight passes & bundle exists/refreshed
  const bundleRes = await createOrUpdateMigrationBundle(
    { migrationId, plan: rawPlan, note },
    runtimeCtx,
    cfg
  );
  const { plan: lockedPlan, bundleDir, migration, reusedBundle } = bundleRes;

  const task = createMigrationTask(ownerKey, 'migration-presync', '正在准备在线非破坏热预同步...');
  const estimatedTotal =
    (lockedPlan.users.enabled ? lockedPlan.users.estimatedFiles : 0) +
    (lockedPlan.plugins.enabled ? lockedPlan.plugins.estimatedFiles : 0) +
    (lockedPlan.admin.enabled ? lockedPlan.admin.estimatedFiles : 0);
  task.totalFiles = estimatedTotal;

  if (tasks) tasks.set(task.id, task);

  const onDone = hooks?.onDone || hooks?.onComplete;
  const onError = hooks?.onError;

  // Build ordered copy jobs with STRICT full-path /XD & /XF filters
  const jobs = [];
  if (lockedPlan.users.enabled) {
    const xd = ['INetCache', 'Content.IE5'];
    const xf = [];
    if (lockedPlan.users.keepSystemDirLocal && lockedPlan.users.oldSystemInOldUsers && lockedPlan.users.oldSystemDir) {
      xd.push(normPath(lockedPlan.users.oldSystemDir));
    }
    if (lockedPlan.users.excludeUsersRootNodeModules) {
      // FULL ABSOLUTE PATHS ONLY so member subprojects' node_modules/package.json are NEVER skipped!
      xd.push(normPath(path.join(lockedPlan.users.source, 'node_modules')));
      xf.push(
        normPath(path.join(lockedPlan.users.source, 'package.json')),
        normPath(path.join(lockedPlan.users.source, 'package-lock.json'))
      );
    }
    jobs.push({
      label: '普通用户空间',
      src: lockedPlan.users.source,
      dst: lockedPlan.users.target,
      excludeDirs: xd,
      excludeFiles: xf,
      estimatedFiles: lockedPlan.users.estimatedFiles,
    });
    if (
      !lockedPlan.users.keepSystemDirLocal &&
      !lockedPlan.users.oldSystemInOldUsers &&
      lockedPlan.users.oldSystemDir &&
      lockedPlan.users.newSystemDir &&
      pathKey(lockedPlan.users.oldSystemDir) !== pathKey(lockedPlan.users.newSystemDir) &&
      existsDirSync(lockedPlan.users.oldSystemDir)
    ) {
      jobs.push({
        label: '独立账号系统库 (_system 1B 归位)',
        src: lockedPlan.users.oldSystemDir,
        dst: lockedPlan.users.newSystemDir,
        excludeDirs: ['INetCache', 'Content.IE5'],
        excludeFiles: [],
        estimatedFiles: 0,
      });
    }
  }

  if (lockedPlan.plugins.enabled) {
    for (const pm of lockedPlan.plugins.moves || []) {
      if (pm.exists === false || pm.alreadyAtTarget || !existsDirSync(pm.src)) continue;
      jobs.push({
        label: `本地插件：${pm.name}`,
        src: pm.src,
        dst: pm.dst,
        excludeDirs: ['INetCache', 'Content.IE5'],
        excludeFiles: [],
        estimatedFiles: pm.estimatedFiles,
      });
    }
  }

  if (lockedPlan.admin.enabled) {
    const xd = [
      'INetCache',
      'Content.IE5',
      ...(lockedPlan.admin.excludedSubdirs || []).map((p) => normPath(p)),
    ];
    jobs.push({
      label: '管理员主空间',
      src: lockedPlan.admin.source,
      dst: lockedPlan.admin.target,
      excludeDirs: xd,
      excludeFiles: [],
      estimatedFiles: lockedPlan.admin.estimatedFiles,
    });
  }

  (async () => {
    const startedAt = Date.now();
    const stateFile = path.join(bundleDir, 'state.json');
    try {
      const st0 = await safeReadJson(stateFile, null);
      if (st0 && !['cutover_done', 'verified', 'committed', 'cleaned'].includes(st0.status)) {
        st0.status = 'presyncing';
        st0.updatedAt = Date.now();
        st0.presync = { ...(st0.presync || {}), status: 'running', error: null };
        await atomicWriteJson(stateFile, st0, true);
      }

      let totalAlignedFiles = 0;
      let totalCopiedFiles = 0;
      let totalSkippedFiles = 0;
      let totalAlignedBytes = 0;
      let totalCopiedBytes = 0;
      let totalSkippedBytes = 0;

      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        if (task.controller.signal.aborted) {
          throw Object.assign(new Error('预同步已取消'), { aborted: true });
        }
        task.stage = `正在在线热预同步 (${i + 1}/${jobs.length})：${job.label}...`;
        task.currentPath = `${job.src} → ${job.dst}`;
        await fsp.mkdir(toFsPath(job.dst), { recursive: true });
        await yieldLoop();

        const res = await runRobocopyPresync({
          src: job.src,
          dst: job.dst,
          excludeDirs: job.excludeDirs,
          excludeFiles: job.excludeFiles,
          signal: task.controller.signal,
        });

        totalAlignedFiles += res.filesTotal || (res.filesCopied + res.filesSkipped);
        totalCopiedFiles += res.filesCopied;
        totalSkippedFiles += res.filesSkipped;
        totalAlignedBytes += res.bytesTotal || (res.bytesCopied + res.bytesSkipped);
        totalCopiedBytes += res.bytesCopied;
        totalSkippedBytes += res.bytesSkipped;
        task.processedFiles = totalCopiedFiles;
        task.writtenBytes = totalCopiedBytes;
      }

      const finishedAt = Date.now();
      const durationMs = finishedAt - startedAt;
      const stFinal = await safeReadJson(stateFile, null);
      const prevMaxFiles = Number(stFinal?.presync?.filesTotal || stFinal?.presync?.filesCopied || 0);
      const prevMaxBytes = Number(stFinal?.presync?.bytesTotal || stFinal?.presync?.bytesCopied || 0);
      const alignedFiles = totalAlignedFiles > 0 ? totalAlignedFiles : Math.max(totalCopiedFiles + totalSkippedFiles, prevMaxFiles);
      const alignedBytes = totalAlignedBytes > 0 ? totalAlignedBytes : Math.max(totalCopiedBytes + totalSkippedBytes, prevMaxBytes);
      const upToDate = totalCopiedFiles === 0 && alignedFiles > 0;
      const runCount = Number(stFinal?.presync?.runCount || (stFinal?.presync?.lastRunAt ? 1 : 0)) + 1;
      const targetSummaries = [];
      if (lockedPlan.users.enabled) targetSummaries.push(`普通用户空间 → ${lockedPlan.users.target}`);
      if (lockedPlan.plugins.enabled) {
        const activePluginCount = (lockedPlan.plugins.moves || []).filter(
          (m) => m.exists !== false && !m.alreadyAtTarget
        ).length;
        targetSummaries.push(`本地插件（已选 ${activePluginCount} 个） → ${lockedPlan.plugins.target}`);
      }
      if (lockedPlan.admin.enabled) targetSummaries.push(`管理员主空间 → ${lockedPlan.admin.target}`);

      const summaryText = upToDate
        ? `目标目录已与源目录完全一致（共 ${alignedFiles.toLocaleString()} 文件 · ${formatBytes(alignedBytes)}，本次增量 0）`
        : `本次同步 ${totalCopiedFiles.toLocaleString()} 文件（${formatBytes(totalCopiedBytes)}），目标已对齐 ${alignedFiles.toLocaleString()} 文件（${formatBytes(alignedBytes)}）`;

      if (stFinal) {
        if (!['cutover_done', 'verified', 'committed', 'cleaned'].includes(stFinal.status)) {
          stFinal.status = 'presynced';
        }
        stFinal.updatedAt = finishedAt;
        stFinal.presync = {
          status: 'done',
          lastRunAt: finishedAt,
          filesCopied: totalCopiedFiles,
          bytesCopied: totalCopiedBytes,
          filesTotal: alignedFiles,
          bytesTotal: alignedBytes,
          filesSkipped: totalSkippedFiles,
          bytesSkipped: totalSkippedBytes,
          upToDate,
          runCount,
          durationMs,
          error: null,
        };
        stFinal.history = [
          ...(Array.isArray(stFinal.history) ? stFinal.history : []),
          {
            at: finishedAt,
            event: 'presync_done',
            filesCopied: totalCopiedFiles,
            bytesCopied: totalCopiedBytes,
            filesTotal: alignedFiles,
            bytesTotal: alignedBytes,
            upToDate,
          },
        ].slice(-40);
        await atomicWriteJson(stateFile, stFinal, true);
      }

      task.status = 'done';
      task.stage = upToDate ? '目标数据已一致（无需重复拷贝）' : '在线热预同步完成';
      task.finishedAt = finishedAt;
      task.result = {
        id: lockedPlan.id,
        bundleDir,
        filesCopied: totalCopiedFiles,
        bytesCopied: totalCopiedBytes,
        filesTotal: alignedFiles,
        bytesTotal: alignedBytes,
        filesSkipped: totalSkippedFiles,
        bytesSkipped: totalSkippedBytes,
        upToDate,
        runCount,
        targetSummaries,
        durationMs,
        summaryText,
      };
      if (typeof onDone === 'function') onDone(task.result);
    } catch (e) {
      const finishedAt = Date.now();
      const isAborted = Boolean(e?.aborted || task.controller.signal.aborted);
      task.status = isAborted ? 'cancelled' : 'error';
      task.error = isAborted ? '用户已取消预同步' : (e?.message || String(e));
      task.stage = isAborted ? '已取消' : '预同步失败';
      task.finishedAt = finishedAt;

      try {
        const stErr = await safeReadJson(stateFile, null);
        if (stErr && !['cutover_done', 'verified', 'committed', 'cleaned'].includes(stErr.status)) {
          stErr.status = stErr.presync?.lastRunAt ? 'presynced' : 'bundle_ready';
          stErr.updatedAt = finishedAt;
          stErr.presync = {
            ...(stErr.presync || {}),
            status: isAborted ? 'cancelled' : 'error',
            error: task.error,
          };
          await atomicWriteJson(stateFile, stErr, true);
        }
      } catch {}

      if (!isAborted && typeof onError === 'function') onError(e);
    }
  })();

  return {
    task: task.toPublic(),
    migration,
    reused: false,
    reusedBundle: Boolean(reusedBundle),
  };
}

async function probeDirReadWrite(dirPath) {
  const np = normPath(dirPath);
  if (!np || !existsDirSync(np)) {
    return { ok: false, detail: `目录不存在：${np}` };
  }
  const probeFile = path.join(np, `.bridge-mig-verify-${process.pid}-${Date.now()}.tmp`);
  try {
    await fsp.readdir(toFsPath(np));
    await fsp.writeFile(toFsPath(probeFile), 'ok', 'utf8');
    await fsp.unlink(toFsPath(probeFile));
    return { ok: true, detail: `读写正常：${np}` };
  } catch (e) {
    try { await fsp.unlink(toFsPath(probeFile)); } catch {}
    return { ok: false, detail: `目录读写验证失败（${np}）：${e?.message || e}` };
  }
}

export async function verifyMigrationAfterRestart(id, runtimeCtx, cfg = {}) {
  const backupDir = resolveBackupDir(cfg);
  const bundleDir = resolveSafeMigrationDir(backupDir, id);
  const plan = await safeReadJson(path.join(bundleDir, 'plan.json'), null);
  const state = await safeReadJson(path.join(bundleDir, 'state.json'), null);
  if (!plan || !state) {
    throw new Error(`未找到迁移记录 ${id} 的 plan.json 或 state.json`);
  }

  const cur = readRuntimePaths(runtimeCtx, cfg);
  const checks = [];
  const addCheck = (key, title, ok, detail, severity = 'error') => {
    checks.push({ key, title, ok: Boolean(ok), detail, severity });
  };

  // 1. Core Bridge config JSON health
  const coreJsonFiles = [
    'config.json',
    'plugins.json',
    'claude-projects.json',
    'agy-projects.json',
    'codex-projects.json',
    'collab-spaces.json',
  ];
  const brokenJson = [];
  for (const fname of coreJsonFiles) {
    const fp = path.join(cur.dataRoot, fname);
    if (!existsAnySync(fp)) continue;
    const parsed = safeReadJsonSync(fp, '__PARSE_FAIL__');
    if (parsed === '__PARSE_FAIL__') brokenJson.push(fname);
  }
  addCheck(
    'core-json-parse',
    'Bridge 核心配置文件解析检查',
    brokenJson.length === 0,
    brokenJson.length === 0 ? '全部核心 JSON 配置文件语法正常' : `以下文件解析失败：${brokenJson.join('、')}`
  );

  const bridgeConfig = safeReadJsonSync(path.join(cur.dataRoot, 'config.json'), {});
  const pluginsJson = safeReadJsonSync(path.join(cur.dataRoot, 'plugins.json'), {});
  const activePluginKeys = new Set(
    Array.isArray(pluginsJson?.local) ? pluginsJson.local.map((p) => pathKey(p)) : []
  );

  // 2. Users space checks
  if (plan.users?.enabled) {
    const cfgUsersRoot = normPath(bridgeConfig?.usersRoot || '');
    addCheck(
      'users-config-root',
      'config.json.usersRoot 生效核对',
      pathKey(cfgUsersRoot) === pathKey(plan.users.target),
      `当前 config.json.usersRoot = ${cfgUsersRoot || '（未设置）'}，期望 ${plan.users.target}`
    );

    const expectedSysDir = normPath(plan.users.newSystemDir || path.join(plan.users.target, '_system'));
    const cfgSysDir = normPath(bridgeConfig?.systemDir || '');
    const sysConfigOk = plan.users.keepSystemDirLocal
      ? pathKey(cfgSysDir) === pathKey(expectedSysDir)
      : (!cfgSysDir || pathKey(cfgSysDir) === pathKey(expectedSysDir));
    addCheck(
      'users-system-dir-config',
      plan.users.keepSystemDirLocal ? '1A 账号系统库 (systemDir) 独立配置核对' : '1B 账号系统库随迁配置核对',
      sysConfigOk,
      `当前 systemDir = ${cfgSysDir || '（默认跟随 usersRoot/_system）'}，期望 ${expectedSysDir}`
    );

    const sysUsersFile = path.join(expectedSysDir, 'users.json');
    const sysUsersParsed = existsAnySync(sysUsersFile) ? safeReadJsonSync(sysUsersFile, null) : null;
    addCheck(
      'users-system-db',
      '_system/users.json 账号库完整性检查',
      Boolean(sysUsersParsed),
      sysUsersParsed ? `账号库读取正常：${sysUsersFile}` : `未找到或无法解析：${sysUsersFile}`
    );

    const rw = await probeDirReadWrite(plan.users.target);
    addCheck('users-target-rw', '新普通用户空间读写探测', rw.ok, rw.detail);
  }

  // 3. Local plugins checks
  const knownMissingPluginKeys = new Set(
    (plan.plugins?.moves || []).filter((m) => m.exists === false && m.src).map((m) => pathKey(m.src))
  );
  const unreadablePlugins = [];
  const knownMissingPlugins = [];
  if (Array.isArray(pluginsJson?.local)) {
    for (const lp of pluginsJson.local) {
      if (!existsDirSync(lp)) {
        if (knownMissingPluginKeys.has(pathKey(lp))) knownMissingPlugins.push(lp);
        else unreadablePlugins.push(lp);
      }
    }
  }
  const pluginsReadableOk = unreadablePlugins.length === 0;
  addCheck(
    'plugins-all-readable',
    '全部已登记本地插件目录可读性检查',
    pluginsReadableOk && knownMissingPlugins.length === 0,
    unreadablePlugins.length > 0
      ? `以下插件路径不存在：${unreadablePlugins.join('；')}`
      : knownMissingPlugins.length > 0
        ? `已迁移插件全部可读；另有 ${knownMissingPlugins.length} 个迁移前本就缺失的旧登记项已跳过：${knownMissingPlugins.join('；')}`
        : `全部 ${Array.isArray(pluginsJson?.local) ? pluginsJson.local.length : 0} 个本地插件目录均存在且可读`,
    unreadablePlugins.length > 0 ? 'error' : (knownMissingPlugins.length > 0 ? 'warn' : 'info')
  );

  if (plan.plugins?.enabled) {
    const missingInRegistry = [];
    const activeMoves = (plan.plugins.moves || []).filter((pm) => pm.exists !== false);
    for (const pm of activeMoves) {
      if (!pm.dst) continue;
      if (!activePluginKeys.has(pathKey(pm.dst))) {
        missingInRegistry.push(`${pm.name} (${pm.dst})`);
      }
    }
    addCheck(
      'plugins-registry-match',
      '本地插件迁盘注册路径核对',
      missingInRegistry.length === 0,
      missingInRegistry.length === 0
        ? `本次选中的 ${activeMoves.length} 个有效本地插件均已指向 ${plan.plugins.target}`
        : `以下插件未指向预期新路径：${missingInRegistry.join('；')}`
    );
    const rw = await probeDirReadWrite(plan.plugins.target);
    addCheck('plugins-target-rw', '新本地插件目录读写探测', rw.ok, rw.detail);
  }

  // 4. Admin vault checks
  if (plan.admin?.enabled) {
    const cfgVault = normPath(bridgeConfig?.vaultPath || '');
    addCheck(
      'admin-vault-config',
      'config.json.vaultPath 生效核对',
      pathKey(cfgVault) === pathKey(plan.admin.target),
      `当前 config.json.vaultPath = ${cfgVault || '（未设置）'}，期望 ${plan.admin.target}`
    );
    const rw = await probeDirReadWrite(plan.admin.target);
    addCheck('admin-target-rw', '新管理员主空间读写探测', rw.ok, rw.detail);
  }

  // 5. Frozen directories & no-backflow checks
  const frozenEntries = extractFrozenEntries(state);
  const appliedAt = Number(state.cutover?.appliedAt || 0);
  if (frozenEntries.length === 0 && state.status === 'cutover_done') {
    addCheck(
      'frozen-dirs-present',
      '旧目录冻结状态核对',
      false,
      'state.json 未记录任何已冻结旧目录（frozenDirs 为空），请检查离线切换日志',
      'warn'
    );
  } else {
    for (const f of frozenEntries) {
      if (f.cleaned) continue;
      const frozenExists = existsDirSync(f.frozenDir);
      addCheck(
        `frozen-exists-${f.kind}${f.pluginId ? '-' + f.pluginId : ''}`,
        `旧目录已改名冻结（${path.basename(f.frozenDir)}）`,
        frozenExists,
        frozenExists ? `冻结备份存在：${f.frozenDir}` : `未找到冻结目录：${f.frozenDir}`,
        frozenExists ? 'info' : 'warn'
      );

      // No-backflow check on old source path
      if (f.source && existsDirSync(f.source)) {
        try {
          const kids = await fsp.readdir(toFsPath(f.source));
          if (f.kind === 'users' && plan.users?.keepSystemDirLocal && plan.users?.oldSystemInOldUsers) {
            const unexpected = kids.filter((k) => k.toLowerCase() !== '_system');
            addCheck(
              'no-backflow-users',
              '旧用户空间无数据回流检查',
              unexpected.length === 0,
              unexpected.length === 0
                ? `旧目录 ${f.source} 仅保留 1A 账号库 _system，无成员数据回流`
                : `检测到旧用户目录出现回流子项：${unexpected.join('、')}`,
              unexpected.length === 0 ? 'info' : 'warn'
            );
          } else {
            let newestMtime = 0;
            for (const k of kids.slice(0, 30)) {
              try {
                const st = await fsp.lstat(toFsPath(path.join(f.source, k)));
                if (st.mtimeMs > newestMtime) newestMtime = st.mtimeMs;
              } catch {}
            }
            const backflow = kids.length > 0 && (!appliedAt || newestMtime > appliedAt);
            addCheck(
              `no-backflow-${f.kind}${f.pluginId ? '-' + f.pluginId : ''}`,
              `旧路径无数据回流检查（${path.basename(f.source)}）`,
              !backflow,
              backflow
                ? `旧路径 ${f.source} 在切换后仍有文件出现（共 ${kids.length} 项），请排查是否有旧脚本在写入旧路径`
                : `旧路径 ${f.source} 无新数据回流`,
              backflow ? 'warn' : 'info'
            );
          }
        } catch {}
      }
    }
  }

  const ok = checks.every((c) => c.ok || c.severity === 'warn');
  const now = Date.now();
  const nextState = { ...state };
  nextState.updatedAt = now;
  nextState.cutover = {
    ...(nextState.cutover || {}),
    verifiedAt: ok ? now : (nextState.cutover?.verifiedAt || null),
  };
  if (ok && nextState.status === 'cutover_done') {
    nextState.status = 'verified';
  }
  nextState.history = [
    ...(Array.isArray(nextState.history) ? nextState.history : []),
    { at: now, event: ok ? 'verified_ok' : 'verified_failed', checkCount: checks.length },
  ].slice(-40);
  await atomicWriteJson(path.join(bundleDir, 'state.json'), nextState, true);

  return {
    ok,
    checks,
    migration: normalizeStateForRead(nextState, bundleDir),
  };
}

export async function commitMigration(id, runtimeCtx, cfg = {}) {
  const backupDir = resolveBackupDir(cfg);
  const bundleDir = resolveSafeMigrationDir(backupDir, id);
  const stateFile = path.join(bundleDir, 'state.json');
  const state = await safeReadJson(stateFile, null);
  if (!state) throw new Error(`未找到迁移记录：${id}`);
  if (!['verified', 'committed'].includes(state.status)) {
    throw new Error(`当前状态为「${state.status}」，仅已通过重启验收（verified）的任务可确认留档。`);
  }
  const now = Date.now();
  state.status = 'committed';
  state.updatedAt = now;
  state.cutover = { ...(state.cutover || {}), committedAt: now };
  state.history = [
    ...(Array.isArray(state.history) ? state.history : []),
    { at: now, event: 'committed' },
  ].slice(-40);
  await atomicWriteJson(stateFile, state, true);

  return {
    ok: true,
    migration: normalizeStateForRead(state, bundleDir),
  };
}

function assertSafeFrozenDirToClean(frozenDir, cur, plan) {
  const np = normPath(frozenDir);
  if (!np) throw new Error('冻结目录路径为空');
  if (isDriveRoot(np)) throw new Error(`安全拦截：禁止删除磁盘根目录 ${np}`);
  const base = path.basename(np);
  if (!/\.migrated-/i.test(base)) {
    throw new Error(`安全拦截：目录名不含 .migrated- 冻结标识，拒绝删除：${np}`);
  }
  if (base.toLowerCase() === '_system') {
    throw new Error(`安全拦截：禁止删除 _system 账号系统目录：${np}`);
  }

  let st;
  try {
    st = fs.lstatSync(toFsPath(np));
  } catch (e) {
    if (e?.code === 'ENOENT') return { exists: false };
    throw new Error(`无法读取冻结目录状态：${np}（${e?.message || e}）`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`安全拦截：目标不是普通实体目录（可能是符号链接/联接），拒绝删除：${np}`);
  }

  // Strict bidirectional exclusion: frozen dir may neither contain NOR reside inside any of these
  const strictBidirectionalRoots = [
    { label: '当前普通用户空间', path: cur.usersRoot },
    { label: '当前账号系统库 (systemDir)', path: cur.systemDir },
    { label: '当前用户目录 _system', path: cur.usersRoot ? path.join(cur.usersRoot, '_system') : '' },
    { label: '默认数据根 _system', path: cur.dataRoot ? path.join(cur.dataRoot, 'users', '_system') : '' },
    { label: 'Bridge 程序目录', path: cur.programRoot },
    { label: '备份目录', path: cur.backupDir },
    { label: '隔离区目录', path: cur.quarantineDir },
    { label: '插件数据目录', path: cur.pluginDataDir },
    ...(cur.localPlugins || []).map((p) => ({ label: `生效本地插件 (${p.name})`, path: p.path })),
    ...(plan?.users?.target ? [{ label: '迁移新用户空间', path: plan.users.target }] : []),
    ...(plan?.plugins?.target ? [{ label: '迁移新插件目录', path: plan.plugins.target }] : []),
    ...(plan?.plugins?.moves || []).map((m) => ({ label: `迁移新插件 (${m.name})`, path: m.dst })),
    ...(plan?.admin?.target ? [{ label: '迁移新管理员空间', path: plan.admin.target }] : []),
  ].filter((x) => Boolean(x.path));

  for (const pr of strictBidirectionalRoots) {
    if (within(pr.path, np) || within(np, pr.path)) {
      throw new Error(`安全拦截：冻结目录（${np}）与「${pr.label}」（${pr.path}）存在重叠，拒绝删除！`);
    }
  }

  // Ancestor/self exclusion: frozen dirs like <dataRoot>\users.migrated-* or <vaultPath>\plugins-dev\<id>.migrated-*
  // legitimately live INSIDE dataRoot / vaultPath, but must NEVER equal or contain them!
  const ancestorOnlyRoots = [
    { label: 'Bridge 数据根', path: cur.dataRoot },
    { label: '当前管理员主空间', path: cur.vaultPath },
  ].filter((x) => Boolean(x.path));

  for (const ar of ancestorOnlyRoots) {
    if (pathKey(np) === pathKey(ar.path) || within(np, ar.path)) {
      throw new Error(`安全拦截：冻结目录（${np}）不能等于或包含「${ar.label}」（${ar.path}），拒绝删除！`);
    }
  }
  return { exists: true };
}

async function removeDirAsyncWithProgress(rootDir, task) {
  let removedFiles = 0;
  let freedBytes = 0;
  let ops = 0;

  async function walkRemove(dir) {
    if (task.controller.signal.aborted) {
      throw Object.assign(new Error('清理已取消'), { aborted: true });
    }
    let entries;
    try {
      entries = await fsp.readdir(toFsPath(dir), { withFileTypes: true });
    } catch (e) {
      if (e?.code === 'ENOENT') return;
      throw e;
    }

    for (const e of entries) {
      if (task.controller.signal.aborted) {
        throw Object.assign(new Error('清理已取消'), { aborted: true });
      }
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        try { await fsp.unlink(toFsPath(full)); } catch {
          try { await fsp.rmdir(toFsPath(full)); } catch {}
        }
        removedFiles++;
      } else if (e.isDirectory()) {
        await walkRemove(full);
      } else {
        try {
          const st = await fsp.lstat(toFsPath(full));
          freedBytes += Number(st.size) || 0;
        } catch {}
        try {
          await fsp.unlink(toFsPath(full));
        } catch (err) {
          if (err?.code === 'EPERM' || err?.code === 'EACCES') {
            try { await fsp.chmod(toFsPath(full), 0o666); } catch {}
            await fsp.unlink(toFsPath(full));
          } else if (err?.code !== 'ENOENT') {
            throw err;
          }
        }
        removedFiles++;
      }
      ops++;
      if (ops >= 150) {
        ops = 0;
        task.processedFiles += removedFiles;
        task.writtenBytes += freedBytes;
        removedFiles = 0;
        freedBytes = 0;
        task.currentPath = full;
        await yieldLoop();
      }
    }

    try {
      await fsp.rmdir(toFsPath(dir));
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        await fsp.rm(toFsPath(dir), { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      }
    }
  }

  await walkRemove(rootDir);
  if (removedFiles > 0 || freedBytes > 0) {
    task.processedFiles += removedFiles;
    task.writtenBytes += freedBytes;
  }
}

export async function startCleanupOldTask(
  ownerKey,
  id,
  confirmText,
  runtimeCtx,
  cfg = {},
  tasks,
  hooks = {}
) {
  if (tasks) {
    const runningCleanup = [...tasks.values()].find(
      (t) => t.kind === 'migration-cleanup' && t.status === 'running'
    );
    if (runningCleanup) {
      return { task: runningCleanup.toPublic(), reused: true };
    }
    const runningPresync = [...tasks.values()].find(
      (t) => t.kind === 'migration-presync' && t.status === 'running'
    );
    if (runningPresync) {
      throw new Error('当前正在执行在线热预同步任务，请等待预同步完成后再释放旧目录。');
    }
  }

  const backupDir = resolveBackupDir(cfg);
  const bundleDir = resolveSafeMigrationDir(backupDir, id);
  const stateFile = path.join(bundleDir, 'state.json');
  const state = await safeReadJson(stateFile, null);
  const plan = await safeReadJson(path.join(bundleDir, 'plan.json'), null);
  if (!state) throw new Error(`未找到迁移记录：${id}`);
  if (!['verified', 'committed'].includes(state.status)) {
    throw new Error(`仅「已验收 (verified)」或「已确认留档 (committed)」的任务允许释放旧目录（当前状态：${state.status}）。`);
  }
  if (String(confirmText || '').trim() !== id) {
    throw new Error(`二次强确认失败：请输入完整的迁移任务 ID（${id}）以确认物理删除冻结旧目录。`);
  }

  const cur = readRuntimePaths(runtimeCtx, cfg);
  const frozenEntries = extractFrozenEntries(state).filter((f) => !f.cleaned);
  if (frozenEntries.length === 0) {
    throw new Error('该迁移任务已没有待释放的冻结旧目录。');
  }

  // Run hard assertions synchronously BEFORE starting background deletion!
  const targetsToClean = [];
  for (const f of frozenEntries) {
    const chk = assertSafeFrozenDirToClean(f.frozenDir, cur, plan);
    targetsToClean.push({ ...f, exists: chk.exists });
  }

  const task = createMigrationTask(ownerKey, 'migration-cleanup', '正在安全释放冻结旧目录...');
  if (tasks) tasks.set(task.id, task);

  const onDone = hooks?.onDone || hooks?.onComplete;
  const onError = hooks?.onError;

  (async () => {
    const startedAt = Date.now();
    const cleanedKeys = new Set();
    let persistedFreedBytes = 0;

    const persistCleanupProgress = async (finalEvent = '') => {
      const now = Date.now();
      const deltaBytes = Math.max(0, Number(task.writtenBytes || 0) - persistedFreedBytes);
      persistedFreedBytes += deltaBytes;
      const latestState = (await safeReadJson(stateFile, state)) || state;
      const updatedFrozen = extractFrozenEntries(latestState).map((f) => ({
        ...f,
        cleaned: f.cleaned || cleanedKeys.has(pathKey(f.frozenDir)),
      }));
      const allCleaned = updatedFrozen.every((f) => f.cleaned);

      latestState.frozenDirs = updatedFrozen;
      latestState.updatedAt = now;
      latestState.cutover = {
        ...(latestState.cutover || {}),
        cleanedAt: allCleaned ? now : (latestState.cutover?.cleanedAt || null),
        freedBytes: Number(latestState.cutover?.freedBytes || 0) + deltaBytes,
      };
      if (allCleaned) latestState.status = 'cleaned';
      if (finalEvent) {
        latestState.history = [
          ...(Array.isArray(latestState.history) ? latestState.history : []),
          {
            at: now,
            event: finalEvent,
            cleanedCount: cleanedKeys.size,
            freedBytes: task.writtenBytes,
            filesRemoved: task.processedFiles,
          },
        ].slice(-40);
      }
      await atomicWriteJson(stateFile, latestState, true);
    };

    try {
      for (let i = 0; i < targetsToClean.length; i++) {
        const entry = targetsToClean[i];
        task.stage = `正在释放冻结旧目录 (${i + 1}/${targetsToClean.length})：${path.basename(entry.frozenDir)}...`;
        task.currentPath = entry.frozenDir;
        if (entry.exists) {
          await removeDirAsyncWithProgress(entry.frozenDir, task);
        }
        cleanedKeys.add(pathKey(entry.frozenDir));
        // Persist after each completed frozen directory so partial progress survives crashes/cancels
        await persistCleanupProgress(i === targetsToClean.length - 1 ? 'old_dirs_cleaned' : '');
      }

      const finishedAt = Date.now();
      task.status = 'done';
      task.stage = '旧目录已安全释放';
      task.finishedAt = finishedAt;
      task.result = {
        id,
        cleanedDirs: targetsToClean.map((x) => x.frozenDir),
        removedFiles: task.processedFiles,
        freedBytes: task.writtenBytes,
        durationMs: finishedAt - startedAt,
        summaryText: `已释放 ${formatBytes(task.writtenBytes)}（${task.processedFiles} 个文件）`,
      };
      if (typeof onDone === 'function') onDone(task.result);
    } catch (e) {
      if (cleanedKeys.size > 0) {
        try { await persistCleanupProgress('old_dirs_partial_cleaned'); } catch {}
      }
      const isAborted = Boolean(e?.aborted || task.controller.signal.aborted);
      task.status = isAborted ? 'cancelled' : 'error';
      task.error = isAborted ? '用户已取消旧目录清理' : (e?.message || String(e));
      task.stage = isAborted ? '已取消' : '清理失败';
      task.finishedAt = Date.now();
      if (!isAborted && typeof onError === 'function') onError(e);
    }
  })();

  return {
    task: task.toPublic(),
    reused: false,
  };
}

export async function deleteMigrationRecord(id, cfg = {}) {
  const backupDir = resolveBackupDir(cfg);
  const bundleDir = resolveSafeMigrationDir(backupDir, id);
  const state = await safeReadJson(path.join(bundleDir, 'state.json'), null);
  if (!state) {
    if (!existsDirSync(bundleDir)) throw new Error(`未找到迁移记录：${id}`);
  } else {
    if (!DELETABLE_RECORD_STATUSES.has(state.status)) {
      throw new Error(`当前状态为「${state.status}」，仍存在冻结旧目录保护锁，禁止删除记录。请先释放旧目录或回滚后再删除。`);
    }
    const stillLocked = extractFrozenEntries(state).some((f) => !f.cleaned && existsDirSync(f.frozenDir));
    if (stillLocked) {
      throw new Error('该记录关联的冻结旧目录仍存在于磁盘上，为防止硬锁丢失，请先释放旧目录后再删除记录。');
    }
  }

  await fsp.rm(toFsPath(bundleDir), { recursive: true, force: true });
  return { ok: true, id };
}
