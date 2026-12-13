import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  normPath,
  pathKey,
  keyPrefix,
  toFsPath,
  safeId,
  atomicWriteJson,
  safeReadJson,
  hashKey,
  daysSince,
  yieldLoop,
  IS_WIN,
} from './utils.mjs';

export const MEDIA_CATEGORIES = {
  image: {
    id: 'image',
    label: '图片',
    exts: new Set([
      '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg',
      '.tif', '.tiff', '.heic', '.heif', '.avif', '.psd', '.exr', '.tga',
    ]),
  },
  video: {
    id: 'video',
    label: '视频',
    exts: new Set([
      '.mp4', '.mov', '.mkv', '.webm', '.avi', '.flv', '.m4v',
      '.wmv', '.ts', '.m2ts', '.mpg', '.mpeg',
    ]),
  },
  audio: {
    id: 'audio',
    label: '音频',
    exts: new Set([
      '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus',
      '.wma', '.aiff', '.aif',
    ]),
  },
  archive: {
    id: 'archive',
    label: '压缩包',
    exts: new Set([
      '.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.bz2',
      '.xz', '.zst', '.cab', '.iso', '.miaow', '.vmg',
    ]),
  },
};

export const PREVIEW_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
};

const SKIP_NOISE_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
  '.venv',
  'venv',
  'site-packages',
  'ms-playwright',
  'npm-cache',
  'pnpm-store',
  '$recycle.bin',
  'system volume information',
]);

const MAX_ITEMS_PER_CATEGORY = 3500;

function fastKey(p) {
  return IS_WIN ? String(p || '').toLowerCase() : String(p || '');
}

export function categoryOfExt(extLower) {
  if (!extLower) return '';
  for (const cat of Object.values(MEDIA_CATEGORIES)) {
    if (cat.exts.has(extLower)) return cat.id;
  }
  return '';
}

export function isPreviewableMedia(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return Boolean(PREVIEW_MIME[ext]);
}

export function createMediaScanTask(ownerKey) {
  const ac = new AbortController();
  return {
    id: safeId('mscan'),
    kind: 'media-scan',
    ownerKey,
    status: 'running',
    scannedFiles: 0,
    scannedDirs: 0,
    matchedFiles: 0,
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
        matchedFiles: this.matchedFiles,
        totalBytes: this.totalBytes,
        currentPath: this.currentPath,
        startedAt: this.startedAt,
        finishedAt: this.finishedAt,
        error: this.error,
      };
    },
  };
}

