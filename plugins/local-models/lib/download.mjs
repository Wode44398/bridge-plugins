// 下载：断点续传（Range）、先写 .part 再改名、完成后核大小与 sha256、状态落 downloads.json、插件重启后接着下、
// 能取消、同一时间只下一个任务（任务里的文件也一个一个下）。
//
// 任务（downloads.json 的 items[]）：
//   { id, hub:'ms'|'hf', repo, quant?, label?, modelId?, dir, files:[{ path（仓库里的路径）, dest（本机绝对路径）, size, sha256, role, done, bytes }],
//     state:'queued'|'running'|'verifying'|'done'|'error'|'canceled', bytes, total, pct, bps, error?, createdAt, startedAt?, doneAt?, extra? }
// 线路：按体检测速的 netPlan 选直连 / 代理（sources.routeFor），首选线路断了换另一条；网络错最多重试 6 次（2、4、8…30 秒）。
// 校验：sha256 在下载时边写边算（续传时先把已有的 .part 读一遍补上），大小或 sha256 对不上删掉重下一次，再不对就报错。
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { stat, rename, rm, mkdir } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { request, fileUrl, routeFor, effectiveHub, hubKey } from './sources.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { diskFree } from './hw.mjs';

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); reject(Object.assign(new Error('已取消'), { name: 'AbortError' })); }, { once: true });
});

async function hashFile(file, hash, signal) {
  await new Promise((resolve, reject) => {
    const s = createReadStream(file, { highWaterMark: 4 << 20 });
    signal?.addEventListener?.('abort', () => s.destroy(Object.assign(new Error('已取消'), { name: 'AbortError' })), { once: true });
    s.on('data', (c) => hash.update(c)); s.on('end', resolve); s.on('error', reject);
  });
}

/** 防止仓库里的路径跳出目标目录（../ 之类） */
export function safeDest(dir, repoPath) {
  const dest = path.resolve(dir, ...String(repoPath).split('/').filter((x) => x && x !== '.' && x !== '..'));
  if (!dest.startsWith(path.resolve(dir))) throw new Error('文件路径不合法');
  return dest;
}

/**
 * createDownloads({ file, net, onProgress, onDone, onError, onChange, retries })
 *   file：downloads.json 路径；net()：{ proxy, netPlan, token } 现取（代理会变）。
 * 返回 { queue, start, cancel, list, get, remove, annotate, retry, stop }。
 */
