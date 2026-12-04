// 图像模型的全新安装：日志认阶段、按磁盘字节算下载进度、Python / git 检查、后台任务（真的脱离进程树起 powershell 跑假 install 脚本）：
// 进度推送、装完回调、出错翻成人话、取消（结束安装进程树）、bridge 重启后接着看、非 Windows 回说明。不跑真安装。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpDir, sleep } from './helpers.mjs';
import { parseInstallLog, downloadBytes, pythonCheck, gitCheck, createImageInstaller, manual, readMarker, canInstallInto } from '../lib/image-install.mjs';
import { alive, killPid } from '../lib/proc.mjs';
import { installed } from '../lib/engines/qwen-image.mjs';

const WIN = process.platform === 'win32';

test('日志认阶段：建环境 → PyTorch → 依赖 → 下权重 → 校验 → 装好；失败原因翻成人话', () => {
  assert.equal(parseInstallLog('').phase, 'prepare');
  assert.equal(parseInstallLog('Model home: E:\\x (about 33 GB; ...)').phase, 'venv');
  const torch = 'Model home: E:\\x\nLooking in indexes: https://download.pytorch.org/whl/cu130\nCollecting torch==2.14.1\n  Downloading torch-2.14.1+cu130-cp312-cp312-win_amd64.whl (2.9 GB)';
  assert.deepEqual([parseInstallLog(torch).phase, parseInstallLog(torch).pct], ['torch', 5]);
  const deps = torch + '\nSuccessfully installed torch-2.14.1\nCollecting diffusers@ git+https://github.com/huggingface/diffusers.git@8b33bfc\nRequirement already satisfied: transformers==5.18.0';
  assert.equal(parseInstallLog(deps).phase, 'deps');
  const dl = deps + '\nDownloading 37 files, 31.42 GB\nVerified: transformer/a.safetensors 5000';
  const p = parseInstallLog(dl);
  assert.deepEqual([p.phase, p.pct, p.files, p.totalGB], ['download', 30, 37, 31.42]);
  assert.match(p.note, /31\.42 GB/);
  assert.equal(parseInstallLog(dl + '\nCheckpoint verified.').phase, 'verify');
  const done = parseInstallLog(dl + '\nCheckpoint verified.\nInstalled. Open Vertex > Images > Qwen Image 2.1 > Local deployment to start.');
  assert.deepEqual([done.phase, done.pct, done.installedLine, done.error], ['done', 100, true, null]);
  assert.match(parseInstallLog(torch + "\nthrow : CUDA PyTorch installation failed").error, /PyTorch/);
  assert.match(parseInstallLog("python : The term 'python' is not recognized as the name of a cmdlet").error, /没找到 Python/);
  assert.match(parseInstallLog(dl + '\nRuntimeError: Hash/size mismatch: a.bin').error, /校验没过/);
  assert.match(parseInstallLog(dl + '\nCheckpoint download or verification failed').error, /下载权重失败/);
});

test('下载进度：按 model-manifest.json 对 model/ 下的文件与 .part（assets/ 不算）', () => {
  const t = tmpDir('lm-p-inst-');
  try {
    const home = t.dir;
    assert.equal(downloadBytes(home), null);
    writeFileSync(path.join(home, 'model-manifest.json'), JSON.stringify({ Data: { Files: [
      { Type: 'blob', Path: 'a.bin', Size: 1000 }, { Type: 'blob', Path: 'sub/b.bin', Size: 3000 }, { Type: 'tree', Path: 'sub', Size: 0 }, { Type: 'blob', Path: 'assets/x.png', Size: 99999 },
    ] } }));
    mkdirSync(path.join(home, 'model', 'sub'), { recursive: true });
    writeFileSync(path.join(home, 'model', 'a.bin'), Buffer.alloc(1000));
    writeFileSync(path.join(home, 'model', 'sub', 'b.bin.part'), Buffer.alloc(1200));
    assert.deepEqual(downloadBytes(home), { done: 2200, total: 4000 });
  } finally { t.cleanup(); }
});

