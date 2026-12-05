// 部署与新版 Strata 的页面接口（都在 /api/plugin/local-models/ 下，只给服务器主机）：
//   POST deploys/switch { id, to }        换在用的那份部署（在跑旧的那份就按新的重起）→ { model, reload }
//   POST deploys/remove { id, dep }       移掉一份部署（在用的那份不能移；只去掉它的启动配置和实测，文件都留着）→ { model }
//   POST deploys/try { id, launch? }      用新版 Strata 试一份（任务）→ { job }
//   GET  jobs                             任务列表；POST jobs/cancel { id }
//   GET  engines/strata                   Strata 页：版本、更新、它的清单（带「你有」）、占的硬盘
//   POST engines/strata/check             查新版本（strata update --check；没装就看 GitHub 发布页）
//   POST engines/strata/install           装 / 更新新版 Strata（任务）
//   POST engines/strata/select { id }     新加的 Strata 部署默认用哪一版
//   POST engines/strata/clean             清掉 Strata 准备出来的文件（不在跑的那几份；下次加载会重新准备；自定义版本文件旁边的引擎视图不清）
//   POST engines/strata/migrate           把旧版上的部署迁到新版（任务：每份在新版上试一份）
//   GET  strata/plan?family=&build=       从清单装之前算要下多少（strata launch --plan）
//   POST strata/install { family, build } 从清单装（任务）
// 任务的进度走 job 事件（ctx.bus.toPage('job', …)）。

