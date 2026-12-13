/**
 * Bridge 空间路径迁移 — 自包含离线冷切换与回滚包生成器
 *
 * 在 `<backupDir>/migrations/<id>/` 下生成 4 个零外部依赖文件：
 *   - migrate-spaces.mjs        （内联 migration-rewriter.mjs 的单文件零依赖 Node ESM 执行器）
 *   - 一键执行切换.bat           （停服后双击执行冷切换，自动定位 Bridge 内置 Node 或系统 Node）
 *   - 一键回滚迁移.bat           （随时停服双击秒级回滚配置与冻结旧目录，绝不删新盘）
 *   - README-空间迁移说明.txt    （离线可读操作与应急回滚手册）
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REWRITER_PATH = path.join(__dirname, 'migration-rewriter.mjs');

function loadInlineRewriterBody() {
  const src = fs.readFileSync(REWRITER_PATH, 'utf8');
  return src
    .split(/\r?\n/)
    // 去掉顶层 node:* import（外层脚本统一导入），并移除 export 关键字以便单文件内联
    .filter((line) => !/^\s*import\s+.*\s+from\s+['"]node:[^'"]+['"];?\s*$/.test(line))
    .map((line) => line.replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|class)\b)/, ''))
    .join('\n');
}

export function generateMigrateScript() {
  const inlineRewriter = loadInlineRewriterBody();

  return `#!/usr/bin/env node
/**
 * Bridge 空间路径迁移 — 离线冷切换 & 一键回滚自包含脚本（零第三方依赖）
 *
 * 用法：
 *   node migrate-spaces.mjs --apply   [--yes] [--force-skip-proc-check] [--bundle <dir>]
 *   node migrate-spaces.mjs --rollback [--yes] [--force-skip-proc-check] [--bundle <dir>]
 *   node migrate-spaces.mjs --status  [--bundle <dir>]
 *
 * 安全原则：
 *   1. 默认强制确认 Bridge 端口、桌面壳、agy/claude/browser-profile 等进程完全退出，并对源目录执行独占重命名探针；
 *   2. robocopy 过滤规则全部传完整绝对路径，绝不误伤成员或管理员子项目内部的 node_modules / package.json；
 *   3. 1A 策略（_system 留本地 C 盘）采用同盘原子改名：oldUsers -> frozen -> mkdir oldUsers -> frozen/_system -> oldSystem；
 *   4. 旧目录一律同盘原子改名冻结（*.migrated-*）绝不直删，新盘在回滚时也绝不删除；
 *   5. 全程不使用 shell:true，兼容 Node 24（无 DEP0190 警告）。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __scriptFile = fileURLToPath(import.meta.url);
const __scriptDir = path.dirname(__scriptFile);

const C = {
  reset: '\\x1b[0m',
  bold: '\\x1b[1m',
  dim: '\\x1b[2m',
  green: '\\x1b[32m',
  yellow: '\\x1b[33m',
  red: '\\x1b[31m',
  cyan: '\\x1b[36m',
};

// ============================================================================
// 内联模块：migration-rewriter.mjs（与维护中心插件单一真源对齐）
// ============================================================================
${inlineRewriter}
// ============================================================================
// 离线冷切换与回滚主流程
// ============================================================================

function parseCliArgs(argv) {
  const opts = {
    action: '',
    yes: false,
    forceSkipProcCheck: false,
    bundleDir: __scriptDir,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.action = 'apply';
    else if (a === '--rollback') opts.action = 'rollback';
    else if (a === '--status') opts.action = 'status';
    else if (a === '--yes' || a === '-y') opts.yes = true;
    else if (a === '--force-skip-proc-check') opts.forceSkipProcCheck = true;
    else if (a === '--bundle' && argv[i + 1]) opts.bundleDir = normPath(argv[++i]);
  }
  return opts;
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return x.toFixed(x >= 100 ? 0 : x >= 10 ? 1 : 2) + ' ' + u[i];
}

function dateTagNow() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return \`\${y}\${m}\${day}\`;
}

function uniqueFrozenPath(srcDir, suffix) {
  const base = \`\${normPath(srcDir)}.migrated-\${suffix}\`;
  if (!fs.existsSync(toFsPath(base))) return base;
  for (let i = 2; i < 100; i++) {
    const cand = \`\${base}-\${i}\`;
    if (!fs.existsSync(toFsPath(cand))) return cand;
  }
  return \`\${base}-\${Date.now()}\`;
}

function isPortListening(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const sock = net.createConnection({ port, host });
    const finish = (v) => { try { sock.destroy(); } catch {} resolve(v); };
    sock.setTimeout(700);
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.once('timeout', () => finish(false));
  });
}

function resolveBridgePort(plan) {
  const dataRoot = plan?.paths?.dataRoot || plan?.bridge?.dataRoot || '';
  const cfg = dataRoot ? readJsonSafe(path.join(dataRoot, 'config.json'), {}) : {};
  const raw = process.env.BRIDGE_SERVER_PORT || process.env.PORT || cfg?.port || plan?.bridgePort || plan?.bridge?.port || 8787;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 8787;
}

async function detectRunningConflicts(plan) {
  const conflicts = [];
  const port = resolveBridgePort(plan);
  if (await isPortListening(port)) {
    conflicts.push(\`Bridge HTTP 端口 127.0.0.1:\${port} 仍在监听（请先完全退出 Bridge 桌面客户端与服务端）\`);
  }

  if (IS_WIN) {
    // 1. 快速检查 tasklist（零 shell:true）
    const tl = spawnSync('tasklist.exe', ['/FO', 'CSV', '/NH'], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 6000,
    });
    if (tl.status === 0 && tl.stdout) {
      const lines = tl.stdout.split(/\\r?\\n/).filter(Boolean);
      const bridgeClientPids = [];
      for (const line of lines) {
        const m = /^"([^"]+)","(\\d+)"/.exec(line.trim());
        if (!m) continue;
        const img = m[1].toLowerCase();
        if (img === 'bridge-client.exe') bridgeClientPids.push(m[2]);
      }
      if (bridgeClientPids.length) {
        conflicts.push(\`检测到 Bridge 桌面客户端进程仍在运行（bridge-client.exe, PID: \${bridgeClientPids.join(', ')}）\`);
      }
    }

    // 2. 精确检查命令行占用相关目录的 node / agy / claude / browser-profile 进程（忽略自身 PID）
    const psScript = [
      '$ErrorActionPreference="SilentlyContinue";',
      '$self=' + process.pid + ';',
      '$procs=Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $self -and $_.Name -match "^(node|agy|claude|msedge|chrome|cloudflared)\\\\.exe$" };',
      'foreach($p in $procs){',
      '  $cmd=[string]$p.CommandLine;',
      '  if($cmd -match "bridge-client|server\\\\.mjs|server-run\\\\.mjs|browser-profile|daemon-cwd|agy\\\\b|claude-code|\\\\.claude"){',
      '    Write-Output ($p.Name + "|" + $p.ProcessId + "|" + ($cmd.Substring(0,[Math]::Min(160,$cmd.Length))))',
      '  }',
      '}',
    ].join(' ');
    const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8000,
    });
    if (ps.status === 0 && ps.stdout && ps.stdout.trim()) {
      for (const line of ps.stdout.trim().split(/\\r?\\n/)) {
        const [name, pid] = line.split('|');
        if (name && pid) {
          conflicts.push(\`检测到相关后台进程：\${name} (PID \${pid})\`);
        }
      }
    }
  }
  return conflicts;
}

function exclusiveRenameProbe(dirPath, label) {
  const norm = normPath(dirPath);
  if (!fs.existsSync(toFsPath(norm))) {
    throw new Error(\`源目录不存在（\${label}）：\${norm}\`);
  }
  const probe = \`\${norm}.__bridge_lockprobe_\${process.pid}\`;
  try {
    fs.renameSync(toFsPath(norm), toFsPath(probe));
  } catch (e) {
    throw new Error(\`源目录存在文件句柄占用锁，无法独占切换（\${label}：\${norm}，错误：\${e?.code || e?.message}）。请关闭所有占用该目录的终端、编辑器或后台进程后重试。\`);
  }
  try {
    fs.renameSync(toFsPath(probe), toFsPath(norm));
  } catch (e) {
    throw new Error(\`致命：锁探针回改名失败（\${probe} -> \${norm}）：\${e?.message || e}\`);
  }
}

function runRobocopySync(src, dst, { excludeDirs = [], excludeFiles = [], logFile = '' } = {}) {
  const normSrc = normPath(src);
  const normDst = normPath(dst);
  fs.mkdirSync(toFsPath(normDst), { recursive: true });

  const args = [
    normSrc,
    normDst,
    '/E',
    '/COPY:DAT',
    '/DCOPY:DAT',
    '/SL',
    '/R:2',
    '/W:3',
    '/MT:16',
    '/NFL',
    '/NDL',
    '/NP',
  ];

  // 浏览器缓存系统联接（深层防环）+ 全部由调用方传入的精确完整绝对路径目录排除
  const xdList = ['INetCache', 'Content.IE5', ...excludeDirs.map((d) => normPath(d)).filter(Boolean)];
  if (xdList.length) {
    args.push('/XD', ...xdList);
  }
  // 必须仅传完整绝对路径，绝不传裸 package.json / package-lock.json
  const xfList = excludeFiles.map((f) => normPath(f)).filter(Boolean);
  if (xfList.length) {
    args.push('/XF', ...xfList);
  }
  if (logFile) {
    args.push(\`/UNILOG:\${normPath(logFile)}\`);
  }

  const res = spawnSync('robocopy.exe', args, {
    shell: false,
    windowsHide: false,
    stdio: logFile ? 'pipe' : 'inherit',
  });
  if (res.error) {
    throw new Error(\`调用 robocopy.exe 失败：\${res.error.message}\`);
  }
  const code = res.status == null ? 16 : Number(res.status);
  if (!Number.isFinite(code) || code >= 8) {
    throw new Error(\`robocopy 同步失败（退出码 \${code}）：\${normSrc} -> \${normDst}\${logFile ? '（详见日志 ' + logFile + '）' : ''}\`);
  }
  return { exitCode: code };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(toFsPath(filePath), 'r');
  try {
    const buf = Buffer.alloc(65536);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function collectInventory(rootDir, { excludeDirKeys = new Set(), excludeFileKeys = new Set() } = {}) {
  const normRoot = normPath(rootDir);
  let files = 0;
  let bytes = 0;
  let symlinks = 0;
  const candidates = []; // 用于抽样 SHA-256

  function walk(cur) {
    let ents;
    try {
      ents = fs.readdirSync(toFsPath(cur), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const full = path.join(cur, e.name);
      const lowName = e.name.toLowerCase();
      if (lowName === 'inetcache' || lowName === 'content.ie5') continue;
      const key = foldPath(full);
      if (e.isSymbolicLink()) {
        if (!excludeDirKeys.has(key) && !excludeFileKeys.has(key)) symlinks += 1;
        continue;
      }
      if (e.isDirectory()) {
        if (excludeDirKeys.has(key)) continue;
        walk(full);
      } else if (e.isFile()) {
        if (excludeFileKeys.has(key)) continue;
        let sz = 0;
        try { sz = fs.statSync(toFsPath(full)).size; } catch {}
        files += 1;
        bytes += sz;
        if (sz <= 16 * 1024 * 1024) {
          const rel = path.relative(normRoot, full);
          const priority = /\\.(json|mjs|js|md)$/i.test(e.name) ? 1 : 0;
          candidates.push({ rel, size: sz, priority });
        }
      }
    }
  }

  walk(normRoot);
  return { files, bytes, symlinks, candidates };
}

function verifyCopyIntegrity(src, dst, { excludeDirs = [], excludeFiles = [], label = '' } = {}) {
  const normSrc = normPath(src);
  const normDst = normPath(dst);
  const exDirKeys = new Set(excludeDirs.map((d) => foldPath(d)).filter(Boolean));
  const exFileKeys = new Set(excludeFiles.map((f) => foldPath(f)).filter(Boolean));

  const srcInv = collectInventory(normSrc, { excludeDirKeys: exDirKeys, excludeFileKeys: exFileKeys });
  const dstInv = collectInventory(normDst);

  if (dstInv.files < srcInv.files) {
    throw new Error(\`校验失败（\${label}）：目标文件数（\${dstInv.files}）少于源文件数（\${srcInv.files}）\`);
  }

  // 抽样最多 24 个文件校验 SHA-256（优先覆盖子项目关键配置文件 + 均匀分布文件）
  const priorityList = srcInv.candidates.filter((c) => c.priority === 1);
  const normalList = srcInv.candidates.filter((c) => c.priority === 0);
  const picked = [];
  const pickEvenly = (arr, max) => {
    if (!arr.length || max <= 0) return;
    if (arr.length <= max) { picked.push(...arr); return; }
    const step = arr.length / max;
    for (let i = 0; i < max; i++) picked.push(arr[Math.floor(i * step)]);
  };
  pickEvenly(priorityList, 12);
  pickEvenly(normalList, 12);

  let verifiedHashes = 0;
  for (const item of picked) {
    const sf = path.join(normSrc, item.rel);
    const df = path.join(normDst, item.rel);
    if (!fs.existsSync(toFsPath(df))) {
      throw new Error(\`校验失败（\${label}）：抽样文件在目标缺失：\${item.rel}\`);
    }
    const h1 = sha256File(sf);
    const h2 = sha256File(df);
    if (h1 !== h2) {
      throw new Error(\`校验失败（\${label}）：SHA-256 不一致：\${item.rel}\`);
    }
    verifiedHashes += 1;
  }

  return {
    srcFiles: srcInv.files,
    dstFiles: dstInv.files,
    srcBytes: srcInv.bytes,
    dstBytes: dstInv.bytes,
    symlinks: srcInv.symlinks,
    verifiedHashes,
  };
}

function loadState(statePath, plan, bundleDir) {
  const existing = readJsonSafe(statePath, null);
  if (existing && typeof existing === 'object') return existing;
  return {
    schemaVersion: 1,
    id: plan.id,
    status: 'bundle_ready',
    createdAt: plan.createdAt || Date.now(),
    updatedAt: Date.now(),
    note: plan.note || '',
    bundleDir: normPath(bundleDir),
    options: plan.options || {},
    users: plan.users || { enabled: false },
    plugins: plan.plugins || { enabled: false, moves: [] },
    admin: plan.admin || { enabled: false },
    presync: { status: 'idle', lastRunAt: 0, filesCopied: 0, bytesCopied: 0, durationMs: 0, error: '' },
    cutover: { appliedAt: 0, rolledBackAt: 0, verifiedAt: 0, committedAt: 0, cleanedAt: 0, freedBytes: 0, summary: null, rewrites: null },
    frozenDirs: [],
    history: [],
  };
}

function restoreFrozenDirsList(frozenDirs, log = console.log) {
  const restored = [];
  const warnings = [];
  for (const item of [...(frozenDirs || [])].reverse()) {
    if (!item || !item.frozenDir || !item.source) continue;
    const frozenDir = normPath(item.frozenDir);
    const source = normPath(item.source);
    if (!fs.existsSync(toFsPath(frozenDir))) {
      warnings.push(\`冻结目录不存在，跳过恢复：\${frozenDir}\`);
      continue;
    }
    if (item.kind === 'users' && item.keepSystemDirLocal && item.oldSystemInOldUsers) {
      const oldSys = normPath(item.oldSystemDir || path.join(source, '_system'));
      const relSys = item.relSystemSubdir || path.relative(source, oldSys) || '_system';
      const targetSysInFrozen = path.join(frozenDir, relSys);
      if (fs.existsSync(toFsPath(oldSys))) {
        if (fs.existsSync(toFsPath(targetSysInFrozen))) {
          throw new Error(\`回滚冲突：冻结目录内已存在账号库目录（\${targetSysInFrozen}），请人工核查后再恢复\`);
        }
        fs.mkdirSync(toFsPath(path.dirname(targetSysInFrozen)), { recursive: true });
        fs.renameSync(toFsPath(oldSys), toFsPath(targetSysInFrozen));
      }
      if (fs.existsSync(toFsPath(source))) {
        const rem = fs.readdirSync(toFsPath(source));
        if (rem.length > 0) {
          throw new Error(\`回滚中止：原用户根非空（\${source} 含 \${rem.join(', ')}），无法安全还原冻结目录\`);
        }
        fs.rmdirSync(toFsPath(source));
      }
      fs.renameSync(toFsPath(frozenDir), toFsPath(source));
      restored.push({ kind: item.kind, restoredTo: source });
      log(\`  [回滚] 1A 账号库归位并还原旧目录：\${frozenDir} -> \${source}\`);
    } else {
      if (fs.existsSync(toFsPath(source))) {
        throw new Error(\`回滚中止：原路径已存在（\${source}），无法覆写还原冻结目录 \${frozenDir}\`);
      }
      fs.renameSync(toFsPath(frozenDir), toFsPath(source));
      restored.push({ kind: item.kind, pluginId: item.pluginId || '', restoredTo: source });
      log(\`  [回滚] 还原旧目录：\${frozenDir} -> \${source}\`);
    }
  }
  return { restored, warnings };
}

async function runApply(opts, plan, state, statePath, bundleDir) {
  console.log('');
  console.log(C.bold + C.cyan + '============================================================' + C.reset);
  console.log(C.bold + C.cyan + '  Bridge 空间路径迁移 · 停服冷切换执行器' + C.reset);
  console.log(C.bold + C.cyan + '============================================================' + C.reset);
  console.log(\`  任务 ID : \${plan.id}\`);
  if (plan.users?.enabled) {
    console.log(\`  [普通用户空间] \${plan.users.source}  -->  \${plan.users.target}\`);
    console.log(\`    _system 策略: \${plan.users.keepSystemDirLocal ? '1A 保留原本地盘 (' + plan.users.newSystemDir + ')' : '1B 随用户空间迁往新盘'}\`);
  }
  if (plan.plugins?.enabled) {
    const activeMoves = (plan.plugins.moves || []).filter((m) => !m.alreadyAtTarget);
    console.log(\`  [本地开发插件] \${activeMoves.length} 个插件  -->  \${plan.plugins.target}\`);
  }
  if (plan.admin?.enabled) {
    console.log(\`  [管理员主空间] \${plan.admin.source}  -->  \${plan.admin.target}\`);
  }
  console.log('');

  if (['cutover_done', 'verified', 'committed', 'cleaned'].includes(state.status)) {
    throw new Error(\`当前迁移任务状态已是 "\${state.status}"，禁止重复执行切换。如需恢复请运行 --rollback。\`);
  }

  let rl = null;
  const ask = async (q) => {
    if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return (await rl.question(q)).trim();
  };

  try {
    // 1. 停服与进程检测
    if (!opts.forceSkipProcCheck) {
      while (true) {
        const conflicts = await detectRunningConflicts(plan);
        if (!conflicts.length) break;
        console.log(C.yellow + '  [等待停服] 检测到以下 Bridge 或关联进程仍在运行：' + C.reset);
        for (const c of conflicts) console.log('    - ' + c);
        if (opts.yes) {
          throw new Error('非交互模式下检测到进程未退出，拒绝热切。请先完全退出 Bridge 客户端与相关进程。');
        }
        const ans = await ask('\\n  请先彻底退出 Bridge 托盘与相关进程，然后按回车重新检测（输入 q 取消）: ');
        if (/^q$/i.test(ans)) {
          console.log('已取消切换，未改动任何文件。');
          return;
        }
      }
      console.log(C.green + '  [OK] 进程与端口已完全静默。' + C.reset);
    } else {
      console.log(C.yellow + '  [跳过] 已按 --force-skip-proc-check 跳过全局进程/端口检测。' + C.reset);
    }

    if (!opts.yes) {
      const confirm = await ask('\\n  确认开始执行最终增量同步、校验并原子切换配置？[y/N]: ');
      if (!/^y$/i.test(confirm)) {
        console.log('已取消切换，未改动任何文件。');
        return;
      }
    }

    const usersEnabled = Boolean(plan.users?.enabled);
    const adminEnabled = Boolean(plan.admin?.enabled);
    const rawPluginMoves = plan.plugins?.enabled && Array.isArray(plan.plugins.moves) ? plan.plugins.moves : [];
    const missingPlugins = rawPluginMoves.filter((m) => m && m.exists === false);
    if (missingPlugins.length) {
      console.log(C.yellow + \`  [提示] 跳过 \${missingPlugins.length} 个源目录不存在的失效本地插件：\${missingPlugins.map((m) => m.id || m.src).join(', ')}\` + C.reset);
    }
    const pluginMoves = rawPluginMoves
      .filter((m) => m && m.exists !== false && !m.alreadyAtTarget && m.src && m.dst && foldPath(m.src) !== foldPath(m.dst))
      .map((m) => ({ ...m, src: normPath(m.src), dst: normPath(m.dst) }));
    const pluginsEnabled = pluginMoves.length > 0;

    // 1A -> 1B 对称迁移判定：原 _system 在 usersRoot 之外，且本次选择 1B 迁入新盘
    const oldSysDir = usersEnabled ? normPath(plan.users.oldSystemDir || path.join(plan.users.source, '_system')) : '';
    const newSysDir = usersEnabled
      ? normPath(plan.users.newSystemDir || (plan.users.keepSystemDirLocal ? oldSysDir : path.join(plan.users.target, '_system')))
      : '';
    const migrateExternalSystem = Boolean(
      usersEnabled &&
      !plan.users.keepSystemDirLocal &&
      !plan.users.oldSystemInOldUsers &&
      oldSysDir &&
      newSysDir &&
      foldPath(oldSysDir) !== foldPath(newSysDir)
    );

    if (!usersEnabled && !adminEnabled && !pluginsEnabled) {
      throw new Error('迁移计划未启用任何需要搬移的空间或插件。');
    }

    // 2. 独占重命名探针（确认零文件句柄占用）
    console.log('\\n[步骤 1/5] 源目录独占句柄锁探针校验…');
    if (usersEnabled) exclusiveRenameProbe(plan.users.source, '普通用户空间');
    if (migrateExternalSystem) exclusiveRenameProbe(oldSysDir, '独立账号库 _system');
    for (const pm of pluginMoves) {
      if (!adminEnabled || !pm.insideAdminVault) {
        exclusiveRenameProbe(pm.src, \`本地插件 \${pm.id || path.basename(pm.src)}\`);
      }
    }
    if (adminEnabled) exclusiveRenameProbe(plan.admin.source, '管理员主空间');
    console.log(C.green + '  [OK] 所有源目录均无句柄占用锁。' + C.reset);

    // 3. 最终增量同步 + 完整性校验
    console.log('\\n[步骤 2/5] 执行最终增量 robocopy 同步与完整性校验…');
    const verifyStats = { users: null, system: null, plugins: [], admin: null };
    const logsDir = path.join(bundleDir, 'logs');
    fs.mkdirSync(toFsPath(logsDir), { recursive: true });

    if (usersEnabled) {
      const exDirs = [];
      const exFiles = [];
      if (plan.users.keepSystemDirLocal && plan.users.oldSystemInOldUsers) {
        exDirs.push(oldSysDir);
      }
      if (plan.users.excludeUsersRootNodeModules) {
        exDirs.push(path.join(plan.users.source, 'node_modules'));
        exFiles.push(path.join(plan.users.source, 'package.json'));
        exFiles.push(path.join(plan.users.source, 'package-lock.json'));
      }
      console.log(\`  同步普通用户空间：\${plan.users.source} -> \${plan.users.target}\`);
      runRobocopySync(plan.users.source, plan.users.target, {
        excludeDirs: exDirs,
        excludeFiles: exFiles,
        logFile: path.join(logsDir, 'robocopy-users.log'),
      });
      verifyStats.users = verifyCopyIntegrity(plan.users.source, plan.users.target, {
        excludeDirs: exDirs,
        excludeFiles: exFiles,
        label: '普通用户空间',
      });
      console.log(C.green + \`  [OK] 普通用户空间校验通过：文件 \${verifyStats.users.srcFiles} -> \${verifyStats.users.dstFiles}（\${fmtBytes(verifyStats.users.dstBytes)}），抽检 SHA-256 \${verifyStats.users.verifiedHashes} 项一致。\` + C.reset);

      if (migrateExternalSystem) {
        console.log(\`  同步独立账号库（1B）：\${oldSysDir} -> \${newSysDir}\`);
        runRobocopySync(oldSysDir, newSysDir, {
          logFile: path.join(logsDir, 'robocopy-system.log'),
        });
        verifyStats.system = verifyCopyIntegrity(oldSysDir, newSysDir, {
          label: '独立账号库 _system',
        });
        console.log(C.green + \`  [OK] 独立账号库校验通过：文件 \${verifyStats.system.srcFiles} -> \${verifyStats.system.dstFiles}，抽检 SHA-256 \${verifyStats.system.verifiedHashes} 项一致。\` + C.reset);
      }
    }

    if (pluginsEnabled) {
      for (const pm of pluginMoves) {
        console.log(\`  同步本地插件 [\${pm.id}]：\${pm.src} -> \${pm.dst}\`);
        runRobocopySync(pm.src, pm.dst, {
          logFile: path.join(logsDir, \`robocopy-plugin-\${String(pm.id || 'p').replace(/[^a-zA-Z0-9_-]/g, '_')}.log\`),
        });
        const pv = verifyCopyIntegrity(pm.src, pm.dst, { label: \`插件 \${pm.id}\` });
        verifyStats.plugins.push({ id: pm.id, ...pv });
        console.log(C.green + \`  [OK] 插件 [\${pm.id}] 校验通过：文件 \${pv.srcFiles} -> \${pv.dstFiles}，抽检 SHA-256 \${pv.verifiedHashes} 项一致。\` + C.reset);
      }
    }

    if (adminEnabled) {
      const exDirs = (plan.admin.excludedSubdirs || []).map((d) => normPath(d)).filter(Boolean);
      console.log(\`  同步管理员主空间：\${plan.admin.source} -> \${plan.admin.target}\`);
      if (exDirs.length) console.log(\`    （排除已独立迁移插件目录 \${exDirs.length} 个）\`);
      runRobocopySync(plan.admin.source, plan.admin.target, {
        excludeDirs: exDirs,
        logFile: path.join(logsDir, 'robocopy-admin.log'),
      });
      verifyStats.admin = verifyCopyIntegrity(plan.admin.source, plan.admin.target, {
        excludeDirs: exDirs,
        label: '管理员主空间',
      });
      console.log(C.green + \`  [OK] 管理员主空间校验通过：文件 \${verifyStats.admin.srcFiles} -> \${verifyStats.admin.dstFiles}（\${fmtBytes(verifyStats.admin.dstBytes)}），抽检 SHA-256 \${verifyStats.admin.verifiedHashes} 项一致。\` + C.reset);
    }

    // 4. 原子冻结旧目录（严格按 1A 顺序，绝不直删）
    console.log('\\n[步骤 3/5] 原子改名冻结旧目录（严禁直删，保留秒级回滚能力）…');
    const dTag = dateTagNow();
    const shortId = String(plan.id || '').slice(-4).replace(/[^a-zA-Z0-9]/g, '') || 'mig';
    const frozenDirs = [];
    const rollbackDir = path.join(bundleDir, 'rollback-configs');
    // 清理上次失败尝试可能残留的旧 rollback-configs，保证本次切换快照干净独立
    if (fs.existsSync(toFsPath(rollbackDir))) {
      fs.rmSync(toFsPath(rollbackDir), { recursive: true, force: true });
    }

    try {
      if (usersEnabled) {
        const oldUsers = normPath(plan.users.source);
        const newUsers = normPath(plan.users.target);
        const oldSys = oldSysDir;
        const relSys = plan.users.oldSystemInOldUsers ? (path.relative(oldUsers, oldSys) || '_system') : '_system';
        const frozenUsers = uniqueFrozenPath(oldUsers, dTag);

        if (plan.users.keepSystemDirLocal && plan.users.oldSystemInOldUsers) {
          // 严格 1A 顺序：rename(oldUsers, frozen) -> mkdir(oldUsers) -> rename(frozen/<relSys>, oldSystemDir)
          fs.renameSync(toFsPath(oldUsers), toFsPath(frozenUsers));
          const sysInFrozen = path.join(frozenUsers, relSys);
          try {
            fs.mkdirSync(toFsPath(path.dirname(oldSys)), { recursive: true });
            if (fs.existsSync(toFsPath(sysInFrozen))) {
              fs.renameSync(toFsPath(sysInFrozen), toFsPath(oldSys));
            }
          } catch (e1a) {
            // 1A 内部失败立即原地复原
            try {
              if (fs.existsSync(toFsPath(oldSys))) {
                fs.mkdirSync(toFsPath(path.dirname(sysInFrozen)), { recursive: true });
                fs.renameSync(toFsPath(oldSys), toFsPath(sysInFrozen));
              }
              if (fs.existsSync(toFsPath(oldUsers)) && fs.readdirSync(toFsPath(oldUsers)).length === 0) fs.rmdirSync(toFsPath(oldUsers));
              fs.renameSync(toFsPath(frozenUsers), toFsPath(oldUsers));
            } catch {}
            throw e1a;
          }
          console.log(\`  [1A] 已冻结旧用户目录：\${frozenUsers}，并原地保留账号库：\${oldSys}\`);
        } else {
          fs.renameSync(toFsPath(oldUsers), toFsPath(frozenUsers));
          console.log(\`  [冻结] 旧用户目录：\${frozenUsers}\`);
        }
        frozenDirs.push({
          kind: 'users',
          source: oldUsers,
          target: newUsers,
          frozenDir: frozenUsers,
          cleaned: false,
          keepSystemDirLocal: Boolean(plan.users.keepSystemDirLocal),
          oldSystemInOldUsers: Boolean(plan.users.oldSystemInOldUsers),
          oldSystemDir: oldSys,
          relSystemSubdir: relSys,
        });

        if (migrateExternalSystem) {
          const frozenSys = uniqueFrozenPath(oldSys, dTag);
          fs.renameSync(toFsPath(oldSys), toFsPath(frozenSys));
          frozenDirs.push({
            kind: 'system',
            source: oldSys,
            target: newSysDir,
            frozenDir: frozenSys,
            cleaned: false,
          });
          console.log(\`  [1B] 已冻结原外部账号库：\${frozenSys}\`);
        }
      }

      if (pluginsEnabled) {
        for (const pm of pluginMoves) {
          if (adminEnabled && pm.insideAdminVault) {
            console.log(\`  [冻结] 插件 [\${pm.id}] 位于管理员空间内，将随管理员目录整体冻结\`);
            continue;
          }
          const frozenPlug = uniqueFrozenPath(pm.src, \`\${dTag}-\${shortId}\`);
          fs.renameSync(toFsPath(pm.src), toFsPath(frozenPlug));
          frozenDirs.push({
            kind: 'plugins',
            pluginId: pm.id || path.basename(pm.src),
            source: pm.src,
            target: pm.dst,
            frozenDir: frozenPlug,
            cleaned: false,
          });
          console.log(\`  [冻结] 旧插件目录 [\${pm.id}]：\${frozenPlug}\`);
        }
      }

      if (adminEnabled) {
        const oldAdmin = normPath(plan.admin.source);
        const newAdmin = normPath(plan.admin.target);
        const frozenAdmin = uniqueFrozenPath(oldAdmin, dTag);
        fs.renameSync(toFsPath(oldAdmin), toFsPath(frozenAdmin));
        frozenDirs.push({
          kind: 'admin',
          source: oldAdmin,
          target: newAdmin,
          frozenDir: frozenAdmin,
          cleaned: false,
        });
        console.log(\`  [冻结] 旧管理员目录：\${frozenAdmin}\`);
      }

      // 5. 写入配置与索引改写（含 rollback-configs 快照）
      console.log('\\n[步骤 4/5] 原子切换 Bridge 配置、项目表与索引…');
      const recorderPre = createRollbackRecorder(rollbackDir);
      recorderPre.setFrozenDirs(frozenDirs);
      recorderPre.save();

      const { summary: rewriteSummary } = applyMigrationRewrites(plan, {
        rollbackDir,
        runGitRepair: true,
        log: console.log,
      });

      // 确保 frozenDirs 写入最终 manifest
      const recorderPost = createRollbackRecorder(rollbackDir);
      recorderPost.setFrozenDirs(frozenDirs);
      recorderPost.save();

      // 6. 持久化 state.json
      console.log('\\n[步骤 5/5] 写入迁移状态 state.json…');
      const now = Date.now();
      state.status = 'cutover_done';
      state.updatedAt = now;
      state.frozenDirs = frozenDirs;
      state.cutover = {
        ...(state.cutover || {}),
        appliedAt: now,
        summary: { verifyStats, updatedFilesCount: rewriteSummary.updatedFiles.length, warningsCount: rewriteSummary.warnings.length },
        rewrites: rewriteSummary,
      };
      state.history = Array.isArray(state.history) ? state.history : [];
      state.history.push({ at: now, action: 'cutover_apply', status: 'cutover_done', updatedFiles: rewriteSummary.updatedFiles.length });
      atomicWriteJson(statePath, state, 2);

      console.log('');
      console.log(C.bold + C.green + '============================================================' + C.reset);
      console.log(C.bold + C.green + '  冷切换已全部完成！' + C.reset);
      console.log(C.bold + C.green + '============================================================' + C.reset);
      console.log(\`  已更新配置文件 : \${rewriteSummary.updatedFiles.length} 个\`);
      if (usersEnabled) {
        console.log(\`  已改写成员空间 : \${rewriteSummary.memberStats.processedMembers} 个账号（会话目录改名 \${rewriteSummary.memberStats.renamedDirs}，配置重写 \${rewriteSummary.memberStats.rewrittenFiles}）\`);
      }
      if (rewriteSummary.warnings.length) {
        console.log(C.yellow + \`  提示/告警 (\${rewriteSummary.warnings.length} 条)：\` + C.reset);
        for (const w of rewriteSummary.warnings.slice(0, 15)) console.log('    - ' + w);
      }
      console.log('');
      console.log('  下一步：');
      console.log('    1. 正常启动 Bridge 桌面客户端；');
      console.log('    2. 打开维护中心，点击顶部横幅「立即验收」执行重启后健康检查；');
      console.log('    3. 如有异常，随时退出 Bridge 并双击「一键回滚迁移.bat」秒级恢复。');
    } catch (cutoverErr) {
      console.error(C.red + '\\n[异常] 冷切换中途失败，正在尝试自动原地回退：' + (cutoverErr?.message || cutoverErr) + C.reset);
      try {
        if (fs.existsSync(toFsPath(path.join(rollbackDir, 'manifest.json')))) {
          rollbackConfigSnapshots(rollbackDir, { log: console.log });
        }
      } catch (rbErr) {
        console.error(C.red + '  自动还原配置快照失败：' + (rbErr?.message || rbErr) + C.reset);
      }
      try {
        restoreFrozenDirsList(frozenDirs, console.log);
      } catch (dirErr) {
        console.error(C.red + '  自动还原冻结目录失败：' + (dirErr?.message || dirErr) + C.reset);
      }
      throw cutoverErr;
    }
  } finally {
    if (rl) rl.close();
  }
}

async function runRollback(opts, plan, state, statePath, bundleDir) {
  console.log('');
  console.log(C.bold + C.yellow + '============================================================' + C.reset);
  console.log(C.bold + C.yellow + '  Bridge 空间路径迁移 · 一键回滚执行器' + C.reset);
  console.log(C.bold + C.yellow + '============================================================' + C.reset);
  console.log(\`  任务 ID   : \${plan.id}\`);
  console.log(\`  当前状态  : \${state.status}\`);
  console.log('  安全承诺  : 仅恢复旧配置快照与冻结旧目录，绝不删除新盘已迁移的数据！');
  console.log('');

  if (state.status === 'cleaned') {
    throw new Error('旧冻结目录已清理释放（status=cleaned），无法自动回滚到原旧目录。');
  }
  if (state.status === 'rolled_back') {
    console.log(C.yellow + '  当前任务已经处于 rolled_back 状态，无需重复回滚。' + C.reset);
    return;
  }

  let rl = null;
  const ask = async (q) => {
    if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return (await rl.question(q)).trim();
  };

  try {
    if (!opts.forceSkipProcCheck) {
      while (true) {
        const conflicts = await detectRunningConflicts(plan);
        if (!conflicts.length) break;
        console.log(C.yellow + '  [等待停服] 回滚前请先完全退出以下进程：' + C.reset);
        for (const c of conflicts) console.log('    - ' + c);
        if (opts.yes) {
          throw new Error('非交互模式下检测到 Bridge 进程未退出，拒绝热回滚。');
        }
        const ans = await ask('\\n  退出 Bridge 后按回车重新检测（输入 q 取消）: ');
        if (/^q$/i.test(ans)) return;
      }
    }

    if (!opts.yes) {
      const ans = await ask('  确认回滚全部配置并恢复原冻结目录？（新盘副本保留不删）[y/N]: ');
      if (!/^y$/i.test(ans)) {
        console.log('已取消回滚。');
        return;
      }
    }

    const rollbackDir = path.join(bundleDir, 'rollback-configs');
    const rbManifest = readJsonSafe(path.join(rollbackDir, 'manifest.json'), null);
    const frozenList = (Array.isArray(state.frozenDirs) && state.frozenDirs.length)
      ? state.frozenDirs
      : (Array.isArray(rbManifest?.frozenDirs) ? rbManifest.frozenDirs : []);

    console.log('\\n[回滚 1/3] 还原配置文件快照与 Claude 会话目录…');
    const snapRes = rbManifest
      ? rollbackConfigSnapshots(rollbackDir, { log: console.log })
      : { restoredFiles: 0, restoredSlugDirs: 0, inverseJsonlFiles: 0, warnings: ['未发现 rollback-configs/manifest.json'] };

    console.log('\\n[回滚 2/3] 逆序恢复冻结旧目录（保留新盘数据不删）…');
    const dirRes = restoreFrozenDirsList(frozenList, console.log);

    console.log('\\n[回滚 3/3] 更新 state.json 为 rolled_back…');
    const now = Date.now();
    state.status = 'rolled_back';
    state.updatedAt = now;
    state.frozenDirs = [];
    state.cutover = {
      ...(state.cutover || {}),
      rolledBackAt: now,
      rollbackSummary: {
        restoredFiles: snapRes.restoredFiles,
        restoredSlugDirs: snapRes.restoredSlugDirs,
        restoredDirs: dirRes.restored,
        warnings: [...snapRes.warnings, ...dirRes.warnings],
      },
    };
    state.history = Array.isArray(state.history) ? state.history : [];
    state.history.push({ at: now, action: 'rollback', status: 'rolled_back', restoredFiles: snapRes.restoredFiles });
    atomicWriteJson(statePath, state, 2);

    console.log('');
    console.log(C.bold + C.green + '回滚完成！现在可以重新启动 Bridge 客户端，系统已恢复到迁移前状态。' + C.reset);
  } finally {
    if (rl) rl.close();
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const bundleDir = opts.bundleDir;
  const planPath = path.join(bundleDir, 'plan.json');
  const statePath = path.join(bundleDir, 'state.json');

  if (!fs.existsSync(toFsPath(planPath))) {
    throw new Error(\`找不到迁移计划文件：\${planPath}\`);
  }
  const plan = readJsonStrict(planPath);
  const state = loadState(statePath, plan, bundleDir);

  if (opts.action === 'status' || !opts.action) {
    console.log(JSON.stringify({ id: plan.id, status: state.status, bundleDir, users: plan.users?.enabled, plugins: plan.plugins?.enabled, admin: plan.admin?.enabled, frozenDirs: state.frozenDirs || [] }, null, 2));
    if (!opts.action) {
      console.log('\\n请传入 --apply（执行冷切换）或 --rollback（执行一键回滚）。');
    }
    return;
  }

  if (opts.action === 'apply') {
    await runApply(opts, plan, state, statePath, bundleDir);
  } else if (opts.action === 'rollback') {
    await runRollback(opts, plan, state, statePath, bundleDir);
  }
}

main().catch((err) => {
  console.error(C.red + '\\n[错误] ' + (err?.message || err) + C.reset);
  process.exit(1);
});
`;
}

function generateNodeLauncherBat(title, modeFlag) {
  return [
    '@echo off',
    'chcp 65001 >nul',
    `title ${title}`,
    'setlocal enabledelayedexpansion',
    '',
    'set "NODE_BIN="',
    'for %%P in (',
    '  "%LOCALAPPDATA%\\Programs\\bridge-client\\runtime\\node.exe"',
    '  "%LOCALAPPDATA%\\Programs\\bridge-client\\resources\\node\\node.exe"',
    '  "%LOCALAPPDATA%\\Programs\\bridge\\runtime\\node.exe"',
    '  "%ProgramFiles%\\nodejs\\node.exe"',
    ') do (',
    '  if "!NODE_BIN!"=="" if exist %%~P set "NODE_BIN=%%~P"',
    ')',
    '',
    'if "!NODE_BIN!"=="" (',
    '  where node >nul 2>&1',
    '  if !errorlevel!==0 set "NODE_BIN=node"',
    ')',
    '',
    'if "!NODE_BIN!"=="" (',
    '  echo.',
    '  echo [错误] 未检测到可用的 Node.js 运行时（需 Node.js 18+）。',
    '  echo 请确认 Bridge 客户端已安装，或从 https://nodejs.org 安装 Node.js 后重试。',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    `"!NODE_BIN!" "%~dp0migrate-spaces.mjs" ${modeFlag} %*`,
    'set "EXIT_CODE=!errorlevel!"',
    'echo.',
    'if !EXIT_CODE!==0 (',
    '  echo [完成] 执行成功。',
    ') else (',
    '  echo [失败] 退出码: !EXIT_CODE!，请查看上方日志提示。',
    ')',
    'pause',
    'exit /b !EXIT_CODE!',
    '',
  ].join('\r\n');
}

export function generateCutoverBat() {
  return generateNodeLauncherBat('Bridge 空间迁移 - 一键执行冷切换', '--apply');
}

export function generateRollbackBat() {
  return generateNodeLauncherBat('Bridge 空间迁移 - 一键回滚恢复', '--rollback');
}

export function generateMigrationReadme(plan = {}) {
  const lines = [
    '============================================================',
    '  Bridge 空间路径迁移包 · 停服冷切换与一键回滚说明',
    '============================================================',
    '',
    `迁移任务 ID : ${plan.id || 'unknown'}`,
    `创建时间    : ${plan.createdAt ? new Date(plan.createdAt).toLocaleString('zh-CN', { hour12: false }) : ''}`,
    `Bridge 端口 : ${plan.bridgePort || plan.bridge?.port || 8787}`,
  ];
  if (plan.note) lines.push(`迁移备注    : ${plan.note}`);
  lines.push('');
  lines.push('一、本次迁移范围');

  if (plan.users?.enabled) {
    lines.push(`1. [普通用户空间]`);
    lines.push(`   原路径 : ${plan.users.source}`);
    lines.push(`   新路径 : ${plan.users.target}`);
    lines.push(`   账号库 : ${plan.users.keepSystemDirLocal ? `1A 保留原本地盘（config.json.systemDir = ${plan.users.newSystemDir}）` : `1B 随用户空间迁往新盘（${plan.users.newSystemDir}）`}`);
    lines.push(`   根杂项 : ${plan.users.excludeUsersRootNodeModules ? '跳过根目录异常 node_modules 与 package*.json（成员子项目内文件完整保留）' : '全量保留'}`);
  }
  if (plan.plugins?.enabled) {
    const moves = (plan.plugins.moves || []).filter((m) => m && m.exists !== false && !m.alreadyAtTarget);
    lines.push(`2. [本地开发插件]（共 ${moves.length} 个独立迁移）`);
    lines.push(`   目标目录 : ${plan.plugins.target}`);
    for (const m of moves) {
      lines.push(`   - ${m.name || m.id} (${m.id}): ${m.src}  -->  ${m.dst}`);
    }
  }
  if (plan.admin?.enabled) {
    lines.push(`3. [管理员主空间]`);
    lines.push(`   原路径 : ${plan.admin.source}`);
    lines.push(`   新路径 : ${plan.admin.target}`);
    if (Array.isArray(plan.admin.excludedSubdirs) && plan.admin.excludedSubdirs.length) {
      lines.push(`   已排除 : ${plan.admin.excludedSubdirs.length} 个独立迁移的本地插件目录`);
    }
  }

  lines.push(
    '',
    '二、标准冷切换操作步骤',
    '1. （推荐）先在 Bridge 维护中心点击「在线热预同步」，把大体积冷数据提前同步到新盘，将停服时间压到最短。',
    '2. 在本机托盘彻底退出 Bridge 客户端（确认没有进行中的 AI 对话或终端任务）。',
    '3. 双击本目录中的「一键执行切换.bat」：',
    '   - 自动校验 Bridge 进程与端口已完全退出，并对源目录执行独占锁探针；',
    '   - 执行最终增量 robocopy 同步（保留相对符号链接 /SL，全路径精准过滤不误伤子项目）+ 文件数与 SHA-256 抽检；',
    '   - 旧目录同盘原子改名冻结为 *.migrated-YYYYMMDD（绝不直删）；',
    '   - 原配置完整快照至 rollback-configs/ 后，原子切换 Bridge 官方配置与索引。',
    '4. 启动 Bridge 客户端，进入维护中心点击顶栏「立即验收」完成重启后健康检查。',
    '5. 稳定运行观察数日确认无误后，再在维护中心通过二次确认安全释放冻结旧目录。',
    '',
    '三、随时秒级回滚方法',
    '如切换后发现任何异常（且尚未清理冻结旧目录）：',
    '1. 彻底退出 Bridge 桌面客户端；',
    '2. 双击本目录中的「一键回滚迁移.bat」；',
    '3. 脚本会自动还原 rollback-configs/ 中的全部旧配置与 Claude 会话目录，并原子恢复冻结旧目录（新盘副本保留不删，防止丢失切换后产生的新写入）。',
    '',
    '四、升级兼容性说明',
    '本次迁移仅修改 Bridge 官方支持的 config.json（usersRoot / systemDir / vaultPath）与项目/插件登记表，',
    '零改动 Bridge 程序目录与内置模块，后续 Bridge 自动或手动更新均 100% 兼容不受影响。',
    ''
  );
  return lines.join('\r\n');
}

export async function writeMigrationBundleFiles(bundleDir, plan) {
  await fsp.mkdir(bundleDir, { recursive: true });
  const files = [
    ['migrate-spaces.mjs', generateMigrateScript()],
    ['一键执行切换.bat', generateCutoverBat()],
    ['一键回滚迁移.bat', generateRollbackBat()],
    ['README-空间迁移说明.txt', generateMigrationReadme(plan)],
  ];
  for (const [name, content] of files) {
    const target = path.join(bundleDir, name);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, content, 'utf8');
    await fsp.rename(tmp, target);
  }
  return { files: files.map(([name]) => name) };
}
