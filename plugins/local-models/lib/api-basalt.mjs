// Basalt 引擎的页面接口与部署候选（都在 /api/plugin/local-models/ 下，只给服务器主机）：
//   GET  engines/basalt                 Basalt 页：已装版本、更新、硬件检查、官方清单（带「你有」）、占的硬盘
//   POST engines/basalt/check           查 GitHub 最新版（jesdga95/basalt）
//   POST engines/basalt/install         装 / 更新 Basalt（任务）→ { job }
//   POST engines/basalt/select { id }   新加的 Basalt 部署默认用哪一版
//   POST basalt/install { family, build, model?, launch? }  下载官方 .basalt 包并试加载测速（任务）→ { job }
//   POST basalt/probe { path }          读本机 .basalt v2 文件头并推荐归属模型
//   POST basalt/add-local { path, modelId?, label?, id?, launch?, agents? }  登记本机 .basalt 文件（可挂到已有模型成为新部署，或新建模型）

import os from 'node:os';
import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import * as B from './basaltbin.mjs';
import { basaltEstimate } from './deploys.mjs';
import { AGENTS, MODEL_ID_RE } from './registry.mjs';

const GB1 = (b) => Math.round((Number(b) || 0) / 1e8) / 10;
const UNCENSORED_RE = /heretic|uncensored|abliterat|obliterat|orca|parasyte/i;

function slug(s) {
  let x = String(s || '').toLowerCase().replace(/\.basalt$/i, '').replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+/g, '-').replace(/-$/, '').slice(0, 60);
  if (!MODEL_ID_RE.test(x)) x = 'basalt-model';
  return x;
}

/** 构造官方包在磁盘上的默认保存路径（<modelDir>/<repoSuffix>/<file>）。 */
export function packDest(baseDir, fam, build) {
  const folder = String(build.repo || fam.k).split('/').pop() || `${fam.title.replace(/\s+/g, '-')}-Basalt`;
  return path.join(baseDir, folder, build.file);
}

/** 在常见目录里找是不是已经下好了这份 .basalt。 */
export function findExistingPack(dirs, fam, build) {
  const names = [build.file];
  for (const d of dirs || []) {
    if (!d) continue;
    const p1 = packDest(d, fam, build);
    if (existsSync(p1)) return p1;
    for (const n of names) {
      const p2 = path.join(d, n);
      if (existsSync(p2)) return p2;
    }
  }
  return '';
}

/** 为一个已有模型构造 Basalt 候选列（详情页「部署」里的虚线列）；不适用或非 Blackwell 回 null。 */
export function basaltCandidateFor(m, { registry, hw, modelDirs = [], availMiB = null } = {}) {
  if (!m || !Array.isArray(m.deploys) || !m.deploys.length) return null;
  if (m.deploys.some((d) => d.kind === 'basalt')) return null;
  // 非官方微调 / 无审查权重不自动推荐挂官方包，避免静默跑成官方权重（用户可通过本机 .basalt 手动挂）
  if (UNCENSORED_RE.test(`${m.id} ${m.label}`)) return null;
  const chk = B.checkBlackwell(hw || {});
  if (!chk.ok) return null;
  const fam = B.matchFamily({ arch: m.meta?.arch, name: `${m.label} ${m.id}` });
  if (!fam || !fam.builds?.length) return null;
  const totRam = os.totalmem() / 1e9;
  const b = fam.builds.find((x) => !x.ramGB || x.ramGB <= totRam) || fam.builds[0];
  if (b.ramGB && b.ramGB > totRam * 1.15) return null;
  const eng = registry.engine(registry.basaltCurrent?.()) || registry.engines().find((e) => e.kind === 'basalt') || null;
  const launch = {
    ctx: Math.min(fam.ctxMax || 262_144, 262_144),
    kv: fam.kvDefault || 'int8',
    vision: b.vision ?? fam.vision !== false,
    drafter: 'auto',
    pleIo: fam.hasPle ? 'ram' : 'direct',
    maxRunning: 0,
    fitMaxTokens: true,
    extra: '',
  };
  const existing = findExistingPack(modelDirs, fam, b);
  const haveSize = existing ? (() => { try { return statSync(existing).size; } catch { return 0; } })() : 0;
  const readyFile = !!existing && (!b.bytes || haveSize === b.bytes);
  const est0 = basaltEstimate({
    basalt: { family: fam.k, hasVision: launch.vision, hasDflash2: !!fam.hasDflash2, hasMtp: !!fam.hasMtp, hasPle: !!fam.hasPle, dense: !!(b.dense || fam.dense), ctxMax: fam.ctxMax, kvChoices: fam.kvChoices },
    launch,
  }, launch, { availMiB, ramAvailGB: Math.round((os.freemem() / 1e9) * 10) / 10 });
  const est = {
    ctxMax: fam.ctxMax || 262_144,
    vramGB: Math.round((est0.total / 1024) * 10) / 10,
    ramGB: est0.ram.needGB,
    loadSec: 18,
    diskGB: readyFile ? 0 : b.gb,
  };
  if (!eng) {
    return {
      engineKind: 'basalt',
      status: 'need-engine',
      kind: 'try',
      family: fam.k,
      buildKey: b.k,
      build: b.title,
      est,
      launch,
    };
  }
  return {
    engineKind: 'basalt',
    status: 'ok',
    kind: 'try',
    engine: eng.id,
    family: fam.k,
    buildKey: b.k,
    build: b.title,
    basalt: {
      family: fam.k, build: b.k, repo: b.repo, file: b.file,
      hasVision: b.vision ?? fam.vision !== false,
      hasDflash2: !!fam.hasDflash2, hasMtp: !!fam.hasMtp, hasPle: !!fam.hasPle,
      dense: !!(b.dense || fam.dense), ctxMax: fam.ctxMax, kvChoices: fam.kvChoices,
    },
    files: [{
      t: `${b.file}`,
      gb: b.gb,
      st: readyFile ? 'ok' : 'dl',
      s: readyFile ? `已在本机：${existing}` : `单文件 .basalt（${b.repo}，含权重、分词、识图与草稿头）`,
    }],
    why: 'Basalt 专为 NVIDIA Blackwell（RTX 50 系）优化，使用原生 NVFP4 与单文件 .basalt 包（与 llama.cpp / Strata 的 GGUF 相互独立，不共用文件）。',
    est,
    launch,
  };
}

