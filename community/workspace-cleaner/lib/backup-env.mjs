import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { normPath, toFsPath, safeReadJson, existsDirSync, IS_WIN } from './utils.mjs';

function execFileQuiet(cmd, args, timeoutMs = 4500) {
  return new Promise((resolve) => {
    try {
      const useCmd = IS_WIN && /\.(cmd|bat)$/i.test(cmd);
      const bin = useCmd ? (process.env.ComSpec || 'cmd.exe') : cmd;
      const finalArgs = useCmd ? ['/d', '/s', '/c', cmd, ...args] : args;
      execFile(
        bin,
        finalArgs,
        {
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          resolve({
            ok: !err,
            stdout: String(stdout || '').trim(),
            stderr: String(stderr || '').trim(),
            error: err ? err.message : '',
          });
        }
      );
    } catch (e) {
      resolve({ ok: false, stdout: '', stderr: '', error: e?.message || String(e) });
    }
  });
}

async function whereCmd(name) {
  const res = await execFileQuiet(IS_WIN ? 'where.exe' : 'which', [name], 3000);
  if (!res.ok || !res.stdout) return '';
  return res.stdout.split(/\r?\n/)[0].trim();
}

const TOOL_SPECS = [
  {
    id: 'node',
    name: 'Node.js',
    cmd: 'node',
    args: ['--version'],
    required: true,
    wingetId: 'OpenJS.NodeJS.LTS',
    installHint: 'winget install --id OpenJS.NodeJS.LTS -e',
  },
  {
    id: 'npm',
    name: 'npm',
    cmd: IS_WIN ? 'npm.cmd' : 'npm',
    args: ['--version'],
    required: true,
    wingetId: 'OpenJS.NodeJS.LTS',
    installHint: '随 Node.js 自动安装',
  },
  {
    id: 'pnpm',
    name: 'pnpm',
    cmd: IS_WIN ? 'pnpm.cmd' : 'pnpm',
    args: ['--version'],
    required: false,
    npmGlobal: 'pnpm',
    installHint: 'npm install -g pnpm',
  },
  {
    id: 'git',
    name: 'Git',
    cmd: 'git',
    args: ['--version'],
    required: true,
    wingetId: 'Git.Git',
    installHint: 'winget install --id Git.Git -e',
  },
  {
    id: 'python',
    name: 'Python',
    cmd: 'python',
    args: ['--version'],
    required: false,
    wingetId: 'Python.Python.3.12',
    installHint: 'winget install --id Python.Python.3.12 -e',
  },
  {
    id: 'uv',
    name: 'uv (Python 包管理)',
    cmd: 'uv',
    args: ['--version'],
    required: false,
    wingetId: 'astral-sh.uv',
    installHint: 'winget install --id astral-sh.uv -e',
  },
  {
    id: 'ffmpeg',
    name: 'FFmpeg',
    cmd: 'ffmpeg',
    args: ['-version'],
    required: false,
    wingetId: 'Gyan.FFmpeg',
    installHint: 'winget install --id Gyan.FFmpeg -e',
  },
  {
    id: 'playwright',
    name: 'Playwright CLI',
    cmd: IS_WIN ? 'playwright.cmd' : 'playwright',
    args: ['--version'],
    required: false,
    npmGlobal: 'playwright',
    installHint: 'npm install -g playwright',
  },
  {
    id: 'winget',
    name: 'Windows Winget',
    cmd: 'winget',
    args: ['--version'],
    required: false,
    installHint: 'Windows 10/11 应用安装程序内置',
  },
];

function firstLine(s) {
  return String(s || '').split(/\r?\n/)[0].trim().slice(0, 120);
}

async function detectBridgeVersion(runtimeCtx) {
  const candidates = [
    runtimeCtx?.dataRoot ? path.join(runtimeCtx.dataRoot, 'app', 'package.json') : '',
    runtimeCtx?.bridgeParentRoot ? path.join(runtimeCtx.bridgeParentRoot, 'package.json') : '',
  ].filter(Boolean);
  for (const p of candidates) {
    const pkg = await safeReadJson(p, null);
    if (pkg?.version) return String(pkg.version);
  }
  const statusJson = runtimeCtx?.dataRoot
    ? await safeReadJson(path.join(runtimeCtx.dataRoot, 'status.json'), null)
    : null;
  if (statusJson?.version) return String(statusJson.version);
  return 'unknown';
}

async function probeInstalledModules(dataRoot) {
  if (!dataRoot) return [];
  const modRoot = path.join(dataRoot, 'modules');
  if (!existsDirSync(modRoot)) return [];
  const out = [];
  try {
    const entries = await fsp.readdir(toFsPath(modRoot), { withFileTypes: true });
    for (const d of entries) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue;
      const pkg = await safeReadJson(path.join(modRoot, d.name, 'package.json'), null);
      const meta = await safeReadJson(path.join(modRoot, d.name, 'manifest.json'), null);
      out.push({
        id: d.name,
        version: String(pkg?.version || meta?.version || '跟随当前 Bridge 版本'),
      });
    }
  } catch {}
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

async function probeGlobalNpmPackages() {
  const npmCmd = IS_WIN ? 'npm.cmd' : 'npm';
  const res = await execFileQuiet(npmCmd, ['list', '-g', '--depth=0', '--json'], 8000);
  if (!res.stdout) return [];
  try {
    const parsed = JSON.parse(res.stdout);
    const deps = parsed?.dependencies || {};
    const skip = new Set(['npm', 'corepack']);
    return Object.entries(deps)
      .filter(([name]) => !skip.has(name))
      .map(([name, info]) => ({
        name,
        version: String(info?.version || ''),
        installHint: `npm install -g ${name}${info?.version ? `@${info.version}` : ''}`,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/**
 * Probe host environment (read-only, async, timeout-protected).
 * Never reads or leaks sensitive environment variables (API keys/tokens).
 */
export async function probeHostEnvironment(runtimeCtx) {
  const [bridgeVersion, modules, globalNpm, tools] = await Promise.all([
    detectBridgeVersion(runtimeCtx),
    probeInstalledModules(runtimeCtx?.dataRoot),
    probeGlobalNpmPackages(),
    Promise.all(
      TOOL_SPECS.map(async (spec) => {
        const res = await execFileQuiet(spec.cmd, spec.args, 4000);
        const binPath = res.ok ? await whereCmd(spec.cmd.replace(/\.cmd$/i, '')) : '';
        return {
          id: spec.id,
          name: spec.name,
          installed: res.ok,
          version: res.ok ? firstLine(res.stdout || res.stderr) : '',
          path: binPath,
          required: spec.required,
          wingetId: spec.wingetId || '',
          npmGlobal: spec.npmGlobal || '',
          installHint: spec.installHint || '',
        };
      })
    ),
  ]);

  let username = '';
  try {
    username = os.userInfo().username;
  } catch {
    username = process.env.USERNAME || process.env.USER || '';
  }

  return {
    probedAt: Date.now(),
    host: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      hostname: os.hostname(),
      username,
      homeDir: normPath(os.homedir()),
      bridgeVersion,
      dataRoot: normPath(runtimeCtx?.dataRoot || ''),
      bridgeParentRoot: normPath(runtimeCtx?.bridgeParentRoot || ''),
    },
    tools,
    globalNpm,
    modules,
  };
}
