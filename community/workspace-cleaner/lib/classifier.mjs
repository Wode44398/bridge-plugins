import path from 'node:path';
import { pathKey, keyPrefix, daysSince, formatBytes, yieldLoop, IS_WIN } from './utils.mjs';

const SAFE_DIR_NAMES = new Set([
  'thumb-cache',
  'office-cache',
  'zip-cache',
  'crashdumps',
  '.staging',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.turbo',
  '.parcel-cache',
  '.vite',
  '.cache',
  '.tmp',
  'npm-cache',
  'pnpm-store',
  '.playwright-mcp',
]);

const SAFE_FILE_EXTS = new Set([
  '.tmp',
  '.temp',
  '.bak',
  '.dmp',
  '.crdownload',
  '.part',
]);

const SAFE_EXACT_FILES = new Set([
  'thumbs.db',
  'desktop.ini',
  '.ds_store',
]);

const SCRATCH_NAME_RE = /^(_tmp|_dl-|_wp\d|_agy-test|_uc-test|_envcheck|_downloads|_frames|tmp-|temp-|.*-backup-[a-z0-9]+$|.*[-_]backup$|.*[-_]test\d*$|.*[-_]scratch$|.*[-_]eval$|.*[-_]review$|.*\.lstest$)/i;

const MEDIA_OUTPUT_DIRS = new Set([
  'muse-output',
  'media',
  'uploads',
  'media studio',
  'sprite-gen-media',
  '_frames',
]);

const BUILD_OUTPUT_DIRS = new Set([
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  'out',
]);

function fastKey(p) {
  return IS_WIN ? String(p || '').toLowerCase() : String(p || '');
}

function prepareContext(runtimeCtx, protections, config, scopeRootKeys, aiCacheMap, now) {
  const dataKey = runtimeCtx.dataRoot ? pathKey(runtimeCtx.dataRoot) : '';
  const bridgeParentKey = runtimeCtx.bridgeParentRoot ? pathKey(runtimeCtx.bridgeParentRoot) : '';
  const usersKey = runtimeCtx.usersRoot ? pathKey(runtimeCtx.usersRoot) : '';

  const hardLocks = (runtimeCtx.hardLockedEntries || []).map((e) => {
    const k = e.pathKey || pathKey(e.path);
    return {
      key: k,
      prefix: keyPrefix(k),
      baseName: path.basename(e.path),
      reason: e.reason,
    };
  });

  const regProjs = (runtimeCtx.registeredProjects || []).map((p) => {
    const k = p.pathKey || pathKey(p.path);
    return { key: k, prefix: keyPrefix(k) };
  });
  const regProjKeySet = new Set(regProjs.map((p) => p.key));

  const preparedProt = protections.prepareRules(protections.listAll(now));

  return {
    now,
    staleDays: Math.max(3, Number(config?.staleDays) || 30),
    reviewBytes: Math.max(10, Number(config?.reviewSizeMB) || 200) * 1024 * 1024,
    dataKey,
    dataPrefix: keyPrefix(dataKey),
    bridgeParentKey,
    bridgeParentPrefix: keyPrefix(bridgeParentKey),
    usersKey,
    usersPrefix: keyPrefix(usersKey),
    hardLocks,
    regProjs,
    regProjKeySet,
    preparedProt,
    protections,
    scopeRootKeys: scopeRootKeys || new Set(),
    aiCacheMap: aiCacheMap || null,
  };
}

function checkHardLockFast(nk, nkPrefix, isDir, prep) {
  if (prep.scopeRootKeys.has(nk)) {
    return { locked: true, reason: '扫描域根目录本身不可直接删除，请进入内部选择具体子项' };
  }
  const locks = prep.hardLocks;
  for (let i = 0; i < locks.length; i++) {
    const e = locks[i];
    if (e.key === nk) return { locked: true, reason: e.reason };
    if (nk.startsWith(e.prefix)) return { locked: true, reason: `${e.reason}（上级硬保护）` };
    if (isDir && e.key.startsWith(nkPrefix)) {
      return { locked: true, reason: `包含受硬保护的核心项（${e.baseName}），不可整目录删除` };
    }
  }
  return { locked: false, reason: '' };
}

