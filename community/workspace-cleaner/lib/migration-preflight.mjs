import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  normPath,
  pathKey,
  toFsPath,
  within,
  driveOf,
  isDriveRoot,
  existsAnySync,
  existsDirSync,
  safeReadJsonSync,
  formatBytes,
  yieldLoop,
  IS_WIN,
} from './utils.mjs';
import { resolveBackupDir } from './backup-manager.mjs';

const RESERVE_MIN_BYTES = 2 * 1024 ** 3; // 2 GB
const RESERVE_RATIO = 0.1; // 10%
const AUDIT_CACHE_TTL_MS = 30_000;
const SKIP_SCAN_NAMES = new Set([
  'inetcache',
  'content.ie5',
  '$recycle.bin',
  'system volume information',
]);

const auditCache = new Map();

export function encodeClaudeCwd(p) {
  return String(p || '').replace(/[^a-zA-Z0-9]/g, '-');
}

export function resolveBridgePort(dataRoot, cfg = {}) {
  const candidates = [
    process.env.BRIDGE_SERVER_PORT,
    process.env.PORT,
    dataRoot ? safeReadJsonSync(path.join(dataRoot, 'config.json'), {})?.port : null,
    cfg?.port,
    8787,
  ];
  for (const raw of candidates) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  }
  return 8787;
}

export async function getDriveSpaceForPath(targetPath) {
  const np = normPath(targetPath);
  if (!np) return null;
  const root = IS_WIN ? `${driveOf(np)}\\` : '/';
  if (IS_WIN && root === 'UNKNOWN\\') return null;
  try {
    const st = await fsp.statfs(root);
    const bsize = Number(st.bsize) || 4096;
    const totalBytes = Math.max(0, Number(st.blocks || 0) * bsize);
    const availBlocks = Number(st.bavail ?? st.bfree ?? 0);
    const freeBytes = Math.max(0, availBlocks * bsize);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const freePct = totalBytes > 0 ? Number(((freeBytes / totalBytes) * 100).toFixed(1)) : 0;
    return {
      drive: IS_WIN ? driveOf(np) : '/',
      path: root,
      label: IS_WIN ? `${driveOf(np)} 盘` : '/',
      totalBytes,
      freeBytes,
      usedBytes,
      freePct,
    };
  } catch {
    return null;
  }
}

export async function detectDrivesWithSpace() {
  if (!IS_WIN) {
    const d = await getDriveSpaceForPath('/');
    return d ? [d] : [];
  }
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZAB';
  const list = await Promise.all(
    letters.split('').map(async (ch) => {
      const p = `${ch}:\\`;
      try {
        const st = await fsp.stat(p);
        if (!st.isDirectory()) return null;
        return await getDriveSpaceForPath(p);
      } catch {
        return null;
      }
    })
  );
  return list.filter(Boolean);
}

export function discoverLocalPlugins(dataRoot, vaultPath = '') {
  const pluginsJson = dataRoot ? safeReadJsonSync(path.join(dataRoot, 'plugins.json'), {}) : {};
  const list = [];
  const seen = new Set();
  if (Array.isArray(pluginsJson?.local)) {
    for (const raw of pluginsJson.local) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const src = normPath(raw);
      const k = pathKey(src);
      if (!src || seen.has(k)) continue;
      seen.add(k);
      const exists = existsDirSync(src);
      const manifest = exists ? safeReadJsonSync(path.join(src, 'bridge-plugin.json'), null) : null;
      const base = path.basename(src) || 'plugin';
      const id = String(manifest?.id || base).trim();
      const name = String(manifest?.name || manifest?.title || id).trim();
      list.push({
        id,
        name,
        path: src,
        exists,
        insideAdminVault: Boolean(vaultPath && within(vaultPath, src)),
      });
    }
  }
  return list;
}

export function resolveClaudeConfigDir() {
  const envDir = String(process.env.CLAUDE_CONFIG_DIR || '').trim();
  return envDir ? normPath(envDir) : normPath(path.join(os.homedir(), '.claude'));
}

const GENERIC_PLUGIN_DIR_NAMES = new Set([
  'bridge-plugin',
  'bridge-plugins',
  'bridgeplugin',
  'bridgeplugins',
  'plugin',
  'plugins',
  'plugins-dev',
  'bridge',
  'integration',
  'integrations',
  'src',
  'dist',
  'app',
  'pkg',
  'package',
]);

const WIN_RESERVED_DIR_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizePluginFolderName(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80);
  if (!cleaned || WIN_RESERVED_DIR_RE.test(cleaned)) return '';
  return cleaned;
}

function loosePluginNameKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[-_\s]+/g, '')
    .replace(/s$/, '');
}

function isDisallowedPluginDirName(cand, outerLoose) {
  if (!cand) return true;
  const lower = cand.toLowerCase();
  if (GENERIC_PLUGIN_DIR_NAMES.has(lower)) return true;
  if (outerLoose && loosePluginNameKey(cand) === outerLoose) return true;
  return false;
}

function extractMeaningfulAncestor(srcPath, outerLoose, extraAvoidKeys = []) {
  const avoidSet = new Set(extraAvoidKeys.filter(Boolean));
  let cur = path.dirname(normPath(srcPath));
  for (let depth = 0; depth < 3 && cur && !isDriveRoot(cur); depth++) {
    const seg = sanitizePluginFolderName(path.basename(cur));
    const lk = loosePluginNameKey(seg);
    if (seg && !isDisallowedPluginDirName(seg, outerLoose) && !avoidSet.has(lk)) {
      return seg;
    }
    const next = normPath(path.dirname(cur));
    if (!next || pathKey(next) === pathKey(cur)) break;
    cur = next;
  }
  return '';
}

