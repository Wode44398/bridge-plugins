/**
 * Generates self-contained, zero-dependency Windows restore artifacts placed
 * alongside `payload.bbackup` & `manifest.json` in every backup directory:
 *   - restore-bridge.mjs   (Pure Node.js >=18 ESM restore, remap, rollback & env doctor)
 *   - 一键还原Bridge.bat    (Double-click launcher: auto-finds Node / offers winget install)
 *   - README-迁移说明.txt   (Offline human-readable migration & rollback handbook)
 */

export function generateRestoreScript() {
  return `#!/usr/bin/env node
/**
 * Bridge 核心配置跨机还原与基础环境体检工具（零第三方依赖 · 自包含版）
 * 支持交互式向导（直接运行 / 双击 一键还原Bridge.bat）及非交互 CLI 参数。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import net from 'node:net';
import readline from 'node:readline/promises';
import { execFile, spawnSync } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IS_WIN = process.platform === 'win32';
const BBAK_MAGIC = Buffer.from('BBAK01', 'ascii');

const C = {
  reset: '\\x1b[0m',
  bold: '\\x1b[1m',
  dim: '\\x1b[2m',
  green: '\\x1b[32m',
  yellow: '\\x1b[33m',
  red: '\\x1b[31m',
  cyan: '\\x1b[36m',
};

function parseArgs(argv) {
  const args = {
    maps: [],
    mode: '',
    yes: false,
    dryRun: false,
    noEnv: false,
    noNpm: false,
    skipRunningCheck: false,
    passphrase: '',
    targetData: '',
    targetConfig: '',
    targetHome: '',
    pluginsDir: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes' || a === '-y') args.yes = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--no-env') args.noEnv = true;
    else if (a === '--no-npm') args.noNpm = true;
    else if (a === '--skip-running-check') args.skipRunningCheck = true;
    else if (a === '--mode' && argv[i + 1]) args.mode = argv[++i];
    else if (a === '--passphrase' && argv[i + 1]) args.passphrase = argv[++i];
    else if (a === '--target-data' && argv[i + 1]) args.targetData = argv[++i];
    else if (a === '--target-config' && argv[i + 1]) args.targetConfig = argv[++i];
    else if (a === '--target-home' && argv[i + 1]) args.targetHome = argv[++i];
    else if (a === '--plugins-dir' && argv[i + 1]) args.pluginsDir = argv[++i];
    else if (a === '--map' && argv[i + 1]) args.maps.push(argv[++i]);
  }
  return args;
}

function normPath(p) {
  if (!p) return '';
  let s = path.resolve(String(p).trim());
  if (IS_WIN && s.length > 3) s = s.replace(/[\\\\/]+$/, '');
  return s;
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

function driveExists(p) {
  if (!IS_WIN) return true;
  const m = /^([A-Za-z]:)/.exec(String(p || ''));
  if (!m) return true;
  try {
    return fs.statSync(m[1] + '\\\\').isDirectory();
  } catch {
    return false;
  }
}

function execQuiet(cmd, args, timeoutMs = 4500) {
  return new Promise((resolve) => {
    try {
      const useCmd = IS_WIN && /\\.(cmd|bat)$/i.test(cmd);
      const bin = useCmd ? (process.env.ComSpec || 'cmd.exe') : cmd;
      const finalArgs = useCmd ? ['/d', '/s', '/c', cmd, ...args] : args;
      execFile(
        bin,
        finalArgs,
        { timeout: timeoutMs, windowsHide: true },
        (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() })
      );
    } catch {
      resolve({ ok: false, stdout: '', stderr: '' });
    }
  });
}

function isPortListening(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const sock = net.createConnection({ port, host });
    const done = (v) => { try { sock.destroy(); } catch {} resolve(v); };
    sock.setTimeout(700);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    sock.once('timeout', () => done(false));
  });
}

function deriveKeyAsync(passphrase, saltBuf, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      Buffer.from(String(passphrase), 'utf8'),
      saltBuf,
      params.keyLen || 32,
      { N: params.N || 16384, r: params.r || 8, p: params.p || 1 },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
}

async function readHeader(archivePath) {
  const fh = await fsp.open(archivePath, 'r');
  try {
    const stat = await fh.stat();
    const pre = Buffer.alloc(10);
    await fh.read(pre, 0, 10, 0);
    if (!pre.subarray(0, 6).equals(BBAK_MAGIC)) {
      throw new Error('payload.bbackup 文件头校验失败（非 BBAK01 格式）');
    }
    const headerLen = pre.readUInt32BE(6);
    const hBuf = Buffer.alloc(headerLen);
    await fh.read(hBuf, 0, headerLen, 10);
    return { header: JSON.parse(hBuf.toString('utf8')), bodyStart: 10 + headerLen, fileSize: stat.size };
  } finally {
    await fh.close();
  }
}

async function decodeArchive(archivePath, passphrase, onEntry) {
  const { header, bodyStart, fileSize } = await readHeader(archivePath);
  const isEncrypted = header.mode === 'encrypted';
  let decipher = null;
  let bodyEnd = fileSize;

  if (isEncrypted) {
    if (!passphrase) throw new Error('该备份包已加密，请输入口令');
    bodyEnd = fileSize - 16;
    const fh = await fsp.open(archivePath, 'r');
    const authTag = Buffer.alloc(16);
    try { await fh.read(authTag, 0, 16, bodyEnd); } finally { await fh.close(); }
    const key = await deriveKeyAsync(passphrase, Buffer.from(header.kdf.salt, 'hex'), header.kdf);
    decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(header.cipher.iv, 'hex'));
    decipher.setAuthTag(authTag);
  }

  const rs = fs.createReadStream(archivePath, { start: bodyStart, end: bodyEnd - 1 });
  const gunzip = zlib.createGunzip();

  let buf = Buffer.alloc(0);
  let state = 'metaLen';
  let need = 4;
  let currentMeta = null;
  let count = 0;
  let footer = null;

  const consume = async () => {
    while (buf.length >= need) {
      if (state === 'metaLen') {
        const len = buf.readUInt32BE(0);
        buf = buf.subarray(4);
        if (len === 0) { state = 'footerLen'; need = 4; }
        else { state = 'meta'; need = len; }
      } else if (state === 'meta') {
        currentMeta = JSON.parse(buf.subarray(0, need).toString('utf8'));
        buf = buf.subarray(need);
        state = 'dataLen';
        need = 8;
      } else if (state === 'dataLen') {
        const len = Number(buf.readBigUInt64BE(0));
        buf = buf.subarray(8);
        state = 'data';
        need = len;
      } else if (state === 'data') {
        const dataBuf = need > 0 ? Buffer.from(buf.subarray(0, need)) : Buffer.alloc(0);
        buf = buf.subarray(need);
        const sha = crypto.createHash('sha256').update(dataBuf).digest('hex');
        if (currentMeta.sha256 && sha !== currentMeta.sha256) {
          throw new Error('文件 SHA-256 校验失败: ' + currentMeta.path);
        }
        count++;
        if (onEntry) await onEntry(currentMeta, dataBuf);
        currentMeta = null;
        state = 'metaLen';
        need = 4;
      } else if (state === 'footerLen') {
        const len = buf.readUInt32BE(0);
        buf = buf.subarray(4);
        state = 'footer';
        need = len;
      } else if (state === 'footer') {
        footer = JSON.parse(buf.subarray(0, need).toString('utf8'));
        buf = buf.subarray(need);
        state = 'done';
        need = Infinity;
      }
    }
  };

  const sink = new Transform({
    async transform(chunk, _e, cb) {
      try {
        buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
        await consume();
        cb();
      } catch (e) { cb(e); }
    },
  });

  try {
    if (decipher) await pipeline(rs, decipher, gunzip, sink);
    else await pipeline(rs, gunzip, sink);
  } catch (e) {
    if (isEncrypted && /authenticate|Unsupported state|bad decrypt/i.test(String(e?.message || e))) {
      throw new Error('口令错误或备份包已损坏（AES-256-GCM 认证失败）');
    }
    throw e;
  }

  if (state !== 'done' || !footer || footer.fileCount !== count) {
    throw new Error('备份包不完整或文件计数不匹配');
  }
  return { header, footer, count };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
}

function remapPathInString(str, rules) {
  if (typeof str !== 'string' || !str || !rules || !rules.length) return str;
  // Single-pass longest-prefix-first replacement so replaced outputs are NEVER re-substituted by shorter rules!
  const pairs = [];
  const lookup = new Map();
  for (const { oldPrefix, newPrefix } of rules) {
    if (!oldPrefix || !newPrefix || oldPrefix.toLowerCase() === newPrefix.toLowerCase()) continue;
    const oldBack = oldPrefix.replace(/\\//g, '\\\\');
    const newBack = newPrefix.replace(/\\//g, '\\\\');
    const oldFwd = oldPrefix.replace(/\\\\/g, '/');
    const newFwd = newPrefix.replace(/\\\\/g, '/');
    if (!lookup.has(oldBack.toLowerCase())) {
      lookup.set(oldBack.toLowerCase(), newBack);
      pairs.push(oldBack);
    }
    if (!lookup.has(oldFwd.toLowerCase())) {
      lookup.set(oldFwd.toLowerCase(), newFwd);
      pairs.push(oldFwd);
    }
  }
  if (!pairs.length) return str;
  pairs.sort((a, b) => b.length - a.length);
  const combined = new RegExp(
    '(' + pairs.map(escapeRegExp).join('|') + ')(?=[\\\\\\\\/]|$)',
    'gi'
  );
  return str.replace(combined, (match) => lookup.get(match.toLowerCase()) ?? match);
}

function remapObjectDeep(val, rules) {
  if (typeof val === 'string') return remapPathInString(val, rules);
  if (Array.isArray(val)) return val.map((x) => remapObjectDeep(x, rules));
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = remapObjectDeep(v, rules);
    }
    return out;
  }
  return val;
}

async function copyIfExists(src, dst) {
  try {
    const st = await fsp.lstat(src);
    if (st.isDirectory()) {
      await fsp.mkdir(dst, { recursive: true });
      const items = await fsp.readdir(src, { withFileTypes: true });
      for (const it of items) {
        if (it.isSymbolicLink()) continue;
        const lower = it.name.toLowerCase();
        if (['node_modules', '.git', 'snapshots', 'sandboxes', 'logs', 'uploads', 'media'].includes(lower)) continue;
        await copyIfExists(path.join(src, it.name), path.join(dst, it.name));
      }
    } else if (st.isFile()) {
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst);
    }
  } catch {}
}

async function createRollbackSnapshot(targetData, targetConfig) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const rollbackDir = path.join(path.dirname(targetData), 'bridge-rollback-' + stamp);
  await fsp.mkdir(rollbackDir, { recursive: true });

  const coreDataItems = [
    'config.json', 'plugins.json', 'claude-settings.json', 'claude-chat-prefs.json',
    'claude-permission-modes.json', 'claude-pool-dispatch.json', 'claude-project-mode.json',
    'claude-quick.json', 'dispatch-policy.json', 'routines.json', 'workspace-native.json',
    'extensions', 'plugins', 'model-hub', 'claude-providers', 'studio-providers',
    'dimensio', 'secrets', 'plugin-data', 'agy', 'codex',
  ];
  for (const item of coreDataItems) {
    await copyIfExists(path.join(targetData, item), path.join(rollbackDir, 'data', item));
  }
  if (targetConfig) {
    await copyIfExists(path.join(targetConfig, 'client.json'), path.join(rollbackDir, 'config', 'client.json'));
    await copyIfExists(path.join(targetConfig, 'workspaces.json'), path.join(rollbackDir, 'config', 'workspaces.json'));
  }
  await copyIfExists(path.join(targetData, 'users', '_system', 'users.json'), path.join(rollbackDir, 'data', 'users', '_system', 'users.json'));
  return rollbackDir;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const archivePath = path.join(__dirname, 'payload.bbackup');
  const manifestPath = path.join(__dirname, 'manifest.json');

  if (!fs.existsSync(archivePath) || !fs.existsSync(manifestPath)) {
    console.error(C.red + '错误：当前目录缺少 payload.bbackup 或 manifest.json！' + C.reset);
    process.exit(1);
  }

  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
  const { header } = await readHeader(archivePath);

  console.log('');
  console.log(C.bold + C.cyan + '==========================================================' + C.reset);
  console.log(C.bold + C.cyan + '   Bridge 核心配置跨机还原与环境体检向导 (v2.0)           ' + C.reset);
  console.log(C.bold + C.cyan + '==========================================================' + C.reset);
  console.log('  备份 ID    : ' + (manifest.id || path.basename(__dirname)));
  console.log('  创建时间   : ' + new Date(manifest.createdAt).toLocaleString('zh-CN', { hour12: false }));
  console.log('  来源主机   : ' + (manifest.env?.host?.hostname || '未知') + ' (Bridge ' + (manifest.env?.host?.bridgeVersion || 'unknown') + ')');
  console.log('  打包模式   : ' + (header.mode === 'encrypted' ? C.green + 'AES-256-GCM 加密完整包（含密钥与凭据）' : C.yellow + '脱敏模板包（不含密钥）') + C.reset);
  console.log('  包含文件   : ' + manifest.totalFiles + ' 个（原始 ' + fmtBytes(manifest.rawBytes) + ' / 归档 ' + fmtBytes(manifest.archiveBytes) + '）');
  console.log('');

  const rl = args.yes ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q, def = '') => {
    if (!rl) return def;
    const ans = (await rl.question(q)).trim();
    return ans === '' ? def : ans;
  };

  try {
    // 1. Check whether Bridge server is still running
    if (!args.skipRunningCheck && !args.dryRun) {
      const listening = await isPortListening(8787);
      if (listening) {
        console.log(C.red + '⚠ 检测到本机 Bridge 服务（端口 8787）正在运行！' + C.reset);
        console.log('  在服务运行时直接覆写 config.json / plugins.json 可能被内存状态冲掉。');
        console.log('  请先完全退出 Bridge 桌面客户端或停止服务，再继续还原。');
        const cont = await ask('  如你已关闭或确认要强制继续，请输入 YES（直接回车退出）：', '');
        if (cont.toUpperCase() !== 'YES') {
          console.log('已安全退出，未改动任何文件。');
          return;
        }
      } else {
        console.log(C.green + '✔ 已确认 Bridge 服务未在运行，可以安全写入配置。' + C.reset);
      }
    }

    // 2. Passphrase & end-to-end cryptographic verification BEFORE modifying disk
    let passphrase = args.passphrase || '';
    if (header.mode === 'encrypted' && !passphrase) {
      passphrase = await ask('请输入备份加密口令: ', '');
    }

    console.log(C.dim + '正在解密并逐文件校验 SHA-256 完整性...' + C.reset);
    const decodedEntries = [];
    await decodeArchive(archivePath, passphrase, async (meta, dataBuf) => {
      decodedEntries.push({ meta, dataBuf });
    });
    console.log(C.green + '✔ 完整性校验通过：' + decodedEntries.length + ' 个文件全部完好！' + C.reset);
    console.log('');

    // 3. Determine target directories
    const defaultHome = normPath(args.targetHome || os.homedir());
    const localAppData = process.env.LOCALAPPDATA || path.join(defaultHome, 'AppData', 'Local');
    const defaultData = normPath(args.targetData || path.join(localAppData, 'bridge-client', 'data'));
    const defaultConfig = normPath(args.targetConfig || path.join(path.dirname(defaultData), 'config'));
    const fallbackDrive = driveExists('D:\\\\') ? 'D:\\\\' : (defaultHome.slice(0, 3) || 'C:\\\\');
    const defaultPluginsDir = normPath(args.pluginsDir || path.join(fallbackDrive, 'BridgePlugins'));

    const targetData = normPath(await ask('目标 Bridge data 目录 [' + defaultData + ']: ', defaultData));
    const targetConfig = normPath(args.targetConfig || path.join(path.dirname(targetData), 'config'));
    const targetHome = defaultHome;

    // 4. Path prefix remapping table
    const remapRules = [];
    const cliMapObj = new Map();
    for (const rawM of args.maps) {
      const idx = rawM.indexOf('=');
      if (idx > 0) cliMapObj.set(rawM.slice(0, idx).toLowerCase(), rawM.slice(idx + 1));
    }

    const oldHome = manifest.env?.host?.homeDir || '';
    if (oldHome && oldHome.toLowerCase() !== targetHome.toLowerCase()) {
      remapRules.push({ oldPrefix: oldHome, newPrefix: targetHome });
    }

    const externalPrefixes = (manifest.pathMappings || []).filter((p) => p.kind !== 'home');
    let chosenPluginsRoot = defaultPluginsDir;
    const localPluginRootMap = manifest.pathMappings?.find((p) => p.kind === 'local-plugins');

    if (externalPrefixes.length > 0) {
      console.log('');
      console.log(C.bold + '── 外部路径前缀重映射确认 ──' + C.reset);
      for (const item of externalPrefixes) {
        const oldP = item.oldPrefix;
        const okDrive = driveExists(oldP);
        let suggested = cliMapObj.get(oldP.toLowerCase()) || '';
        if (!suggested) {
          if (item.kind === 'local-plugins') {
            suggested = args.pluginsDir || (okDrive ? oldP : defaultPluginsDir);
          } else {
            suggested = okDrive ? oldP : path.join(fallbackDrive, path.basename(oldP));
          }
        }
        const tag = okDrive
          ? C.green + '[盘符可用]' + C.reset
          : C.yellow + '[⚠ 目标盘符缺失，建议改盘]' + C.reset;
        console.log('  ' + tag + ' ' + item.label + ': ' + oldP);
        const nextP = normPath(await ask('    映射为 [' + suggested + ']: ', suggested));
        if (nextP) {
          remapRules.push({ oldPrefix: oldP, newPrefix: nextP });
          if (item.kind === 'local-plugins') chosenPluginsRoot = nextP;
        }
      }
    } else if ((manifest.localPlugins || []).length > 0 && !args.pluginsDir) {
      chosenPluginsRoot = normPath(await ask('本地开发插件解包根目录 [' + defaultPluginsDir + ']: ', defaultPluginsDir));
    }

    // Sort longest oldPrefix first so more specific prefixes win
    remapRules.sort((a, b) => b.oldPrefix.length - a.oldPrefix.length);

    // 5. Restore mode: mirror vs merge
    let restoreMode = args.mode === 'merge' ? 'merge' : args.mode === 'mirror' ? 'mirror' : '';
    if (!restoreMode) {
      console.log('');
      console.log(C.bold + '── 选择还原模式 ──' + C.reset);
      console.log('  1. 完全镜像（默认，清理目标核心子目录多余项，保证运行逻辑与旧机 100% 一致）');
      console.log('  2. 合并模式（保留目标机已新增的 Skill 与插件，仅覆盖同名项）');
      const choice = await ask('请选择 [1]: ', '1');
      restoreMode = choice === '2' ? 'merge' : 'mirror';
    }

    if (args.dryRun) {
      console.log(C.cyan + '\\n[Dry-Run] 仅预演，未写入任何文件。计划还原：' + decodedEntries.length + ' 项，模式=' + restoreMode + C.reset);
      return;
    }

    // 6. Mandatory rollback snapshot before modifying target
    console.log('');
    if (fs.existsSync(targetData)) {
      const rbDir = await createRollbackSnapshot(targetData, targetConfig);
      console.log(C.green + '✔ 已自动创建目标机回滚快照：' + rbDir + C.reset);
    }

    // Mirror cleanup for core directories (NEVER touches users/<member>, uploads, media, logs, modules!)
    if (restoreMode === 'mirror') {
      const mirrorDirs = [
        path.join(targetData, 'extensions', 'skills'),
        path.join(targetData, 'extensions', 'shared'),
        path.join(targetData, 'extensions', 'plugins'),
        path.join(targetData, 'model-hub'),
        path.join(targetData, 'claude-providers'),
      ];
      for (const d of mirrorDirs) {
        if (fs.existsSync(d)) {
          await fsp.rm(d, { recursive: true, force: true });
        }
      }
    }

    // Compute exact destination for each local plugin
    const restoredLocalPluginPaths = new Map(); // pluginId -> absPath
    for (const lp of manifest.localPlugins || []) {
      const remapped = remapPathInString(lp.originalPath, remapRules);
      const dest = (localPluginRootMap && remapped !== lp.originalPath)
        ? normPath(remapped)
        : (driveExists(remapped) ? normPath(remapped) : normPath(path.join(chosenPluginsRoot, lp.id)));
      restoredLocalPluginPaths.set(lp.id, dest);
      if (lp.originalPath.toLowerCase() !== dest.toLowerCase()) {
        remapRules.unshift({ oldPrefix: lp.originalPath, newPrefix: dest });
      }
    }
    remapRules.sort((a, b) => b.oldPrefix.length - a.oldPrefix.length);

    // 7. Write all entries + rewrite paths in JSON configs
    let written = 0;
    for (const { meta, dataBuf } of decodedEntries) {
      let destPath = '';
      if (meta.bucket === 'bridge-data') {
        destPath = path.join(targetData, ...meta.relPath.split('/'));
      } else if (meta.bucket === 'bridge-config') {
        destPath = path.join(targetConfig, ...meta.relPath.split('/'));
      } else if (meta.bucket === 'host-home') {
        destPath = path.join(targetHome, ...meta.relPath.split('/'));
      } else if (meta.bucket.startsWith('local-plugin/')) {
        const pid = meta.pluginId || meta.bucket.slice('local-plugin/'.length);
        const lpRoot = restoredLocalPluginPaths.get(pid) || path.join(chosenPluginsRoot, pid);
        destPath = path.join(lpRoot, ...meta.relPath.split('/'));
      } else {
        continue;
      }

      let outBuf = dataBuf;
      const lowerRel = String(meta.relPath || '').toLowerCase();

      // Rewrite absolute paths inside Bridge config JSONs & plugins.json
      if (
        (meta.bucket === 'bridge-data' || meta.bucket === 'bridge-config') &&
        lowerRel.endsWith('.json') &&
        !lowerRel.includes('connector-secrets')
      ) {
        try {
          const obj = JSON.parse(dataBuf.toString('utf8'));
          const origLocals = (meta.bucket === 'bridge-data' && lowerRel === 'plugins.json' && Array.isArray(obj?.local))
            ? [...obj.local]
            : null;
          let nextObj = remapObjectDeep(obj, remapRules);
          if (origLocals) {
            const newLocals = [];
            for (const orig of origLocals) {
              const matched = (manifest.localPlugins || []).find(
                (p) => p.originalPath.toLowerCase() === String(orig).toLowerCase()
              );
              if (matched && restoredLocalPluginPaths.has(matched.id)) {
                newLocals.push(restoredLocalPluginPaths.get(matched.id));
              } else {
                newLocals.push(remapPathInString(String(orig), remapRules));
              }
            }
            nextObj.local = newLocals;
          }
          outBuf = Buffer.from(JSON.stringify(nextObj, null, 2), 'utf8');
        } catch {}
      }

      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      await fsp.writeFile(destPath, outBuf);
      written++;
    }

    console.log(C.green + '✔ 核心配置、扩展、技能与本地插件已全部还原（共写入 ' + written + ' 个文件）！' + C.reset);

    // 8. Optional npm install for local plugins with dependencies
    const pluginsNeedNpm = (manifest.localPlugins || []).filter((p) => p.hasNpmDeps);
    if (!args.noNpm && pluginsNeedNpm.length > 0) {
      console.log('');
      console.log(C.bold + '── 本地插件依赖补装检测 ──' + C.reset);
      for (const p of pluginsNeedNpm) {
        const lpDir = restoredLocalPluginPaths.get(p.id);
        console.log('  插件 ' + p.name + ' (' + p.id + ') 依赖: ' + (p.dependencies || []).join(', '));
        const ok = await ask('  是否为该插件执行 npm install --omit=dev？[Y/n]: ', 'Y');
        if (!/^n/i.test(ok)) {
          spawnSync(IS_WIN ? 'npm.cmd' : 'npm', ['install', '--omit=dev'], { cwd: lpDir, stdio: 'inherit', shell: IS_WIN });
        }
      }
    }

    // 9. Host base environment doctor & interactive installer
    if (!args.noEnv && manifest.env) {
      console.log('');
      console.log(C.bold + '── 基础环境体检（与源主机比对）──' + C.reset);
      const missingTools = [];
      for (const t of manifest.env.tools || []) {
        if (!t.installed) continue;
        const cmd = t.id === 'npm' || t.id === 'pnpm' || t.id === 'playwright'
          ? (IS_WIN ? t.id + '.cmd' : t.id)
          : t.id;
        const verArg = t.id === 'ffmpeg' ? ['-version'] : ['--version'];
        const r = await execQuiet(cmd, verArg, 4000);
        if (r.ok) {
          console.log('  ' + C.green + '✔' + C.reset + ' ' + t.name + ' — 已安装 (' + r.stdout.split(/\\r?\\n/)[0].slice(0, 60) + ')');
        } else {
          console.log('  ' + C.yellow + '✘' + C.reset + ' ' + t.name + ' — 缺失（源机版本: ' + (t.version || '已装') + '）');
          missingTools.push(t);
        }
      }

      const missingGlobals = [];
      if ((manifest.env.globalNpm || []).length > 0) {
        const gRes = await execQuiet(IS_WIN ? 'npm.cmd' : 'npm', ['list', '-g', '--depth=0', '--json'], 8000);
        let curDeps = {};
        try { curDeps = JSON.parse(gRes.stdout || '{}').dependencies || {}; } catch {}
        for (const g of manifest.env.globalNpm) {
          if (curDeps[g.name]) {
            console.log('  ' + C.green + '✔' + C.reset + ' 全局 CLI: ' + g.name + '@' + curDeps[g.name].version);
          } else {
            console.log('  ' + C.yellow + '✘' + C.reset + ' 全局 CLI: ' + g.name + '（缺失，源机 ' + (g.version || '') + '）');
            missingGlobals.push(g);
          }
        }
      }

      if ((missingTools.length > 0 || missingGlobals.length > 0) && !args.yes) {
        console.log('');
        for (const t of missingTools) {
          if (t.wingetId) {
            const ans = await ask('  是否通过 winget 安装 ' + t.name + ' (' + t.wingetId + ')？[y/N]: ', 'N');
            if (/^y/i.test(ans)) {
              spawnSync('winget', ['install', '--id', t.wingetId, '-e', '--accept-source-agreements', '--accept-package-agreements'], { stdio: 'inherit' });
            }
          } else if (t.npmGlobal) {
            const ans = await ask('  是否通过 npm 全局安装 ' + t.name + '？[y/N]: ', 'N');
            if (/^y/i.test(ans)) {
              spawnSync(IS_WIN ? 'npm.cmd' : 'npm', ['install', '-g', t.npmGlobal], { stdio: 'inherit', shell: IS_WIN });
            }
          }
        }
        for (const g of missingGlobals) {
          const ans = await ask('  是否执行 npm install -g ' + g.name + '？[y/N]: ', 'N');
          if (/^y/i.test(ans)) {
            spawnSync(IS_WIN ? 'npm.cmd' : 'npm', ['install', '-g', g.name], { stdio: 'inherit', shell: IS_WIN });
          }
        }
      }
    }

    // 10. Reminder for Bridge Agent Modules (version-matched)
    const mods = manifest.env?.modules || [];
    if (mods.length > 0) {
      console.log('');
      console.log(C.bold + '── 需在 Bridge 内按当前版本安装的 Agent 模块清单 ──' + C.reset);
      console.log('  （按 Bridge 官方规范，modules 二进制需与新机 Bridge 版本严格一致，启动后请在 设置 › 扩展 点击安装）');
      console.log('  源机已装模块: ' + mods.map((m) => m.id).join(', '));
    }

    console.log('');
    console.log(C.bold + C.green + '全部还原完成！现在可以启动 Bridge 客户端验证运行状态。' + C.reset);
  } finally {
    if (rl) rl.close();
  }
}

main().catch((err) => {
  console.error(C.red + '\\n还原失败: ' + (err?.message || err) + C.reset);
  process.exit(1);
});
`;
}