function detectVersionedDrafts(children) {
  const groups = new Map();
  const re = /^(.+?)(?:[_\-\s]?(?:v|ver|g|rev|r|draft))(\d+)(\.[^.]+)$/i;

  for (let i = 0; i < (children?.length || 0); i++) {
    const ch = children[i];
    if (!ch || ch.isDir) continue;
    const m = re.exec(ch.name);
    if (!m) continue;
    const key = `${m[1].toLowerCase()}|${m[3].toLowerCase()}`;
    const ver = parseInt(m[2], 10);
    if (!Number.isFinite(ver)) continue;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push({ node: ch, ver });
  }

  const olderPaths = new Map();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => b.ver - a.ver);
    const newest = list[0];
    for (let i = 1; i < list.length; i++) {
      olderPaths.set(fastKey(list[i].node.path), newest.node.name);
    }
  }
  return olderPaths.size > 0 ? olderPaths : null;
}

function classifySingleNodeFast(node, parentCtx, prep) {
  const np = node.path;
  const nk = fastKey(np);
  const nkPrefix = node.isDir ? keyPrefix(nk) : '';
  const nameLower = String(node.name || '').toLowerCase();
  const extLower = node.isDir ? '' : path.extname(nameLower);
  const ageDays = daysSince(node.mtimeMs, prep.now);
  const { staleDays, reviewBytes } = prep;
  const scopeId = node.scopeId || parentCtx.scopeId || '';

  // 1. Check Hard Lock (pure string prefix checks, zero path.resolve!)
  const hard = checkHardLockFast(nk, nkPrefix, node.isDir, prep);

  // 2. Check User / Admin Protection (pure string prefix checks)
  const prot = prep.preparedProt.length > 0
    ? prep.protections.getEffectiveProtectionByKey(nk, prep.preparedProt)
    : null;

  // 3. Evaluate raw deterministic rule
  let rawTier = 'keep';
  let ruleId = 'default-keep';
  let reason = '普通文件或活跃内容，建议保留';
  let canRebuild = false;

  const isInDataRoot = Boolean(prep.dataKey && (nk === prep.dataKey || nk.startsWith(prep.dataPrefix)));
  const isInBridgeParent = Boolean(prep.bridgeParentKey && (nk === prep.bridgeParentKey || nk.startsWith(prep.bridgeParentPrefix)));
  const isInUsersRoot = Boolean(prep.usersKey && (nk === prep.usersKey || nk.startsWith(prep.usersPrefix)));
  const isRegisteredProj = prep.regProjKeySet.has(nk);
  let containsRegisteredProj = false;
  if (node.isDir && prep.regProjs.length > 0) {
    for (let i = 0; i < prep.regProjs.length; i++) {
      if (prep.regProjs[i].key.startsWith(nkPrefix)) {
        containsRegisteredProj = true;
        break;
      }
    }
  }

  if (hard.locked) {
    rawTier = 'keep';
    ruleId = 'hard-lock';
    reason = hard.reason;
  } else if (
    isInDataRoot &&
    node.isDir &&
    (nameLower === 'thumb-cache' ||
      nameLower === 'office-cache' ||
      nameLower === 'zip-cache' ||
      nameLower === 'crashdumps' ||
      nameLower === '.staging')
  ) {
    rawTier = 'safe';
    ruleId = 'bridge-cache';
    canRebuild = true;
    reason = 'Bridge 运行时缓存/转储目录，清理后可自动重建';
  } else if (
    isInDataRoot &&
    (nameLower === 'logs' ||
      nameLower.endsWith('.previous') ||
      (extLower === '.log' && ageDays >= 3))
  ) {
    rawTier = 'safe';
    ruleId = 'bridge-logs';
    canRebuild = true;
    reason = 'Bridge 运行日志或历史滚动日志，可安全清理';
  } else if (
    isInDataRoot &&
    nameLower === 'tool-outputs' &&
    parentCtx.parentNameLower === 'agy'
  ) {
    rawTier = 'safe';
    ruleId = 'agy-tool-outputs';
    canRebuild = true;
    reason = 'Antigravity 工具调用临时输出缓存，可安全清理';
  } else if (isInBridgeParent && node.isDir && nameLower === 'updates') {
    rawTier = 'safe';
    ruleId = 'bridge-updates';
    canRebuild = true;
    reason = 'Bridge 客户端历史安装包缓存，可安全清理';
  } else if (
    scopeId === 'dev-caches' &&
    node.isDir &&
    (nameLower === 'npm-cache' ||
      nameLower === 'pnpm-store' ||
      nameLower === 'store' ||
      nameLower === 'cache')
  ) {
    rawTier = 'safe';
    ruleId = 'dev-pkg-cache';
    canRebuild = true;
    reason = '包管理器本地下载缓存（npm/pnpm/pip），清理后需要时会重新拉取';
  } else if (scopeId === 'dev-caches' && parentCtx.inTempDir && ageDays >= 1) {
    rawTier = 'safe';
    ruleId = 'windows-temp';
    canRebuild = true;
    reason = `Windows 临时目录中的历史残留（${ageDays} 天未变动），可安全清理`;
  } else if (node.isDir && SAFE_DIR_NAMES.has(nameLower) && !containsRegisteredProj) {
    rawTier = 'safe';
    ruleId = 'known-cache-dir';
    canRebuild = true;
    reason = `常见临时/缓存目录（${node.name}），可安全清理并按需重建`;
  } else if (!node.isDir && (SAFE_FILE_EXTS.has(extLower) || SAFE_EXACT_FILES.has(nameLower))) {
    rawTier = 'safe';
    ruleId = 'known-temp-file';
    canRebuild = true;
    reason = '临时文件或系统缩略图缓存文件，可安全清理';
  } else if (node.isDir && BUILD_OUTPUT_DIRS.has(nameLower) && parentCtx.hasPackageJson && ageDays >= 7) {
    rawTier = 'safe';
    ruleId = 'rebuildable-build';
    canRebuild = true;
    reason = `存在 package.json 的可重建构建产物目录（${ageDays} 天未变动）`;
  } else if (node.isDir && nameLower === 'node_modules') {
    if (ageDays >= staleDays || node.size >= reviewBytes) {
      rawTier = 'review';
      ruleId = 'stale-node-modules';
      canRebuild = true;
      reason = `依赖目录占用 ${formatBytes(node.size)}（${ageDays} 天未变动），可随时重装但建议确认当前无需立即运行`;
    } else {
      rawTier = 'keep';
      ruleId = 'active-node-modules';
      canRebuild = true;
      reason = `近期活跃项目的依赖目录（${ageDays} 天前变动），建议暂留`;
    }
  } else if (
    scopeId === 'dev-caches' &&
    node.isDir &&
    (nameLower === 'ms-playwright' || nameLower === '.gemini' || nameLower === '.claude')
  ) {
    rawTier = 'review';
    ruleId = 'dev-runtime-cache';
    canRebuild = nameLower === 'ms-playwright';
    reason =
      nameLower === 'ms-playwright'
        ? 'Playwright 浏览器二进制缓存，删除可省大空间但下次自动化需重新下载'
        : 'AI CLI 本地状态与会话缓存目录，请下钻确认后仅清理无用历史子目录';
  } else if (
    isInDataRoot &&
    node.isDir &&
    (nameLower === 'media' || nameLower === 'uploads' || nameLower === 'codex-history' || nameLower === 'vertex-history')
  ) {
    rawTier = 'review';
    ruleId = 'bridge-history-media';
    reason = `Bridge 媒体/上传/历史记录目录（${formatBytes(node.size)}），清理前请确认无需回溯`;
  } else if (isInBridgeParent && node.isDir && nameLower === 'native-profile') {
    rawTier = 'review';
    ruleId = 'bridge-browser-profile';
    reason = '内置浏览器持久登录态配置档，清理后需重新登录网页账号，建议管理员确认';
  } else if (
    isInUsersRoot &&
    node.isDir &&
    parentCtx.parentKey === prep.usersKey &&
    nameLower !== '_system'
  ) {
    if (node.size >= reviewBytes || ageDays >= staleDays) {
      rawTier = 'review';
      ruleId = 'user-sandbox-large';
      reason = `注册用户沙箱（${formatBytes(node.size)} · ${ageDays} 天未变动），请下钻核对或由管理员确认`;
    } else {
      rawTier = 'keep';
      ruleId = 'user-sandbox-active';
      reason = `注册用户活跃沙箱（${formatBytes(node.size)}），建议保留`;
    }
  } else if (node.isDir && MEDIA_OUTPUT_DIRS.has(nameLower) && (node.size >= reviewBytes || ageDays >= staleDays)) {
    rawTier = 'review';
    ruleId = 'large-media-output';
    reason = `生成/媒体产出目录（${formatBytes(node.size)} · ${ageDays} 天未变动），建议确认保留成品后清理中间素材`;
  } else if (node.isDir && SCRATCH_NAME_RE.test(node.name) && !isRegisteredProj && !containsRegisteredProj) {
    rawTier = 'review';
    ruleId = 'scratch-or-test-dir';
    reason = `疑似临时/测试/备份目录（${formatBytes(node.size)} · ${ageDays} 天未变动 · 未绑定活跃项目），建议管理员确认`;
  } else if (parentCtx.olderDraftMap && parentCtx.olderDraftMap.has(nk)) {
    rawTier = 'review';
    ruleId = 'older-version-draft';
    reason = `疑似旧版本草稿，同目录存在更新版本「${parentCtx.olderDraftMap.get(nk)}」`;
  } else if (isRegisteredProj) {
    if (ageDays > staleDays * 2 && node.size >= reviewBytes) {
      rawTier = 'review';
      ruleId = 'stale-project';
      reason = `已登记项目但已闲置 ${ageDays} 天且占用 ${formatBytes(node.size)}，可由管理员确认是否归档清理`;
    } else {
      rawTier = 'keep';
      ruleId = 'registered-project';
      reason = `已登记的 Bridge 项目（${ageDays} 天前更新），建议保留`;
    }
  } else if (!node.isDir && node.size >= reviewBytes) {
    rawTier = 'review';
    ruleId = 'large-file';
    reason = `大体积单文件（${formatBytes(node.size)} · ${ageDays} 天未变动），建议确认是否仍需留存`;
  } else if (node.isDir && node.size >= reviewBytes * 2 && ageDays >= staleDays && !containsRegisteredProj) {
    rawTier = 'review';
    ruleId = 'large-stale-dir';
    reason = `大体积闲置目录（${formatBytes(node.size)} · ${ageDays} 天未变动），建议管理员确认`;
  } else if (!node.isDir && extLower === '.log' && ageDays >= 7) {
    rawTier = 'safe';
    ruleId = 'old-log-file';
    canRebuild = true;
    reason = `过期日志文件（${ageDays} 天前），可安全清理`;
  }

  const effectiveTier = hard.locked || prot?.locked ? 'keep' : rawTier;

  return {
    hardLocked: hard.locked,
    hardLockReason: hard.reason,
    protection: prot,
    rawTier,
    tier: effectiveTier,
    ruleId,
    reason:
      prot?.locked && !hard.locked
        ? `已受保护（${prot.scope === 'admin' ? '管理员锁' : '成员锁'}${prot.reason ? '：' + prot.reason : ''}） · 原判定：${reason}`
        : reason,
    canRebuild,
    ageDays,
  };
}

