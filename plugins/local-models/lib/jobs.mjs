// 部署的任务：试一份新部署（try）、装 / 更新新版 Strata（strata-install）、从 Strata 的清单装（catalog）、把旧版上的部署迁过去（migrate）。
// 一个任务 = 几步，一步步推 job 事件（页面的任务单照着画，关掉窗口也接着做）；同一时间只跑一个。
//   job：{ id, kind, title, model?, state:'run'|'done'|'failed'|'cancelled', steps:[{ id, title, state:'todo'|'run'|'done'|'skip'|'fail', pct, note }], error?, result?, at }
// 试部署的流程：补文件（要的话：缺的分片下载、和 llama.cpp 那份一样的文件建硬链接）→ 登记成一份「试用」部署（trial，不进菜单）
//   → 经调度点名加载这一份（第一次 Strata 会先准备引擎视图）→ 测速 → 上下文开到 20 万以上的读满约九成找暗号 → 卸载 → 去掉试用标记。
// 失败 / 停下：卸载、把试用部署移掉（已经下好的文件留着，下次接着用）。

import path from 'node:path';
import { existsSync, mkdirSync, linkSync, copyFileSync, statSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import * as cli from './strata-cli.mjs';
import * as basaltBin from './basaltbin.mjs';
import { packDest, findExistingPack } from './api-basalt.mjs';
import { RELEASE_OF_VARIANT, catalog } from './strata-cand.mjs';
import { isStrata2 } from './registry.mjs';

const sleep = (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, ms); signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });
const kL = (n) => (n >= 1_048_576 ? `${Math.round(n / 1_048_576)}M` : `${Math.round(n / 1024)}k`);
const num = (n) => Number(n || 0).toLocaleString('zh-CN');
const cancelled = () => Object.assign(new Error('停下了'), { cancelled: true });

