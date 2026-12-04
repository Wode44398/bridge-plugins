// 进程：脱离 bridge 的进程树启动引擎、查进程（创建时间 / 命令行 / 父进程）、按 PID 结束、端口探空。
//
// 为什么要脱离进程树：正式服重启时用 taskkill /T 收 bridge 的整棵树，引擎若是 bridge 的子孙（哪怕 detached）会被一起杀，
// 显卡上几十 GB 的模型白白重载。做法：
//   Windows   经 PowerShell 调 Invoke-CimMethod Win32_Process Create——新进程由 WMI 服务（WmiPrvSE）创建，父进程不是我们，
//             直接拿到 PID；Win32_ProcessStartup 的 ShowWindow=0 藏窗口。环境变量不从我们这里继承，要带的变量在命令行里
//             `set` 好（套一层 cmd /c）；要收输出的也经这层 cmd 重定向到日志。llama-server 自己有 --log-file，不用套。
//             CIM 起不来（WMI 服务坏了之类）退到旧 localai.ts 的 `cmd /c start "" /min cmd /c …`（中转的 cmd 立刻退出，
//             新进程的父进程号悬空），再按命令行里的标记把 PID 找回来。
//   Linux / macOS   detached:true + unref()（自成进程组，bridge 的进程组信号收不到它）。
// 台账记 PID + 进程创建时间：PID 会被系统复用，只认两者都对得上的。结束时只按 PID 结束，Windows 不带 /T。

import { spawn, execFile } from 'node:child_process';
import { openSync, closeSync, mkdirSync, statSync, openSync as fsOpen, readSync, closeSync as fsClose } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import net from 'node:net';

const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 跑一条命令拿结果 ─────────────────────────────────────────
export function run(file, args, { timeout = 20_000, env, input } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(file, args, { timeout, windowsHide: true, maxBuffer: 16 << 20, env: env ? { ...process.env, ...env } : process.env, encoding: 'utf8' },
        (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') || (err && !stdout ? String(err.message || '') : '') }));
    } catch (e) { resolve({ code: 127, stdout: '', stderr: String(e?.message || e) }); return; }
    if (input != null) { try { child.stdin.end(input); } catch {} }
  });
}

function powershell(script, { env, timeout = 30_000 } = {}) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { env, timeout });
}