function pickPluginFolderName(p, { normTarget, outerLoose, basenameCounts, usedNames }) {
  const base = sanitizePluginFolderName(path.basename(p.path));
  const idName = sanitizePluginFolderName(p.id);
  const ancestorForId = extractMeaningfulAncestor(p.path, outerLoose, [loosePluginNameKey(idName)]);
  const ancestorForBase = extractMeaningfulAncestor(p.path, outerLoose, [loosePluginNameKey(base)]);

  const baseIsCleanUnique =
    Boolean(base) &&
    !isDisallowedPluginDirName(base, outerLoose) &&
    (basenameCounts.get(base.toLowerCase()) || 0) <= 1 &&
    !usedNames.has(base.toLowerCase());

  const rawCandidates = [];
  if (baseIsCleanUnique) {
    rawCandidates.push(base);
  }
  // Prefer semantic idName when base is generic (e.g. bridge-plugin), collides with outer dir, or duplicates another plugin
  if (!isDisallowedPluginDirName(idName, outerLoose)) {
    rawCandidates.push(idName);
  }
  if (!isDisallowedPluginDirName(base, outerLoose)) {
    rawCandidates.push(base);
  }
  if (ancestorForId && idName && loosePluginNameKey(ancestorForId) !== loosePluginNameKey(idName)) {
    rawCandidates.push(sanitizePluginFolderName(`${ancestorForId}-${idName}`));
  }
  if (ancestorForBase && base && loosePluginNameKey(ancestorForBase) !== loosePluginNameKey(base)) {
    rawCandidates.push(sanitizePluginFolderName(`${ancestorForBase}-${base}`));
  }
  const stem = !isDisallowedPluginDirName(idName, outerLoose)
    ? idName
    : (!isDisallowedPluginDirName(base, outerLoose) ? base : (ancestorForId || ancestorForBase || 'bridge-mod'));
  for (const suffix of ['ext', 'mod', 'pkg', 'addon']) {
    rawCandidates.push(sanitizePluginFolderName(`${stem}-${suffix}`));
  }
  if (ancestorForId) {
    for (const suffix of ['ext', 'mod', 'pkg']) {
      rawCandidates.push(sanitizePluginFolderName(`${ancestorForId}-${suffix}`));
    }
  }

  for (const cand of rawCandidates) {
    if (!cand || isDisallowedPluginDirName(cand, outerLoose)) continue;
    if (!usedNames.has(cand.toLowerCase())) {
      return cand;
    }
  }

  // Last-resort deterministic non-numeric hash suffix if all semantic variants collided
  const shortHash = hashKey(pathKey(p.path)).slice(0, 4);
  let fallback = sanitizePluginFolderName(`${stem}-${shortHash}`) || `mod-${shortHash}`;
  let guard = 0;
  while ((usedNames.has(fallback.toLowerCase()) || isDisallowedPluginDirName(fallback, outerLoose)) && guard < 16) {
    guard++;
    fallback = sanitizePluginFolderName(`${stem}-${hashKey(`${p.path}#${guard}`).slice(0, 5)}`);
  }
  return fallback;
}

export function buildPluginMoves(selectedPlugins, pluginsTarget, allLocalPlugins = selectedPlugins) {
  const normTarget = pluginsTarget ? normPath(pluginsTarget) : '';
  const outerLoose = normTarget ? loosePluginNameKey(path.basename(normTarget)) : '';
  const usedNames = new Set();
  const basenameCounts = new Map();

  // Pass 0: count source basenames across ALL registered plugins so duplicates switch to semantic idName
  for (const p of allLocalPlugins || []) {
    const b = sanitizePluginFolderName(path.basename(p.path));
    if (b) basenameCounts.set(b.toLowerCase(), (basenameCounts.get(b.toLowerCase()) || 0) + 1);
  }

  // Pass 1: reserve folder names already occupying pluginsTarget across ALL registered plugins
  for (const p of allLocalPlugins || []) {
    if (normTarget && within(normTarget, p.path)) {
      const relFirst = path.relative(normTarget, p.path).split(/[\\/]+/)[0] || path.basename(p.path);
      if (relFirst) usedNames.add(relFirst.toLowerCase());
    }
  }

  // Pass 2: assign non-colliding semantic destinations (never matching outer folder name, avoiding numeric suffixes)
  return (selectedPlugins || []).map((p) => {
    const alreadyAtTarget = Boolean(normTarget && within(normTarget, p.path));
    let dst = '';
    if (alreadyAtTarget) {
      dst = p.path;
    } else if (normTarget) {
      const folderName = pickPluginFolderName(p, {
        normTarget,
        outerLoose,
        basenameCounts,
        usedNames,
      });
      usedNames.add(folderName.toLowerCase());
      dst = normPath(path.join(normTarget, folderName));
    }
    return {
      id: p.id,
      name: p.name,
      src: p.path,
      dst,
      exists: Boolean(p.exists),
      insideAdminVault: Boolean(p.insideAdminVault),
      alreadyAtTarget,
      estimatedFiles: 0,
      estimatedBytes: 0,
    };
  });
}

function countLiveRunEntries(dataRoot) {
  if (!dataRoot) return { liveRuns: 0, inflightRuns: 0 };
  let liveRuns = 0;
  let inflightRuns = 0;
  const live = safeReadJsonSync(path.join(dataRoot, 'live-runs.json'), null);
  if (live && typeof live === 'object') {
    liveRuns = Array.isArray(live)
      ? live.length
      : (live.runs && typeof live.runs === 'object'
        ? Object.keys(live.runs).length
        : Object.keys(live).filter((k) => k !== 'v' && k !== 'version' && k !== 'updatedAt').length);
  }
  const inflight = safeReadJsonSync(path.join(dataRoot, 'inflight-runs.json'), null);
  if (inflight && typeof inflight === 'object') {
    inflightRuns = Array.isArray(inflight)
      ? inflight.length
      : (inflight.runs && typeof inflight.runs === 'object'
        ? Object.keys(inflight.runs).length
        : Object.keys(inflight).filter((k) => k !== 'v' && k !== 'version' && k !== 'updatedAt').length);
  }
  return { liveRuns, inflightRuns };
}

export async function probeBridgeLiveStatus(port, dataRoot = '') {
  const fileCounts = countLiveRunEntries(dataRoot);
  const httpRes = await new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    try {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/admin/service',
          method: 'GET',
          timeout: 1800,
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (body.length < 32768) body += chunk;
          });
          res.on('end', () => {
            let parsed = null;
            try { parsed = JSON.parse(body); } catch {}
            done({ statusCode: res.statusCode || 0, data: parsed });
          });
        }
      );
      req.on('timeout', () => {
        try { req.destroy(); } catch {}
        done({ statusCode: 0, data: null });
      });
      req.on('error', () => done({ statusCode: 0, data: null }));
      req.end();
    } catch {
      done({ statusCode: 0, data: null });
    }
  });

  const d = httpRes.data && typeof httpRes.data === 'object' ? httpRes.data : null;
  const apiLiveTurns = Number(d?.liveTurns ?? d?.activeTurns ?? 0) || 0;
  const apiExtLiveTurns = Number(d?.extLiveTurns ?? 0) || 0;
  const liveTurns = d ? apiLiveTurns : fileCounts.liveRuns;
  const extLiveTurns = d ? apiExtLiveTurns : fileCounts.inflightRuns;

  return {
    port,
    reachable: httpRes.statusCode > 0,
    apiAuthorized: httpRes.statusCode === 200 && Boolean(d),
    pid: Number(d?.pid || process.pid) || process.pid,
    supervisor: String(d?.supervisor || process.env.BRIDGE_SUPERVISED || ''),
    liveTurns,
    extLiveTurns,
    totalActiveTurns: liveTurns + extLiveTurns,
    fileFallbackCounts: fileCounts,
  };
}

function checkSystemDirProblem(usersRoot, systemDir) {
  if (!usersRoot || !systemDir) return '';
  if (pathKey(usersRoot) === pathKey(systemDir)) {
    return '账号系统目录（systemDir）不能与用户空间根目录相同';
  }
  if (within(systemDir, usersRoot)) {
    return '用户空间根目录不能位于账号系统目录内部';
  }
  if (within(usersRoot, systemDir)) {
    const rel = path.relative(normPath(usersRoot), normPath(systemDir));
    const first = rel.split(/[\\/]+/)[0] || '';
    if (first && !first.startsWith('_')) {
      return `账号系统目录位于用户空间内时，首层目录名必须以 _ 开头（当前为 ${first}）`;
    }
  }
  return '';
}

export function readRuntimePaths(runtimeCtx = {}, cfg = {}) {
  const dataRoot = normPath(runtimeCtx.dataRoot || '');
  const bridgeConfig = dataRoot ? safeReadJsonSync(path.join(dataRoot, 'config.json'), {}) : {};
  const usersRoot = normPath(
    runtimeCtx.usersRoot || bridgeConfig?.usersRoot || (dataRoot ? path.join(dataRoot, 'users') : '')
  );
  const systemDir = normPath(
    runtimeCtx.systemDir || bridgeConfig?.systemDir || (usersRoot ? path.join(usersRoot, '_system') : '')
  );
  const vaultPath = normPath(
    runtimeCtx.vaultPath || bridgeConfig?.vaultPath || runtimeCtx.workspaceRoots?.[0]?.path || ''
  );
  const bridgeParentRoot = normPath(
    runtimeCtx.bridgeParentRoot || (dataRoot ? path.dirname(dataRoot) : '')
  );
  const configDir = bridgeParentRoot ? normPath(path.join(bridgeParentRoot, 'config')) : '';
  const homeDir = normPath(os.homedir());
  const quarantineDir = normPath(runtimeCtx.quarantineDir || cfg?.quarantineDir || '');
  const backupDir = normPath(runtimeCtx.backupDir || resolveBackupDir(cfg));
  const pluginDataDir = normPath(runtimeCtx.pluginDataDir || '');
  const programRoot = normPath(runtimeCtx.programRoot || '');
  const port = resolveBridgePort(dataRoot, cfg);
  const localPlugins = discoverLocalPlugins(dataRoot, vaultPath);

  return {
    dataRoot,
    bridgeParentRoot,
    configDir,
    homeDir,
    programRoot,
    usersRoot,
    systemDir,
    systemDirIsInsideUsersRoot: Boolean(usersRoot && systemDir && within(usersRoot, systemDir)),
    vaultPath,
    quarantineDir,
    backupDir,
    pluginDataDir,
    port,
    localPlugins,
  };
}

