import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import {
  normPath,
  pathKey,
  toFsPath,
  within,
  safeReadJson,
  existsAnySync,
  existsDirSync,
  yieldLoop,
  IS_WIN,
} from './utils.mjs';

export const DEFAULT_BACKUP_OPTIONS = {
  mode: 'encrypted',       // 'encrypted' | 'sanitized'
  localPlugins: true,      // plugins.json -> local 纯净源码
  memberAccounts: true,    // data/users/_system/{users,invites,layout,admin-access}.json（不含用户文件）
  pluginData: true,        // data/plugin-data/* 规则与配置（排除 snapshots/sandboxes/cache/logs）
  routines: true,          // data/routines.json（不含 routine-sessions.json）
  hostAgentSkills: true,   // ~/.claude/skills, ~/.agents/skills, ~/.gemini/antigravity-cli/{settings.json,mcp}
  modulesManifest: true,   // data/modules/ 清单记录（不拷二进制）
  projectMemory: false,    // data/project-memory/ 默认关
};

export const BACKUP_MODULE_DEFS = [
  {
    id: 'core',
    name: 'Bridge 核心配置与扩展',
    desc: 'extensions（Skill/连接器/扩展）、市场插件、model-hub / Providers、Agent 运行配置与策略设置',
    required: true,
    defaultOn: true,
  },
  {
    id: 'secrets',
    name: '密钥与 Agent 号池凭据',
    desc: 'data/secrets、各处 connector-secrets.json+.key、agy/codex 账号池与插件密钥（仅加密模式包含）',
    required: false,
    defaultOn: true,
    encryptedOnly: true,
  },
  {
    id: 'localPlugins',
    name: '本地开发插件纯净源码',
    desc: '打包 plugins.json -> local 指向的全部本地插件源码，自动剔除 node_modules / 缓存 / 大快照',
    required: false,
    defaultOn: true,
  },
  {
    id: 'memberAccounts',
    name: '多用户成员账号名单（不含文件）',
    desc: '仅保留 users/_system 账号、密码哈希、权限档位与邀请码；彻底排除所有成员工作空间文件与历史记录',
    required: false,
    defaultOn: true,
    encryptedOnly: true,
  },
  {
    id: 'pluginData',
    name: '插件持久化规则与配置',
    desc: 'data/plugin-data 下的审批规则、保护锁、经验库等配置，自动剔除 snapshots / sandboxes / 日志与缓存',
    required: false,
    defaultOn: true,
  },
  {
    id: 'routines',
    name: '定时任务定义（routines.json）',
    desc: '保留定时任务规则，排除历史执行记录 routine-sessions.json',
    required: false,
    defaultOn: true,
  },
  {
    id: 'hostAgentSkills',
    name: '宿主机全局 Agent 技能与规则',
    desc: '~/.claude/skills、~/.agents/skills、~/.gemini/antigravity-cli/settings.json 与 mcp 配置（排除对话与缓存）',
    required: false,
    defaultOn: true,
  },
  {
    id: 'modulesManifest',
    name: 'Agent 模块版本清单（不拷二进制）',
    desc: '仅记录已装 modules 名称与版本，新机按目标 Bridge 版本重新安装，避免版本错配与包体膨胀',
    required: false,
    defaultOn: true,
  },
  {
    id: 'projectMemory',
    name: '跨会话项目记忆（project-memory）',
    desc: '默认关闭；如需连同项目共享记忆迁移可手动开启',
    required: false,
    defaultOn: false,
  },
];

export function normalizeBackupOptions(raw = {}) {
  const mode = raw?.mode === 'sanitized' ? 'sanitized' : 'encrypted';
  return {
    mode,
    localPlugins: raw?.localPlugins !== false,
    memberAccounts: mode === 'encrypted' ? raw?.memberAccounts !== false : false,
    pluginData: raw?.pluginData !== false,
    routines: raw?.routines !== false,
    hostAgentSkills: raw?.hostAgentSkills !== false,
    modulesManifest: raw?.modulesManifest !== false,
    projectMemory: Boolean(raw?.projectMemory),
  };
}

