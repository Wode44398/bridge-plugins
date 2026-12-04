// 图像模型的全新安装（第二轮契约 3.7）：Windows 上跑 install.ps1 成一个后台任务。
//
// 脚本：优先用 bridge 程序目录下 Studio 自带的 modules/studio/local-image/install.ps1，不在就用插件自带的副本（lib/engines/qwen-image/）。
//   参数只有 -ModelHome <目录>；它依次：建 venv（`python -m venv`）→ pip 装 CUDA 版 PyTorch → pip 装 requirements.txt（diffusers 从 GitHub 装，要 git）
//   → download-model.py 从 ModelScope 下权重并逐个校验 sha256（断点续传：已校验的跳过，.part 接着下）→ 打「Installed.」。
//   失败时 throw 一句英文（Could not create Python environment / CUDA PyTorch installation failed / Inference dependencies installation failed /
//   Checkpoint download or verification failed），退出码非 0。
// 任务：照第一轮的办法跳出 bridge 的进程树起 powershell（lib/proc.mjs），PID 与日志落盘（<数据目录>/image-install.json、logs/install-image.log），
//   bridge 重启后接着看进度；重跑 = 再起一次脚本（它本身可续传）。取消 = 结束这棵安装进程树（只按自己记下的 PID，带 /T：pip、curl 是它的子孙）。
// 进度：日志里认阶段（建环境 1% → PyTorch 5% → 依赖 22% → 下权重 30–99% → 装好 100%）；下权重那段按磁盘上已下的字节数
//   （home/model-manifest.json 里的文件清单 + model/ 下的文件与 .part 大小）算，31 GB 的单个大文件也能看到在走。
// 装完：home 下 venv 的 python 与 model/.verified.json 都在 → onDone(home)（index 据此登记图像模型）。
// 非 Windows：不自动装，manual(home) 回一段照着做的说明。
// 先确认 Python：py -3 / python（≥ 3.11：download-model.py 用了 3.11 才有的 hashlib.file_digest）、git（装 diffusers）。
//   PATH 上没有 python、只有 py 启动器时，先用 `py -3 -m venv` 把 venv 建好（脚本看到 venv 在就跳过建环境）。

import path from 'node:path';
import { existsSync, readFileSync, statSync, openSync, readSync, closeSync, appendFileSync, mkdirSync, readdirSync } from 'node:fs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { launchDetached, alive, verify, run, killPid } from './proc.mjs';
import { findScript, installed, pythonOf } from './engines/qwen-image.mjs';

const WIN = process.platform === 'win32';

// ── 安装标记：<home>/.local-models-install.json ──
// 只装进空目录或新建的目录；开装时写 { by:'local-models', items:[安装会建的那几项], done:false }，装成功改 done:true。
// 有这个标记（且是本插件写的）才算插件自己装的：登记来源记 install、移除时只删 items 里列的项和标记本身。
// 例外：本插件自己没装完的目录（标记在、done:false）允许续装。
export const MARKER = '.local-models-install.json';
export const INSTALL_ITEMS = ['venv', 'model', 'model-manifest.json', 'settings.json', 'settings.json.tmp', 'runtime.key'];
/** 读标记：本插件写的回 { by, items, done, … }，没有 / 不是它写的回 null。 */
export function readMarker(home) {
  if (!home) return null;
  const m = readJson(path.join(home, MARKER), null);
  return m && m.by === 'local-models' && Array.isArray(m.items) ? m : null;
}
export function writeMarker(home, patch) {
  const cur = readMarker(home) || { by: 'local-models', items: [...INSTALL_ITEMS], done: false };
  writeJsonAtomic(path.join(home, MARKER), { ...cur, ...patch, by: 'local-models' });
}
/** 能不能往这个目录里装：不存在、空的、或本插件没装完的。 */
export function canInstallInto(home) {
  let names = [];
  try { names = readdirSync(home); } catch { return true; }
  if (!names.length) return true;
  const mk = readMarker(home);
  return !!(mk && mk.done === false);
}
const MARK = '==== bridge 本机模型：开始安装图像模型 ====';

