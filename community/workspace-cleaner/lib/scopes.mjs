import os from 'node:os';
import path from 'node:path';
import {
  normPath,
  pathKey,
  within,
  existsDirSync,
  existsAnySync,
  safeReadJsonSync,
  dedupeTopPaths,
  IS_WIN,
  resolveDefaultQuarantineDir,
  resolveDefaultBackupDir,
} from './utils.mjs';
import { listMigrationFrozenDirsSync } from './migration-manager.mjs';

export function resolveUsersRoot(dataRoot) {
  if (typeof process.env.BRIDGE_USERS_ROOT === 'string' && process.env.BRIDGE_USERS_ROOT.trim()) {
    return normPath(process.env.BRIDGE_USERS_ROOT);
  }
  const cfg = safeReadJsonSync(path.join(dataRoot, 'config.json'), {});
  if (cfg && typeof cfg.usersRoot === 'string' && cfg.usersRoot.trim()) {
    return normPath(cfg.usersRoot);
  }
  return normPath(path.join(dataRoot, 'users'));
}

export function resolveSystemDir(dataRoot) {
  if (typeof process.env.BRIDGE_SYSTEM_DIR === 'string' && process.env.BRIDGE_SYSTEM_DIR.trim()) {
    return normPath(process.env.BRIDGE_SYSTEM_DIR);
  }
  const cfg = safeReadJsonSync(path.join(dataRoot, 'config.json'), {});
  if (cfg && typeof cfg.systemDir === 'string' && cfg.systemDir.trim()) {
    return normPath(cfg.systemDir);
  }
  const usersRoot = resolveUsersRoot(dataRoot);
  return usersRoot ? normPath(path.join(usersRoot, '_system')) : '';
}

export function resolveVaultPath(dataRoot) {
  if (typeof process.env.VAULT_PATH === 'string' && process.env.VAULT_PATH.trim()) {
    return normPath(process.env.VAULT_PATH);
  }
  const cfg = safeReadJsonSync(path.join(dataRoot, 'config.json'), {});
  if (cfg && typeof cfg.vaultPath === 'string' && cfg.vaultPath.trim()) {
    return normPath(cfg.vaultPath);
  }
  const wsNative = safeReadJsonSync(path.join(dataRoot, 'workspace-native.json'), {});
  if (wsNative && Array.isArray(wsNative.locations)) {
    const primary = wsNative.locations.find(
      (l) => l && l.id === 'primary' && typeof l.root === 'string' && l.root.trim()
    );
    if (primary) return normPath(primary.root);
  }
  return dataRoot ? normPath(path.join(dataRoot, 'workspace')) : '';
}