// Directories/files always skipped inside recursive walks (local plugins, plugin-data, extensions, etc.)
const ALWAYS_SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.market',
  '.trash',
  '.cache',
  'cache',
  'caches',
  '__pycache__',
  '.venv',
  'venv',
  'snapshots',
  'sandboxes',
  'logs',
  'crashdumps',
  'tmp',
  'temp',
  'dist-cache',
  '.playwright-mcp',
  'thumb-cache',
  'office-cache',
  'zip-cache',
  'tool-outputs',
]);

const ALWAYS_SKIP_FILE_PATTERNS = [
  /\.log(\.\d+)?$/i,
  /\.tmp$/i,
  /\.bak($|[-.])/i,
  /\.pre-.*\.bak\.json$/i,
  /\.db-shm$/i,
  /\.db-wal$/i,
  /^thumbs\.db$/i,
  /^\.ds_store$/i,
  /^snapshot-.*\.json$/i,
  /^media-index-.*\.json$/i,
  /^market-(cache|trees)\.json$/i,
];

const CONNECTOR_SECRET_NAMES = new Set([
  'connector-secrets.json',
  'connector-secrets.key',
]);

const MACHINE_EPHEMERAL_CONFIG_KEYS = new Set([
  'serverId',
  'machineId',
  'deviceId',
  'hostToken',
  'adminToken',
  'authToken',
  'sessionSecret',
  'jwtSecret',
  'tunnelToken',
  'publicUrl',
  'publicAccess',
  'cloudflared',
  'lastBootAt',
]);

const CLIENT_EPHEMERAL_KEYS = new Set([
  'token',
  'accessToken',
  'refreshToken',
  'deviceId',
  'serverId',
  'lastLoginToken',
  'cookie',
  'cookies',
]);

const SECRET_KEY_RE = /(api[-_]?key|secret|token|password|passwd|private[-_]?key|credential|cookie|auth[-_]?header|aes[-_]?key|access[-_]?key)/i;

function shouldSkipFileName(name, isSanitized) {
  const lower = name.toLowerCase();
  if (isSanitized && CONNECTOR_SECRET_NAMES.has(lower)) return true;
  return ALWAYS_SKIP_FILE_PATTERNS.some((re) => re.test(name));
}

function deepSanitizeSecrets(val) {
  if (Array.isArray(val)) return val.map(deepSanitizeSecrets);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SECRET_KEY_RE.test(k) && typeof v === 'string') {
        out[k] = '';
      } else {
        out[k] = deepSanitizeSecrets(v);
      }
    }
    return out;
  }
  return val;
}

export function transformConfigJson(rawObj, mode) {
  if (!rawObj || typeof rawObj !== 'object') return rawObj;
  const clone = structuredClone(rawObj);
  for (const key of MACHINE_EPHEMERAL_CONFIG_KEYS) {
    delete clone[key];
  }
  return mode === 'sanitized' ? deepSanitizeSecrets(clone) : clone;
}

export function transformPluginsJson(rawObj, mode) {
  if (!rawObj || typeof rawObj !== 'object') return rawObj;
  const clone = structuredClone(rawObj);
  if (mode === 'sanitized' && clone.config && typeof clone.config === 'object') {
    clone.config = deepSanitizeSecrets(clone.config);
  }
  return clone;
}

export function transformClientJson(rawObj, mode) {
  if (!rawObj || typeof rawObj !== 'object') return rawObj;
  const clone = structuredClone(rawObj);
  for (const key of CLIENT_EPHEMERAL_KEYS) {
    delete clone[key];
  }
  return mode === 'sanitized' ? deepSanitizeSecrets(clone) : clone;
}

/**
 * Defense-in-depth blacklist check: guarantees user workspace files, logs, sessions,
 * machine identity, quarantineDir, and backupDir can NEVER enter any backup archive.
 */
