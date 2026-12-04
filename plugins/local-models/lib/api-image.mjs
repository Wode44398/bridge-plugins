// 图像模型的页面接口（第二轮契约 3.7 / 3.10），都在 /api/plugin/local-models/ 下、只给服务器主机：
//   GET  image/install            { state, pct, note, logTail, error, phase, startedAt, endedAt,   ← 安装任务
//                                   platform, supported（是不是 Windows）, home（建议装到哪：任务在跑 / 装完是任务的目录，否则 Studio 现在用的目录，
//                                   再否则 <数据根>/local-image/qwen-image-2.1）, found（已装好但没登记的目录，没有 null）,
//                                   python / git（体检项，形状同 doctor 的 check；1 分钟内不重查）, catalog:{ label, gb, vramGB, ramGB },
//                                   registered, manual?（不是 Windows 时：照着做的说明 { text, commands }） }
//   POST image/install            { home? } 开装（后台任务，进度走 install-image 事件）；目录里已经装好了直接登记；不是 Windows 回 { ok:false, manual }
//   POST image/install/cancel     取消（已下的权重留着，再装接着下）
//   POST image/register           { home } 已经装好的目录直接登记（页面「已装好 → 登记」）→ { model }；
//                                 要有 venv 的 python、model/ 与 model/.verified.json（权重校验过）；已登记过 409
// 装好 / 登记后：登记图像模型（第二轮契约 3.1 那条）、登记图像引擎记录（用哪份 server.py）、重新发布。

import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { imageRecord } from './migrate.mjs';
import { IMAGE_MODEL_ID } from './registry.mjs';
import { installed, engineRecord, findScript, pythonOf, verifiedFile } from './engines/qwen-image.mjs';
import { createImageInstaller, manual, pythonCheck, gitCheck, readMarker } from './image-install.mjs';

// 模型说明（页面「添加模型 › 图像模型」那一格）。显存照 Studio 部署面板的说法（按模型卸载适合 32 GB 显卡）；
// 内存是按「按模型卸载」时权重整份放内存估的建议值
export const IMAGE_CATALOG = Object.freeze({ label: 'Qwen Image 2.1', gb: 31, vramGB: 32, ramGB: 64 });
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

/**
 * deps：registry、paths、route、publish()、refresh()、emit(type, payload)、view(rec)；
 *   dataRoot（ctx.runtime.dataRoot：默认装到 <数据根>/local-image/qwen-image-2.1，和 Studio 不带参数时的默认一致）；
 *   afterRegister()（登记后：index 补图像引擎记录）；installerOpts（测试用，透传给 createImageInstaller）。
 * 回 { installer, register(home, hub) }。
 */
