import { bridge } from '/plugins/_sdk/bridge-plugin.js';
import { renderSpaceLens, formatBytes, paletteFor } from './viz.js?v=2.1.3';

const state = {
  user: null,
  scopes: [],
  snapshot: null,
  quarantineSummary: null,
  config: null,
  activeTab: 'lens',
  activeScope: 'all',
  vizMode: 'bubble',
  currentPath: '',
  currentNode: null,
  breadcrumb: [],
  selectedItem: null,
  checked: new Map(), // path -> item
  tiersFilter: 'safe',
  tiersItems: [],
  mediaCategory: 'all',
  mediaView: 'grid',
  mediaData: null,
  mediaItems: [],
  mediaBlobUrls: [],
  mediaObserver: null,
  reviewItems: [],
  protections: [],
  quarantineData: null,
  activeTaskId: null,
  pollTimer: null,
  batchAiRunning: false,
  batchAiStop: false,
  backupOverview: null,
  backupDryRun: null,
  backupLoadingDry: false,
  backupOptions: {
    mode: 'encrypted',
    localPlugins: true,
    memberAccounts: true,
    pluginData: true,
    routines: true,
    hostAgentSkills: true,
    modulesManifest: true,
    projectMemory: false,
  },
  pendingMigrationVerify: null,
  migrationOverview: null,
  migrationPreflight: null,
  migrationLoadingPreflight: false,
  migrationActionBusy: false,
  migrationPluginsExpanded: false,
  migrationSelectedPlugins: new Set(),
  migrationPluginsSelectionInitialized: false,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function driveOf(p) {
  const m = /^([a-zA-Z]:)/.exec(String(p || ''));
  return m ? m[1].toUpperCase() : '/';
}

function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function daysLeftText(expireAt) {
  if (!expireAt) return '永久';
  const diff = expireAt - Date.now();
  if (diff <= 0) return '即将到期';
  const d = Math.ceil(diff / 86_400_000);
  return d <= 1 ? '剩余 <1 天' : `剩余 ${d} 天`;
}

function tierBadgeHtml(item) {
  if (item.hardLocked) return '<span class="sc-tier-badge hard">🛡 系统硬锁</span>';
  if (item.protection?.locked) {
    const label = item.protection.scope === 'admin' ? '🔒 管理员保护' : '🔒 成员保护';
    return `<span class="sc-tier-badge prot">${label}</span>`;
  }
  if (item.tier === 'safe') return '<span class="sc-tier-badge safe">● 安全可清理</span>';
  if (item.tier === 'review') return '<span class="sc-tier-badge review">● 需管理员确认</span>';
  return '<span class="sc-tier-badge keep">● 建议保留</span>';
}

function canCheckItem(item) {
  if (!item || item.hardLocked) return false;
  if (item.protection?.adminLocked) return false;
  if (item.protection?.memberLocked && !state.user?.isAdmin) return false;
  return true;
}

// ─── Initialization ──────────────────────────────────────────────
async function init() {
  await bridge.ready();

  // Restore personal viz preference via bridge.kv (never localStorage!)
  try {
    const savedViz = await bridge.kv.get('vizMode');
    if (savedViz === 'bubble' || savedViz === 'treemap') state.vizMode = savedViz;
  } catch {}
  syncVizButtons();

  bindEvents();
  await loadState(true);
}

function bindEvents() {
  $('btnScan').onclick = () => startScan();
  $('btnEmptyScan').onclick = () => startScan();
  $('btnSettings').onclick = () => openSettingsModal();
  $('btnCancelTask').onclick = () => cancelActiveTask();

  // Jump cards
  document.querySelectorAll('.sc-stat-card[data-jump-tab]').forEach((card) => {
    card.addEventListener('click', () => {
      const tab = card.dataset.jumpTab;
      if (tab === 'review' && !state.user?.isAdmin) {
        switchTab('tiers');
        return;
      }
      if (card.dataset.jumpTier) {
        state.tiersFilter = card.dataset.jumpTier;
        syncTiersSeg();
      }
      switchTab(tab);
    });
  });

  // Main tabs
  $('mainTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.sc-tab');
    if (!btn) return;
    switchTab(btn.dataset.tab);
  });

  // Space Lens controls
  $('btnGoUp').onclick = () => goUp();
  $('btnOpenCurrentDir').onclick = () => {
    if (state.currentPath) openInExplorer(state.currentPath, false);
  };
  $('btnDockBatchAi').onclick = () => handleDockBatchAiClick();
  $('lensSearch').oninput = () => renderLensContent();
  $('lensTierFilter').onchange = () => renderLensContent();
  $('lensHideProtected').onchange = () => renderLensContent();

  $('btnVizBubble').onclick = () => setVizMode('bubble');
  $('btnVizTreemap').onclick = () => setVizMode('treemap');

  // Media Cleanup controls
  $('btnMediaFirstScan').onclick = () => startMediaScan();
  $('btnMediaRescan').onclick = () => startMediaScan();
  $('mediaCatSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cat]');
    if (!btn) return;
    setMediaCategory(btn.dataset.cat);
  });
  $('mediaTimeFilter').onchange = () => loadMediaList(false);
  $('mediaSizeFilter').onchange = () => loadMediaList(false);
  $('mediaSortFilter').onchange = () => loadMediaList(false);
  let mediaSearchTimer = null;
  $('mediaSearch').oninput = () => {
    clearTimeout(mediaSearchTimer);
    mediaSearchTimer = setTimeout(() => loadMediaList(false), 180);
  };
  $('mediaHideProtected').onchange = () => loadMediaList(false);
  $('btnMediaSelectPage').onclick = () => selectAllMediaOnPage();
  $('btnMediaGrid').onclick = () => setMediaView('grid');
  $('btnMediaList').onclick = () => setMediaView('list');
  $('btnMediaLoadMore').onclick = () => loadMediaList(true);

  // Tiers controls
  $('tiersSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tier]');
    if (!btn) return;
    state.tiersFilter = btn.dataset.tier;
    syncTiersSeg();
    loadTiersList();
  });
  $('tiersSearch').oninput = () => loadTiersList();
  $('tiersHideProtected').onchange = () => loadTiersList();
  $('btnSelectAllSafe').onclick = () => selectAllVisibleSafe();

  // Review search
  $('reviewSearch').oninput = () => loadReviewList();

  // Protections
  $('btnAddProtectionManual').onclick = () => openProtectModal({ path: state.currentPath || '', name: '' });

  // Quarantine
  $('btnRefreshQuarantine').onclick = () => loadQuarantine();
  $('btnPurgeAll').onclick = () => openPurgeConfirm(null, true);

  // Backup (Host/Admin Only)
  bindBackupEvents();

  // Space Migration (Host/Admin Only)
  bindMigrationEvents();

  // Selection dock
  $('btnClearSelection').onclick = () => {
    state.checked.clear();
    updateSelectionDock();
    rerenderActiveView();
  };
  $('btnOpenCleanModal').onclick = () => openCleanModal();

  // Modal close
  $('modalClose').onclick = () => closeModal();
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });

  // Re-render SVG smoothly on resize
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (state.activeTab !== 'lens' || !state.currentNode) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => renderLensViz(getFilteredChildren()), 120);
  });
}

function syncVizButtons() {
  $('btnVizBubble').classList.toggle('active', state.vizMode === 'bubble');
  $('btnVizTreemap').classList.toggle('active', state.vizMode === 'treemap');
}

function setVizMode(mode) {
  state.vizMode = mode;
  syncVizButtons();
  bridge.kv.set('vizMode', mode).catch(() => {});
  renderLensViz(getFilteredChildren());
}

function syncTiersSeg() {
  $('tiersSeg').querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.tier === state.tiersFilter);
  });
}

// ─── Data Loading ────────────────────────────────────────────────
async function loadState(autoLoadView = false) {
  try {
    const data = await bridge.json('state');
    state.user = data.user;
    state.scopes = data.scopes || [];
    state.snapshot = data.snapshot;
    state.quarantineSummary = data.quarantineSummary;
    state.config = data.config;

    renderHeaderAndStats(data);
    renderScopePills();

    // Resume task polling if a scan/clean is currently running for this user
    if (Array.isArray(data.activeTasks) && data.activeTasks.length > 0) {
      startTaskPolling(data.activeTasks[0]);
    }

    if (autoLoadView) {
      await loadCurrentTabData();
    }
  } catch (e) {
    bridge.toast(e.message || '加载状态失败', { error: true });
    $('scanMeta').textContent = '加载失败：' + (e.message || e);
  }
}

function renderHeaderAndStats(data) {
  const isAdmin = Boolean(data.user?.isAdmin);
  const badge = $('roleBadge');
  badge.textContent = isAdmin ? '管理员 · 全局视角' : `成员 · ${data.user?.userName || '我的沙箱'}`;
  badge.classList.toggle('is-admin', isAdmin);

  $('btnSettings').hidden = !isAdmin;
  $('tabReviewBtn').hidden = !isAdmin;
  $('tabBackupBtn').hidden = !isAdmin;
  $('tabMigrationBtn').hidden = !isAdmin;
  if (!isAdmin && (state.activeTab === 'backup' || state.activeTab === 'migration')) {
    state.activeTab = 'lens';
  }
  state.pendingMigrationVerify = isAdmin ? (data.pendingMigrationVerify || null) : null;
  renderMigrationVerifyBanner();

  const snap = data.snapshot;
  if (snap) {
    $('scanMeta').textContent = `上次扫描：${fmtDate(snap.scannedAt)} · 共 ${(snap.totalFiles || 0).toLocaleString()} 个文件`;
    $('statTotal').textContent = formatBytes(snap.totalBytes);
    const drives = Object.entries(snap.driveTotals || {})
      .map(([d, b]) => `${d} ${formatBytes(b)}`)
      .join(' · ');
    $('statDrives').textContent = drives || '全部扫描域';
    $('statSafe').textContent = formatBytes(snap.safeBytes);
    $('statReview').textContent = formatBytes(snap.reviewBytes);
  } else {
    $('scanMeta').textContent = '尚未建立空间快照，点击「开始扫描」开始分析';
    $('statTotal').textContent = '—';
    $('statDrives').textContent = '等待首次扫描';
    $('statSafe').textContent = '—';
    $('statReview').textContent = '—';
  }

  const q = data.quarantineSummary || {};
  $('statQuarantine').textContent = formatBytes(q.totalBytes || 0);
  $('statQuarantineSub').textContent = q.count
    ? `${q.count} 项暂存 · 保留 ${q.retentionDays || 7} 天`
    : `空 · 保留 ${q.retentionDays || 7} 天`;

  setBadge('badgeProt', data.protectionCount || 0);
  setBadge('badgeQuarantine', q.count || 0);
  setBadge('badgeMedia', data.mediaSummary?.totalCount || 0);
  if (isAdmin && !state.migrationOverview && state.pendingMigrationVerify) {
    setBadge('badgeMigration', 1);
  } else if (!isAdmin) {
    setBadge('badgeMigration', 0);
  }

  if (q.autoPurgedCount > 0) {
    bridge.toast(`已自动清理 ${q.autoPurgedCount} 条到期隔离项`);
  }
}

function setBadge(id, count) {
  const el = $(id);
  if (!el) return;
  el.textContent = count > 99 ? '99+' : String(count);
  el.hidden = !count;
}

function renderScopePills() {
  const wrap = $('scopePills');
  if (!state.user?.isAdmin) {
    wrap.innerHTML = '';
    state.activeScope = 'my-workspace';
    return;
  }

  const snapMap = new Map((state.snapshot?.scopes || []).map((s) => [s.id, s]));
  const pills = [
    { id: 'all', name: '全部域', bytes: state.snapshot?.totalBytes },
    ...state.scopes.map((s) => ({
      id: s.id,
      name: s.name,
      bytes: snapMap.get(s.id)?.totalBytes,
    })),
  ];

  wrap.innerHTML = pills
    .map(
      (p) =>
        `<button class="sc-scope-pill${state.activeScope === p.id ? ' active' : ''}" data-scope="${escapeHtml(p.id)}">
          <span>${escapeHtml(p.name)}</span>
          ${p.bytes !== undefined ? `<span class="sc-scope-size">${formatBytes(p.bytes)}</span>` : ''}
        </button>`
    )
    .join('');

  wrap.querySelectorAll('.sc-scope-pill').forEach((btn) => {
    btn.onclick = () => {
      state.activeScope = btn.dataset.scope;
      state.currentPath = '';
      state.selectedItem = null;
      renderScopePills();
      loadCurrentTabData();
    };
  });
}

async function switchTab(tab) {
  if ((tab === 'backup' || tab === 'migration') && !state.user?.isAdmin) {
    tab = 'lens';
  }
  state.activeTab = tab;
  $('mainTabs').querySelectorAll('.sc-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  ['lens', 'media', 'tiers', 'review', 'protections', 'quarantine', 'backup', 'migration'].forEach((t) => {
    const p = $(`panel-${t}`);
    if (p) p.hidden = t !== tab;
  });

  const hideLensChrome = tab === 'backup' || tab === 'migration';
  $('statsStrip').hidden = hideLensChrome;
  $('btnScan').hidden = hideLensChrome;
  $('scopePills').hidden = hideLensChrome;
  if (hideLensChrome) {
    $('selectionDock').hidden = true;
  } else {
    updateSelectionDock();
  }

  await loadCurrentTabData();
}

async function loadCurrentTabData() {
  if (state.activeTab === 'lens') await loadLensNode(state.currentPath);
  else if (state.activeTab === 'media') await loadMediaList(false);
  else if (state.activeTab === 'tiers') await loadTiersList();
  else if (state.activeTab === 'review') await loadReviewList();
  else if (state.activeTab === 'protections') await loadProtections();
  else if (state.activeTab === 'quarantine') await loadQuarantine();
  else if (state.activeTab === 'backup') await loadBackupOverview();
  else if (state.activeTab === 'migration') await loadMigrationOverview();
}

function rerenderActiveView() {
  if (state.activeTab === 'lens') renderLensContent();
  else if (state.activeTab === 'media') renderMediaContent();
  else if (state.activeTab === 'tiers') renderActionCards($('tiersList'), state.tiersItems, false);
  else if (state.activeTab === 'review') renderActionCards($('reviewList'), state.reviewItems, true);
}

// ─── Scanning & Task Polling ─────────────────────────────────────
async function startScan() {
  try {
    const scopeIds = state.user?.isAdmin && state.activeScope !== 'all' ? [state.activeScope] : [];
    const res = await bridge.json('scan', { scopeIds });
    if (res.task) {
      startTaskPolling(res.task);
    }
  } catch (e) {
    bridge.toast(e.message || '启动扫描失败', { error: true });
  }
}

async function cancelActiveTask() {
  if (!state.activeTaskId) return;
  try {
    await bridge.json('task/cancel', { id: state.activeTaskId });
    bridge.toast('已取消任务');
  } catch (e) {
    bridge.toast(e.message || '取消失败', { error: true });
  }
}

function startTaskPolling(task) {
  state.activeTaskId = task.id;
  $('btnScan').disabled = true;
  $('btnScanLabel').textContent = task.kind === 'scan'
    ? '扫描中...'
    : task.kind === 'media-scan'
      ? '检索媒体中...'
      : task.kind === 'backup'
        ? '备份中...'
        : task.kind === 'migration-presync'
          ? '预同步中...'
          : task.kind === 'migration-cleanup'
            ? '释放旧目录中...'
            : '清理中...';
  $('progressBanner').hidden = false;
  $('btnCancelTask').hidden =
    task.kind !== 'scan' &&
    task.kind !== 'media-scan' &&
    task.kind !== 'backup' &&
    task.kind !== 'migration-presync';
  updateProgressUI(task);

  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    try {
      const res = await bridge.json(`task?id=${encodeURIComponent(state.activeTaskId)}`);
      const t = res.task;
      updateProgressUI(t);
      if (t.status !== 'running') {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        state.activeTaskId = null;
        $('btnScan').disabled = false;
        $('btnScanLabel').textContent = '重新扫描';
        $('progressBanner').hidden = true;

        if (t.status === 'done') {
          if (t.kind === 'scan') {
            bridge.toast(`扫描完成：共 ${formatBytes(t.totalBytes)}`);
          } else if (t.kind === 'media-scan') {
            bridge.toast(`媒体检索完成：找到 ${(t.matchedFiles || 0).toLocaleString()} 个文件（${formatBytes(t.totalBytes)}）`);
          } else if (t.kind === 'backup') {
            const r = t.result || {};
            bridge.toast(`服务备份完成：${r.id || ''}（${r.summaryText || ''}）`);
            if ($('bkPass1')) $('bkPass1').value = '';
            if ($('bkPass2')) $('bkPass2').value = '';
            if ($('bkNote')) $('bkNote').value = '';
            await loadBackupOverview();
            return;
          } else if (t.kind === 'migration-presync') {
            const r = t.result || {};
            const copied = Number(r.filesCopied ?? t.copiedFiles ?? t.processedFiles ?? 0);
            const bytes = Number(r.bytesCopied ?? t.copiedBytes ?? t.writtenBytes ?? 0);
            const filesTotal = Number(r.filesTotal ?? copied);
            const bytesTotal = Number(r.bytesTotal ?? bytes);
            const upToDate = Boolean(r.upToDate ?? (copied === 0 && filesTotal > 0));
            bridge.toast(
              upToDate
                ? `目标盘数据已一致（共 ${filesTotal.toLocaleString()} 文件），下一步请退出 Bridge 执行冷切换`
                : `在线热预同步完成（已对齐 ${filesTotal.toLocaleString()} 文件 · ${formatBytes(bytesTotal)}），请按指引停服切换`
            );
            await loadMigrationOverview();
            await loadState(false);
            showPresyncDoneModal(r, t);
            return;
          } else if (t.kind === 'migration-cleanup') {
            const r = t.result || {};
            const freed = Number(r.freedBytes ?? t.freedBytes ?? 0);
            bridge.toast(`冻结旧目录已释放${freed ? `，共收回 ${formatBytes(freed)}` : ''}`);
            await loadMigrationOverview();
            await loadState(false);
            return;
          } else {
            const okN = t.succeeded?.length || 0;
            const failN = t.failed?.length || 0;
            bridge.toast(
              `${t.permanent ? '永久删除' : '移入隔离区'}完成：成功 ${okN} 项（释放 ${formatBytes(t.freedBytes)}）${failN ? `，跳过 ${failN} 项` : ''}`
            );
            if (failN > 0) showCleanFailureModal(t.failed);
            state.checked.clear();
            updateSelectionDock();
          }
          await loadState(true);
        } else if (t.status === 'error') {
          bridge.toast(t.error || '任务执行失败', { error: true });
          if (t.kind === 'migration-presync' || t.kind === 'migration-cleanup') {
            await loadMigrationOverview();
          }
        } else if (t.status === 'cancelled') {
          if (t.kind === 'backup') await loadBackupOverview();
          else if (t.kind === 'migration-presync' || t.kind === 'migration-cleanup') await loadMigrationOverview();
          else await loadState(false);
        }
      }
    } catch {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      state.activeTaskId = null;
      $('btnScan').disabled = false;
      $('btnScanLabel').textContent = '开始扫描';
      $('progressBanner').hidden = true;
    }
  }, 450);
}

function updateProgressUI(t) {
  const fill = $('progressFill');
  if (t.kind === 'scan') {
    $('progressTitle').textContent = '正在扫描磁盘空间...';
    $('progressMetrics').textContent = `${(t.scannedFiles || 0).toLocaleString()} 文件 · ${(t.scannedDirs || 0).toLocaleString()} 目录 · ${formatBytes(t.totalBytes || 0)}`;
    fill.classList.add('indeterminate');
    fill.style.width = '';
  } else if (t.kind === 'media-scan') {
    $('progressTitle').textContent = '正在检索图片、视频、音频、压缩包...';
    $('progressMetrics').textContent = `已命中 ${(t.matchedFiles || 0).toLocaleString()} 个媒体 (${formatBytes(t.totalBytes || 0)}) · 已遍历 ${(t.scannedFiles || 0).toLocaleString()} 文件`;
    fill.classList.add('indeterminate');
    fill.style.width = '';
  } else if (t.kind === 'backup') {
    const pct = t.totalFiles > 0 ? Math.min(100, Math.round(((t.processedFiles || 0) / t.totalFiles) * 100)) : 15;
    $('progressTitle').textContent = t.stage || '正在备份 Bridge 核心配置...';
    $('progressMetrics').textContent = t.totalFiles > 0
      ? `${(t.processedFiles || 0).toLocaleString()}/${t.totalFiles.toLocaleString()} 文件 · 已读取 ${formatBytes(t.writtenBytes || 0)}`
      : '准备中...';
    fill.classList.toggle('indeterminate', !t.totalFiles);
    fill.style.width = t.totalFiles ? `${Math.max(8, pct)}%` : '';
  } else if (t.kind === 'migration-presync') {
    const totalFiles = Number(t.totalFiles || 0);
    const doneFiles = Number(t.processedFiles ?? t.copiedFiles ?? 0);
    const bytes = Number(t.writtenBytes ?? t.copiedBytes ?? t.bytesCopied ?? 0);
    const pct = totalFiles > 0 ? Math.min(100, Math.round((doneFiles / totalFiles) * 100)) : 0;
    $('progressTitle').textContent = t.stage || '正在在线热预同步空间数据...';
    $('progressMetrics').textContent = totalFiles > 0
      ? `${doneFiles.toLocaleString()}/${totalFiles.toLocaleString()} 文件 · 已同步 ${formatBytes(bytes)}`
      : (doneFiles || bytes ? `已同步 ${doneFiles.toLocaleString()} 文件 · ${formatBytes(bytes)}` : '正在调用 robocopy 增量预同步...');
    fill.classList.toggle('indeterminate', !totalFiles);
    fill.style.width = totalFiles ? `${Math.max(8, pct)}%` : '';
  } else if (t.kind === 'migration-cleanup') {
    const filesDone = Number(t.processedFiles || 0);
    const freed = Number(t.freedBytes ?? t.writtenBytes ?? 0);
    $('progressTitle').textContent = t.stage || '正在释放冻结旧目录...';
    $('progressMetrics').textContent = filesDone || freed
      ? `已删除 ${filesDone.toLocaleString()} 文件 · 释放 ${formatBytes(freed)}`
      : '准备安全校验并清理旧目录...';
    fill.classList.add('indeterminate');
    fill.style.width = '';
  } else {
    const pct = t.totalItems > 0 ? Math.min(100, Math.round(((t.processedItems || 0) / t.totalItems) * 100)) : 20;
    $('progressTitle').textContent = t.permanent ? '正在永久删除...' : '正在安全移入隔离区...';
    $('progressMetrics').textContent = `${t.processedItems || 0}/${t.totalItems || 0} 项 · 已搬迁 ${formatBytes(t.movedBytes || 0)}`;
    fill.classList.remove('indeterminate');
    fill.style.width = `${Math.max(8, pct)}%`;
  }
  $('progressPath').textContent = t.currentPath || '';
}