test('Python 检查：py -3 / python，≥ 3.11；商店占位的 python.exe 不算；git', async () => {
  const runner = (table) => async (exe, args) => table[[exe, ...args].join(' ')] || { code: 9009, stdout: '', stderr: '' };
  let c = await pythonCheck({ platform: 'win32', runner: runner({ 'py -3 --version': { code: 0, stdout: 'Python 3.12.4\r\n', stderr: '' } }) });
  assert.deepEqual([c.id, c.title, c.ok, c.exe, c.onPath], ['python', 'Python', 'ok', 'py', false]);
  assert.match(c.value, /3\.12\.4/);
  c = await pythonCheck({ platform: 'win32', runner: runner({ 'python --version': { code: 0, stdout: 'Python 3.10.11', stderr: '' } }) });
  assert.equal(c.ok, 'fail');
  assert.match(c.fix, /3\.11/);
  c = await pythonCheck({ platform: 'win32', runner: runner({}) });
  assert.deepEqual([c.ok, c.value], ['fail', '没找到']);
  c = await pythonCheck({ platform: 'win32', runner: runner({ 'py -3 --version': { code: 0, stdout: 'Python 3.11.9' }, 'python --version': { code: 0, stdout: 'Python 3.13.1' } }) });
  assert.deepEqual([c.ok, c.exe, c.onPath], ['ok', 'python', true]);
  c = await pythonCheck({ platform: 'linux', runner: runner({ 'python3 --version': { code: 0, stdout: 'Python 3.12.1' } }) });
  assert.equal(c.exe, 'python3');
  assert.equal((await gitCheck({ runner: runner({ 'git --version': { code: 0, stdout: 'git version 2.47.1.windows.1' } }) })).ok, 'ok');
  assert.equal((await gitCheck({ runner: runner({}) })).ok, 'fail');
});

// 假 install 脚本：参数同 install.ps1（-ModelHome），输出同样的标记行
const OK_SCRIPT = String.raw`param([string]$ModelHome = '')
$ErrorActionPreference = 'Stop'
Write-Host "Model home: $ModelHome (about 33 GB; fake)"
Start-Sleep -Milliseconds 300
Write-Host "Looking in indexes: https://download.pytorch.org/whl/cu130"
Write-Host "Collecting torch==2.14.1"
Start-Sleep -Milliseconds 300
Write-Host "Requirement already satisfied: transformers==5.18.0"
$m = Join-Path $ModelHome 'model'
New-Item -ItemType Directory -Force -Path (Join-Path $m 'sub') | Out-Null
'{"Data":{"Files":[{"Type":"blob","Path":"a.bin","Size":2000},{"Type":"blob","Path":"sub/b.bin","Size":2000},{"Type":"blob","Path":"assets/x.png","Size":5}]}}' | Set-Content -Path (Join-Path $ModelHome 'model-manifest.json') -Encoding ascii
Write-Host "Downloading 2 files, 0.0 GB"
[IO.File]::WriteAllBytes((Join-Path $m 'a.bin'), (New-Object byte[] 2000))
Start-Sleep -Milliseconds 1200
Write-Host "Verified: a.bin 2000"
[IO.File]::WriteAllBytes((Join-Path (Join-Path $m 'sub') 'b.bin'), (New-Object byte[] 2000))
$v = Join-Path (Join-Path $ModelHome 'venv') 'Scripts'
New-Item -ItemType Directory -Force -Path $v | Out-Null
'' | Set-Content -Path (Join-Path $v 'python.exe')
'{"repo":"x","files":2}' | Set-Content -Path (Join-Path $m '.verified.json') -Encoding ascii
Write-Host "Checkpoint verified."
Write-Host "Installed. Open Vertex > Images > Qwen Image 2.1 > Local deployment to start."
`;
const FAIL_SCRIPT = String.raw`param([string]$ModelHome = '')
$ErrorActionPreference = 'Stop'
Write-Host "Model home: $ModelHome (fake)"
Write-Host "Downloading 2 files, 0.0 GB"
throw 'Checkpoint download or verification failed'
`;
const SLOW_SCRIPT = String.raw`param([string]$ModelHome = '')
Write-Host "Model home: $ModelHome (fake)"
Write-Host "Collecting torch==2.14.1"
Start-Sleep -Seconds 60
`;