export function loadBridgeRuntimeContext(dataRoot, pluginDataDir, config, programRoot = '') {
  const normDataRoot = normPath(dataRoot);
  const normProgramRoot = normPath(programRoot);
  const bridgeParentRoot = normDataRoot ? normPath(path.dirname(normDataRoot)) : '';
  const usersRoot = resolveUsersRoot(normDataRoot);
  const systemDir = resolveSystemDir(normDataRoot);
  const vaultPath = resolveVaultPath(normDataRoot);
  const quarantineDir = resolveDefaultQuarantineDir(config);
  const backupDir = resolveDefaultBackupDir({
    ...config,
    quarantineDir,
  });

  // 1. Registered projects from claude-projects.json
  const projJson = safeReadJsonSync(path.join(normDataRoot, 'claude-projects.json'), {});
  const registeredProjects = [];
  if (projJson && Array.isArray(projJson.projects)) {
    for (const p of projJson.projects) {
      if (p && typeof p.path === 'string' && p.path.trim()) {
        registeredProjects.push({
          id: p.id || '',
          name: p.name || path.basename(p.path),
          path: normPath(p.path),
          pathKey: pathKey(p.path),
          updated: Number(p.updated || p.created || 0),
        });
      }
    }
  }

  // 2. Native workspaces from workspace-native.json (ensure vaultPath is included)
  const wsNative = safeReadJsonSync(path.join(normDataRoot, 'workspace-native.json'), {});
  const workspaceRoots = [];
  const seenWs = new Set();
  if (wsNative && Array.isArray(wsNative.locations)) {
    for (const loc of wsNative.locations) {
      if (loc && typeof loc.root === 'string' && loc.root.trim()) {
        const lp = normPath(loc.root);
        const lk = pathKey(lp);
        if (seenWs.has(lk)) continue;
        seenWs.add(lk);
        workspaceRoots.push({
          id: loc.id || 'primary',
          name: loc.name || path.basename(lp),
          path: lp,
        });
      }
    }
  }
  if (vaultPath && existsDirSync(vaultPath) && !seenWs.has(pathKey(vaultPath))) {
    workspaceRoots.unshift({
      id: 'primary',
      name: path.basename(vaultPath) || vaultPath,
      path: vaultPath,
    });
  }

  // 3. Active local plugins from plugins.json
  const pluginsJson = safeReadJsonSync(path.join(normDataRoot, 'plugins.json'), {});
  const activeLocalPlugins = [];
  if (pluginsJson && Array.isArray(pluginsJson.local)) {
    for (const lp of pluginsJson.local) {
      if (typeof lp === 'string' && lp.trim()) {
        activeLocalPlugins.push(normPath(lp));
      }
    }
  }

  // 4. Active / inflight session cwds
  const activeRunDirs = new Set();
  for (const fname of ['live-runs.json', 'inflight-runs.json']) {
    const obj = safeReadJsonSync(path.join(normDataRoot, fname), null);
    if (!obj) continue;
    const scanValues = (v) => {
      if (!v) return;
      if (Array.isArray(v)) {
        v.forEach(scanValues);
      } else if (typeof v === 'object') {
        if (typeof v.cwd === 'string' && v.cwd.trim()) activeRunDirs.add(normPath(v.cwd));
        if (typeof v.projectPath === 'string' && v.projectPath.trim()) activeRunDirs.add(normPath(v.projectPath));
        Object.values(v).forEach(scanValues);
      }
    };
    scanValues(obj);
  }

  // 5. Hard-locked core paths (never allowed to be cleaned)
  const hardLockedEntries = [];
  const seenHardLocks = new Set();
  const addLock = (p, reason) => {
    const n = normPath(p);
    if (!n) return;
    const pk = pathKey(n);
    if (seenHardLocks.has(pk)) return;
    seenHardLocks.add(pk);
    hardLockedEntries.push({ path: n, pathKey: pk, reason });
  };

  if (normDataRoot) {
    const coreDirs = [
      ['secrets', 'Bridge 密钥与凭据核心目录（硬保护）'],
      ['project-memory', 'Bridge 共享项目记忆目录（硬保护）'],
      ['extensions', 'Bridge 扩展与技能托管目录（硬保护）'],
      ['modules', 'Bridge 内置模块目录（硬保护）'],
      ['client-dist', 'Bridge 客户端静态资源（硬保护）'],
      ['app', 'Bridge 应用核心目录（硬保护）'],
      ['.bin', 'Bridge 运行时工具目录（硬保护）'],
      ['plugin-data', 'Bridge 插件持久化数据目录（硬保护）'],
      ['claude-providers', 'Bridge 模型服务配置目录（硬保护）'],
      ['studio-providers', 'Media Studio 服务配置目录（硬保护）'],
      ['model-hub', 'Bridge 模型中心配置目录（硬保护）'],
      ['agy\\daemon-cwd', 'Antigravity 常驻进程只读占位目录（硬保护）'],
    ];
    for (const [rel, reason] of coreDirs) {
      addLock(path.join(normDataRoot, rel), reason);
    }

    const coreFiles = [
      ['config.json', 'Bridge 主配置文件（硬保护）'],
      ['plugins.json', 'Bridge 插件注册表（硬保护）'],
      ['server-identity.json', 'Bridge 服务器身份凭证（硬保护）'],
      ['claude-projects.json', 'Bridge 项目列表索引（硬保护）'],
      ['claude-settings.json', 'Claude 配置（硬保护）'],
      ['devices.json', '设备绑定配置（硬保护）'],
      ['routines.json', '定时任务配置（硬保护）'],
      ['workspace-native.json', '工作空间挂载配置（硬保护）'],
      ['agy\\accounts.json', 'Antigravity 账号索引（硬保护）'],
      ['agy\\settings.json', 'Antigravity 核心设置（硬保护）'],
    ];
    for (const [rel, reason] of coreFiles) {
      addLock(path.join(normDataRoot, rel), reason);
    }
  }

  if (systemDir) {
    addLock(systemDir, 'Bridge 多用户账号系统核心目录（硬保护）');
  }
  if (usersRoot) {
    addLock(path.join(usersRoot, '_system'), 'Bridge 多用户系统核心目录（硬保护）');
  }
  if (normDataRoot) {
    addLock(path.join(normDataRoot, 'users', '_system'), 'Bridge 本地多用户系统核心目录（硬保护）');
  }

  if (normProgramRoot) {
    addLock(normProgramRoot, 'Bridge 程序安装目录（硬保护）');
  }
  if (pluginDataDir) {
    addLock(pluginDataDir, '空间清理插件自身数据目录（硬保护）');
  }
  if (quarantineDir) {
    addLock(quarantineDir, '维护中心隔离区根目录（硬保护，请在隔离区页管理）');
  }
  if (backupDir) {
    addLock(backupDir, 'Bridge 核心服务备份目录（硬保护，请在「服务备份」页管理）');
  }

  // Hard-lock frozen old directories from active/verified/committed space migrations
  const migrationFrozenDirs = [];
  const seenFrozen = new Set();
  try {
    const rawFrozen = listMigrationFrozenDirsSync(backupDir);
    for (const item of Array.isArray(rawFrozen) ? rawFrozen : []) {
      const rawP = typeof item === 'string' ? item : (item?.frozenDir || item?.frozen || item?.path || '');
      const np = normPath(rawP);
      if (!np) continue;
      const fk = pathKey(np);
      if (seenFrozen.has(fk)) continue;
      seenFrozen.add(fk);
      migrationFrozenDirs.push(np);
      addLock(np, '空间迁移冻结旧目录（硬保护，请在「空间迁移」页验收确认后清理）');
    }
  } catch {}

  for (const lp of activeLocalPlugins) {
    addLock(lp, '已登记启用的 Bridge 本地插件源码目录（硬保护）');
  }
  // Note: Do NOT add activeRunDirs (open chat cwds like D:\AIWORK) into hardLockedEntries,
  // otherwise every subfolder inside D:\AIWORK would inherit "系统硬锁" and become uncheckable!

  return {
    dataRoot: normDataRoot,
    bridgeParentRoot,
    programRoot: normProgramRoot,
    usersRoot,
    systemDir,
    vaultPath,
    quarantineDir,
    backupDir,
    pluginDataDir: normPath(pluginDataDir),
    workspaceRoots,
    registeredProjects,
    activeLocalPlugins,
    activeRunDirs: [...activeRunDirs],
    migrationFrozenDirs,
    hardLockedEntries,
  };
}

