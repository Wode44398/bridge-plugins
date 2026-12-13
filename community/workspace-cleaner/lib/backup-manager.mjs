import path from 'node:path';
import fsp from 'node:fs/promises';
import {
  normPath,
  pathKey,
  toFsPath,
  within,
  isDriveRoot,
  existsAnySync,
  existsDirSync,
  safeReadJson,
  safeId,
  formatBytes,
  IS_WIN,
  resolveDefaultBackupDir,
} from './utils.mjs';
import {
  DEFAULT_BACKUP_OPTIONS,
  BACKUP_MODULE_DEFS,
  normalizeBackupOptions,
  collectBackupPlan,
} from './backup-manifest.mjs';
import { probeHostEnvironment } from './backup-env.mjs';
import {
  writeBackupArchive,
  readBackupHeader,
  readAndVerifyBackupArchive,
  buildZipFromFiles,
} from './backup-archive.mjs';
import {
  generateRestoreScript,
  generateRestoreBat,
  generateMigrationReadme,
} from './backup-restore-gen.mjs';

const BACKUP_DIR_RE = /^bridge-backup-[a-zA-Z0-9_-]{4,64}$/;

export function resolveBackupDir(cfg = {}) {
  return resolveDefaultBackupDir(cfg);
}

export function validateBackupDir(rawDir, runtimeCtx = {}) {
  const np = normPath(rawDir);
  if (!np) throw new Error('备份目录不能为空');
  if (isDriveRoot(np)) throw new Error('不能将整个磁盘根目录设为备份目录，请指定独立子文件夹（例如 D:\\BridgeBackups）');

  const osForbidden = IS_WIN
    ? ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)']
    : ['/System', '/usr', '/bin', '/sbin'];

  const forbidden = [
    runtimeCtx.dataRoot,
    runtimeCtx.usersRoot,
    runtimeCtx.systemDir,
    runtimeCtx.quarantineDir,
    runtimeCtx.pluginDataDir,
    runtimeCtx.vaultPath,
    ...(runtimeCtx.workspaceRoots || []).map((w) => w?.path),
    ...osForbidden,
  ].filter(Boolean);

  for (const f of forbidden) {
    if (within(f, np) || within(np, f)) {
      throw new Error(`备份目录不能与系统/Bridge 核心目录、工作空间或隔离区重叠：${f}`);
    }
  }
  return np;
}