export function isStrictlyForbiddenPath(absPath, guards) {
  const np = normPath(absPath);
  if (!np) return true;
  const pk = pathKey(np);

  if (guards.quarantineDir && within(guards.quarantineDir, np)) return true;
  if (guards.backupDir && within(guards.backupDir, np)) return true;

  // Guard user workspaces & systemDir: ONLY _system/{users,invites,layout,admin-access}.json may pass
  const allowedSys = new Set(['users.json', 'invites.json', 'layout.json', 'admin-access.json']);
  const isAllowedInSysDir = (sysDirPath) => {
    if (!sysDirPath || !within(sysDirPath, np)) return false;
    const rel = path.relative(sysDirPath, np).replace(/\\/g, '/').toLowerCase();
    return allowedSys.has(rel);
  };
  const knownSysDirs = [
    guards.systemDir ? normPath(guards.systemDir) : '',
    guards.usersRoot ? normPath(path.join(guards.usersRoot, '_system')) : '',
    guards.dataRoot ? normPath(path.join(guards.dataRoot, 'users', '_system')) : '',
  ].filter(Boolean);

  if (guards.systemDir && within(guards.systemDir, np)) {
    if (!isAllowedInSysDir(guards.systemDir)) return true;
  }
  if (guards.usersRoot && within(guards.usersRoot, np)) {
    if (!knownSysDirs.some((sr) => isAllowedInSysDir(sr))) return true; // blocks every member workspace folder!
  }
  const defaultUsersDir = guards.dataRoot ? normPath(path.join(guards.dataRoot, 'users')) : '';
  if (defaultUsersDir && within(defaultUsersDir, np)) {
    if (!knownSysDirs.some((sr) => isAllowedInSysDir(sr))) return true; // blocks any leftover member folder under data/users!
  }

  if (guards.dataRoot && within(guards.dataRoot, np)) {
    const rel = path.relative(guards.dataRoot, np).replace(/\\/g, '/');
    const lower = rel.toLowerCase();
    const topSeg = lower.split('/')[0];

    const forbiddenTopDirs = new Set([
      'uploads',
      'media',
      'share-spaces',
      'feedback',
      'logs',
      'codex-history',
      'vertex-history',
      'dispatch-chart',
      'modules',
      'app',
      'client-dist',
      '.bin',
      'crashdumps',
      'thumb-cache',
      'office-cache',
      'zip-cache',
    ]);
    if (forbiddenTopDirs.has(topSeg)) return true;

    const forbiddenTopFiles = new Set([
      'server-identity.json',
      'devices.json',
      'phone-clients.json',
      'agent-device-links.json',
      'device-forwards.json',
      'public-access.json',
      'public-access.pid',
      'bridge-sessions.json',
      'claude-search-index.json',
      'claude-projects.json',
      'agy-projects.json',
      'codex-projects.json',
      'live-runs.json',
      'inflight-runs.json',
      'interrupted-runs.json',
      'workspace-events.jsonl',
      'code-stats-cache.json',
      'ctx-usage.json',
      'status.json',
      'routine-sessions.json',
      'plugin-sessions.json',
      'rewind-pending.json',
      'claude-msg-origins.json',
      'claude-limit-resume.json',
      'claude-restart-resume.json',
      'share-spaces.json',
    ]);
    if (forbiddenTopFiles.has(lower) || lower.startsWith('claude-session-')) return true;

    if (lower.startsWith('agy/tenants') || lower.startsWith('agy/daemon-cwd') || lower.startsWith('agy/acp.log')) return true;
    if (lower.startsWith('codex/homes') || lower.startsWith('codex/hub-home') || lower === 'codex/threads.json') return true;
    if (lower.startsWith('dimensio/sessions') || lower.startsWith('dimensio/knowledge') || lower.startsWith('dimensio/memory')) return true;
    if (lower.startsWith('studio-providers/users') || lower === 'studio-providers/jobs.json' || lower === 'studio-providers/seen.json' || lower === 'studio-providers/rejected.json') return true;
  }

  return false;
}

const MAX_SINGLE_FILE_BYTES = 128 * 1024 * 1024; // 128 MB safety guard per config/plugin file