function mkInstaller(t, scriptText, extra = {}) {
  const script = path.join(t.dir, `fake-install-${Math.random().toString(36).slice(2, 8)}.ps1`);
  writeFileSync(script, scriptText);
  const updates = [];
  const dones = [];
  const opts = {
    file: path.join(t.dir, 'image-install.json'), logFile: path.join(t.dir, 'logs', 'install-image.log'),
    onUpdate: (s) => updates.push(s), onDone: (h) => dones.push(h), script, pollMs: 150,
    prereq: async () => ({ python: { id: 'python', title: 'Python', ok: 'ok', value: 'Python 3.12', exe: 'python', args: [], onPath: true }, git: { id: 'git', title: 'git', ok: 'ok', value: 'git 2' } }),
    ...extra,
  };
  return { inst: createImageInstaller(opts), updates, dones, opts };
}
async function until(fn, ms = 20_000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; }

test('安装任务：跳出进程树跑脚本 → 进度按阶段与下载字节走 → 装好回调登记；状态落盘', { skip: !WIN && '只在 Windows 上跑 install.ps1' }, async () => {
  const t = tmpDir('lm-p-inst-');
  const home = path.join(t.dir, 'qwen-image-2.1');
  const { inst, updates, dones, opts } = mkInstaller(t, OK_SCRIPT);
  let pid = 0;
  try {
    await assert.rejects(inst.start({ home: 'relative' }), (e) => e.status === 400);
    const s0 = await inst.start({ home });
    pid = JSON.parse(readFileSync(opts.file, 'utf8')).pid;
    assert.equal(s0.state, 'run');
    assert.ok(pid > 0);
    await assert.rejects(inst.start({ home }), (e) => e.status === 409, '同时只装一个');
    assert.ok(await until(() => inst.snapshot().state === 'done'), '装好了：' + JSON.stringify(inst.snapshot()));
    const phases = [...new Set(updates.map((u) => u.phase))];
    assert.ok(phases.includes('download'), phases.join(','));
    const mid = updates.find((u) => u.phase === 'download' && u.pct > 30 && u.pct < 99);
    assert.ok(mid, '下载阶段的进度按字节算出中间值：' + updates.map((u) => `${u.phase}:${u.pct}`).join(' '));
    assert.match(mid.note, /GB/);
    const last = inst.snapshot();
    assert.equal(last.pct, 100);
    assert.ok(last.logTail.some((l) => /Installed\./.test(l)));
    assert.deepEqual(dones, [home]);
    assert.ok(installed(home));
    assert.equal(JSON.parse(readFileSync(opts.file, 'utf8')).state, 'done');
    // 安装标记：本插件写的、列了会建的那几项、装完 done:true
    const mk = readMarker(home);
    assert.equal(mk.by, 'local-models');
    assert.equal(mk.done, true);
    assert.ok(mk.items.includes('venv') && mk.items.includes('model'));
  } finally { if (pid && alive(pid)) await killPid(pid); inst.dispose(); t.cleanup(); }
});

test('安装任务：脚本失败 → 出错翻成人话、带日志尾巴；没装好不回调', { skip: !WIN && '只在 Windows 上跑 install.ps1' }, async () => {
  const t = tmpDir('lm-p-inst-');
  const { inst, dones } = mkInstaller(t, FAIL_SCRIPT);
  try {
    await inst.start({ home: path.join(t.dir, 'h') });
    assert.ok(await until(() => inst.snapshot().state === 'error'));
    const s = inst.snapshot();
    assert.match(s.error, /下载权重失败/);
    assert.ok(s.logTail.length > 0);
    assert.deepEqual(dones, []);
  } finally { inst.dispose(); t.cleanup(); }
});