function finalizeNodeStats(node, safeBytes, reviewBytes, keepBytes, safeCount, reviewCount, protectedCount) {
  if (node.isDir && Array.isArray(node.children) && node.children.length > 0) {
    if (!node.hardLocked && !node.protection?.locked) {
      if (node.tier === 'safe' && safeBytes < node.size) {
        safeBytes = node.size;
        reviewBytes = 0;
        keepBytes = 0;
        safeCount = Math.max(1, safeCount);
      } else if (node.tier === 'review' && safeBytes + reviewBytes < node.size) {
        reviewBytes = Math.max(reviewBytes, node.size - safeBytes);
        keepBytes = Math.max(0, node.size - safeBytes - reviewBytes);
        reviewCount = Math.max(1, reviewCount);
      }
    }
  } else {
    if (node.tier === 'safe') {
      safeBytes = node.size;
      safeCount = 1;
    } else if (node.tier === 'review') {
      reviewBytes = node.size;
      reviewCount = 1;
    } else {
      keepBytes = node.size;
    }
  }
  node.stats = { safeBytes, reviewBytes, keepBytes, safeCount, reviewCount, protectedCount };
  return node.stats;
}

function applyAiCache(node, prep) {
  if (!prep.aiCacheMap) return;
  const cached = prep.aiCacheMap.get(fastKey(node.path));
  if (cached && cached.size === node.size && cached.mtimeMs === node.mtimeMs) {
    node.ai = cached.result;
    node.aiAnalyzedAt = cached.analyzedAt;
  } else {
    delete node.ai;
    delete node.aiAnalyzedAt;
  }
}