export function discoverScopes(ident, runtimeCtx, config) {
  const {
    dataRoot,
    bridgeParentRoot,
    usersRoot,
    systemDir,
    quarantineDir,
    backupDir,
    workspaceRoots,
    registeredProjects,
    migrationFrozenDirs = [],
  } = runtimeCtx;

  if (!ident.isAdmin) {
    const memberRoot = ident.memberRoot;
    const roots = memberRoot && existsDirSync(memberRoot)
      ? [{ path: memberRoot, label: `我的工作空间 (${ident.userName})`, exclude: [] }]
      : [];
    return [
      {
        id: 'my-workspace',
        name: '我的工作空间',
        description: '仅包含当前登录账号的独立沙箱目录',
        icon: 'folder',
        roots,
      },
    ];
  }

  const scopes = [];
  const allClaimedRoots = [];

  // Scope 1: 主工作空间与登记项目
  const wsCandidates = [
    ...workspaceRoots.map((w) => w.path),
    ...registeredProjects.map((p) => p.path),
  ].filter(
    (p) =>
      existsDirSync(p) &&
      (!quarantineDir || !within(quarantineDir, p)) &&
      (!backupDir || !within(backupDir, p)) &&
      (!systemDir || !within(systemDir, p)) &&
      !migrationFrozenDirs.some((fd) => within(fd, p))
  );

  const wsDeduped = dedupeTopPaths(wsCandidates);
  const wsExcludes = [];
  if (quarantineDir) wsExcludes.push(quarantineDir);
  if (backupDir) wsExcludes.push(backupDir);
  if (dataRoot) wsExcludes.push(dataRoot);
  if (usersRoot) wsExcludes.push(usersRoot);
  if (systemDir) wsExcludes.push(systemDir);
  for (const fd of migrationFrozenDirs) wsExcludes.push(fd);

  scopes.push({
    id: 'workspace',
    name: '主工作空间与项目',
    description: 'Bridge 主工作空间及已登记的项目根目录',
    icon: 'folder',
    roots: wsDeduped.map((p) => ({
      path: p,
      label: path.basename(p) || p,
      exclude: wsExcludes.filter((ex) => ex !== p && within(p, ex)),
    })),
  });
  allClaimedRoots.push(...wsDeduped);

  // Scope 2: Bridge C 盘数据与临时目录
  const bridgeRoots = [];
  if (dataRoot && existsDirSync(dataRoot)) {
    const ex = [];
    if (usersRoot && within(dataRoot, usersRoot)) ex.push(usersRoot);
    if (quarantineDir && within(dataRoot, quarantineDir)) ex.push(quarantineDir);
    if (backupDir && within(dataRoot, backupDir)) ex.push(backupDir);
    for (const fd of migrationFrozenDirs) {
      if (within(dataRoot, fd)) ex.push(fd);
    }
    bridgeRoots.push({
      path: dataRoot,
      label: 'Bridge 数据与缓存 (data)',
      exclude: ex,
    });
  }
  if (bridgeParentRoot && existsDirSync(bridgeParentRoot)) {
    for (const sub of ['updates', 'native-profile']) {
      const sp = path.join(bridgeParentRoot, sub);
      if (existsDirSync(sp)) {
        bridgeRoots.push({
          path: sp,
          label: sub === 'updates' ? 'Bridge 更新包缓存 (updates)' : 'Bridge 浏览器配置档 (native-profile)',
          exclude: [],
        });
      }
    }
  }
  scopes.push({
    id: 'bridge-system',
    name: 'Bridge C 盘缓存与数据',
    description: 'office/thumb/zip 缓存、日志、崩溃转储、上传、agy 临时输出与更新包',
    icon: 'bolt',
    roots: bridgeRoots,
  });
  allClaimedRoots.push(...bridgeRoots.map((r) => r.path));

  // Scope 3: 注册用户沙箱目录
  const userRoots = [];
  if (usersRoot && existsDirSync(usersRoot)) {
    const uEx = [];
    if (quarantineDir && within(usersRoot, quarantineDir)) uEx.push(quarantineDir);
    if (backupDir && within(usersRoot, backupDir)) uEx.push(backupDir);
    for (const fd of migrationFrozenDirs) {
      if (within(usersRoot, fd)) uEx.push(fd);
    }
    userRoots.push({
      path: usersRoot,
      label: '注册用户沙箱目录 (users)',
      exclude: uEx,
    });
  }
  scopes.push({
    id: 'users',
    name: '注册用户目录',
    description: '所有注册成员的沙箱工作空间，可按用户查看体积与成员保护备注',
    icon: 'users',
    roots: userRoots,
  });
  allClaimedRoots.push(...userRoots.map((r) => r.path));

  // Scope 4: C 盘 AI & 开发者缓存
  const devRoots = [];
  if (config?.includeDevCaches !== false) {
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || (IS_WIN ? path.join(home, 'AppData', 'Local') : '');
    const appData = process.env.APPDATA || (IS_WIN ? path.join(home, 'AppData', 'Roaming') : '');
    const tempDir = process.env.TEMP || process.env.TMP || os.tmpdir();

    const candidates = [
      { path: path.join(home, '.gemini'), label: 'Gemini / Antigravity (.gemini)' },
      { path: path.join(home, '.claude'), label: 'Claude 本地缓存与记录 (.claude)' },
      ...(localAppData ? [
        { path: path.join(localAppData, 'ms-playwright'), label: 'Playwright 浏览器缓存' },
        { path: path.join(localAppData, 'npm-cache'), label: 'npm 缓存 (Local)' },
        { path: path.join(localAppData, 'pnpm-store'), label: 'pnpm 存储缓存' },
        { path: path.join(localAppData, 'pnpm', 'store'), label: 'pnpm 存储缓存 (store)' },
        { path: path.join(localAppData, 'pip', 'Cache'), label: 'pip 下载缓存' },
      ] : []),
      ...(appData ? [
        { path: path.join(appData, 'npm-cache'), label: 'npm 缓存 (Roaming)' },
      ] : []),
      ...(tempDir ? [
        { path: tempDir, label: 'Windows 临时目录 (%TEMP%)' },
      ] : []),
    ];

    const seen = new Set(allClaimedRoots.map(pathKey));
    for (const c of candidates) {
      const np = normPath(c.path);
      if (!np || !existsDirSync(np)) continue;
      if (quarantineDir && (within(quarantineDir, np) || within(np, quarantineDir))) continue;
      const k = pathKey(np);
      if (seen.has(k)) continue;
      seen.add(k);
      devRoots.push({ path: np, label: c.label, exclude: [] });
      allClaimedRoots.push(np);
    }
  }
  scopes.push({
    id: 'dev-caches',
    name: 'C 盘 AI 与开发者缓存',
    description: '.gemini、.claude、Playwright、npm/pnpm/pip 缓存及系统临时目录',
    icon: 'terminal',
    enabled: config?.includeDevCaches !== false,
    roots: devRoots,
  });

  // Scope 5: 管理员自定义扩展目录
  const customRoots = [];
  const extras = Array.isArray(config?.extraDirs) ? config.extraDirs : [];
  const seenCustom = new Set(allClaimedRoots.map(pathKey));
  for (const raw of extras) {
    const np = normPath(raw);
    if (!np || !existsDirSync(np)) continue;
    if (quarantineDir && within(quarantineDir, np)) continue;
    if (backupDir && within(backupDir, np)) continue;
    if (migrationFrozenDirs.some((fd) => within(fd, np))) continue;
    const k = pathKey(np);
    if (seenCustom.has(k)) continue;
    seenCustom.add(k);
    const cEx = [];
    if (quarantineDir && within(np, quarantineDir)) cEx.push(quarantineDir);
    if (backupDir && within(np, backupDir)) cEx.push(backupDir);
    for (const fd of migrationFrozenDirs) {
      if (within(np, fd)) cEx.push(fd);
    }
    customRoots.push({
      path: np,
      label: path.basename(np) || np,
      exclude: cEx,
    });
  }
  scopes.push({
    id: 'custom',
    name: '自定义扩展目录',
    description: '管理员在设置中手动添加的额外目录',
    icon: 'settings',
    roots: customRoots,
  });

  return scopes;
}

export function isPathAllowedForIdent(targetPath, ident, scopes) {
  const np = normPath(targetPath);
  if (!np) return false;
  if (!ident.isAdmin) {
    return Boolean(ident.memberRoot && within(ident.memberRoot, np));
  }
  // Admin can access anything within discovered scopes (or existing disk paths when explicitly inspecting scopes)
  for (const sc of scopes) {
    for (const r of sc.roots || []) {
      if (within(r.path, np)) return true;
    }
  }
  return false;
}

export function isScopeRootPath(targetPath, scopes) {
  const tk = pathKey(targetPath);
  for (const sc of scopes) {
    for (const r of sc.roots || []) {
      if (pathKey(r.path) === tk) return true;
    }
  }
  return false;
}
