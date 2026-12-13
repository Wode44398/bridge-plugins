import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  normPath,
  pathKey,
  toFsPath,
  within,
  identOf,
  formatBytes,
  driveOf,
  isDriveRoot,
  existsAnySync,
  existsDirSync,
  IS_WIN,
} from './lib/utils.mjs';
import {
  resolveUsersRoot,
  loadBridgeRuntimeContext,
  discoverScopes,
  isPathAllowedForIdent,
} from './lib/scopes.mjs';
import { createProtectionStore } from './lib/protections.mjs';
import { annotateTree, annotateTreeAsync, collectActionableItems } from './lib/classifier.mjs';
import {
  scanRootTree,
  inspectSingleDirLive,
  compactSnapshotIfNeeded,
  findNodeInScopes,
  removePathsFromSnapshot,
  createSnapshotStore,
  createScanTask,
} from './lib/scanner.mjs';
import {
  createQuarantineManager,
  createCleanTask,
  validateQuarantineDir,
} from './lib/quarantine.mjs';
import { createAiAdvisor } from './lib/ai-advisor.mjs';
import { discoverAllModels } from './lib/models.mjs';
import {
  PREVIEW_MIME,
  createMediaScanTask,
  scanMediaAcrossScopes,
  queryMediaIndex,
  removePathsFromMediaIndex,
  createMediaIndexStore,
} from './lib/media-index.mjs';
import { BACKUP_MODULE_DEFS, DEFAULT_BACKUP_OPTIONS } from './lib/backup-manifest.mjs';
import {
  resolveBackupDir,
  validateBackupDir,
  resolveSafeBackupItemDir,
  runBackupDryRun,
  createBackupTask,
  executeBackupTask,
  listBackups,
  inspectBackupDetail,
  verifyBackupById,
  deleteBackupById,
  buildBackupZipBuffer,
} from './lib/backup-manager.mjs';
import { runMigrationPreflight } from './lib/migration-preflight.mjs';
import {
  resolveMigrationsRoot,
  resolveSafeMigrationDir,
  getPendingMigrationVerify,
  getPendingMigrationVerifySync,
  getMigrationOverview,
  createOrUpdateMigrationBundle,
  startPresyncTask,
  verifyMigrationAfterRestart,
  commitMigration,
  startCleanupOldTask,
  deleteMigrationRecord,
} from './lib/migration-manager.mjs';

const API_PREFIX = '/api/plugin/workspace-cleaner/';
const MAX_TASK_HISTORY = 40;