// ── 命令行拼接 ─────────────────────────────────────────────
/** Windows 程序参数的标准加引号法（CommandLineToArgvW / MSVCRT 的规则）。 */
export function quoteWinArg(a) {
  const s = String(a);
  if (s && !/[\s"]/.test(s)) return s;
  let out = '"';
  let bs = 0;
  for (const ch of s) {
    if (ch === '\\') { bs++; continue; }
    if (ch === '"') { out += '\\'.repeat(bs * 2 + 1) + '"'; bs = 0; continue; }
    out += '\\'.repeat(bs) + ch; bs = 0;
  }
  return out + '\\'.repeat(bs * 2) + '"';
}

// 经 cmd 的那一层：引号里 & | < > ^ ( ) 都是字面量，只有 " 与 % 与换行动不了，碰到就拒（参数来自登记表，一般是路径和开关）
const CMD_BAD = /["%\r\n]/;
export function cmdArg(a) {
  const s = String(a);
  if (CMD_BAD.test(s)) throw new Error(`参数里不能有双引号、百分号或换行：${s.slice(0, 80)}`);
  return /^[A-Za-z0-9_\-+=.,:\\/@]+$/.test(s) && s ? s : `"${s}"`;
}

/**
 * 拼一条经 cmd 的命令行：先 set 环境变量，再跑程序，输出追加进日志。
 * bat = true 时用 call（.bat / .cmd 文件）。tag 是给退路找 PID 用的标记（出现在 cmd 的命令行里）。
 */
export function cmdLine({ exe, args = [], env = {}, logFile, tag, bat }) {
  const parts = [];
  if (tag) parts.push(`set "LM_TAG=${tag}"`);
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`环境变量名不合法：${k}`);
    if (CMD_BAD.test(String(v))) throw new Error(`环境变量 ${k} 的值里不能有双引号、百分号或换行`);
    parts.push(`set "${k}=${v}"`);
  }
  const prog = `${bat ? 'call ' : ''}"${exe}"${args.length ? ' ' + args.map(cmdArg).join(' ') : ''}`;
  const redir = logFile ? ` >> "${logFile}" 2>&1` : '';
  parts.push(prog + redir);
  // /s：外层引号整个剥掉、里面原样执行；&& 前面不能留空格（会进 set 的值）
  return `cmd.exe /d /s /c "${parts.join('&& ')}"`;
}

// ── 查进程 ─────────────────────────────────────────────────
/** 进程还在不在（不查创建时间；便宜，健康检查用）。 */
export function alive(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

const PS_ROW = "Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n='Created';e={if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0}}}";

function parseRows(stdout) {
  const t = String(stdout || '').trim();
  if (!t) return [];
  try {
    const j = JSON.parse(t);
    const list = Array.isArray(j) ? j : [j];
    return list.map((r) => ({ pid: Number(r.ProcessId), ppid: Number(r.ParentProcessId) || 0, name: String(r.Name || ''), cmdline: String(r.CommandLine || ''), created: Number(r.Created) || 0 }))
      .filter((r) => r.pid > 0);
  } catch { return []; }
}

/** 按 PID 查：Map<pid, { pid, ppid, name, cmdline, created }>（不在的不出现）。 */
export async function procInfo(pids) {
  const list = [...new Set((pids || []).map(Number).filter((p) => p > 0))];
  const out = new Map();
  if (!list.length) return out;
  if (WIN) {
    const filter = list.map((p) => `ProcessId=${p}`).join(' OR ');
    const r = await powershell(`Get-CimInstance Win32_Process -Filter "${filter}" | ${PS_ROW} | ConvertTo-Json -Compress`);
    for (const row of parseRows(r.stdout)) out.set(row.pid, row);
    return out;
  }
  for (const pid of list) {
    const r = await run('ps', ['-o', 'pid=,ppid=,lstart=,comm=', '-p', String(pid)]);
    const line = r.stdout.trim();
    if (!line) continue;
    const m = /^(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    let cmdline = '';
    try { cmdline = (await run('ps', ['-o', 'args=', '-p', String(pid)])).stdout.trim(); } catch {}
    out.set(pid, { pid, ppid: Number(m[2]), created: Date.parse(m[3]) || 0, name: path.basename(m[4]), cmdline });
  }
  return out;
}

/** 按进程名（Windows 的映像名，如 strata.exe）查全部。 */
export async function procsByName(names) {
  const list = [].concat(names).filter(Boolean);
  if (!list.length) return [];
  if (WIN) {
    const filter = list.map((n) => `Name='${String(n).replace(/'/g, '')}'`).join(' OR ');
    const r = await powershell(`Get-CimInstance Win32_Process -Filter "${filter}" | ${PS_ROW} | ConvertTo-Json -Compress`);
    return parseRows(r.stdout);
  }
  const r = await run('ps', ['-eo', 'pid=,ppid=,comm=']);
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m && list.includes(path.basename(m[3].trim()))) out.push({ pid: Number(m[1]), ppid: Number(m[2]), name: path.basename(m[3].trim()), cmdline: '', created: 0 });
  }
  return out;
}

/** 某个进程的直接子进程。 */
export async function childrenOf(pid) {
  if (!(pid > 0)) return [];
  if (WIN) {
    const r = await powershell(`Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(pid)}" | ${PS_ROW} | ConvertTo-Json -Compress`);
    return parseRows(r.stdout);
  }
  const r = await run('ps', ['-eo', 'pid=,ppid=']);
  return r.stdout.split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter(([p, pp]) => pp === pid && p > 0).map(([p]) => ({ pid: p, ppid: pid, name: '', cmdline: '', created: 0 }));
}

/** 台账里的一条还是不是那个进程：PID 在，且创建时间对得上（差 2 秒内）。 */
export async function verify(entry, info) {
  if (!entry?.pid || !alive(entry.pid)) return false;
  const m = info || (await procInfo([entry.pid]));
  const row = m.get(entry.pid);
  if (!row) return false;
  if (!entry.created || !row.created) return true;
  return Math.abs(row.created - entry.created) <= 2000;
}

// ── 结束进程 ───────────────────────────────────────────────
/** 只结束这一个 PID（Windows 不带 /T：/T 会顺着悬空的父进程号杀到不相干的进程）。等它真的没了再返回。 */
export async function killPid(pid, { waitMs = 8000 } = {}) {
  if (!(pid > 0) || !alive(pid)) return true;
  if (WIN) await run('taskkill', ['/F', '/PID', String(pid)], { timeout: 10_000 });
  else { try { process.kill(pid, 'SIGTERM'); } catch {} }
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await sleep(150);
    if (!WIN && Date.now() > end - waitMs / 2) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  }
  return !alive(pid);
}