async function walkDirEntries({
  rootDir,
  bucket,
  relPrefix,
  moduleId,
  isSanitized,
  guards,
  extraSkipDirs = null,
  extraSkipFiles = null,
  entries,
  warnings,
  pluginId = '',
  maxDepth = 20,
}) {
  if (!rootDir || !existsDirSync(rootDir)) return;
  const queue = [{ dir: normPath(rootDir), rel: '', depth: 0 }];
  let tick = 0;

  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.depth > maxDepth) continue;
    let dirents;
    try {
      dirents = await fsp.readdir(toFsPath(cur.dir), { withFileTypes: true });
    } catch (e) {
      warnings.push(`无法读取目录 ${cur.dir}：${e?.code || e?.message}`);
      continue;
    }

    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      const full = normPath(path.join(cur.dir, d.name));
      if (isStrictlyForbiddenPath(full, guards)) continue;

      const relSub = cur.rel ? `${cur.rel}/${d.name}` : d.name;
      const lowerName = d.name.toLowerCase();

      if (d.isDirectory()) {
        if (ALWAYS_SKIP_DIR_NAMES.has(lowerName)) continue;
        if (extraSkipDirs && extraSkipDirs.has(lowerName)) continue;
        queue.push({ dir: full, rel: relSub, depth: cur.depth + 1 });
      } else if (d.isFile()) {
        if (shouldSkipFileName(d.name, isSanitized)) continue;
        if (extraSkipFiles && extraSkipFiles.has(lowerName)) continue;
        try {
          const st = await fsp.stat(toFsPath(full));
          if (st.size > MAX_SINGLE_FILE_BYTES) {
            warnings.push(`跳过超大文件（>${Math.round(MAX_SINGLE_FILE_BYTES / 1048576)}MB）：${full}`);
            continue;
          }
          const relPath = relPrefix ? `${relPrefix}/${relSub}` : relSub;
          const archivePath = `${bucket}/${relPath}`.replace(/\\/g, '/');
          entries.push({
            archivePath,
            bucket,
            relPath: relPath.replace(/\\/g, '/'),
            absPath: full,
            size: st.size,
            mtimeMs: st.mtimeMs,
            moduleId,
            ...(pluginId ? { pluginId } : {}),
          });
        } catch {}
      }

      tick++;
      if (tick % 40 === 0) await yieldLoop();
    }
  }
}

async function addSingleFile({
  absPath,
  bucket,
  relPath,
  moduleId,
  isSanitized,
  guards,
  entries,
  transform = null,
}) {
  const np = normPath(absPath);
  if (!np || !existsAnySync(np)) return;
  if (isStrictlyForbiddenPath(np, guards)) return;

  try {
    const st = await fsp.lstat(toFsPath(np));
    if (!st.isFile()) return;
    if (shouldSkipFileName(path.basename(np), isSanitized)) return;

    const cleanRel = relPath.replace(/\\/g, '/');
    const archivePath = `${bucket}/${cleanRel}`;
    if (transform) {
      const rawText = await fsp.readFile(toFsPath(np), 'utf8');
      const parsed = JSON.parse(rawText);
      const nextObj = transform(parsed);
      const buf = Buffer.from(JSON.stringify(nextObj, null, 2), 'utf8');
      entries.push({
        archivePath,
        bucket,
        relPath: cleanRel,
        absPath: np,
        buffer: buf,
        size: buf.length,
        mtimeMs: st.mtimeMs,
        moduleId,
        transformed: true,
      });
    } else {
      entries.push({
        archivePath,
        bucket,
        relPath: cleanRel,
        absPath: np,
        size: st.size,
        mtimeMs: st.mtimeMs,
        moduleId,
      });
    }
  } catch {}
}

/**
 * Scan collected config JSONs for external Windows absolute paths to propose clean prefix remappings.
 */