// ─── TAB 1: Space Lens ───────────────────────────────────────────
async function loadLensNode(targetPath) {
  try {
    const qs = new URLSearchParams({
      scope: state.activeScope,
      ...(targetPath ? { path: targetPath } : {}),
    });
    const data = await bridge.json(`node?${qs.toString()}`);
    if (data.empty || !data.node) {
      $('lensEmpty').hidden = false;
      $('lensBody').hidden = true;
      return;
    }
    $('lensEmpty').hidden = true;
    $('lensBody').hidden = false;
    state.currentPath = data.node.path || '';
    state.currentNode = data.node;
    state.breadcrumb = data.breadcrumb || [];
    if (state.selectedItem && !(data.node.children || []).some((c) => c.path === state.selectedItem.path)) {
      state.selectedItem = null;
    }
    renderBreadcrumbs();
    renderLensContent();
  } catch (e) {
    bridge.toast(e.message || '读取目录失败', { error: true });
  }
}

function renderBreadcrumbs() {
  const wrap = $('breadcrumbs');
  const parts = [{ name: state.activeScope === 'all' ? '全部扫描域' : '当前域', path: '' }, ...state.breadcrumb];
  $('btnGoUp').disabled = state.breadcrumb.length === 0;
  $('btnOpenCurrentDir').hidden = !(state.user?.isAdmin && state.currentPath);

  wrap.innerHTML = parts
    .map((p, i) => {
      const isLast = i === parts.length - 1;
      return `${i > 0 ? '<span class="sc-crumb-sep">/</span>' : ''}<button class="sc-crumb${isLast ? ' current' : ''}" data-path="${escapeHtml(p.path)}">${escapeHtml(p.name)}</button>`;
    })
    .join('');

  wrap.querySelectorAll('.sc-crumb').forEach((btn) => {
    btn.onclick = () => loadLensNode(btn.dataset.path);
  });
}

function goUp() {
  if (state.breadcrumb.length <= 1) {
    loadLensNode('');
  } else {
    loadLensNode(state.breadcrumb[state.breadcrumb.length - 2].path);
  }
}

function getFilteredChildren() {
  const raw = state.currentNode?.children || [];
  const q = $('lensSearch').value.trim().toLowerCase();
  const tierF = $('lensTierFilter').value;
  const hideProt = $('lensHideProtected').checked;

  return raw.filter((it) => {
    if (q && !it.name.toLowerCase().includes(q) && !it.path.toLowerCase().includes(q)) return false;
    if (tierF !== 'all' && it.tier !== tierF) return false;
    if (hideProt && (it.protection?.locked || it.hardLocked)) return false;
    return true;
  });
}

function aiVerdictLabel(verdict) {
  if (verdict === 'safe') return '可清理';
  if (verdict === 'keep') return '建议保留';
  return '需确认';
}

function updateBatchAiButtons() {
  const isAdmin = Boolean(state.user?.isAdmin);
  const dockBtn = $('btnDockBatchAi');
  if (!isAdmin) {
    dockBtn.hidden = true;
    return;
  }
  dockBtn.hidden = state.checked.size === 0;
  dockBtn.textContent = state.batchAiRunning ? '⏹ 停止研判' : `✨ AI 研判已选 (${state.checked.size})`;
}