export function annotateTree(rootNode, runtimeCtx, protections, config, scopeRootKeys, aiCacheMap) {
  const prep = prepareContext(runtimeCtx, protections, config, scopeRootKeys, aiCacheMap, Date.now());

  function walk(node, parentCtx) {
    Object.assign(node, classifySingleNodeFast(node, parentCtx, prep));
    applyAiCache(node, prep);

    let safeBytes = 0, reviewBytes = 0, keepBytes = 0, safeCount = 0, reviewCount = 0;
    let protectedCount = node.protection?.locked ? 1 : 0;

    if (node.isDir && Array.isArray(node.children) && node.children.length > 0) {
      const hasPackageJson = node.children.some((c) => !c.isDir && c.name.toLowerCase() === 'package.json');
      const olderDraftMap = detectVersionedDrafts(node.children);
      const inTempDir = parentCtx.inTempDir || (node.scopeId === 'dev-caches' && /\\temp$/i.test(node.path));
      const childCtx = {
        scopeId: node.scopeId || parentCtx.scopeId,
        parentKey: fastKey(node.path),
        parentNameLower: String(node.name || '').toLowerCase(),
        hasPackageJson,
        olderDraftMap,
        inTempDir,
      };
      for (let i = 0; i < node.children.length; i++) {
        const ch = node.children[i];
        ch.scopeId = childCtx.scopeId;
        const st = walk(ch, childCtx);
        safeBytes += st.safeBytes;
        reviewBytes += st.reviewBytes;
        keepBytes += st.keepBytes;
        safeCount += st.safeCount;
        reviewCount += st.reviewCount;
        protectedCount += st.protectedCount;
      }
    }

    return finalizeNodeStats(node, safeBytes, reviewBytes, keepBytes, safeCount, reviewCount, protectedCount);
  }

  walk(rootNode, {
    scopeId: rootNode.scopeId,
    parentKey: '',
    parentNameLower: '',
    hasPackageJson: false,
    olderDraftMap: null,
    inTempDir: false,
  });
  return rootNode;
}

