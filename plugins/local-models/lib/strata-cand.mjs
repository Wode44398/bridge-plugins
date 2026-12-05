// 「这个模型还能用新版 Strata 跑一份」的候选（页面「部署」里虚线那一列，点「用 Strata 试一下」就按它干）。
//
// 怎么算（都是真扫出来的，不猜）：
//   llama.cpp 的模型 → `strata scan <它的文件夹>`：
//     ① 有一档能直接起（can_start）：文件一个都不用下，就用这个文件夹；
//        文件名不是清单里的（Heretic 这种改过权重的，按大小认作 UD-Q4_K_XL）：另起「<文件夹>-Strata」硬链接成清单名、带 --custom-label、
//        引擎视图准备在那里（见 ownCand 上面的说明）；
//     ② 起不了，但里面有文件和 Strata 发布过的某一档对得上（pinned_name，比如 UD-Q4_K_M 的第二片 = UD-Q4_K_XL 的第二片）：
//        那一档放到同一层的「<基名>-<档>」文件夹，对得上的文件建硬链接共用，缺的分片从原来的仓库下（大小与 sha256 照仓库的文件清单核）；
//        那个文件夹已经齐了（以前补过）就直接用；
//     ③ Strata 不认（scan 说 does not know this model）：标 no，页面写一句为什么。
//   老版 Strata 的部署（E:\Strata）→ 新版 `strata launch --plan`：认得就是「迁过去」，文件不动。
//   新版没装：架构是 Strata 清单里的（qwen4exp 这类）就标 need-engine（「先装 Strata」）。
// scan / plan 每次都要起一次 Python（1–3 秒）：结果按文件夹与文件大小缓存，后台一个个刷，刷到了推一次状态。

import path from 'node:path';
import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as cli from './strata-cli.mjs';
import { strata2Estimate, strataCtxMax, fileInode } from './deploys.mjs';
import { isStrata2 } from './registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let catalogCache = null;
export function catalog() {
  if (!catalogCache) { try { catalogCache = JSON.parse(readFileSync(path.join(HERE, '..', 'data', 'strata-catalog.json'), 'utf8')); } catch { catalogCache = { families: [] }; } }
  return catalogCache;
}
const SHARD = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;
const GBn = (b) => Math.round((Number(b) || 0) / 1e8) / 10;
const ROLE = { model: '权重', shard1: '第一片', shard2: '第二片（n-gram 表）', ple: 'n-gram 表', mmproj: '识图模块', draft: 'MTP 草稿层' };
const roleName = (r) => ROLE[r] || r || '文件';
// 老版三个变体在新版里怎么起（12-05 用 --plan 核过：都认得、不用下载）
export const RELEASE_OF_VARIANT = {
  'flash-iq3s': { family: 'qwen', model: 'iq3_s', build: 'GSQ-RCO IQ3_S' },
  'flash-nvfp4': { family: 'nvfp4', model: 'nvfp4-qad', build: 'NVFP4（QAD）' },
  'orca-iq3xxs': { modelPath: true, build: 'IQ3_XXS' },
};
const DEFAULT_LAUNCH = { ctx: 262_144, kv: 'int8', vision: true, mtp: 2, parallel: 1 };

/**
 * deps：registry、scan?(home, dir)（测试换掉 strata scan）、releaseEngine()（发行版的引擎记录，没装回 null）、net()（下载线路）、listFiles(hub, repo, net)、log、onChange()
 */