// ── 启动 ───────────────────────────────────────────────────
const CIM_CREATE = [
  "$ErrorActionPreference='Stop'",
  '$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
  '$a = @{ CommandLine = $env:LM_CMDLINE; ProcessStartupInformation = $si }',
  'if ($env:LM_CWD) { $a.CurrentDirectory = $env:LM_CWD }',
  '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments $a',
  '$c = 0; $kid = 0; $kc = 0',
  'if ($r.ReturnValue -eq 0) {',
  '  $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $r.ProcessId)',
  '  if ($p -and $p.CreationDate) { $c = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }',
  '  if ($env:LM_CHILD -eq "1") { for ($i = 0; $i -lt 40 -and -not $kid; $i++) { Start-Sleep -Milliseconds 100; $k = Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $r.ProcessId) | Where-Object { $_.Name -ne "conhost.exe" } | Select-Object -First 1; if ($k) { $kid = $k.ProcessId; $kc = ([DateTimeOffset]$k.CreationDate).ToUnixTimeMilliseconds() } } }',
  '}',
  'Write-Output ("" + $r.ReturnValue + " " + $r.ProcessId + " " + $c + " " + $kid + " " + $kc)',
].join('\n');

/**
 * 脱离进程树启动。
 *   exe / args      程序与参数
 *   env             要额外带的环境变量（Windows 会套一层 cmd 在命令行里 set）
 *   cwd             工作目录
 *   logFile         输出追加进这个文件（Windows 也套一层 cmd 重定向）；程序自己写日志的不传
 *   bat             exe 是 .bat / .cmd
 *   child           要的是 cmd 拉起的那个子进程（Windows 套了 cmd 时；bat 里会先跑别的程序的别要）
 * 返回 { pid, created, wrapper?, wrapperCreated?, via: 'cim' | 'start' | 'spawn' }。
 */
export async function launchDetached({ exe, args = [], env = {}, cwd, logFile, bat = false, child = true, via }) {
  if (!exe) throw new Error('没有要启动的程序');
  if (logFile) { try { mkdirSync(path.dirname(logFile), { recursive: true }); } catch {} }
  if (!WIN) return launchPosix({ exe, args, env, cwd, logFile });
  const wrap = bat || !!logFile || Object.keys(env || {}).length > 0;
  const tag = randomBytes(6).toString('hex');
  const line = wrap ? cmdLine({ exe, args, env, logFile, tag, bat }) : [quoteWinArg(exe), ...args.map(quoteWinArg)].join(' ');
  const wantChild = wrap && child;
  // 一、CIM（via:'start' 只给测试用：直接走退路）
  const r = via === 'start' ? { stdout: '', stderr: '跳过' } : await powershell(CIM_CREATE, { env: { LM_CMDLINE: line, LM_CWD: cwd || '', LM_CHILD: wantChild ? '1' : '0' }, timeout: 30_000 });
  const m = /^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(r.stdout || '');
  if (m && m[1] === '0' && Number(m[2]) > 0) {
    const wpid = Number(m[2]); const wc = Number(m[3]);
    if (!wrap) return { pid: wpid, created: wc, via: 'cim' };
    if (wantChild && Number(m[4]) > 0) return { pid: Number(m[4]), created: Number(m[5]), wrapper: wpid, wrapperCreated: wc, via: 'cim' };
    if (wantChild) {
      // 子进程 4 秒里没出现：多半程序一起来就退了（找不到 exe 之类），让调用方看日志
      if (!alive(wpid)) throw new Error('程序一起来就退出了');
      return { pid: wpid, created: wc, via: 'cim' };
    }
    return { pid: wpid, created: wc, via: 'cim' };
  }
  // 二、退路：cmd /c start "" /min cmd /c …（中转进程马上退出），再按标记找回 PID
  const inner = wrap ? line : cmdLine({ exe, args, env, logFile, tag, bat });
  // 外层 cmd 不带 /s：inner 里的 && 与 >> 都落在引号区间里，外层不会拆开它们
  const starter = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', '/min', inner], { detached: true, stdio: 'ignore', windowsHide: true, cwd: cwd || undefined, windowsVerbatimArguments: true });
  starter.unref();
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const q = await powershell(`Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | Where-Object { $_.CommandLine -like '*LM_TAG=${tag}*' } | ${PS_ROW} | ConvertTo-Json -Compress`);
    const rows = parseRows(q.stdout);
    // 中转的那个 cmd 命令行里也带着标记，但它带 start；要的是被 start 起来的那个
    const w = rows.find((x) => !/\bstart\b/i.test(x.cmdline.split('LM_TAG')[0]));
    if (w) {
      if (!child) return { pid: w.pid, created: w.created, via: 'start' };
      for (let j = 0; j < 20; j++) {
        const kids = (await childrenOf(w.pid)).filter((k) => k.name.toLowerCase() !== 'conhost.exe');
        if (kids[0]) return { pid: kids[0].pid, created: kids[0].created, wrapper: w.pid, wrapperCreated: w.created, via: 'start' };
        await sleep(200);
      }
      return { pid: w.pid, created: w.created, via: 'start' };
    }
  }
  throw new Error(`启动失败（CIM：${(r.stderr || r.stdout || '').trim().slice(0, 200) || '没有返回'}；退路也没找到新进程）`);
}