// Non-blocking async tree annotation: yields every 400 nodes so Bridge event loop NEVER freezes!
export async function annotateTreeAsync(rootNode, runtimeCtx, protections, config, scopeRootKeys, aiCacheMap) {
  const prep = prepareContext(runtimeCtx, protections, config, scopeRootKeys, aiCacheMap, Date.now());
  let visited = 0;

  async function walk(node, parentCtx) {
    visited++;
    if (visited % 400 === 0) await yieldLoop();

    Object.assign(node, classifySingleNodeFast(node, parentCtx, prep));
    applyAiCache(node, prep);

    let safeBytes = 0, reviewBytes = 0, keepBytes = 0, safeCount = 0, reviewCount = 0;
    let protectedCount = node.protection?.locked ? 1 : 0;

    if (node.isDir && Array.isArray(node.children) && node.children.length > 0) {
      const hasPackageJson = node.children.some((c) => !c.isDir && c.name.toLowerCase() === 'package.json');
      const olderDraftMap = detectVersionedDrafts(node.children);
      const inTempDir = parentCtx.inTempDir || (node.scopeId === 'dev-caches' && /\\temp$/i.test(node.path));
      const childCtx = {
        scopeId: node.scopeId || parentCtx.scopeId,
        parentKey: fastKey(node.path),
        parentNameLower: String(node.name || '').toLowerCase(),
        hasPackageJson,
        olderDraftMap,
        inTempDir,
      };
      for (let i = 0; i < node.children.length; i++) {
        const ch = node.children[i];
        ch.scopeId = childCtx.scopeId;
        const st = await walk(ch, childCtx);
        safeBytes += st.safeBytes;
        reviewBytes += st.reviewBytes;
        keepBytes += st.keepBytes;
        safeCount += st.safeCount;
        reviewCount += st.reviewCount;
        protectedCount += st.protectedCount;
      }
    }

    return finalizeNodeStats(node, safeBytes, reviewBytes, keepBytes, safeCount, reviewCount, protectedCount);
  }

  await walk(rootNode, {
    scopeId: rootNode.scopeId,
    parentKey: '',
    parentNameLower: '',
    hasPackageJson: false,
    olderDraftMap: null,
    inTempDir: false,
  });
  return rootNode;
}