import path from 'node:path';
import { existsSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import { catalog } from './strata-cand.mjs';
import { isStrata2 } from './registry.mjs';
import { engineLabel } from './deploys.mjs';

const GB1 = (b) => Math.round((Number(b) || 0) / 1e8) / 10;

export function registerDeployApi(ctx, deps) {
  const { registry, supervisor, candidates, jobs, cli } = deps;
  const route = deps.route;
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
  const needModel = (id) => { const m = registry.model(String(id || '')); if (!m) throw bad('没有这个模型', 404); return m; };

  // ── 部署 ──
  route('POST', 'deploys/switch', async (req, res, url, b) => {
    const m = needModel(b.id);
    const to = String(b.to || '');
    if (!m.deploys?.some((d) => d.id === to)) throw bad('没有这份部署', 404);
    if (m.active === to) return { model: await deps.view(m), reload: false };
    if (m.deploys.find((d) => d.id === to)?.trial) throw bad('这份还在试：等试完再改用');
    const model = registry.setActive(m.id, to);
    const cur = supervisor.current();
    let reload = false;
    if (cur && cur.id === m.id && cur.phase !== 'unloading') reload = supervisor.reload(m.id);
    ctx.log(`「${m.id}」改用 ${engineLabel(model, registry)}${reload ? '，正在重新加载' : ''}`);
    deps.publish(); deps.refresh();
    return { model: await deps.view(model), reload };
  });

  route('POST', 'deploys/remove', async (req, res, url, b) => {
    const m = needModel(b.id);
    const dep = String(b.dep || '');
    const cur = supervisor.current();
    if (cur && cur.id === m.id && (cur.dep || '') === dep) {
      const r = await supervisor.unloadWait(m.id);
      if (!r.ok) throw bad(`${r.note}，先没移`, 409);
    }
    const model = registry.removeDeploy(m.id, dep);
    candidates.invalidate(m.id);
    deps.publish(); deps.refresh();
    return { model: await deps.view(model) };
  });

  route('POST', 'deploys/try', async (req, res, url, b) => {
    needModel(b.id);
    const j = jobs.tryDeploy(String(b.id), { launch: b.launch && typeof b.launch === 'object' ? b.launch : undefined });
    deps.refresh();
    return { job: j.id };
  });

  // ── 任务 ──
  route('GET', 'jobs', async () => ({ items: jobs.list() }));
  route('POST', 'jobs/cancel', async (req, res, url, b) => ({ ok: jobs.cancel(String(b.id || '')) }));

  // ── 新版 Strata ──
  let latest = null;        // { version, date, newer, at }
  let appBytes = { at: 0, bytes: 0 };
  function ramTotalGB() { return os.totalmem() / 1e9; }
  function haveBuild(fam, b) {
    const family = String(b.family || fam.k).toLowerCase();
    return registry.models().some((m) => (m.deploys || []).some((d) => d.kind === 'strata' && !d.trial && (
      (isStrata2(d.strata) && String(d.strata.family || '').toLowerCase() === family && String(d.strata.model || '').toLowerCase() === String(b.model).toLowerCase())
      || (!isStrata2(d.strata) && ((d.strata?.variant === 'flash-iq3s' && family === 'qwen' && b.model === 'IQ3_S') || (d.strata?.variant === 'flash-nvfp4' && family === 'nvfp4' && b.model === 'NVFP4-QAD'))))));
  }
  function strataInfo() {
    const recs = registry.models();
    const strataEngs = registry.engines().filter((e) => e.kind === 'strata');
    const depsOf = (id) => recs.flatMap((m) => (m.deploys || []).filter((d) => d.kind === 'strata' && d.engine === id && !d.trial).map((d) => ({ model: m.id, label: m.label, dep: d.id, build: d.build, active: d.id === m.active })));
    const versions = strataEngs.map((e) => ({
      id: e.id, kind: 'strata', version: e.version || '', channel: e.channel, dir: e.dir, dataDir: e.dataDir, port: e.port, managed: !!e.managed, note: e.note || '',
      ...(e.parts ? { control: e.parts.control, parts: e.parts.engines || [] } : {}),
      deps: depsOf(e.id),
    }));
    const tot = ramTotalGB();
    const cat = catalog().families.map((f) => {
      const mine = recs.filter((m) => (f.arch || []).includes(String(m.meta?.arch || '').toLowerCase()) || (m.deploys || []).some((d) => isStrata2(d.strata) && [f.k, ...f.builds.map((b) => b.family).filter(Boolean)].includes(d.strata.family)) || (f.k === 'qwen' && (m.deploys || []).some((d) => d.strata?.variant)))
        .map((m) => {
          const sd = (m.deploys || []).filter((d) => d.kind === 'strata' && !d.trial);
          const c = candidates.view(m.id);
          return { id: m.id, label: m.label, strata: sd.map((d) => d.build || d.strata?.model || ''), old: sd.length > 0 && sd.every((d) => !isStrata2(d.strata)), canTry: c?.status === 'ok' };
        });
      return {
        k: f.k, title: f.title, sub: f.sub, mine,
        builds: f.builds.map((b) => ({ ...b, have: haveBuild(f, b), ...(b.ramGB && b.ramGB > tot ? { no: `要 ${b.ramGB} GB 内存，这台只有 ${Math.round(tot)} GB` } : b.ramGB && b.ramGB > tot * 0.85 ? { warn: true, fit: `${b.fit ? b.fit + '；' : ''}这台内存只有 ${Math.round(tot)} GB，空着的不够时会从固态硬盘读一部分，慢` } : {}) })),
      };
    });
    // 硬盘：发行版自己（终端 + 引擎组件）、准备出来的文件
    const rel = strataEngs.find((e) => e.channel === 'release');
    if (rel && Date.now() - appBytes.at > 10 * 60_000) appBytes = { at: Date.now(), bytes: cli.dirBytes(path.join(rel.dir, 'terminal')) + cli.dirBytes(path.join(rel.dir, 'components')) };
    const prep = [];
    const cur = supervisor.current();
    for (const m of recs) for (const d of m.deploys || []) {
      if (!isStrata2(d.strata)) continue;
      for (const f of d.strata.files || []) {
        if (!f.prep) continue;
        let bytes = 0; let here = false;
        try { const st = statSync(f.path); here = true; bytes = st.isDirectory() ? cli.dirBytes(f.path) : st.size; } catch {}
        if (here) prep.push({ model: m.label, role: f.role, path: f.path, gb: GB1(bytes), busy: !!(cur && cur.id === m.id && (cur.dep || '') === d.id) });
      }
    }
    const disk = [
      ...(rel ? [{ k: 'app', title: `${rel.version} 的引擎和终端`, gb: GB1(appBytes.bytes), path: rel.dir }] : []),
      { k: 'prep', title: '准备出来的文件', gb: Math.round(prep.reduce((s, x) => s + x.gb, 0) * 10) / 10, path: [...new Set(prep.map((x) => path.dirname(x.path)))].slice(0, 3).join('、'), items: prep.map((x) => `${x.model} · ${x.role} ${x.gb} GB`), clean: prep.some((x) => !x.busy) },
    ];
    return { versions, current: registry.strataCurrent(), latest, catalog: cat, disk, home: cli.releaseHome(), installed: !!rel, ramGB: Math.round(tot) };
  }
  route('GET', 'engines/strata', async () => strataInfo());

  route('POST', 'engines/strata/check', async () => {
    const rel = deps.releaseEngine();
    if (rel && cli.installed(rel.dir)) {
      const j = await cli.updateCheck(rel.dir);
      const offered = j.app?.offered || '';
      const newer = !!(j.engine?.status && j.engine.status !== 'current') || !!(j.control?.status && j.control.status !== 'current') || (!!offered && offered !== rel.version);
      latest = { version: offered || rel.version, date: (j.feed?.generated_at || '').slice(5, 10), newer, at: Date.now() };
    } else {
      // 没装：看 GitHub 发布页的最新版本
      const net = deps.setup?.net?.() || {};
      const { getJson, withRoute } = await import('./sources.mjs');
      const r = await withRoute('github', net, (proxy) => getJson('https://api.github.com/repos/Niko1221/Strata/releases/latest', { proxy, headers: { accept: 'application/vnd.github+json' } }));
      latest = { version: String(r?.tag_name || '').replace(/^v/, ''), date: String(r?.published_at || '').slice(5, 10), newer: true, at: Date.now() };
    }
    deps.refresh();
    return latest;
  });

  route('POST', 'engines/strata/install', async () => {
    if (process.platform !== 'win32' && !deps.releaseEngine()) throw bad('这台不是 Windows：在终端里跑 Strata 官网的一行安装命令，装好回到这里会自动认出来');
    const j = jobs.installStrata();
    deps.refresh();
    return { job: j.id };
  });

  route('POST', 'engines/strata/select', async (req, res, url, b) => { registry.selectStrata(String(b.id || '')); deps.refresh(); return { ok: true }; });

  route('POST', 'engines/strata/clean', async () => {
    const cur = supervisor.current();
    let freed = 0; const left = [];
    for (const m of registry.models()) for (const d of m.deploys || []) {
      if (!isStrata2(d.strata)) continue;
      const busy = cur && cur.id === m.id && (cur.dep || '') === d.id;
      // 自己的权重装成的「自定义」：文件旁边的引擎视图不清——清了 Strata 下次会去共用的 prepared 文件夹里找，用上官方那份的视图（= 跑官方权重）
      const ownDir = d.strata.customId && d.strata.modelPath ? path.resolve(d.strata.modelPath).toLowerCase() + path.sep : '';
      for (const f of d.strata.files || []) {
        if (!f.prep || !existsSync(f.path)) continue;
        if (ownDir && path.resolve(f.path).toLowerCase().startsWith(ownDir)) continue;
        if (busy) { left.push(f.path); continue; }
        try { const st = statSync(f.path); const bytes = st.isDirectory() ? cli.dirBytes(f.path) : st.size; rmSync(f.path, { recursive: true, force: true }); freed += bytes; } catch (e) { left.push(f.path); ctx.warn(`清准备文件出错：${f.path}：${e?.message || e}`); }
      }
    }
    ctx.log(`清掉 Strata 准备出来的文件，放出 ${GB1(freed)} GB${left.length ? `；${left.length} 个在用 / 删不掉，留着` : ''}`);
    deps.refresh();
    return { ok: true, freedGB: GB1(freed), left: left.length };
  });

  route('POST', 'engines/strata/migrate', async () => { const j = jobs.migrateAll(); deps.refresh(); return { job: j.id }; });

  route('GET', 'strata/plan', async (req, res, url) => {
    const rel = deps.releaseEngine();
    if (!rel) throw bad('先装新版 Strata');
    const fam = catalog().families.find((f) => f.k === url.searchParams.get('family'));
    const b = fam?.builds.find((x) => x.k === url.searchParams.get('build'));
    if (!b) throw bad('清单里没有这一份', 404);
    const p = await cli.plan(rel.dir, { family: b.family || fam.k, model: b.model }, { ctx: 262_144, kv: 'int8', vision: true, mtp: 2, parallel: 1 }, rel.port);
    const pl = p.plan || {};
    return { gb: Number(pl.download?.gb) || 0, modelGB: Number(pl.model?.model_gb) || null, parts: (pl.download?.parts || []).map((x) => ({ kind: x.kind, gb: x.gb })), dataDir: (pl.download?.parts || [])[0]?.data_dir || rel.dataDir || '', warnings: pl.warnings || [] };
  });

  route('POST', 'strata/install', async (req, res, url, b) => {
    const j = jobs.installCatalog(String(b.family || ''), String(b.build || ''), { modelId: b.model ? String(b.model) : undefined });
    deps.refresh();
    return { job: j.id };
  });

  return { strataInfo };
}