async function launchPosix({ exe, args, env, cwd, logFile }) {
  let fd = 'ignore';
  if (logFile) fd = openSync(logFile, 'a');
  try {
    const c = spawn(exe, args, { detached: true, cwd: cwd || undefined, env: { ...process.env, ...env }, stdio: ['ignore', fd, fd] });
    await new Promise((resolve, reject) => { c.once('spawn', resolve); c.once('error', reject); });
    c.unref();
    const info = await procInfo([c.pid]).catch(() => new Map());
    return { pid: c.pid, created: info.get(c.pid)?.created || Date.now(), via: 'spawn' };
  } finally {
    if (typeof fd === 'number') { try { closeSync(fd); } catch {} }
  }
}

// ── 端口 ───────────────────────────────────────────────────
export function portFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.unref();
    s.once('error', () => resolve(false));
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)));
  });
}

/** 从 start 起往后找第一个空的端口（跳过 avoid 里的）。 */
export async function findFreePort(start, { avoid = [], span = 200, host = '127.0.0.1' } = {}) {
  for (let p = start; p < start + span && p <= 65535; p++) {
    if (avoid.includes(p)) continue;
    if (await portFree(p, host)) return p;
  }
  throw new Error(`${start} 往后 ${span} 个端口都被占了`);
}

// ── 日志尾巴 ───────────────────────────────────────────────
/** 读文件最后 n 行（只读末尾 64 KB），给「引擎起不来」的报错用。 */
export function tailFile(file, n = 20) {
  try {
    const size = statSync(file).size;
    const len = Math.min(size, 64 * 1024);
    const fd = fsOpen(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim()).slice(-n);
    } finally { fsClose(fd); }
  } catch { return []; }
}

// ── 内存 ───────────────────────────────────────────────────
/** 进程的工作集（实际占着的内存，字节）；读不到回 0。 */
export async function workingSet(pid) {
  if (!(pid > 0)) return 0;
  if (WIN) {
    const r = await powershell(`(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).WorkingSet64`, { timeout: 10_000 });
    return Number(String(r.stdout).trim()) || 0;
  }
  const r = await run('ps', ['-o', 'rss=', '-p', String(pid)]);
  return (Number(r.stdout.trim()) || 0) * 1024;
}

// ── 连子进程一起结束（不用 /T）──
/**
 * 先逐个结束它的子进程（递归，最多 depth 层），再结束它自己。子进程要核对创建时间不早于父进程
 * （进程号被复用时，悬空的父进程号会指到不相干的进程，/T 会顺着杀过去；这里只认真的子孙）。
 * created：父进程的创建时间（毫秒）；不给就现查。回结束了的 PID 列表。
 */
export async function killWithChildren(pid, { created = 0, depth = 3 } = {}) {
  const out = [];
  if (!(pid > 0) || !alive(pid)) return out;
  let born = created;
  if (!born) { try { born = (await procInfo([pid])).get(pid)?.created || 0; } catch {} }
  if (depth > 0) {
    let kids = [];
    try { kids = await childrenOf(pid); } catch {}
    for (const k of kids) {
      if (!k.pid || k.pid === process.pid) continue;
      if (born && k.created && k.created + 1000 < born) continue;   // 比父进程还早：不是它的孩子（父进程号被复用了）
      if (!born || !k.created) continue;                             // 对不上创建时间就不动
      out.push(...await killWithChildren(k.pid, { created: k.created, depth: depth - 1 }));
    }
  }
  if (await killPid(pid)) out.push(pid);
  return out;
}