function makeBackupId(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `bridge-backup-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function resolveSafeBackupItemDir(backupRoot, id) {
  const cleanId = String(id || '').trim();
  if (!BACKUP_DIR_RE.test(cleanId)) {
    throw new Error('非法的备份 ID');
  }
  const root = normPath(backupRoot);
  const target = normPath(path.join(root, cleanId));
  if (!within(root, target) || pathKey(root) === pathKey(target)) {
    throw new Error('备份路径越界');
  }
  return target;
}

export async function runBackupDryRun(rawOptions, runtimeCtx, cfg) {
  const backupDir = resolveBackupDir(cfg);
  const [plan, env] = await Promise.all([
    collectBackupPlan(rawOptions, runtimeCtx, cfg, backupDir),
    probeHostEnvironment(runtimeCtx),
  ]);

  return {
    backupDir,
    options: plan.options,
    moduleDefs: BACKUP_MODULE_DEFS,
    moduleStats: plan.moduleStats,
    totalFiles: plan.totalFiles,
    totalBytes: plan.totalBytes,
    secretFileCount: plan.secretFileCount,
    localPlugins: plan.localPlugins,
    pathMappings: plan.pathMappings,
    warnings: plan.warnings,
    inventory: plan.inventory,
    env,
  };
}

export function createBackupTask(ownerKey, mode) {
  const controller = new AbortController();
  return {
    id: safeId('backup'),
    kind: 'backup',
    ownerKey,
    mode,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    stage: '扫描核心配置与探测环境...',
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
        mode: this.mode,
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

export async function executeBackupTask(task, { options: rawOptions, passphrase, note, runtimeCtx, cfg }) {
  const backupRoot = validateBackupDir(resolveBackupDir(cfg), runtimeCtx);
  const options = normalizeBackupOptions(rawOptions);

  if (options.mode === 'encrypted' && (!passphrase || String(passphrase).length < 4)) {
    throw new Error('加密完整模式需要设置至少 4 位还原口令');
  }

  task.stage = '正在扫描核心文件与探测基础环境...';
  const [plan, env] = await Promise.all([
    collectBackupPlan(options, runtimeCtx, cfg, backupRoot),
    probeHostEnvironment(runtimeCtx),
  ]);

  if (task.controller.signal.aborted) {
    task.status = 'cancelled';
    task.finishedAt = Date.now();
    return null;
  }

  const createdAt = Date.now();
  let backupId = makeBackupId(createdAt);
  let outDir = normPath(path.join(backupRoot, backupId));
  if (existsAnySync(outDir)) {
    backupId += '-' + safeId().slice(-4);
    outDir = normPath(path.join(backupRoot, backupId));
  }

  await fsp.mkdir(toFsPath(outDir), { recursive: true });
  task.totalFiles = plan.totalFiles;
  task.stage = options.mode === 'encrypted' ? '正在压缩并 AES-256-GCM 加密打包...' : '正在脱敏并压缩打包...';

  const archivePath = path.join(outDir, 'payload.bbackup');

  try {
    const archiveRes = await writeBackupArchive({
      outputPath: archivePath,
      entries: plan.entries,
      mode: options.mode,
      passphrase: options.mode === 'encrypted' ? String(passphrase) : '',
      manifestSummary: {
        id: backupId,
        mode: options.mode,
        bridgeVersion: env.host.bridgeVersion,
        moduleStats: plan.moduleStats,
      },
      signal: task.controller.signal,
      onProgress: (p) => {
        task.processedFiles = p.processedFiles;
        task.totalFiles = p.totalFiles;
        task.writtenBytes = p.writtenBytes;
        task.currentPath = p.currentPath;
      },
    });

    task.stage = '正在生成明文清单与离线一键还原工具...';
    const manifest = {
      schemaVersion: 1,
      id: backupId,
      createdAt,
      note: String(note || '').trim().slice(0, 160),
      mode: options.mode,
      options: plan.options,
      totalFiles: archiveRes.fileCount,
      rawBytes: archiveRes.rawBytes,
      archiveBytes: archiveRes.archiveBytes,
      secretFileCount: plan.secretFileCount,
      fileSha256: archiveRes.fileSha256,
      innerSha256: archiveRes.innerSha256,
      moduleStats: plan.moduleStats,
      localPlugins: plan.localPlugins,
      pathMappings: plan.pathMappings,
      inventory: plan.inventory,
      warnings: [...plan.warnings, ...archiveRes.skipped.map((s) => `跳过 ${s.path}: ${s.error}`)],
      env,
    };

    await fsp.writeFile(toFsPath(path.join(outDir, 'manifest.json')), JSON.stringify(manifest, null, 2), 'utf8');
    await fsp.writeFile(toFsPath(path.join(outDir, 'restore-bridge.mjs')), generateRestoreScript(), 'utf8');
    await fsp.writeFile(toFsPath(path.join(outDir, '一键还原Bridge.bat')), generateRestoreBat(), 'utf8');
    await fsp.writeFile(toFsPath(path.join(outDir, 'README-迁移说明.txt')), generateMigrationReadme(manifest), 'utf8');

    task.status = 'done';
    task.stage = '备份完成';
    task.currentPath = outDir;
    task.finishedAt = Date.now();
    task.result = {
      id: backupId,
      dir: outDir,
      mode: options.mode,
      totalFiles: archiveRes.fileCount,
      rawBytes: archiveRes.rawBytes,
      archiveBytes: archiveRes.archiveBytes,
      durationMs: task.finishedAt - task.startedAt,
      summaryText: `${archiveRes.fileCount} 文件 · ${formatBytes(archiveRes.archiveBytes)}`,
    };
    return task.result;
  } catch (e) {
    // Clean partial directory on cancel/failure
    try { await fsp.rm(toFsPath(outDir), { recursive: true, force: true }); } catch {}
    if (task.controller.signal.aborted) {
      task.status = 'cancelled';
      task.finishedAt = Date.now();
      return null;
    }
    throw e;
  }
}

export async function listBackups(backupRoot) {
  const root = normPath(backupRoot);
  if (!root || !existsDirSync(root)) return [];

  let entries = [];
  try {
    entries = await fsp.readdir(toFsPath(root), { withFileTypes: true });
  } catch {
    return [];
  }

  const out = [];
  for (const d of entries) {
    if (!d.isDirectory() || !BACKUP_DIR_RE.test(d.name)) continue;
    const dir = normPath(path.join(root, d.name));
    const manifest = await safeReadJson(path.join(dir, 'manifest.json'), null);
    const archivePath = path.join(dir, 'payload.bbackup');
    let archiveSize = 0;
    let archiveExists = false;
    try {
      const st = await fsp.stat(toFsPath(archivePath));
      archiveSize = st.size;
      archiveExists = st.isFile();
    } catch {}

    out.push({
      id: d.name,
      dir,
      createdAt: manifest?.createdAt || 0,
      note: manifest?.note || '',
      mode: manifest?.mode || 'encrypted',
      bridgeVersion: manifest?.env?.host?.bridgeVersion || 'unknown',
      hostname: manifest?.env?.host?.hostname || '',
      totalFiles: manifest?.totalFiles || 0,
      rawBytes: manifest?.rawBytes || 0,
      archiveBytes: archiveSize || manifest?.archiveBytes || 0,
      archiveExists,
      hasRestoreTools: existsAnySync(path.join(dir, 'restore-bridge.mjs')),
      localPluginCount: (manifest?.localPlugins || []).length,
      skillCount: (manifest?.inventory?.skills || []).length,
      moduleCount: (manifest?.env?.modules || []).length,
    });
  }

  out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || b.id.localeCompare(a.id));
  return out;
}

function diffSets(oldArr = [], curArr = []) {
  const oldSet = new Set(oldArr);
  const curSet = new Set(curArr);
  return {
    addedOnCurrent: curArr.filter((x) => !oldSet.has(x)),
    removedOnCurrent: oldArr.filter((x) => !curSet.has(x)),
    commonCount: curArr.filter((x) => oldSet.has(x)).length,
  };
}

export async function inspectBackupDetail(backupRoot, id, runtimeCtx, cfg) {
  const dir = resolveSafeBackupItemDir(backupRoot, id);
  const manifest = await safeReadJson(path.join(dir, 'manifest.json'), null);
  if (!manifest) throw new Error('未找到该备份的 manifest.json');

  const archivePath = path.join(dir, 'payload.bbackup');
  let header = null;
  try {
    header = (await readBackupHeader(archivePath)).header;
  } catch {}

  // Quick live inventory diff against current machine
  let diff = null;
  try {
    const livePlan = await collectBackupPlan(
      { ...DEFAULT_BACKUP_OPTIONS, mode: 'sanitized' },
      runtimeCtx,
      cfg,
      backupRoot
    );
    diff = {
      skills: diffSets(manifest.inventory?.skills || [], livePlan.inventory.skills),
      marketPlugins: diffSets(manifest.inventory?.marketPlugins || [], livePlan.inventory.marketPlugins),
      localPlugins: diffSets(manifest.inventory?.localPlugins || [], livePlan.inventory.localPlugins),
    };
  } catch {}

  return {
    id,
    dir,
    manifest,
    header,
    diff,
  };
}

export async function verifyBackupById(backupRoot, id, passphrase = '') {
  const dir = resolveSafeBackupItemDir(backupRoot, id);
  const archivePath = path.join(dir, 'payload.bbackup');
  const manifest = await safeReadJson(path.join(dir, 'manifest.json'), null);
  const res = await readAndVerifyBackupArchive(archivePath, passphrase);

  const innerMatch = manifest?.innerSha256 ? manifest.innerSha256 === res.innerSha256 : true;
  if (!innerMatch) {
    throw new Error('内层内容摘要（innerSha256）与 manifest.json 不一致，文件可能已被篡改');
  }

  return {
    ok: true,
    id,
    mode: res.header.mode,
    verifiedFiles: res.verifiedFiles,
    verifiedBytes: res.verifiedBytes,
    innerSha256: res.innerSha256,
  };
}

export async function deleteBackupById(backupRoot, id) {
  const dir = resolveSafeBackupItemDir(backupRoot, id);
  if (!existsDirSync(dir)) throw new Error('备份目录不存在');
  await fsp.rm(toFsPath(dir), { recursive: true, force: true });
  return { ok: true, id };
}

export async function buildBackupZipBuffer(backupRoot, id) {
  const dir = resolveSafeBackupItemDir(backupRoot, id);
  if (!existsDirSync(dir)) throw new Error('备份目录不存在');

  const names = [
    { file: 'payload.bbackup', compress: false },
    { file: 'manifest.json', compress: true },
    { file: 'restore-bridge.mjs', compress: true },
    { file: '一键还原Bridge.bat', compress: true },
    { file: 'README-迁移说明.txt', compress: true },
  ];

  const specs = [];
  for (const n of names) {
    const p = path.join(dir, n.file);
    if (existsAnySync(p)) {
      specs.push({ name: `${id}/${n.file}`, absPath: p, compress: n.compress });
    }
  }
  if (!specs.length) throw new Error('备份目录内没有可打包的有效文件');
  return buildZipFromFiles(specs);
}
