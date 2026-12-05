// 新版 Strata（官方发行版，%LOCALAPPDATA%\Strata）：经 `strata launch` 起、`strata launch --stop` 停。
// 起：脱离进程树跑 strata launch（它会自己核文件、第一次时准备引擎视图、起 owner host 与 serve.server、等到就绪才退出）；
//     我们盯端口的 /health，就绪后把台账换成 owner host 的 PID（launch 那个进程就绪后就退了）。
// 认：serve.server 命令行里 --config 指向 %LOCALAPPDATA%\Strata\launch\<名字>.json；读那份配置的 own_gguf_dir / model_name 对上部署。
// 停：strata launch --stop（排空在途请求再停，约 4 秒）；不行再按 PID 结束 owner host、serve.server、strata.exe、strata-vision.exe。
// 只管发行版这一套：命令行不在 %LOCALAPPDATA%\Strata 下的 Strata 进程（以前从源码装的 E:\Strata）不碰。

import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { launchDetached, procsByName, procInfo, killPid, killWithChildren, alive, tailFile } from '../proc.mjs';
import { cliPath, installed, launchArgs, stopLaunch, configOfCmd, readRunConfig, isReleaseConfig, lastJson } from '../strata-cli.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const low = (s) => String(s || '').toLowerCase();

export function missingFiles(model, engine) {
  if (!engine) return ['（没有登记新版 Strata）'];
  if (!installed(engine.dir)) return [cliPath(engine.dir)];
  const s = model.strata || {};
  const out = [];
  if (s.modelPath && !existsSync(s.modelPath)) out.push(s.modelPath);
  // 准备出来的文件缺了不算缺（下次加载 Strata 会重新准备）；只看模型本身的文件。
  // 例外：自己的权重装成的「自定义」，文件旁边的引擎视图缺了要报——Strata 重新准备时会去共用的 prepared 文件夹找，用上官方那份（= 跑官方权重）
  const ownDir = s.customId && s.modelPath ? path.resolve(s.modelPath).toLowerCase() + path.sep : '';
  for (const f of s.files || []) {
    if (!f.path || existsSync(f.path)) continue;
    if (!f.prep || (ownDir && path.resolve(f.path).toLowerCase().startsWith(ownDir))) out.push(f.path);
  }
  return [...new Set(out)];
}

export async function start(model, engine, { port, logFile } = {}) {
  const args = [...launchArgs(model.strata, model.launch, port || engine.port || 8082), '--yes', '--no-tui', '--restart', '--output', 'json'];
  // 要 cmd 本身的 PID：就绪前它一直在（strata launch 等到服务就绪才退），就绪后 ready() 换成 owner host
  const h = await launchDetached({ exe: cliPath(engine.dir), args, cwd: engine.dir, logFile, bat: true, child: false });
  return { ...h, port: port || engine.port || 8082, kind: 'strata', v2: true, home: engine.dir, logFile: logFile || '' };
}

/** 端口上的 serve.server 与它的 owner host（命令行里有发行版目录的才算）。 */
export async function serverOn(port, home) {
  const rows = await procsByName(['python.exe', 'python3.exe', 'python']).catch(() => []);
  const srv = rows.find((r) => /serve\.server/i.test(r.cmdline) && new RegExp(`--port"?\\s+"?${Number(port)}\\b`).test(r.cmdline) && isReleaseConfig(home, configOfCmd(r.cmdline)));
  if (!srv) return null;
  const host = rows.find((r) => r.pid === srv.ppid && /strata_control\.runtime/i.test(r.cmdline)) || null;
  return { server: srv, host };
}

export async function ready(port, { handle } = {}) {
  let ok = false;
  try { const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }); ok = r.ok; } catch {}
  if (ok) {
    // 就绪：台账换成 owner host（launch 那个进程马上就退了）；找不到 host 就记 serve.server
    if (handle && !handle.adopted) {
      const s = await serverOn(port, handle.home).catch(() => null);
      const keep = s?.host || s?.server;
      if (keep) {
        if (handle.pid && handle.pid !== keep.pid) { handle.launcher = handle.pid; handle.launcherCreated = handle.created || 0; }
        handle.pid = keep.pid; handle.created = keep.created || 0; handle.server = s.server.pid;
        const cfg = configOfCmd(s.server.cmdline);
        if (cfg) handle.profile = 'launch-' + path.basename(cfg).replace(/\.json$/i, '');
        handle.adopted = true;
      }
    }
    return 'ready';
  }
  // launch 自己报错退出了（文件不全、显存不够……）：日志最后那行 JSON 里有它的话
  if (handle?.logFile && handle.pid && !alive(handle.pid)) {
    const j = lastJson(tailFile(handle.logFile, 6).join('\n'));
    if (j && j.ok === false) return { state: 'error', error: String(j.error?.message || j.error || 'Strata 起不来').slice(0, 400) };
  }
  return 'down';
}