export function normalizeMigrationPlanInput(rawInput = {}, runtimeCtx = {}, cfg = {}) {
  const cur = readRuntimePaths(runtimeCtx, cfg);
  const src = rawInput?.plan && typeof rawInput.plan === 'object' ? rawInput.plan : rawInput;
  const migrateUsers = Boolean(src?.migrateUsers);
  const migratePlugins = Boolean(src?.migratePlugins);
  const migrateAdmin = Boolean(src?.migrateAdmin);
  const usersTarget = src?.usersTarget ? normPath(String(src.usersTarget)) : '';
  const pluginsTarget = src?.pluginsTarget ? normPath(String(src.pluginsTarget)) : '';
  const adminTarget = src?.adminTarget ? normPath(String(src.adminTarget)) : '';
  const keepSystemDirLocal = src?.keepSystemDirLocal !== false;
  const excludeUsersRootNodeModules = src?.excludeUsersRootNodeModules !== false;

  const newSystemDir = migrateUsers
    ? (keepSystemDirLocal ? cur.systemDir : (usersTarget ? normPath(path.join(usersTarget, '_system')) : ''))
    : cur.systemDir;

  let selectedPluginsOption = null;
  let selectedLocalPlugins = cur.localPlugins;
  if (Array.isArray(src?.selectedPlugins)) {
    const wantedKeys = new Set();
    const wantedIds = new Set();
    for (const item of src.selectedPlugins) {
      const s = String(item || '').trim();
      if (!s) continue;
      wantedKeys.add(pathKey(s));
      wantedIds.add(s);
    }
    selectedLocalPlugins = cur.localPlugins.filter(
      (p) => wantedKeys.has(pathKey(p.path)) || wantedIds.has(p.id)
    );
    selectedPluginsOption = selectedLocalPlugins.map((p) => p.path);
  }

  const pluginMoves = buildPluginMoves(selectedLocalPlugins, pluginsTarget, cur.localPlugins);
  const adminExcludedSubdirs = (migratePlugins && migrateAdmin)
    ? pluginMoves.filter((pm) => pm.insideAdminVault && pm.exists).map((pm) => pm.src)
    : [];

  return {
    options: {
      migrateUsers,
      usersTarget,
      keepSystemDirLocal,
      excludeUsersRootNodeModules,
      migratePlugins,
      pluginsTarget,
      selectedPlugins: selectedPluginsOption,
      migrateAdmin,
      adminTarget,
    },
    current: cur,
    newSystemDir,
    pluginMoves,
    selectedPlugins: selectedPluginsOption,
    allLocalPlugins: cur.localPlugins,
    adminExcludedSubdirs,
  };
}

async function inspectDirTreeCached(
  sourceRoot,
  { excludeTopNames = [], excludeAbsDirs = [], budgetMs = 20_000 } = {}
) {
  const normRoot = normPath(sourceRoot);
  const exSet = new Set(excludeTopNames.map((n) => String(n || '').toLowerCase()).filter(Boolean));
  const exAbsKeys = new Set(excludeAbsDirs.map((p) => pathKey(p)).filter(Boolean));
  const cacheKey = `${pathKey(normRoot)}|${[...exSet].sort().join(',')}|${[...exAbsKeys].sort().join(',')}`;
  const now = Date.now();
  const cached = auditCache.get(cacheKey);
  if (cached && now - cached.at < AUDIT_CACHE_TTL_MS) {
    return cached.data;
  }

  const startedAt = Date.now();
  const rootLen = normRoot.length;
  let totalFiles = 0;
  let totalDirs = 0;
  let totalBytes = 0;
  let relativeSymlinkCount = 0;
  let nodeModulesBinCount = 0;
  let truncatedByBudget = false;
  let maxRelLen = 0;
  const relLengthsGt180 = [];
  const pyvenvPaths = [];
  const gitWorktreeFiles = [];
  const absoluteSymlinks = [];

  const stack = [{ dir: normRoot, depth: 0 }];
  let ops = 0;

  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (Date.now() - startedAt > budgetMs) {
      truncatedByBudget = true;
      break;
    }

    let entries;
    try {
      entries = await fsp.readdir(toFsPath(dir), { withFileTypes: true });
    } catch {
      continue;
    }

    const filesToStat = [];
    for (const d of entries) {
      const name = d.name;
      const lower = name.toLowerCase();
      if (SKIP_SCAN_NAMES.has(lower)) continue;
      if (depth === 0 && exSet.has(lower)) continue;

      const full = path.join(dir, name);
      if (exAbsKeys.size > 0 && exAbsKeys.has(pathKey(full))) continue;

      const relLen = full.length - rootLen;
      if (relLen > maxRelLen) maxRelLen = relLen;
      if (relLen > 180) relLengthsGt180.push(relLen);

      if (d.isSymbolicLink()) {
        try {
          const linkTarget = await fsp.readlink(toFsPath(full));
          if (/^[A-Za-z]:[\\/]|^\\\\/.test(linkTarget)) {
            if (absoluteSymlinks.length < 25) {
              absoluteSymlinks.push({ path: full, target: linkTarget });
            }
          } else {
            relativeSymlinkCount++;
          }
        } catch {
          relativeSymlinkCount++;
        }
        continue;
      }

      if (d.isDirectory()) {
        totalDirs++;
        if (lower === '.bin' && path.basename(dir).toLowerCase() === 'node_modules') {
          nodeModulesBinCount++;
        }
        stack.push({ dir: full, depth: depth + 1 });
      } else if (d.isFile()) {
        totalFiles++;
        if (lower === 'pyvenv.cfg' && pyvenvPaths.length < 40) {
          pyvenvPaths.push(path.dirname(full));
        } else if (lower === '.git' && gitWorktreeFiles.length < 40) {
          gitWorktreeFiles.push(full);
        }
        filesToStat.push(full);
      }
    }

    for (let i = 0; i < filesToStat.length; i += 24) {
      const slice = filesToStat.slice(i, i + 24);
      const sizes = await Promise.all(
        slice.map(async (fp) => {
          try {
            const st = await fsp.lstat(toFsPath(fp));
            return Number(st.size) || 0;
          } catch {
            return 0;
          }
        })
      );
      for (const s of sizes) totalBytes += s;
      ops += slice.length;
      if (ops >= 200) {
        ops = 0;
        await yieldLoop();
        if (Date.now() - startedAt > budgetMs) {
          truncatedByBudget = true;
          break;
        }
      }
    }

    ops++;
    if (ops >= 200) {
      ops = 0;
      await yieldLoop();
    }
  }

  const data = {
    sourceRoot: normRoot,
    totalFiles,
    totalDirs,
    totalBytes,
    relativeSymlinkCount,
    absoluteSymlinks,
    pyvenvPaths,
    gitWorktreeFiles,
    nodeModulesBinCount,
    maxRelLen,
    relLengthsGt180,
    truncatedByBudget,
    durationMs: Date.now() - startedAt,
  };
  auditCache.set(cacheKey, { at: Date.now(), data });
  return data;
}

function evaluateLongPathStats(audit, oldRoot, newRoot) {
  const oldLen = normPath(oldRoot).length;
  const newLen = normPath(newRoot || oldRoot).length;
  let oldOver240 = 0;
  let oldOver260 = 0;
  let newOver240 = 0;
  let newOver260 = 0;
  let resolvedOver260 = 0;

  for (const rl of audit.relLengthsGt180 || []) {
    const ol = oldLen + rl;
    const nl = newLen + rl;
    if (ol > 240) oldOver240++;
    if (ol > 260) oldOver260++;
    if (nl > 240) newOver240++;
    if (nl > 260) newOver260++;
    if (ol > 260 && nl <= 260) resolvedOver260++;
  }
  return {
    oldMaxLen: oldLen + (audit.maxRelLen || 0),
    newMaxLen: newLen + (audit.maxRelLen || 0),
    oldOver240,
    oldOver260,
    newOver240,
    newOver260,
    resolvedOver260,
  };
}

