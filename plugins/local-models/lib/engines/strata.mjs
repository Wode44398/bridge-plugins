// Strata 引擎（第三方程序，老板自己装的；插件不碰它的打包流程）。照旧经 start-strata.bat 起：
//   STRATA_VARIANT（变体：official / orca / nvfp4）+ STRATA_CTX / KV / VISION / STREAM 环境变量 → make-strata-config.py 写配置
//   → python -m serve.server --engine strata --config <配置> --port 8081（端口写死在脚本与配置里）。
// 两层进程：python 的 serve.server（HTTP 层，模型整个装好才绑端口，1–3 分钟）+ 它拉起的 strata.exe（引擎），识图另有 strata-vision.exe。
// 认在跑的变体：serve.server 命令行里 --config 指向哪份文件（模型记录的 strata.configs）。
// 停的顺序照 harness/server/localai.ts：先 python 的 serve.server（不然它会把死掉的引擎重新拉起来），再 strata.exe 与 strata-vision.exe；
// 都按 PID 结束，不带 /T。
// 环境变量由 proc.launchDetached 在 cmd 命令行里 set（WMI 起的进程不继承我们的环境）。

import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { launchDetached, killPid, procsByName, alive } from '../proc.mjs';
import { releaseHome } from '../strata-cli.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 新版（发行版，%LOCALAPPDATA%\Strata）的进程不归这里管：命令行里带发行版目录的一律跳过
const ofRelease = (cmdline) => { const h = releaseHome(); return !!h && String(cmdline || '').toLowerCase().includes(h.toLowerCase()); };

/** Strata 目录里的相对路径（..\Strata-data\… 这种）→ 绝对路径。 */
export function resolveIn(engine, rel) {
  const r = String(rel || '').replace(/[\\/]+/g, path.sep);
  return path.resolve(engine?.dir || '', r);
}

export function requiredFiles(model, engine) {
  const s = model.strata || {};
  const out = [engine?.startScript || path.join(engine?.dir || '', 'start-strata.bat'), ...(s.required || []).map((r) => resolveIn(engine, r))];
  if (model.launch?.vision && s.mmproj) out.push(resolveIn(engine, s.mmproj));
  return [...new Set(out)];
}

export function missingFiles(model, engine) {
  if (!engine) return ['（没有登记 Strata 引擎）'];
  return requiredFiles(model, engine).filter((p) => !existsSync(p));
}

export function envOf(model) {
  const l = model.launch || {};
  return {
    STRATA_VARIANT: model.strata?.env || 'official',
    STRATA_CTX: String(l.ctx || 131072),
    STRATA_KV: l.kv || 'int8',
    STRATA_VISION: l.vision ? '1' : '0',
    STRATA_STREAM: l.stream === false ? '0' : '1',
    STRATA_NOPAUSE: '1',     // 脚本末尾的 pause 是给手工双击看报错的
  };
}

export async function start(model, engine, { logFile } = {}) {
  const script = engine.startScript || path.join(engine.dir, 'start-strata.bat');
  // 要 cmd 本身的 PID（bat 里先跑 make-strata-config.py 再跑 serve.server，第一个子进程不是我们要的）；
  // 在跑的变体与真正的进程由 running() 按命令行认
  const h = await launchDetached({ exe: script, args: [], env: envOf(model), cwd: engine.dir, logFile, bat: true, child: false });
  return { ...h, port: engine.port || 8081, kind: 'strata' };
}

export async function ready(port, { timeoutMs = 1500 } = {}) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) return 'ready';
    return r.status === 503 ? 'loading' : 'down';
  } catch { return 'down'; }
}

/** 拉起它的 cmd 还在（bat 跑完才退）= 还在加载或在跑。 */
export function isAlive(handle) {
  return alive(handle?.pid);
}

/** 命令行 → 用的哪份配置（文件名，小写）。 */
export function configOf(cmdline) {
  const m = /--config"?\s+("([^"]+)"|(\S+))/i.exec(String(cmdline || ''));
  if (!m) return '';
  return path.win32.basename((m[2] || m[3] || '').replace(/^"|"$/g, '')).toLowerCase();
}

/** 在跑的 Strata：serve.server（--engine strata）。按配置文件认是哪个模型。 */
export async function servers() {
  const rows = await procsByName(['python.exe', 'python3.exe', 'python']).catch(() => []);
  return rows.filter((r) => /serve.server|serve[\\/]server\.py/i.test(r.cmdline) && /--engine"?\s+"?strata/i.test(r.cmdline) && !ofRelease(r.cmdline));
}

export async function running(models = [], engine) {
  const list = await servers();
  return list.map((p) => {
    const cfg = configOf(p.cmdline);
    const m = models.find((x) => x.kind === 'strata' && (x.strata?.configs || []).map((c) => c.toLowerCase()).includes(cfg));
    return { pid: p.pid, created: p.created, port: engine?.port || 8081, config: cfg, ...(m ? { modelId: m.id, ...(m.dep ? { dep: m.dep } : {}) } : {}) };
  });
}

export async function stop(handle) {
  for (const p of await servers()) await killPid(p.pid);
  const eng = (await procsByName(['strata-vision.exe', 'strata.exe']).catch(() => [])).filter((x) => !ofRelease(x.cmdline));
  for (const p of eng.filter((x) => x.name.toLowerCase() === 'strata-vision.exe')) await killPid(p.pid);
  for (const p of eng.filter((x) => x.name.toLowerCase() === 'strata.exe')) await killPid(p.pid);
  if (handle?.pid) await killPid(handle.pid);
  if (handle?.wrapper) await killPid(handle.wrapper);
  // 进程表刷新有延迟，等一会儿确认都没了
  for (let i = 0; i < 20; i++) {
    if (!(await servers()).length) break;
    await sleep(250);
  }
}

/** 一个文件在 Strata 打包里是干什么的（人话）。 */
export function roleOf(rel) {
  const b = path.win32.basename(String(rel || '')).toLowerCase();
  const r = String(rel || '').replace(/\\/g, '/').toLowerCase();
  if (b === 'strata.exe') return '引擎程序';
  if (b.endsWith('.done')) return '转换完成标记';
  if (/mmproj/.test(b)) return '识图模块';
  if (/\/mtp\//.test(r)) return 'MTP 头';
  if (b === 'vocab.json') return '分词表';
  if (/^dense/.test(b)) return '稠密层';
  if (/^ple/.test(b)) return 'PLE 表';
  return '权重';
}

/** 页面「文件」一节：[{ role, path, bytes, missing }]。识图模块不管开没开识图都列（missing 照实）。 */
export function fileList(model, engine) {
  const s = model.strata || {};
  const rels = [...(s.required || []), ...(s.mmproj ? [s.mmproj] : [])];
  const seen = new Set();
  const out = [];
  for (const rel of rels) {
    const p = resolveIn(engine, rel);
    if (seen.has(p)) continue;
    seen.add(p);
    let bytes = 0;
    try { bytes = statSync(p).size; } catch {}
    out.push({ role: roleOf(rel), path: p, bytes, missing: !existsSync(p) });
  }
  return out;
}