export function generateRestoreBat() {
  return `@echo off
chcp 65001 >nul
title Bridge 核心配置一键还原与环境体检
setlocal enabledelayedexpansion

set "NODE_BIN="
where node >nul 2>&1
if %errorlevel%==0 (
  set "NODE_BIN=node"
)

if "!NODE_BIN!"=="" (
  for %%P in (
    "%LOCALAPPDATA%\\Programs\\bridge-client\\resources\\node\\node.exe"
    "%LOCALAPPDATA%\\Programs\\bridge\\resources\\node\\node.exe"
    "%ProgramFiles%\\nodejs\\node.exe"
  ) do (
    if exist %%~P set "NODE_BIN=%%~P"
  )
)

if "!NODE_BIN!"=="" (
  echo.
  echo [提示] 当前电脑尚未检测到 Node.js（还原脚本需要 Node.js 18+ 运行）。
  where winget >nul 2>&1
  if %errorlevel%==0 (
    set /p INSTALL_NODE="是否立即通过 winget 安装 Node.js LTS？[Y/n]: "
    if /i not "!INSTALL_NODE!"=="n" (
      winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
      echo.
      echo [提示] Node.js 安装完成后，请重新双击本脚本运行还原。
      pause
      exit /b 0
    )
  )
  echo 请先安装 Node.js (https://nodejs.org) 后再双击本脚本。
  pause
  exit /b 1
)

"!NODE_BIN!" "%~dp0restore-bridge.mjs" %*
echo.
pause
`;
}