export const PHASES = [
  { id: 'prepare', pct: 0, note: '准备' },
  { id: 'venv', pct: 1, note: '建 Python 环境' },
  { id: 'torch', pct: 5, note: '装 PyTorch（CUDA 版，约 3 GB）' },
  { id: 'deps', pct: 22, note: '装推理依赖（diffusers、transformers）' },
  { id: 'download', pct: 30, note: '下载权重' },
  { id: 'verify', pct: 99, note: '校验权重' },
  { id: 'done', pct: 100, note: '装好了' },
];
const ERRORS = [
  [/Could not create Python environment/i, '建 Python 环境失败：确认装了 Python 3.11 以上（python.org 的安装包，勾上 Add to PATH）'],
  [/(python|py)(\.exe)?['"]? (is not recognized|: The term)/i, '没找到 Python：到 python.org 装 Python 3.12（勾上 Add to PATH），装完再点「安装」'],
  [/CUDA PyTorch installation failed/i, '装 PyTorch 失败：多半是网络（download.pytorch.org 连不上）或磁盘满了，日志尾巴里有原因'],
  [/Inference dependencies installation failed/i, '装推理依赖失败：diffusers 要从 GitHub 装（要装 git、能连上 GitHub），日志尾巴里有原因'],
  [/Hash\/size mismatch/i, '权重文件校验没过（下坏了）：再点一次「安装」会重新下这个文件'],
  [/Checkpoint download or verification failed/i, '下载权重失败：多半是网络（modelscope.cn 连不上）或磁盘满了；再点一次「安装」会接着下'],
];

/**
 * 从日志认阶段与出错原因。text = 这次安装的日志（最后一个开始标记之后）。
 * 回 { phase, pct, note, error?, installedLine, totalGB? }。下权重阶段的 pct 由调用方按磁盘字节数细化。
 */
export function parseInstallLog(text) {
  const t = String(text || '');
  let phase = 'prepare';
  const at = (re) => re.test(t);
  if (at(/^Model home:/m)) phase = 'venv';
  if (at(/^(Collecting|Downloading|Requirement already satisfied:|Looking in indexes:.*pytorch).*torch/im) || at(/download\.pytorch\.org/i)) phase = 'torch';
  if (at(/^(Collecting|Requirement already satisfied:)\s*(diffusers|transformers|accelerate|pillow)/im) || at(/git\+https:\/\/github\.com\/huggingface\/diffusers/i)) phase = 'deps';
  const dl = /^Downloading (\d+) files, ([\d.]+) GB/m.exec(t);
  if (dl) phase = 'download';
  if (at(/^Checkpoint verified\./m)) phase = 'verify';
  const installedLine = at(/^Installed\./m);
  if (installedLine) phase = 'done';
  const p = PHASES.find((x) => x.id === phase);
  let error = null;
  for (const [re, msg] of ERRORS) if (re.test(t)) { error = msg; break; }
  return { phase, pct: p.pct, note: dl && phase === 'download' ? `下载权重（${dl[2]} GB，${dl[1]} 个文件）` : p.note, error, installedLine, ...(dl ? { files: Number(dl[1]), totalGB: Number(dl[2]) } : {}) };
}

/** 权重下了多少：按 home/model-manifest.json（download-model.py 写的）对 model/ 下的文件与 .part。回 { done, total }（字节）或 null。 */
export function downloadBytes(home) {
  const m = readJson(path.join(home, 'model-manifest.json'), null);
  const files = (m?.Data?.Files || []).filter((f) => f?.Type === 'blob' && typeof f.Path === 'string' && !f.Path.startsWith('assets/'));
  if (!files.length) return null;
  let done = 0, total = 0;
  for (const f of files) {
    const size = Number(f.Size) || 0;
    total += size;
    const target = path.join(home, 'model', ...f.Path.split('/'));
    let got = 0;
    try { got = statSync(target).size; } catch { try { got = statSync(target + '.part').size; } catch {} }
    done += Math.min(size, got);
  }
  return { done, total };
}

/** 读日志从 offset 起的部分（最多 4 MB，太长取末尾）。 */
function readFrom(file, offset = 0) {
  try {
    const size = statSync(file).size;
    const start = Math.max(offset || 0, size - 4 * 1024 * 1024);
    const len = Math.max(0, size - start);
    const fd = openSync(file, 'r');
    try { const b = Buffer.alloc(len); readSync(fd, b, 0, len, start); return b.toString('utf8'); } finally { closeSync(fd); }
  } catch { return ''; }
}
const tailOf = (text, n = 12) => String(text || '').split(/\r?\n/).map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim()).slice(-n);

// ── 先决条件：Python 与 git ──
function parseVersion(s) {
  const m = /Python\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(String(s || ''));
  return m ? { major: +m[1], minor: +m[2], patch: +(m[3] || 0), text: `${m[1]}.${m[2]}${m[3] ? '.' + m[3] : ''}` } : null;
}
/**
 * 找 Python：Windows 先 `py -3` 再 `python`（Microsoft Store 那个占位的 python.exe 不回版本，当没有），别的系统 python3 / python。
 * 回 { id:'python', title:'Python', ok:'ok'|'warn'|'fail', value, fix?, exe?, args?, onPath? }；onPath = PATH 上直接有 python（install.ps1 用的就是它）。
 */
export async function pythonCheck({ platform = process.platform, runner = run } = {}) {
  const tries = platform === 'win32' ? [['py', ['-3']], ['python', []]] : [['python3', []], ['python', []]];
  let best = null; let onPath = false;
  for (const [exe, args] of tries) {
    const r = await runner(exe, [...args, '--version'], { timeout: 10_000 });
    const v = r.code === 0 ? parseVersion(r.stdout + ' ' + r.stderr) : null;
    if (!v) continue;
    if (exe === 'python' || exe === 'python3') onPath = true;
    if (!best || v.minor > best.v.minor) best = { exe, args, v };
  }
  if (!best) return { id: 'python', title: 'Python', ok: 'fail', value: '没找到', fix: '到 python.org 装 Python 3.12（安装时勾上 Add python.exe to PATH），装完再点「安装」' };
  const ok = best.v.major === 3 && best.v.minor >= 11;
  return {
    id: 'python', title: 'Python', ok: ok ? 'ok' : 'fail', value: `Python ${best.v.text}（${[best.exe, ...best.args].join(' ')}）`,
    ...(ok ? {} : { fix: `Python ${best.v.text} 太旧：下权重的脚本要 3.11 以上。到 python.org 装 Python 3.12 再点「安装」` }),
    exe: best.exe, args: best.args, onPath,
  };
}
export async function gitCheck({ runner = run } = {}) {
  const r = await runner('git', ['--version'], { timeout: 10_000 });
  const m = r.code === 0 && /git version\s+(\S+)/i.exec(r.stdout);
  return m ? { id: 'git', title: 'git', ok: 'ok', value: `git ${m[1]}` } : { id: 'git', title: 'git', ok: 'fail', value: '没找到', fix: '推理依赖 diffusers 要从 GitHub 装，得先装 git（git-scm.com），装完再点「安装」' };
}

/** 非 Windows：照着做的说明（脚本目录用 Studio 自带的或插件自带的那份）。 */
export function manual(home) {
  const dir = path.dirname(findScript('requirements.txt')?.file || findScript('server.py')?.file || '');
  const py = path.posix.join(home.replace(/\\/g, '/'), 'venv/bin/python');
  return {
    text: '这台不是 Windows，图像模型要照下面几步自己装（权重约 31 GB，加上 Python 环境约 33 GB；要 N 卡、CUDA 驱动、Python 3.11 以上和 git）。装完回到这里点「登记」。',
    commands: [
      `python3 -m venv "${home}/venv"`,
      `"${py}" -m pip install 'torch==2.14.1' 'torchvision==0.29.1' --index-url https://download.pytorch.org/whl/cu130`,
      `"${py}" -m pip install -r "${dir}/requirements.txt"`,
      `"${py}" "${dir}/download-model.py" "${home}/model"`,
    ],
  };
}

/**
 * deps：
 *   file          任务状态落盘（<数据目录>/image-install.json）
 *   logFile       安装日志（<数据目录>/logs/install-image.log）
 *   onUpdate(snapshot)   状态变了（index 推 install-image 事件）
 *   onDone(home)  装好了（index 登记图像模型）
 *   log
 *   测试用：script（换掉 install.ps1）、launch（换掉 launchDetached）、pollMs、platform、prereq（换掉 Python / git 检查）、shell（换掉 powershell.exe）
 */
export function createImageInstaller(deps) {
  const pollMs = deps.pollMs ?? 2000;
  const platform = deps.platform || process.platform;
  const log = deps.log || (() => {});
  let st = readJson(deps.file, null);
  if (!st || typeof st !== 'object') st = { state: 'idle' };
  let timer = null;
  let disposed = false;
  let starting = false;

  const save = () => { try { writeJsonAtomic(deps.file, st); } catch {} };
  const snapshot = () => {
    const text = st.state === 'idle' ? '' : readFrom(deps.logFile, st.logOffset || 0);
    return {
      state: st.state, pct: st.pct ?? 0, note: st.note || '', phase: st.phase || '', error: st.error || null,
      logTail: text ? tailOf(text) : [], home: st.home || '', startedAt: st.startedAt || null, endedAt: st.endedAt || null,
    };
  };
  const push = () => { save(); try { deps.onUpdate?.(snapshot()); } catch {} };

  function evaluate() {
    const text = readFrom(deps.logFile, st.logOffset || 0);
    const p = parseInstallLog(text);
    let pct = p.pct;
    let note = p.note;
    if (p.phase === 'download' && st.home) {
      const b = downloadBytes(st.home);
      if (b?.total) {
        pct = Math.min(98, 30 + Math.floor((b.done / b.total) * 68));
        note = `下载权重：${(b.done / 1e9).toFixed(1)} / ${(b.total / 1e9).toFixed(1)} GB`;
      }
    }
    return { ...p, pct, note };
  }

  async function tick() {
    if (st.state !== 'run') return stopPolling();
    const p = evaluate();
    const live = alive(st.pid);
    if (live) {
      if (p.pct !== st.pct || p.note !== st.note) { st.pct = p.pct; st.note = p.note; st.phase = p.phase; push(); }
      return;
    }
    // 进程没了：看结果
    if (st.wrapper && alive(st.wrapper)) return;   // 外层 cmd 还在（日志还没刷完），下一轮再看
    stopPolling();
    finish(p);
  }

  function finish(p) {
    st.endedAt = Date.now();
    if (p.installedLine && installed(st.home)) {
      try { writeMarker(st.home, { done: true, doneAt: Date.now() }); } catch {}
      Object.assign(st, { state: 'done', pct: 100, note: '装好了', phase: 'done', error: null });
      push();
      log(`图像模型装好了：${st.home}`);
      try { deps.onDone?.(st.home); } catch (e) { log('登记图像模型出错：' + (e?.message || e)); }
      return;
    }
    if (st.state === 'cancelled') { push(); return; }
    const last = tailOf(readFrom(deps.logFile, st.logOffset || 0), 1)[0] || '';
    Object.assign(st, { state: 'error', error: p.error || (last ? `安装没完成：${last.slice(0, 200)}` : '安装进程退出了，没有输出'), pct: p.pct, phase: p.phase });
    push();
    log(`图像模型安装失败：${st.error}`);
  }

  function startPolling() {
    if (timer || disposed) return;
    timer = setInterval(() => { tick().catch(() => {}); }, pollMs);
    timer.unref?.();
  }
  function stopPolling() { if (timer) { clearInterval(timer); timer = null; } }

  /** 先决条件（Windows：Python、git）。 */
  async function prereqs() {
    if (deps.prereq) return deps.prereq();
    const [python, git] = await Promise.all([pythonCheck({ platform }), gitCheck()]);
    return { python, git };
  }

  /** 开装。home：装到哪（绝对路径）。立即返回；进度走 onUpdate。 */
  async function start({ home }) {
    if (platform !== 'win32') throw Object.assign(new Error('这台不是 Windows：照「照着做」的说明自己装，装完点「登记」'), { status: 400, manual: manual(home) });
    if (!home || !path.isAbsolute(home)) throw Object.assign(new Error('装到哪要是一个绝对路径'), { status: 400 });
    if (/["%\r\n]/.test(home)) throw Object.assign(new Error('目录里不能有双引号、百分号'), { status: 400 });
    if (st.state === 'run' || starting) throw Object.assign(new Error('已经在装了'), { status: 409 });
    const script = deps.script || findScript('install.ps1')?.file;
    if (!script) throw Object.assign(new Error('找不到 install.ps1'), { status: 500 });
    starting = true;
    try {
      const pre = await prereqs();
      const bad = [pre.python, pre.git].filter((c) => c && c.ok === 'fail');
      if (bad.length) throw Object.assign(new Error(bad.map((c) => `${c.title}：${c.fix || c.value}`).join('；')), { status: 400, checks: pre });
      if (!canInstallInto(home)) throw Object.assign(new Error('这个目录里已经有东西了，换一个空目录'), { status: 400 });
      try { mkdirSync(path.dirname(deps.logFile), { recursive: true }); } catch {}
      try { mkdirSync(home, { recursive: true }); } catch (e) { throw Object.assign(new Error(`建不了目录 ${home}：${e?.message || e}`), { status: 400 }); }
      writeMarker(home, { done: false, startedAt: Date.now() });
      appendFileSync(deps.logFile, `\n${MARK} ${new Date().toISOString()}\n`);
      const logOffset = statSync(deps.logFile).size;
      // PATH 上没有 python、只有 py 启动器：先替脚本把 venv 建好
      if (pre.python && !pre.python.onPath && pre.python.exe && !existsSync(pythonOf(home))) {
        appendFileSync(deps.logFile, `用 ${[pre.python.exe, ...pre.python.args].join(' ')} 建 venv\n`);
        const r = await run(pre.python.exe, [...pre.python.args, '-m', 'venv', path.join(home, 'venv')], { timeout: 300_000 });
        if (r.code !== 0) throw Object.assign(new Error(`建 Python 环境失败：${(r.stderr || r.stdout).trim().slice(0, 200)}`), { status: 500 });
      }
      const launch = deps.launch || launchDetached;
      const shell = deps.shell || 'powershell.exe';
      let h;
      try {
        h = await launch({
          exe: shell, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-ModelHome', home],
          env: { PYTHONUNBUFFERED: '1', PIP_PROGRESS_BAR: 'off', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_INPUT: '1' },
          cwd: path.dirname(script), logFile: deps.logFile, child: true,
        });
      } catch (e) {
        // 脚本一起来就跑完了（多半是一开头就出错），启动器没来得及看到它：日志里有输出就按日志收尾
        if (!readFrom(deps.logFile, logOffset).trim()) throw e;
        st = { state: 'run', home, script, pid: 0, created: 0, logOffset, startedAt: Date.now(), pct: 0, note: '准备', phase: 'prepare', error: null };
        finish(evaluate());
        return snapshot();
      }
      st = { state: 'run', home, script, pid: h.pid, created: h.created || 0, ...(h.wrapper ? { wrapper: h.wrapper, wrapperCreated: h.wrapperCreated || 0 } : {}), logOffset, startedAt: Date.now(), pct: 0, note: '准备', phase: 'prepare', error: null };
      log(`开始安装图像模型到 ${home}（${script}，PID ${h.pid}）`);
      push();
      startPolling();
      return snapshot();
    } finally { starting = false; }
  }

  /** 取消：结束安装进程树（只按自己记下的 PID）。已下的权重留着，下次接着下。 */
  async function cancel() {
    if (st.state !== 'run') return snapshot();
    stopPolling();
    st.state = 'cancelled'; st.endedAt = Date.now(); st.note = '取消了（已下的权重留着，再装会接着下）';
    if (WIN && st.pid && alive(st.pid)) await run('taskkill', ['/PID', String(st.pid), '/T', '/F'], { timeout: 15_000 });
    else if (st.pid) await killPid(st.pid);
    if (st.wrapper) await killPid(st.wrapper);
    push();
    return snapshot();
  }

  /** 启用时：上次在跑的接着看（进程还在）或收尾（进程没了）。 */
  async function resume() {
    if (st.state !== 'run') return snapshot();
    const ok = await verify({ pid: st.pid, created: st.created }).catch(() => false);
    if (ok) { log(`接着看图像模型的安装进度（PID ${st.pid}）`); startPolling(); return snapshot(); }
    finish(evaluate());
    return snapshot();
  }

  function dispose() { disposed = true; stopPolling(); }

  return { start, cancel, resume, snapshot, dispose, prereqs, _tick: tick };
}