export function createDownloads({ file, net = () => ({}), onProgress, onDone, onError, onChange, retries = 6, retryBaseMs = 2000 } = {}) {
  const loaded = readJson(file, null);
  let items = Array.isArray(loaded?.items) ? loaded.items : [];
  // 上次没下完的（插件 / bridge 重启）：回到排队，接着下
  for (const it of items) if (['running', 'verifying'].includes(it.state)) { it.state = 'queued'; it.bps = 0; }
  let active = null; // { id, ac }
  let stopped = false;
  let saveTimer = null;

  const save = () => { clearTimeout(saveTimer); saveTimer = null; try { writeJsonAtomic(file, { v: 1, items }); } catch { /* 落盘失败下次再写 */ } };
  const saveSoon = () => { if (!saveTimer) saveTimer = setTimeout(save, 2000); saveTimer.unref?.(); };
  const changed = (it) => { save(); try { onChange?.(view(it)); } catch { /* 回调出错不影响下载 */ } };
  const view = (it) => structuredClone(it);
  const find = (id) => items.find((x) => x.id === id);

  function queue(job) {
    if (!job?.repo || !Array.isArray(job.files) || !job.files.length || !job.dir) throw new Error('下载任务缺仓库、文件或存放目录');
    const same = items.find((x) => x.repo === job.repo && ['queued', 'running', 'verifying'].includes(x.state) && x.files.map((f) => f.path).join('|') === job.files.map((f) => f.path).join('|'));
    if (same) return same.id;
    const id = job.id || `dl-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const files = job.files.map((f) => ({ path: f.path, dest: f.dest || safeDest(job.dir, f.path), size: Number(f.size) || 0, sha256: f.sha256 || null, role: f.role || 'model', done: false, bytes: 0 }));
    const it = { id, hub: hubKey(job.hub || 'ms'), repo: job.repo, quant: job.quant || null, label: job.label || null, modelId: job.modelId || null, dir: job.dir, files, state: 'queued', bytes: 0, total: files.reduce((s, f) => s + f.size, 0), pct: 0, bps: 0, createdAt: Date.now(), ...(job.extra ? { extra: job.extra } : {}) };
    items.push(it);
    changed(it);
    pump();
    return id;
  }

  function list() { return items.map(view); }
  function get(id) { const it = find(id); return it ? view(it) : null; }

  async function cancel(id, { deleteFiles = true } = {}) {
    const it = find(id);
    if (!it) return false;
    if (active?.id === id) active.ac.abort();
    if (['queued', 'running', 'verifying', 'error'].includes(it.state)) { it.state = 'canceled'; it.bps = 0; }
    if (deleteFiles) for (const f of it.files) { await rm(`${f.dest}.part`, { force: true }).catch(() => {}); if (!f.done) await rm(f.dest, { force: true }).catch(() => {}); }
    changed(it);
    pump();
    return true;
  }

  /** 给任务记几样附加信息（下完读到的 GGUF 头 detect 之类），落盘并通知 */
  function annotate(id, patch) { const it = find(id); if (!it || !patch || typeof patch !== 'object') return false; Object.assign(it, patch); changed(it); return true; }

  function remove(id) { const i = items.findIndex((x) => x.id === id); if (i < 0 || items[i].state === 'running') return false; items.splice(i, 1); save(); return true; }

  /** 出错的任务重新排队 */
  function retry(id) { const it = find(id); if (!it || it.state !== 'error') return false; it.state = 'queued'; delete it.error; changed(it); pump(); return true; }

  function start() { stopped = false; pump(); }
  function stop() { stopped = true; if (active) active.ac.abort(); save(); }

  function pump() {
    if (stopped || active) return;
    const next = items.find((x) => x.state === 'queued');
    if (!next) return;
    const ac = new AbortController();
    active = { id: next.id, ac };
    run(next, ac.signal).catch(() => {}).finally(() => { active = null; setImmediate(pump); });
  }

  async function run(it, signal) {
    it.state = 'running'; it.startedAt = it.startedAt || Date.now(); delete it.error;
    changed(it);
    try {
      // 空间够不够（剩下要下的 + 1 GB 余量）
      const left = it.files.filter((f) => !f.done).reduce((s, f) => s + Math.max(0, f.size - (f.bytes || 0)), 0);
      const free = await diskFree(it.dir);
      if (free && free.freeGB * 2 ** 30 < left + 2 ** 30) throw Object.assign(new Error(`磁盘空间不够：还要 ${(left / 2 ** 30).toFixed(1)} GB，${it.dir} 所在的盘只剩 ${free.freeGB} GB`), { fatal: true });
      for (const f of it.files) {
        if (f.done) continue;
        await fetchFile(it, f, signal);
      }
      it.state = 'done'; it.doneAt = Date.now(); it.pct = 100; it.bps = 0; it.bytes = it.total;
      changed(it);
      try { onDone?.(it.id, view(it)); } catch { /* 回调错误不影响 */ }
    } catch (e) {
      if (signal.aborted) { if (it.state === 'running' || it.state === 'verifying') { it.state = stopped ? 'queued' : 'canceled'; } it.bps = 0; changed(it); return; }
      it.state = 'error'; it.error = String(e?.message || e).slice(0, 300); it.bps = 0;
      changed(it);
      try { onError?.(it.id, e); } catch { /* 回调错误不影响 */ }
    }
  }

  function progress(it) {
    it.bytes = it.files.reduce((s, f) => s + (f.done ? f.size : f.bytes || 0), 0);
    it.pct = it.total ? Math.min(99.9, +(it.bytes / it.total * 100).toFixed(1)) : 0;
    saveSoon();
    try { onProgress?.(it.id, { pct: it.pct, bytes: it.bytes, total: it.total, bps: it.bps, file: it.files.find((f) => !f.done)?.path }); } catch { /* 回调错误不影响 */ }
  }

  async function fetchFile(it, f, signal) {
    await mkdir(path.dirname(f.dest), { recursive: true });
    // 目标已在且大小对（之前下完了 / 手动放进去的）：核一遍 sha256 就算完成
    if (existsSync(f.dest)) {
      const st = await stat(f.dest);
      if (st.size === f.size) {
        if (f.sha256) {
          it.state = 'verifying'; changed(it);
          const h = createHash('sha256'); await hashFile(f.dest, h, signal);
          it.state = 'running';
          if (h.digest('hex') === f.sha256.toLowerCase()) { f.done = true; f.bytes = f.size; progress(it); return; }
        } else { f.done = true; f.bytes = f.size; progress(it); return; }
      }
      // 不对：当作没下过（不删原文件以外的东西）
      await rm(f.dest, { force: true });
    }
    let redownloaded = false;
    for (;;) {
      const ok = await fetchToPart(it, f, signal);
      if (ok) { await rename(`${f.dest}.part`, f.dest); f.done = true; f.bytes = f.size; progress(it); return; }
      if (redownloaded) throw new Error(`「${path.basename(f.path)}」下完了但校验没通过（${f.lastBad}），重下一次还是不对。可能是源站文件刚更新，过一会儿再试`);
      redownloaded = true;
      await rm(`${f.dest}.part`, { force: true });
      f.bytes = 0;
    }
  }

  // 下到 .part；返回 true = 大小与 sha256 都对
  async function fetchToPart(it, f, signal) {
    const part = `${f.dest}.part`;
    let attempt = 0; let lastErr = null;
    const n = net() || {};
    const site = effectiveHub(it.hub, n.netPlan);
    const r = routeFor(site === 'ms' ? 'ms' : site === 'mirror' ? 'mirror' : 'hf', n);
    let proxy = r.proxy;
    const url = fileUrl(site, it.repo, f.path);
    while (attempt <= retries) {
      if (signal.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
      let have = 0;
      try { have = (await stat(part)).size; } catch { have = 0; }
      if (f.size && have > f.size) { await rm(part, { force: true }); have = 0; }
      const hash = createHash('sha256');
      try {
        if (have > 0 && f.sha256) await hashFile(part, hash, signal);
        if (f.size && have === f.size) return finishCheck(f, hash, have);
        const headers = have > 0 ? { range: `bytes=${have}-` } : {};
        if (n.token && site !== 'ms') headers.authorization = `Bearer ${n.token}`;
        const resp = await request(url, { proxy, headers, timeoutMs: 30000, signal });
        if (resp.status === 401 || resp.status === 403) { resp.res.resume(); throw Object.assign(new Error(site === 'ms' ? 'ModelScope 拒绝下载（仓库要申请权限？）' : '这个仓库要先在 Hugging Face 网页上同意条款，并在插件里填 HF 令牌'), { fatal: true }); }
        if (resp.status === 404) { resp.res.resume(); throw Object.assign(new Error(`源站上找不到「${f.path}」（作者删了或改了名）`), { fatal: true }); }
        if (resp.status === 416 && have > 0) { resp.res.resume(); await rm(part, { force: true }); continue; }
        if (resp.status >= 400) { resp.res.resume(); throw new Error(`HTTP ${resp.status}`); }
        let start = 0;
        if (resp.status === 206) start = have;
        else if (have > 0) { /* 不支持续传：从头来 */ await rm(part, { force: true }); hash.destroy?.(); return fetchToPartFresh(); }
        await pipeTo(resp.res, part, start, hash, it, f, signal);
        const size = (await stat(part)).size;
        return finishCheck(f, hash, size);
      } catch (e) {
        if (signal.aborted || e?.fatal) throw e;
        lastErr = e; attempt++;
        // 首选线路不通换另一条
        if (r.alt !== undefined && r.alt !== proxy && attempt === 2) proxy = r.alt;
        if (attempt > retries) break;
        it.bps = 0; progress(it);
        await sleep(Math.min(30000, retryBaseMs * 2 ** (attempt - 1)), signal);
      }
    }
    throw new Error(`下载「${path.basename(f.path)}」失败：${String(lastErr?.message || lastErr).slice(0, 160)}（已重试 ${retries} 次）`);

    async function fetchToPartFresh() { return fetchToPart(it, f, signal); }
  }

  function finishCheck(f, hash, size) {
    if (f.size && size !== f.size) { f.lastBad = `大小 ${size}，应为 ${f.size}`; return false; }
    if (f.sha256) {
      const got = hash.digest('hex');
      if (got !== f.sha256.toLowerCase()) { f.lastBad = `sha256 ${got.slice(0, 12)}…，应为 ${f.sha256.slice(0, 12)}…`; return false; }
    }
    return true;
  }

  function pipeTo(src, part, start, hash, it, f, signal) {
    return new Promise((resolve, reject) => {
      const out = createWriteStream(part, { flags: start > 0 ? 'a' : 'w' });
      let got = start; let winBytes = 0; let winStart = Date.now();
      const onAbort = () => { src.destroy(); out.destroy(); reject(Object.assign(new Error('已取消'), { name: 'AbortError' })); };
      signal.addEventListener('abort', onAbort, { once: true });
      // 30 秒没收到数据算断线
      let idle = setTimeout(() => src.destroy(new Error('30 秒没收到数据')), 30000);
      src.on('data', (c) => {
        clearTimeout(idle); idle = setTimeout(() => src.destroy(new Error('30 秒没收到数据')), 30000);
        hash.update(c); got += c.length; winBytes += c.length;
        if (!out.write(c)) { src.pause(); out.once('drain', () => src.resume()); }
        const now = Date.now();
        if (now - winStart >= 1000) { it.bps = Math.round(winBytes / ((now - winStart) / 1000)); winBytes = 0; winStart = now; f.bytes = got; progress(it); }
      });
      src.on('error', (e) => { clearTimeout(idle); signal.removeEventListener('abort', onAbort); out.end(() => reject(e)); });
      src.on('end', () => { clearTimeout(idle); signal.removeEventListener('abort', onAbort); f.bytes = got; out.end(() => resolve()); });
      out.on('error', (e) => { clearTimeout(idle); src.destroy(); reject(e); });
    });
  }

  return { queue, start, stop, cancel, retry, remove, annotate, list, get };
}