export function createCandidates(deps) {
  const { registry } = deps;
  const cache = new Map();   // 模型 id → { key, value, at }
  let running = false;
  let again = false;
  let timer = null;

  const releaseEngine = () => deps.releaseEngine?.() || null;

  // 这个模型的「指纹」：文件夹、文件大小、有哪些部署——变了才重扫
  function keyOf(m, eng) {
    const parts = [eng?.id || '-', eng?.version || ''];
    for (const d of m.deploys || []) {
      parts.push(d.id, d.kind, d.engine, d.strata?.variant || d.strata?.model || '');
      const f = d.files?.model;
      if (f) { try { parts.push(f, statSync(f).size); } catch { parts.push(f, 0); } }
    }
    return parts.join('|');
  }

  async function compute(m, eng) {
    const deps0 = m.deploys || [];
    if (!deps0.length) return null;
    // 已经有新版的部署了：不再出候选（再加就从 Strata 页的清单装）
    if (deps0.some((d) => d.kind === 'strata' && isStrata2(d.strata))) return null;
    const old = deps0.find((d) => d.kind === 'strata' && d.strata?.variant && RELEASE_OF_VARIANT[d.strata.variant]);
    const llama = deps0.find((d) => d.kind === 'llamacpp' && d.files?.model);
    if (!eng) {
      // 没装新版：架构在清单里的才提「先装 Strata」
      const fam = catalog().families.find((f) => (f.arch || []).includes(String(m.meta?.arch || '').toLowerCase()));
      if (old || (llama && fam)) return { status: 'need-engine', kind: old ? 'migrate' : 'try', est: { ctxMax: old ? 262_144 : strataCtxMax({ family: fam?.k }) } };
      return null;
    }
    const home = eng.dir;
    if (old) return migrateCand(m, old, eng);
    if (llama) return scanCand(m, llama, eng, home);
    return null;
  }

  async function migrateCand(m, old, eng) {
    const map = RELEASE_OF_VARIANT[old.strata.variant];
    const strata = map.modelPath ? { modelPath: path.dirname(old.files.model) } : { family: map.family, model: map.model };
    const launch = { ...DEFAULT_LAUNCH, ctx: Math.min(old.launch?.ctx || 131_072, 262_144) };
    let p;
    try { p = await cli.plan(eng.dir, strata, launch, eng.port); } catch (e) { return { status: 'no', kind: 'migrate', why: `新版认不出这份：${e.message}` }; }
    const pl = p.plan || {};
    const dl = Number(pl.download?.gb) || 0;
    if (!pl.model) return { status: 'no', kind: 'migrate', why: '新版认不出这份' };
    // 用自己文件的（Orca 这类改过的权重）：记下它认出来的家族、档位与名字，之后每次 launch 都照这个起
    if (strata.modelPath) Object.assign(strata, { family: pl.settings?.family || '', model: pl.settings?.model || '', ...(pl.settings?.custom_label ? { customLabel: pl.settings.custom_label } : {}) });
    return {
      status: 'ok', kind: 'migrate', from: old.id, build: map.build, engine: eng.id,
      files: [
        { t: '权重和 n-gram 表', gb: Number(pl.model.model_gb) || null, st: 'ok', s: pl.model.own_files ? '用你自己的文件，就在原来的位置' : '新版认得这份：文件不动，只另写一份新版的启动配置' },
        ...(dl ? [{ t: '要下载的', gb: dl, st: 'dl', s: (pl.download.parts || []).map((x) => x.label).join('、') }] : []),
      ],
      why: '旧版那份照旧能用；新版这份试完对比一下，再决定改不改用。',
      ...(pl.warnings?.length ? { warn: pl.warnings.join('；') } : {}),
      est: estOf({ ...strata, family: strata.family || 'unsloth' }, launch, eng),
      launch,
      plan: { strata: { ...strata, files: oldFiles(old) }, download: [], link: [], build: map.build },
    };
  }
  function oldFiles(old) {
    // 新版用的还是这些文件（权重、识图模块）；准备出来的另算
    const out = [];
    for (const [k, role] of [['model', '权重']]) if (old.files?.[k]) {
      const m = SHARD.exec(path.basename(old.files[k]));
      if (m) { for (let i = 1; i <= Number(m[3]); i++) { const p = path.join(path.dirname(old.files[k]), `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`); out.push({ role: i === 1 ? role : `${role} ${i}`, path: p, bytes: size(p) }); } }
      else out.push({ role, path: old.files[k], bytes: size(old.files[k]) });
    }
    return out;
  }

  async function scanCand(m, llama, eng, home) {
    const folder = path.dirname(llama.files.model);
    let sc;
    try { sc = await (deps.scan || cli.scan)(home, folder); } catch (e) { return { status: 'no', kind: 'try', why: `strata scan 没扫成：${e.message}` }; }
    const llamaInodes = new Set(llamaFiles(llama).map(fileInode).filter(Boolean));
    // ① 能直接起
    const okBuild = (sc.builds || []).find((b) => b.can_start);
    if (okBuild && ownBuild(okBuild, sc, llama)) return ownCand(m, okBuild, sc, folder, llama, llamaInodes, eng);
    if (okBuild) return fromBuild(m, okBuild, sc.use, folder, llamaInodes, eng, { why: 'strata scan 扫过这个文件夹：能直接起。文件一个都不用下，也不改动。' });
    // ② 有文件对得上某一档
    const pin = (sc.files || []).find((f) => f.family && f.pinned_name && SHARD.test(f.pinned_name));
    if (pin) {
      const sm = SHARD.exec(pin.pinned_name);
      const prefix = sm[1]; const total = Number(sm[3]);
      const quant = llama.meta?.quant || llama.build || '';
      const mine = SHARD.exec(path.basename(llama.files.model));
      const base = mine && quant && mine[1].endsWith('-' + quant) ? mine[1].slice(0, -(quant.length + 1)) : prefix.replace(/-[^-]+$/, '');
      const build = prefix.startsWith(base + '-') ? prefix.slice(base.length + 1) : prefix;
      const target = path.join(path.dirname(folder), `${base}-${build}`);
      // 那个文件夹已经齐了（以前补过）：直接用
      if (existsSync(target)) {
        try {
          const t = await (deps.scan || cli.scan)(home, target);
          const b = (t.builds || []).find((x) => x.can_start);
          if (b) return fromBuild(m, b, t.use, target, llamaInodes, eng, { why: `Strata 只认它清单里的文件。llama.cpp 那份 ${quant || '量化'} 不在清单里，${build} 在；${target} 已经齐了，和 llama.cpp 那份一样的文件是共用的。` });
        } catch {}
      }
      // 要下载：缺的分片从原来的仓库下
      const src = llama.meta?.source || m.meta?.source || {};
      const hub = src.hub === 'huggingface' ? 'hf' : src.hub === 'modelscope' ? 'ms' : '';
      if (!hub || !src.repo) return { status: 'no', kind: 'try', why: `要 ${build} 的其余分片，但不知道这个模型是从哪个仓库下的` };
      let list = [];
      try { list = await deps.listFiles(hub, src.repo, deps.net?.() || {}); } catch (e) { return { status: 'no', kind: 'try', why: `列不出 ${src.repo} 的文件：${e.message}` }; }
      const local = (sc.files || []).filter((f) => f.pinned_name);
      const download = []; const link = []; const files = [];
      for (let i = 1; i <= total; i++) {
        const name = `${prefix}-${String(i).padStart(5, '0')}-of-${String(total).padStart(5, '0')}.gguf`;
        const have = local.find((f) => f.pinned_name === name);
        const role = total === 2 ? (i === 1 ? 'shard1' : 'shard2') : 'model';
        if (have) { link.push({ from: have.path, to: path.join(target, name) }); files.push({ t: roleName(role), gb: GBn(have.bytes), st: 'share', s: `和 llama.cpp 那份是同一个文件：建硬链接共用，不另占空间` }); continue; }
        const r = list.find((x) => path.basename(x.path) === name);
        if (!r) return { status: 'no', kind: 'try', why: `${src.repo} 里没有 ${name}` };
        download.push({ hub, repo: src.repo, path: r.path, dest: path.join(target, name), size: r.size, sha256: r.sha256, role });
        files.push({ t: `${roleName(role)} ${build}`, gb: GBn(r.size), st: 'dl', s: `要下载 · ${hub === 'ms' ? 'ModelScope' : 'Hugging Face'} ${src.repo}` });
      }
      const mm = local.find((f) => f.role === 'mmproj');
      if (mm) { link.push({ from: mm.path, to: path.join(target, path.basename(mm.path)) }); files.push({ t: '识图模块', gb: GBn(mm.bytes), st: 'share', s: '同上，共用' }); }
      files.push({ t: '引擎视图', gb: null, st: 'prep', s: '第一次加载前 Strata 自己准备（只做一次）' });
      const strata = { family: pin.family, model: build, modelPath: target };
      return {
        status: 'ok', kind: 'try', build, engine: eng.id, files,
        why: `Strata 只认它清单里的文件（按大小和 sha256 核）。llama.cpp 那份 ${quant || '量化'} 不在清单里，${build} 在；两份一样的文件共用，只补缺的分片。`,
        est: estOf(strata, DEFAULT_LAUNCH, eng, { diskGB: download.reduce((s, x) => s + GBn(x.size), 0) }),
        launch: { ...DEFAULT_LAUNCH },
        plan: { strata, download, link, build, targetDir: target },
      };
    }
    const why = (sc.problems || []).join(' ') || '';
    return { status: 'no', kind: 'try', why: /does not know/i.test(why) || !why ? 'Strata 不认这个模型：它只跑自己清单里的几种' : `Strata 扫过：${why}` };
  }

  // Strata 把准备出来的文件放在「模型文件夹的上一层 / 系列 / prepared / 档位」下（0.2.28 实测）：同名同大小的已经在了，就不用再准备
  function preparedDone(strata, p) {
    if (!strata?.modelPath || !strata.family || !strata.model || !p?.name) return false;
    try { return statSync(path.join(path.dirname(strata.modelPath), strata.family, 'prepared', strata.model, p.name)).size === Number(p.bytes); } catch { return false; }
  }

  function fromBuild(m, b, use, folder, llamaInodes, eng, { why }) {
    const strata = { family: use?.family || b.family, model: use?.model || b.model, modelPath: use?.gguf_dir || folder };
    const files = []; const sfiles = [];
    for (const f of b.files || []) {
      const shared = llamaInodes.has(fileInode(f.path));
      files.push({ t: roleName(f.role), gb: GBn(f.bytes), st: shared ? 'share' : 'ok', s: shared ? '和 llama.cpp 那份是同一个文件' : (f.verified === 'size' ? '按大小认的' : '已经有了') });
      sfiles.push({ role: roleName(f.role), path: f.path, bytes: f.bytes || 0 });
    }
    let prepGB = 0;
    for (const p of b.prepared || []) {
      const done = preparedDone(strata, p);
      if (!done) prepGB += (Number(p.bytes) || 0) / 1e9;
      files.push({ t: p.what === 'model view for the engine' ? '引擎视图' : p.what === 'expert table' ? '专家表' : p.what, gb: GBn(p.bytes) || null, st: done ? 'ok' : 'prep', s: done ? '以前准备过，直接用' : '第一次加载前 Strata 自己准备（只做一次）' });
    }
    return {
      status: 'ok', kind: 'try', build: strata.model, engine: eng.id, files: files.filter((f) => !(!f.gb && f.t === '专家表')),   // 几十 KB 的专家表不单列
      why,
      est: estOf(strata, DEFAULT_LAUNCH, eng, { diskGB: 0, prepGB: Math.round(prepGB * 10) / 10 || null }),
      launch: { ...DEFAULT_LAUNCH },
      plan: { strata: { ...strata, files: sfiles }, download: [], link: [], build: strata.model },
    };
  }

  // 自己的权重（Heretic 这种微调版）：scan 按「大小 + 文件头」认成了某一档，但文件名不是 Strata 清单里的名字。12-05 真机踩到三道坎：
  //   · `strata launch` 只把文件夹交给 setup（不转交 --gguf-file），setup 按清单名找文件 → 「…-00001-of-00002.gguf is missing」；
  //   · 自带文件准备出来的引擎视图按档位共用一个文件夹（<上一层>/<系列>/prepared/<档>），只在比第一片旧时才重做 → 静默用上官方的视图；
  //   · `strata launch --custom-label` 认自定义靠旧指纹表，它不认 Qwen4：不分自定义 id，照官方那份的运行配置与 profile 起 = 跑官方权重。
  // 所以一律：① 同一层另起「<文件夹名>-Strata」，文件硬链接成清单里的名字（不另占空间）；
  //   ② 第一次经 `strata install`（参数原样交给 setup）装成一份「自定义」：--custom-label 单独一份运行配置与打包，
  //      --prepared-beside-files 把引擎视图准备在这个文件夹里；MTP 草稿层从 Qwen 官方仓库取、和权重无关，官方那份准备过就硬链接过来；
  //   ③ 之后按自定义 id 起（`--model <id> --save-preset <名字>`），profile 是它自己的，见 strata-cli 的 launchArgs。
  function ownBuild(b, sc) {
    return (b.files || []).some((f) => {
      const pin = pinnedOf(sc, f.path);
      return pin && path.basename(f.path).toLowerCase() !== pin.toLowerCase();
    });
  }
  function ownCand(m, b, sc, folder, llama, llamaInodes, eng) {
    const target = path.join(path.dirname(folder), `${path.basename(folder)}-Strata`);
    const family = sc.use?.family || b.family; const model = sc.use?.model || b.model;
    const files = []; const sfiles = []; const link = [];
    for (const f of b.files || []) {
      const to = path.join(target, pinnedOf(sc, f.path) || path.basename(f.path));
      link.push({ from: f.path, to });
      const renamed = path.basename(to) !== path.basename(f.path);
      files.push({ t: roleName(f.role), gb: GBn(f.bytes), st: 'share', s: renamed ? `硬链接成 Strata 认的名字 ${path.basename(to)}，不另占空间` : '硬链接过去，不另占空间' });
      sfiles.push({ role: roleName(f.role), path: to, bytes: f.bytes || 0, same: 'link:' + path.basename(to).toLowerCase() });
    }
    const view = (b.prepared || []).find((p) => p.what === 'model view for the engine');
    const trunk = view?.name ? path.join(target, view.name) : '';
    const viewDone = !!trunk && size(trunk) > 0 && existsSync(trunk + '.prepared.json');
    const shared = path.join(path.dirname(folder), family, 'prepared', model, 'mtp-rt');
    const mtp = existsSync(path.join(target, 'mtp-rt', 'dense.bin')) ? null : existsSync(path.join(shared, 'dense.bin')) ? { from: shared, to: path.join(target, 'mtp-rt') } : null;
    if (view) files.push({ t: '引擎视图', gb: GBn(view.bytes) || null, st: viewDone ? 'ok' : 'prep', s: viewDone ? '以前准备过，直接用' : `Strata 从这份权重准备（只做一次，约 1–2 分钟），放在 ${target}，不和官方那份共用` });
    if (mtp) files.push({ t: 'MTP 草稿层', gb: null, st: 'share', s: '和官方那份是同一份（从 Qwen 官方仓库取的），硬链接过来' });
    const customLabel = String(m.label || '').replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim() || m.id;
    const strata = { family, model, modelPath: target, customLabel, preset: customLabel };
    // Strata 的数据目录（打包写在 <它>/packs）：官方那份在用的就是模型文件夹上两层（E:\LLM\models\… → E:\LLM）时沿用，否则交给 Strata 自己定
    const up2 = path.dirname(path.dirname(target));
    const dataDir = existsSync(path.join(up2, 'packs')) ? up2 : '';
    const prepGB = viewDone ? 0 : (Number(view?.bytes) || 0) / 1e9;
    return {
      status: 'ok', kind: 'try', build: model, engine: eng.id, files, own: true,
      why: `这份是改过的权重：Strata 按大小认作 ${model}，但文件名和内容都不是它清单里那份。` +
        `它只认清单里的文件名，准备出来的引擎视图又和官方那份共用一个文件夹，直接起会找不到文件，或者悄悄跑成官方权重。` +
        `所以在 ${target} 硬链接成它认的名字，装成一份单独的「自定义」（自己的配置、打包和引擎视图${prepGB ? `，多占约 ${Math.round(prepGB)} GB` : ''}），按它自己的名字起。`,
      est: estOf(strata, DEFAULT_LAUNCH, eng, { diskGB: 0, prepGB: Math.round(prepGB * 10) / 10 || null }),
      launch: { ...DEFAULT_LAUNCH },
      plan: { strata: { ...strata, files: sfiles }, download: [], link, build: model, targetDir: target, mtp, install: { family, model, dir: target, label: customLabel, ...(dataDir ? { dataDir } : {}) } },
    };
  }

  function estOf(strata, launch, eng, extra = {}) {
    const e = strata2Estimate({ strata, launch }, launch, { availMiB: deps.availMiB?.() ?? null });
    return { ctxMax: strataCtxMax(strata), vramGB: Math.round(e.total / 102.4) / 10, ramGB: Math.round(e.ram.needGB), loadSec: null, ...extra };
  }

  async function refreshAll() {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        const eng = releaseEngine();
        let changed = false;
        for (const m of registry.models()) {
          if (!Array.isArray(m.deploys)) continue;
          const key = keyOf(m, eng);
          const hit = cache.get(m.id);
          if (hit && hit.key === key && Date.now() - hit.at < 30 * 60_000) continue;
          let value = null;
          try { value = await compute(m, eng); } catch (e) { deps.log?.(`算「${m.id}」的 Strata 候选出错：${e?.message || e}`); }
          cache.set(m.id, { key, value, at: Date.now() });
          changed = true;
        }
        for (const id of [...cache.keys()]) if (!registry.model(id)) { cache.delete(id); changed = true; }
        if (changed) deps.onChange?.();
      } while (again);
    } finally { running = false; }
  }
  function refreshSoon(ms = 1500) { clearTimeout(timer); timer = setTimeout(() => refreshAll().catch(() => {}), ms); timer.unref?.(); }

  return {
    /** 给页面的候选（不带内部的下载 / 链接计划）。没算出来回 null。 */
    view(id) {
      const v = cache.get(id)?.value;
      if (!v) return null;
      const { plan, ...rest } = v;
      return structuredClone(rest);
    },
    /** 干活用的完整候选（带 plan）。 */
    get(id) { const v = cache.get(id)?.value; return v ? structuredClone(v) : null; },
    /** 这个模型的候选作废，马上重算（试完、移除部署之后）。 */
    invalidate(id) { cache.delete(id); refreshSoon(200); },
    refreshSoon,
    refreshAll,
    dispose() { clearTimeout(timer); },
  };
}

const size = (p) => { try { return statSync(p).size; } catch { return 0; } };
const samePath = (a, b) => path.resolve(String(a || '')).toLowerCase() === path.resolve(String(b || '')).toLowerCase();
/** scan 结果里这个文件对上的清单文件名（没对上回 ''）。 */
function pinnedOf(sc, p) { return (sc.files || []).find((x) => samePath(x.path, p))?.pinned_name || ''; }
function llamaFiles(d) {
  const out = [];
  const f = d.files?.model;
  if (f) {
    const m = SHARD.exec(path.basename(f));
    if (m) for (let i = 1; i <= Number(m[3]); i++) out.push(path.join(path.dirname(f), `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`));
    else out.push(f);
  }
  for (const k of ['mmproj', 'draft', 'dflash']) if (d.files?.[k]) out.push(d.files[k]);
  return out;
}
export { llamaFiles, readdirSync };