export function apply(ctx) {
  const cfg = () => ctx.config || {};
  const dataRoot = normPath(ctx.runtime?.dataRoot || '');
  const programRoot = normPath(ctx.runtime?.programRoot || '');
  const protections = createProtectionStore(ctx);
  const snapshots = createSnapshotStore(ctx.dataDir);
  const mediaStore = createMediaIndexStore(ctx.dataDir);
  const aiAdvisor = createAiAdvisor(ctx, cfg);

  // Version-keyed caches so GET /state, /node, /review NEVER re-walk the entire tree or block the event loop!
  let dataVersion = 1;
  let cachedRuntimeCtx = null;
  let cachedRuntimeAt = 0;
  const cachedScopesByOwner = new Map();
  const memSnapshots = new Map();
  const memMediaIndex = new Map();
  const annotatedVersionByOwner = new Map();
  const inflightAnnotate = new Map();
  const tasks = new Map();

  function bumpDataVersion() {
    dataVersion++;
    cachedRuntimeCtx = null;
    cachedRuntimeAt = 0;
    cachedScopesByOwner.clear();
  }

  function getRuntimeCtx(force = false) {
    const now = Date.now();
    if (!force && cachedRuntimeCtx && now - cachedRuntimeAt < 5000) {
      return cachedRuntimeCtx;
    }
    cachedRuntimeCtx = loadBridgeRuntimeContext(dataRoot, ctx.dataDir, cfg(), programRoot);
    cachedRuntimeAt = now;
    return cachedRuntimeCtx;
  }

  function getScopesFor(ident, runtimeCtx, force = false) {
    const now = Date.now();
    const hit = cachedScopesByOwner.get(ident.ownerKey);
    if (!force && hit && now - hit.at < 5000) return hit.scopes;
    const scopes = discoverScopes(ident, runtimeCtx, cfg());
    cachedScopesByOwner.set(ident.ownerKey, { at: now, scopes });
    return scopes;
  }

  const quarantine = createQuarantineManager(cfg, getRuntimeCtx);

  // Dynamic options provider for Bridge Settings form (builtin Claude models supported by plugin sandbox)
  if (typeof ctx.configOptions === 'function') {
    ctx.configOptions('aiModel', () => {
      const m = discoverAllModels();
      return [
        { value: '', label: '跟随 Bridge 默认模型' },
        ...m.builtin.map((x) => ({ value: x.value, label: x.label })),
      ];
    });
  }

  // Dynamic app registration so `who` reflects config.members accurately
  const appWho = cfg().members !== false ? 'members' : 'host';
  ctx.ui.app({
    id: 'main',
    title: '维护中心',
    titleEn: 'Maintenance Center',
    page: 'web/index.html',
    icon: { light: 'web/icon-light.svg', dark: 'web/icon-dark.svg' },
    who: appWho,
    order: 8,
  });

  function pruneOldTasks() {
    if (tasks.size <= MAX_TASK_HISTORY) return;
    const finished = [...tasks.values()]
      .filter((t) => t.status !== 'running')
      .sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0));
    for (const t of finished.slice(0, tasks.size - MAX_TASK_HISTORY)) {
      tasks.delete(t.id);
    }
  }

  ctx.status(() => {
    const pCount = protections.listAll().length;
    const hostSnap = memSnapshots.get('host');
    const rt = getRuntimeCtx();
    const backupDir = resolveBackupDir(cfg());
    const pendingVerify = getPendingMigrationVerifySync(backupDir);
    const aiLabel = cfg().aiProvider === 'openai'
      ? `${cfg().openaiModel || 'deepseek-chat'}（自定义直连API）`
      : `${(cfg().aiModel && !String(cfg().aiModel).startsWith('custom:')) ? cfg().aiModel : 'claude-haiku-5-5'}（思考：${cfg().aiEffort || 'medium'}）`;
    const items = [
      { label: '当前用户空间', value: rt.usersRoot || '未配置' },
      { label: '账号系统库', value: rt.systemDir || '未配置' },
      ...(rt.vaultPath ? [{ label: '管理员主空间', value: rt.vaultPath }] : []),
      { label: '隔离区目录', value: quarantine.rootDir() },
      { label: '服务备份目录', value: backupDir },
      { label: '保留天数', value: `${quarantine.retentionDays()} 天` },
      { label: '保护规则', value: `${pCount} 条` },
      { label: 'AI 研判模型', value: aiLabel },
      { label: '开放成员', value: cfg().members !== false ? '是（仅限各自沙箱）' : '仅管理员' },
    ];
    if (pendingVerify) {
      items.unshift({ label: '待验收迁移', value: pendingVerify.id });
    }
    if (hostSnap?.scannedAt) {
      items.push({ label: '上次全盘扫描', value: new Date(hostSnap.scannedAt).toLocaleString('zh-CN') });
    }
    return {
      tone: pendingVerify ? 'warn' : 'ok',
      text: pendingVerify ? '有待验收迁移' : '就绪',
      items,
    };
  });

  function updatePluginStatus() {}

  // Hot config update: never interrupt active scans/moves unless `members` toggle changed
  ctx.onConfig((next, prev) => {
    if (Boolean(next?.members) !== Boolean(prev?.members)) {
      return false; // reload so ui.app who updates
    }
    aiAdvisor.applyBudget();
    bumpDataVersion();
    ctx.log('配置已热更新');
    return true;
  });

  // Auth helper
  function requireIdent(req, res, adminOnly = false) {
    const who = ctx.http.user(req, res);
    if (!who) return null;
    const usersRoot = resolveUsersRoot(dataRoot);
    const ident = identOf(who, usersRoot);
    if (!ident) {
      ctx.http.json(res, 403, { error: '当前身份无法使用空间清理' });
      return null;
    }
    if (!ident.isAdmin && cfg().members === false) {
      ctx.http.json(res, 403, { error: '管理员尚未向注册成员开放空间清理' });
      return null;
    }
    if (adminOnly && !ident.isAdmin) {
      ctx.http.json(res, 403, { error: '该操作仅管理员可用' });
      return null;
    }
    return ident;
  }

  async function readBody(req, res) {
    try {
      return (await ctx.http.body(req)) || {};
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || '请求体解析失败' });
      return null;
    }
  }

  async function getAnnotatedSnapshot(ident, runtimeCtx, scopes) {
    const key = ident.ownerKey;
    const existing = memSnapshots.get(key);
    if (existing && annotatedVersionByOwner.get(key) === dataVersion) {
      return existing;
    }

    // Deduplicate concurrent annotation calls for the same owner
    if (inflightAnnotate.has(key)) {
      return inflightAnnotate.get(key);
    }

    const work = (async () => {
      let snap = memSnapshots.get(key);
      if (!snap) {
        snap = await snapshots.load(key);
        if (snap) {
          // Shrink any bloated v1 snapshot on first load so memory & GC stay tiny
          const { snap: trimmed, compacted } = await compactSnapshotIfNeeded(snap);
          snap = trimmed;
          memSnapshots.set(key, snap);
          if (compacted) {
            snapshots.save(key, snap).catch(() => {});
          }
        }
      }
      if (!snap) return null;

      const verAtStart = dataVersion;
      const scopeRootKeys = new Set();
      // Only protect true top-level container roots from whole-root deletion (NOT leaf cache dirs or user folders)
      if (runtimeCtx.dataRoot) scopeRootKeys.add(pathKey(runtimeCtx.dataRoot));
      if (runtimeCtx.usersRoot) scopeRootKeys.add(pathKey(runtimeCtx.usersRoot));
      if (runtimeCtx.systemDir) scopeRootKeys.add(pathKey(runtimeCtx.systemDir));
      if (runtimeCtx.vaultPath) scopeRootKeys.add(pathKey(runtimeCtx.vaultPath));
      for (const w of runtimeCtx.workspaceRoots || []) scopeRootKeys.add(pathKey(w.path));
      if (!ident.isAdmin && ident.memberRoot) scopeRootKeys.add(pathKey(ident.memberRoot));
      for (const sc of snap.scopes || []) {
        let safeBytes = 0;
        let reviewBytes = 0;
        let keepBytes = 0;
        let totalBytes = 0;
        for (const tree of sc.trees || []) {
          tree.scopeId = sc.id;
          await annotateTreeAsync(tree, runtimeCtx, protections, cfg(), scopeRootKeys, aiAdvisor.cache);
          totalBytes += tree.size || 0;
          safeBytes += tree.stats?.safeBytes || 0;
          reviewBytes += tree.stats?.reviewBytes || 0;
          keepBytes += tree.stats?.keepBytes || 0;
        }
        sc.totalBytes = totalBytes;
        sc.stats = { safeBytes, reviewBytes, keepBytes };
      }
      annotatedVersionByOwner.set(key, verAtStart);
      return snap;
    })();

    inflightAnnotate.set(key, work);
    try {
      return await work;
    } finally {
      inflightAnnotate.delete(key);
    }
  }

  function summarizeSnapshot(snap) {
    if (!snap) return null;
    const driveTotals = {};
    let totalBytes = 0;
    let safeBytes = 0;
    let reviewBytes = 0;
    let keepBytes = 0;
    let totalFiles = 0;

    const scopesSummary = (snap.scopes || []).map((sc) => {
      totalBytes += sc.totalBytes || 0;
      safeBytes += sc.stats?.safeBytes || 0;
      reviewBytes += sc.stats?.reviewBytes || 0;
      keepBytes += sc.stats?.keepBytes || 0;
      for (const t of sc.trees || []) {
        totalFiles += t.fileCount || 0;
        const drv = driveOf(t.path);
        driveTotals[drv] = (driveTotals[drv] || 0) + (t.size || 0);
      }
      return {
        id: sc.id,
        name: sc.name,
        description: sc.description,
        totalBytes: sc.totalBytes || 0,
        stats: sc.stats || { safeBytes: 0, reviewBytes: 0, keepBytes: 0 },
        roots: (sc.trees || []).map((t) => ({
          path: t.path,
          name: t.name,
          size: t.size,
          fileCount: t.fileCount,
          mtimeMs: t.mtimeMs,
          stats: t.stats,
          tier: t.tier,
          hardLocked: t.hardLocked,
          protection: t.protection,
        })),
      };
    });

    return {
      scannedAt: snap.scannedAt,
      durationMs: snap.durationMs,
      totalBytes,
      totalFiles,
      safeBytes,
      reviewBytes,
      keepBytes,
      driveTotals,
      scopes: scopesSummary,
    };
  }

  // 1. GET /state
  ctx.route('GET', API_PREFIX + 'state', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;

    const runtimeCtx = getRuntimeCtx();
    const scopes = getScopesFor(ident, runtimeCtx);
    const snap = await getAnnotatedSnapshot(ident, runtimeCtx, scopes);
    const qInfo = await quarantine.listVisible(ident);
    const protList = protections.listVisible(ident);
    const mediaIdx = await loadMediaIndexFor(ident.ownerKey);
    const mediaSummary = mediaIdx
      ? {
          scannedAt: mediaIdx.scannedAt,
          totalCount: Object.values(mediaIdx.exactTotals || {}).reduce((s, x) => s + (x.count || 0), 0),
          totalBytes: Object.values(mediaIdx.exactTotals || {}).reduce((s, x) => s + (x.bytes || 0), 0),
          exactTotals: mediaIdx.exactTotals,
        }
      : null;

    const activeTasks = [...tasks.values()]
      .filter((t) => t.ownerKey === ident.ownerKey && t.status === 'running')
      .map((t) => t.toPublic());

    const pendingMigrationVerify = ident.isAdmin
      ? await getPendingMigrationVerify(resolveBackupDir(cfg())).catch(() => null)
      : null;

    ctx.http.json(res, 200, {
      user: {
        isAdmin: ident.isAdmin,
        userId: ident.userId,
        userName: ident.userName,
        memberRoot: ident.isAdmin ? '' : ident.memberRoot,
      },
      scopes: scopes.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        icon: s.icon,
        rootCount: (s.roots || []).length,
        roots: (s.roots || []).map((r) => ({ path: r.path, label: r.label })),
      })),
      snapshot: summarizeSnapshot(snap),
      mediaSummary,
      quarantineSummary: {
        quarantineDir: ident.isAdmin ? qInfo.quarantineDir : '',
        retentionDays: qInfo.retentionDays,
        count: qInfo.items.length,
        totalBytes: qInfo.totalBytes,
        autoPurgedCount: qInfo.autoPurgedCount,
      },
      protectionCount: protList.length,
      activeTasks,
      pendingMigrationVerify,
      config: ident.isAdmin
        ? {
            members: cfg().members !== false,
            quarantineDir: quarantine.rootDir(),
            quarantineDays: quarantine.retentionDays(),
            backupDir: resolveBackupDir(cfg()),
            includeDevCaches: cfg().includeDevCaches !== false,
            extraDirs: Array.isArray(cfg().extraDirs) ? cfg().extraDirs : [],
            staleDays: Number(cfg().staleDays) || 30,
            reviewSizeMB: Number(cfg().reviewSizeMB) || 200,
            aiProvider: String(cfg().aiProvider || 'bridge'),
            aiModel: String(cfg().aiModel || '').startsWith('custom:') ? 'claude-haiku-5-5' : String(cfg().aiModel || 'claude-haiku-5-5'),
            aiEffort: String(cfg().aiEffort || 'medium'),
            openaiBaseUrl: String(cfg().openaiBaseUrl || 'https://api.deepseek.com/v1'),
            openaiHasKey: Boolean(String(cfg().openaiApiKey || '').trim()),
            openaiModel: String(cfg().openaiModel || 'deepseek-chat'),
            aiDailyLimit: Number(cfg().aiDailyLimit ?? 50),
          }
        : null,
    });
  });

  // 2. POST /scan
  ctx.route('POST', API_PREFIX + 'scan', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    // Prevent overlapping scan tasks for the same user
    const existing = [...tasks.values()].find(
      (t) => t.ownerKey === ident.ownerKey && t.kind === 'scan' && t.status === 'running'
    );
    if (existing) {
      return ctx.http.json(res, 200, { task: existing.toPublic(), reused: true });
    }

    const runtimeCtx = getRuntimeCtx();
    const allScopes = discoverScopes(ident, runtimeCtx, cfg());
    const wantedIds = Array.isArray(body.scopeIds) && body.scopeIds.length > 0
      ? new Set(body.scopeIds)
      : null;

    const targetScopes = wantedIds
      ? allScopes.filter((s) => wantedIds.has(s.id))
      : allScopes;

    const task = createScanTask(ident.ownerKey);
    tasks.set(task.id, task);
    pruneOldTasks();

    // Run async scan in background (no await)
    (async () => {
      try {
        const prevSnap = memSnapshots.get(ident.ownerKey) || (await snapshots.load(ident.ownerKey));
        const prevMap = new Map((prevSnap?.scopes || []).map((s) => [s.id, s]));
        const nextScopes = [];

        for (const sc of allScopes) {
          if (task.controller.signal.aborted) break;
          if (wantedIds && !wantedIds.has(sc.id)) {
            const old = prevMap.get(sc.id);
            if (old) nextScopes.push(old);
            continue;
          }
          const trees = [];
          for (const rootInfo of sc.roots || []) {
            if (task.controller.signal.aborted) break;
            const tree = await scanRootTree(rootInfo, sc.id, task.controller.signal, task);
            if (tree) trees.push(tree);
          }
          nextScopes.push({
            id: sc.id,
            name: sc.name,
            description: sc.description,
            trees,
            totalBytes: trees.reduce((s, t) => s + (t.size || 0), 0),
          });
        }

        if (task.controller.signal.aborted) {
          task.status = 'cancelled';
          task.finishedAt = Date.now();
          return;
        }

        const newSnap = {
          version: 2,
          ownerKey: ident.ownerKey,
          scannedAt: Date.now(),
          durationMs: Date.now() - task.startedAt,
          scopes: nextScopes,
        };

        memSnapshots.set(ident.ownerKey, newSnap);
        annotatedVersionByOwner.delete(ident.ownerKey);
        bumpDataVersion();
        await snapshots.save(ident.ownerKey, newSnap);
        task.status = 'done';
        task.finishedAt = Date.now();
        task.currentPath = '';
        updatePluginStatus();
        ctx.log(`[${ident.userName}] 扫描完成：${task.scannedFiles} 文件，${formatBytes(task.totalBytes)}，耗时 ${newSnap.durationMs}ms`);
      } catch (e) {
        task.status = 'error';
        task.error = e?.message || String(e);
        task.finishedAt = Date.now();
        ctx.error(`[${ident.userName}] 扫描出错：${task.error}`);
      }
    })();

    ctx.http.json(res, 200, { task: task.toPublic() });
  });

  // 3. GET /task?id=... (Strictly isolated by ownerKey!)
  ctx.route('GET', API_PREFIX + 'task', (req, res, url) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const id = url.searchParams.get('id') || '';
    const task = tasks.get(id);
    if (!task || task.ownerKey !== ident.ownerKey) {
      return ctx.http.json(res, 404, { error: '未找到该任务或无权查看' });
    }
    ctx.http.json(res, 200, { task: task.toPublic() });
  });

  // 4. POST /task/cancel
  ctx.route('POST', API_PREFIX + 'task/cancel', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    const task = tasks.get(body.id);
    if (!task || task.ownerKey !== ident.ownerKey) {
      return ctx.http.json(res, 404, { error: '未找到该任务' });
    }
    if (task.controller && task.status === 'running') {
      task.controller.abort();
      task.status = 'cancelled';
      task.finishedAt = Date.now();
    }
    ctx.http.json(res, 200, { task: task.toPublic() });
  });

  // 5. GET /node?scope=...&path=...
  ctx.route('GET', API_PREFIX + 'node', async (req, res, url) => {
    const ident = requireIdent(req, res);
    if (!ident) return;

    const runtimeCtx = getRuntimeCtx();
    const scopes = getScopesFor(ident, runtimeCtx);
    const snap = await getAnnotatedSnapshot(ident, runtimeCtx, scopes);
    if (!snap) {
      return ctx.http.json(res, 200, { empty: true, node: null, breadcrumb: [] });
    }

    const reqPath = url.searchParams.get('path') || '';
    const reqScope = url.searchParams.get('scope') || 'all';

    // Virtual top-level overview when no specific path requested
    if (!reqPath) {
      const targetScopes = reqScope === 'all'
        ? snap.scopes
        : snap.scopes.filter((s) => s.id === reqScope);

      const children = [];
      let totalSize = 0;
      let totalFiles = 0;
      let safeBytes = 0;
      let reviewBytes = 0;
      let keepBytes = 0;

      if (targetScopes.length === 1 && (targetScopes[0].trees || []).length === 1) {
        const root = targetScopes[0].trees[0];
        return ctx.http.json(res, 200, {
          scopeId: targetScopes[0].id,
          scopeName: targetScopes[0].name,
          node: serializeNode(root),
          breadcrumb: [{ name: root.name, path: root.path }],
        });
      }

      for (const sc of targetScopes) {
        for (const t of sc.trees || []) {
          children.push(serializeNode(t, false));
          totalSize += t.size || 0;
          totalFiles += t.fileCount || 0;
          safeBytes += t.stats?.safeBytes || 0;
          reviewBytes += t.stats?.reviewBytes || 0;
          keepBytes += t.stats?.keepBytes || 0;
        }
      }
      children.sort((a, b) => b.size - a.size);

      return ctx.http.json(res, 200, {
        scopeId: reqScope,
        scopeName: reqScope === 'all' ? '全部扫描域' : (targetScopes[0]?.name || reqScope),
        virtualRoot: true,
        node: {
          path: '',
          name: reqScope === 'all' ? '全部扫描域总览' : (targetScopes[0]?.name || reqScope),
          isDir: true,
          size: totalSize,
          fileCount: totalFiles,
          tier: 'keep',
          hardLocked: true,
          stats: { safeBytes, reviewBytes, keepBytes },
          children,
        },
        breadcrumb: [],
      });
    }

    const np = normPath(reqPath);
    if (!isPathAllowedForIdent(np, ident, scopes)) {
      return ctx.http.json(res, 403, { error: '无权访问该路径' });
    }

    const found = findNodeInScopes(snap.scopes, np);
    if (found && (!found.node.folded || !found.node.isDir)) {
      return ctx.http.json(res, 200, {
        scopeId: found.scope.id,
        scopeName: found.scope.name,
        node: serializeNode(found.node),
        breadcrumb: found.breadcrumb,
      });
    }

    // Live single-level drilldown for folded dirs (e.g. deeper than depth 6 or inside node_modules)
    const scopeId = found?.scope?.id || (ident.isAdmin ? 'workspace' : 'my-workspace');
    const liveNode = await inspectSingleDirLive(np, scopeId);
    const scopeRootKeys = new Set();
    if (runtimeCtx.dataRoot) scopeRootKeys.add(pathKey(runtimeCtx.dataRoot));
    if (runtimeCtx.usersRoot) scopeRootKeys.add(pathKey(runtimeCtx.usersRoot));
    if (runtimeCtx.systemDir) scopeRootKeys.add(pathKey(runtimeCtx.systemDir));
    if (runtimeCtx.vaultPath) scopeRootKeys.add(pathKey(runtimeCtx.vaultPath));
    for (const w of runtimeCtx.workspaceRoots || []) scopeRootKeys.add(pathKey(w.path));
    if (!ident.isAdmin && ident.memberRoot) scopeRootKeys.add(pathKey(ident.memberRoot));
    annotateTree(liveNode, runtimeCtx, protections, cfg(), scopeRootKeys, aiAdvisor.cache);

    const breadcrumb = found?.breadcrumb || buildFallbackBreadcrumb(np, scopes);
    return ctx.http.json(res, 200, {
      scopeId,
      scopeName: found?.scope?.name || scopeId,
      liveDrill: true,
      node: serializeNode(liveNode),
      breadcrumb,
    });
  });

  // 6. GET /review?tier=...&scope=...&q=...&hideProtected=...
  ctx.route('GET', API_PREFIX + 'review', async (req, res, url) => {
    const ident = requireIdent(req, res);
    if (!ident) return;

    const runtimeCtx = getRuntimeCtx();
    const scopes = getScopesFor(ident, runtimeCtx);
    const snap = await getAnnotatedSnapshot(ident, runtimeCtx, scopes);
    if (!snap) {
      return ctx.http.json(res, 200, { items: [], counts: { safe: 0, review: 0, totalBytes: 0 } });
    }

    const tier = url.searchParams.get('tier') || 'all';
    const scopeId = url.searchParams.get('scope') || 'all';
    const query = url.searchParams.get('q') || '';
    const hideProtected = url.searchParams.get('hideProtected') === '1';

    const items = collectActionableItems(snap.scopes, { tier, scopeId, hideProtected, query });
    const safeBytes = items.filter((i) => i.tier === 'safe').reduce((s, i) => s + i.size, 0);
    const reviewBytes = items.filter((i) => i.tier === 'review').reduce((s, i) => s + i.size, 0);

    ctx.http.json(res, 200, {
      items,
      counts: {
        total: items.length,
        safe: items.filter((i) => i.tier === 'safe').length,
        review: items.filter((i) => i.tier === 'review').length,
        safeBytes,
        reviewBytes,
      },
    });
  });

  // 7. Protection CRUD
  ctx.route('GET', API_PREFIX + 'protections', (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    ctx.http.json(res, 200, { items: protections.listVisible(ident) });
  });

  ctx.route('POST', API_PREFIX + 'protect', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const rule = protections.addOrUpdate(ident, body);
      bumpDataVersion();
      updatePluginStatus();
      ctx.http.json(res, 200, { rule });
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  ctx.route('POST', API_PREFIX + 'unprotect', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const removed = protections.remove(ident, body);
      bumpDataVersion();
      updatePluginStatus();
      ctx.http.json(res, 200, { removed });
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 8. POST /clean (Async safe quarantine or permanent delete)
  ctx.route('POST', API_PREFIX + 'clean', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    const paths = Array.isArray(body.paths) ? body.paths : [];
    if (paths.length === 0) {
      return ctx.http.json(res, 400, { error: '请先选择要清理的文件或文件夹' });
    }

    const runtimeCtx = getRuntimeCtx();
    const scopes = getScopesFor(ident, runtimeCtx);
    const task = createCleanTask(ident.ownerKey, Boolean(body.permanent));
    tasks.set(task.id, task);
    pruneOldTasks();

    (async () => {
      try {
        await quarantine.executeCleanTask(task, ident, body, { scopes, protections });
        // Update cached snapshot so UI reflects cleaned items immediately
        const removedKeys = new Set(task.succeeded.map((s) => pathKey(s.path)));
        if (removedKeys.size > 0) {
          const snap = memSnapshots.get(ident.ownerKey) || (await snapshots.load(ident.ownerKey));
          if (snap) {
            removePathsFromSnapshot(snap, removedKeys);
            memSnapshots.set(ident.ownerKey, snap);
            annotatedVersionByOwner.delete(ident.ownerKey);
            bumpDataVersion();
            await snapshots.save(ident.ownerKey, snap);
          }
          const mIdx = memMediaIndex.get(ident.ownerKey) || (await mediaStore.load(ident.ownerKey));
          if (mIdx) {
            removePathsFromMediaIndex(mIdx, removedKeys);
            memMediaIndex.set(ident.ownerKey, mIdx);
            await mediaStore.save(ident.ownerKey, mIdx);
          }
        }
        updatePluginStatus();
        ctx.log(
          `[${ident.userName}] 清理完成（${task.permanent ? '永久删除' : '移入隔离区'}）：成功 ${task.succeeded.length} 项（${formatBytes(task.freedBytes)}），失败 ${task.failed.length} 项`
        );
      } catch (e) {
        task.status = 'error';
        task.error = e?.message || String(e);
        task.finishedAt = Date.now();
        ctx.error(`[${ident.userName}] 清理任务异常：${task.error}`);
      }
    })();

    ctx.http.json(res, 200, { task: task.toPublic() });
  });

  // 9. Quarantine endpoints
  ctx.route('GET', API_PREFIX + 'quarantine', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    try {
      const data = await quarantine.listVisible(ident);
      ctx.http.json(res, 200, data);
    } catch (e) {
      ctx.http.json(res, 500, { error: e?.message || String(e) });
    }
  });

  ctx.route('POST', API_PREFIX + 'quarantine/restore', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const result = await quarantine.restoreItem(ident, body);
      updatePluginStatus();
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  ctx.route('POST', API_PREFIX + 'quarantine/purge', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const result = await quarantine.purgeItems(ident, body);
      updatePluginStatus();
      ctx.log(`[${ident.userName}] 彻底清空隔离项：${result.deletedCount} 项（${formatBytes(result.freedBytes)}）`);
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 10. POST /ai-analyze (Admin-only on-demand AI semantic diagnosis)
  ctx.route('POST', API_PREFIX + 'ai-analyze', async (req, res) => {
    const ident = requireIdent(req, res, true); // adminOnly!
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    const targetPath = normPath(body.path);
    if (!targetPath || !existsAnySync(targetPath)) {
      return ctx.http.json(res, 400, { error: '目标路径不存在' });
    }

    const runtimeCtx = getRuntimeCtx();
    const scopes = getScopesFor(ident, runtimeCtx);
    if (!isPathAllowedForIdent(targetPath, ident, scopes)) {
      return ctx.http.json(res, 403, { error: '路径不在扫描域范围内' });
    }

    const snap = await getAnnotatedSnapshot(ident, runtimeCtx, scopes);
    const found = snap ? findNodeInScopes(snap.scopes, targetPath) : null;

    try {
      const result = await aiAdvisor.analyze(targetPath, found?.node || null, runtimeCtx, Boolean(body.force));
      if (found?.node) {
        found.node.ai = result;
        found.node.aiAnalyzedAt = result.analyzedAt || Date.now();
      }
      ctx.http.json(res, 200, { path: targetPath, ai: result });
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 10b. GET /models (Admin-only: returns custom model-hub/provider models + builtin Claude models)
  ctx.route('GET', API_PREFIX + 'models', (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    ctx.http.json(res, 200, discoverAllModels(dataRoot));
  });

  // 10c. POST /open-folder (Admin-only: open target folder or reveal file in host OS file manager)
  ctx.route('POST', API_PREFIX + 'open-folder', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    const rawPath = normPath(body.path);
    if (!rawPath) {
      return ctx.http.json(res, 400, { error: '路径不能为空' });
    }

    const runtimeCtx = getRuntimeCtx();
    const scopes = getScopesFor(ident, runtimeCtx);
    const qRoot = quarantine.rootDir();
    const inAllowed =
      isPathAllowedForIdent(rawPath, ident, scopes) ||
      (qRoot && within(qRoot, rawPath)) ||
      protections.listAll().some((r) => r.path && within(r.path, rawPath));

    if (!inAllowed) {
      return ctx.http.json(res, 403, { error: '路径不在允许打开的范围内' });
    }

    let openTarget = rawPath;
    let isDir = false;
    let exists = false;
    try {
      const st = await fsp.lstat(toFsPath(rawPath));
      exists = true;
      isDir = st.isDirectory();
    } catch {
      // If file/folder was moved (e.g. checking original parent from quarantine), fall back to parent dir
      const parent = normPath(path.dirname(rawPath));
      if (parent && existsDirSync(parent)) {
        openTarget = parent;
        exists = true;
        isDir = true;
      }
    }

    if (!exists) {
      return ctx.http.json(res, 404, { error: '目标文件或文件夹已不存在' });
    }

    try {
      const revealInParent = Boolean(body.reveal) || !isDir;
      if (process.platform === 'win32') {
        if (revealInParent) {
          const safeArg = `/select,"${openTarget.replace(/"/g, '')}"`;
          const child = spawn('explorer.exe', [safeArg], {
            detached: true,
            stdio: 'ignore',
            windowsVerbatimArguments: true,
          });
          child.unref();
        } else {
          const child = spawn('explorer.exe', [openTarget], {
            detached: true,
            stdio: 'ignore',
          });
          child.unref();
        }
      } else if (process.platform === 'darwin') {
        const args = revealInParent ? ['-R', openTarget] : [openTarget];
        const child = spawn('open', args, { detached: true, stdio: 'ignore' });
        child.unref();
      } else {
        const dirToOpen = isDir ? openTarget : path.dirname(openTarget);
        const child = spawn('xdg-open', [dirToOpen], { detached: true, stdio: 'ignore' });
        child.unref();
      }
      ctx.http.json(res, 200, { ok: true, opened: openTarget, isDir, revealed: revealInParent });
    } catch (e) {
      ctx.http.json(res, 500, { error: `打开资源管理器失败：${e?.message || e}` });
    }
  });

  // 10d. Media Retrieval & Category Cleanup endpoints (WeChat-style media cleanup)
  async function loadMediaIndexFor(ownerKey) {
    let idx = memMediaIndex.get(ownerKey);
    if (!idx) {
      idx = await mediaStore.load(ownerKey);
      if (idx) memMediaIndex.set(ownerKey, idx);
    }
    return idx;
  }

  ctx.route('POST', API_PREFIX + 'media-scan', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    const existing = [...tasks.values()].find(
      (t) => t.ownerKey === ident.ownerKey && t.kind === 'media-scan' && t.status === 'running'
    );
    if (existing) {
      return ctx.http.json(res, 200, { task: existing.toPublic(), reused: true });
    }

    const runtimeCtx = getRuntimeCtx(true);
    const allScopes = getScopesFor(ident, runtimeCtx, true);
    const wantedIds = Array.isArray(body.scopeIds) && body.scopeIds.length > 0 ? new Set(body.scopeIds) : null;
    const targetScopes = wantedIds ? allScopes.filter((s) => wantedIds.has(s.id)) : allScopes;

    const task = createMediaScanTask(ident.ownerKey);
    tasks.set(task.id, task);
    pruneOldTasks();

    (async () => {
      try {
        const result = await scanMediaAcrossScopes(targetScopes, runtimeCtx, task.controller.signal, task);
        if (task.controller.signal.aborted) {
          task.status = 'cancelled';
          task.finishedAt = Date.now();
          return;
        }
        // If partial scope scan, merge with existing other scopes
        let finalIndex = result;
        if (wantedIds) {
          const prev = await loadMediaIndexFor(ident.ownerKey);
          if (prev && Array.isArray(prev.items)) {
            const kept = prev.items.filter((it) => !wantedIds.has(it.scopeId));
            const mergedItems = [...kept, ...result.items];
            const totals = {
              image: { count: 0, bytes: 0 },
              video: { count: 0, bytes: 0 },
              audio: { count: 0, bytes: 0 },
              archive: { count: 0, bytes: 0 },
            };
            for (const it of mergedItems) {
              if (totals[it.category]) {
                totals[it.category].count++;
                totals[it.category].bytes += it.size || 0;
              }
            }
            finalIndex = {
              version: 1,
              scannedAt: Date.now(),
              durationMs: result.durationMs,
              exactTotals: totals,
              items: mergedItems,
            };
          }
        }
        memMediaIndex.set(ident.ownerKey, finalIndex);
        await mediaStore.save(ident.ownerKey, finalIndex);
        task.status = 'done';
        task.finishedAt = Date.now();
        task.currentPath = '';
        ctx.log(`[${ident.userName}] 媒体检索完成：命中 ${task.matchedFiles} 个媒体/压缩包（${formatBytes(task.totalBytes)}），耗时 ${finalIndex.durationMs}ms`);
      } catch (e) {
        task.status = 'error';
        task.error = e?.message || String(e);
        task.finishedAt = Date.now();
        ctx.error(`[${ident.userName}] 媒体检索异常：${task.error}`);
      }
    })();

    ctx.http.json(res, 200, { task: task.toPublic() });
  });

  ctx.route('GET', API_PREFIX + 'media', async (req, res, url) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const idx = await loadMediaIndexFor(ident.ownerKey);
    if (!idx) {
      return ctx.http.json(res, 200, { empty: true, items: [], summary: null, totalMatched: 0 });
    }
    const data = queryMediaIndex(idx, protections, aiAdvisor.cache, {
      category: url.searchParams.get('category') || 'all',
      scopeId: url.searchParams.get('scope') || 'all',
      minDays: Number(url.searchParams.get('minDays') || 0),
      minSizeMB: Number(url.searchParams.get('minSizeMB') || 0),
      q: url.searchParams.get('q') || '',
      hideProtected: url.searchParams.get('hideProtected') === '1',
      sort: url.searchParams.get('sort') || 'size_desc',
      offset: Number(url.searchParams.get('offset') || 0),
      limit: Number(url.searchParams.get('limit') || 120),
    });
    ctx.http.json(res, 200, { empty: false, ...data });
  });

  ctx.route('POST', API_PREFIX + 'media/category-items', async (req, res) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    const idx = await loadMediaIndexFor(ident.ownerKey);
    if (!idx) {
      return ctx.http.json(res, 200, { items: [], totalBytes: 0, totalCount: 0 });
    }
    const data = queryMediaIndex(idx, protections, aiAdvisor.cache, {
      category: body.category || 'all',
      scopeId: body.scopeId || 'all',
      minDays: Number(body.minDays || 0),
      minSizeMB: Number(body.minSizeMB || 0),
      q: body.q || '',
      hideProtected: true, // category bulk select NEVER picks protected items
      sort: body.sort || 'size_desc',
      offset: 0,
      limit: 1500,
    });
    const cleanable = data.items.filter((it) => {
      if (it.hardLocked || it.protection?.adminLocked) return false;
      if (it.protection?.memberLocked && !ident.isAdmin) return false;
      return true;
    });
    const totalBytes = cleanable.reduce((s, it) => s + (it.size || 0), 0);
    ctx.http.json(res, 200, {
      items: cleanable,
      totalCount: cleanable.length,
      totalBytes,
      truncated: data.hasMore,
    });
  });

  ctx.route('GET', API_PREFIX + 'media-preview', async (req, res, url) => {
    const ident = requireIdent(req, res);
    if (!ident) return;
    const targetPath = normPath(url.searchParams.get('path') || '');
    if (!targetPath) return ctx.http.text(res, 400, '缺少路径');

    const ext = path.extname(targetPath).toLowerCase();
    const mime = PREVIEW_MIME[ext];
    if (!mime) return ctx.http.text(res, 415, '该类型不支持预览');

    const runtimeCtx = getRuntimeCtx();
    const scopes = getScopesFor(ident, runtimeCtx);
    if (!isPathAllowedForIdent(targetPath, ident, scopes)) {
      return ctx.http.text(res, 403, '无权预览该文件');
    }

    // Refuse previewing anything inside hard-locked system dirs
    const tk = pathKey(targetPath);
    for (const h of runtimeCtx.hardLockedEntries || []) {
      if (tk === h.pathKey || within(h.path, targetPath)) {
        return ctx.http.text(res, 403, '系统保护文件不支持预览');
      }
    }

    let st;
    try {
      st = await fsp.lstat(toFsPath(targetPath));
    } catch {
      return ctx.http.text(res, 404, '文件已不存在');
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return ctx.http.text(res, 404, '不是可预览的文件');
    }

    // Limit raw image thumbnail fetch to 25MB to avoid memory spikes
    if (mime.startsWith('image/') && st.size > 25 * 1024 * 1024) {
      return ctx.http.text(res, 413, '图片超过 25MB，请点「打开位置」查看原图');
    }

    const total = st.size;
    const range = req.headers?.range;
    if (range && /^bytes=\d*-\d*$/.test(range)) {
      const [sStr, eStr] = range.replace(/^bytes=/, '').split('-');
      const start = sStr ? parseInt(sStr, 10) : 0;
      const end = eStr ? Math.min(total - 1, parseInt(eStr, 10)) : Math.min(total - 1, start + 2 * 1024 * 1024 - 1);
      if (start >= total || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      res.writeHead(206, {
        'Content-Type': mime,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Cache-Control': 'private, max-age=300',
      });
      fs.createReadStream(toFsPath(targetPath), { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': total,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=300',
      });
      fs.createReadStream(toFsPath(targetPath)).pipe(res);
    }
  });

  // 11. POST /config (Admin quick settings update with validation)
  ctx.route('POST', API_PREFIX + 'config', async (req, res) => {
    const ident = requireIdent(req, res, true); // adminOnly!
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    try {
      const patch = {};
      if (typeof body.quarantineDir === 'string') {
        const runtimeCtx = getRuntimeCtx();
        patch.quarantineDir = validateQuarantineDir(body.quarantineDir, runtimeCtx);
      }
      if (typeof body.backupDir === 'string') {
        const runtimeCtx = getRuntimeCtx();
        patch.backupDir = validateBackupDir(body.backupDir, runtimeCtx);
      }
      if (body.quarantineDays !== undefined) {
        patch.quarantineDays = Math.max(1, Math.min(90, Math.round(Number(body.quarantineDays) || 7)));
      }
      if (typeof body.includeDevCaches === 'boolean') {
        patch.includeDevCaches = body.includeDevCaches;
      }
      if (typeof body.members === 'boolean') {
        patch.members = body.members;
      }
      if (Array.isArray(body.extraDirs)) {
        patch.extraDirs = body.extraDirs
          .map((s) => normPath(String(s || '')))
          .filter(Boolean)
          .slice(0, 30);
      }
      if (body.staleDays !== undefined) {
        patch.staleDays = Math.max(3, Math.min(365, Math.round(Number(body.staleDays) || 30)));
      }
      if (body.reviewSizeMB !== undefined) {
        patch.reviewSizeMB = Math.max(10, Math.min(10240, Math.round(Number(body.reviewSizeMB) || 200)));
      }
      if (typeof body.aiProvider === 'string') {
        patch.aiProvider = body.aiProvider === 'openai' ? 'openai' : 'bridge';
      }
      if (typeof body.aiModel === 'string') {
        const m = body.aiModel.trim().slice(0, 160);
        patch.aiModel = m.startsWith('custom:') ? 'claude-haiku-5-5' : m;
      }
      if (typeof body.aiEffort === 'string') {
        const eff = body.aiEffort.trim();
        patch.aiEffort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(eff) ? eff : 'medium';
      }
      if (typeof body.openaiBaseUrl === 'string') {
        patch.openaiBaseUrl = body.openaiBaseUrl.trim().slice(0, 260);
      }
      if (typeof body.openaiApiKey === 'string' && body.openaiApiKey !== '••••••••') {
        patch.openaiApiKey = body.openaiApiKey.trim().slice(0, 260);
      }
      if (typeof body.openaiModel === 'string') {
        patch.openaiModel = body.openaiModel.trim().slice(0, 120);
      }
      if (body.aiDailyLimit !== undefined) {
        patch.aiDailyLimit = Math.max(0, Math.min(500, Math.round(Number(body.aiDailyLimit) || 50)));
      }

      await ctx.setConfig(patch);
      bumpDataVersion();
      updatePluginStatus();
      ctx.http.json(res, 200, { ok: true, config: ctx.config });
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 12. GET /fs-browse (Visual server folder picker; admin = full disk, member = own sandbox only)
  ctx.route('GET', API_PREFIX + 'fs-browse', async (req, res, url) => {
    const ident = requireIdent(req, res);
    if (!ident) return;

    try {
      const runtimeCtx = getRuntimeCtx();
      const rawPath = String(url.searchParams.get('path') || '').trim();

      if (!ident.isAdmin) {
        const root = ident.memberRoot;
        if (!root || !existsDirSync(root)) {
          return ctx.http.json(res, 400, { error: '未找到你的个人工作空间目录' });
        }
        let target = rawPath ? normPath(rawPath) : root;
        if (!within(root, target)) target = root;
        while (target && !existsDirSync(target) && within(root, path.dirname(target))) {
          const up = normPath(path.dirname(target));
          if (pathKey(up) === pathKey(target)) break;
          target = up;
        }
        if (!within(root, target) || !existsDirSync(target)) target = root;

        const dirs = await listSubdirsSafe(target);
        const parent = pathKey(target) === pathKey(root) ? '' : normPath(path.dirname(target));
        return ctx.http.json(res, 200, {
          isAdmin: false,
          current: target,
          parent,
          breadcrumbs: buildPathBreadcrumbs(target, root, `我的工作空间 (${ident.userName})`),
          drives: [],
          shortcuts: [{ label: '我的工作空间', path: root }],
          dirs,
        });
      }

      // Admin mode: detect drives & helpful shortcuts
      const drives = await detectDrives();
      const shortcuts = [];
      const seenSc = new Set();
      const addSc = (label, p) => {
        const np = normPath(p);
        if (!np || !existsDirSync(np)) return;
        const k = pathKey(np);
        if (seenSc.has(k)) return;
        seenSc.add(k);
        shortcuts.push({ label, path: np });
      };
      for (const w of runtimeCtx.workspaceRoots || []) addSc(`工作空间 (${w.name})`, w.path);
      if (runtimeCtx.dataRoot) addSc('Bridge 数据目录', runtimeCtx.dataRoot);
      if (runtimeCtx.usersRoot) addSc('注册用户目录', runtimeCtx.usersRoot);
      addSc('用户主目录', os.homedir());
      if (existsDirSync(quarantine.rootDir())) addSc('当前隔离区', quarantine.rootDir());
      if (existsDirSync(resolveBackupDir(cfg()))) addSc('服务备份目录', resolveBackupDir(cfg()));

      if (!rawPath) {
        return ctx.http.json(res, 200, {
          isAdmin: true,
          current: '',
          parent: '',
          breadcrumbs: [],
          drives,
          shortcuts,
          dirs: drives.map((d) => ({ name: d.label, path: d.path, isDrive: true })),
        });
      }

      // Walk up to nearest existing directory if initial path doesn't exist yet (e.g. uncreated quarantine dir)
      let target = normPath(rawPath);
      while (target && !existsDirSync(target)) {
        const up = normPath(path.dirname(target));
        if (!up || pathKey(up) === pathKey(target)) {
          target = '';
          break;
        }
        target = up;
      }

      if (!target) {
        return ctx.http.json(res, 200, {
          isAdmin: true,
          current: '',
          parent: '',
          breadcrumbs: [],
          drives,
          shortcuts,
          dirs: drives.map((d) => ({ name: d.label, path: d.path, isDrive: true })),
        });
      }

      const dirs = await listSubdirsSafe(target);
      const parent = isDriveRoot(target) ? '' : normPath(path.dirname(target));
      ctx.http.json(res, 200, {
        isAdmin: true,
        current: target,
        parent,
        breadcrumbs: buildPathBreadcrumbs(target, '', ''),
        drives,
        shortcuts,
        dirs,
      });
    } catch (e) {
      ctx.http.json(res, 500, { error: e?.message || String(e) });
    }
  });

  // 13. POST /fs-mkdir (Admin-only subfolder creation inside picker)
  ctx.route('POST', API_PREFIX + 'fs-mkdir', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    const parent = normPath(body.parent);
    const name = String(body.name || '').trim();
    if (!parent || !existsDirSync(parent)) {
      return ctx.http.json(res, 400, { error: '请先进入一个有效的父目录' });
    }
    if (!name || name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name) || name.length > 100) {
      return ctx.http.json(res, 400, { error: '文件夹名称不合法（不能包含 \\ / : * ? " < > |）' });
    }

    const full = normPath(path.join(parent, name));
    try {
      await fsp.mkdir(toFsPath(full), { recursive: true });
      ctx.http.json(res, 200, { path: full, name });
    } catch (e) {
      ctx.http.json(res, 400, { error: `创建目录失败：${e?.message || e}` });
    }
  });

  // ── 14. Bridge Core Backup & Cross-Machine Migration (STRICTLY ADMIN/HOST ONLY!) ──

  // 14a. GET /backup/overview
  ctx.route('GET', API_PREFIX + 'backup/overview', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    try {
      const backupDir = resolveBackupDir(cfg());
      const backups = await listBackups(backupDir);
      const activeBackupTask = [...tasks.values()]
        .find((t) => t.ownerKey === ident.ownerKey && t.kind === 'backup' && t.status === 'running')
        ?.toPublic() || null;

      ctx.http.json(res, 200, {
        backupDir,
        backupDirExists: existsDirSync(backupDir),
        defaultOptions: DEFAULT_BACKUP_OPTIONS,
        moduleDefs: BACKUP_MODULE_DEFS,
        backups,
        activeBackupTask,
      });
    } catch (e) {
      ctx.http.json(res, 500, { error: e?.message || String(e) });
    }
  });

  // 14b. POST /backup/dry-run
  ctx.route('POST', API_PREFIX + 'backup/dry-run', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    try {
      const runtimeCtx = getRuntimeCtx(true);
      const preview = await runBackupDryRun(body.options || body, runtimeCtx, cfg());
      ctx.http.json(res, 200, preview);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 14c. POST /backup/create
  ctx.route('POST', API_PREFIX + 'backup/create', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    const existing = [...tasks.values()].find(
      (t) => t.ownerKey === ident.ownerKey && t.kind === 'backup' && t.status === 'running'
    );
    if (existing) {
      return ctx.http.json(res, 200, { task: existing.toPublic(), reused: true });
    }

    const opts = body.options || {};
    const mode = opts.mode === 'sanitized' ? 'sanitized' : 'encrypted';
    const passphrase = String(body.passphrase || '');
    if (mode === 'encrypted' && passphrase.length < 4) {
      return ctx.http.json(res, 400, { error: '加密完整模式请设置至少 4 位还原口令' });
    }

    try {
      const runtimeCtx = getRuntimeCtx(true);
      validateBackupDir(resolveBackupDir(cfg()), runtimeCtx);

      const task = createBackupTask(ident.ownerKey, mode);
      tasks.set(task.id, task);
      pruneOldTasks();

      (async () => {
        try {
          const result = await executeBackupTask(task, {
            options: opts,
            passphrase,
            note: body.note || '',
            runtimeCtx,
            cfg: cfg(),
          });
          if (result) {
            ctx.log(`[服务备份] 备份完成：${result.id}（${result.mode}，${result.summaryText}）`);
          }
        } catch (e) {
          task.status = 'error';
          task.error = e?.message || String(e);
          task.finishedAt = Date.now();
          ctx.error(`[服务备份] 备份失败：${task.error}`);
        }
      })();

      ctx.http.json(res, 200, { task: task.toPublic() });
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 14d. GET /backup/inspect?id=...
  ctx.route('GET', API_PREFIX + 'backup/inspect', async (req, res, url) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const id = url.searchParams.get('id') || '';
    try {
      const detail = await inspectBackupDetail(resolveBackupDir(cfg()), id, getRuntimeCtx(), cfg());
      ctx.http.json(res, 200, detail);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 14e. POST /backup/verify
  ctx.route('POST', API_PREFIX + 'backup/verify', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const result = await verifyBackupById(resolveBackupDir(cfg()), body.id, String(body.passphrase || ''));
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 14f. GET /backup/download?id=...
  ctx.route('GET', API_PREFIX + 'backup/download', async (req, res, url) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const id = String(url.searchParams.get('id') || '').trim();
    try {
      const zipBuf = await buildBackupZipBuffer(resolveBackupDir(cfg()), id);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': String(zipBuf.length),
        'Content-Disposition': `attachment; filename="${id}.zip"`,
        'Cache-Control': 'no-store',
      });
      res.end(zipBuf);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 14g. POST /backup/delete
  ctx.route('POST', API_PREFIX + 'backup/delete', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const result = await deleteBackupById(resolveBackupDir(cfg()), body.id);
      ctx.log(`[服务备份] 已删除历史备份：${body.id}`);
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 14h. POST /backup/open-dir
  ctx.route('POST', API_PREFIX + 'backup/open-dir', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;

    try {
      const backupRoot = resolveBackupDir(cfg());
      const target = body.id ? resolveSafeBackupItemDir(backupRoot, body.id) : backupRoot;
      if (!existsDirSync(target)) {
        await fsp.mkdir(toFsPath(target), { recursive: true });
      }
      if (IS_WIN) {
        const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
      } else {
        const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
        const child = spawn(cmd, [target], { detached: true, stdio: 'ignore' });
        child.unref();
      }
      ctx.http.json(res, 200, { ok: true, path: target });
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // ── 15. Space Path Cross-Drive Migration (STRICTLY ADMIN/HOST ONLY!) ──

  // 15a. GET /migration/overview
  ctx.route('GET', API_PREFIX + 'migration/overview', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    try {
      const runtimeCtx = getRuntimeCtx(true);
      const overview = await getMigrationOverview(runtimeCtx, cfg(), tasks);
      ctx.http.json(res, 200, overview);
    } catch (e) {
      ctx.http.json(res, 500, { error: e?.message || String(e) });
    }
  });

  function extractMigrationPlanInput(body) {
    if (!body || typeof body !== 'object') return null;
    if (body.plan && typeof body.plan === 'object') return body.plan;
    if (
      Object.prototype.hasOwnProperty.call(body, 'migrateUsers') ||
      Object.prototype.hasOwnProperty.call(body, 'migratePlugins') ||
      Object.prototype.hasOwnProperty.call(body, 'migrateAdmin')
    ) {
      return body;
    }
    return null;
  }

  // 15b. POST /migration/preflight
  ctx.route('POST', API_PREFIX + 'migration/preflight', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const runtimeCtx = getRuntimeCtx(true);
      const planInput = extractMigrationPlanInput(body) || {};
      const result = await runMigrationPreflight(planInput, runtimeCtx, cfg());
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 15c. POST /migration/generate
  ctx.route('POST', API_PREFIX + 'migration/generate', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const runtimeCtx = getRuntimeCtx(true);
      const result = await createOrUpdateMigrationBundle(
        {
          migrationId: body.migrationId || body.id || '',
          plan: extractMigrationPlanInput(body),
          note: body.note,
        },
        runtimeCtx,
        cfg()
      );
      bumpDataVersion();
      ctx.log(`[空间迁移] 已生成冷切换脚本包：${result.migration?.id || ''}（${result.bundleDir || ''}）`);
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 15d. POST /migration/presync
  ctx.route('POST', API_PREFIX + 'migration/presync', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const runtimeCtx = getRuntimeCtx(true);
      const result = await startPresyncTask(
        ident.ownerKey,
        {
          migrationId: body.migrationId || body.id || '',
          plan: extractMigrationPlanInput(body),
          note: body.note,
        },
        runtimeCtx,
        cfg(),
        tasks,
        {
          onDone: (r) => {
            bumpDataVersion();
            updatePluginStatus();
            ctx.log(`[空间迁移] 在线热预同步完成：${r?.id || ''}（${r?.summaryText || ''}）`);
          },
          onError: (err) => {
            ctx.error(`[空间迁移] 在线热预同步失败：${err?.message || err}`);
          },
        }
      );
      pruneOldTasks();
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 15e. POST /migration/verify
  ctx.route('POST', API_PREFIX + 'migration/verify', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const runtimeCtx = getRuntimeCtx(true);
      const result = await verifyMigrationAfterRestart(body.id, runtimeCtx, cfg());
      bumpDataVersion();
      updatePluginStatus();
      ctx.log(`[空间迁移] 重启后验收完成：${body.id}（ok=${Boolean(result?.ok)}）`);
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 15f. POST /migration/commit
  ctx.route('POST', API_PREFIX + 'migration/commit', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const runtimeCtx = getRuntimeCtx(true);
      const result = await commitMigration(body.id, runtimeCtx, cfg());
      bumpDataVersion();
      updatePluginStatus();
      ctx.log(`[空间迁移] 已确认留档：${body.id}`);
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 15g. POST /migration/cleanup-old
  ctx.route('POST', API_PREFIX + 'migration/cleanup-old', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const runtimeCtx = getRuntimeCtx(true);
      const result = await startCleanupOldTask(
        ident.ownerKey,
        body.id,
        body.confirmText,
        runtimeCtx,
        cfg(),
        tasks,
        {
          onDone: (r) => {
            bumpDataVersion();
            updatePluginStatus();
            ctx.log(`[空间迁移] 冻结旧目录释放完成：${r?.id || body.id}（${r?.summaryText || ''}）`);
          },
          onError: (err) => {
            ctx.error(`[空间迁移] 冻结旧目录释放失败：${err?.message || err}`);
          },
        }
      );
      pruneOldTasks();
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 15h. POST /migration/open-dir
  ctx.route('POST', API_PREFIX + 'migration/open-dir', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const backupRoot = resolveBackupDir(cfg());
      const target = body.id
        ? resolveSafeMigrationDir(backupRoot, body.id)
        : resolveMigrationsRoot(backupRoot);
      if (!existsDirSync(target)) {
        if (body.id) {
          return ctx.http.json(res, 404, { error: '未找到该迁移任务的脚本包目录' });
        }
        await fsp.mkdir(toFsPath(target), { recursive: true });
      }
      if (IS_WIN) {
        const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
      } else {
        const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
        const child = spawn(cmd, [target], { detached: true, stdio: 'ignore' });
        child.unref();
      }
      ctx.http.json(res, 200, { ok: true, path: target });
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // 15i. POST /migration/delete-record
  ctx.route('POST', API_PREFIX + 'migration/delete-record', async (req, res) => {
    const ident = requireIdent(req, res, true);
    if (!ident) return;
    const body = await readBody(req, res);
    if (!body) return;
    try {
      const result = await deleteMigrationRecord(body.id, cfg());
      bumpDataVersion();
      updatePluginStatus();
      ctx.log(`[空间迁移] 已删除迁移记录：${body.id}`);
      ctx.http.json(res, 200, result);
    } catch (e) {
      ctx.http.json(res, 400, { error: e?.message || String(e) });
    }
  });

  // Lazy startup expiry check (no recurring background timers)
  quarantine.purgeExpired().then((r) => {
    if (r.purgedCount > 0) {
      ctx.log(`启动时自动清空 ${r.purgedCount} 条到期隔离项，释放 ${formatBytes(r.purgedBytes)}`);
    }
  }).catch(() => {});

  ctx.onDispose(() => {
    for (const t of tasks.values()) {
      if (t.controller && t.status === 'running') {
        try { t.controller.abort(); } catch {}
      }
    }
  });

  const bootModels = discoverAllModels(dataRoot);
  ctx.log(`维护中心插件已就绪（隔离区：${quarantine.rootDir()}，备份目录：${resolveBackupDir(cfg())}，成员可用：${appWho === 'members'}，已识别自定义模型：${bootModels.custom.length} 个）`);
}

function serializeNode(node, includeChildren = true) {
  const out = {
    path: node.path,
    name: node.name,
    isDir: Boolean(node.isDir),
    scopeId: node.scopeId || '',
    size: node.size || 0,
    fileCount: node.fileCount || 0,
    dirCount: node.dirCount || 0,
    mtimeMs: node.mtimeMs || 0,
    ageDays: node.ageDays || 0,
    folded: Boolean(node.folded),
    accessDenied: Boolean(node.accessDenied),
    omittedCount: node.omittedCount || 0,
    omittedBytes: node.omittedBytes || 0,
    tier: node.tier || 'keep',
    rawTier: node.rawTier || 'keep',
    ruleId: node.ruleId || '',
    reason: node.reason || '',
    canRebuild: Boolean(node.canRebuild),
    hardLocked: Boolean(node.hardLocked),
    hardLockReason: node.hardLockReason || '',
    protection: node.protection || null,
    ai: node.ai || null,
    aiAnalyzedAt: node.aiAnalyzedAt || null,
    stats: node.stats || null,
  };
  if (includeChildren && node.isDir) {
    out.children = (node.children || []).map((c) => serializeNode(c, false));
  }
  return out;
}

function buildFallbackBreadcrumb(targetPath, scopes) {
  for (const sc of scopes) {
    for (const r of sc.roots || []) {
      const rp = normPath(r.path);
      const np = normPath(targetPath);
      if (pathKey(np).startsWith(pathKey(rp))) {
        const rel = path.relative(rp, np);
        const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
        const trail = [{ name: r.label || path.basename(rp), path: rp }];
        let cur = rp;
        for (const p of parts) {
          cur = path.join(cur, p);
          trail.push({ name: p, path: cur });
        }
        return trail;
      }
    }
  }
  return [{ name: path.basename(targetPath) || targetPath, path: targetPath }];
}

const SKIP_BROWSE_NAMES = new Set(['$recycle.bin', 'system volume information', 'recovery', 'config.msi']);

async function detectDrives() {
  if (!IS_WIN) return [{ label: '/', path: '/' }];
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZAB';
  const checks = await Promise.all(
    letters.split('').map(async (ch) => {
      const p = `${ch}:\\`;
      try {
        const st = await fsp.stat(p);
        if (st.isDirectory()) return { label: `${ch}: 盘`, path: p };
      } catch {}
      return null;
    })
  );
  return checks.filter(Boolean);
}

async function listSubdirsSafe(dirPath) {
  let entries = [];
  try {
    entries = await fsp.readdir(toFsPath(dirPath), { withFileTypes: true });
  } catch (e) {
    throw new Error(`无法读取目录（${e?.code || e?.message}）`);
  }
  const dirs = [];
  for (const d of entries) {
    if (d.isSymbolicLink()) continue;
    const lower = d.name.toLowerCase();
    if (SKIP_BROWSE_NAMES.has(lower)) continue;
    let isDir = d.isDirectory();
    if (!isDir) continue;
    dirs.push({
      name: d.name,
      path: normPath(path.join(dirPath, d.name)),
    });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }));
  return dirs.slice(0, 500);
}

function buildPathBreadcrumbs(targetPath, rootBound, rootLabel) {
  const np = normPath(targetPath);
  if (rootBound) {
    const rp = normPath(rootBound);
    const rel = path.relative(rp, np);
    const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
    const trail = [{ name: rootLabel || path.basename(rp), path: rp }];
    let cur = rp;
    for (const part of parts) {
      cur = normPath(path.join(cur, part));
      trail.push({ name: part, path: cur });
    }
    return trail;
  }

  const parsed = path.parse(np);
  const root = parsed.root;
  const rel = np.slice(root.length);
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  const trail = [{ name: root.replace(/\\$/, '') || '/', path: root }];
  let cur = root;
  for (const part of parts) {
    cur = normPath(path.join(cur, part));
    trail.push({ name: part, path: cur });
  }
  return trail;
}