export function collectActionableItems(scopesResult, options = {}) {
  const { tier = 'all', scopeId = 'all', hideProtected = false, query = '', limit = 400 } = options;
  const q = String(query || '').trim().toLowerCase();
  const items = [];

  function visit(node, scopeMeta) {
    if (!node) return;
    const isProtected = Boolean(node.protection?.locked);
    const isHard = Boolean(node.hardLocked);

    const directActionable =
      !isHard &&
      (node.rawTier === 'safe' || node.rawTier === 'review') &&
      node.ruleId !== 'default-keep';

    if (directActionable) {
      const effectiveTier = isProtected ? 'keep' : node.rawTier;
      const tierMatch =
        tier === 'all' ||
        tier === effectiveTier ||
        (tier === 'review' && node.rawTier === 'review' && !isProtected);
      const protMatch = !hideProtected || !isProtected;
      const queryMatch =
        !q ||
        node.name.toLowerCase().includes(q) ||
        node.path.toLowerCase().includes(q) ||
        String(node.reason || '').toLowerCase().includes(q);

      if (tierMatch && protMatch && queryMatch) {
        items.push({
          path: node.path,
          name: node.name,
          isDir: node.isDir,
          size: node.size,
          fileCount: node.fileCount,
          mtimeMs: node.mtimeMs,
          ageDays: node.ageDays,
          scopeId: scopeMeta.id,
          scopeName: scopeMeta.name,
          tier: effectiveTier,
          rawTier: node.rawTier,
          ruleId: node.ruleId,
          reason: node.reason,
          canRebuild: Boolean(node.canRebuild),
          hardLocked: false,
          protection: node.protection || null,
          ai: node.ai || null,
        });
      }
      const shouldAlsoDescend =
        node.ruleId === 'user-sandbox-large' ||
        node.ruleId === 'dev-runtime-cache' ||
        node.ruleId === 'bridge-history-media';
      if (!shouldAlsoDescend) return;
    }

    if (node.isDir && Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) {
        visit(node.children[i], scopeMeta);
      }
    }
  }

  for (const sc of scopesResult || []) {
    if (scopeId !== 'all' && sc.id !== scopeId) continue;
    for (const root of sc.trees || []) {
      visit(root, sc);
    }
  }

  items.sort((a, b) => b.size - a.size);
  return items.slice(0, limit);
}