function renderLensContent() {
  const items = getFilteredChildren();
  const parentSize = Math.max(1, state.currentNode?.size || 1);
  const listEl = $('lensList');
  const isAdmin = Boolean(state.user?.isAdmin);
  updateBatchAiButtons();

  if (items.length === 0) {
    listEl.innerHTML = '<div class="sc-list-empty">当前筛选条件下没有匹配项</div>';
  } else {
    listEl.innerHTML = items
      .map((it) => {
        const pct = Math.min(100, Math.max(1, Math.round(((it.size || 0) / parentSize) * 100)));
        const pal = paletteFor(it);
        const checkable = canCheckItem(it);
        const isChecked = state.checked.has(it.path);
        const isSel = state.selectedItem?.path === it.path;
        const lockIcon = it.hardLocked ? '🛡' : it.protection?.locked ? '🔒' : '🔓';
        const aiLineHtml = it.ai
          ? `<div class="sc-node-ai-line is-${escapeHtml(it.ai.verdict || 'review')}" title="${escapeHtml(`${it.ai.summary}｜理由：${it.ai.reason}｜风险：${it.ai.risk}`)}"><strong>✨ AI·${aiVerdictLabel(it.ai.verdict)}</strong>${escapeHtml(it.ai.summary)}</div>`
          : '';
        return `
          <div class="sc-node-row${isSel ? ' is-selected' : ''}" data-path="${escapeHtml(it.path)}">
            <input type="checkbox" class="sc-row-cb" ${isChecked ? 'checked' : ''} ${checkable ? '' : 'disabled'} title="${checkable ? '勾选加入清理' : '受保护或系统硬锁，不可勾选'}">
            <span class="sc-node-icon">${it.isDir ? '📁' : '📄'}</span>
            <div class="sc-node-info">
              <div class="sc-node-name">
                <span>${escapeHtml(it.name)}</span>
                ${tierBadgeHtml(it)}
              </div>
              <div class="sc-node-sub">
                <span>${it.isDir ? `${(it.fileCount || 0).toLocaleString()} 文件` : '单文件'}</span>
                <span>·</span>
                <span>${it.ageDays > 0 ? `${it.ageDays} 天前` : '今天'}</span>
                ${it.protection?.reason ? `<span>· 备注: ${escapeHtml(it.protection.reason)}</span>` : ''}
              </div>
              ${aiLineHtml}
            </div>
            <div class="sc-size-col">
              <div class="sc-size-text">${formatBytes(it.size)}</div>
              <div class="sc-size-bar"><i style="width:${pct}%;background:${pal.solid}"></i></div>
            </div>
            <div class="sc-row-actions">
              ${isAdmin ? `<button class="sc-mini-btn ${it.ai ? 'ai-done' : 'ai-btn'}" data-act="ai" title="${it.ai ? '点击重新对该项进行 AI 研判' : '仅对这一个文件/文件夹进行 AI 用途研判'}">${it.ai ? '✨ 重判' : '✨ 研判'}</button>` : ''}
              ${isAdmin ? `<button class="sc-mini-btn" data-act="open" title="${it.isDir ? '在资源管理器中打开文件夹' : '在资源管理器中定位该文件'}">📂</button>` : ''}
              ${it.hardLocked ? '' : `<button class="sc-mini-btn${it.protection?.locked ? ' locked' : ''}" data-act="lock" title="${it.protection?.locked ? '管理保护' : '加保护锁'}">${lockIcon}</button>`}
              ${it.isDir ? `<button class="sc-mini-btn" data-act="drill" title="进入下钻">→</button>` : ''}
            </div>
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('.sc-node-row').forEach((row, idx) => {
      const item = items[idx];
      row.querySelector('.sc-row-cb')?.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleCheck(item, e.target.checked);
      });
      row.querySelector('[data-act="ai"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        selectInspectorItem(item);
        triggerAiAnalyze(item, e.currentTarget);
      });
      row.querySelector('[data-act="open"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        openInExplorer(item.path, !item.isDir);
      });
      row.querySelector('[data-act="lock"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        handleLockClick(item);
      });
      row.querySelector('[data-act="drill"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        loadLensNode(item.path);
      });
      row.addEventListener('click', () => {
        selectInspectorItem(item);
      });
      row.addEventListener('dblclick', () => {
        if (item.isDir) loadLensNode(item.path);
      });
      row.addEventListener('mouseenter', () => syncHoverPath(item.path));
      row.addEventListener('mouseleave', () => syncHoverPath(''));
    });
  }

  renderLensViz(items);
  renderInspector();
}

function renderLensViz(items) {
  const svg = $('vizSvg');
  renderSpaceLens(svg, items, {
    mode: state.vizMode,
    selectedPath: state.selectedItem?.path || '',
    checkedSet: new Set(state.checked.keys()),
    onSelect: (item) => selectInspectorItem(item),
    onDrill: (item) => loadLensNode(item.path),
    onHover: (item, ev) => {
      syncHoverPath(item ? item.path : '');
      updateTooltip(item, ev);
    },
  });
}

function syncHoverPath(p) {
  document.querySelectorAll('.sc-node-row.is-hover').forEach((el) => el.classList.remove('is-hover'));
  document.querySelectorAll('.sc-bubble-g.is-hover, .sc-tile-g.is-hover').forEach((el) => el.classList.remove('is-hover'));
  if (!p) return;
  document.querySelectorAll(`[data-path="${CSS.escape(p)}"]`).forEach((el) => el.classList.add('is-hover'));
}

function updateTooltip(item, ev) {
  const tip = $('vizTooltip');
  if (!item || !ev) {
    tip.hidden = true;
    return;
  }
  const stageBox = $('vizStage').getBoundingClientRect();
  const x = Math.min(stageBox.width - 260, Math.max(10, ev.clientX - stageBox.left + 14));
  const y = Math.min(stageBox.height - 96, Math.max(10, ev.clientY - stageBox.top + 14));
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
  tip.innerHTML = `
    <strong>${escapeHtml(item.name)} (${formatBytes(item.size)})</strong>
    <div>${escapeHtml(item.reason || '')}</div>
    <div>${item.isDir ? `包含 ${(item.fileCount || 0).toLocaleString()} 文件 · 双击下钻` : '单文件'} · ${item.ageDays} 天前变动</div>
  `;
  tip.hidden = false;
}

function selectInspectorItem(item) {
  state.selectedItem = item;
  renderInspector();
  document.querySelectorAll('.sc-node-row').forEach((r) => {
    r.classList.toggle('is-selected', r.dataset.path === item.path);
  });
  document.querySelectorAll('.sc-bubble-g, .sc-tile-g').forEach((g) => {
    g.classList.toggle('is-selected', g.dataset.path === item.path);
  });
}

function renderInspector() {
  const item = state.selectedItem;
  const box = $('inspector');
  if (!item) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  $('insBadge').outerHTML = tierBadgeHtml(item).replace('class="sc-tier-badge', 'id="insBadge" class="sc-tier-badge');
  $('insName').textContent = item.name;
  $('insSize').textContent = `${formatBytes(item.size)} · ${item.isDir ? `${(item.fileCount || 0).toLocaleString()} 文件` : '单文件'}`;
  $('insPath').textContent = item.path;
  $('insReason').textContent = item.reason || '';

  const aiBox = $('insAiBox');
  if (item.ai) {
    const vMap = { safe: '建议可清理', keep: '建议保留', review: '仍需人工拍板' };
    const metaTag = item.ai.model ? ` · ${item.ai.model} / 思考:${item.ai.effort || 'medium'}` : '';
    aiBox.hidden = false;
    aiBox.innerHTML = `
      <div><strong>AI 语义诊断（${vMap[item.ai.verdict] || '已分析'}）${escapeHtml(metaTag)}：</strong>${escapeHtml(item.ai.summary)}</div>
      <div>理由：${escapeHtml(item.ai.reason)}</div>
      <div>风险提示：${escapeHtml(item.ai.risk)}</div>
    `;
  } else {
    aiBox.hidden = true;
  }

  const acts = $('insActions');
  acts.innerHTML = '';

  if (item.isDir) {
    const b = document.createElement('button');
    b.className = 'sc-btn sc-btn-ghost sc-btn-sm';
    b.textContent = '进入下钻';
    b.onclick = () => loadLensNode(item.path);
    acts.appendChild(b);
  }

  if (state.user?.isAdmin) {
    const openBtn = document.createElement('button');
    openBtn.className = 'sc-btn sc-btn-ghost sc-btn-sm';
    openBtn.textContent = item.isDir ? '📂 打开文件夹' : '📂 定位文件';
    openBtn.onclick = () => openInExplorer(item.path, !item.isDir);
    acts.appendChild(openBtn);
  }

  const copyBtn = document.createElement('button');
  copyBtn.className = 'sc-btn sc-btn-ghost sc-btn-sm';
  copyBtn.textContent = '📋 复制路径';
  copyBtn.onclick = () => copyPathText(item.path);
  acts.appendChild(copyBtn);

  if (state.user?.isAdmin) {
    const aiBtn = document.createElement('button');
    aiBtn.className = 'sc-btn sc-btn-ai sc-btn-sm';
    aiBtn.textContent = item.ai ? '✨ 重新 AI 研判' : '✨ AI 研判';
    aiBtn.onclick = () => triggerAiAnalyze(item, aiBtn);
    acts.appendChild(aiBtn);
  }

  if (!item.hardLocked) {
    const lockBtn = document.createElement('button');
    lockBtn.className = 'sc-btn sc-btn-ghost sc-btn-sm';
    lockBtn.textContent = item.protection?.locked ? '管理保护锁' : '🔒 加保护锁';
    lockBtn.onclick = () => handleLockClick(item);
    acts.appendChild(lockBtn);
  }

  if (canCheckItem(item)) {
    const checked = state.checked.has(item.path);
    const selBtn = document.createElement('button');
    selBtn.className = checked ? 'sc-btn sc-btn-danger sc-btn-sm' : 'sc-btn sc-btn-primary sc-btn-sm';
    selBtn.textContent = checked ? '移出清理勾选' : '勾选清理';
    selBtn.onclick = () => toggleCheck(item, !checked);
    acts.appendChild(selBtn);
  }
}

// ─── TAB 1B: WeChat-Style Media & Archive Cleanup ────────────────
const MEDIA_CAT_META = [
  { id: 'image', label: '图片', icon: '🖼️' },
  { id: 'video', label: '视频', icon: '🎬' },
  { id: 'audio', label: '音频', icon: '🎵' },
  { id: 'archive', label: '压缩包', icon: '📦' },
];

function mediaIconOf(cat) {
  return MEDIA_CAT_META.find((c) => c.id === cat)?.icon || '📄';
}

function revokeMediaBlobs() {
  if (state.mediaObserver) {
    state.mediaObserver.disconnect();
    state.mediaObserver = null;
  }
  for (const u of state.mediaBlobUrls) {
    try { URL.revokeObjectURL(u); } catch {}
  }
  state.mediaBlobUrls = [];
}

function setMediaCategory(cat) {
  state.mediaCategory = cat || 'all';
  $('mediaCatSeg').querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.cat === state.mediaCategory);
  });
  loadMediaList(false);
}

function setMediaView(view) {
  state.mediaView = view === 'list' ? 'list' : 'grid';
  $('btnMediaGrid').classList.toggle('active', state.mediaView === 'grid');
  $('btnMediaList').classList.toggle('active', state.mediaView === 'list');
  renderMediaContent();
}

async function startMediaScan() {
  try {
    const scopeIds = state.user?.isAdmin && state.activeScope !== 'all' ? [state.activeScope] : [];
    const res = await bridge.json('media-scan', { scopeIds });
    if (res.task) startTaskPolling(res.task);
  } catch (e) {
    bridge.toast(e.message || '启动媒体检索失败', { error: true });
  }
}

function getMediaFilterParams() {
  return {
    category: state.mediaCategory,
    scopeId: state.activeScope,
    minDays: Number($('mediaTimeFilter').value || 0),
    minSizeMB: Number($('mediaSizeFilter').value || 0),
    sort: $('mediaSortFilter').value || 'size_desc',
    q: $('mediaSearch').value.trim(),
    hideProtected: $('mediaHideProtected').checked,
  };
}

async function loadMediaList(append = false) {
  try {
    const f = getMediaFilterParams();
    const offset = append ? state.mediaItems.length : 0;
    const qs = new URLSearchParams({
      category: f.category,
      scope: f.scopeId,
      minDays: String(f.minDays),
      minSizeMB: String(f.minSizeMB),
      sort: f.sort,
      q: f.q,
      hideProtected: f.hideProtected ? '1' : '0',
      offset: String(offset),
      limit: '120',
    });
    const data = await bridge.json(`media?${qs.toString()}`);
    if (data.empty) {
      $('mediaEmpty').hidden = false;
      $('mediaBody').hidden = true;
      return;
    }
    $('mediaEmpty').hidden = true;
    $('mediaBody').hidden = false;
    state.mediaData = data;
    state.mediaItems = append ? [...state.mediaItems, ...(data.items || [])] : (data.items || []);
    renderMediaCatCards(data.summary);
    renderMediaContent();
  } catch (e) {
    bridge.toast(e.message || '加载媒体列表失败', { error: true });
  }
}

function renderMediaCatCards(summary) {
  const wrap = $('mediaCatCards');
  if (!summary) {
    wrap.innerHTML = '';
    return;
  }
  wrap.innerHTML = MEDIA_CAT_META.map((c) => {
    const st = summary[c.id] || { count: 0, bytes: 0, cleanableCount: 0, cleanableBytes: 0 };
    const isActive = state.mediaCategory === c.id;
    return `
      <div class="sc-media-cat-card sc-mcat-card-${c.id}${isActive ? ' active' : ''}" data-mcat="${c.id}">
        <div class="sc-mcat-top">
          <div class="sc-mcat-title"><span>${c.icon}</span><span>${c.label}</span></div>
          <span class="sc-mcat-count">${st.count.toLocaleString()} 个</span>
        </div>
        <div class="sc-mcat-size">${formatBytes(st.bytes)}</div>
        <div class="sc-mcat-btns">
          <button class="sc-btn sc-btn-ghost sc-btn-xs" type="button" data-cat-sel="${c.id}" ${st.cleanableCount ? '' : 'disabled'}>勾选此类</button>
          <button class="sc-btn sc-btn-primary sc-btn-xs" type="button" data-cat-clean="${c.id}" ${st.cleanableCount ? '' : 'disabled'}>清理此类</button>
        </div>
      </div>
    `;
  }).join('');

  wrap.querySelectorAll('.sc-media-cat-card').forEach((card) => {
    const cat = card.dataset.mcat;
    card.addEventListener('click', () => {
      setMediaCategory(state.mediaCategory === cat ? 'all' : cat);
    });
    card.querySelector('[data-cat-sel]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      handleMediaCategoryAction(cat, false);
    });
    card.querySelector('[data-cat-clean]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      handleMediaCategoryAction(cat, true);
    });
  });
}

async function handleMediaCategoryAction(cat, openCleanImmediately) {
  try {
    const f = getMediaFilterParams();
    const res = await bridge.json('media/category-items', {
      category: cat,
      scopeId: f.scopeId,
      minDays: f.minDays,
      minSizeMB: f.minSizeMB,
      sort: f.sort,
      q: f.q,
    });
    const list = res.items || [];
    if (!list.length) {
      bridge.toast('当前筛选条件下该类别没有可清理的未保护文件');
      return;
    }
    for (const it of list) {
      state.checked.set(it.path, it);
    }
    updateSelectionDock();
    renderMediaContent();
    const label = MEDIA_CAT_META.find((c) => c.id === cat)?.label || '媒体';
    bridge.toast(
      `已勾选「${label}」共 ${list.length} 项（${formatBytes(res.totalBytes)}）${res.truncated ? '（单次最多勾前 1500 项）' : ''}`
    );
    if (openCleanImmediately) {
      openCleanModal();
    }
  } catch (e) {
    bridge.toast(e.message || '按类勾选失败', { error: true });
  }
}

function selectAllMediaOnPage() {
  let count = 0;
  for (const it of state.mediaItems) {
    if (canCheckItem(it)) {
      state.checked.set(it.path, it);
      count++;
    }
  }
  updateSelectionDock();
  renderMediaContent();
  bridge.toast(count > 0 ? `已勾选当前页 ${count} 个媒体文件` : '当前页没有可勾选的项目');
}

function renderMediaContent() {
  revokeMediaBlobs();
  const data = state.mediaData;
  const items = state.mediaItems || [];
  const wrap = $('mediaContainer');
  const isAdmin = Boolean(state.user?.isAdmin);

  if (data) {
    const scannedText = data.scannedAt ? `检索时间：${fmtDate(data.scannedAt)}` : '';
    const shownText = `当前筛选命中 ${(data.totalMatched || 0).toLocaleString()} 个文件（已加载 ${items.length} 个）`;
    $('mediaMetaBar').innerHTML = `<span>${shownText}</span><span>${scannedText}</span>`;
    const remain = Math.max(0, (data.totalMatched || 0) - items.length);
    $('mediaMoreWrap').hidden = !data.hasMore;
    $('btnMediaLoadMore').textContent = `加载更多（还有 ${remain.toLocaleString()} 个）`;
  }

  if (!items.length) {
    wrap.innerHTML = '<div class="sc-list-empty">当前筛选条件下没有匹配的媒体文件</div>';
    return;
  }

  if (state.mediaView === 'grid') {
    wrap.innerHTML = `<div class="sc-media-grid">${items
      .map((it, idx) => {
        const checkable = canCheckItem(it);
        const checked = state.checked.has(it.path);
        const isImgThumb = it.category === 'image' && it.previewable && (it.size || 0) <= 20 * 1024 * 1024;
        const parentName = it.dir ? it.dir.split(/[\\/]/).filter(Boolean).pop() || it.dir : '';
        return `
          <div class="sc-media-tile${checked ? ' is-checked' : ''}" data-midx="${idx}">
            <div class="sc-media-thumb cat-${escapeHtml(it.category)}" data-mact="preview" title="点击预览">
              <label class="sc-media-cb-wrap" data-mact="cbwrap">
                <input type="checkbox" class="sc-media-cb" ${checked ? 'checked' : ''} ${checkable ? '' : 'disabled'}>
              </label>
              <span class="sc-media-ext">${escapeHtml(it.ext || '')}</span>
              ${isImgThumb
                ? `<img data-thumb-path="${escapeHtml(it.path)}" alt="${escapeHtml(it.name)}" hidden><span class="sc-media-thumb-icon">🖼️</span>`
                : `<span class="sc-media-thumb-icon">${mediaIconOf(it.category)}</span>`}
              ${it.protection?.locked ? '<span class="sc-media-lock-pill">🔒 已保护</span>' : ''}
              <span class="sc-media-size-pill">${formatBytes(it.size)}</span>
            </div>
            <div class="sc-media-info">
              <div class="sc-media-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</div>
              <div class="sc-media-dir" title="${escapeHtml(it.path)}">📁 ${escapeHtml(parentName)}</div>
              <div class="sc-media-tile-foot">
                <span class="sc-media-age">${it.ageDays > 0 ? `${it.ageDays} 天前` : '今天'}</span>
                <div class="sc-row-actions">
                  ${isAdmin ? `<button class="sc-mini-btn ${it.ai ? 'ai-done' : 'ai-btn'}" data-mact="ai" title="AI 研判该文件">✨</button>` : ''}
                  ${isAdmin ? `<button class="sc-mini-btn" data-mact="open" title="在资源管理器中定位该文件">📂</button>` : ''}
                  <button class="sc-mini-btn${it.protection?.locked ? ' locked' : ''}" data-mact="lock" title="${it.protection?.locked ? '管理保护' : '加保护锁'}">${it.protection?.locked ? '🔒' : '🔓'}</button>
                </div>
              </div>
            </div>
          </div>
        `;
      })
      .join('')}</div>`;

    // Lazy load visible image thumbnails via bridge.blobUrl (CSP sandbox compliant)
    const thumbImgs = wrap.querySelectorAll('img[data-thumb-path]');
    if (thumbImgs.length > 0 && typeof IntersectionObserver !== 'undefined') {
      state.mediaObserver = new IntersectionObserver(
        (entries, obs) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const img = entry.target;
            obs.unobserve(img);
            const p = img.dataset.thumbPath;
            if (!p) continue;
            bridge
              .blobUrl(`media-preview?path=${encodeURIComponent(p)}`)
              .then((url) => {
                if (!img.isConnected) {
                  try { URL.revokeObjectURL(url); } catch {}
                  return;
                }
                state.mediaBlobUrls.push(url);
                img.src = url;
                img.hidden = false;
                const fallbackIcon = img.nextElementSibling;
                if (fallbackIcon && fallbackIcon.classList.contains('sc-media-thumb-icon')) {
                  fallbackIcon.hidden = true;
                }
              })
              .catch(() => {});
          }
        },
        { rootMargin: '120px' }
      );
      thumbImgs.forEach((img) => state.mediaObserver.observe(img));
    }

    wrap.querySelectorAll('.sc-media-tile').forEach((tile) => {
      const item = items[Number(tile.dataset.midx)];
      tile.querySelector('[data-mact="cbwrap"]')?.addEventListener('click', (e) => e.stopPropagation());
      tile.querySelector('.sc-media-cb')?.addEventListener('change', (e) => {
        toggleCheck(item, e.target.checked);
      });
      tile.querySelector('[data-mact="preview"]')?.addEventListener('click', () => {
        openMediaPreviewModal(item);
      });
      tile.querySelector('[data-mact="ai"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        triggerAiAnalyze(item, e.currentTarget);
      });
      tile.querySelector('[data-mact="open"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        openInExplorer(item.path, true);
      });
      tile.querySelector('[data-mact="lock"]')?.addEventListener('click', (e) => {
        e.stopPropagation();
        handleLockClick(item);
      });
    });
  } else {
    wrap.innerHTML = `<div class="sc-card-list">${items
      .map((it, idx) => {
        const checkable = canCheckItem(it);
        const checked = state.checked.has(it.path);
        const aiHtml = it.ai
          ? `<div class="sc-ai-box"><strong>AI 研判：</strong>${escapeHtml(it.ai.summary)} · ${escapeHtml(it.ai.reason)}</div>`
          : '';
        return `
          <div class="sc-item-card" data-midx="${idx}">
            <div class="sc-item-left">
              <input type="checkbox" class="sc-media-cb" ${checked ? 'checked' : ''} ${checkable ? '' : 'disabled'}>
              <div class="sc-item-body">
                <div class="sc-item-title">
                  <span>${mediaIconOf(it.category)} ${escapeHtml(it.name)}</span>
                  <span class="sc-role-pill">${escapeHtml(it.ext || '')}</span>
                  ${it.protection?.locked ? '<span class="sc-tier-badge prot">🔒 已保护</span>' : ''}
                  <span class="sc-role-pill">${escapeHtml(it.scopeName || it.scopeId)}</span>
                </div>
                <div class="sc-item-path">${escapeHtml(it.path)}</div>
                <div class="sc-item-reason">${it.ageDays > 0 ? `${it.ageDays} 天前修改` : '今天修改'} · ${fmtDate(it.mtimeMs)}</div>
                ${aiHtml}
              </div>
            </div>
            <div class="sc-item-right">
              <div class="sc-item-size">${formatBytes(it.size)}</div>
              <div class="sc-item-btns">
                ${it.previewable ? '<button class="sc-btn sc-btn-ghost sc-btn-sm" data-mact="preview">👁 预览</button>' : ''}
                ${isAdmin ? '<button class="sc-btn sc-btn-ghost sc-btn-sm" data-mact="open">📂 定位文件</button>' : ''}
                ${isAdmin ? `<button class="sc-btn sc-btn-ai sc-btn-sm" data-mact="ai">${it.ai ? '✨ 重判' : '✨ 研判'}</button>` : ''}
                <button class="sc-btn sc-btn-ghost sc-btn-sm" data-mact="lock">${it.protection?.locked ? '🔓 管理保护' : '🔒 保护'}</button>
              </div>
            </div>
          </div>
        `;
      })
      .join('')}</div>`;

    wrap.querySelectorAll('.sc-item-card').forEach((card) => {
      const item = items[Number(card.dataset.midx)];
      card.querySelector('.sc-media-cb')?.addEventListener('change', (e) => {
        toggleCheck(item, e.target.checked);
      });
      card.querySelector('[data-mact="preview"]')?.addEventListener('click', () => {
        openMediaPreviewModal(item);
      });
      card.querySelector('[data-mact="open"]')?.addEventListener('click', () => {
        openInExplorer(item.path, true);
      });
      card.querySelector('[data-mact="ai"]')?.addEventListener('click', (e) => {
        triggerAiAnalyze(item, e.currentTarget);
      });
      card.querySelector('[data-mact="lock"]')?.addEventListener('click', () => {
        handleLockClick(item);
      });
    });
  }
}

async function openMediaPreviewModal(item) {
  let activeBlobUrl = '';
  const cleanup = () => {
    if (activeBlobUrl) {
      try { URL.revokeObjectURL(activeBlobUrl); } catch {}
      activeBlobUrl = '';
    }
    closeModal();
  };

  const stageHtml = item.previewable
    ? `<div class="sc-preview-stage" id="mPreviewStage"><span class="sc-spinner"></span></div>`
    : `<div class="sc-preview-stage"><div style="text-align:center;color:var(--bp-muted)"><div style="font-size:40px">${mediaIconOf(item.category)}</div><div style="margin-top:6px">.${escapeHtml(item.ext)} 暂不支持内嵌预览，可点下方「定位文件」打开查看</div></div></div>`;

  const aiHtml = item.ai
    ? `<div class="sc-ai-box"><strong>AI 研判：</strong>${escapeHtml(item.ai.summary)}<br>理由：${escapeHtml(item.ai.reason)}<br>风险：${escapeHtml(item.ai.risk)}</div>`
    : '';

  const buttons = [{ label: '关闭', cls: 'sc-btn-ghost', onClick: cleanup }];
  if (state.user?.isAdmin) {
    buttons.push({
      label: '📂 定位文件',
      cls: 'sc-btn-ghost',
      onClick: () => openInExplorer(item.path, true),
    });
  }
  if (canCheckItem(item)) {
    const checked = state.checked.has(item.path);
    buttons.push({
      label: checked ? '移出清理勾选' : '勾选加入清理',
      cls: checked ? 'sc-btn-danger' : 'sc-btn-primary',
      onClick: () => {
        toggleCheck(item, !checked);
        cleanup();
      },
    });
  }

  openModal(
    `${mediaIconOf(item.category)} ${item.name}`,
    `
      ${stageHtml}
      <div class="sc-inspector-path">${escapeHtml(item.path)}</div>
      <div style="font-size:12.5px;color:var(--bp-muted)">体积：<strong>${formatBytes(item.size)}</strong> · 修改时间：${fmtDate(item.mtimeMs)}</div>
      ${aiHtml}
    `,
    buttons
  );

  if (item.previewable) {
    try {
      const url = await bridge.blobUrl(`media-preview?path=${encodeURIComponent(item.path)}`);
      activeBlobUrl = url;
      const stage = $('mPreviewStage');
      if (!stage) return;
      if (item.category === 'image') {
        stage.innerHTML = `<img src="${url}" alt="${escapeHtml(item.name)}">`;
      } else if (item.category === 'video') {
        stage.innerHTML = `<video src="${url}" controls preload="metadata"></video>`;
      } else if (item.category === 'audio') {
        stage.innerHTML = `<audio src="${url}" controls></audio>`;
      }
    } catch (e) {
      const stage = $('mPreviewStage');
      if (stage) stage.innerHTML = `<span style="color:var(--bp-muted)">预览加载失败：${escapeHtml(e.message || e)}</span>`;
    }
  }
}

// ─── TAB 2 & TAB 3: Tiers & Admin Review ─────────────────────────
async function loadTiersList() {
  try {
    const qs = new URLSearchParams({
      tier: state.tiersFilter,
      scope: state.activeScope,
      q: $('tiersSearch').value.trim(),
      hideProtected: $('tiersHideProtected').checked ? '1' : '0',
    });
    const res = await bridge.json(`review?${qs.toString()}`);
    state.tiersItems = res.items || [];
    renderActionCards($('tiersList'), state.tiersItems, false);
  } catch (e) {
    bridge.toast(e.message || '加载分类清单失败', { error: true });
  }
}

async function loadReviewList() {
  if (!state.user?.isAdmin) return;
  try {
    const qs = new URLSearchParams({
      tier: 'review',
      scope: state.activeScope,
      q: $('reviewSearch').value.trim(),
      hideProtected: '1',
    });
    const res = await bridge.json(`review?${qs.toString()}`);
    state.reviewItems = res.items || [];
    setBadge('badgeReview', state.reviewItems.length);
    renderActionCards($('reviewList'), state.reviewItems, true);
  } catch (e) {
    bridge.toast(e.message || '加载待确认清单失败', { error: true });
  }
}

function renderActionCards(container, items, isReviewTab) {
  if (!items || items.length === 0) {
    container.innerHTML = `<div class="sc-list-empty">${state.snapshot ? '当前筛选条件下没有命中项目 🎉' : '请先点击右上角「开始扫描」生成空间分析'}</div>`;
    return;
  }

  container.innerHTML = items
    .map((it) => {
      const checkable = canCheckItem(it);
      const checked = state.checked.has(it.path);
      const aiHtml = it.ai
        ? `<div class="sc-ai-box"><strong>AI 诊断：</strong>${escapeHtml(it.ai.summary)} · ${escapeHtml(it.ai.reason)}<br>风险：${escapeHtml(it.ai.risk)}</div>`
        : '';
      return `
        <div class="sc-item-card" data-path="${escapeHtml(it.path)}">
          <div class="sc-item-left">
            <input type="checkbox" class="sc-card-cb" ${checked ? 'checked' : ''} ${checkable ? '' : 'disabled'}>
            <div class="sc-item-body">
              <div class="sc-item-title">
                <span>${it.isDir ? '📁' : '📄'} ${escapeHtml(it.name)}</span>
                ${tierBadgeHtml(it)}
                <span class="sc-role-pill">${escapeHtml(it.scopeName || it.scopeId)}</span>
              </div>
              <div class="sc-item-path">${escapeHtml(it.path)}</div>
              <div class="sc-item-reason">${escapeHtml(it.reason)}</div>
              ${aiHtml}
            </div>
          </div>
          <div class="sc-item-right">
            <div class="sc-item-size">${formatBytes(it.size)}</div>
            <div class="sc-item-btns">
              ${it.isDir ? '<button class="sc-btn sc-btn-ghost sc-btn-sm" data-act="lens">空间穿透</button>' : ''}
              ${state.user?.isAdmin ? `<button class="sc-btn sc-btn-ghost sc-btn-sm" data-act="open">📂 打开位置</button>` : ''}
              ${state.user?.isAdmin ? `<button class="sc-btn sc-btn-ai sc-btn-sm" data-act="ai">${it.ai ? '✨ 重判' : '✨ AI 研判'}</button>` : ''}
              <button class="sc-btn sc-btn-ghost sc-btn-sm" data-act="lock">${it.protection?.locked ? '🔓 管理保护' : '🔒 保护'}</button>
              ${checkable && isReviewTab ? '<button class="sc-btn sc-btn-primary sc-btn-sm" data-act="clean-one">移入隔离区</button>' : ''}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.sc-item-card').forEach((card, idx) => {
    const item = items[idx];
    card.querySelector('.sc-card-cb')?.addEventListener('change', (e) => {
      toggleCheck(item, e.target.checked);
    });
    card.querySelector('[data-act="lens"]')?.addEventListener('click', () => {
      state.currentPath = item.path;
      switchTab('lens');
    });
    card.querySelector('[data-act="open"]')?.addEventListener('click', () => {
      openInExplorer(item.path, !item.isDir);
    });
    card.querySelector('[data-act="ai"]')?.addEventListener('click', (e) => {
      triggerAiAnalyze(item, e.currentTarget);
    });
    card.querySelector('[data-act="lock"]')?.addEventListener('click', () => {
      handleLockClick(item);
    });
    card.querySelector('[data-act="clean-one"]')?.addEventListener('click', () => {
      state.checked.set(item.path, item);
      updateSelectionDock();
      openCleanModal();
    });
  });
}

function selectAllVisibleSafe() {
  let count = 0;
  for (const it of state.tiersItems) {
    if (it.tier === 'safe' && canCheckItem(it)) {
      state.checked.set(it.path, it);
      count++;
    }
  }
  updateSelectionDock();
  rerenderActiveView();
  bridge.toast(count > 0 ? `已勾选 ${count} 项安全可清理内容` : '当前列表没有可勾选的「安全可清理」项');
}

// ─── TAB 4: Protections ──────────────────────────────────────────
async function loadProtections() {
  try {
    const res = await bridge.json('protections');
    state.protections = res.items || [];
    setBadge('badgeProt', state.protections.length);
    renderProtectionsList();
  } catch (e) {
    bridge.toast(e.message || '加载保护列表失败', { error: true });
  }
}

function renderProtectionsList() {
  const wrap = $('protectionsList');
  if (!state.protections.length) {
    wrap.innerHTML = '<div class="sc-list-empty">暂未设置保护文件夹。在「空间穿透」或列表中点击 🔒 即可添加永久或定时保护。</div>';
    return;
  }

  wrap.innerHTML = state.protections
    .map((r) => {
      const canUnlock = state.user?.isAdmin || (r.scope === 'member' && r.ownerId === state.user?.userId);
      return `
        <div class="sc-item-card">
          <div class="sc-item-left">
            <div class="sc-item-body">
              <div class="sc-item-title">
                <span>🔒 ${escapeHtml(r.name || r.path)}</span>
                <span class="sc-tier-badge prot">${r.scope === 'admin' ? '管理员锁' : `成员锁 (${escapeHtml(r.ownerName)})`}</span>
                <span class="sc-role-pill">${r.permanent ? '永久保护' : daysLeftText(r.expireAt)}</span>
              </div>
              <div class="sc-item-path">${escapeHtml(r.path)}</div>
              <div class="sc-item-reason">${r.reason ? `备注：${escapeHtml(r.reason)}` : '未填写备注'}${!r.permanent && r.expireAt ? ` · 到期时间：${fmtDate(r.expireAt)}` : ''}</div>
            </div>
          </div>
          <div class="sc-item-right">
            <div class="sc-item-btns">
              ${state.user?.isAdmin ? `<button class="sc-btn sc-btn-ghost sc-btn-sm" data-open-prot="${escapeHtml(r.path)}">📂 打开位置</button>` : ''}
              ${canUnlock ? `<button class="sc-btn sc-btn-danger sc-btn-sm" data-unlock="${escapeHtml(r.id)}">解除保护</button>` : '<span class="sc-role-pill">仅管理员可解</span>'}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  wrap.querySelectorAll('[data-open-prot]').forEach((btn) => {
    btn.onclick = () => openInExplorer(btn.dataset.openProt, false);
  });
  wrap.querySelectorAll('[data-unlock]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        await bridge.json('unprotect', { id: btn.dataset.unlock });
        bridge.toast('已解除保护');
        await loadState(false);
        await loadProtections();
      } catch (e) {
        bridge.toast(e.message || '解除失败', { error: true });
      }
    };
  });
}

// ─── TAB 5: Quarantine ───────────────────────────────────────────
async function loadQuarantine() {
  try {
    const data = await bridge.json('quarantine');
    state.quarantineData = data;
    setBadge('badgeQuarantine', (data.items || []).length);
    const dirNote = state.user?.isAdmin ? `当前目录：${data.quarantineDir} · ` : '';
    $('quarantineInfoText').textContent = `${dirNote}默认保留 ${data.retentionDays} 天 · 暂存总计 ${formatBytes(data.totalBytes || 0)}`;
    $('btnPurgeAll').disabled = !(data.items || []).length;
    renderQuarantineList(data.items || []);
  } catch (e) {
    bridge.toast(e.message || '加载隔离区失败', { error: true });
  }
}

function renderQuarantineList(items) {
  const wrap = $('quarantineList');
  if (!items.length) {
    wrap.innerHTML = '<div class="sc-list-empty">隔离区为空 ✨</div>';
    return;
  }

  wrap.innerHTML = items
    .map(
      (it) => `
      <div class="sc-item-card">
        <div class="sc-item-left">
          <div class="sc-item-body">
            <div class="sc-item-title">
              <span>${it.isDir ? '📁' : '📄'} ${escapeHtml(it.name)}</span>
              <span class="sc-role-pill">${daysLeftText(it.expireAt)}</span>
              ${state.user?.isAdmin && !it.ownerIsAdmin ? `<span class="sc-tier-badge keep">成员：${escapeHtml(it.ownerName)}</span>` : ''}
            </div>
            <div class="sc-item-path">原路径：${escapeHtml(it.originalPath)}</div>
            <div class="sc-item-reason">移入时间：${fmtDate(it.movedAt)}${it.reason ? ` · ${escapeHtml(it.reason)}` : ''}</div>
          </div>
        </div>
        <div class="sc-item-right">
          <div class="sc-item-size">${formatBytes(it.size)}</div>
          <div class="sc-item-btns">
            ${state.user?.isAdmin && it.payloadPath ? `<button class="sc-btn sc-btn-ghost sc-btn-sm" data-open-q="${escapeHtml(it.payloadPath)}" data-qdir="${it.isDir ? '1' : '0'}">📂 查看文件</button>` : ''}
            <button class="sc-btn sc-btn-ghost sc-btn-sm" data-restore="${escapeHtml(it.id)}">↩ 一键还原</button>
            <button class="sc-btn sc-btn-danger sc-btn-sm" data-purge="${escapeHtml(it.id)}">彻底删除</button>
          </div>
        </div>
      </div>
    `
    )
    .join('');

  wrap.querySelectorAll('[data-open-q]').forEach((btn) => {
    btn.onclick = () => openInExplorer(btn.dataset.openQ, btn.dataset.qdir !== '1');
  });
  wrap.querySelectorAll('[data-restore]').forEach((btn) => {
    btn.onclick = () => restoreQuarantineItem(btn.dataset.restore, 'ask');
  });
  wrap.querySelectorAll('[data-purge]').forEach((btn) => {
    btn.onclick = () => openPurgeConfirm([btn.dataset.purge], false);
  });
}

async function restoreQuarantineItem(id, conflict) {
  try {
    const res = await bridge.json('quarantine/restore', { id, conflict });
    if (res.conflict) {
      openModal(
        '还原路径冲突',
        `<div class="sc-warn-box">原位置已存在同名文件或目录：<br><code>${escapeHtml(res.originalPath)}</code></div>
         <p>请选择还原方式：</p>`,
        [
          { label: '取消', cls: 'sc-btn-ghost', onClick: closeModal },
          {
            label: '自动重命名还原',
            cls: 'sc-btn-primary',
            onClick: async () => {
              closeModal();
              await restoreQuarantineItem(id, 'rename');
            },
          },
          {
            label: '覆盖现有文件',
            cls: 'sc-btn-danger',
            onClick: async () => {
              closeModal();
              await restoreQuarantineItem(id, 'overwrite');
            },
          },
        ]
      );
      return;
    }
    bridge.toast(`已还原至：${res.restoredPath}`);
    await loadState(false);
    await loadQuarantine();
  } catch (e) {
    bridge.toast(e.message || '还原失败', { error: true });
  }
}

function openPurgeConfirm(ids, all) {
  openModal(
    all ? '彻底清空隔离区' : '彻底删除隔离项',
    `<div class="sc-danger-box">⚠️ 彻底删除后文件将从磁盘物理擦除，<strong>无法再还原</strong>。确认继续吗？</div>`,
    [
      { label: '取消', cls: 'sc-btn-ghost', onClick: closeModal },
      {
        label: '确认彻底删除',
        cls: 'sc-btn-danger',
        onClick: async () => {
          closeModal();
          try {
            const res = await bridge.json('quarantine/purge', { ids: ids || [], all: Boolean(all) });
            bridge.toast(`已彻底删除 ${res.deletedCount} 项，释放 ${formatBytes(res.freedBytes)}`);
            await loadState(false);
            await loadQuarantine();
          } catch (e) {
            bridge.toast(e.message || '清空失败', { error: true });
          }
        },
      },
    ]
  );
}

// ─── Selection, Protection & AI Actions ──────────────────────────
function toggleCheck(item, checked) {
  if (checked && canCheckItem(item)) state.checked.set(item.path, item);
  else state.checked.delete(item.path);
  updateSelectionDock();
  rerenderActiveView();
}

function updateSelectionDock() {
  const dock = $('selectionDock');
  const count = state.checked.size;
  updateBatchAiButtons();
  if (count === 0) {
    dock.hidden = true;
    return;
  }
  dock.hidden = false;
  const byDrive = {};
  let total = 0;
  for (const it of state.checked.values()) {
    const sz = Number(it.size || 0);
    total += sz;
    const d = driveOf(it.path);
    byDrive[d] = (byDrive[d] || 0) + sz;
  }
  $('dockCount').textContent = `已选 ${count} 项（共 ${formatBytes(total)}）`;
  $('dockDrives').textContent =
    '预计释放：' +
    Object.entries(byDrive)
      .map(([d, b]) => `${d} ${formatBytes(b)}`)
      .join(' · ');
}

function handleLockClick(item) {
  if (item.protection?.locked && !item.protection.inherited) {
    const canUnlock =
      state.user?.isAdmin || (item.protection.scope === 'member' && item.protection.ownerId === state.user?.userId);
    if (canUnlock) {
      openModal(
        '管理保护锁',
        `<div class="sc-field"><label>目标路径</label><code>${escapeHtml(item.path)}</code></div>
         <div class="sc-warn-box">当前状态：${item.protection.permanent ? '永久保护' : daysLeftText(item.protection.expireAt)}<br>备注：${escapeHtml(item.protection.reason || '无')}</div>`,
        [
          { label: '关闭', cls: 'sc-btn-ghost', onClick: closeModal },
          {
            label: '修改期限/备注',
            cls: 'sc-btn-primary',
            onClick: () => {
              closeModal();
              openProtectModal(item);
            },
          },
          {
            label: '解除保护',
            cls: 'sc-btn-danger',
            onClick: async () => {
              closeModal();
              try {
                await bridge.json('unprotect', { id: item.protection.id });
                bridge.toast('已解除保护');
                await loadState(true);
              } catch (e) {
                bridge.toast(e.message || '解除失败', { error: true });
              }
            },
          },
        ]
      );
      return;
    }
  }
  openProtectModal(item);
}

function openProtectModal(item) {
  const defaultDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  openModal(
    '设置文件夹保护锁',
    `
      <div class="sc-field">
        <label>保护路径</label>
        <div class="sc-input-row">
          <input class="sc-input" id="mProtPath" value="${escapeHtml(item.path || '')}" placeholder="点右侧浏览选择，或手动输入完整路径">
          <button class="sc-btn sc-btn-ghost sc-btn-sm" type="button" id="btnPickProtPath">📁 浏览选择</button>
        </div>
      </div>
      <div class="sc-field">
        <label>保护时长</label>
        <select class="sc-input" id="mProtMode">
          <option value="7">临时保护 7 天（到期自动解除）</option>
          <option value="30">临时保护 30 天（到期自动解除）</option>
          <option value="custom">指定到期日期...</option>
          <option value="permanent">永久保护（直到手动解除）</option>
        </select>
      </div>
      <div class="sc-field" id="mProtDateWrap" hidden>
        <label>到期日期</label>
        <input class="sc-input" id="mProtDate" type="date" value="${defaultDate}">
      </div>
      <div class="sc-field">
        <label>保护备注（可选）</label>
        <input class="sc-input" id="mProtReason" value="${escapeHtml(item.protection?.reason || '')}" placeholder="例如：客户方案待交付，暂时不要清理">
      </div>
    `,
    [
      { label: '取消', cls: 'sc-btn-ghost', onClick: closeModal },
      {
        label: '保存保护',
        cls: 'sc-btn-primary',
        onClick: async () => {
          const p = $('mProtPath').value.trim();
          const mode = $('mProtMode').value;
          const reason = $('mProtReason').value.trim();
          const payload = { path: p, reason, permanent: mode === 'permanent' };
          if (mode === '7' || mode === '30') payload.days = Number(mode);
          else if (mode === 'custom') {
            const dt = new Date($('mProtDate').value + 'T23:59:59').getTime();
            payload.expireAt = dt;
          }
          try {
            await bridge.json('protect', payload);
            state.checked.delete(p);
            updateSelectionDock();
            closeModal();
            bridge.toast('已设置保护锁');
            await loadState(true);
          } catch (e) {
            bridge.toast(e.message || '设置保护失败', { error: true });
          }
        },
      },
    ]
  );

  $('mProtMode').onchange = () => {
    $('mProtDateWrap').hidden = $('mProtMode').value !== 'custom';
  };
  $('btnPickProtPath').onclick = () => {
    openFolderPicker({
      title: '选择要保护的文件夹',
      initialPath: $('mProtPath').value.trim() || state.currentPath || '',
      allowCreate: false,
      onPick: (picked) => {
        $('mProtPath').value = picked;
      },
    });
  };
}

async function openInExplorer(targetPath, reveal = false) {
  if (!state.user?.isAdmin || !targetPath) return;
  try {
    const res = await bridge.json('open-folder', { path: targetPath, reveal: Boolean(reveal) });
    bridge.toast(res.revealed ? '已在电脑资源管理器中定位该文件' : '已在电脑资源管理器中打开文件夹');
  } catch (e) {
    bridge.toast(e.message || '打开文件夹失败', { error: true });
  }
}

async function copyPathText(targetPath) {
  if (!targetPath) return;
  try {
    await navigator.clipboard.writeText(targetPath);
    bridge.toast('已复制路径到剪贴板');
  } catch {
    bridge.toast(targetPath);
  }
}

async function triggerAiAnalyze(item, btnEl) {
  if (!state.user?.isAdmin) return;
  const oldText = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = '⏳ 研判中';
  try {
    const res = await bridge.json('ai-analyze', { path: item.path, force: Boolean(item.ai) });
    item.ai = res.ai;
    bridge.toast(res.ai?.cached ? `已加载缓存研判：${aiVerdictLabel(res.ai.verdict)}` : `AI 研判完成：${aiVerdictLabel(res.ai?.verdict)}`);
    if (state.activeTab === 'lens') renderLensContent();
    else if (state.activeTab === 'media') renderMediaContent();
    else renderInspector();
    if (state.activeTab === 'review') renderActionCards($('reviewList'), state.reviewItems, true);
    if (state.activeTab === 'tiers') renderActionCards($('tiersList'), state.tiersItems, false);
  } catch (e) {
    bridge.toast(e.message || 'AI 研判失败', { error: true });
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = oldText;
  }
}

function handleDockBatchAiClick() {
  if (state.batchAiRunning) {
    state.batchAiStop = true;
    return;
  }
  const targets = [...state.checked.values()].slice(0, 12);
  if (!targets.length) return;
  runBatchAiAnalyze(targets);
}

async function runBatchAiAnalyze(targets) {
  if (!state.user?.isAdmin || state.batchAiRunning) return;
  state.batchAiRunning = true;
  state.batchAiStop = false;
  updateBatchAiButtons();

  let ok = 0;
  let fail = 0;
  const total = targets.length;
  bridge.toast(`开始研判已勾选的 ${total} 项...`);

  for (let i = 0; i < targets.length; i++) {
    if (state.batchAiStop) {
      bridge.toast(`已停止研判（已完成 ${ok}/${total} 项）`);
      break;
    }
    const item = targets[i];
    $('btnDockBatchAi').textContent = `⏹ 研判中 ${i + 1}/${total}`;
    try {
      const res = await bridge.json('ai-analyze', { path: item.path, force: false });
      item.ai = res.ai;
      const match = (state.currentNode?.children || []).find((c) => c.path === item.path);
      if (match) match.ai = res.ai;
      ok++;
      if (state.activeTab === 'lens') renderLensContent();
      else rerenderActiveView();
    } catch (e) {
      fail++;
      if (String(e.message || '').includes('上限') || String(e.message || '').includes('额度') || String(e.message || '').includes('API Key')) {
        bridge.toast(e.message, { error: true });
        break;
      }
    }
  }

  state.batchAiRunning = false;
  state.batchAiStop = false;
  updateBatchAiButtons();
  if (ok > 0 || fail > 0) {
    bridge.toast(`已选研判完成：成功 ${ok} 项${fail ? `，失败 ${fail} 项` : ''}`);
  }
}

// ─── Clean Confirmation & Settings Modals ────────────────────────
function openCleanModal() {
  const list = [...state.checked.values()];
  if (!list.length) return;
  const totalBytes = list.reduce((s, x) => s + (x.size || 0), 0);
  const memberLockedItems = list.filter((x) => x.protection?.memberLocked);
  const qDays = state.quarantineSummary?.retentionDays || 7;
  const qDir = state.user?.isAdmin ? `（目录：${state.quarantineSummary?.quarantineDir || ''}）` : '';

  const rowsHtml = list
    .map(
      (it) =>
        `<div class="sc-confirm-row"><span title="${escapeHtml(it.path)}">${escapeHtml(it.path)}</span><strong>${formatBytes(it.size)}</strong></div>`
    )
    .join('');

  const memberWarn = memberLockedItems.length
    ? `<div class="sc-warn-box">⚠️ 有 <strong>${memberLockedItems.length}</strong> 项被注册成员设置了保护备注（如：${escapeHtml(memberLockedItems[0].protection.memberNote)}）。继续清理将覆盖成员保护并移入隔离区。</div>`
    : '';

  openModal(
    `确认清理 ${list.length} 项（${formatBytes(totalBytes)}）`,
    `
      <div>默认先移入<strong>统一隔离区</strong>${escapeHtml(qDir)}，保留 <strong>${qDays} 天</strong>，随时可原路一键还原。</div>
      ${memberWarn}
      <div class="sc-confirm-list">${rowsHtml}</div>
      <label class="sc-check-inline">
        <input type="checkbox" id="mCleanPermanent">
        <span>跳过隔离区，<strong>直接永久删除</strong>（不可恢复，适合已知超大缓存或 node_modules）</span>
      </label>
    `,
    [
      { label: '取消', cls: 'sc-btn-ghost', onClick: closeModal },
      {
        label: '开始清理',
        cls: 'sc-btn-primary',
        onClick: async () => {
          const permanent = $('mCleanPermanent').checked;
          const reasons = {};
          for (const it of list) reasons[it.path] = it.reason || '';
          closeModal();
          try {
            const res = await bridge.json('clean', {
              paths: list.map((x) => x.path),
              permanent,
              overrideMemberLock: memberLockedItems.length > 0,
              reasons,
            });
            if (res.task) startTaskPolling(res.task);
          } catch (e) {
            bridge.toast(e.message || '发起清理失败', { error: true });
          }
        },
      },
    ]
  );
}

function showCleanFailureModal(failed) {
  const rows = failed
    .map((f) => `<div class="sc-confirm-row"><span>${escapeHtml(f.path)}</span><span style="color:var(--sc-danger)">${escapeHtml(f.error)}</span></div>`)
    .join('');
  openModal(
    `部分项目已跳过（${failed.length} 项）`,
    `<div class="sc-warn-box">以下项目因文件正被占用、权限不足或受保护而被安全跳过，其余项目均已完成处理：</div>
     <div class="sc-confirm-list">${rows}</div>`,
    [{ label: '知道了', cls: 'sc-btn-primary', onClick: closeModal }]
  );
}

function normalizeBridgeOptions(raw) {
  const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.options) ? raw.options : [];
  return arr
    .map((o) => {
      if (typeof o === 'string') return { value: o, label: o };
      const value = String(o?.value ?? o?.id ?? '').trim();
      const label = String(o?.label ?? o?.name ?? value).trim();
      const group = String(o?.group ?? o?.provider ?? '').trim();
      return value ? { value, label: group && !label.includes(group) ? `${label} (${group})` : label } : null;
    })
    .filter(Boolean);
}

async function openSettingsModal() {
  if (!state.user?.isAdmin || !state.config) return;
  const c = state.config;
  let draftExtras = Array.isArray(c.extraDirs) ? [...c.extraDirs] : [];

  // Fetch live models (custom model-hub/providers + builtin Claude) & efforts from plugin backend
  let customModels = [];
  let builtinModels = [];
  let effortOpts = [
    { value: 'low', label: '低 (low)' },
    { value: 'medium', label: '中等 (medium · 推荐默认)' },
    { value: 'high', label: '高 (high)' },
    { value: 'xhigh', label: '超高 (xhigh)' },
    { value: 'max', label: '最高 (max)' },
  ];
  try {
    const mData = await bridge.json('models');
    customModels = Array.isArray(mData?.custom) ? mData.custom : [];
    builtinModels = Array.isArray(mData?.builtin) ? mData.builtin : [];
    if (Array.isArray(mData?.efforts) && mData.efforts.length) effortOpts = mData.efforts;
  } catch {
    try {
      const rawM = await bridge.options('aiModel');
      builtinModels = normalizeBridgeOptions(rawM);
    } catch {}
  }

  const curProvider = String(c.aiProvider || 'bridge');
  const curModel = String(c.aiModel || 'claude-haiku-5-5');
  const curEffort = String(c.aiEffort || 'medium');
  const hasCurModel = !curModel || builtinModels.some((m) => m.value === curModel);

  const modelParts = [
    `<option value="" ${!curModel ? 'selected' : ''}>跟随 Bridge 默认模型</option>`,
    ...(!hasCurModel ? [`<option value="${escapeHtml(curModel)}" selected>${escapeHtml(curModel)}</option>`] : []),
    ...builtinModels.map(
      (m) => `<option value="${escapeHtml(m.value)}" ${m.value === curModel ? 'selected' : ''}>${escapeHtml(m.label)}</option>`
    ),
  ];
  const modelOptionsHtml = modelParts.join('');

  const effortOptionsHtml = effortOpts
    .map(
      (e) =>
        `<option value="${escapeHtml(e.value)}" ${e.value === curEffort ? 'selected' : ''}>${escapeHtml(e.label)}</option>`
    )
    .join('');

  openModal(
    '维护中心设置（热生效）',
    `
      <div class="sc-field">
        <label>统一隔离区根目录</label>
        <div class="sc-input-row">
          <input class="sc-input" id="cfgQDir" value="${escapeHtml(c.quarantineDir || '')}" placeholder="留空自动选择可用数据盘">
          <button class="sc-btn sc-btn-ghost sc-btn-sm" type="button" id="btnPickQDir">📁 浏览选择</button>
        </div>
        <span class="hint">可点「浏览选择」挑任意盘符目录或在里面新建文件夹；跨盘清理会自动校验搬迁并立刻释放 C 盘。</span>
      </div>
      <div class="sc-field">
        <label>服务备份根目录（自动加系统硬锁）</label>
        <div class="sc-input-row">
          <input class="sc-input" id="cfgBDir" value="${escapeHtml(c.backupDir || state.backupOverview?.backupDir || '')}" placeholder="留空默认跟随隔离区同盘">
          <button class="sc-btn sc-btn-ghost sc-btn-sm" type="button" id="btnPickBDir">📁 浏览选择</button>
        </div>
        <span class="hint">Bridge 核心配置备份与离线一键还原包的存放目录，不可与系统目录或隔离区重叠。</span>
      </div>
      <div class="sc-field">
        <label>隔离区默认保留天数（1–90）</label>
        <input class="sc-input" id="cfgQDays" type="number" min="1" max="90" value="${c.quarantineDays}">
      </div>
      <div class="sc-field">
        <label class="sc-check-inline"><input type="checkbox" id="cfgDevCaches" ${c.includeDevCaches ? 'checked' : ''}> 默认扫描 C 盘 AI 与开发者缓存（.gemini / .claude / Playwright / npm / pip / %TEMP%）</label>
      </div>
      <div class="sc-field">
        <label class="sc-check-inline"><input type="checkbox" id="cfgMembers" ${c.members ? 'checked' : ''}> 允许注册成员使用（仅可查看和清理自己的沙箱目录）</label>
      </div>
      <div class="sc-field">
        <label>自定义扩展扫描目录</label>
        <div class="sc-dir-chips" id="cfgExtraChips"></div>
        <div class="sc-input-row">
          <input class="sc-input" id="cfgExtraInput" placeholder="手动输入路径按添加，或直接点右侧浏览选择">
          <button class="sc-btn sc-btn-ghost sc-btn-sm" type="button" id="btnAddExtraManual">添加</button>
          <button class="sc-btn sc-btn-primary sc-btn-sm" type="button" id="btnPickExtraDir">📁 浏览添加</button>
        </div>
      </div>
      <div class="sc-field">
        <label>AI 研判通道</label>
        <select class="sc-input" id="cfgAiProvider">
          <option value="bridge" ${curProvider !== 'openai' ? 'selected' : ''}>Bridge 内置 Claude（零配置 · 走服务器号池）</option>
          <option value="openai" ${curProvider === 'openai' ? 'selected' : ''}>自定义 OpenAI 兼容接口（直连 DeepSeek / 硅基流动等）</option>
        </select>
      </div>
      <div id="cfgBridgeAiWrap" ${curProvider === 'openai' ? 'hidden' : ''}>
        <div style="display:grid;grid-template-columns:1.5fr 1fr;gap:8px;">
          <div class="sc-field">
            <label>内置 Claude 模型</label>
            <select class="sc-input" id="cfgAiModel">${modelOptionsHtml}</select>
          </div>
          <div class="sc-field">
            <label>思考强度（默认中等）</label>
            <select class="sc-input" id="cfgAiEffort">${effortOptionsHtml}</select>
          </div>
        </div>
        <span class="hint">Bridge 插件沙箱仅原生支持 Claude 内置模型（推荐 Haiku 5.5 快速省额）；要用 DeepSeek 请切上方「自定义 OpenAI 兼容接口」。</span>
      </div>
      <div id="cfgOpenAiWrap" ${curProvider === 'openai' ? '' : 'hidden'} style="display:flex;flex-direction:column;gap:8px;">
        <div class="sc-field">
          <label>接口 Base URL</label>
          <input class="sc-input" id="cfgOpenAiUrl" value="${escapeHtml(c.openaiBaseUrl || 'https://api.deepseek.com/v1')}" placeholder="https://api.deepseek.com/v1">
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div class="sc-field">
            <label>API Key${c.openaiHasKey ? '（已配置，留打码不改）' : ''}</label>
            <input class="sc-input" id="cfgOpenAiKey" type="password" value="${c.openaiHasKey ? '••••••••' : ''}" placeholder="sk-...">
          </div>
          <div class="sc-field">
            <label>模型名</label>
            <input class="sc-input" id="cfgOpenAiModel" value="${escapeHtml(c.openaiModel || 'deepseek-chat')}" placeholder="deepseek-chat">
          </div>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;">
        <div class="sc-field">
          <label>闲置天数阈值</label>
          <input class="sc-input" id="cfgStale" type="number" min="3" max="365" value="${c.staleDays}">
        </div>
        <div class="sc-field">
          <label>大体积阈值(MB)</label>
          <input class="sc-input" id="cfgSizeMB" type="number" min="10" max="10240" value="${c.reviewSizeMB}">
        </div>
        <div class="sc-field">
          <label>AI 研判日上限</label>
          <input class="sc-input" id="cfgAiLimit" type="number" min="0" max="500" value="${c.aiDailyLimit}">
        </div>
      </div>
    `,
    [
      { label: '取消', cls: 'sc-btn-ghost', onClick: closeModal },
      {
        label: '保存设置',
        cls: 'sc-btn-primary',
        onClick: async () => {
          const pending = $('cfgExtraInput').value.trim();
          if (pending && !draftExtras.some((x) => x.toLowerCase() === pending.toLowerCase())) {
            draftExtras.push(pending);
          }
          try {
            await bridge.json('config', {
              quarantineDir: $('cfgQDir').value.trim(),
              backupDir: $('cfgBDir').value.trim(),
              quarantineDays: Number($('cfgQDays').value),
              includeDevCaches: $('cfgDevCaches').checked,
              members: $('cfgMembers').checked,
              extraDirs: draftExtras,
              aiProvider: $('cfgAiProvider').value,
              aiModel: $('cfgAiModel').value,
              aiEffort: $('cfgAiEffort').value || 'medium',
              openaiBaseUrl: $('cfgOpenAiUrl').value.trim(),
              openaiApiKey: $('cfgOpenAiKey').value.trim(),
              openaiModel: $('cfgOpenAiModel').value.trim(),
              staleDays: Number($('cfgStale').value),
              reviewSizeMB: Number($('cfgSizeMB').value),
              aiDailyLimit: Number($('cfgAiLimit').value),
            });
            closeModal();
            bridge.toast('设置已保存并热生效');
            await loadState(true);
          } catch (e) {
            bridge.toast(e.message || '保存设置失败', { error: true });
          }
        },
      },
    ]
  );

  $('cfgAiProvider').onchange = () => {
    const isOpenAi = $('cfgAiProvider').value === 'openai';
    $('cfgBridgeAiWrap').hidden = isOpenAi;
    $('cfgOpenAiWrap').hidden = !isOpenAi;
  };

  function renderExtraChips() {
    const wrap = $('cfgExtraChips');
    if (!draftExtras.length) {
      wrap.innerHTML = '<div class="sc-dir-empty">暂未添加自定义目录，点下方「📁 浏览添加」选择文件夹</div>';
      return;
    }
    wrap.innerHTML = draftExtras
      .map(
        (d, i) => `
        <div class="sc-dir-chip">
          <code title="${escapeHtml(d)}">📁 ${escapeHtml(d)}</code>
          <button class="sc-mini-btn" type="button" data-rm-extra="${i}" title="移除">✕</button>
        </div>`
      )
      .join('');
    wrap.querySelectorAll('[data-rm-extra]').forEach((btn) => {
      btn.onclick = () => {
        draftExtras.splice(Number(btn.dataset.rmExtra), 1);
        renderExtraChips();
      };
    });
  }

  function addExtraPath(p) {
    const clean = String(p || '').trim();
    if (!clean) return;
    if (draftExtras.some((x) => x.toLowerCase() === clean.toLowerCase())) {
      bridge.toast('该目录已在列表中');
      return;
    }
    draftExtras.push(clean);
    renderExtraChips();
  }

  renderExtraChips();

  $('btnPickQDir').onclick = () => {
    openFolderPicker({
      title: '选择统一隔离区目录（可新建文件夹）',
      initialPath: $('cfgQDir').value.trim(),
      allowCreate: true,
      onPick: (picked) => {
        $('cfgQDir').value = picked;
      },
    });
  };

  $('btnPickBDir').onclick = () => {
    openFolderPicker({
      title: '选择服务备份根目录（可新建文件夹）',
      initialPath: $('cfgBDir').value.trim(),
      allowCreate: true,
      onPick: (picked) => {
        $('cfgBDir').value = picked;
      },
    });
  };

  $('btnAddExtraManual').onclick = () => {
    const val = $('cfgExtraInput').value.trim();
    if (!val) return;
    addExtraPath(val);
    $('cfgExtraInput').value = '';
  };

  $('btnPickExtraDir').onclick = () => {
    openFolderPicker({
      title: '选择要加入扫描的目录',
      initialPath: draftExtras[draftExtras.length - 1] || '',
      allowCreate: false,
      onPick: (picked) => addExtraPath(picked),
    });
  };
}

// ─── Visual Server Folder Picker ─────────────────────────────────
const pickerState = {
  current: '',
  parent: '',
  selected: '',
  allowCreate: false,
  onPick: null,
};

function openFolderPicker({ title = '选择文件夹', initialPath = '', allowCreate = false, onPick }) {
  pickerState.allowCreate = Boolean(allowCreate && state.user?.isAdmin);
  pickerState.onPick = onPick;
  pickerState.selected = '';

  $('pickerTitle').textContent = title;
  $('pickerNewFolder').hidden = !pickerState.allowCreate;
  $('pickerNewRow').hidden = true;
  $('pickerBackdrop').hidden = false;

  $('pickerClose').onclick = closeFolderPicker;
  $('pickerCancel').onclick = closeFolderPicker;
  $('pickerBackdrop').onclick = (e) => {
    if (e.target === $('pickerBackdrop')) closeFolderPicker();
  };
  $('pickerUp').onclick = () => browseFolder(pickerState.parent);

  $('pickerNewFolder').onclick = () => {
    if (!pickerState.current) {
      bridge.toast('请先双击进入一个盘符或目录，再新建文件夹', { error: true });
      return;
    }
    $('pickerNewRow').hidden = false;
    $('pickerNewName').value = '';
    $('pickerNewName').focus();
  };
  $('pickerCreateCancel').onclick = () => {
    $('pickerNewRow').hidden = true;
  };
  $('pickerCreateConfirm').onclick = async () => {
    const name = $('pickerNewName').value.trim();
    if (!name) return;
    try {
      const created = await bridge.json('fs-mkdir', { parent: pickerState.current, name });
      $('pickerNewRow').hidden = true;
      bridge.toast(`已创建文件夹：${created.name}`);
      await browseFolder(created.path);
    } catch (e) {
      bridge.toast(e.message || '创建失败', { error: true });
    }
  };
  $('pickerNewName').onkeydown = (e) => {
    if (e.key === 'Enter') $('pickerCreateConfirm').click();
    if (e.key === 'Escape') $('pickerCreateCancel').click();
  };

  $('pickerConfirm').onclick = () => {
    const chosen = pickerState.selected || pickerState.current;
    if (!chosen) return;
    const cb = pickerState.onPick;
    closeFolderPicker();
    if (cb) cb(chosen);
  };

  browseFolder(initialPath);
}

function closeFolderPicker() {
  $('pickerBackdrop').hidden = true;
}

async function browseFolder(targetPath) {
  const listEl = $('pickerList');
  listEl.innerHTML = '<div class="sc-list-empty">正在读取目录...</div>';
  try {
    const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
    const data = await bridge.json(`fs-browse${qs}`);
    pickerState.current = data.current || '';
    pickerState.parent = data.parent || '';
    pickerState.selected = '';

    // Drives & Shortcuts bar
    const scWrap = $('pickerShortcuts');
    const pills = [
      ...(data.drives || []).map((d) => `<button class="sc-picker-pill is-drive" type="button" data-go="${escapeHtml(d.path)}">💾 ${escapeHtml(d.label)}</button>`),
      ...(data.shortcuts || []).map((s) => `<button class="sc-picker-pill" type="button" data-go="${escapeHtml(s.path)}">★ ${escapeHtml(s.label)}</button>`),
    ];
    scWrap.innerHTML = pills.join('');
    scWrap.querySelectorAll('[data-go]').forEach((b) => {
      b.onclick = () => browseFolder(b.dataset.go);
    });

    // Breadcrumbs
    const bcWrap = $('pickerBreadcrumbs');
    const crumbs = data.isAdmin
      ? [{ name: '此电脑', path: '' }, ...(data.breadcrumbs || [])]
      : (data.breadcrumbs || []);
    bcWrap.innerHTML = crumbs
      .map((c, i) => {
        const last = i === crumbs.length - 1;
        return `${i > 0 ? '<span class="sc-crumb-sep">/</span>' : ''}<button class="sc-crumb${last ? ' current' : ''}" type="button" data-go="${escapeHtml(c.path)}">${escapeHtml(c.name)}</button>`;
      })
      .join('');
    bcWrap.querySelectorAll('[data-go]').forEach((b) => {
      b.onclick = () => browseFolder(b.dataset.go);
    });

    $('pickerUp').disabled = !pickerState.current || (!data.isAdmin && !pickerState.parent);
    $('pickerNewFolder').hidden = !pickerState.allowCreate || !pickerState.current;
    $('pickerNewRow').hidden = true;

    // Directory list
    const dirs = data.dirs || [];
    if (!dirs.length) {
      listEl.innerHTML = '<div class="sc-list-empty">该目录下没有子文件夹（可直接点击右下角「选择此目录」）</div>';
    } else {
      listEl.innerHTML = dirs
        .map(
          (d) => `
          <div class="sc-picker-row" data-p="${escapeHtml(d.path)}">
            <div class="sc-picker-row-main">
              <span>${d.isDrive ? '💾' : '📁'}</span>
              <span class="sc-picker-row-name">${escapeHtml(d.name)}</span>
            </div>
            <button class="sc-mini-btn" type="button" data-enter="${escapeHtml(d.path)}" title="进入目录">→</button>
          </div>`
        )
        .join('');

      listEl.querySelectorAll('.sc-picker-row').forEach((row) => {
        const p = row.dataset.p;
        row.onclick = () => {
          pickerState.selected = p;
          listEl.querySelectorAll('.sc-picker-row').forEach((r) => r.classList.toggle('is-selected', r === row));
          updatePickerFooter();
        };
        row.ondblclick = () => browseFolder(p);
        row.querySelector('[data-enter]').onclick = (e) => {
          e.stopPropagation();
          browseFolder(p);
        };
      });
    }

    updatePickerFooter();
  } catch (e) {
    listEl.innerHTML = `<div class="sc-list-empty">读取失败：${escapeHtml(e.message || e)}</div>`;
  }
}

function updatePickerFooter() {
  const chosen = pickerState.selected || pickerState.current;
  $('pickerSelectedPath').textContent = chosen ? `已选：${chosen}` : '请双击进入盘符或单击选择一个文件夹';
  $('pickerConfirm').disabled = !chosen;
  $('pickerConfirm').textContent = pickerState.selected ? '选择高亮文件夹' : '选择当前目录';
}

// ─── Modal Helper ────────────────────────────────────────────────
function openModal(title, bodyHtml, buttons) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = bodyHtml;
  const foot = $('modalFoot');
  foot.innerHTML = '';
  for (const cfg of buttons) {
    const b = document.createElement('button');
    b.className = `sc-btn ${cfg.cls || 'sc-btn-ghost'}`;
    b.textContent = cfg.label;
    b.onclick = cfg.onClick;
    foot.appendChild(b);
  }
  $('modalBackdrop').hidden = false;
}

function closeModal() {
  $('modalBackdrop').hidden = true;
}

// ─── TAB 6: Bridge Core Backup & Cross-Machine Migration ────────
function bindBackupEvents() {
  $('btnBkModeEnc').onclick = () => setBackupMode('encrypted');
  $('btnBkModeSan').onclick = () => setBackupMode('sanitized');
  $('btnBkDryRun').onclick = () => runBackupDryRunUI();
  $('btnBkRefreshDry').onclick = () => runBackupDryRunUI();
  $('btnBkDryRunInline').onclick = () => runBackupDryRunUI();
  $('btnBkCreate').onclick = () => startBackupCreateUI();
  $('btnBkRefreshList').onclick = () => loadBackupOverview();
  $('btnBkOpenRoot').onclick = () => openBackupDir('');
  $('btnBkChangeDir').onclick = () => {
    const cur = state.backupOverview?.backupDir || state.config?.backupDir || '';
    openFolderPicker({
      title: '选择服务备份根目录（可新建文件夹）',
      initialPath: cur,
      allowCreate: true,
      onPick: async (picked) => {
        try {
          await bridge.json('config', { backupDir: picked });
          if (state.config) state.config.backupDir = picked;
          bridge.toast('备份目录已更新并自动加入系统硬锁');
          await loadBackupOverview();
        } catch (e) {
          bridge.toast(e.message || '更新备份目录失败', { error: true });
        }
      },
    });
  };
}

function setBackupMode(mode) {
  state.backupOptions.mode = mode === 'sanitized' ? 'sanitized' : 'encrypted';
  const isEnc = state.backupOptions.mode === 'encrypted';
  $('btnBkModeEnc').classList.toggle('active', isEnc);
  $('btnBkModeSan').classList.toggle('active', !isEnc);
  $('bkPassWrap').hidden = !isEnc;
  $('bkModeHint').textContent = isEnc
    ? '使用 AES-256-GCM + scrypt 密码加密打包，完整保留 API Key、连接器密钥、号池与多用户账号名单（不含成员工作空间文件），换新电脑输口令即可零重配恢复。'
    : '脱敏模板模式：不加密明文打包，但会自动剥离所有 API Key、connector-secrets、Agent 号池与多用户账号密码，适合分享配置结构或无密留档。';
  renderBackupModules();
}

async function loadBackupOverview() {
  if (!state.user?.isAdmin) return;
  try {
    const data = await bridge.json('backup/overview');
    state.backupOverview = data;
    $('bkDirText').textContent = data.backupDir || '—';
    const list = data.backups || [];
    setBadge('badgeBackup', list.length);

    if (list.length > 0) {
      const latest = list[0];
      $('bkMetaLine').textContent = `已有 ${list.length} 份历史备份 · 最近一次：${fmtDate(latest.createdAt)}（${latest.totalFiles} 文件 · ${formatBytes(latest.archiveBytes)}）`;
    } else {
      $('bkMetaLine').textContent = '尚未创建任何服务备份快照，建议先点「干跑预检」查看打包明细。';
    }

    if (data.activeBackupTask && !state.activeTaskId) {
      startTaskPolling(data.activeBackupTask);
    }

    renderBackupModules();
    renderBackupHistory(list);
  } catch (e) {
    bridge.toast(e.message || '加载备份概览失败', { error: true });
  }
}

function renderBackupModules() {
  const wrap = $('bkModulesList');
  if (!wrap) return;
  const defs = state.backupOverview?.moduleDefs || [];
  const dryStatsMap = new Map((state.backupDryRun?.moduleStats || []).map((m) => [m.id, m]));
  const isSan = state.backupOptions.mode === 'sanitized';

  wrap.innerHTML = defs
    .map((d) => {
      const lockedOn = Boolean(d.required);
      const disabledByMode = isSan && Boolean(d.encryptedOnly);
      const checked = lockedOn
        ? true
        : disabledByMode
          ? false
          : d.id === 'secrets'
            ? !isSan
            : Boolean(state.backupOptions[d.id]);
      const stat = dryStatsMap.get(d.id);
      const statText = stat
        ? (stat.enabled ? `${stat.fileCount} 文件 · ${formatBytes(stat.bytes)}` : '已跳过')
        : '';
      const badge = lockedOn
        ? '<span class="sc-bk-pill is-safe">必含</span>'
        : d.encryptedOnly
          ? `<span class="sc-bk-pill ${isSan ? 'is-warn' : 'is-prot'}">${isSan ? '脱敏模式自动剔除' : '加密模式包含'}</span>`
          : '';

      return `
        <label class="sc-bk-mod-row${disabledByMode ? ' is-disabled' : ''}">
          <input type="checkbox" data-bkmod="${escapeHtml(d.id)}" ${checked ? 'checked' : ''} ${(lockedOn || disabledByMode || d.id === 'secrets') ? 'disabled' : ''}>
          <div class="sc-bk-mod-info">
            <div class="sc-bk-mod-title">
              <span>${escapeHtml(d.name)}</span>
              ${badge}
            </div>
            <div class="sc-bk-mod-desc">${escapeHtml(d.desc)}</div>
          </div>
          ${statText ? `<span class="sc-bk-mod-stat">${escapeHtml(statText)}</span>` : ''}
        </label>
      `;
    })
    .join('');

  wrap.querySelectorAll('input[data-bkmod]').forEach((cb) => {
    cb.onchange = () => {
      const id = cb.dataset.bkmod;
      if (id in state.backupOptions) {
        state.backupOptions[id] = cb.checked;
      }
    };
  });
}

async function runBackupDryRunUI() {
  if (state.backupLoadingDry) return;
  state.backupLoadingDry = true;
  const body = $('bkDryRunBody');
  body.innerHTML = `<div class="sc-bk-placeholder"><span class="sc-spinner"></span><strong>正在扫描核心配置与探测基础环境...</strong><p>全异步只读估算，通常耗时 1–3 秒。</p></div>`;
  try {
    const res = await bridge.json('backup/dry-run', { options: state.backupOptions });
    state.backupDryRun = res;
    renderBackupModules();
    renderDryRunResult(res);
  } catch (e) {
    body.innerHTML = `<div class="sc-bk-placeholder"><strong>预检失败</strong><p style="color:var(--sc-danger)">${escapeHtml(e.message || e)}</p></div>`;
  } finally {
    state.backupLoadingDry = false;
  }
}

function renderDryRunResult(r) {
  const body = $('bkDryRunBody');
  if (!body || !r) return;

  const toolsHtml = (r.env?.tools || [])
    .map(
      (t) =>
        `<span class="sc-bk-chip ${t.installed ? 'is-ok' : 'is-miss'}" title="${escapeHtml(t.version || t.installHint || '')}">${t.installed ? '✔' : '○'} ${escapeHtml(t.name)}</span>`
    )
    .join('');

  const modsHtml = (r.env?.modules || []).length
    ? r.env.modules.map((m) => `<span class="sc-bk-chip">🧩 ${escapeHtml(m.id)}</span>`).join('')
    : '<span class="sc-bk-sub">未检测到额外 modules</span>';

  const globalsHtml = (r.env?.globalNpm || []).length
    ? r.env.globalNpm.map((g) => `<span class="sc-bk-chip">${escapeHtml(g.name)}${g.version ? `@${escapeHtml(g.version)}` : ''}</span>`).join('')
    : '<span class="sc-bk-sub">无第三方全局 npm 包</span>';

  const mapsHtml = (r.pathMappings || []).length
    ? r.pathMappings
        .map(
          (m) => `
            <div class="sc-bk-map-row">
              <code>${escapeHtml(m.oldPrefix)}</code>
              <span class="sc-bk-pill ${m.kind === 'home' ? 'is-safe' : 'is-warn'}">${escapeHtml(m.kind === 'home' ? '新机自动映射主目录' : m.label)}</span>
            </div>`
        )
        .join('')
    : '<div class="sc-bk-sub">未检测到需要重映射的外部绝对路径。</div>';

  const warnsHtml = (r.warnings || []).length
    ? `<div class="sc-warn-box" style="margin-top:10px;font-size:12px;">${r.warnings.slice(0, 6).map((w) => `• ${escapeHtml(w)}`).join('<br>')}</div>`
    : '';

  body.innerHTML = `
    <div class="sc-bk-kpis">
      <div class="sc-bk-kpi">
        <div class="sc-bk-kpi-label">待打包文件</div>
        <div class="sc-bk-kpi-val">${(r.totalFiles || 0).toLocaleString()}</div>
      </div>
      <div class="sc-bk-kpi">
        <div class="sc-bk-kpi-label">原始总大小</div>
        <div class="sc-bk-kpi-val">${formatBytes(r.totalBytes || 0)}</div>
      </div>
      <div class="sc-bk-kpi">
        <div class="sc-bk-kpi-label">本地插件源码</div>
        <div class="sc-bk-kpi-val">${(r.localPlugins || []).length} 个</div>
      </div>
      <div class="sc-bk-kpi">
        <div class="sc-bk-kpi-label">含敏感凭据文件</div>
        <div class="sc-bk-kpi-val" style="color:${r.secretFileCount ? 'var(--sc-prot)' : 'var(--sc-safe)'}">${r.secretFileCount || 0}</div>
      </div>
    </div>

    <div class="sc-bk-section-title">探测到的外部路径前缀（还原时自动归类重映射）</div>
    <div class="sc-bk-map-list">${mapsHtml}</div>

    <div class="sc-bk-section-title">本机基础环境快照（Bridge ${escapeHtml(r.env?.host?.bridgeVersion || 'unknown')}）</div>
    <div class="sc-bk-chips">${toolsHtml}</div>

    <div class="sc-bk-section-title">全局 npm CLI（新机可一键补装）</div>
    <div class="sc-bk-chips">${globalsHtml}</div>

    <div class="sc-bk-section-title">Agent 模块清单（仅记清单，不拷大体积二进制）</div>
    <div class="sc-bk-chips">${modsHtml}</div>

    ${warnsHtml}
  `;
}

async function startBackupCreateUI() {
  const isEnc = state.backupOptions.mode === 'encrypted';
  const p1 = $('bkPass1')?.value || '';
  const p2 = $('bkPass2')?.value || '';
  const note = $('bkNote')?.value?.trim() || '';

  if (isEnc) {
    if (p1.length < 4) {
      bridge.toast('加密完整模式需要设置至少 4 位还原口令', { error: true });
      $('bkPass1')?.focus();
      return;
    }
    if (p1 !== p2) {
      bridge.toast('两次输入的加密口令不一致，请核对', { error: true });
      $('bkPass2')?.focus();
      return;
    }
  }

  try {
    const res = await bridge.json('backup/create', {
      options: state.backupOptions,
      passphrase: isEnc ? p1 : '',
      note,
    });
    if (res.task) {
      startTaskPolling(res.task);
    }
  } catch (e) {
    bridge.toast(e.message || '启动备份失败', { error: true });
  }
}

function renderBackupHistory(list) {
  const wrap = $('bkHistoryList');
  if (!wrap) return;
  if (!list.length) {
    wrap.innerHTML = `<div class="sc-list-empty">当前备份目录还没有历史备份快照。点击上方「📦 开始打包备份」创建第一份迁移包。</div>`;
    return;
  }

  wrap.innerHTML = list
    .map(
      (b) => `
      <div class="sc-bk-item" data-bkid="${escapeHtml(b.id)}">
        <div class="sc-bk-item-main">
          <div class="sc-bk-item-top">
            <span class="sc-bk-item-id">${escapeHtml(b.id)}</span>
            <span class="sc-bk-pill ${b.mode === 'encrypted' ? 'is-prot' : 'is-safe'}">${b.mode === 'encrypted' ? '🔐 AES-256-GCM 加密' : '🧼 脱敏模板'}</span>
            <span class="sc-bk-pill">Bridge ${escapeHtml(b.bridgeVersion)}</span>
            ${b.note ? `<span class="sc-bk-pill is-warn">📝 ${escapeHtml(b.note)}</span>` : ''}
          </div>
          <div class="sc-bk-item-meta">
            ${fmtDate(b.createdAt)} · ${b.totalFiles} 文件（原始 ${formatBytes(b.rawBytes)} → 归档 ${formatBytes(b.archiveBytes)}）· ${b.skillCount} Skill · ${b.localPluginCount} 本地插件 · ${b.moduleCount} 模块清单
          </div>
        </div>
        <div class="sc-bk-item-actions">
          <button class="sc-btn sc-btn-ghost sc-btn-sm" data-bkact="inspect">📋 明细与差异</button>
          <button class="sc-btn sc-btn-ghost sc-btn-sm" data-bkact="verify">✅ 验包</button>
          <button class="sc-btn sc-btn-ghost sc-btn-sm" data-bkact="zip">⬇️ 下载 ZIP</button>
          <button class="sc-btn sc-btn-ghost sc-btn-sm" data-bkact="open">📂 打开目录</button>
          <button class="sc-btn sc-btn-danger sc-btn-sm" data-bkact="delete">删除</button>
        </div>
      </div>`
    )
    .join('');

  wrap.querySelectorAll('.sc-bk-item').forEach((row) => {
    const id = row.dataset.bkid;
    const item = list.find((x) => x.id === id);
    row.querySelector('[data-bkact="inspect"]').onclick = () => openBackupInspectModal(id);
    row.querySelector('[data-bkact="verify"]').onclick = () => openBackupVerifyModal(item);
    row.querySelector('[data-bkact="zip"]').onclick = (e) => downloadBackupZip(id, e.currentTarget);
    row.querySelector('[data-bkact="open"]').onclick = () => openBackupDir(id);
    row.querySelector('[data-bkact="delete"]').onclick = () => openBackupDeleteConfirm(item);
  });
}

async function openBackupInspectModal(id) {
  openModal('加载备份明细与实时差异...', '<div style="padding:20px;text-align:center"><span class="sc-spinner"></span></div>', [
    { label: '关闭', cls: 'sc-btn-ghost', onClick: closeModal },
  ]);
  try {
    const d = await bridge.json(`backup/inspect?id=${encodeURIComponent(id)}`);
    const m = d.manifest || {};
    const diff = d.diff;

    const modRows = (m.moduleStats || [])
      .map(
        (s) =>
          `<div class="sc-confirm-row"><span>${escapeHtml(s.name)}</span><span>${s.enabled ? `${s.fileCount} 文件 · ${formatBytes(s.bytes)}` : '未包含'}</span></div>`
      )
      .join('');

    const fmtDiffLine = (label, df) => {
      if (!df) return '';
      const added = df.addedOnCurrent?.length ? `当前主机新增 ${df.addedOnCurrent.length} 项（${df.addedOnCurrent.slice(0, 6).join(', ')}）` : '';
      const removed = df.removedOnCurrent?.length ? `备份独有 ${df.removedOnCurrent.length} 项（${df.removedOnCurrent.slice(0, 6).join(', ')}）` : '';
      const desc = [added, removed].filter(Boolean).join('；') || `与当前主机完全一致（共 ${df.commonCount} 项）`;
      return `<div class="sc-confirm-row"><strong>${escapeHtml(label)}</strong><span>${escapeHtml(desc)}</span></div>`;
    };

    const localPlugs = (m.localPlugins || [])
      .map((p) => `<span class="sc-bk-chip">${escapeHtml(p.name)} (${escapeHtml(p.id)})${p.hasNpmDeps ? ' · 含npm依赖' : ''}</span>`)
      .join('') || '<span class="sc-bk-sub">无</span>';

    openModal(
      `备份明细与差异 · ${id}`,
      `
        <div class="sc-bk-item-meta" style="margin-bottom:8px;">
          来源：<strong>${escapeHtml(m.env?.host?.hostname || '未知')}</strong> · Bridge ${escapeHtml(m.env?.host?.bridgeVersion || 'unknown')} · ${fmtDate(m.createdAt)}<br>
          模式：<strong>${m.mode === 'encrypted' ? 'AES-256-GCM 加密完整包' : '脱敏配置模板'}</strong> · 文件 SHA-256：<code>${escapeHtml((m.fileSha256 || '').slice(0, 16))}…</code>
        </div>
        <div class="sc-bk-section-title">分项包含统计</div>
        <div class="sc-confirm-list">${modRows}</div>
        ${diff ? `<div class="sc-bk-section-title">与当前主机实时对比</div><div class="sc-confirm-list">${fmtDiffLine('Skills', diff.skills)}${fmtDiffLine('市场插件', diff.marketPlugins)}${fmtDiffLine('本地插件', diff.localPlugins)}</div>` : ''}
        <div class="sc-bk-section-title">内含本地开发插件源码</div>
        <div class="sc-bk-chips">${localPlugs}</div>
      `,
      [
        { label: '📂 打开目录', cls: 'sc-btn-ghost', onClick: () => openBackupDir(id) },
        { label: '关闭', cls: 'sc-btn-primary', onClick: closeModal },
      ]
    );
  } catch (e) {
    openModal('读取明细失败', `<div class="sc-warn-box">${escapeHtml(e.message || e)}</div>`, [
      { label: '关闭', cls: 'sc-btn-primary', onClick: closeModal },
    ]);
  }
}

function openBackupVerifyModal(item) {
  if (!item) return;
  const isEnc = item.mode === 'encrypted';
  openModal(
    `完整性验包 · ${item.id}`,
    `
      <div style="font-size:13px;line-height:1.6;">
        将对 <code>payload.bbackup</code> 执行全量解密与逐文件 SHA-256 哈希核验，确保换机时口令正确且文件零损坏（只读检验，不修改本机配置）。
      </div>
      ${isEnc ? `<div class="sc-field" style="margin-top:10px;"><label>输入备份加密口令</label><input class="sc-input" id="mVerifyPass" type="password" placeholder="输入打包时设置的口令"></div>` : ''}
      <div id="mVerifyOut" style="margin-top:10px;"></div>
    `,
    [
      { label: '关闭', cls: 'sc-btn-ghost', onClick: closeModal },
      {
        label: '开始验包',
        cls: 'sc-btn-primary',
        onClick: async () => {
          const pass = isEnc ? ($('mVerifyPass')?.value || '') : '';
          const out = $('mVerifyOut');
          if (out) out.innerHTML = '<span class="sc-spinner"></span> 正在解密并逐文件校验 SHA-256...';
          try {
            const res = await bridge.json('backup/verify', { id: item.id, passphrase: pass });
            if (out) {
              out.innerHTML = `<div class="sc-ai-box" style="border-color:rgba(16,185,129,0.45);background:var(--sc-safe-soft)"><strong>✅ 验包通过！</strong><br>已核验 ${res.verifiedFiles} 个文件（${formatBytes(res.verifiedBytes)}），AES-GCM 认证与全部文件 SHA-256 完全一致。</div>`;
            }
          } catch (e) {
            if (out) {
              out.innerHTML = `<div class="sc-warn-box" style="color:var(--sc-danger)">❌ 验包失败：${escapeHtml(e.message || e)}</div>`;
            }
          }
        },
      },
    ]
  );
}

async function downloadBackupZip(id, btn) {
  if (btn) {
    btn.disabled = true;
    btn.textContent = '打包中...';
  }
  try {
    const url = await bridge.blobUrl(`backup/download?id=${encodeURIComponent(id)}`);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${id}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
      try { URL.revokeObjectURL(url); } catch {}
    }, 30000);
    bridge.toast(`已开始下载 ${id}.zip（内含主包与一键还原脚本）`);
  } catch (e) {
    bridge.toast(e.message || '打包下载失败', { error: true });
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '⬇️ 下载 ZIP';
    }
  }
}

function openBackupDeleteConfirm(item) {
  if (!item) return;
  openModal(
    `删除历史备份`,
    `<div class="sc-warn-box">确认彻底删除备份 <strong>${escapeHtml(item.id)}</strong>（${formatBytes(item.archiveBytes)}）？此操作不可撤销。</div>`,
    [
      { label: '取消', cls: 'sc-btn-ghost', onClick: closeModal },
      {
        label: '确认删除',
        cls: 'sc-btn-danger',
        onClick: async () => {
          closeModal();
          try {
            await bridge.json('backup/delete', { id: item.id });
            bridge.toast('已删除该历史备份');
            await loadBackupOverview();
          } catch (e) {
            bridge.toast(e.message || '删除失败', { error: true });
          }
        },
      },
    ]
  );
}

async function openBackupDir(id) {
  try {
    await bridge.json('backup/open-dir', { id: id || '' });
  } catch (e) {
    bridge.toast(e.message || '打开目录失败', { error: true });
  }
}

// ─── TAB 7: Space Path Migration (Host/Admin Only) ──────────────
const MIGRATION_STATUS_META = {
  draft: { label: '草稿', cls: '' },
  bundle_ready: { label: '📦 切换包已就绪', cls: 'is-info' },
  presyncing: { label: '🔄 热预同步中', cls: 'is-warn' },
  presynced: { label: '🔄 已预同步 · 待冷切换', cls: 'is-info' },
  cutover_done: { label: '🩺 已切换 · 待重启验收', cls: 'is-warn' },
  verified: { label: '✅ 重启验收通过', cls: 'is-safe' },
  committed: { label: '🔒 已确认留档', cls: 'is-safe' },
  cleaned: { label: '✨ 已释放旧目录', cls: '' },
  rolled_back: { label: '↩ 已回滚至原路径', cls: 'is-prot' },
};

function normSlashLower(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function isPathInsideBase(parent, child) {
  const p = normSlashLower(parent);
  const c = normSlashLower(child);
  if (!p || !c) return false;
  return c === p || c.startsWith(p + '\\');
}

function bindMigrationEvents() {
  $('btnMigBannerGo').onclick = () => switchTab('migration');
  $('btnMigBannerVerify').onclick = () => {
    const pv = getPendingVerifyRecord();
    if (!pv?.id) {
      switchTab('migration');
      return;
    }
    verifyMigrationUI(pv.id);
  };

  $('btnMigOpenRoot').onclick = () => openMigrationDir('');
  $('btnMigPreflight').onclick = () => runMigrationPreflightUI();
  $('btnMigRefreshPreflight').onclick = () => runMigrationPreflightUI();
  $('btnMigPreflightInline').onclick = () => runMigrationPreflightUI();
  $('btnMigPresync').onclick = (e) => startMigrationPresyncUI(null, e.currentTarget);
  $('btnMigGenerate').onclick = (e) => generateMigrationBundleUI(null, e.currentTarget);
  $('btnMigRefreshList').onclick = () => loadMigrationOverview();

  $('btnMigPluginsToggle').onclick = () => {
    state.migrationPluginsExpanded = !state.migrationPluginsExpanded;
    const listEl = $('migPluginsList');
    if (listEl) listEl.hidden = !state.migrationPluginsExpanded;
    $('btnMigPluginsToggle').textContent = state.migrationPluginsExpanded ? '收起清单' : '展开清单';
  };

  $('btnMigPluginsSelectAll').onclick = () => {
    const plugins = state.migrationOverview?.current?.localPlugins || [];
    state.migrationSelectedPlugins = new Set(plugins.filter((p) => p.exists !== false).map((p) => p.path));
    state.migrationPluginsSelectionInitialized = true;
    renderMigrationPluginsSelectionState();
    syncMigrationScopeCards();
    invalidateMigrationPreflight();
  };

  $('btnMigPluginsSelectInVault').onclick = () => {
    const plugins = state.migrationOverview?.current?.localPlugins || [];
    const vault = state.migrationOverview?.current?.vaultPath || '';
    state.migrationSelectedPlugins = new Set(
      plugins
        .filter((p) => p.exists !== false && (Boolean(p.insideAdminVault) || (vault && isPathInsideBase(vault, p.path))))
        .map((p) => p.path)
    );
    state.migrationPluginsSelectionInitialized = true;
    renderMigrationPluginsSelectionState();
    syncMigrationScopeCards();
    invalidateMigrationPreflight();
  };

  $('btnMigPluginsSelectNone').onclick = () => {
    state.migrationSelectedPlugins.clear();
    state.migrationPluginsSelectionInitialized = true;
    renderMigrationPluginsSelectionState();
    syncMigrationScopeCards();
    invalidateMigrationPreflight();
  };

  const onPlanInputChanged = () => {
    syncMigrationScopeCards();
    invalidateMigrationPreflight();
  };

  $('migUsersCheck').onchange = onPlanInputChanged;
  $('migKeepSystemLocal').onchange = onPlanInputChanged;
  $('migExcludeRootNm').onchange = onPlanInputChanged;
  $('migPluginsCheck').onchange = () => {
    if ($('migPluginsCheck').checked && !state.migrationPluginsExpanded) {
      state.migrationPluginsExpanded = true;
      const listEl = $('migPluginsList');
      if (listEl) listEl.hidden = false;
      $('btnMigPluginsToggle').textContent = '收起清单';
    }
    onPlanInputChanged();
  };
  $('migAdminCheck').onchange = onPlanInputChanged;

  $('btnPickMigUsersTarget').onclick = () => {
    openFolderPicker({
      title: '选择普通用户空间目标目录（可新建文件夹）',
      initialPath: $('migUsersTarget').value.trim() || 'G:\\',
      allowCreate: true,
      onPick: (picked) => {
        $('migUsersTarget').value = picked;
        $('migUsersTarget').dataset.userPicked = '1';
        invalidateMigrationPreflight();
      },
    });
  };

  $('btnPickMigPluginsTarget').onclick = () => {
    openFolderPicker({
      title: '选择本地插件统一目标根目录（可新建文件夹）',
      initialPath: $('migPluginsTarget').value.trim() || 'E:\\',
      allowCreate: true,
      onPick: (picked) => {
        $('migPluginsTarget').value = picked;
        $('migPluginsTarget').dataset.userPicked = '1';
        renderMigrationPluginsSelectionState();
        invalidateMigrationPreflight();
      },
    });
  };

  $('btnPickMigAdminTarget').onclick = () => {
    openFolderPicker({
      title: '选择管理员主空间目标目录（可新建文件夹）',
      initialPath: $('migAdminTarget').value.trim() || 'G:\\',
      allowCreate: true,
      onPick: (picked) => {
        $('migAdminTarget').value = picked;
        $('migAdminTarget').dataset.userPicked = '1';
        invalidateMigrationPreflight();
      },
    });
  };

  syncMigrationScopeCards();
}

function getPendingVerifyRecord() {
  const fromOverview = state.migrationOverview?.pendingVerify
    || (state.migrationOverview?.migrations || []).find((m) => m.status === 'cutover_done');
  return fromOverview || state.pendingMigrationVerify || null;
}

function renderMigrationVerifyBanner() {
  const banner = $('migrationVerifyBanner');
  if (!banner) return;
  if (!state.user?.isAdmin) {
    banner.hidden = true;
    return;
  }
  const pv = getPendingVerifyRecord();
  if (!pv) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  const targets = [];
  if (pv.users?.enabled && pv.users?.target) targets.push(`普通用户 → ${pv.users.target}`);
  if (pv.plugins?.enabled && pv.plugins?.target) targets.push(`本地插件 → ${pv.plugins.target}`);
  if (pv.admin?.enabled && pv.admin?.target) targets.push(`管理员空间 → ${pv.admin.target}`);
  const atText = pv.cutover?.appliedAt ? ` · 切换时间：${fmtDate(pv.cutover.appliedAt)}` : '';
  $('migVerifyBannerMeta').textContent = `任务 ${pv.id || ''}${targets.length ? `（${targets.join('；')}）` : ''}${atText}`;
}

function syncMigrationScopeCards() {
  const uOn = Boolean($('migUsersCheck')?.checked);
  const pOn = Boolean($('migPluginsCheck')?.checked);
  const aOn = Boolean($('migAdminCheck')?.checked);

  const toggleCard = (cardId, on, disabledIds) => {
    const card = $(cardId);
    if (card) {
      card.classList.toggle('is-active', on);
      card.classList.toggle('is-muted', !on);
    }
    for (const id of disabledIds) {
      const el = $(id);
      if (el) el.disabled = !on;
    }
  };

  toggleCard('migCardUsers', uOn, ['btnPickMigUsersTarget', 'migKeepSystemLocal', 'migExcludeRootNm']);
  toggleCard('migCardPlugins', pOn, ['btnPickMigPluginsTarget', 'btnMigPluginsSelectAll', 'btnMigPluginsSelectInVault', 'btnMigPluginsSelectNone']);
  toggleCard('migCardAdmin', aOn, ['btnPickMigAdminTarget']);

  const pluginsListEl = $('migPluginsList');
  if (pluginsListEl) {
    pluginsListEl.querySelectorAll('input.sc-mig-plugin-cb').forEach((cb) => {
      cb.disabled = !pOn || cb.dataset.missing === '1';
    });
  }

  renderMigrationPluginsSelectionSummary();
  updateAdminPluginsHint();
  updateMigrationActionButtons();
}

function updateAdminPluginsHint() {
  const hint = $('migAdminPluginsHint');
  if (!hint) return;
  const pOn = Boolean($('migPluginsCheck')?.checked);
  const aOn = Boolean($('migAdminCheck')?.checked);
  const cur = state.migrationOverview?.current;
  const vault = cur?.vaultPath || '';
  const plugins = cur?.localPlugins || [];
  const unselectedInVault = plugins.filter(
    (p) =>
      (Boolean(p.insideAdminVault) || (vault && isPathInsideBase(vault, p.path))) &&
      (!pOn || !state.migrationSelectedPlugins.has(p.path))
  );
  hint.hidden = !(aOn && unselectedInVault.length > 0);
  if (!hint.hidden) {
    hint.innerHTML = `💡 检测到 <strong>${unselectedInVault.length}</strong> 个位于管理员主空间内的本地插件未在卡片 B 中勾选迁出：仅迁管理员主空间时，这些插件目录会<strong>随 <code>vaultPath</code> 一起迁往管理员目标目录</strong>；如需拆到独立目录，请在卡片 B 勾选「迁移本地开发插件」及对应插件。`;
  }
}

function invalidateMigrationPreflight() {
  if (!state.migrationPreflight) {
    updateMigrationActionButtons();
    return;
  }
  state.migrationPreflight = null;
  const body = $('migPreflightBody');
  if (body) {
    body.innerHTML = `
      <div class="sc-bk-placeholder">
        <div class="sc-bk-placeholder-icon">🔄</div>
        <strong>迁移选项或目标目录已变更</strong>
        <p>请重新执行「🔍 迁移预检」，校验新的目标盘空间、路径冲突与修复清单。</p>
        <button class="sc-btn sc-btn-primary sc-btn-sm" id="btnMigPreflightRevalidate">重新执行预检</button>
      </div>
    `;
    $('btnMigPreflightRevalidate')?.addEventListener('click', () => runMigrationPreflightUI());
  }
  updateMigrationActionButtons();
}

function collectMigrationPlanInput() {
  return {
    migrateUsers: Boolean($('migUsersCheck')?.checked),
    usersTarget: $('migUsersTarget')?.value?.trim() || '',
    keepSystemDirLocal: Boolean($('migKeepSystemLocal')?.checked),
    excludeUsersRootNodeModules: Boolean($('migExcludeRootNm')?.checked),
    migratePlugins: Boolean($('migPluginsCheck')?.checked),
    pluginsTarget: $('migPluginsTarget')?.value?.trim() || '',
    selectedPlugins: [...state.migrationSelectedPlugins],
    migrateAdmin: Boolean($('migAdminCheck')?.checked),
    adminTarget: $('migAdminTarget')?.value?.trim() || '',
  };
}

function updateMigrationActionButtons() {
  const plan = collectMigrationPlanInput();
  const anySelected = plan.migrateUsers || plan.migratePlugins || plan.migrateAdmin;
  const missingPluginSel = plan.migratePlugins && (!Array.isArray(plan.selectedPlugins) || plan.selectedPlugins.length === 0);
  const hasBlockers = Boolean(state.migrationPreflight && Array.isArray(state.migrationPreflight.blockers) && state.migrationPreflight.blockers.length > 0);
  const busy = Boolean(state.migrationActionBusy);
  const disabled = busy || !anySelected || missingPluginSel || hasBlockers;

  for (const id of ['btnMigPresync', 'btnMigGenerate']) {
    const btn = $(id);
    if (!btn) continue;
    btn.disabled = disabled;
    btn.title = busy
      ? '正在提交迁移操作，请稍候...'
      : !anySelected
        ? '请至少勾选一类迁移空间'
        : missingPluginSel
          ? '请至少勾选 1 个要迁移的本地插件'
          : hasBlockers
            ? '存在阻断错误，请先解决红色阻断项并重新预检'
            : '';
  }

  for (const id of ['btnMigPreflight', 'btnMigRefreshPreflight']) {
    const btn = $(id);
    if (btn) btn.disabled = Boolean(state.migrationLoadingPreflight || busy);
  }
}

function applySuggestedTargetsFromDrives(drives) {
  const list = Array.isArray(drives) ? drives : [];
  const normDrv = (d) => String(d?.drive || '').replace(/[\\/]+$/, '').toUpperCase();
  const hasDrive = (letter) => list.some((d) => normDrv(d) === letter);
  const firstNonC = list.find((d) => {
    const k = normDrv(d);
    return k && k !== 'C:';
  });
  const fallbackNonC = normDrv(firstNonC) || 'G:';

  const uEl = $('migUsersTarget');
  if (uEl && !uEl.dataset.userPicked) {
    uEl.value = hasDrive('G:') ? 'G:\\BridgeUsers' : `${fallbackNonC}\\BridgeUsers`;
  }
  const pEl = $('migPluginsTarget');
  if (pEl && !pEl.dataset.userPicked) {
    pEl.value = hasDrive('E:') ? 'E:\\BridgePlugins' : `${fallbackNonC}\\BridgePlugins`;
  }
  const aEl = $('migAdminTarget');
  if (aEl && !aEl.dataset.userPicked) {
    aEl.value = hasDrive('G:') ? 'G:\\AIWORK' : `${fallbackNonC}\\AIWORK`;
  }
}

async function loadMigrationOverview() {
  if (!state.user?.isAdmin) return;
  try {
    const data = await bridge.json('migration/overview');
    state.migrationOverview = data;
    if (data.pendingVerify !== undefined) {
      state.pendingMigrationVerify = data.pendingVerify;
    }
    renderMigrationVerifyBanner();
    renderMigrationOverview(data);

    if (data.activeTask && !state.activeTaskId) {
      startTaskPolling(data.activeTask);
    }
  } catch (e) {
    bridge.toast(e.message || '加载空间迁移概览失败', { error: true });
  }
}

function renderMigrationPluginsSelectionSummary() {
  const plugins = state.migrationOverview?.current?.localPlugins || [];
  const pOn = Boolean($('migPluginsCheck')?.checked);
  const validTotal = plugins.filter((p) => p.exists !== false).length;
  const selCount = plugins.filter((p) => p.exists !== false && state.migrationSelectedPlugins.has(p.path)).length;

  const pill = $('migPluginsCountPill');
  if (pill) {
    pill.textContent = pOn ? `已选 ${selCount} / ${plugins.length} 个` : `${plugins.length} 个`;
  }
  const sumEl = $('migPluginsSummaryText');
  if (sumEl) {
    if (!plugins.length) {
      sumEl.textContent = '当前 plugins.json 中未登记本地插件';
    } else if (pOn) {
      const pickedNames = plugins
        .filter((p) => p.exists !== false && state.migrationSelectedPlugins.has(p.path))
        .slice(0, 3)
        .map((p) => p.name || p.id);
      sumEl.textContent = selCount > 0
        ? `已选 ${selCount} / ${validTotal} 个可用插件：${pickedNames.join('、')}${selCount > 3 ? ' 等' : ''}`
        : `未勾选任何插件（共 ${plugins.length} 个可选），请在下方勾选需要迁移的插件`;
    } else {
      sumEl.textContent = `当前共登记 ${plugins.length} 个本地开发插件：${plugins.slice(0, 4).map((p) => p.name || p.id).join('、')}${plugins.length > 4 ? '…' : ''}`;
    }
  }
}

const GENERIC_PLUGIN_DIR_NAMES = new Set([
  'bridge-plugin', 'bridge-plugins', 'bridgeplugin', 'bridgeplugins',
  'plugin', 'plugins', 'plugins-dev', 'bridge',
  'integration', 'integrations', 'src', 'dist', 'app', 'pkg', 'package',
]);

function baseNameOfPath(p) {
  const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return '';
  if (parts.length === 1 && /^[a-zA-Z]:$/.test(parts[0])) return '';
  return parts[parts.length - 1];
}

function sanitizePluginFolderNameUI(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80);
  if (!cleaned || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) return '';
  return cleaned;
}

function loosePluginNameKeyUI(name) {
  return String(name || '').toLowerCase().replace(/[-_\s]+/g, '').replace(/s$/, '');
}

function isDisallowedPluginDirNameUI(cand, outerLoose) {
  if (!cand) return true;
  if (GENERIC_PLUGIN_DIR_NAMES.has(cand.toLowerCase())) return true;
  if (outerLoose && loosePluginNameKeyUI(cand) === outerLoose) return true;
  return false;
}

function extractMeaningfulAncestorUI(srcPath, outerLoose, avoidKeys = []) {
  const avoid = new Set(avoidKeys.filter(Boolean));
  const parts = String(srcPath || '').split(/[\\/]+/).filter(Boolean);
  for (let idx = parts.length - 2, steps = 0; idx >= 0 && steps < 3; idx--, steps++) {
    if (/^[a-zA-Z]:$/.test(parts[idx])) break;
    const seg = sanitizePluginFolderNameUI(parts[idx]);
    const lk = loosePluginNameKeyUI(seg);
    if (seg && !isDisallowedPluginDirNameUI(seg, outerLoose) && !avoid.has(lk)) {
      return seg;
    }
  }
  return '';
}

function computePluginTargetPreviews(plugins, targetDir, selectedSet, pOn) {
  const previews = new Map();
  const cleanTarget = String(targetDir || '').replace(/[\\/]+$/, '');
  if (!cleanTarget) return previews;
  const outerLoose = loosePluginNameKeyUI(baseNameOfPath(cleanTarget));
  const usedNames = new Set();
  const basenameCounts = new Map();

  for (const p of plugins) {
    const b = sanitizePluginFolderNameUI(baseNameOfPath(p.path));
    if (b) basenameCounts.set(b.toLowerCase(), (basenameCounts.get(b.toLowerCase()) || 0) + 1);
    if (isPathInsideBase(cleanTarget, p.path)) {
      const rel = String(p.path).slice(cleanTarget.length).replace(/^[\\/]+/, '').split(/[\\/]+/)[0] || baseNameOfPath(p.path);
      if (rel) usedNames.add(rel.toLowerCase());
    }
  }

  for (const p of plugins) {
    const missing = p.exists === false;
    const alreadyIn = isPathInsideBase(cleanTarget, p.path);
    const shouldAssign = !missing && !alreadyIn && (!pOn || selectedSet.has(p.path));
    if (!shouldAssign) continue;

    const base = sanitizePluginFolderNameUI(baseNameOfPath(p.path));
    const idName = sanitizePluginFolderNameUI(p.id);
    const ancId = extractMeaningfulAncestorUI(p.path, outerLoose, [loosePluginNameKeyUI(idName)]);
    const ancBase = extractMeaningfulAncestorUI(p.path, outerLoose, [loosePluginNameKeyUI(base)]);
    const baseCleanUnique =
      Boolean(base) &&
      !isDisallowedPluginDirNameUI(base, outerLoose) &&
      (basenameCounts.get(base.toLowerCase()) || 0) <= 1 &&
      !usedNames.has(base.toLowerCase());

    const cands = [];
    if (baseCleanUnique) cands.push(base);
    if (!isDisallowedPluginDirNameUI(idName, outerLoose)) cands.push(idName);
    if (!isDisallowedPluginDirNameUI(base, outerLoose)) cands.push(base);
    if (ancId && idName && loosePluginNameKeyUI(ancId) !== loosePluginNameKeyUI(idName)) {
      cands.push(sanitizePluginFolderNameUI(`${ancId}-${idName}`));
    }
    if (ancBase && base && loosePluginNameKeyUI(ancBase) !== loosePluginNameKeyUI(base)) {
      cands.push(sanitizePluginFolderNameUI(`${ancBase}-${base}`));
    }
    const stem = !isDisallowedPluginDirNameUI(idName, outerLoose)
      ? idName
      : (!isDisallowedPluginDirNameUI(base, outerLoose) ? base : (ancId || ancBase || 'bridge-mod'));
    for (const sfx of ['ext', 'mod', 'pkg', 'addon']) cands.push(sanitizePluginFolderNameUI(`${stem}-${sfx}`));
    if (ancId) for (const sfx of ['ext', 'mod', 'pkg']) cands.push(sanitizePluginFolderNameUI(`${ancId}-${sfx}`));

    let chosen = '';
    for (const c of cands) {
      if (c && !isDisallowedPluginDirNameUI(c, outerLoose) && !usedNames.has(c.toLowerCase())) {
        chosen = c;
        break;
      }
    }
    if (!chosen) chosen = `${stem}-mod`;
    usedNames.add(chosen.toLowerCase());
    previews.set(p.path, `${cleanTarget}\\${chosen}`);
  }
  return previews;
}

function renderMigrationPluginsSelectionState() {
  const plugins = state.migrationOverview?.current?.localPlugins || [];
  const targetDir = $('migPluginsTarget')?.value?.trim() || '';
  const pOn = Boolean($('migPluginsCheck')?.checked);

  if (!state.migrationPluginsSelectionInitialized && plugins.length > 0) {
    state.migrationSelectedPlugins = new Set(plugins.filter((p) => p.exists !== false).map((p) => p.path));
    state.migrationPluginsSelectionInitialized = true;
  } else {
    const validSet = new Set(plugins.filter((p) => p.exists !== false).map((p) => p.path));
    for (const p of [...state.migrationSelectedPlugins]) {
      if (!validSet.has(p)) state.migrationSelectedPlugins.delete(p);
    }
  }

  const targetPreviews = computePluginTargetPreviews(plugins, targetDir, state.migrationSelectedPlugins, pOn);

  $('btnMigPluginsToggle').hidden = plugins.length === 0;
  const listEl = $('migPluginsList');
  if (listEl) {
    listEl.hidden = !state.migrationPluginsExpanded || plugins.length === 0;
    listEl.innerHTML = plugins
      .map((p) => {
        const missing = p.exists === false;
        const alreadyIn = Boolean(targetDir && isPathInsideBase(targetDir, p.path));
        const checked = !missing && state.migrationSelectedPlugins.has(p.path);
        const disabled = !pOn || missing;
        const previewDst = targetPreviews.get(p.path) || '';
        const dstLine = previewDst
          ? `<code class="sc-mig-plugin-dst">→ ${escapeHtml(previewDst)}</code>`
          : (pOn && !missing && !checked ? `<code class="sc-mig-plugin-dst" style="color:var(--bp-muted) !important;">（未勾选，保持原位）</code>` : '');
        return `
          <label class="sc-mig-plugin-item${missing ? ' is-disabled' : ''}">
            <input type="checkbox" class="sc-mig-plugin-cb" data-plugin-path="${escapeHtml(p.path)}" data-missing="${missing ? '1' : '0'}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
            <div class="sc-mig-plugin-info">
              <strong>
                <span>${escapeHtml(p.name || p.id)}</span>
                ${p.insideAdminVault ? '<span class="sc-bk-pill">主空间内</span>' : ''}
                ${alreadyIn ? '<span class="sc-bk-pill is-info">已在目标目录</span>' : ''}
                ${missing ? '<span class="sc-bk-pill is-danger">缺失</span>' : ''}
              </strong>
              <code>${escapeHtml(p.path)}</code>
              ${dstLine}
            </div>
          </label>`;
      })
      .join('');

    listEl.querySelectorAll('input.sc-mig-plugin-cb').forEach((cb) => {
      cb.onchange = () => {
        const pPath = cb.dataset.pluginPath;
        if (!pPath) return;
        if (cb.checked) state.migrationSelectedPlugins.add(pPath);
        else state.migrationSelectedPlugins.delete(pPath);
        renderMigrationPluginsSelectionState();
        updateAdminPluginsHint();
        invalidateMigrationPreflight();
      };
    });
  }

  renderMigrationPluginsSelectionSummary();
}

function renderMigrationOverview(data) {
  const cur = data?.current || {};
  const list = Array.isArray(data?.migrations) ? data.migrations : [];
  const plugins = Array.isArray(cur.localPlugins) ? cur.localPlugins : [];

  $('migPortPill').textContent = `Bridge 端口：${cur.bridgePort || '—'}`;
  $('migCurUsersRoot').textContent = cur.usersRoot || '未配置';
  $('migCurSystemDir').textContent = cur.systemDir || '未配置';
  $('migCurSysTag').hidden = !cur.systemDir;
  if (cur.systemDir) {
    $('migCurSysTag').textContent = cur.systemDirIsInsideUsersRoot ? '位于 usersRoot 内' : '独立于 usersRoot 外';
    $('migCurSysTag').className = `sc-bk-pill ${cur.systemDirIsInsideUsersRoot ? '' : 'is-safe'}`;
  }

  $('migCurPluginsSummary').textContent = plugins.length
    ? `${plugins.length} 个（${plugins.slice(0, 3).map((p) => p.name || p.id).join('、')}${plugins.length > 3 ? ' 等' : ''}）`
    : '0 个已登记本地插件';
  $('migCurVaultPath').textContent = cur.vaultPath || '未配置';
  $('migCurBundleRoot').textContent = cur.migrationsRoot || (cur.backupDir ? `${cur.backupDir}\\migrations` : '—');

  $('migCardUsersCur').textContent = cur.usersRoot || '—';
  $('migCardSystemCur').textContent = `${cur.systemDir || '—'}${cur.systemDirIsInsideUsersRoot ? '（当前位于 usersRoot 内）' : '（当前已独立于 usersRoot 外）'}`;
  $('migCardAdminCur').textContent = cur.vaultPath || '—';

  applySuggestedTargetsFromDrives(cur.drives);
  renderMigrationPluginsSelectionState();
  renderMigrationDrives(cur.drives || []);
  updateAdminPluginsHint();

  const pending = getPendingVerifyRecord();
  setBadge('badgeMigration', list.length || (pending ? 1 : 0));

  if (pending) {
    $('migMetaLine').textContent = `⚠ 有待重启验收的迁移任务：${pending.id}，请先完成健康检查。`;
  } else if (list.length > 0) {
    const latest = list[0];
    const stLabel = MIGRATION_STATUS_META[latest.status]?.label || latest.status;
    $('migMetaLine').textContent = `共有 ${list.length} 条迁移记录 · 最近一次：${latest.id}（${stLabel} · ${fmtDate(latest.updatedAt || latest.createdAt)}）`;
  } else {
    $('migMetaLine').textContent = '尚未创建迁移任务。建议先确认目标盘并执行「🔍 迁移预检」。';
  }

  renderMigrationHistory(list);
  updateMigrationActionButtons();
}

function renderMigrationDrives(drives) {
  const wrap = $('migDriveBars');
  if (!wrap) return;
  if (!drives.length) {
    wrap.innerHTML = '';
    return;
  }
  wrap.innerHTML = drives
    .map((d) => {
      const total = Math.max(1, Number(d.totalBytes || 0));
      const free = Math.max(0, Number(d.freeBytes || 0));
      const usedPct = Math.min(100, Math.max(0, Math.round(((total - free) / total) * 100)));
      const freePct = Number(d.freePct ?? (100 - usedPct));
      const tone = freePct < 10 ? 'is-tight' : freePct < 20 ? 'is-warn' : '';
      return `
        <div class="sc-mig-drive-chip" title="${escapeHtml(d.path || d.drive)}：总计 ${formatBytes(total)}，可用 ${formatBytes(free)}">
          <div class="sc-mig-drive-top">
            <strong>💾 ${escapeHtml(d.label || d.drive)}</strong>
            <span>余 ${formatBytes(free)} / ${formatBytes(total)}</span>
          </div>
          <div class="sc-mig-drive-bar">
            <div class="sc-mig-drive-fill ${tone}" style="width:${usedPct}%"></div>
          </div>
        </div>
      `;
    })
    .join('');
}

async function runMigrationPreflightUI() {
  if (state.migrationLoadingPreflight) return;
  const plan = collectMigrationPlanInput();
  if (!plan.migrateUsers && !plan.migratePlugins && !plan.migrateAdmin) {
    bridge.toast('请至少勾选一种要迁移的空间或插件组', { error: true });
    return;
  }
  if (plan.migratePlugins && (!Array.isArray(plan.selectedPlugins) || plan.selectedPlugins.length === 0)) {
    bridge.toast('已启用「迁移本地开发插件」，请至少勾选 1 个插件', { error: true });
    return;
  }
  state.migrationLoadingPreflight = true;
  updateMigrationActionButtons();
  const body = $('migPreflightBody');
  body.innerHTML = `<div class="sc-bk-placeholder"><span class="sc-spinner"></span><strong>正在执行只读迁移预检...</strong><p>统计源目录体积、校验目标盘余量与路径冲突、扫描活跃会话与依赖边界（只读不改文件）。</p></div>`;
  try {
    const res = await bridge.json('migration/preflight', plan);
    state.migrationPreflight = res;
    renderMigrationPreflight(res);
  } catch (e) {
    state.migrationPreflight = null;
    body.innerHTML = `<div class="sc-bk-placeholder"><strong>预检失败</strong><p style="color:var(--sc-danger)">${escapeHtml(e.message || e)}</p></div>`;
  } finally {
    state.migrationLoadingPreflight = false;
    updateMigrationActionButtons();
  }
}

function spaceLabelOf(space) {
  if (space === 'users') return '普通用户空间';
  if (space === 'system') return '账号系统库 (_system)';
  if (space === 'plugins') return '本地插件';
  if (space === 'admin') return '管理员主空间';
  return '全局';
}

function renderMigrationPreflight(r) {
  const body = $('migPreflightBody');
  if (!body || !r) return;

  const blockers = Array.isArray(r.blockers) ? r.blockers : [];
  const warnings = Array.isArray(r.warnings) ? r.warnings : [];
  const autoFixes = Array.isArray(r.autoFixItems) ? r.autoFixItems : [];
  const boundaries = Array.isArray(r.manualBoundaryItems) ? r.manualBoundaryItems : [];
  const live = r.liveStatus || {};

  const blockersHtml = blockers.length
    ? `<div class="sc-danger-box">
        <strong>⛔ 发现 ${blockers.length} 项阻断错误（已禁用「生成冷切换包」与「在线热预同步」，请先修正）：</strong>
        <ul style="margin:6px 0 0;padding-left:18px;display:flex;flex-direction:column;gap:4px;">
          ${blockers.map((b) => `<li><span class="sc-bk-pill is-danger">${escapeHtml(spaceLabelOf(b.space))}</span> ${escapeHtml(b.message)}</li>`).join('')}
        </ul>
      </div>`
    : `<div class="sc-ai-box" style="border-color:rgba(16,185,129,0.45);background:var(--sc-safe-soft)">
        <strong>✅ 预检通过（0 项阻断）</strong>：目标盘空间、路径边界与冲突校验全部合格，可先点「🔄 在线热预同步」或直接「📦 生成冷切换包」。
      </div>`;

  // Space cards (users / plugins / admin)
  const spaceCards = [];
  const renderSpaceSummary = (key, title, sp) => {
    if (!sp?.enabled) return;
    const stats = sp.stats || {};
    const lp = sp.longPaths || {};
    const drv = sp.drive;
    const lpLine = lp.resolvedOver260 > 0
      ? `<span class="sc-bk-pill is-safe">长路径消除 ${lp.resolvedOver260} 条（最长 ${lp.oldMaxLen}→${lp.newMaxLen}）</span>`
      : lp.newOver260 > 0
        ? `<span class="sc-bk-pill is-warn">迁后仍有 ${lp.newOver260} 条 &gt;260 字符（最长 ${lp.newMaxLen}）</span>`
        : lp.newMaxLen
          ? `<span class="sc-bk-pill">最长路径 ${lp.newMaxLen} 字符</span>`
          : '';
    const targetBadge = (sp.targetState?.isKnownPresync || sp.targetState?.hasPresyncMarker)
      ? '<span class="sc-bk-pill is-info">已有预同步增量缓存</span>'
      : sp.targetState?.exists && !sp.targetState?.isEmpty
        ? '<span class="sc-bk-pill is-warn">目标目录非空</span>'
        : '<span class="sc-bk-pill is-safe">目标目录干净可用</span>';
    const drvText = drv ? `目标盘 ${drv.drive} 余 ${formatBytes(drv.freeBytes)}` : '';
    const srcText = key === 'plugins'
      ? `${(sp.moves || []).length} 个本地插件`
      : (sp.source || '—');
    const extraLine = key === 'plugins' && Array.isArray(sp.moves)
      ? `<div class="sc-mig-row-sub">共 ${sp.moves.length} 个插件（其中 ${sp.moves.filter((m) => !m.alreadyAtTarget && m.exists !== false).length} 个需搬迁，${sp.moves.filter((m) => m.insideAdminVault).length} 个原位于管理员主空间内）</div>
         <div class="sc-bk-chips" style="margin-top:5px;">
           ${sp.moves.filter((m) => !m.alreadyAtTarget && m.exists !== false).map((m) => `<span class="sc-bk-chip" title="${escapeHtml(m.src)} → ${escapeHtml(m.dst)}">${escapeHtml(m.name || m.id)} → ${escapeHtml(baseNameOfPath(m.dst))}</span>`).join('')}
         </div>`
      : key === 'users'
        ? `<div class="sc-mig-row-sub">账号系统库策略：${sp.keepSystemDirLocal ? `1A 留原本地（${escapeHtml(sp.newSystemDir || sp.oldSystemDir || '')}）` : `1B 随迁至 ${escapeHtml(sp.newSystemDir || '')}`}</div>`
        : (key === 'admin' && Array.isArray(sp.excludedSubdirs) && sp.excludedSubdirs.length > 0)
          ? `<div class="sc-mig-row-sub">已排除 ${sp.excludedSubdirs.length} 个独立迁走的本地插件子目录</div>`
          : '';

    spaceCards.push(`
      <div class="sc-mig-row">
        <div class="sc-mig-row-main">
          <div>
            <strong>${escapeHtml(title)}</strong>
            ${targetBadge}
            ${lpLine}
          </div>
          <div class="sc-mig-row-sub"><code>${escapeHtml(srcText)}</code> → <code>${escapeHtml(sp.target || '—')}</code></div>
          ${extraLine}
        </div>
        <div style="text-align:right;white-space:nowrap;">
          <strong>${sp.stats ? formatBytes(stats.totalBytes || 0) : '未统计'}</strong>
          <div class="sc-mig-row-sub">${sp.stats ? `${(stats.totalFiles || 0).toLocaleString()} 文件${stats.truncatedByBudget ? '（抽样估算）' : ''}` : '存在阻断项'}</div>
          ${drvText ? `<div class="sc-mig-row-sub">${escapeHtml(drvText)}</div>` : ''}
        </div>
      </div>
    `);
  };

  renderSpaceSummary('users', '普通用户空间', r.spaces?.users);
  renderSpaceSummary('plugins', '本地开发插件', r.spaces?.plugins);
  renderSpaceSummary('admin', '管理员主空间', r.spaces?.admin);

  const liveTurns = Number(live.totalActiveTurns || 0);
  const liveBoxHtml = liveTurns > 0
    ? `<div class="sc-warn-box" style="font-size:12px;">⚡ 当前 Bridge（端口 ${escapeHtml(String(live.port || '—'))}）存在 <strong>${liveTurns}</strong> 个活跃 Agent 会话（liveTurns=${live.liveTurns || 0}, extLiveTurns=${live.extLiveTurns || 0}）。可先在线热预同步，但执行冷切换脚本前务必等待任务完成并完全退出 Bridge。</div>`
    : `<div class="sc-mig-row"><span>🟢 活跃会话检查（端口 ${escapeHtml(String(live.port || '—'))}）</span><span class="sc-bk-pill is-safe">当前 0 个活跃 Agent 任务</span></div>`;

  const warningsHtml = warnings.length
    ? `<div class="sc-mig-group">
        <div class="sc-mig-group-head"><span>⚠️ 预警与路径提示</span><span class="sc-bk-pill">${warnings.length} 条</span></div>
        <div class="sc-mig-group-list">
          ${warnings.map((w) => `
            <div class="sc-mig-row">
              <div class="sc-mig-row-main">
                <span class="sc-bk-pill ${w.severity === 'warn' ? 'is-warn' : 'is-info'}">${escapeHtml(spaceLabelOf(w.space))}</span>
                <span>${escapeHtml(w.message)}</span>
              </div>
            </div>`).join('')}
        </div>
      </div>`
    : '';

  const renderGroupedFixes = () => {
    if (!autoFixes.length) return '';
    return `
      <div class="sc-mig-group">
        <div class="sc-mig-group-head"><span>🛠 冷切换自动修复清单（切换时同步更新并建回滚快照）</span><span class="sc-bk-pill is-safe">${autoFixes.length} 项</span></div>
        <div class="sc-mig-group-list">
          ${autoFixes.map((it) => `
            <div class="sc-mig-row">
              <div class="sc-mig-row-main">
                <div><span class="sc-bk-pill is-info">${escapeHtml(spaceLabelOf(it.space))}</span> <strong>${escapeHtml(it.title)}</strong></div>
                <div class="sc-mig-row-sub">${escapeHtml(it.detail)}</div>
              </div>
              ${it.count !== undefined ? `<span class="sc-bk-pill">${escapeHtml(String(it.count))}</span>` : ''}
            </div>`).join('')}
        </div>
      </div>`;
  };

  const renderBoundaries = () => {
    if (!boundaries.length) return '';
    return `
      <div class="sc-mig-group">
        <div class="sc-mig-group-head"><span>📌 客观边界与迁后手动留意项</span><span class="sc-bk-pill is-warn">${boundaries.length} 项</span></div>
        <div class="sc-mig-group-list">
          ${boundaries.map((it) => {
            const paths = Array.isArray(it.paths) ? it.paths : [];
            const pathsHtml = paths.length
              ? `<div class="sc-mig-row-sub" style="margin-top:4px;max-height:90px;overflow-y:auto;">${paths.map((p) => `<div><code>${escapeHtml(p)}</code></div>`).join('')}</div>`
              : '';
            return `
              <div class="sc-mig-row">
                <div class="sc-mig-row-main">
                  <div><span class="sc-bk-pill ${it.severity === 'warn' ? 'is-warn' : ''}">${escapeHtml(spaceLabelOf(it.space))}</span> <strong>${escapeHtml(it.title)}</strong></div>
                  <div class="sc-mig-row-sub">${escapeHtml(it.detail)}</div>
                  ${pathsHtml}
                </div>
              </div>`;
          }).join('')}
        </div>
      </div>`;
  };

  body.innerHTML = `
    <div class="sc-mig-pre-stack">
      ${blockersHtml}
      <div class="sc-mig-group">
        <div class="sc-mig-group-head"><span>📊 空间体积与目标盘余量核对</span><span class="sc-bk-pill">${spaceCards.length} 个对象</span></div>
        <div class="sc-mig-group-list">${spaceCards.join('')}</div>
      </div>
      ${liveBoxHtml}
      ${warningsHtml}
      ${renderGroupedFixes()}
      ${renderBoundaries()}
    </div>
  `;
}

function showPresyncDoneModal(r = {}, t = {}) {
  const id = r.id || '';
  const copied = Number(r.filesCopied ?? t.copiedFiles ?? t.processedFiles ?? 0);
  const bytes = Number(r.bytesCopied ?? t.copiedBytes ?? t.writtenBytes ?? 0);
  const filesTotal = Number(r.filesTotal ?? copied);
  const bytesTotal = Number(r.bytesTotal ?? bytes);
  const upToDate = Boolean(r.upToDate ?? (copied === 0 && filesTotal > 0));
  const targets = Array.isArray(r.targetSummaries) ? r.targetSummaries : [];

  const statusLine = upToDate
    ? `✅ <strong>目标盘数据已与源目录完全一致！</strong><br>已累计对齐 <strong>${filesTotal.toLocaleString()}</strong> 个文件（${formatBytes(bytesTotal)}），本次新增/变更 <strong>0</strong> 项，无需重复拷贝。`
    : filesTotal > copied && filesTotal > 0
      ? `✅ <strong>在线热预同步已完成！</strong><br>本次新增/变更同步 <strong>${copied.toLocaleString()}</strong> 个文件（${formatBytes(bytes)}），目标盘累计已对齐 <strong>${filesTotal.toLocaleString()}</strong> 个文件（${formatBytes(bytesTotal)}）。`
      : `✅ <strong>在线热预同步已完成！</strong><br>已同步 <strong>${copied.toLocaleString()}</strong> 个文件（${formatBytes(bytes)}）。`;

  const targetsHtml = targets.length
    ? `<div class="sc-field"><label>目标迁移路径</label><div class="sc-dir-chip">${targets.map((s) => `<code>${escapeHtml(s)}</code>`).join('<br>')}</div></div>`
    : '';
  const bundleHtml = r.bundleDir
    ? `<div class="sc-field"><label>冷切换脚本目录（任务 ${escapeHtml(id)}）</label><div class="sc-dir-chip"><code>${escapeHtml(r.bundleDir)}</code></div></div>`
    : '';

  openModal(
    upToDate ? '目标盘已对齐 · 准备最后停服切换' : '在线热预同步完成 · 下一步停服切换',
    `
      <div class="sc-ai-box" style="border-color:rgba(16,185,129,0.45);background:var(--sc-safe-soft)">
        ${statusLine}
      </div>
      ${targetsHtml}
      ${bundleHtml}
      <div class="sc-warn-box">
        <strong>⚠️ 注意：当前尚未切换生效！</strong>「在线热预同步」只负责不停服提前搬运大文件，Bridge 仍在原目录运行。<br><br>
        <strong>完成迁移只需最后 3 步：</strong><br>
        1. 点击左下角「<strong>📂 打开迁移包目录</strong>」，保持资源管理器窗口打开；<br>
        2. 等待活跃会话结束并<strong>彻底退出 Bridge 桌面客户端</strong>；<br>
        3. 双击目录里的 <code>一键执行切换.bat</code>（几十秒切换配置并冻结旧目录），重启 Bridge 后点顶栏「<strong>✅ 一键验收</strong>」即全部完成。
      </div>
    `,
    [
      ...(id ? [{ label: '📂 打开迁移包目录', cls: 'sc-btn-ghost', onClick: () => openMigrationDir(id) }] : []),
      { label: '知道了', cls: 'sc-btn-primary', onClick: closeModal },
    ]
  );
}

async function startMigrationPresyncUI(existingItem = null, triggerBtn = null) {
  if (state.migrationActionBusy) return;
  const existingId = typeof existingItem === 'string' ? existingItem : (existingItem?.id || '');
  const plan = existingId ? (existingItem?.options || null) : collectMigrationPlanInput();
  if (!existingId && !plan.migrateUsers && !plan.migratePlugins && !plan.migrateAdmin) {
    bridge.toast('请至少勾选一种要迁移的空间或插件组', { error: true });
    return;
  }
  if (!existingId && plan.migratePlugins && (!Array.isArray(plan.selectedPlugins) || plan.selectedPlugins.length === 0)) {
    bridge.toast('已启用「迁移本地开发插件」，请至少勾选 1 个插件', { error: true });
    return;
  }
  const payload = existingId
    ? {
        migrationId: existingId,
        ...(plan ? { plan } : {}),
        ...(existingItem?.note !== undefined ? { note: existingItem.note } : {}),
      }
    : { plan, note: $('migNote')?.value?.trim() || '' };

  state.migrationActionBusy = true;
  updateMigrationActionButtons();
  const btn = triggerBtn || $('btnMigPresync');
  const oldBtnText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ 启动预同步...';
  }
  try {
    const res = await bridge.json('migration/presync', payload);
    if (res.reused) {
      bridge.toast('已有正在进行的预同步任务，已接管进度展示');
    } else if (res.reusedBundle && res.migration?.id) {
      bridge.toast(`已复用同目标迁移记录 ${res.migration.id}，正在执行增量预同步...`);
    }
    if (res.task) {
      startTaskPolling(res.task);
    }
    await loadMigrationOverview();
  } catch (e) {
    bridge.toast(e.message || '启动在线热预同步失败', { error: true });
  } finally {
    state.migrationActionBusy = false;
    if (btn && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = oldBtnText;
    }
    updateMigrationActionButtons();
  }
}

async function generateMigrationBundleUI(existingItem = null, triggerBtn = null) {
  if (state.migrationActionBusy) return;
  const existingId = typeof existingItem === 'string' ? existingItem : (existingItem?.id || '');
  const plan = existingId ? (existingItem?.options || null) : collectMigrationPlanInput();
  if (!existingId && !plan.migrateUsers && !plan.migratePlugins && !plan.migrateAdmin) {
    bridge.toast('请至少勾选一种要迁移的空间或插件组', { error: true });
    return;
  }
  if (!existingId && plan.migratePlugins && (!Array.isArray(plan.selectedPlugins) || plan.selectedPlugins.length === 0)) {
    bridge.toast('已启用「迁移本地开发插件」，请至少勾选 1 个插件', { error: true });
    return;
  }
  const payload = existingId
    ? {
        migrationId: existingId,
        ...(plan ? { plan } : {}),
        ...(existingItem?.note !== undefined ? { note: existingItem.note } : {}),
      }
    : { plan, note: $('migNote')?.value?.trim() || '' };

  state.migrationActionBusy = true;
  updateMigrationActionButtons();
  const btn = triggerBtn || $('btnMigGenerate');
  const oldBtnText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = existingId ? '⏳ 刷新脚本包...' : '⏳ 预检并生成中...';
  }
  try {
    const res = await bridge.json('migration/generate', payload);
    if (res.preflight) {
      state.migrationPreflight = res.preflight;
      renderMigrationPreflight(res.preflight);
    }
    const id = res.migration?.id || existingId || '';
    bridge.toast(res.reusedBundle ? `已复用同目标记录并刷新脚本包：${id}` : `冷切换脚本包已生成：${id}`);
    await loadMigrationOverview();

    openModal(
      `冷切换脚本包已就绪 · ${id}`,
      `
        <div class="sc-ai-box" style="border-color:rgba(16,185,129,0.45);background:var(--sc-safe-soft)">
          <strong>✅ 已生成停服冷切换包（零外部依赖，可随时回滚）</strong>
        </div>
        <div class="sc-field">
          <label>迁移包目录</label>
          <div class="sc-dir-chip"><code>${escapeHtml(res.bundleDir || '')}</code></div>
        </div>
        <div class="sc-warn-box">
          <strong>下一步操作：</strong><br>
          1. （可选）先点「🔄 在线热预同步」预先把冷数据增量同步到目标盘；<br>
          2. <strong>完全退出 Bridge 桌面客户端与全部后台会话</strong>；<br>
          3. 打开迁移包目录，双击 <code>一键执行切换.bat</code>；<br>
          4. 重新启动 Bridge，回到维护中心点击「✅ 重启后验收」。
        </div>
      `,
      [
        { label: '📂 打开迁移包目录', cls: 'sc-btn-ghost', onClick: () => openMigrationDir(id) },
        { label: '知道了', cls: 'sc-btn-primary', onClick: closeModal },
      ]
    );
  } catch (e) {
    bridge.toast(e.message || '生成冷切换包失败', { error: true });
  } finally {
    state.migrationActionBusy = false;
    if (btn && btn.isConnected) {
      btn.disabled = false;
      btn.textContent = oldBtnText;
    }
    updateMigrationActionButtons();
  }
}

function renderMigrationHistory(list) {
  const wrap = $('migHistoryList');
  if (!wrap) return;
  if (!list.length) {
    wrap.innerHTML = '<div class="sc-list-empty">当前还没有空间迁移任务记录。选好上方目标目录并完成预检后，点击「📦 生成冷切换包」即可创建。</div>';
    return;
  }

  wrap.innerHTML = list
    .map((m) => {
      const stMeta = MIGRATION_STATUS_META[m.status] || { label: m.status, cls: '' };
      const scopes = [];
      if (m.users?.enabled) scopes.push(`普通用户 → ${m.users.target || '—'}`);
      if (m.plugins?.enabled) scopes.push(`本地插件(${(m.plugins.moves || []).length}) → ${m.plugins.target || '—'}`);
      if (m.admin?.enabled) scopes.push(`管理员空间 → ${m.admin.target || '—'}`);

      const frozenList = Array.isArray(m.frozenDirs) ? m.frozenDirs : [];
      const hasUncleanedFrozen = frozenList.some((f) => !f.cleaned);
      const frozenHtml = frozenList.length
        ? `<div class="sc-mig-frozen-line">冻结旧目录：${frozenList.map((f) => `${escapeHtml(f.frozenDir)}${f.cleaned ? '（已清理）' : (f.exists === false ? '（磁盘已不在）' : '')}`).join(' ｜ ')}</div>`
        : '';

      const preFilesCopied = Number(m.presync?.filesCopied || 0);
      const preBytesCopied = Number(m.presync?.bytesCopied || 0);
      const preFilesTotal = Number(m.presync?.filesTotal || 0);
      const preBytesTotal = Number(m.presync?.bytesTotal || 0);
      let preStatsText = '';
      if (m.presync?.lastRunAt) {
        if (preFilesCopied === 0 && preFilesTotal > 0) {
          preStatsText = `（已全量一致：${preFilesTotal.toLocaleString()} 文件 / ${formatBytes(preBytesTotal)}，本次增量 0）`;
        } else if (preFilesTotal > preFilesCopied && preFilesTotal > 0) {
          preStatsText = `（本次增量 ${preFilesCopied.toLocaleString()} 文件 / ${formatBytes(preBytesCopied)} · 已对齐 ${preFilesTotal.toLocaleString()} 文件 / ${formatBytes(preBytesTotal)}）`;
        } else {
          preStatsText = `（已同步 ${preFilesCopied.toLocaleString()} 文件 / ${formatBytes(preBytesCopied)}）`;
        }
      }
      const preInfo = m.presync?.lastRunAt
        ? ` · 最近预同步：${fmtDate(m.presync.lastRunAt)}${preStatsText}`
        : '';
      const cutInfo = m.cutover?.appliedAt ? ` · 冷切换时间：${fmtDate(m.cutover.appliedAt)}` : '';
      const verInfo = m.cutover?.verifiedAt ? ` · 验收通过：${fmtDate(m.cutover.verifiedAt)}` : '';
      const cleanInfo = m.cutover?.cleanedAt ? ` · 已释放：${formatBytes(m.cutover.freedBytes || 0)}` : '';

      const isPreCutover = m.status === 'draft' || m.status === 'bundle_ready' || m.status === 'presynced';
      const canVerify = m.status === 'cutover_done';
      const canCommit = m.status === 'verified';
      const canCleanup = (m.status === 'verified' || m.status === 'committed') && hasUncleanedFrozen;
      const canDelete = (m.status === 'draft' || m.status === 'bundle_ready' || m.status === 'presynced' || m.status === 'rolled_back' || m.status === 'cleaned') && !hasUncleanedFrozen;

      return `
        <div class="sc-bk-item" data-migid="${escapeHtml(m.id)}">
          <div class="sc-bk-item-main">
            <div class="sc-bk-item-top">
              <span class="sc-bk-item-id">${escapeHtml(m.id)}</span>
              <span class="sc-bk-pill ${stMeta.cls}">${escapeHtml(stMeta.label)}</span>
              ${m.note ? `<span class="sc-bk-pill is-warn">📝 ${escapeHtml(m.note)}</span>` : ''}
            </div>
            <div class="sc-bk-item-meta">
              创建于 ${fmtDate(m.createdAt)}${preInfo}${cutInfo}${verInfo}${cleanInfo}
            </div>
            <div class="sc-mig-frozen-line">${escapeHtml(scopes.join(' ｜ ') || '无迁移动作')}</div>
            ${frozenHtml}
          </div>
          <div class="sc-bk-item-actions">
            <button class="sc-btn sc-btn-ghost sc-btn-sm" data-migact="open">📂 打开迁移包目录</button>
            ${isPreCutover ? '<button class="sc-btn sc-btn-ghost sc-btn-sm" data-migact="presync">🔄 增量预同步</button>' : ''}
            ${isPreCutover ? '<button class="sc-btn sc-btn-ghost sc-btn-sm" data-migact="generate">📦 刷新脚本包</button>' : ''}
            ${canVerify ? '<button class="sc-btn sc-btn-primary sc-btn-sm" data-migact="verify">✅ 重启后验收</button>' : ''}
            ${canCommit ? '<button class="sc-btn sc-btn-ghost sc-btn-sm" data-migact="commit">👍 确认留档</button>' : ''}
            ${canCleanup ? '<button class="sc-btn sc-btn-danger sc-btn-sm" data-migact="cleanup">🗑 释放旧目录</button>' : ''}
            ${canDelete ? '<button class="sc-btn sc-btn-danger sc-btn-sm" data-migact="delete">删除记录</button>' : ''}
          </div>
        </div>
      `;
    })
    .join('');

  wrap.querySelectorAll('.sc-bk-item').forEach((row) => {
    const id = row.dataset.migid;
    const item = list.find((x) => x.id === id);
    row.querySelector('[data-migact="open"]')?.addEventListener('click', () => openMigrationDir(id));
    row.querySelector('[data-migact="presync"]')?.addEventListener('click', (e) => startMigrationPresyncUI(item, e.currentTarget));
    row.querySelector('[data-migact="generate"]')?.addEventListener('click', (e) => generateMigrationBundleUI(item, e.currentTarget));
    row.querySelector('[data-migact="verify"]')?.addEventListener('click', () => verifyMigrationUI(id));
    row.querySelector('[data-migact="commit"]')?.addEventListener('click', (e) => commitMigrationUI(id, e.currentTarget));
    row.querySelector('[data-migact="cleanup"]')?.addEventListener('click', () => openMigrationCleanupModal(item));
    row.querySelector('[data-migact="delete"]')?.addEventListener('click', () => openMigrationDeleteModal(item));
  });
}

async function verifyMigrationUI(id) {
  if (!id) return;
  openModal('正在执行重启后健康检查...', '<div style="padding:20px;text-align:center"><span class="sc-spinner"></span></div>', [
    { label: '关闭', cls: 'sc-btn-ghost', onClick: closeModal },
  ]);
  try {
    const res = await bridge.json('migration/verify', { id });
    const checks = Array.isArray(res.checks) ? res.checks : [];
    const checksHtml = checks
      .map((c) => {
        const passed = typeof c.ok === 'boolean'
          ? c.ok
          : typeof c.passed === 'boolean'
            ? c.passed
            : (c.status !== 'fail' && c.status !== 'error');
        const isWarn = !passed && (c.severity === 'warn' || c.status === 'warn');
        const icon = passed ? '✅' : isWarn ? '⚠️' : '❌';
        const pillCls = passed ? 'is-safe' : isWarn ? 'is-warn' : 'is-danger';
        const pillLabel = passed ? '通过' : isWarn ? '警告' : '异常';
        return `
          <div class="sc-mig-check-row">
            <div>
              <strong>${icon} ${escapeHtml(c.title || c.name || c.id || '检查项')}</strong>
              ${c.detail || c.message ? `<div class="sc-mig-row-sub">${escapeHtml(c.detail || c.message)}</div>` : ''}
            </div>
            <span class="sc-bk-pill ${pillCls}">${pillLabel}</span>
          </div>
        `;
      })
      .join('');

    openModal(
      res.ok ? `✅ 迁移验收通过 · ${id}` : `⚠️ 迁移验收发现异常 · ${id}`,
      `
        <div class="${res.ok ? 'sc-ai-box' : 'sc-danger-box'}" style="${res.ok ? 'border-color:rgba(16,185,129,0.45);background:var(--sc-safe-soft)' : ''}">
          ${res.ok
            ? '所有健康检查均已通过！新路径已稳定生效，旧目录处于安全冻结状态（观察数天后再决定是否释放）。'
            : '部分检查未通过，请根据下方明细排查或停服双击 <code>一键回滚迁移.bat</code> 回滚。'}
        </div>
        <div class="sc-mig-check-list">${checksHtml || '<div class="sc-list-empty">无检查明细</div>'}</div>
      `,
      [{ label: '知道了', cls: 'sc-btn-primary', onClick: closeModal }]
    );

    if (res.ok) {
      bridge.toast(`迁移验收通过：${id}`);
    }
    await loadMigrationOverview();
    await loadState(false);
  } catch (e) {
    openModal('重启后验收失败', `<div class="sc-danger-box">${escapeHtml(e.message || e)}</div>`, [
      { label: '关闭', cls: 'sc-btn-primary', onClick: closeModal },
    ]);
  }
}

async function commitMigrationUI(id, triggerBtn = null) {
  if (!id || state.migrationActionBusy) return;
  state.migrationActionBusy = true;
  updateMigrationActionButtons();
  const oldText = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '⏳ 留档中...';
  }
  try {
    await bridge.json('migration/commit', { id });
    bridge.toast(`已确认留档：${id}`);
    await loadMigrationOverview();
  } catch (e) {
    bridge.toast(e.message || '确认留档失败', { error: true });
  } finally {
    state.migrationActionBusy = false;
    if (triggerBtn && triggerBtn.isConnected) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = oldText;
    }
    updateMigrationActionButtons();
  }
}

function openMigrationCleanupModal(item) {
  if (!item) return;
  const frozen = (item.frozenDirs || []).filter((f) => !f.cleaned);
  if (!frozen.length) {
    bridge.toast('没有需要释放的冻结旧目录');
    return;
  }

  const dirsHtml = frozen
    .map((f) => `<div class="sc-confirm-row"><span>${escapeHtml(f.frozenDir)}</span><span>${escapeHtml(spaceLabelOf(f.kind))}</span></div>`)
    .join('');

  openModal(
    `释放冻结旧目录 · ${item.id}`,
    `
      <div class="sc-danger-box">
        ⚠️ <strong>高危不可逆操作：</strong><br>
        释放以下冻结旧目录后将<strong>无法再通过 <code>一键回滚迁移.bat</code> 回滚到原盘路径</strong>！请务必确认新盘上的业务、插件与会话已连续稳定运行数天且数据完整。
      </div>
      <div class="sc-confirm-list">${dirsHtml}</div>
      <div class="sc-field">
        <label>为防止误操作，请精确输入任务 ID <code>${escapeHtml(item.id)}</code> 进行二次确认：</label>
        <input class="sc-input" id="mMigCleanupConfirm" placeholder="输入 ${escapeHtml(item.id)}">
      </div>
    `,
    [
      { label: '取消', cls: 'sc-btn-ghost', onClick: closeModal },
      {
        label: '确认彻底释放旧目录',
        cls: 'sc-btn-danger',
        onClick: async () => {
          const confirmText = $('mMigCleanupConfirm')?.value?.trim() || '';
          if (confirmText !== item.id) {
            bridge.toast('输入的任务 ID 不匹配，请核对后再确认', { error: true });
            $('mMigCleanupConfirm')?.focus();
            return;
          }
          closeModal();
          try {
            const res = await bridge.json('migration/cleanup-old', { id: item.id, confirmText });
            if (res.task) startTaskPolling(res.task);
            await loadMigrationOverview();
          } catch (e) {
            bridge.toast(e.message || '发起释放旧目录失败', { error: true });
          }
        },
      },
    ]
  );
}

function openMigrationDeleteModal(item) {
  if (!item) return;
  openModal(
    '删除迁移记录与脚本包',
    `<div class="sc-warn-box">确认删除迁移记录 <strong>${escapeHtml(item.id)}</strong> 及其脚本包目录吗？该操作不会影响任何已生效的空间目录或数据。</div>`,
    [
      { label: '取消', cls: 'sc-btn-ghost', onClick: closeModal },
      {
        label: '确认删除记录',
        cls: 'sc-btn-danger',
        onClick: async () => {
          closeModal();
          try {
            await bridge.json('migration/delete-record', { id: item.id });
            bridge.toast(`已删除迁移记录：${item.id}`);
            await loadMigrationOverview();
          } catch (e) {
            bridge.toast(e.message || '删除迁移记录失败', { error: true });
          }
        },
      },
    ]
  );
}

async function openMigrationDir(id) {
  try {
    await bridge.json('migration/open-dir', { id: id || '' });
  } catch (e) {
    bridge.toast(e.message || '打开迁移目录失败', { error: true });
  }
}

init();