export function registerBasaltApi(ctx, deps) {
  const { registry, jobs, route } = deps;
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

  let latest = null;   // { tag, version, date, newer, at }
  let pyCache = { at: 0, val: null };
  let appBytes = { at: 0, map: {} };

  async function hwSnapshot() {
    let g = null;
    try {
      const nv = await deps.c2?.vram?.nvidiaGpus?.();
      if (nv?.length) g = { ...nv[0], vendor: 'nvidia' };
    } catch {}
    if (!g) {
      try {
        const g0 = await deps.gpu?.();
        if (g0) g = { name: g0.name, totalMiB: g0.totalMiB, vendor: /nvidia|geforce|rtx|blackwell|gb10/i.test(g0.name || '') ? 'nvidia' : g0.backend === 'cuda' ? 'nvidia' : 'other', cc: g0.cc ?? null, cuda: g0.cuda ?? null, driver: g0.driver ?? null };
      } catch {}
    }
    const chk = B.checkBlackwell(g || {});
    return { gpu: g, ...chk };
  }
  async function pySnapshot() {
    if (Date.now() - pyCache.at > 5 * 60_000) {
      pyCache = { at: Date.now(), val: await B.findPython312().catch(() => null) };
    }
    return pyCache.val;
  }

  function haveBuild(fam, b) {
    return registry.models().some((m) => (m.deploys || []).some((d) => d.kind === 'basalt' && !d.trial && (
      (d.basalt?.family === fam.k && (d.basalt?.build === b.k || d.basalt?.file?.toLowerCase() === b.file.toLowerCase()))
      || (d.files?.model && path.basename(d.files.model).toLowerCase() === b.file.toLowerCase())
    )));
  }

  async function basaltInfo() {
    const recs = registry.models();
    const engs = registry.engines().filter((e) => e.kind === 'basalt');
    const [hw, py] = await Promise.all([hwSnapshot(), pySnapshot()]);
    const cudas = B.cuda13Dirs(deps.paths?.bin || '');
    const depsOf = (id) => recs.flatMap((m) => (m.deploys || [])
      .filter((d) => d.kind === 'basalt' && d.engine === id && !d.trial)
      .map((d) => ({ model: m.id, label: m.label, dep: d.id, build: d.build, active: d.id === m.active })));
    const versions = engs.map((e) => ({
      id: e.id, kind: 'basalt', version: e.version || '', dir: e.dir, exe: e.exe, port: e.port || B.DEFAULT_PORT,
      managed: !!e.managed, note: e.note || '', deps: depsOf(e.id),
    }));
    const tot = os.totalmem() / 1e9;
    const cat = (B.catalog().families || []).map((f) => {
      const mine = recs.filter((m) => (f.arch || []).includes(String(m.meta?.arch || '').toLowerCase())
        || (m.deploys || []).some((d) => d.kind === 'basalt' && d.basalt?.family === f.k))
        .map((m) => {
          const bd = (m.deploys || []).filter((d) => d.kind === 'basalt' && !d.trial);
          return { id: m.id, label: m.label, basalt: bd.map((d) => d.build || 'NVFP4'), uncensored: UNCENSORED_RE.test(`${m.id} ${m.label}`) };
        });
      return {
        k: f.k, title: f.title, sub: f.sub, ctxMax: f.ctxMax, mine,
        builds: f.builds.map((b) => ({
          ...b,
          have: haveBuild(f, b),
          ...(b.ramGB && b.ramGB > tot ? { no: `要 ${b.ramGB} GB 内存，这台只有 ${Math.round(tot)} GB` }
            : b.ramGB && b.ramGB > tot * 0.85 ? { warn: true, fit: `${b.fit ? b.fit + '；' : ''}这台内存 ${Math.round(tot)} GB，较紧` } : {}),
        })),
      };
    });

    // 占的硬盘
    if (Date.now() - appBytes.at > 10 * 60_000) {
      const map = {};
      for (const e of engs) map[e.id] = B.dirBytes(e.dir);
      appBytes = { at: Date.now(), map };
    }
    const disk = [];
    const totalApp = engs.reduce((s, e) => s + (appBytes.map[e.id] || 0), 0);
    if (engs.length) {
      disk.push({ k: 'app', title: `引擎与 Python 环境（${engs.length} 个版本）`, gb: GB1(totalApp), path: engs[0].dir });
    }
    const packSeen = new Set();
    let packTotal = 0;
    const packItems = [];
    const packDirs = new Set();
    for (const m of recs) for (const d of m.deploys || []) {
      if (d.kind !== 'basalt' || !d.files?.model) continue;
      const key = path.resolve(d.files.model).toLowerCase();
      if (packSeen.has(key)) continue;
      packSeen.add(key);
      let sz = 0;
      try { sz = statSync(d.files.model).size; } catch {}
      if (sz > 0) {
        packTotal += sz;
        packItems.push(`${m.label} · ${path.basename(d.files.model)} ${GB1(sz)} GB`);
        packDirs.add(path.dirname(d.files.model));
      }
    }
    if (packItems.length) {
      disk.push({ k: 'packs', title: '已登记的 .basalt 模型包', gb: GB1(packTotal), path: [...packDirs].slice(0, 3).join('、'), items: packItems });
    }

    // 查过 latest 的话按当前已装最高版现算 newer
    let lt = latest;
    if (lt?.tag) {
      const maxInstalled = engs.map((e) => e.version).sort((a, b) => (B.newerThan(b, a) ? 1 : B.newerThan(a, b) ? -1 : 0))[0] || '';
      lt = { ...lt, newer: !maxInstalled || B.newerThan(lt.tag, maxInstalled) };
    }
    return {
      versions,
      current: registry.basaltCurrent?.() || '',
      latest: lt,
      catalog: cat,
      hw,
      python: py,
      cuda13: cudas.length > 0,
      disk,
      installed: engs.length > 0,
      ramGB: Math.round(tot),
      dir: B.managedDir(deps.paths.root),
    };
  }

  route('GET', 'engines/basalt', async () => basaltInfo());

  route('POST', 'engines/basalt/check', async () => {
    const net = deps.setup?.net?.() || {};
    const r = await B.latest({ net });
    const engs = registry.engines().filter((e) => e.kind === 'basalt');
    const maxInstalled = engs.map((e) => e.version).sort((a, b) => (B.newerThan(b, a) ? 1 : B.newerThan(a, b) ? -1 : 0))[0] || '';
    latest = { tag: r.tag, version: r.tag, date: String(r.date || '').slice(5, 10), newer: !maxInstalled || B.newerThan(r.tag, maxInstalled), at: Date.now() };
    deps.refresh();
    return latest;
  });

  route('POST', 'engines/basalt/install', async (req, res, url, b) => {
    const hw = await hwSnapshot();
    if (!hw.ok) throw bad(hw.reason || '当前硬件不支持 Basalt');
    const j = jobs.installBasalt({ tag: b.tag ? String(b.tag) : undefined, hw: hw.gpu || undefined });
    deps.refresh();
    return { job: j.id };
  });

  route('POST', 'engines/basalt/select', async (req, res, url, b) => {
    registry.selectBasalt(String(b.id || ''));
    deps.publish();
    deps.refresh();
    return { ok: true };
  });

  route('POST', 'basalt/install', async (req, res, url, b) => {
    const j = jobs.installBasaltPack(String(b.family || ''), String(b.build || ''), {
      modelId: b.model ? String(b.model) : undefined,
      launch: b.launch && typeof b.launch === 'object' ? b.launch : undefined,
    });
    deps.refresh();
    return { job: j.id };
  });

  route('POST', 'basalt/probe', async (req, res, url, b) => {
    const p = String(b.path || '').trim();
    if (!p || !path.isAbsolute(p)) throw bad('要写完整路径');
    if (!existsSync(p)) return { error: '文件不存在' };
    try {
      const info = B.readBasaltHeader(p);
      // 推荐挂到哪个已有模型（Heretic/无审查优先对上无审查模型，官方优先对上官方模型）
      const recs = registry.models().filter((m) => Array.isArray(m.deploys));
      const fam = B.matchFamily({ family: info.family, arch: info.arch, name: info.label });
      const sameFam = recs.filter((m) => (fam?.arch || [info.arch]).includes(String(m.meta?.arch || '').toLowerCase()) || (fam && B.matchFamily({ name: m.label })?.k === fam.k));
      const attach = sameFam.find((m) => UNCENSORED_RE.test(`${m.id} ${m.label}`) === !!info.uncensored) || null;
      return {
        info,
        attach: attach ? { id: attach.id, label: attach.label } : null,
        models: recs.map((m) => ({ id: m.id, label: m.label })),
        suggestedId: slug(info.label),
      };
    } catch (e) {
      return { error: `读不了：${e?.message || e}` };
    }
  });

  route('POST', 'basalt/add-local', async (req, res, url, b) => {
    const p = String(b.path || '').trim();
    if (!p || !path.isAbsolute(p) || !existsSync(p)) throw bad('找不到这个 .basalt 文件');
    const eng = registry.engine(registry.basaltCurrent?.()) || registry.engines().find((e) => e.kind === 'basalt');
    if (!eng) throw bad('先在引擎页装好 Basalt');
    const info = B.readBasaltHeader(p);
    if (info.truncated) throw bad(`文件不完整（当前 ${GB1(info.sizeBytes)} GB，应为 ${GB1(info.expectedBytes)} GB）`);
    const basaltMeta = {
      family: info.family,
      build: info.build,
      file: path.basename(p),
      hasVision: info.hasVision,
      hasDflash2: info.hasDflash2,
      hasMtp: info.hasMtp,
      hasPle: info.hasPle,
      ctxMax: info.ctxMax,
      kvChoices: info.kvChoices,
    };
    const launch = {
      ctx: Math.min(info.ctxMax || 262_144, 262_144),
      kv: info.kvDefault || 'int8',
      vision: info.hasVision,
      drafter: 'auto',
      pleIo: info.hasPle ? 'ram' : 'direct',
      maxRunning: 0,
      fitMaxTokens: true,
      extra: '',
      ...(b.launch && typeof b.launch === 'object' ? b.launch : {}),
    };
    const depObj = {
      id: 'basalt',
      kind: 'basalt',
      engine: eng.id,
      build: String(b.build || info.build || 'NVFP4').slice(0, 60),
      files: { model: path.resolve(p) },
      basalt: basaltMeta,
      launch,
      userTuned: true,
      meta: { quant: info.build, sizeBytes: info.sizeBytes, source: { hub: 'local' } },
    };
    let model;
    if (b.modelId) {
      const target = registry.model(String(b.modelId));
      if (!target) throw bad('没有这个模型', 404);
      model = registry.addDeploy(target.id, depObj, { activate: b.activate === true });
      ctx.log(`给「${target.id}」加了 Basalt 部署（${path.basename(p)}）`);
    } else {
      let id = slug(b.id || info.label || path.basename(p));
      const base = id; let n = 2;
      while (registry.find(id)) id = `${base}-${n++}`.slice(0, 60);
      const agents = Array.isArray(b.agents) ? AGENTS.filter((a) => b.agents.includes(a)) : [];
      model = registry.upsertModel({
        id,
        label: String(b.label || info.label || path.basename(p, '.basalt')).slice(0, 80),
        agents,
        thinking: { template: info.template || 'none' },
        sampling: info.sampling || {},
        meta: { arch: info.arch, ctxTrain: info.ctxMax, source: { hub: 'local' } },
        deploys: [depObj],
        active: 'basalt',
      });
      ctx.log(`登记本机 Basalt 模型「${model.id}」（${path.basename(p)}）`);
    }
    deps.publish();
    deps.refresh();
    return { model: await deps.view(registry.model(model.id)), dep: model.dep };
  });

  return { basaltInfo, hwSnapshot };
}