export async function scanMediaAcrossScopes(scopes, runtimeCtx, signal, progress) {
  const hardLocks = (runtimeCtx.hardLockedEntries || []).map((e) => {
    const k = e.pathKey || pathKey(e.path);
    return { key: k, prefix: keyPrefix(k) };
  });

  function isHardLockedPath(nk) {
    for (let i = 0; i < hardLocks.length; i++) {
      const h = hardLocks[i];
      if (nk === h.key || nk.startsWith(h.prefix)) return true;
    }
    return false;
  }

  const buckets = { image: [], video: [], audio: [], archive: [] };
  const exactTotals = {
    image: { count: 0, bytes: 0 },
    video: { count: 0, bytes: 0 },
    audio: { count: 0, bytes: 0 },
    archive: { count: 0, bytes: 0 },
  };

  let ops = 0;

  for (const sc of scopes || []) {
    if (signal?.aborted) break;
    for (const rootInfo of sc.roots || []) {
      if (signal?.aborted) break;
      const rootPath = normPath(rootInfo.path);
      if (!rootPath) continue;
      const excludeKeys = new Set((rootInfo.exclude || []).map(pathKey));

      const stack = [rootPath];
      while (stack.length > 0) {
        if (signal?.aborted) break;
        const cur = stack.pop();
        const curKey = fastKey(cur);
        if (excludeKeys.has(curKey) || isHardLockedPath(curKey)) continue;

        progress.currentPath = cur;
        progress.scannedDirs++;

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
            if (dirent.isSymbolicLink()) continue;

            const name = dirent.name;
            const full = path.join(cur, name);
            const fk = fastKey(full);
            if (excludeKeys.has(fk)) continue;

            if (dirent.isDirectory()) {
              const lower = name.toLowerCase();
              if (SKIP_NOISE_DIRS.has(lower)) continue;
              if (isHardLockedPath(fk)) continue;
              stack.push(full);
              continue;
            }

            if (!dirent.isFile()) continue;
            progress.scannedFiles++;

            const ext = path.extname(name).toLowerCase();
            const cat = categoryOfExt(ext);
            if (!cat) continue;

            let st;
            try {
              st = await fsp.lstat(toFsPath(full));
            } catch {
              continue;
            }
            if (st.isSymbolicLink() || !st.isFile()) continue;

            progress.matchedFiles++;
            progress.totalBytes += st.size;
            exactTotals[cat].count++;
            exactTotals[cat].bytes += st.size;

            buckets[cat].push({
              path: full,
              name,
              ext: ext.slice(1).toUpperCase(),
              category: cat,
              size: st.size,
              mtimeMs: st.mtimeMs || 0,
              scopeId: sc.id,
              scopeName: sc.name,
              dir: cur,
              previewable: Boolean(PREVIEW_MIME[ext]),
            });

            // Periodically trim oversized buckets to keep memory tiny on giant disks
            if (buckets[cat].length >= MAX_ITEMS_PER_CATEGORY * 2) {
              buckets[cat].sort((a, b) => b.size - a.size);
              buckets[cat].length = MAX_ITEMS_PER_CATEGORY;
            }
          }
        } catch {
          // Ignore locked Windows folder errors
        }
      }
    }
  }

  const items = [];
  for (const cat of ['image', 'video', 'audio', 'archive']) {
    buckets[cat].sort((a, b) => b.size - a.size);
    if (buckets[cat].length > MAX_ITEMS_PER_CATEGORY) {
      buckets[cat].length = MAX_ITEMS_PER_CATEGORY;
    }
    items.push(...buckets[cat]);
  }

  return {
    version: 1,
    scannedAt: Date.now(),
    durationMs: Date.now() - progress.startedAt,
    exactTotals,
    items,
  };
}