export function generateMigrationReadme(manifest) {
  const mods = (manifest.env?.modules || []).map((m) => `- ${m.id}（源机：${m.version}）`).join('\r\n') || '- 无';
  const locals = (manifest.localPlugins || []).map((p) => `- ${p.name} (${p.id}) ← ${p.originalPath}`).join('\r\n') || '- 无';
  const modeText = manifest.mode === 'encrypted'
    ? 'AES-256-GCM 密码加密完整包（含 API Key、连接器密钥、号池与多用户账号表）'
    : '脱敏模板包（已剥离所有密钥、连接器凭据与账号密码）';

  return [
    '============================================================',
    '  Bridge 服务端核心配置备份包 · 跨机迁移与回滚说明',
    '============================================================',
    '',
    `备份 ID    : ${manifest.id}`,
    `创建时间   : ${new Date(manifest.createdAt).toLocaleString('zh-CN', { hour12: false })}`,
    `来源主机   : ${manifest.env?.host?.hostname || '未知'} (${manifest.env?.host?.username || ''})`,
    `Bridge 版本: ${manifest.env?.host?.bridgeVersion || 'unknown'}`,
    `备份模式   : ${modeText}`,
    `包含文件   : ${manifest.totalFiles} 个（已排除全部用户工作空间目录、聊天记录、日志与旧机设备绑定）`,
    '',
    '一、换新电脑还原步骤',
    '1. 在新电脑上先安装 Bridge 客户端并首次启动生成基础目录，然后彻底退出 Bridge（确保托盘图标已关闭）。',
    '2. 将整个备份文件夹复制到新电脑任意位置。',
    '3. 双击运行「一键还原Bridge.bat」（或在终端执行 node restore-bridge.mjs）。',
    '4. 按提示输入加密口令（脱敏包无需口令）、确认外部路径映射（如新机盘符不同会自动标黄提醒）、选择还原模式。',
    '5. 还原前脚本会自动把目标机原有配置备份到 bridge-rollback-YYYYMMDD-HHMMSS 目录，随时可回滚。',
    '6. 还原后按向导提示补装本地插件 npm 依赖与缺失的基础环境工具，再启动 Bridge 即可。',
    '',
    '二、包含的本地开发插件源码',
    locals,
    '',
    '三、源机已安装的 Agent 运行模块（请在目标机 Bridge 设置 › 扩展 按新机版本点击安装）',
    mods,
    '',
  ].join('\r\n');
}