export function isAlive(handle) { return alive(handle?.pid); }

/** 在跑的发行版 Strata：[{ pid（owner host，没有就 serve.server）, created, port, config, modelId?, dep? }]。按运行配置的 own_gguf_dir / profile 对上部署。 */
export async function running(models = [], engine) {
  const home = engine?.dir;
  if (!home) return [];
  const rows = await procsByName(['python.exe', 'python3.exe', 'python']).catch(() => []);
  const out = [];
  for (const srv of rows.filter((r) => /serve\.server/i.test(r.cmdline))) {
    const cfg = configOfCmd(srv.cmdline);
    if (!isReleaseConfig(home, cfg)) continue;
    const host = rows.find((r) => r.pid === srv.ppid && /strata_control\.runtime/i.test(r.cmdline));
    const port = Number(/--port"?\s+"?(\d+)/.exec(srv.cmdline)?.[1]) || engine.port || 8082;
    const conf = readRunConfig(cfg) || {};
    const profile = 'launch-' + path.basename(cfg).replace(/\.json$/i, '');
    let hit = null;
    for (const m of models) {
      for (const d of m.deploys || []) {
        if (d.kind !== 'strata' || d.engine !== engine.id) continue;
        const s = d.strata || {};
        if ((s.profile && s.profile === profile) || (s.modelPath && conf.own_gguf_dir && low(path.resolve(s.modelPath)) === low(path.resolve(conf.own_gguf_dir)))) { hit = { modelId: m.id, dep: d.id }; break; }
      }
      if (hit) break;
    }
    out.push({ pid: (host || srv).pid, created: (host || srv).created, server: srv.pid, port, config: cfg, profile, ...(hit || {}) });
  }
  return out;
}

export async function stop(handle, { force = false } = {}) {
  const home = handle?.home;
  // 还在起（launch 那个进程在）：先把它连子进程一起结束，免得它停完又接着起
  if (handle?.pid && !handle.adopted) { try { await killWithChildren(handle.pid, { created: handle.created || 0 }); } catch {} }
  const s = home ? await serverOn(handle.port || 8082, home).catch(() => null) : null;
  if (home && installed(home) && (s || !force)) { try { await stopLaunch(home); } catch {} }
  // 还没退的按 PID 结束（host → serve.server → 引擎）
  const left = [];
  if (s?.host) left.push(s.host.pid);
  if (s?.server) left.push(s.server.pid);
  if (handle?.pid) left.push(handle.pid);
  if (handle?.server) left.push(handle.server);
  for (let i = 0; i < 40 && left.some((p) => alive(p)); i++) await sleep(250);
  for (const p of [...new Set(left)]) if (alive(p)) await killPid(p);
  // 引擎子进程（命令行在发行版目录下的 strata.exe / strata-vision.exe）
  if (home) {
    const eng = await procsByName(['strata.exe', 'strata-vision.exe']).catch(() => []);
    for (const p of eng.filter((x) => low(x.cmdline).includes(low(home)))) await killPid(p.pid);
  }
}

/** 页面「文件」一节：部署登记时记下的文件（存在与否、现在的大小照实）。 */
export function fileList(model) {
  const s = model.strata || {};
  return (s.files || []).map((f) => {
    let bytes = 0;
    try { bytes = statSync(f.path).size; } catch {}
    return { role: f.role, path: f.path, bytes: bytes || 0, missing: !existsSync(f.path), ...(f.prep ? { prep: true, note: existsSync(f.path) ? 'Strata 准备的' : '清掉了，下次加载重新准备' } : {}), ...(f.same ? { same: f.same } : {}), ...(f.note && !f.prep ? { note: f.note } : {}) };
  }).map((f) => (f.prep && f.missing ? { ...f, missing: false, gone: true } : f));
}