export function queryMediaIndex(index, protections, aiCacheMap, params = {}) {
  const now = Date.now();
  const category = String(params.category || 'all');
  const scopeId = String(params.scopeId || 'all');
  const minDays = Math.max(0, Number(params.minDays) || 0);
  const minSizeBytes = Math.max(0, Number(params.minSizeMB) || 0) * 1024 * 1024;
  const q = String(params.q || '').trim().toLowerCase();
  const hideProtected = Boolean(params.hideProtected);
  const sort = String(params.sort || 'size_desc');
  const offset = Math.max(0, Number(params.offset) || 0);
  const limit = Math.max(1, Math.min(2000, Number(params.limit) || 120));

  const preparedProt = protections.prepareRules(protections.listAll(now));

  const summary = {
    all: { count: 0, bytes: 0, cleanableCount: 0, cleanableBytes: 0 },
    image: { count: 0, bytes: 0, cleanableCount: 0, cleanableBytes: 0 },
    video: { count: 0, bytes: 0, cleanableCount: 0, cleanableBytes: 0 },
    audio: { count: 0, bytes: 0, cleanableCount: 0, cleanableBytes: 0 },
    archive: { count: 0, bytes: 0, cleanableCount: 0, cleanableBytes: 0 },
  };

  const matched = [];
  const rawItems = index?.items || [];

  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i];
    if (scopeId !== 'all' && it.scopeId !== scopeId) continue;
    if (minSizeBytes > 0 && (it.size || 0) < minSizeBytes) continue;
    const ageDays = daysSince(it.mtimeMs, now);
    if (minDays > 0 && ageDays < minDays) continue;
    if (q && !it.name.toLowerCase().includes(q) && !it.dir.toLowerCase().includes(q)) continue;

    const fk = fastKey(it.path);
    const prot = preparedProt.length > 0 ? protections.getEffectiveProtectionByKey(fk, preparedProt) : null;
    const isProtected = Boolean(prot?.locked);
    if (hideProtected && isProtected) continue;

    // Update per-category summary BEFORE applying the single category tab filter so all 4 cards show accurate totals!
    const catStats = summary[it.category];
    if (catStats) {
      catStats.count++;
      catStats.bytes += it.size || 0;
      if (!isProtected) {
        catStats.cleanableCount++;
        catStats.cleanableBytes += it.size || 0;
      }
    }
    summary.all.count++;
    summary.all.bytes += it.size || 0;
    if (!isProtected) {
      summary.all.cleanableCount++;
      summary.all.cleanableBytes += it.size || 0;
    }

    if (category !== 'all' && it.category !== category) continue;

    const aiHit = aiCacheMap ? aiCacheMap.get(fk) : null;
    const ai = aiHit && aiHit.size === it.size && aiHit.mtimeMs === it.mtimeMs ? aiHit.result : null;

    matched.push({
      ...it,
      isDir: false,
      ageDays,
      protection: prot,
      hardLocked: false,
      tier: isProtected ? 'keep' : it.category === 'archive' ? 'review' : 'review',
      reason: `${MEDIA_CATEGORIES[it.category]?.label || '媒体'}文件（.${it.ext} · ${ageDays > 0 ? `${ageDays} 天前` : '今天'}）`,
      ai,
    });
  }

  if (sort === 'size_asc') matched.sort((a, b) => a.size - b.size);
  else if (sort === 'oldest') matched.sort((a, b) => (a.mtimeMs || 0) - (b.mtimeMs || 0));
  else if (sort === 'newest') matched.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
  else matched.sort((a, b) => b.size - a.size);

  const slice = matched.slice(offset, offset + limit);
  return {
    scannedAt: index?.scannedAt || null,
    durationMs: index?.durationMs || 0,
    exactTotals: index?.exactTotals || null,
    summary,
    totalMatched: matched.length,
    offset,
    limit,
    hasMore: offset + slice.length < matched.length,
    items: slice,
  };
}

export function removePathsFromMediaIndex(index, removedPathKeys) {
  if (!index || !Array.isArray(index.items) || !removedPathKeys.size) return index;
  const removedList = [...removedPathKeys];
  const removedPrefixes = removedList.map((k) => keyPrefix(k));

  const kept = [];
  for (let i = 0; i < index.items.length; i++) {
    const it = index.items[i];
    const fk = fastKey(it.path);
    if (removedPathKeys.has(fk)) continue;
    let underRemovedDir = false;
    for (let j = 0; j < removedPrefixes.length; j++) {
      if (fk.startsWith(removedPrefixes[j])) {
        underRemovedDir = true;
        break;
      }
    }
    if (underRemovedDir) continue;
    kept.push(it);
  }
  index.items = kept;

  // Refresh exactTotals conservatively
  const totals = {
    image: { count: 0, bytes: 0 },
    video: { count: 0, bytes: 0 },
    audio: { count: 0, bytes: 0 },
    archive: { count: 0, bytes: 0 },
  };
  for (const it of kept) {
    if (totals[it.category]) {
      totals[it.category].count++;
      totals[it.category].bytes += it.size || 0;
    }
  }
  index.exactTotals = totals;
  return index;
}

export function createMediaIndexStore(pluginDataDir) {
  const dir = path.join(pluginDataDir, 'snapshots');

  function fileOf(ownerKey) {
    return path.join(dir, `media-${hashKey(ownerKey)}.json`);
  }

  async function load(ownerKey) {
    return safeReadJson(fileOf(ownerKey), null);
  }

  async function save(ownerKey, data) {
    await atomicWriteJson(fileOf(ownerKey), data, false);
  }

  return { load, save };
}