async function detectPathMappings(entries, { homeDir, dataRoot, bridgeParentRoot, localPluginsMeta }) {
  const counts = new Map(); // lowerPrefix -> { oldPrefix, kind, label, count }
  const homeNorm = normPath(homeDir);
  const dataNorm = normPath(dataRoot);
  const parentNorm = normPath(bridgeParentRoot);

  const bump = (prefix, kind, label) => {
    const np = normPath(prefix);
    if (!np) return;
    const k = pathKey(np);
    const prev = counts.get(k);
    if (prev) {
      prev.count++;
    } else {
      counts.set(k, { oldPrefix: np, kind, label, count: 1 });
    }
  };

  if (homeNorm) bump(homeNorm, 'home', '旧机用户主目录（新机自动映射至当前用户目录）');

  // Group local plugins by their parent folder (e.g. D:\AIWORK\plugins-dev)
  for (const lp of localPluginsMeta) {
    const parent = normPath(path.dirname(lp.originalPath));
    if (parent && parent.length > 3) {
      bump(parent, 'local-plugins', '本地开发插件根目录');
    }
  }

  const winPathRe = /([A-Za-z]:(?:\\\\|\\|\/)[^"\r\n\t<>|*?]{2,200})/g;
  let scanned = 0;

  for (const ent of entries) {
    if (!/\.(json|mjs|js|cjs)$/i.test(ent.relPath)) continue;
    if (ent.size > 2 * 1024 * 1024) continue;
    // Only scan config/manifest-like files, not arbitrary code
    if (ent.bucket.startsWith('local-plugin/') && ent.relPath !== 'bridge-plugin.json') continue;

    let text = '';
    try {
      text = Buffer.isBuffer(ent.buffer)
        ? ent.buffer.toString('utf8')
        : await fsp.readFile(toFsPath(ent.absPath), 'utf8');
    } catch {
      continue;
    }

    let m;
    while ((m = winPathRe.exec(text)) !== null) {
      const raw = m[1].replace(/\\\\/g, '\\').replace(/\//g, '\\').replace(/[\\.,;:'")\]}]+$/, '');
      if (!/^[A-Za-z]:\\/.test(raw)) continue;
      let np;
      try {
        np = normPath(raw);
      } catch {
        continue;
      }
      if (!np || np.length <= 3) continue;
      if (dataNorm && within(dataNorm, np)) continue;
      if (parentNorm && within(parentNorm, np)) continue;
      if (homeNorm && within(homeNorm, np)) {
        bump(homeNorm, 'home', '旧机用户主目录（新机自动映射至当前用户目录）');
        continue;
      }
      // Collapse to top-level folder on that drive (e.g. D:\AIWORK, E:\BridgeCleanerTrash, E:\VoiceStudio)
      const parts = np.split('\\').filter(Boolean);
      if (parts.length >= 2) {
        const topDir = `${parts[0]}\\${parts[1]}`;
        // Skip Windows system folders
        if (/^c:\\(windows|program files|programdata)/i.test(topDir)) continue;
        bump(topDir, 'external', `外部目录前缀（${parts[0].toUpperCase()} 盘）`);
      }
    }

    scanned++;
    if (scanned % 20 === 0) await yieldLoop();
  }

  // Sort: home first, then local-plugins, then external by drive/name
  const order = { home: 0, 'local-plugins': 1, external: 2 };
  return [...counts.values()].sort(
    (a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9) || a.oldPrefix.localeCompare(b.oldPrefix)
  );
}

/**
 * Collect the complete plan of files, sanitized transforms, local plugin metadata,
 * path prefix mappings, and per-module stats for either Dry-Run or actual Backup.
 */
export async function collectBackupPlan(rawOptions, runtimeCtx, cfg = {}, backupDir = '') {
  const options = normalizeBackupOptions(rawOptions);
  const isSanitized = options.mode === 'sanitized';
  const dataRoot = normPath(runtimeCtx?.dataRoot || '');
  const bridgeParentRoot = normPath(runtimeCtx?.bridgeParentRoot || (dataRoot ? path.dirname(dataRoot) : ''));
  const usersRoot = normPath(runtimeCtx?.usersRoot || (dataRoot ? path.join(dataRoot, 'users') : ''));
  const systemDir = normPath(runtimeCtx?.systemDir || (usersRoot ? path.join(usersRoot, '_system') : ''));
  const homeDir = normPath(os.homedir());

  if (!dataRoot || !existsDirSync(dataRoot)) {
    throw new Error(`未找到 Bridge 数据目录：${dataRoot || '(空)'}`);
  }

  const guards = {
    dataRoot,
    usersRoot,
    systemDir,
    quarantineDir: normPath(runtimeCtx?.quarantineDir || cfg?.quarantineDir || ''),
    backupDir: normPath(backupDir || cfg?.backupDir || ''),
  };

  const entries = [];
  const warnings = [];
  const localPluginsMeta = [];

  // ── 1. Core Bridge settings & extensions ────────────────────────
  // Core root JSON files
  await addSingleFile({
    absPath: path.join(dataRoot, 'config.json'),
    bucket: 'bridge-data',
    relPath: 'config.json',
    moduleId: 'core',
    isSanitized,
    guards,
    entries,
    transform: (obj) => transformConfigJson(obj, options.mode),
  });

  await addSingleFile({
    absPath: path.join(dataRoot, 'plugins.json'),
    bucket: 'bridge-data',
    relPath: 'plugins.json',
    moduleId: 'core',
    isSanitized,
    guards,
    entries,
    transform: (obj) => transformPluginsJson(obj, options.mode),
  });

  const directCoreDataFiles = [
    'claude-settings.json',
    'claude-chat-prefs.json',
    'claude-permission-modes.json',
    'claude-pool-dispatch.json',
    'claude-project-mode.json',
    'claude-quick.json',
    'dispatch-policy.json',
    'browser-isolated.json',
    'desktop-host.json',
    'workspace-native.json',
  ];
  for (const f of directCoreDataFiles) {
    await addSingleFile({
      absPath: path.join(dataRoot, f),
      bucket: 'bridge-data',
      relPath: f,
      moduleId: 'core',
      isSanitized,
      guards,
      entries,
    });
  }

  // Desktop client config (UI preferences + workspace list, excluding machine-bound device/window/installer)
  if (bridgeParentRoot && existsDirSync(path.join(bridgeParentRoot, 'config'))) {
    await addSingleFile({
      absPath: path.join(bridgeParentRoot, 'config', 'client.json'),
      bucket: 'bridge-config',
      relPath: 'client.json',
      moduleId: 'core',
      isSanitized,
      guards,
      entries,
      transform: (obj) => transformClientJson(obj, options.mode),
    });
    await addSingleFile({
      absPath: path.join(bridgeParentRoot, 'config', 'workspaces.json'),
      bucket: 'bridge-config',
      relPath: 'workspaces.json',
      moduleId: 'core',
      isSanitized,
      guards,
      entries,
    });
  }

  // Core Bridge directories
  await walkDirEntries({
    rootDir: path.join(dataRoot, 'extensions'),
    bucket: 'bridge-data',
    relPrefix: 'extensions',
    moduleId: 'core',
    isSanitized,
    guards,
    entries,
    warnings,
  });

  await walkDirEntries({
    rootDir: path.join(dataRoot, 'plugins'),
    bucket: 'bridge-data',
    relPrefix: 'plugins',
    moduleId: 'core',
    isSanitized,
    guards,
    entries,
    warnings,
  });

  await walkDirEntries({
    rootDir: path.join(dataRoot, 'model-hub'),
    bucket: 'bridge-data',
    relPrefix: 'model-hub',
    moduleId: 'core',
    isSanitized,
    guards,
    entries,
    warnings,
  });

  await walkDirEntries({
    rootDir: path.join(dataRoot, 'claude-providers'),
    bucket: 'bridge-data',
    relPrefix: 'claude-providers',
    moduleId: 'core',
    isSanitized,
    guards,
    entries,
    warnings,
  });

  await walkDirEntries({
    rootDir: path.join(dataRoot, 'studio-providers'),
    bucket: 'bridge-data',
    relPrefix: 'studio-providers',
    moduleId: 'core',
    isSanitized,
    guards,
    extraSkipDirs: new Set(['users']),
    extraSkipFiles: new Set(['jobs.json', 'seen.json', 'rejected.json']),
    entries,
    warnings,
  });

  // Dimensio rules & custom providers (excluding sessions/knowledge/memory)
  await walkDirEntries({
    rootDir: path.join(dataRoot, 'dimensio'),
    bucket: 'bridge-data',
    relPrefix: 'dimensio',
    moduleId: 'core',
    isSanitized,
    guards,
    extraSkipDirs: new Set(['sessions', 'knowledge', 'memory']),
    entries,
    warnings,
  });

  // AGY core settings
  for (const f of ['settings.json', 'pool-dispatch.json']) {
    await addSingleFile({
      absPath: path.join(dataRoot, 'agy', f),
      bucket: 'bridge-data',
      relPath: `agy/${f}`,
      moduleId: 'core',
      isSanitized,
      guards,
      entries,
    });
  }

  // ── 2. Secrets & Agent account pools (encrypted mode only) ──────
  if (!isSanitized) {
    await walkDirEntries({
      rootDir: path.join(dataRoot, 'secrets'),
      bucket: 'bridge-data',
      relPrefix: 'secrets',
      moduleId: 'secrets',
      isSanitized: false,
      guards,
      entries,
      warnings,
    });
    await addSingleFile({
      absPath: path.join(dataRoot, 'agy', 'accounts.json'),
      bucket: 'bridge-data',
      relPath: 'agy/accounts.json',
      moduleId: 'secrets',
      isSanitized: false,
      guards,
      entries,
    });
    await addSingleFile({
      absPath: path.join(dataRoot, 'codex', 'accounts.json'),
      bucket: 'bridge-data',
      relPath: 'codex/accounts.json',
      moduleId: 'secrets',
      isSanitized: false,
      guards,
      entries,
    });
  }

  // ── 3. Local dev plugins (plugins.json -> local) ────────────────
  if (options.localPlugins) {
    const pluginsJson = await safeReadJson(path.join(dataRoot, 'plugins.json'), {});
    const localPaths = Array.isArray(pluginsJson?.local) ? pluginsJson.local : [];
    const seenIds = new Set();

    for (const rawLp of localPaths) {
      const lp = normPath(String(rawLp || ''));
      if (!lp || !existsDirSync(lp)) {
        if (lp) warnings.push(`本地插件路径不存在，已跳过：${lp}`);
        continue;
      }
      const manifest = await safeReadJson(path.join(lp, 'bridge-plugin.json'), null);
      let pluginId = String(manifest?.id || path.basename(lp) || 'local-plugin')
        .replace(/[^a-zA-Z0-9._-]/g, '-');
      while (seenIds.has(pluginId)) pluginId += '-dup';
      seenIds.add(pluginId);

      const pkg = await safeReadJson(path.join(lp, 'package.json'), null);
      const depKeys = pkg && pkg.dependencies && typeof pkg.dependencies === 'object'
        ? Object.keys(pkg.dependencies)
        : [];

      const beforeCount = entries.length;
      await walkDirEntries({
        rootDir: lp,
        bucket: `local-plugin/${pluginId}`,
        relPrefix: '',
        moduleId: 'localPlugins',
        isSanitized,
        guards,
        entries,
        warnings,
        pluginId,
      });

      localPluginsMeta.push({
        id: pluginId,
        name: String(manifest?.name || pluginId),
        version: String(manifest?.version || ''),
        originalPath: lp,
        bucket: `local-plugin/${pluginId}`,
        fileCount: entries.length - beforeCount,
        hasNpmDeps: depKeys.length > 0,
        dependencies: depKeys,
      });
    }
  }

  // ── 4. Multi-user member accounts (NO user workspace files!) ────
  if (options.memberAccounts && !isSanitized) {
    const sysDir = systemDir || (usersRoot ? path.join(usersRoot, '_system') : '');
    if (sysDir && existsDirSync(sysDir)) {
      for (const fname of ['users.json', 'invites.json', 'layout.json', 'admin-access.json']) {
        await addSingleFile({
          absPath: path.join(sysDir, fname),
          bucket: 'bridge-data',
          relPath: `users/_system/${fname}`,
          moduleId: 'memberAccounts',
          isSanitized: false,
          guards,
          entries,
        });
      }
    }
  }

  // ── 5. plugin-data rules & settings (excluding caches/snapshots) ─
  if (options.pluginData) {
    await walkDirEntries({
      rootDir: path.join(dataRoot, 'plugin-data'),
      bucket: 'bridge-data',
      relPrefix: 'plugin-data',
      moduleId: 'pluginData',
      isSanitized,
      guards,
      entries,
      warnings,
    });
  }

  // ── 6. Routines definition (excluding routine-sessions.json) ────
  if (options.routines) {
    await addSingleFile({
      absPath: path.join(dataRoot, 'routines.json'),
      bucket: 'bridge-data',
      relPath: 'routines.json',
      moduleId: 'routines',
      isSanitized,
      guards,
      entries,
    });
  }

  // ── 7. Host global agent skills & rules (~/.claude, ~/.agents, ~/.gemini)
  if (options.hostAgentSkills && homeDir) {
    await walkDirEntries({
      rootDir: path.join(homeDir, '.claude', 'skills'),
      bucket: 'host-home',
      relPrefix: '.claude/skills',
      moduleId: 'hostAgentSkills',
      isSanitized,
      guards,
      entries,
      warnings,
    });
    await walkDirEntries({
      rootDir: path.join(homeDir, '.agents', 'skills'),
      bucket: 'host-home',
      relPrefix: '.agents/skills',
      moduleId: 'hostAgentSkills',
      isSanitized,
      guards,
      entries,
      warnings,
    });
    await addSingleFile({
      absPath: path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
      bucket: 'host-home',
      relPath: '.gemini/antigravity-cli/settings.json',
      moduleId: 'hostAgentSkills',
      isSanitized,
      guards,
      entries,
    });
    await walkDirEntries({
      rootDir: path.join(homeDir, '.gemini', 'antigravity-cli', 'mcp'),
      bucket: 'host-home',
      relPrefix: '.gemini/antigravity-cli/mcp',
      moduleId: 'hostAgentSkills',
      isSanitized,
      guards,
      entries,
      warnings,
    });
  }

  // ── 8. Project memory (optional, default OFF) ───────────────────
  if (options.projectMemory) {
    await walkDirEntries({
      rootDir: path.join(dataRoot, 'project-memory'),
      bucket: 'bridge-data',
      relPrefix: 'project-memory',
      moduleId: 'projectMemory',
      isSanitized,
      guards,
      entries,
      warnings,
    });
  }

  // Deduplicate by archivePath (first wins)
  const seenArchive = new Set();
  const dedupedEntries = [];
  for (const e of entries) {
    const k = e.archivePath.toLowerCase();
    if (seenArchive.has(k)) continue;
    seenArchive.add(k);
    dedupedEntries.push(e);
  }

  // Compute per-module stats
  const moduleStats = {};
  for (const def of BACKUP_MODULE_DEFS) {
    moduleStats[def.id] = {
      id: def.id,
      name: def.name,
      enabled: def.id === 'core'
        ? true
        : def.id === 'secrets'
          ? !isSanitized
          : Boolean(options[def.id]),
      fileCount: 0,
      bytes: 0,
    };
  }

  let totalBytes = 0;
  let secretFileCount = 0;
  for (const e of dedupedEntries) {
    totalBytes += e.size || 0;
    if (moduleStats[e.moduleId]) {
      moduleStats[e.moduleId].fileCount++;
      moduleStats[e.moduleId].bytes += e.size || 0;
    }
    const base = path.basename(e.relPath).toLowerCase();
    if (
      e.moduleId === 'secrets' ||
      e.moduleId === 'memberAccounts' ||
      CONNECTOR_SECRET_NAMES.has(base)
    ) {
      secretFileCount++;
    }
  }

  const pathMappings = await detectPathMappings(dedupedEntries, {
    homeDir,
    dataRoot,
    bridgeParentRoot,
    localPluginsMeta,
  });

  // Inventory names for easy diffing (skills, market plugins, local plugins)
  const skillsSet = new Set();
  const marketPluginsSet = new Set();
  for (const e of dedupedEntries) {
    if (e.bucket === 'bridge-data') {
      const mSkill = /^extensions\/(?:shared\/)?skills\/([^/]+)\//.exec(e.relPath);
      if (mSkill) skillsSet.add(mSkill[1]);
      const mPlug = /^plugins\/([^/]+)\//.exec(e.relPath);
      if (mPlug) marketPluginsSet.add(mPlug[1]);
    } else if (e.bucket === 'host-home') {
      const mHostSkill = /^\.(?:claude|agents)\/skills\/([^/]+)\//.exec(e.relPath);
      if (mHostSkill) skillsSet.add(mHostSkill[1]);
    }
  }

  return {
    options,
    entries: dedupedEntries,
    totalFiles: dedupedEntries.length,
    totalBytes,
    secretFileCount,
    moduleStats: Object.values(moduleStats),
    localPlugins: localPluginsMeta,
    pathMappings,
    warnings,
    inventory: {
      skills: [...skillsSet].sort(),
      marketPlugins: [...marketPluginsSet].sort(),
      localPlugins: localPluginsMeta.map((p) => p.id).sort(),
    },
  };
}