export function registerImageApi(ctx, deps) {
  const { registry, paths } = deps;
  const route = deps.route;
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
  const dataRoot = deps.dataRoot || ctx.runtime?.dataRoot || '';
  const defaultHome = () => (dataRoot ? path.join(dataRoot, 'local-image', 'qwen-image-2.1') : '');

  // 来源：目录里有本插件的安装标记且装完了（done:true）记 'install'，别的（Studio 原来的部署、自己装的）一律 'migrate'
  const hubFor = (home) => (readMarker(home)?.done === true ? 'install' : 'migrate');

  /** 登记（装好了 / 页面点「登记」）。要有 venv 的 python、model/、model/.verified.json。 */
  function register(home, hub) {
    if (registry.model(IMAGE_MODEL_ID)) throw bad('图像模型已经登记了', 409);
    if (!home || !path.isAbsolute(home)) throw bad('目录要是一个绝对路径');
    home = path.resolve(home);   // 正斜杠写法规范成本机写法
    if (!existsSync(pythonOf(home))) throw bad(`这个目录里没有 Python 环境（缺 ${pythonOf(home)}）`);
    if (!isDir(path.join(home, 'model'))) throw bad(`这个目录里没有权重（缺 ${path.join(home, 'model')}）`);
    if (!existsSync(verifiedFile(home))) throw bad(`权重还没下完或没校验过（缺 ${verifiedFile(home)}）：点「安装」会接着下`);
    try { if (!registry.engines().some((e) => e.kind === 'qwen-image')) registry.upsertEngine(engineRecord()); } catch {}
    const rec = registry.upsertModel(imageRecord({ home, hub: hub || hubFor(home) }));
    ctx.log(`登记了图像模型 ${rec.label}（${home}）`);
    try { deps.afterRegister?.(); } catch {}
    deps.publish?.(); deps.refresh?.();
    return rec;
  }

  const installer = createImageInstaller({
    file: path.join(paths.root, 'image-install.json'),
    logFile: path.join(paths.logs, 'install-image.log'),
    onUpdate: (snap) => { deps.emit?.('install-image', snap); },
    onDone: (home) => {
      if (registry.model(IMAGE_MODEL_ID)) return;
      try { register(home); } catch (e) { ctx.warn('装好了但登记失败：' + (e?.message || e)); }
    },
    log: (m) => ctx.log(m),
    ...(deps.installerOpts || {}),
  });
  installer.resume().catch(() => {});
  ctx.onDispose?.(() => installer.dispose());

  // Studio 现在用的目录（经 studio.local_image 读操作问；问不到就算了）
  async function studioHome() {
    if (!ctx.has?.('ops.call') || !ctx.ops?.call) return null;
    try { const r = await ctx.ops.call('studio.local_image', {}); return typeof r?.home === 'string' && path.isAbsolute(r.home) ? path.resolve(r.home) : null; } catch { return null; }
  }

  // Python / git 体检（起 py --version 要几百毫秒）：1 分钟内不重查
  let pre = null; let preAt = 0;
  async function prereqs() {
    if (pre && Date.now() - preAt < 60_000) return pre;
    const opts = deps.installerOpts || {};
    const r = opts.prereq ? await opts.prereq() : { python: await pythonCheck(), git: await gitCheck() };
    const shape = (c) => c && { id: c.id, title: c.title, ok: c.ok, value: c.value, ...(c.fix ? { fix: c.fix } : {}) };
    pre = { python: shape(r.python), git: shape(r.git) }; preAt = Date.now();
    return pre;
  }
  const platformOf = () => deps.installerOpts?.platform || process.platform;

  route('GET', 'image/install', async () => {
    const platform = platformOf();
    const win = platform === 'win32';
    const registered = !!registry.model(IMAGE_MODEL_ID);
    const studio = await studioHome();
    const snap = installer.snapshot();
    const suggested = registry.model(IMAGE_MODEL_ID)?.image?.home || studio || defaultHome();
    const home = ['run', 'done', 'error', 'cancelled'].includes(snap.state) && snap.home ? snap.home : suggested;
    // 已装好但没登记：Studio 现在用的目录、上次装的目录、默认目录，哪个装好了
    const found = registered ? null : [studio, snap.home, defaultHome()].filter(Boolean).find((h) => installed(h)) || null;
    const { python, git } = await prereqs();
    return {
      state: snap.state, pct: snap.pct, note: snap.note, logTail: snap.logTail, error: snap.error, phase: snap.phase, startedAt: snap.startedAt, endedAt: snap.endedAt,
      platform, supported: win, home, found, python, git, catalog: IMAGE_CATALOG, registered,
      script: findScript('install.ps1')?.file || '',
      ...(win ? {} : { manual: manual(home) }),
    };
  });

  route('POST', 'image/install', async (req, res, url, b) => {
    const home = typeof b.home === 'string' && b.home.trim() ? b.home.trim() : ((await studioHome()) || defaultHome());
    if (platformOf() !== 'win32') return { ok: false, manual: manual(home) };
    if (registry.model(IMAGE_MODEL_ID)) throw bad('图像模型已经登记了', 409);
    // 目录里已经装好了：不用再跑安装，直接登记
    if (installed(home)) { const rec = register(home); return { ok: true, registered: true, model: await deps.view(rec) }; }
    pre = null;   // 装之前重查一次 Python / git（用户可能刚装上）
    const snap = await installer.start({ home });
    return { ok: true, ...snap };
  });

  route('POST', 'image/install/cancel', async () => ({ ok: true, ...(await installer.cancel()) }));

  route('POST', 'image/register', async (req, res, url, b) => {
    const home = typeof b.home === 'string' ? b.home.trim() : '';
    const rec = register(home);
    return { model: await deps.view(rec) };
  });

  return { installer, register };
}