test('安装任务：bridge 重启后接着看（新实例认回在跑的进程）、取消结束整棵安装进程树', { skip: !WIN && '只在 Windows 上跑 install.ps1' }, async () => {
  const t = tmpDir('lm-p-inst-');
  const home = path.join(t.dir, 'h');
  const a = mkInstaller(t, SLOW_SCRIPT);
  let pid = 0;
  try {
    await a.inst.start({ home });
    pid = a.inst.snapshot().state === 'run' ? JSON.parse(readFileSync(a.opts.file, 'utf8')).pid : 0;
    assert.ok(await until(() => a.inst.snapshot().phase === 'torch'), JSON.stringify(a.inst.snapshot()));
    a.inst.dispose();   // 插件撤掉（不停安装）
    // 「重启」：同一个状态文件起新实例
    const b = createImageInstaller({ ...a.opts, onUpdate: () => {}, onDone: () => {} });
    const s = await b.resume();
    assert.equal(s.state, 'run');
    assert.ok(alive(pid));
    const c = await b.cancel();
    assert.equal(c.state, 'cancelled');
    assert.ok(await until(() => !alive(pid), 10_000), '安装进程结束了');
    b.dispose();
    // 再起一个实例：取消过的不会被当成在跑
    const d = createImageInstaller({ ...a.opts, onUpdate: () => {}, onDone: () => {} });
    assert.equal((await d.resume()).state, 'cancelled');
    d.dispose();
    pid = 0;
  } finally { if (pid && alive(pid)) await killPid(pid); t.cleanup(); }
});

test('不是 Windows：不自动装，回照着做的说明（建 venv、装 PyTorch 与依赖、下权重）', async () => {
  const t = tmpDir('lm-p-inst-');
  try {
    const { inst } = mkInstaller(t, OK_SCRIPT, { platform: 'linux' });
    await assert.rejects(inst.start({ home: '/srv/qwen' }), (e) => e.status === 400 && e.manual?.commands?.length === 4);
    const m = manual('/srv/qwen');
    assert.match(m.text, /不是 Windows/);
    assert.match(m.commands[0], /venv/);
    assert.match(m.commands[2], /requirements\.txt/);
    assert.match(m.commands[3], /download-model\.py.*\/srv\/qwen\/model/);
  } finally { t.cleanup(); }
});

test('只装进空目录或新建目录：非空目录拒装；本插件没装完的（标记 done:false）允许续装', async () => {
  const t = tmpDir('lm-p-inst-');
  try {
    const { inst } = mkInstaller(t, OK_SCRIPT, { launch: async () => { throw new Error('不该起'); } });
    const full = path.join(t.dir, 'full'); mkdirSync(full, { recursive: true }); writeFileSync(path.join(full, 'photo.jpg'), 'x');
    await assert.rejects(inst.start({ home: full }), (e) => e.status === 400 && /已经有东西了，换一个空目录/.test(e.message));
    assert.equal(canInstallInto(path.join(t.dir, 'nope')), true);
    const empty = path.join(t.dir, 'empty'); mkdirSync(empty);
    assert.equal(canInstallInto(empty), true);
    const half = path.join(t.dir, 'half'); mkdirSync(path.join(half, 'model'), { recursive: true });
    writeFileSync(path.join(half, '.local-models-install.json'), JSON.stringify({ by: 'local-models', items: ['venv', 'model'], done: false }));
    assert.equal(canInstallInto(half), true, '自己没装完的可以续装');
    writeFileSync(path.join(half, '.local-models-install.json'), JSON.stringify({ by: 'local-models', items: ['venv', 'model'], done: true }));
    assert.equal(canInstallInto(half), false, '装完的不再往里装');
    writeFileSync(path.join(half, '.local-models-install.json'), JSON.stringify({ by: 'someone', items: [], done: false }));
    assert.equal(canInstallInto(half), false, '别人写的标记不算');
  } finally { t.cleanup(); }
});