export function createJobs(deps) {
  const { registry, supervisor } = deps;
  const jobs = new Map();
  let seq = 0;
  const log = deps.log || (() => {});

  const view = (j) => { const { ac, ...rest } = j; return structuredClone(rest); };
  const emit = (j) => { try { deps.emit?.('job', view(j)); } catch {} };
  let emitT = new Map();
  const emitSoon = (j) => { if (emitT.has(j.id)) return; emitT.set(j.id, setTimeout(() => { emitT.delete(j.id); emit(j); }, 400)); };

  function create({ kind, title, model = null, steps, extra = {} }) {
    if ([...jobs.values()].some((x) => x.state === 'run')) throw Object.assign(new Error('另一个任务还在跑：等它做完'), { status: 409 });
    const j = { id: 'job-' + Date.now().toString(36) + '-' + (++seq), kind, title, model, state: 'run', at: Date.now(), steps: steps.map(([id, t]) => ({ id, title: t, state: 'todo', pct: null, note: '' })), ...extra, ac: new AbortController() };
    jobs.set(j.id, j);
    // 只留最近 20 个
    if (jobs.size > 20) for (const [id, x] of jobs) { if (x.state !== 'run') { jobs.delete(id); if (jobs.size <= 20) break; } }
    emit(j);
    return j;
  }
  const S = (j, id) => j.steps.find((s) => s.id === id);
  const begin = (j, id, note = '') => { const s = S(j, id); if (!s) return; s.state = 'run'; s.note = note; s.pct = null; emit(j); };
  const prog = (j, id, pct, note) => { const s = S(j, id); if (!s) return; s.pct = pct == null ? null : Math.max(0, Math.min(1, pct)); if (note != null) s.note = note; emitSoon(j); };
  const done = (j, id, note) => { const s = S(j, id); if (!s) return; s.state = 'done'; s.pct = null; if (note != null) s.note = note; emit(j); };
  const skip = (j, id, note) => { const s = S(j, id); if (!s) return; s.state = 'skip'; s.pct = null; if (note != null) s.note = note; emit(j); };
  const check = (j) => { if (j.ac.signal.aborted) throw cancelled(); };
  function finish(j, state, patch = {}) {
    if (j.state !== 'run') return;
    Object.assign(j, patch, { state });
    for (const s of j.steps) if (s.state === 'run') s.state = state === 'done' ? 'done' : 'fail';
    const t = emitT.get(j.id); if (t) { clearTimeout(t); emitT.delete(j.id); }
    emit(j);
    deps.refresh?.();
  }
  /** 跑一个任务：fn(j) 抛错 → failed（cancelled 的 → cancelled）。 */
  function start(j, fn) {
    Promise.resolve().then(() => fn(j)).then((result) => finish(j, 'done', { result: result || {} }), (e) => {
      if (e?.cancelled || j.ac.signal.aborted) finish(j, 'cancelled');
      else { log(`任务「${j.title}」没做成：${e?.message || e}`); finish(j, 'failed', { error: String(e?.message || e).slice(0, 500) }); }
    });
    return j;
  }

  // ── 共用的几步 ──
  /** 经调度点名加载这一份部署，等到在跑（或报错）。 */
  async function loadDep(j, stepId, id, dep, expectNote) {
    begin(j, stepId, expectNote || '');
    supervisor.load(id, { dep });
    const t0 = Date.now();
    while (true) {
      check(j);
      const s = supervisor.snapshot();
      const c = s.current;
      if (c && c.id === id && (c.dep || '') === dep && c.phase === 'on') break;
      if (s.lastError && s.lastError.id === id && s.lastError.at >= t0) throw new Error(s.lastError.message);
      if (c && c.id === id && (c.dep || '') === dep && c.phase === 'loading') prog(j, stepId, (c.pct || 0) / 100, `${Math.round((Date.now() - t0) / 1000)} 秒${expectNote ? ' · ' + expectNote : ''}`);
      await sleep(1000, j.ac.signal);
    }
    const secs = Math.round((Date.now() - t0) / 1000);
    done(j, stepId, `${secs} 秒加载好`);
    return secs;
  }
  async function unloadIf(id, dep) {
    const c = supervisor.current();
    if (c && c.id === id && (c.dep || '') === dep) { try { await supervisor.unload(); } catch {} }
  }
  /** 测速 + 长文找暗号；回 bench（落进部署的 meta）。 */
  async function measure(j, id, dep, launch) {
    begin(j, 'bench');
    const b = await deps.bench(`${id}@${dep}`, { signal: j.ac.signal });
    check(j);
    done(j, 'bench', [b.decode ? `生成 ${Math.round(b.decode)} tok/s` : '', b.think ? `开思考 ${Math.round(b.think)}` : '', b.prefill ? `读入 ${num(Math.round(b.prefill))} tok/s` : ''].filter(Boolean).join(' · '));
    let needle = null;
    if (S(j, 'needle')) {
      // 填充文按 4 个字符一个 token 造，各家分词不一样（Qwen4 约 5 个字符一个）：用测速那段长提示（按 8000 造）实测的比例换算，
      // 让真读进去的约是上下文的九成——留一成余量，超了窗口引擎直接 400、不截断
      const ratio = b.prefillTokens > 2000 ? Math.min(1.5, Math.max(0.5, b.prefillTokens / 8000)) : 1;
      const want = Math.round((launch.ctx || 262_144) * 0.9);
      begin(j, 'needle', `读入约 ${kL(want)} token`);
      needle = await deps.needle(`${id}@${dep}`, Math.round(want / ratio), { signal: j.ac.signal, onProgress: (p) => prog(j, 'needle', p) });
      check(j);
      const read = needle.tokens || want;
      if (!needle.pass) throw new Error(`在 ${kL(read)} token 里没找到暗号（回的是「${String(needle.answer || '').slice(0, 40)}」）：上下文可能没真开到这么大`);
      done(j, 'needle', `找到了：${needle.secret}（读了 ${kL(read)} token，${Math.round(needle.secs)} 秒，${num(Math.round(needle.prefillTps || 0))} tok/s）`);
    }
    return { ...b, at: Date.now(), ...(needle ? { needle: { tokens: needle.tokens, secs: needle.secs, prefillTps: needle.prefillTps, at: Date.now() } } : {}) };
  }

  // ── 试一份新部署 ──
  function tryDeploy(modelId, { launch: L } = {}) {
    const m = registry.model(modelId);
    if (!m) throw Object.assign(new Error('没有这个模型'), { status: 404 });
    const cand = deps.candidates.get(modelId);
    if (!cand || cand.status !== 'ok') throw Object.assign(new Error(cand?.why || '这个模型现在没有能试的 Strata 部署'), { status: 400 });
    const eng = deps.releaseEngine();
    if (!eng) throw Object.assign(new Error('先装新版 Strata'), { status: 400 });
    const plan = cand.plan || {};
    const launch = { ...cand.launch, ...(L && typeof L === 'object' ? L : {}) };
    const steps = [];
    (plan.download || []).forEach((f, i) => steps.push(['dl' + i, `下载${path.basename(f.dest)}（${(f.size / 1e9).toFixed(1)} GB）`]));
    if ((plan.link || []).length) steps.push(['link', plan.install ? '硬链接成 Strata 认的文件名（不另占空间）' : '一样的文件建硬链接共用']);
    if (plan.install) steps.push(['own', 'Strata 装成一份单独的「自定义」（核 sha256、准备引擎视图）']);
    steps.push(['load', `试加载（${kL(launch.ctx)} 上下文）`]);
    steps.push(['bench', '测速']);
    if (launch.ctx >= 200_000) steps.push(['needle', `长文找暗号（读满约九成上下文）`]);
    const j = create({ kind: 'try', title: `用 Strata ${eng.version || ''} 跑 ${m.label}`.replace(/\s+/g, ' '), model: modelId, steps });
    return start(j, async () => {
      let depId = '';
      try {
        // 补文件
        for (let i = 0; i < (plan.download || []).length; i++) await downloadFile(j, 'dl' + i, plan.download[i]);
        if ((plan.link || []).length) {
          begin(j, 'link');
          let saved = 0;
          for (const l of plan.link) { check(j); saved += linkOrCopy(l.from, l.to); }
          // 改过的权重：MTP 草稿层（从 Qwen 官方仓库取的、和权重无关）从官方那份硬链接过来，省得 Strata 再下
          const mtp = plan.mtp;
          if (mtp?.from && mtp?.to) for (const n of readdirSync(mtp.from)) { if (statSync(path.join(mtp.from, n)).isFile()) saved += linkOrCopy(path.join(mtp.from, n), path.join(mtp.to, n)); }
          done(j, 'link', saved ? `共用 ${(saved / 1e9).toFixed(1)} GB` : '已经有了');
        }
        // 改过的权重：先装成一份「自定义」，之后按它的 id 起（见 strata-cli 的 installOwnArgs / launchArgs）
        let customId = '';
        if (plan.install) customId = await installOwn(j, 'own', eng, plan.install, launch);
        // 登记成试用部署
        const files = filesOf(plan, cand);
        const d = registry.addDeploy(modelId, {
          id: 'strata', kind: 'strata', engine: eng.id, build: plan.build || cand.build || '', trial: true, userTuned: true,
          strata: { ...plan.strata, ...(customId ? { customId } : {}), files }, launch,
          meta: { quant: plan.build || cand.build || '', sizeBytes: files.filter((f) => !f.prep).reduce((s, f) => s + (f.bytes || 0), 0), ...(m.meta?.source ? { source: m.meta.source } : {}) },
        });
        depId = d.dep;
        deps.refresh?.();
        const first = !plan.install && (cand.files || []).some((f) => f.st === 'prep');   // 候选里标了「要准备」的（以前准备过的标成「有了」）
        await loadDep(j, 'load', modelId, depId, first ? '第一次：Strata 先准备引擎视图（只做一次）' : '');
        const bench = await measure(j, modelId, depId, launch);
        await unloadIf(modelId, depId);
        // 准备出来的文件（第一次加载时 Strata 写的）记进清单
        const prepared = await preparedFiles(eng, modelId, depId);
        registry.patchDeploy(modelId, depId, { trial: false, meta: { bench }, ...(prepared.length ? { strata: { ...registry.modelAt(modelId, depId).strata, files: [...files.filter((f) => !f.prep), ...prepared] } } : {}) });
        deps.candidates.invalidate(modelId);
        deps.publish?.(); deps.refresh?.();
        return { dep: depId, model: modelId };
      } catch (e) {
        if (depId) { await unloadIf(modelId, depId); try { if (registry.modelAt(modelId, depId)?.trial) registry.removeDeploy(modelId, depId); } catch {} deps.refresh?.(); }
        throw e;
      }
    });
  }

  /** 经 `strata install` 把自己的权重装成一份「自定义」，回它的 id。装过的（同一个文件夹）直接认。 */
  async function installOwn(j, stepId, eng, own, launch) {
    begin(j, stepId, '核对文件');
    const find = async () => (await cli.customBuilds(eng.dir).catch(() => [])).find((b) => b.family === own.family && b.dir && path.resolve(b.dir).toLowerCase() === path.resolve(own.dir).toLowerCase());
    let last = ''; let bad = '';
    const r = await cli.runCliStream(eng.dir, cli.installOwnArgs(own, launch), {
      timeout: 60 * 60_000, signal: j.ac.signal,
      onLine: (line) => {
        const s = line.trim(); if (!s) return;
        last = s;
        if (/^\[X\]/.test(s)) bad = s.replace(/^\[X\]\s*/, '');   // setup 停下的那一项（后面还跟着「怎么修」和 Setup stopped）
        const g = /checking .*?([\d.]+)\s*\/\s*([\d.]+)\s*GB/i.exec(s);
        if (g) prog(j, stepId, Number(g[1]) / Number(g[2]), `核对 sha256 ${g[1]} / ${g[2]} GB`);
        else if (/Preparing the trunk view/i.test(s)) prog(j, stepId, null, '准备引擎视图（约 1–2 分钟）');
        else if (/is not the published file/i.test(s)) prog(j, stepId, null, '不是官方发布的那份（微调版），Strata 按原样用');
      },
    });
    check(j);
    if (r.code !== 0) throw new Error(`Strata 没装上这份：${(bad || last).slice(0, 300) || r.error || `退出码 ${r.code}`}`);
    const b = await find();
    if (!b) throw new Error('Strata 装完了，但它的自定义清单里找不到这一份');
    done(j, stepId, `装成「${b.label || own.label}」（${b.id}）`);
    return b.id;
  }

  function filesOf(plan, cand) {
    if (plan.strata?.files?.length) return plan.strata.files;
    // 下载 + 链接的：目标文件夹里的分片与识图模块
    const out = [];
    for (const f of plan.download || []) out.push({ role: f.role === 'shard2' ? 'n-gram 表' : '权重', path: f.dest, bytes: f.size });
    for (const l of plan.link || []) out.push({ role: /mmproj/i.test(l.to) ? '识图模块' : 'n-gram 表', path: l.to, bytes: size(l.to) || size(l.from), same: 'link:' + path.basename(l.to).toLowerCase() });
    return out;
  }

  async function downloadFile(j, stepId, f) {
    begin(j, stepId);
    if (existsSync(f.dest) && size(f.dest) === f.size) { done(j, stepId, '已经下好了'); return; }
    const dl = deps.dl?.();
    if (!dl) throw new Error('下载器没起来');
    mkdirSync(path.dirname(f.dest), { recursive: true });
    const id = dl.queue({ hub: f.hub, repo: f.repo, dir: path.dirname(f.dest), label: path.basename(f.dest), files: [{ path: f.path, dest: f.dest, size: f.size, sha256: f.sha256, role: 'model' }], extra: { strata: true } });
    const onAbort = () => { dl.cancel(id, { deleteFiles: false }).catch(() => {}); };
    j.ac.signal.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        await sleep(1000, j.ac.signal);
        check(j);
        const it = dl.get(id);
        if (!it) throw new Error('下载任务不见了');
        if (it.state === 'done') break;
        if (it.state === 'error') throw new Error(it.error || '下载出错了');
        if (it.state === 'canceled') throw cancelled();
        const got = (it.bytes || 0) / 1e9;
        prog(j, stepId, (it.pct || 0) / 100, it.state === 'verifying' ? '核对 sha256' : `${got.toFixed(1)} / ${(f.size / 1e9).toFixed(1)} GB${it.bps ? ` · ${Math.round(it.bps / 1048576)} MB/s` : ''}`);
      }
    } finally { j.ac.signal.removeEventListener('abort', onAbort); }
    done(j, stepId, 'sha256 对上了');
  }

  // ── 装 / 更新新版 Strata ──
  function installStrata() {
    const home = cli.releaseHome();
    const has = cli.installed(home);
    const steps = has ? [['update', '下载新版本（引擎和终端）'], ['check', '核对版本']] : [['term', '下载 Strata 终端（GitHub 发布页）'], ['engine', '下载这块显卡的引擎'], ['check', '核对版本']];
    const j = create({ kind: 'strata-install', title: has ? '更新 Strata' : '装 Strata', steps });
    return start(j, async () => {
      if (has) {
        // 在跑新版 Strata 的模型：先卸载（更新要换引擎）
        const c = supervisor.current();
        if (c && registry.modelAt(c.id, c.dep)?.engine === deps.releaseEngine()?.id) { begin(j, 'update', '先卸载在跑的模型'); await supervisor.unload(); }
        begin(j, 'update');
        const r = await cli.runCli(home, ['update', '--yes', '--stop-model', '--output', 'json'], { timeout: 30 * 60_000, signal: j.ac.signal });
        check(j);
        const out = cli.lastJson(r.stdout);
        if (r.code !== 0 && out?.ok === false) throw new Error(out.error?.message || out.error || 'Strata 没更新上');
        done(j, 'update', '装好了，旧引擎留着能退回');
      } else {
        begin(j, 'term');
        const script = path.join(os.tmpdir(), `lm-strata-install-${randomBytes(4).toString('hex')}.ps1`);
        const text = await deps.fetchText('https://github.com/Niko1221/Strata/releases/latest/download/install.ps1', { signal: j.ac.signal });
        if (!/Strata Terminal installer/i.test(text)) throw new Error('下到的安装脚本不对');
        writeFileSync(script, text);
        try {
          const r = await deps.powershellFile(script, { timeout: 20 * 60_000, signal: j.ac.signal });
          check(j);
          if (!cli.installed(home)) throw new Error((r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300) || '没装上');
        } finally { try { rmSync(script, { force: true }); } catch {} }
        done(j, 'term', `装在 ${home}`);
        begin(j, 'engine');
        const r = await cli.runCli(home, ['update', '--yes', '--output', 'json'], { timeout: 30 * 60_000, signal: j.ac.signal });
        check(j);
        const out = cli.lastJson(r.stdout);
        if (out?.ok === false) throw new Error(out.error?.message || out.error || '引擎没装上');
        done(j, 'engine', '核过签名、试起过一次');
      }
      begin(j, 'check');
      const eng = await deps.detectRelease({ managed: !has ? true : undefined });
      done(j, 'check', eng ? `Strata ${eng.version}` : '');
      deps.candidates.refreshSoon(100);
      return { version: eng?.version || '' };
    });
  }

  // ── 从清单装 ──
  function installCatalog(familyK, buildK, { modelId: wantModel } = {}) {
    const fam = catalog().families.find((f) => f.k === familyK);
    const b = fam?.builds.find((x) => x.k === buildK);
    if (!b) throw Object.assign(new Error('清单里没有这一份'), { status: 404 });
    const eng = deps.releaseEngine();
    if (!eng) throw Object.assign(new Error('先装新版 Strata'), { status: 400 });
    const family = b.family || fam.k;
    const target = wantModel ? registry.model(wantModel) : registry.models().find((m) => (fam.arch || []).includes(String(m.meta?.arch || '').toLowerCase()) && !m.id.includes('heretic') && !m.id.includes('orca'));
    const j = create({ kind: 'catalog', title: `装 ${fam.title} · ${b.title}`, model: target?.id || null, steps: [['dl', `下载并准备（约 ${b.gb} GB）`], ['load', '试加载'], ['bench', '测速']] });
    return start(j, async () => {
      begin(j, 'dl');
      let last = '';
      const r = await cli.runCliStream(eng.dir, ['install', '--family', family, '--model', b.model, '--yes'], {
        timeout: 6 * 3600_000, signal: j.ac.signal,
        onLine: (line) => {
          const g = /([\d.]+)\s*(?:of|\/)\s*([\d.]+)\s*GB/i.exec(line); const p = /(\d{1,3})%/.exec(line);
          if (g) prog(j, 'dl', Number(g[1]) / Number(g[2]), `${g[1]} / ${g[2]} GB`);
          else if (p) prog(j, 'dl', Number(p[1]) / 100, line.trim().slice(0, 80));
          last = line;
        },
      });
      check(j);
      if (r.code !== 0) throw new Error(`没装上：${last.trim().slice(0, 300) || `退出码 ${r.code}`}`);
      done(j, 'dl', '下好了');
      let ex = null;
      try { ex = await cli.cliJson(eng.dir, ['models', 'explain', b.model, '--family', family, '--output', 'json']); } catch {}
      const files = (ex?.gguf_files || []).map((f) => ({ role: '权重', path: path.join(ex.folder, typeof f === 'string' ? f : f.name || ''), bytes: typeof f === 'object' ? f.bytes || 0 : 0 })).filter((f) => f.path);
      if (!files.length && ex?.folder) files.push({ role: '模型文件夹', path: ex.folder, bytes: cli.dirBytes(ex.folder) });
      let m = target;
      if (!m) {
        const id = slug(fam.k);
        m = registry.upsertModel({ id: registry.find(id) ? `${id}-strata` : id, label: fam.title, agents: [], thinking: { template: fam.template || 'none' }, sampling: { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0 }, meta: { arch: (fam.arch || [])[0] || fam.k, source: { hub: 'strata' } }, deploys: [{ id: 'strata', kind: 'strata', engine: eng.id, build: b.title, trial: true, userTuned: true, strata: { family, model: b.model, files }, launch: { ctx: 262_144, kv: 'int8', vision: true, mtp: 2, parallel: 1 }, meta: { quant: b.title } }] });
        j.model = m.id;
      }
      const d = m.deploys?.some((x) => x.strata?.model === b.model && x.strata?.family === family && x.trial) ? { dep: m.deploys.find((x) => x.strata?.model === b.model && x.trial).id } : registry.addDeploy(m.id, { id: 'strata', kind: 'strata', engine: eng.id, build: b.title, trial: true, userTuned: true, strata: { family, model: b.model, files }, launch: { ctx: 262_144, kv: 'int8', vision: true, mtp: 2, parallel: 1 }, meta: { quant: b.title } });
      const depId = d.dep;
      try {
        await loadDep(j, 'load', m.id, depId, '第一次：Strata 先准备引擎视图');
        const bench = await measure(j, m.id, depId, { ctx: 262_144 });
        await unloadIf(m.id, depId);
        registry.patchDeploy(m.id, depId, { trial: false, meta: { bench } });
      } catch (e) {
        await unloadIf(m.id, depId);
        throw e;
      }
      deps.candidates.invalidate(m.id);
      deps.publish?.(); deps.refresh?.();
      return { dep: depId, model: m.id };
    });
  }

  // ── 旧版上的部署迁到新版（每份在新版上试一份，挂在原来的模型下面；旧的照旧能用）──
  function migrateAll() {
    const eng = deps.releaseEngine();
    if (!eng) throw Object.assign(new Error('先装新版 Strata'), { status: 400 });
    const items = [];
    for (const m of registry.models()) {
      for (const d of m.deploys || []) {
        const map = d.kind === 'strata' && d.strata?.variant && RELEASE_OF_VARIANT[d.strata.variant];
        if (!map) continue;
        if ((m.deploys || []).some((x) => x.kind === 'strata' && isStrata2(x.strata) && (x.build === map.build))) continue;
        items.push({ m, d, map });
      }
    }
    if (!items.length) throw Object.assign(new Error('旧版上没有要迁的部署了'), { status: 400 });
    const j = create({ kind: 'migrate', title: `把旧版上的 ${items.length} 份部署迁到 Strata ${eng.version || ''}`.trim(), steps: items.map((x, i) => ['m' + i, `${x.m.label} · ${x.map.build}：试加载、测速`]) });
    return start(j, async () => {
      let n = 0;
      for (let i = 0; i < items.length; i++) {
        const { m, d, map } = items[i];
        const sid = 'm' + i;
        const strata = map.modelPath ? { modelPath: path.dirname(d.files.model) } : { family: map.family, model: map.model };
        if (map.modelPath) {
          try { const p = await cli.plan(eng.dir, strata, { ctx: 131_072 }, eng.port); Object.assign(strata, { family: p.plan?.settings?.family || '', model: p.plan?.settings?.model || '', ...(p.plan?.settings?.custom_label ? { customLabel: p.plan.settings.custom_label } : {}) }); } catch (e) { throw new Error(`${m.label} · ${map.build}：新版认不出（${e.message}）`); }
        }
        const launch = { ctx: Math.min(d.launch?.ctx || 131_072, 262_144), kv: 'int8', vision: true, mtp: 2, parallel: 1 };
        const nd = registry.addDeploy(m.id, { id: d.id + '-new', kind: 'strata', engine: eng.id, build: map.build, trial: true, userTuned: true, strata: { ...strata, files: oldFilesOf(d) }, launch, meta: { quant: map.build } });
        const depId = nd.dep;
        try {
          begin(j, sid);
          supervisor.load(m.id, { dep: depId });
          const t0 = Date.now();
          while (true) {
            check(j);
            const s = supervisor.snapshot(); const c = s.current;
            if (c && c.id === m.id && (c.dep || '') === depId && c.phase === 'on') break;
            if (s.lastError && s.lastError.id === m.id && s.lastError.at >= t0) throw new Error(s.lastError.message);
            if (c && c.id === m.id && (c.dep || '') === depId) prog(j, sid, (c.pct || 0) / 100, `加载 ${Math.round((Date.now() - t0) / 1000)} 秒`);
            await sleep(1000, j.ac.signal);
          }
          const b = await deps.bench(`${m.id}@${depId}`, { signal: j.ac.signal });
          await unloadIf(m.id, depId);
          registry.patchDeploy(m.id, depId, { trial: false, meta: { bench: { ...b, at: Date.now() } } });
          done(j, sid, `${Math.round((Date.now() - t0) / 1000)} 秒 · 生成 ${Math.round(b.decode || 0)} tok/s · 读入 ${num(Math.round(b.prefill || 0))} tok/s`);
          n++;
        } catch (e) {
          await unloadIf(m.id, depId);
          try { if (registry.modelAt(m.id, depId)?.trial) registry.removeDeploy(m.id, depId); } catch {}
          throw e;
        }
        deps.candidates.invalidate(m.id);
        deps.refresh?.();
      }
      deps.publish?.();
      return { n };
    });
  }

  async function preparedFiles(eng, id, dep) {
    // 这份部署第一次加载时 Strata 写出来的「引擎视图」等：读 launch 的运行配置，凡是不在模型文件夹里的 gguf / 打包目录都算
    try {
      const st = await cli.status(eng.dir).catch(() => null);
      void st;
      const rec = registry.modelAt(id, dep);
      const prof = rec?.strata?.profile;
      const cfgFile = prof ? path.join(eng.dir, 'launch', prof.replace(/^launch-/, '') + '.json') : '';
      const conf = cfgFile ? cli.readRunConfig(cfgFile) : null;
      if (!conf) return [];
      const own = (rec.strata.files || []).map((f) => path.resolve(f.path).toLowerCase());
      const out = [];
      const args = conf.args || [];
      for (let i = 0; i < args.length - 1; i++) {
        if (!['--native', '--pack', '--expert-profile'].includes(args[i])) continue;
        const p = args[i + 1];
        if (!p || own.includes(path.resolve(p).toLowerCase()) || out.some((x) => x.path === p)) continue;
        let bytes = 0; try { const s = statSync(p); bytes = s.isDirectory() ? cli.dirBytes(p) : s.size; } catch {}
        out.push({ role: args[i] === '--pack' ? '专家打包' : args[i] === '--expert-profile' ? '专家表' : '引擎视图', path: p, bytes, prep: true });
      }
      return out;
    } catch { return []; }
  }

  // ── 装 / 更新 Basalt ──
  function installBasalt({ tag, hw } = {}) {
    const has = registry.engines().some((e) => e.kind === 'basalt');
    const steps = [
      ['dl', tag ? `下载 Basalt ${tag}（GitHub 发布页）` : '下载 Basalt 最新版（GitHub 发布页）'],
      ['extract', '解压引擎文件'],
      ['venv', '创建 Python 3.12+ 虚拟环境并装依赖'],
      ['smoke', '试运行与依赖检查'],
    ];
    const j = create({ kind: 'basalt-install', title: has ? `更新 Basalt${tag ? ' ' + tag : ''}` : `装 Basalt${tag ? ' ' + tag : ''}`, steps });
    return start(j, async () => {
      const dir = basaltBin.managedDir(deps.paths.root);
      const binRoot = deps.paths.bin;
      const net = deps.net?.() || {};
      const rec = await basaltBin.install({
        tag, dir, binRoot, net, hw, signal: j.ac.signal,
        onStep: (ev) => {
          if (!ev?.step) return;
          if (ev.done) done(j, ev.step, ev.note || '');
          else {
            const st = S(j, ev.step);
            if (st && st.state === 'todo') begin(j, ev.step, ev.note || '');
            else prog(j, ev.step, ev.pct ?? null, ev.note);
          }
        },
      });
      check(j);
      registry.upsertEngine(rec);
      deps.publish?.(); deps.refresh?.();
      return { version: rec.version, id: rec.id };
    });
  }

  // ── 从 Basalt 清单装（下载单文件 .basalt → 登记 → 试加载 → 测速 → 长文找暗号）──
  function installBasaltPack(familyK, buildK, { modelId: wantModel, launch: L } = {}) {
    const fam = (basaltBin.catalog().families || []).find((f) => f.k === familyK);
    const b = fam?.builds?.find((x) => x.k === buildK);
    if (!b) throw Object.assign(new Error('Basalt 清单里没有这一份'), { status: 404 });
    const eng = registry.engine(registry.basaltCurrent?.()) || registry.engines().find((e) => e.kind === 'basalt');
    if (!eng) throw Object.assign(new Error('先装 Basalt 引擎'), { status: 400 });
    const target = wantModel
      ? registry.model(wantModel)
      : registry.models().find((m) => Array.isArray(m.deploys) && (fam.arch || []).includes(String(m.meta?.arch || '').toLowerCase()) && !/heretic|orca|uncensored|abliterat/i.test(`${m.id} ${m.label}`));
    const launch = {
      ctx: Math.min(fam.ctxMax || 262_144, 262_144),
      kv: fam.kvDefault || 'int8',
      vision: b.vision ?? fam.vision !== false,
      drafter: 'auto',
      pleIo: fam.hasPle ? 'ram' : 'direct',
      maxRunning: 0,
      fitMaxTokens: true,
      extra: '',
      ...(L && typeof L === 'object' ? L : {}),
    };
    const steps = [
      ['dl', `下载 ${b.file}（${b.gb} GB）`],
      ['load', `试加载（${kL(launch.ctx)} 上下文）`],
      ['bench', '测速'],
    ];
    if (launch.ctx >= 200_000) steps.push(['needle', '长文找暗号（读满约九成上下文）']);
    const title = target ? `用 Basalt ${eng.version || ''} 跑 ${target.label}`.replace(/\s+/g, ' ') : `装 ${fam.title} · ${b.title}`;
    const j = create({ kind: 'basalt-catalog', title, model: target?.id || null, steps });
    return start(j, async () => {
      const dirs = (await deps.modelDirs?.()) || [];
      const baseDir = dirs[0] || path.join(os.homedir(), 'LocalModels');
      const existing = findExistingPack(dirs, fam, b);
      const dest = existing || packDest(baseDir, fam, b);
      await downloadFile(j, 'dl', { hub: 'hf', repo: b.repo, path: b.file, dest, size: b.bytes, sha256: b.sha256 });
      check(j);
      let hdr = null;
      try { hdr = basaltBin.readBasaltHeader(dest); } catch {}
      const basaltMeta = {
        family: fam.k, build: b.k, repo: b.repo, file: b.file,
        hasVision: hdr ? hdr.hasVision : (b.vision ?? fam.vision !== false),
        hasDflash2: hdr ? hdr.hasDflash2 : !!fam.hasDflash2,
        hasMtp: hdr ? hdr.hasMtp : !!fam.hasMtp,
        hasPle: hdr ? hdr.hasPle : !!fam.hasPle,
        dense: !!(b.dense || fam.dense),
        ctxMax: fam.ctxMax || 262_144,
        kvChoices: fam.kvChoices || ['int8', 'fp16'],
      };
      const depSpec = {
        id: 'basalt', kind: 'basalt', engine: eng.id, build: b.title, trial: true, userTuned: true,
        files: { model: path.resolve(dest) }, basalt: basaltMeta, launch,
        meta: { quant: b.title, sizeBytes: size(dest) || b.bytes, source: { hub: 'huggingface', repo: b.repo, files: [{ path: b.file, size: b.bytes, sha256: b.sha256 }], official: true } },
      };
      let m = target;
      let createdNew = false;
      let depId = '';
      if (!m) {
        const base = slug(fam.k);
        const id = registry.find(base) ? `${base}-basalt` : base;
        m = registry.upsertModel({
          id, label: fam.title, agents: [],
          thinking: { template: fam.template || 'none' },
          sampling: fam.sampling || { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0 },
          meta: { arch: (fam.arch || [])[0] || fam.k, ctxTrain: fam.ctxMax || 262_144, source: { hub: 'huggingface', repo: b.repo } },
          deploys: [depSpec], active: 'basalt',
        });
        depId = m.dep || 'basalt';
        createdNew = true;
        j.model = m.id;
      } else {
        const d = registry.addDeploy(m.id, depSpec);
        depId = d.dep;
      }
      deps.refresh?.();
      try {
        await loadDep(j, 'load', m.id, depId, '加载权重并捕获 CUDA Graph');
        const bench = await measure(j, m.id, depId, launch);
        await unloadIf(m.id, depId);
        registry.patchDeploy(m.id, depId, { trial: false, meta: { bench } });
      } catch (e) {
        await unloadIf(m.id, depId);
        try {
          if (createdNew) registry.removeModel(m.id);
          else if (registry.modelAt(m.id, depId)?.trial) registry.removeDeploy(m.id, depId);
        } catch {}
        deps.refresh?.();
        throw e;
      }
      deps.publish?.(); deps.refresh?.();
      return { dep: depId, model: m.id };
    });
  }

  return {
    tryDeploy, installStrata, installCatalog, migrateAll, installBasalt, installBasaltPack,
    list: () => [...jobs.values()].map(view),
    get: (id) => (jobs.has(id) ? view(jobs.get(id)) : null),
    cancel(id) { const j = jobs.get(id); if (!j || j.state !== 'run') return false; j.ac.abort(); return true; },
    running: (kind) => [...jobs.values()].find((x) => x.state === 'run' && (!kind || x.kind === kind)) || null,
    dispose() { for (const j of jobs.values()) if (j.state === 'run') j.ac.abort(); for (const t of emitT.values()) clearTimeout(t); },
  };
}

const size = (p) => { try { return statSync(p).size; } catch { return 0; } };
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'model';
function oldFilesOf(d) {
  const out = [];
  const f = d.files?.model;
  if (!f) return out;
  const m = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(path.basename(f));
  if (m) for (let i = 1; i <= Number(m[3]); i++) { const p = path.join(path.dirname(f), `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`); out.push({ role: i === 1 ? '权重' : `权重 ${i}`, path: p, bytes: size(p), same: 'old:' + p.toLowerCase() }); }
  else out.push({ role: '权重', path: f, bytes: size(f), same: 'old:' + f.toLowerCase() });
  return out;
}

/** 建硬链接（同一块盘）；不在同一块盘就复制。目标已经是同一个文件就跳过。回省下的字节数。 */
export function linkOrCopy(from, to) {
  mkdirSync(path.dirname(to), { recursive: true });
  if (existsSync(to)) {
    try { const a = statSync(from, { bigint: true }); const b = statSync(to, { bigint: true }); if (a.ino === b.ino && a.dev === b.dev) return Number(a.size); } catch {}
    if (size(to) === size(from)) return 0;
    rmSync(to, { force: true });
  }
  try { linkSync(from, to); return size(to); } catch { copyFileSync(from, to); return 0; }
}