function findKnownPresyncTargets(backupDir) {
  const set = new Set();
  const root = backupDir ? path.join(normPath(backupDir), 'migrations') : '';
  if (!root || !existsDirSync(root)) return set;
  try {
    for (const d of fs.readdirSync(toFsPath(root), { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const st = safeReadJsonSync(path.join(root, d.name, 'state.json'), null);
      if (!st || !st.presync || !st.presync.lastRunAt) continue;
      if (st.users?.enabled && st.users.target) set.add(pathKey(st.users.target));
      if (st.plugins?.enabled && st.plugins.target) set.add(pathKey(st.plugins.target));
      if (st.admin?.enabled && st.admin.target) set.add(pathKey(st.admin.target));
    }
  } catch {}
  return set;
}

async function checkTargetDirState(targetDir, knownPresyncKeys) {
  if (!targetDir || !existsDirSync(targetDir)) {
    return { exists: false, isEmpty: true, isKnownPresync: false };
  }
  try {
    const entries = await fsp.readdir(toFsPath(targetDir));
    return {
      exists: true,
      isEmpty: entries.length === 0,
      isKnownPresync: knownPresyncKeys.has(pathKey(targetDir)),
    };
  } catch {
    return { exists: true, isEmpty: false, isKnownPresync: false };
  }
}

function listMatchingClaudeProjectSlugs(baseDir, oldRoot) {
  if (!baseDir || !oldRoot || !existsDirSync(baseDir)) return [];
  const slug = encodeClaudeCwd(oldRoot);
  if (!slug) return [];
  const lowerSlug = slug.toLowerCase();
  try {
    return fs
      .readdirSync(toFsPath(baseDir), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .filter((name) => {
        const l = name.toLowerCase();
        return l === lowerSlug || l.startsWith(lowerSlug + '-');
      });
  } catch {
    return [];
  }
}

function inspectAdminExtraDependencies(oldVaultPath, dataRoot, runtimeCtx, localPlugins) {
  const localPluginsInVault = localPlugins
    .filter((p) => p.insideAdminVault)
    .map((p) => p.path);

  const claudeProjectsDir = path.join(resolveClaudeConfigDir(), 'projects');
  const matchingClaudeSlugs = listMatchingClaudeProjectSlugs(claudeProjectsDir, oldVaultPath);

  const sharedMemStore = dataRoot
    ? safeReadJsonSync(path.join(dataRoot, 'plugin-data', 'shared-memory', 'store.json'), null)
    : null;
  let sharedMemorySlugRefs = 0;
  if (sharedMemStore) {
    const oldSlug = encodeClaudeCwd(oldVaultPath).toLowerCase();
    const text = JSON.stringify(sharedMemStore).toLowerCase();
    const re = new RegExp(`cc/${oldSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'g');
    sharedMemorySlugRefs = (text.match(re) || []).length;
  }

  const scatteredUnmigrated = [];
  const homeBridgeWs = normPath(path.join(os.homedir(), 'Bridge Workspaces'));
  if (existsDirSync(homeBridgeWs)) {
    scatteredUnmigrated.push({ label: 'Bridge 快捷保存工作区', path: homeBridgeWs, reason: '硬编码在用户主目录，不随主空间迁出' });
  }
  const homeQuick = normPath(path.join(os.homedir(), '.bridge-quickchat'));
  if (existsDirSync(homeQuick)) {
    scatteredUnmigrated.push({ label: 'Bridge 临时快照桶', path: homeQuick, reason: '硬编码在用户主目录，不随主空间迁出' });
  }
  for (const w of runtimeCtx.workspaceRoots || []) {
    if (w?.path && !within(oldVaultPath, w.path)) {
      scatteredUnmigrated.push({ label: `额外挂载位置 (${w.name || 'UNC/跨盘'})`, path: w.path, reason: '非主空间目录，本次保持原位' });
    }
  }
  for (const p of ['D:\\openmotion', 'D:\\openmotion-data']) {
    if (existsDirSync(p) && !within(oldVaultPath, p)) {
      scatteredUnmigrated.push({ label: 'OpenMotion 独立目录', path: p, reason: '独立于主空间，无影响' });
    }
  }

  const agyCwdMemoryDirs = [];
  const pmDir = dataRoot ? path.join(dataRoot, 'project-memory') : '';
  if (pmDir && existsDirSync(pmDir)) {
    try {
      for (const e of fs.readdirSync(toFsPath(pmDir), { withFileTypes: true })) {
        if (e.isDirectory() && e.name.startsWith('agy-cwd-')) {
          agyCwdMemoryDirs.push(path.join(pmDir, e.name));
        }
      }
    } catch {}
  }

  const collabSpaces = dataRoot ? safeReadJsonSync(path.join(dataRoot, 'collab-spaces.json'), {}) : {};
  const collabInVault = Array.isArray(collabSpaces?.spaces)
    ? collabSpaces.spaces.filter((s) => s?.path && within(oldVaultPath, s.path)).map((s) => normPath(s.path))
    : [];

  return {
    localPluginsInVault,
    matchingClaudeSlugs,
    sharedMemorySlugRefs,
    scatteredUnmigrated,
    agyCwdMemoryDirs,
    collabInVault,
  };
}

function inspectUsersExtraDependencies(oldUsersRoot, dataRoot) {
  const strayItems = [];
  for (const name of ['node_modules', 'package.json', 'package-lock.json']) {
    const fp = path.join(oldUsersRoot, name);
    if (existsAnySync(fp)) strayItems.push(fp);
  }

  const accountDirs = [];
  let hasServiceAccounts = false;
  try {
    for (const e of fs.readdirSync(toFsPath(oldUsersRoot), { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith('_') || e.name === 'node_modules') continue;
      accountDirs.push(e.name);
      if (e.name.startsWith('mm-svc-')) hasServiceAccounts = true;
    }
  } catch {}

  const miaowMotionStore = dataRoot
    ? safeReadJsonSync(path.join(dataRoot, 'plugin-data', 'miaow-motion', 'store.json'), null)
    : null;
  const hasMiaowMotionWorkDirRefs = Boolean(
    miaowMotionStore && JSON.stringify(miaowMotionStore).toLowerCase().includes(pathKey(oldUsersRoot))
  );

  return {
    strayItems,
    accountCount: accountDirs.length,
    accountDirs,
    hasServiceAccounts,
    hasMiaowMotionWorkDirRefs,
  };
}

export async function runMigrationPreflight(planInput, runtimeCtx, cfg = {}) {
  const { options, current, newSystemDir, pluginMoves, adminExcludedSubdirs } =
    normalizeMigrationPlanInput(planInput, runtimeCtx, cfg);
  const blockers = [];
  const warnings = [];
  const autoFixItems = [];
  const manualBoundaryItems = [];

  const [drives, liveStatus] = await Promise.all([
    detectDrivesWithSpace(),
    probeBridgeLiveStatus(current.port, current.dataRoot),
  ]);
  const knownPresyncKeys = findKnownPresyncTargets(current.backupDir);

  if (!options.migrateUsers && !options.migratePlugins && !options.migrateAdmin) {
    blockers.push({
      code: 'NO_SPACE_SELECTED',
      space: 'global',
      message: '请至少勾选一种要迁移的空间（普通用户空间、本地开发插件 或 管理员主空间）。',
    });
  }

  const baseForbidden = [
    { label: 'Bridge 数据根 (dataRoot)', path: current.dataRoot },
    { label: 'Bridge 程序目录 (programRoot)', path: current.programRoot },
    { label: '维护中心隔离区 (quarantineDir)', path: current.quarantineDir },
    { label: '维护中心备份目录 (backupDir)', path: current.backupDir },
    { label: '维护中心插件数据目录 (pluginDataDir)', path: current.pluginDataDir },
    { label: '账号系统库 (systemDir)', path: current.systemDir },
    { label: 'Windows 系统目录', path: 'C:\\Windows' },
    { label: 'Program Files', path: 'C:\\Program Files' },
    { label: 'Program Files (x86)', path: 'C:\\Program Files (x86)' },
  ].filter((x) => Boolean(x.path));

  const validateSingleTarget = async (space, label, source, target, extraForbidden = [], requireSource = true) => {
    if (requireSource && (!source || !existsDirSync(source))) {
      blockers.push({
        code: 'SOURCE_NOT_FOUND',
        space,
        message: `${label}当前源目录不存在或不可访问：${source || '（未配置）'}`,
      });
      return null;
    }
    if (!target) {
      blockers.push({
        code: 'TARGET_EMPTY',
        space,
        message: `请为「${label}」指定目标目录。`,
      });
      return null;
    }
    if (isDriveRoot(target)) {
      const hint = space === 'users' ? 'BridgeUsers' : (space === 'plugins' ? 'BridgePlugins' : 'AIWORK');
      blockers.push({
        code: 'TARGET_IS_DRIVE_ROOT',
        space,
        message: `${label}的目标目录不能直接设为磁盘根目录（${target}），请指定独立子目录（如 ${driveOf(target)}\\${hint}）。`,
      });
      return null;
    }
    if (requireSource && source) {
      if (pathKey(source) === pathKey(target)) {
        blockers.push({
          code: 'TARGET_EQUALS_SOURCE',
          space,
          message: `${label}的目标路径与当前源路径完全相同（${target}），无需迁移。`,
        });
        return null;
      }
      if (within(source, target) || within(target, source)) {
        blockers.push({
          code: 'TARGET_NESTED_IN_SOURCE',
          space,
          message: `${label}的目标路径不能与源路径互相包含：${source} ↔ ${target}`,
        });
        return null;
      }
    }

    for (const f of [...baseForbidden, ...extraForbidden]) {
      if (!f.path) continue;
      if (within(f.path, target) || within(target, f.path)) {
        blockers.push({
          code: 'TARGET_OVERLAPS_FORBIDDEN',
          space,
          message: `${label}目标路径（${target}）与「${f.label}」（${f.path}）存在重叠或包含冲突。`,
        });
        return null;
      }
    }

    const driveInfo = await getDriveSpaceForPath(target);
    if (!driveInfo) {
      blockers.push({
        code: 'TARGET_DRIVE_UNAVAILABLE',
        space,
        message: `${label}目标路径所在磁盘不可访问或不存在：${target}`,
      });
      return null;
    }
    return driveInfo;
  };

  // Mutual target overlap check across all 3 selected spaces
  const chosenTargets = [
    options.migrateUsers && options.usersTarget ? { space: 'users', label: '普通用户空间目标', path: options.usersTarget } : null,
    options.migratePlugins && options.pluginsTarget ? { space: 'plugins', label: '本地开发插件目标', path: options.pluginsTarget } : null,
    options.migrateAdmin && options.adminTarget ? { space: 'admin', label: '管理员主空间目标', path: options.adminTarget } : null,
  ].filter(Boolean);

  for (let i = 0; i < chosenTargets.length; i++) {
    for (let j = i + 1; j < chosenTargets.length; j++) {
      const a = chosenTargets[i];
      const b = chosenTargets[j];
      if (within(a.path, b.path) || within(b.path, a.path)) {
        blockers.push({
          code: 'TARGETS_OVERLAP',
          space: 'global',
          message: `${a.label}（${a.path}）与${b.label}（${b.path}）不可相同或互相包含。`,
        });
      }
    }
  }

  let usersDrive = null;
  let pluginsDrive = null;
  let adminDrive = null;

  if (options.migrateUsers) {
    const sysProblem = options.usersTarget ? checkSystemDirProblem(options.usersTarget, newSystemDir) : '';
    if (sysProblem) {
      blockers.push({ code: 'SYSTEM_DIR_INVALID', space: 'users', message: sysProblem });
    }
    const extraForUsers = [
      ...(current.vaultPath ? [{ label: '当前管理员主空间 (vaultPath)', path: current.vaultPath }] : []),
      ...(runtimeCtx.workspaceRoots || []).map((w) => ({ label: `工作空间 (${w.name})`, path: w.path })),
      ...(current.localPlugins || []).map((p) => ({ label: `已登记本地插件 (${p.name})`, path: p.path })),
    ];
    usersDrive = await validateSingleTarget('users', '普通用户空间', current.usersRoot, options.usersTarget, extraForUsers, true);
    if (!options.keepSystemDirLocal && !current.systemDirIsInsideUsersRoot && current.systemDir && !existsDirSync(current.systemDir)) {
      blockers.push({
        code: 'SYSTEM_DIR_NOT_FOUND',
        space: 'users',
        message: `独立账号系统库（systemDir）当前不存在或不可访问，无法执行 1B 归位迁移：${current.systemDir}`,
      });
    }
  }

  if (options.migratePlugins) {
    const extraForPlugins = [
      ...(current.usersRoot ? [{ label: '当前普通用户空间 (usersRoot)', path: current.usersRoot }] : []),
      ...(current.vaultPath ? [{ label: '当前管理员主空间 (vaultPath)', path: current.vaultPath }] : []),
      ...(runtimeCtx.workspaceRoots || []).map((w) => ({ label: `工作空间 (${w.name})`, path: w.path })),
    ];
    pluginsDrive = await validateSingleTarget('plugins', '本地开发插件', '', options.pluginsTarget, extraForPlugins, false);

    if ((current.localPlugins || []).length === 0) {
      blockers.push({
        code: 'NO_LOCAL_PLUGINS',
        space: 'plugins',
        message: '当前 Bridge 未登记任何本地开发插件（data/plugins.json -> local 为空）。',
      });
    } else if (Array.isArray(options.selectedPlugins) && pluginMoves.length === 0) {
      blockers.push({
        code: 'NO_PLUGINS_SELECTED',
        space: 'plugins',
        message: '已启用「迁移本地开发插件」，请至少勾选 1 个要迁移的本地插件。',
      });
    } else if (options.pluginsTarget) {
      // Ensure pluginsTarget is not inside ANY registered plugin's own directory
      for (const lp of current.localPlugins || []) {
        if (within(lp.path, options.pluginsTarget)) {
          blockers.push({
            code: 'PLUGINS_TARGET_INSIDE_PLUGIN',
            space: 'plugins',
            message: `本地插件目标目录（${options.pluginsTarget}）不能位于插件「${lp.name}」源目录（${lp.path}）内部或与之相同。`,
          });
        }
      }
      if (pluginMoves.length > 0) {
        const pendingMoves = pluginMoves.filter((pm) => !pm.alreadyAtTarget && pm.exists);
        if (pendingMoves.length === 0) {
          blockers.push({
            code: 'ALL_PLUGINS_ALREADY_AT_TARGET',
            space: 'plugins',
            message: `已勾选的 ${pluginMoves.length} 个本地插件均已位于 ${options.pluginsTarget} 内或源目录缺失，无需迁移。`,
          });
        }
      }
    }
  }

  if (options.migrateAdmin) {
    const extraForAdmin = [
      ...(current.usersRoot ? [{ label: '当前普通用户空间 (usersRoot)', path: current.usersRoot }] : []),
      ...(current.localPlugins || []).map((p) => ({ label: `已登记本地插件 (${p.name})`, path: p.path })),
    ];
    adminDrive = await validateSingleTarget('admin', '管理员主空间', current.vaultPath, options.adminTarget, extraForAdmin, true);
  }

  const spaces = {
    users: {
      enabled: options.migrateUsers,
      source: current.usersRoot,
      target: options.usersTarget,
      oldSystemDir: current.systemDir,
      newSystemDir,
      keepSystemDirLocal: options.keepSystemDirLocal,
      oldSystemInOldUsers: current.systemDirIsInsideUsersRoot,
      excludeUsersRootNodeModules: options.excludeUsersRootNodeModules,
      drive: usersDrive,
      stats: null,
      longPaths: null,
      targetState: null,
    },
    plugins: {
      enabled: options.migratePlugins,
      target: options.pluginsTarget,
      moves: pluginMoves,
      drive: pluginsDrive,
      stats: null,
      longPaths: null,
      targetState: null,
    },
    admin: {
      enabled: options.migrateAdmin,
      source: current.vaultPath,
      target: options.adminTarget,
      excludedSubdirs: adminExcludedSubdirs,
      drive: adminDrive,
      stats: null,
      longPaths: null,
      targetState: null,
    },
  };

  const dependencies = {
    users: null,
    plugins: null,
    admin: null,
  };

  // ── 1. Audit Users Space ──
  if (options.migrateUsers && current.usersRoot && existsDirSync(current.usersRoot)) {
    const exTop = [];
    if (options.keepSystemDirLocal && current.systemDirIsInsideUsersRoot) {
      const relFirst = path.relative(current.usersRoot, current.systemDir).split(/[\\/]+/)[0];
      if (relFirst) exTop.push(relFirst);
    }
    if (options.excludeUsersRootNodeModules) {
      exTop.push('node_modules', 'package.json', 'package-lock.json');
    }

    const needSeparateSystemMove = Boolean(
      !options.keepSystemDirLocal &&
      !current.systemDirIsInsideUsersRoot &&
      current.systemDir &&
      newSystemDir &&
      pathKey(current.systemDir) !== pathKey(newSystemDir) &&
      existsDirSync(current.systemDir)
    );

    const [audit, sysAudit, targetState] = await Promise.all([
      inspectDirTreeCached(current.usersRoot, { excludeTopNames: exTop }),
      needSeparateSystemMove ? inspectDirTreeCached(current.systemDir, { budgetMs: 5_000 }) : Promise.resolve(null),
      checkTargetDirState(options.usersTarget, knownPresyncKeys),
    ]);
    const lp = evaluateLongPathStats(audit, current.usersRoot, options.usersTarget || current.usersRoot);
    const extra = inspectUsersExtraDependencies(current.usersRoot, current.dataRoot);

    spaces.users.stats = {
      totalFiles: audit.totalFiles + (sysAudit?.totalFiles || 0),
      totalDirs: audit.totalDirs + (sysAudit?.totalDirs || 0),
      totalBytes: audit.totalBytes + (sysAudit?.totalBytes || 0),
      truncatedByBudget: audit.truncatedByBudget,
      durationMs: audit.durationMs + (sysAudit?.durationMs || 0),
    };
    spaces.users.longPaths = lp;
    spaces.users.targetState = targetState;
    dependencies.users = {
      accountCount: extra.accountCount,
      accountDirs: extra.accountDirs,
      strayItems: extra.strayItems,
      pyvenvPaths: audit.pyvenvPaths,
      nodeModulesBinCount: audit.nodeModulesBinCount,
      relativeSymlinkCount: audit.relativeSymlinkCount,
      absoluteSymlinks: audit.absoluteSymlinks,
      hasServiceAccounts: extra.hasServiceAccounts,
      hasMiaowMotionWorkDirRefs: extra.hasMiaowMotionWorkDirRefs,
    };

    if (targetState.exists && !targetState.isEmpty) {
      warnings.push({
        code: targetState.isKnownPresync ? 'USERS_TARGET_PRESYNC_RESUME' : 'USERS_TARGET_NON_EMPTY',
        space: 'users',
        severity: targetState.isKnownPresync ? 'info' : 'warn',
        message: targetState.isKnownPresync
          ? `普通用户目标目录（${options.usersTarget}）已有上次预同步数据，后续将执行增量同步。`
          : `普通用户目标目录（${options.usersTarget}）已存在且非空，请确认该目录专用于本次迁移。`,
      });
    }

    if (extra.strayItems.length > 0) {
      warnings.push({
        code: 'USERS_ROOT_STRAY_FILES',
        space: 'users',
        severity: 'info',
        message: `检测到 ${current.usersRoot} 根目录存在非账号杂项（${extra.strayItems.map((p) => path.basename(p)).join('、')}），当前策略：${options.excludeUsersRootNodeModules ? '仅跳过根目录这几项（不影响成员子项目内的 node_modules/package.json）' : '一并迁移'}。`,
      });
    }

    if (lp.resolvedOver260 > 0) {
      warnings.push({
        code: 'USERS_LONG_PATH_IMPROVED',
        space: 'users',
        severity: 'info',
        message: `路径缩短红利：原用户目录有 ${lp.oldOver260} 条路径超过 260 字符（最长 ${lp.oldMaxLen}），迁往 ${options.usersTarget} 后可消除 ${lp.resolvedOver260} 条（迁后最长 ${lp.newMaxLen}）。`,
      });
    } else if (lp.newOver260 > 0) {
      warnings.push({
        code: 'USERS_LONG_PATH_RISK',
        space: 'users',
        severity: 'warn',
        message: `目标前缀较长，迁移后预计仍有 ${lp.newOver260} 条路径超过 260 字符（最长 ${lp.newMaxLen}），建议使用更短目录名（如 ${driveOf(options.usersTarget)}\\BridgeUsers）。`,
      });
    }

    autoFixItems.push(
      {
        id: 'users-config',
        space: 'users',
        title: 'Bridge 官方多用户配置 (config.json)',
        detail: options.keepSystemDirLocal
          ? `更新 usersRoot → ${options.usersTarget}，显式写入 systemDir → ${newSystemDir}（1A：账号库留本地盘，免疫升级）`
          : (needSeparateSystemMove
            ? `更新 usersRoot → ${options.usersTarget}，同步独立账号库 ${current.systemDir} → ${newSystemDir} 并冻结旧账号库，清除 config.json.systemDir（1A→1B 安全归位）`
            : `更新 usersRoot → ${options.usersTarget}，账号库 _system 随迁至新目录（1B）`),
        count: 1,
      },
      {
        id: 'users-bridge-claude',
        space: 'users',
        title: '成员 .bridge/ 会话与项目索引自动重写',
        detail: `沿用官方 users-migrate.mjs 同口径：重命名 ${extra.accountCount} 个账号下 .bridge/claude/projects/<slug> 并重写 .bridge/*.json/.jsonl 与 routines.json / agy/sessions-meta.json（成员业务文件 0 字节改动）`,
        count: extra.accountCount,
      },
      {
        id: 'users-cleaner-sync',
        space: 'users',
        title: '维护中心保护锁、隔离区与搜索索引联动',
        detail: '同步重写 workspace-cleaner 保护锁与隔离区 originalPath，清空 claude-search-index.json 让重启自动重建',
        count: 1,
      }
    );
    if (extra.hasMiaowMotionWorkDirRefs) {
      autoFixItems.push({
        id: 'users-miaow-motion',
        space: 'users',
        title: 'MiaowMotion 服务账号路径记录',
        detail: '同步重写 plugin-data/miaow-motion/store.json 中命中旧 usersRoot 的 workDir 记录',
        count: 1,
      });
    }

    if (audit.pyvenvPaths.length > 0) {
      manualBoundaryItems.push({
        id: 'users-pyvenv',
        space: 'users',
        severity: 'warn',
        title: `成员目录内 Python 虚拟环境需重建（${audit.pyvenvPaths.length} 处）`,
        detail: 'Windows 下 venv/Scripts/*.exe 内嵌硬编码绝对路径，仅改 pyvenv.cfg 无法修复，迁移后建议重新创建虚拟环境。',
        paths: audit.pyvenvPaths,
      });
    }
    manualBoundaryItems.push({
      id: 'users-agy-pb',
      space: 'users',
      severity: 'info',
      title: '成员 Antigravity 原生历史对话文本边界',
      detail: '已登记侧车表 sessions-meta.json 的会话可自动续聊，且租户守卫重启后自动重装；历史对话正文里粘贴的旧绝对路径不会自动改写。',
      paths: [],
    });
  }

  // ── 2. Audit Local Plugins Space ──
  if (options.migratePlugins && pluginMoves.length > 0) {
    let totalFiles = 0;
    let totalDirs = 0;
    let totalBytes = 0;
    let relativeSymlinkCount = 0;
    let nodeModulesBinCount = 0;
    let truncatedByBudget = false;
    let durationMs = 0;
    let oldOver240 = 0;
    let oldOver260 = 0;
    let newOver240 = 0;
    let newOver260 = 0;
    let resolvedOver260 = 0;
    let oldMaxLen = 0;
    let newMaxLen = 0;
    const pyvenvPaths = [];
    const gitWorktreeFiles = [];
    const absoluteSymlinks = [];
    const matchingClaudeSlugs = [];
    const missingPluginDirs = [];
    const claudeProjectsDir = path.join(resolveClaudeConfigDir(), 'projects');

    for (const pm of pluginMoves) {
      if (!pm.exists) {
        missingPluginDirs.push(pm.src);
        continue;
      }
      if (pm.alreadyAtTarget) continue;

      const audit = await inspectDirTreeCached(pm.src, { budgetMs: 8_000 });
      pm.estimatedFiles = audit.totalFiles;
      pm.estimatedBytes = audit.totalBytes;

      totalFiles += audit.totalFiles;
      totalDirs += audit.totalDirs;
      totalBytes += audit.totalBytes;
      relativeSymlinkCount += audit.relativeSymlinkCount;
      nodeModulesBinCount += audit.nodeModulesBinCount;
      durationMs += audit.durationMs;
      if (audit.truncatedByBudget) truncatedByBudget = true;

      for (const p of audit.pyvenvPaths) if (pyvenvPaths.length < 40) pyvenvPaths.push(p);
      for (const g of audit.gitWorktreeFiles) if (gitWorktreeFiles.length < 40) gitWorktreeFiles.push(g);
      for (const s of audit.absoluteSymlinks) if (absoluteSymlinks.length < 25) absoluteSymlinks.push(s);

      const lp = evaluateLongPathStats(audit, pm.src, pm.dst || pm.src);
      oldOver240 += lp.oldOver240;
      oldOver260 += lp.oldOver260;
      newOver240 += lp.newOver240;
      newOver260 += lp.newOver260;
      resolvedOver260 += lp.resolvedOver260;
      if (lp.oldMaxLen > oldMaxLen) oldMaxLen = lp.oldMaxLen;
      if (lp.newMaxLen > newMaxLen) newMaxLen = lp.newMaxLen;

      for (const slug of listMatchingClaudeProjectSlugs(claudeProjectsDir, pm.src)) {
        if (!matchingClaudeSlugs.includes(slug)) matchingClaudeSlugs.push(slug);
      }
    }

    const targetState = await checkTargetDirState(options.pluginsTarget, knownPresyncKeys);
    const activeMoveCount = pluginMoves.filter((pm) => !pm.alreadyAtTarget && pm.exists).length;
    const alreadyCount = pluginMoves.filter((pm) => pm.alreadyAtTarget).length;

    spaces.plugins.stats = {
      totalFiles,
      totalDirs,
      totalBytes,
      truncatedByBudget,
      durationMs,
    };
    spaces.plugins.longPaths = {
      oldMaxLen,
      newMaxLen,
      oldOver240,
      oldOver260,
      newOver240,
      newOver260,
      resolvedOver260,
    };
    spaces.plugins.targetState = targetState;
    dependencies.plugins = {
      totalPlugins: pluginMoves.length,
      activeMoveCount,
      alreadyAtTargetCount: alreadyCount,
      missingPluginDirs,
      matchingClaudeSlugs,
      pyvenvPaths,
      gitWorktreeFiles,
      nodeModulesBinCount,
      relativeSymlinkCount,
      absoluteSymlinks,
    };

    if (missingPluginDirs.length > 0) {
      warnings.push({
        code: 'PLUGINS_MISSING_SOURCE',
        space: 'plugins',
        severity: 'warn',
        message: `有 ${missingPluginDirs.length} 个已登记本地插件的源目录不存在，将被跳过：${missingPluginDirs.join('；')}`,
      });
    }

    if (targetState.exists && !targetState.isEmpty) {
      warnings.push({
        code: targetState.isKnownPresync ? 'PLUGINS_TARGET_PRESYNC_RESUME' : 'PLUGINS_TARGET_NON_EMPTY',
        space: 'plugins',
        severity: targetState.isKnownPresync ? 'info' : 'warn',
        message: targetState.isKnownPresync
          ? `本地插件目标目录（${options.pluginsTarget}）已有上次预同步数据，后续将执行增量同步。`
          : `本地插件目标目录（${options.pluginsTarget}）已存在且非空，请确认该目录专用于存放本地插件。`,
      });
    }

    if (newOver260 > oldOver260) {
      warnings.push({
        code: 'PLUGINS_LONG_PATH_GROWTH',
        space: 'plugins',
        severity: 'warn',
        message: `本地插件目标前缀较长，预计 >260 字符路径 ${oldOver260} → ${newOver260} 条（最长 ${newMaxLen}），建议使用短目录名（如 ${driveOf(options.pluginsTarget)}\\BridgePlugins）。`,
      });
    }

    autoFixItems.push(
      {
        id: 'plugins-registry',
        space: 'plugins',
        title: `本地插件注册表独立迁移 (plugins.json -> local)`,
        detail: `将 ${activeMoveCount} 个本地插件（含维护中心自身等）独立迁至 ${options.pluginsTarget || '目标目录'} 并原子重写 plugins.json -> local，完全不改动管理员 vaultPath`,
        count: activeMoveCount,
      },
      {
        id: 'plugins-linked-configs',
        space: 'plugins',
        title: '命中插件路径的项目/保护锁/隔离区/会话联动重写',
        detail: `单遍最长前缀优先重写命中插件路径的 *-projects.json、permission-modes、collab-spaces、routines、agy/sessions-meta、保护锁、隔离区 manifest 与 ${matchingClaudeSlugs.length} 个 Claude 项目 slug` + (gitWorktreeFiles.length ? ` 及 ${gitWorktreeFiles.length} 处 Git worktree` : ''),
        count: activeMoveCount,
      }
    );

    if (pyvenvPaths.length > 0) {
      manualBoundaryItems.push({
        id: 'plugins-pyvenv',
        space: 'plugins',
        severity: 'warn',
        title: `本地插件内 Python 虚拟环境需迁移后重建（${pyvenvPaths.length} 处）`,
        detail: '例如 studiowright-bridge\\engine\\.venv 等插件内置虚拟环境，Windows Scripts/*.exe 内嵌旧盘绝对路径，迁移后必须重建 venv 并重新安装依赖，否则对应插件功能会报错。',
        paths: pyvenvPaths,
      });
    }
    if (absoluteSymlinks.length > 0) {
      manualBoundaryItems.push({
        id: 'plugins-abs-symlinks',
        space: 'plugins',
        severity: 'warn',
        title: `插件目录内绝对路径符号链接需核查（${absoluteSymlinks.length} 处）`,
        detail: '相对符号链接经 robocopy /SL 无损保留；绝对路径符号链接迁移后仍指旧盘，建议检查重建。',
        paths: absoluteSymlinks.map((x) => `${x.path} -> ${x.target}`),
      });
    }
  }

  // ── 3. Audit Admin Vault Space ──
  if (options.migrateAdmin && current.vaultPath && existsDirSync(current.vaultPath)) {
    const [audit, targetState] = await Promise.all([
      inspectDirTreeCached(current.vaultPath, { excludeAbsDirs: adminExcludedSubdirs }),
      checkTargetDirState(options.adminTarget, knownPresyncKeys),
    ]);
    const lp = evaluateLongPathStats(audit, current.vaultPath, options.adminTarget || current.vaultPath);
    const extra = inspectAdminExtraDependencies(current.vaultPath, current.dataRoot, runtimeCtx, current.localPlugins);

    spaces.admin.stats = {
      totalFiles: audit.totalFiles,
      totalDirs: audit.totalDirs,
      totalBytes: audit.totalBytes,
      truncatedByBudget: audit.truncatedByBudget,
      durationMs: audit.durationMs,
    };
    spaces.admin.longPaths = lp;
    spaces.admin.targetState = targetState;
    dependencies.admin = {
      localPluginsInVault: extra.localPluginsInVault,
      excludedPluginsCount: adminExcludedSubdirs.length,
      matchingClaudeSlugs: extra.matchingClaudeSlugs,
      sharedMemorySlugRefs: extra.sharedMemorySlugRefs,
      collabInVault: extra.collabInVault,
      gitWorktreeFiles: audit.gitWorktreeFiles,
      pyvenvPaths: audit.pyvenvPaths,
      nodeModulesBinCount: audit.nodeModulesBinCount,
      relativeSymlinkCount: audit.relativeSymlinkCount,
      absoluteSymlinks: audit.absoluteSymlinks,
      scatteredUnmigrated: extra.scatteredUnmigrated,
      agyCwdMemoryDirs: extra.agyCwdMemoryDirs,
    };

    const excludedKeySet = new Set(adminExcludedSubdirs.map((p) => pathKey(p)));
    const unexcludedInVault = extra.localPluginsInVault.filter((lp) => !excludedKeySet.has(pathKey(lp.path)));
    if (unexcludedInVault.length > 0) {
      warnings.push({
        code: 'ADMIN_CONTAINS_LOCAL_PLUGINS',
        space: 'admin',
        severity: 'info',
        message: `检测到 ${unexcludedInVault.length} 个位于管理员主空间内的本地开发插件未被「本地开发插件」卡片单独勾选迁出，本次将随管理员主空间一并迁往 ${options.adminTarget} 并自动更新 plugins.json；如需拆到独立目录，请在卡片 B 勾选对应插件。`,
      });
    }

    if (targetState.exists && !targetState.isEmpty) {
      warnings.push({
        code: targetState.isKnownPresync ? 'ADMIN_TARGET_PRESYNC_RESUME' : 'ADMIN_TARGET_NON_EMPTY',
        space: 'admin',
        severity: targetState.isKnownPresync ? 'info' : 'warn',
        message: targetState.isKnownPresync
          ? `管理员目标目录（${options.adminTarget}）已有上次预同步数据，后续将执行增量同步。`
          : `管理员目标目录（${options.adminTarget}）已存在且非空，请确认该目录专用于本次迁移。`,
      });
    }

    if (lp.newOver260 > lp.oldOver260 || lp.newOver240 > lp.oldOver240) {
      warnings.push({
        code: 'ADMIN_LONG_PATH_GROWTH',
        space: 'admin',
        severity: 'warn',
        message: `目标前缀比源路径更长：预计 >240 字符路径 ${lp.oldOver240} → ${lp.newOver240} 条、>260 字符 ${lp.oldOver260} → ${lp.newOver260} 条（最长 ${lp.newMaxLen}），建议使用短路径（如 ${driveOf(options.adminTarget)}\\AIWORK）。`,
      });
    }

    autoFixItems.push(
      {
        id: 'admin-vault-config',
        space: 'admin',
        title: 'Bridge 管理员空间与项目/权限/协作配置',
        detail: '原子更新 config.json.vaultPath、config/workspaces.json（重算 locationId）、{claude,agy,codex}-projects.json、claude-permission-modes.json、collab-spaces.json、routines.json、agy/sessions-meta.json',
        count: 1,
      },
      {
        id: 'admin-claude-slugs',
        space: 'admin',
        title: '管理员 Claude 会话与共享记忆 slug 联动',
        detail: `重命名 ~/.claude/projects/ 下 ${extra.matchingClaudeSlugs.length} 个匹配目录并重写 .jsonl / ~/.claude.json，同步更新 shared-memory（${extra.sharedMemorySlugRefs} 处引用）与 claude-collab`,
        count: extra.matchingClaudeSlugs.length,
      },
      {
        id: 'admin-git-worktrees',
        space: 'admin',
        title: 'Git Worktree 双向绝对路径修复',
        detail: `双向重写 ${audit.gitWorktreeFiles.length} 处 .git 文件与主库 .git/worktrees/*/gitdir，并尝试调用 git worktree repair`,
        count: audit.gitWorktreeFiles.length,
      }
    );

    if (!options.migratePlugins && extra.localPluginsInVault.length > 0) {
      autoFixItems.push({
        id: 'admin-local-plugins',
        space: 'admin',
        title: '随主空间迁移的本地插件注册表 (plugins.json -> local)',
        detail: `同步重写 ${extra.localPluginsInVault.length} 个位于主空间内的本地开发插件路径（含维护中心自身）`,
        count: extra.localPluginsInVault.length,
      });
    }

    if (audit.pyvenvPaths.length > 0) {
      manualBoundaryItems.push({
        id: 'admin-pyvenv',
        space: 'admin',
        severity: 'warn',
        title: `主空间内 Python 虚拟环境需迁移后重建（${audit.pyvenvPaths.length} 处）`,
        detail: 'Windows Scripts/*.exe 内嵌旧盘绝对路径，迁移后请重建对应 venv。',
        paths: audit.pyvenvPaths,
      });
    }
    if (audit.absoluteSymlinks.length > 0) {
      manualBoundaryItems.push({
        id: 'admin-abs-symlinks',
        space: 'admin',
        severity: 'warn',
        title: `绝对路径符号链接需核查（${audit.absoluteSymlinks.length} 处）`,
        detail: `pnpm 相对符号链接（共 ${audit.relativeSymlinkCount} 处）经 robocopy /SL 无损保留；绝对路径符号链接迁盘后仍指旧盘，建议重装依赖或重建链接。`,
        paths: audit.absoluteSymlinks.map((x) => `${x.path} -> ${x.target}`),
      });
    }
    if (extra.scatteredUnmigrated.length > 0) {
      manualBoundaryItems.push({
        id: 'admin-scattered',
        space: 'admin',
        severity: 'info',
        title: `以下跨盘/外部目录不会随主空间自动迁移（${extra.scatteredUnmigrated.length} 处）`,
        detail: '这些目录独立于 vaultPath，迁移后保持原位正常可用。',
        paths: extra.scatteredUnmigrated.map((x) => `${x.label}: ${x.path}`),
      });
    }
    if (extra.agyCwdMemoryDirs.length > 0) {
      manualBoundaryItems.push({
        id: 'admin-agy-cwd-memory',
        space: 'admin',
        severity: 'info',
        title: `按 cwd 哈希命名的项目记忆目录（${extra.agyCwdMemoryDirs.length} 处）`,
        detail: 'data/project-memory/agy-cwd-* 目录名由旧路径哈希生成，无法反向推断，需留意旧项目记忆衔接。',
        paths: extra.agyCwdMemoryDirs,
      });
    }
    manualBoundaryItems.push({
      id: 'admin-native-history-mcp',
      space: 'admin',
      severity: 'info',
      title: '原生 AGY (.pb/SQLite)、Codex SQLite 及外部 MCP 硬编码边界',
      detail: '未登记在 sessions-meta.json 的极早期 AGY 会话、Codex state_5.sqlite 历史线程，以及外部工具/MCP 配置中手写死旧盘路径的脚本不会自动改写，需按需手动更新。',
      paths: [],
    });
  }

  // Per-drive space adequacy check (sum across all selected spaces targeting the same drive)
  const requiredByDrive = new Map();
  const addDriveReq = (driveInfo, bytes, label) => {
    if (!driveInfo) return;
    const entry = requiredByDrive.get(driveInfo.drive) || { drive: driveInfo, requiredBytes: 0, labels: [] };
    entry.requiredBytes += Number(bytes) || 0;
    entry.labels.push(label);
    requiredByDrive.set(driveInfo.drive, entry);
  };
  if (options.migrateUsers && usersDrive && spaces.users.stats) {
    addDriveReq(usersDrive, spaces.users.stats.totalBytes, '普通用户空间');
  }
  if (options.migratePlugins && pluginsDrive && spaces.plugins.stats) {
    addDriveReq(pluginsDrive, spaces.plugins.stats.totalBytes, '本地开发插件');
  }
  if (options.migrateAdmin && adminDrive && spaces.admin.stats) {
    addDriveReq(adminDrive, spaces.admin.stats.totalBytes, '管理员主空间');
  }

  for (const [, entry] of requiredByDrive) {
    const reserve = Math.max(Math.ceil(entry.requiredBytes * RESERVE_RATIO), RESERVE_MIN_BYTES);
    const totalNeeded = entry.requiredBytes + reserve;
    if (entry.drive.freeBytes < totalNeeded) {
      blockers.push({
        code: 'INSUFFICIENT_DISK_SPACE',
        space: 'global',
        message: `目标盘 ${entry.drive.drive} 剩余空间不足（${entry.labels.join(' + ')} 预计需 ${formatBytes(entry.requiredBytes)}，加 10%/2GB 安全余量共需 ${formatBytes(totalNeeded)}，当前仅剩 ${formatBytes(entry.drive.freeBytes)}）。`,
      });
    }
  }

  if (liveStatus.totalActiveTurns > 0) {
    warnings.push({
      code: 'LIVE_TURNS_ACTIVE',
      space: 'global',
      severity: 'warn',
      message: `当前检测到 ${liveStatus.totalActiveTurns} 个活跃 Agent 任务（liveTurns=${liveStatus.liveTurns}, extLiveTurns=${liveStatus.extLiveTurns}）。在线热预同步可随时进行，但执行「冷切换脚本」前必须等待任务结束并完全退出 Bridge 客户端。`,
    });
  }

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    plan: {
      options,
      current,
      newSystemDir,
      pluginMoves,
      adminExcludedSubdirs,
    },
    spaces,
    dependencies,
    autoFixItems,
    manualBoundaryItems,
    liveStatus,
    drives,
  };
}
