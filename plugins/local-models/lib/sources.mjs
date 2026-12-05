// 模型来源：ModelScope（直连）、Hugging Face（多半要代理）、hf-mirror（直连的 HF 镜像）。
// 负责：搜仓库、列文件（大小 + sha256）、仓库信息、按量化分组、测速；另带一个自己的 HTTP 客户端——
// 全局 fetch 会走 bridge 的出站代理，而 GitHub / ModelScope 走代理会慢几百倍，所以「直连 / 走代理」要自己挑。
//
// 关于 hf-mirror 的「吊销检查」：记忆里 curl（Windows schannel）直连 hf-mirror 报 CRYPT_E_REVOCATION_OFFLINE，
// 要加 --ssl-no-revoke。Node 用 OpenSSL、本来就不查吊销，所以这里不需要特殊处理；只在说明里提一句。
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import path from 'node:path';
import { quantFromName, readGgufBuffer, describeGguf } from './gguf.mjs';

export const UA = 'bridge-local-models/1.0';

// ── HTTP 客户端 ──────────────────────────────────────────────────────────────
// 自己建 Agent：不吃 NODE_USE_ENV_PROXY 之类的全局代理设置，直连就是直连。
const directAgents = { 'http:': new http.Agent({ keepAlive: true, maxSockets: 8 }), 'https:': new https.Agent({ keepAlive: true, maxSockets: 8 }) };

function parseProxy(proxy) {
  if (!proxy) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`);
    if (!/^https?:$/.test(u.protocol)) return { unsupported: u.protocol };
    return { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), auth: u.username ? `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` : null };
  } catch { return null; }
}

// 经 HTTP 代理打 CONNECT 隧道，返回已握手的 TLS 套接字（https）或裸套接字（http）
function tunnel(px, target, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${target.hostname}:${target.port}` };
    if (px.auth) headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(px.auth).toString('base64');
    const req = http.request({ host: px.host, port: px.port, method: 'CONNECT', path: `${target.hostname}:${target.port}`, headers, timeout: timeoutMs, signal });
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); reject(new Error(`代理拒绝连接（${res.statusCode}）`)); return; }
      if (!target.tls) { resolve(socket); return; }
      const s = tls.connect({ socket, servername: target.hostname }, () => resolve(s));
      s.once('error', reject);
    });
    req.once('timeout', () => req.destroy(new Error('连代理超时')));
    req.once('error', reject);
    req.end();
  });
}

/**
 * 发一个请求，跟随重定向（保留 Range 等头），返回响应流。
 * opts：{ method, headers, proxy:''|url, timeoutMs（等响应头）, signal, body, maxRedirects }
 * 返回：{ status, headers, url, res }（res 是 IncomingMessage，调用方负责读完或 destroy）
 */
export async function request(url, opts = {}) {
  const { method = 'GET', headers = {}, proxy = '', timeoutMs = 20000, signal, body, maxRedirects = 6 } = opts;
  let cur = new URL(url);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const isTls = cur.protocol === 'https:';
    const port = Number(cur.port) || (isTls ? 443 : 80);
    const px = parseProxy(proxy);
    if (px?.unsupported) throw new Error(`不支持的代理类型 ${px.unsupported}（只支持 http 代理）`);
    let createConnection; let sock = null;
    if (px) {
      sock = await tunnel(px, { hostname: cur.hostname, port, tls: isTls }, { timeoutMs, signal });
      createConnection = () => sock;
    }
    const lib = isTls ? https : http;
    const res = await new Promise((resolve, reject) => {
      const req = lib.request(cur, {
        method, signal,
        headers: { 'user-agent': UA, accept: '*/*', ...headers },
        ...(createConnection ? { createConnection, agent: false } : { agent: directAgents[cur.protocol] }),
      });
      const timer = setTimeout(() => req.destroy(new Error(`等待响应超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
      req.once('response', (r) => { clearTimeout(timer); resolve(r); });
      req.once('error', (e) => { clearTimeout(timer); sock?.destroy(); reject(e); });
      if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
      req.end();
    });
    // 隧道套接字不进连接池：响应结束就关掉，免得进程退不出去
    if (sock) { const s0 = sock; res.once('close', () => s0.destroy()); res.once('end', () => s0.destroy()); }
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume();
      const next = new URL(res.headers.location, cur);
      // 跨站跳转（HF → xet CDN）不带鉴权头
      if (next.host !== cur.host) { delete headers.authorization; delete headers.Authorization; }
      cur = next;
      continue;
    }
    return { status: res.statusCode, headers: res.headers, url: cur.toString(), res };
  }
  throw new Error('重定向次数太多');
}

async function readAll(res, limit = 64 << 20) {
  const chunks = []; let n = 0;
  for await (const c of res) { n += c.length; if (n > limit) { res.destroy(); throw new Error('响应太大'); } chunks.push(c); }
  return Buffer.concat(chunks);
}

export async function getText(url, opts = {}) {
  const r = await request(url, opts);
  const buf = await readAll(r.res);
  if (r.status < 200 || r.status >= 300) {
    const err = new Error(`HTTP ${r.status}：${buf.toString('utf8').slice(0, 200)}`); err.status = r.status; throw err;
  }
  return buf.toString('utf8');
}

export async function getJson(url, opts = {}) {
  return JSON.parse(await getText(url, { ...opts, headers: { accept: 'application/json', ...(opts.headers || {}) } }));
}

// ── 线路：每个站点直连还是走代理 ────────────────────────────────────────────
// netPlan 来自体检测速（hw.doctor 写进 store 的 'netPlan'）：{ github:{ via:'direct'|'proxy' }, ms:{…}, hf:{ via, mirror:boolean } }
// 没测过时的默认：GitHub、ModelScope、hf-mirror 直连；huggingface.co 有代理走代理，没代理就改走 hf-mirror。
export function routeFor(site, { proxy = '', netPlan = null } = {}) {
  const p = netPlan?.[site];
  if (p?.via === 'proxy' && proxy) return { proxy, alt: '' };
  if (p?.via === 'direct') return { proxy: '', alt: proxy };
  if (site === 'hf') return proxy ? { proxy, alt: '' } : { proxy: '', alt: '' };
  return { proxy: '', alt: proxy };
}

// 先走首选线路，连不上（网络错误 / 超时）再试另一条
export async function withRoute(site, net, fn) {
  const r = routeFor(site, net);
  try { return await fn(r.proxy); } catch (e) {
    if (e?.status || r.alt === undefined || r.alt === r.proxy || e?.name === 'AbortError') throw e;
    return fn(r.alt);
  }
}

// ── 两个站点 ─────────────────────────────────────────────────────────────────
export const HUBS = {
  ms: { id: 'ms', name: 'ModelScope', site: 'ms', base: 'https://www.modelscope.cn' },
  hf: { id: 'hf', name: 'Hugging Face', site: 'hf', base: 'https://huggingface.co' },
  mirror: { id: 'mirror', name: 'hf-mirror', site: 'mirror', base: 'https://hf-mirror.com' },
};
export function hubKey(h) { return h === 'modelscope' ? 'ms' : h === 'huggingface' ? 'hf' : h; }

const enc = (p) => p.split('/').map(encodeURIComponent).join('/');

export function fileUrl(hub, repo, file, rev) {
  const h = hubKey(hub);
  if (h === 'ms') return `${HUBS.ms.base}/models/${repo}/resolve/${rev || 'master'}/${enc(file)}`;
  return `${(h === 'mirror' ? HUBS.mirror : HUBS.hf).base}/${repo}/resolve/${rev || 'main'}/${enc(file)}`;
}

export function repoPage(hub, repo) {
  return hubKey(hub) === 'ms' ? `${HUBS.ms.base}/models/${repo}` : `${HUBS.hf.base}/${repo}`;
}

function authHeaders(hub, token) { return hubKey(hub) !== 'ms' && token ? { authorization: `Bearer ${token}` } : {}; }

/** 列仓库里的文件（只列文件，不列目录）：[{ path, size, sha256, updatedAt? }]（updatedAt：ModelScope 给的最后提交时间） */
export async function listFiles(hub, repo, net = {}) {
  const h = hubKey(hub);
  if (h === 'ms') {
    const j = await withRoute('ms', net, (proxy) => getJson(`${HUBS.ms.base}/api/v1/models/${repo}/repo/files?Revision=master&Recursive=true`, { proxy, signal: net.signal }));
    if (!j?.Success && j?.Code !== 200) { const e = new Error(j?.Message || 'ModelScope 上找不到这个仓库'); e.status = 404; throw e; }
    return (j.Data?.Files || []).filter((f) => f.Type === 'blob').map((f) => ({ path: f.Path, size: f.Size, sha256: f.Sha256 || null, ...(f.CommittedDate ? { updatedAt: new Date(f.CommittedDate * 1000).toISOString() } : {}) }));
  }
  const site = h === 'mirror' ? 'mirror' : 'hf';
  const base = h === 'mirror' ? HUBS.mirror.base : HUBS.hf.base;
  const j = await withRoute(site, net, (proxy) => getJson(`${base}/api/models/${repo}/tree/main?recursive=1`, { proxy, signal: net.signal, headers: authHeaders(h, net.token) }));
  if (!Array.isArray(j)) throw new Error('Hugging Face 返回的文件列表格式不对');
  return j.filter((f) => f.type === 'file').map((f) => ({ path: f.path, size: f.lfs?.size ?? f.size, sha256: f.lfs?.oid || null, ...(f.lastCommit?.date ? { updatedAt: f.lastCommit.date } : {}) }));
}

/** 仓库信息：{ repo, createdAt, updatedAt, license, gated, downloads, baseModel } */
export async function repoInfo(hub, repo, net = {}) {
  const h = hubKey(hub);
  if (h === 'ms') {
    const j = await withRoute('ms', net, (proxy) => getJson(`${HUBS.ms.base}/api/v1/models/${repo}`, { proxy, signal: net.signal }));
    const d = j?.Data; if (!d) { const e = new Error('ModelScope 上找不到这个仓库'); e.status = 404; throw e; }
    return {
      repo, createdAt: d.CreatedTime ? new Date(d.CreatedTime * 1000).toISOString() : null,
      updatedAt: d.LastUpdatedTime ? new Date(d.LastUpdatedTime * 1000).toISOString() : null,
      // ApprovalMode=1 的仓库（通义官方 GGUF 都是）匿名照样能下，只有 IsAccessible=0 才真下不了
      license: d.License || null, gated: d.IsAccessible === 0, downloads: d.Downloads ?? null,
      baseModel: Array.isArray(d.BaseModel) ? d.BaseModel[0] || null : null, arch: d.ModelInfos?.gguf?.architecture || null,
    };
  }
  const base = h === 'mirror' ? HUBS.mirror.base : HUBS.hf.base;
  const j = await withRoute(h === 'mirror' ? 'mirror' : 'hf', net, (proxy) => getJson(`${base}/api/models/${repo}`, { proxy, signal: net.signal, headers: authHeaders(h, net.token) }));
  return {
    repo, createdAt: j.createdAt || null, updatedAt: j.lastModified || null,
    license: j.cardData?.license || null, gated: !!j.gated, downloads: j.downloads ?? null,
    baseModel: Array.isArray(j.cardData?.base_model) ? j.cardData.base_model[0] : j.cardData?.base_model || null,
    arch: j.gguf?.architecture || null,
  };
}

// 「官方量化」：仓库作者就是模型作者（Qwen/Qwen3-8B-GGUF 这种）。社区量化（unsloth、bartowski……）标 false。
const OFFICIAL_ORGS = ['Qwen', 'google', 'meta-llama', 'mistralai', 'deepseek-ai', 'openai', 'microsoft', 'nvidia', 'ibm-granite', 'zai-org', 'moonshotai', 'MiniMaxAI', 'XiaomiMiMo', 'tencent', 'baidu', 'internlm', 'OpenGVLab', 'LiquidAI', 'HuggingFaceTB', 'allenai', 'stepfun-ai'];
export function isOfficialRepo(repo, baseModel) {
  const org = String(repo).split('/')[0];
  if (baseModel) return org.toLowerCase() === String(baseModel).split('/')[0].toLowerCase();
  return OFFICIAL_ORGS.some((o) => o.toLowerCase() === org.toLowerCase());
}

/**
 * 搜 GGUF 仓库：[{ repo, downloads, updatedAt, createdAt, gated, official, note }]
 * ModelScope：openapi/v1/models?search=（12-04 实测可用，返回 id / downloads / created_at / last_modified / gated）。
 * Hugging Face：/api/models?search=&filter=gguf。
 */
export async function search(hub, q, net = {}) {
  const h = hubKey(hub); const query = String(q || '').trim();
  if (!query) return [];
  const words = /gguf/i.test(query) ? query : `${query} GGUF`;
  if (h === 'ms') {
    const j = await withRoute('ms', net, (proxy) => getJson(`${HUBS.ms.base}/openapi/v1/models?search=${encodeURIComponent(words)}&page_size=30`, { proxy, signal: net.signal }));
    return (j?.data?.models || []).filter((m) => /gguf/i.test(m.id) || (m.tags || []).some((t) => /gguf/i.test(t))).map((m) => ({
      repo: m.id, downloads: m.downloads ?? null, createdAt: m.created_at || null, updatedAt: m.last_modified || null,
      gated: !!m.gated, official: isOfficialRepo(m.id), license: m.license || null, gb: m.file_size ? +(m.file_size / 1e9).toFixed(1) : null,
    }));
  }
  const base = h === 'mirror' ? HUBS.mirror.base : HUBS.hf.base;
  const j = await withRoute(h === 'mirror' ? 'mirror' : 'hf', net, (proxy) => getJson(`${base}/api/models?search=${encodeURIComponent(query.replace(/\s*gguf\s*/i, ' ').trim())}&filter=gguf&limit=30&sort=downloads`, { proxy, signal: net.signal }));
  return (Array.isArray(j) ? j : []).map((m) => ({
    repo: m.id, downloads: m.downloads ?? null, createdAt: m.createdAt || null, updatedAt: m.lastModified || null,
    gated: !!m.gated, official: isOfficialRepo(m.id), license: null, gb: null,
  }));
}

// ── 远程读 GGUF 头（不下整个文件）──────────────────────────────────────────
/**
 * 用 Range 取文件开头 16 MB（不够再取 48 MB）读 GGUF 头：给「放不放得下」估算、推荐清单核对用。
 * 返回 readGguf 同样的形状（chatTemplate 也在里面）。分片模型给第一片的路径，totalSize 给各片之和。
 */
export async function remoteGguf(hub, repo, file, net = {}, { totalSize } = {}) {
  const h = effectiveHub(hub, net.netPlan);
  const site = h === 'ms' ? 'ms' : h === 'mirror' ? 'mirror' : 'hf';
  let lastErr;
  for (const n of [16 << 20, 48 << 20]) {
    try {
      const buf = await withRoute(site, net, async (proxy) => {
        const r = await request(fileUrl(h, repo, file), { proxy, headers: { range: `bytes=0-${n - 1}`, ...authHeaders(h, net.token) }, timeoutMs: 20000, signal: net.signal });
        if (r.status !== 206 && r.status !== 200) { r.res.resume(); throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status }); }
        const chunks = []; let got = 0;
        for await (const c of r.res) { chunks.push(c); got += c.length; if (got >= n) { r.res.destroy(); break; } }
        return Buffer.concat(chunks).subarray(0, n);
      });
      // 张量表也读（读到哪算哪）：认 MTP 层是不是在主文件里、n-gram 表在哪个分片
      const raw = await readGgufBuffer(buf, { totalSize, tensors: true });
      return describeGguf(raw, { file, sizeBytes: totalSize ?? null });
    } catch (e) { lastErr = e; if (e?.status) break; }
  }
  throw lastErr;
}

// ── 把文件列表整理成「量化 + 配件」────────────────────────────────────────────
const SPLIT_RE = /-(\d{5})-of-(\d{5})\.gguf$/i;

export function accRole(p) {
  const b = path.posix.basename(p).toLowerCase();
  if (/mmproj/.test(b)) return 'mmproj';
  if (/(^|\/)mtp\//i.test(p) || /(^|[-_.])mtp([-_.]|$)/.test(b)) return 'mtp';
  if (/dflash|eagle|(^|[-_.])draft([-_.]|$)/.test(b)) return 'draft';
  return null;
}

/**
 * 输入 listFiles 的结果，输出 { quants:[{ q, files:[path], bytes, gb, sha256:[...] }], acc:[{ k, role, path, bytes, gb, sha256 }] }
 * 分片的量化合成一项（files 按分片顺序）。imatrix、BF16 原样大文件也列进 quants，页面自己决定显示不显示。
 */
export function groupFiles(files) {
  const quants = new Map(); const acc = [];
  for (const f of files) {
    if (!/\.gguf$/i.test(f.path)) continue;
    if (/imatrix/i.test(f.path)) continue;
    const role = accRole(f.path);
    if (role) {
      const q = quantFromName(f.path) || '';
      acc.push({ k: `${role}:${q || path.posix.basename(f.path)}`, role, q, path: f.path, bytes: f.size, gb: +(f.size / 1e9).toFixed(2), sha256: f.sha256 });
      continue;
    }
    const q = quantFromName(f.path) || path.posix.basename(f.path, '.gguf');
    const g = quants.get(q) || { q, files: [], bytes: 0, sha256: [] };
    g.files.push(f.path); g.bytes += f.size || 0; g.sha256.push(f.sha256 || null);
    quants.set(q, g);
  }
  const out = [...quants.values()].map((g) => {
    const order = g.files.map((p, i) => ({ p, s: g.sha256[i], n: Number(p.match(SPLIT_RE)?.[1] || 0) })).sort((a, b) => a.n - b.n);
    return { ...g, files: order.map((o) => o.p), sha256: order.map((o) => o.s), gb: +(g.bytes / 1e9).toFixed(2) };
  }).sort((a, b) => a.bytes - b.bytes);
  return { quants: out, acc };
}

// ── 测速 ─────────────────────────────────────────────────────────────────────
// 下一个已知大文件的前若干 MB（Range），按「首字节之后」的速率算。fail 时返回 { ok:false, note }。
export async function speedTest(url, { proxy = '', bytes = 16 << 20, windowMs = 4000, timeoutMs = 12000, signal } = {}) {
  const t0 = Date.now();
  const ac = new AbortController();
  const onAbort = () => ac.abort(); signal?.addEventListener?.('abort', onAbort);
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await request(url, { proxy, headers: { range: `bytes=0-${bytes - 1}` }, timeoutMs, signal: ac.signal });
    if (r.status >= 400) { r.res.resume(); return { ok: false, note: `HTTP ${r.status}`, ms: Date.now() - t0 }; }
    const t1 = Date.now(); let n = 0;
    // 读满 bytes 或首字节后 windowMs 就停（小样本会被 TLS 握手、慢启动拖低，按时间窗口量更稳）
    try { for await (const c of r.res) { n += c.length; if (n >= bytes || Date.now() - t1 >= windowMs) { r.res.destroy(); break; } } } catch { /* 超时中断：按已收到的算 */ }
    const sec = Math.max((Date.now() - t1) / 1000, 0.05);
    return { ok: n > 0, bytes: n, mbps: +(n / sec / 1048576).toFixed(2), ttfbMs: t1 - t0, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, note: e?.name === 'AbortError' ? '超时' : String(e?.message || e).slice(0, 120), ms: Date.now() - t0 };
  } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); }
}

// 测速用的固定文件（都是公开、不受限、几百 MB 以上的文件，只读前 4 MB）
export const SPEED_TARGETS = {
  github: 'https://github.com/ggml-org/llama.cpp/releases/download/b12774/llama-b12774-bin-win-cpu-x64.zip',
  ms: 'https://www.modelscope.cn/models/unsloth/Qwen3.5-2B-GGUF/resolve/master/Qwen3.5-2B-BF16.gguf',
  hf: 'https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/main/Qwen3.5-2B-BF16.gguf',
  mirror: 'https://hf-mirror.com/unsloth/Qwen3.5-2B-GGUF/resolve/main/Qwen3.5-2B-BF16.gguf',
};

/**
 * 每个站点直连、走代理各试一次（没代理就只试直连），返回 { results:{ site:{ direct, proxy } }, plan }。
 * plan：每个站点挑更快的那条（都不通就 null）。
 */
export async function measureNet({ proxy = '', signal, sites = Object.keys(SPEED_TARGETS), bytes, timeoutMs } = {}) {
  const results = {}; const plan = {};
  await Promise.all(sites.map(async (site) => {
    const url = SPEED_TARGETS[site];
    const direct = await speedTest(url, { proxy: '', signal, bytes, timeoutMs });
    const viaProxy = proxy ? await speedTest(url, { proxy, signal, bytes, timeoutMs }) : null;
    results[site] = { direct, proxy: viaProxy };
    const d = direct.ok ? direct.mbps : -1; const p = viaProxy?.ok ? viaProxy.mbps : -1;
    plan[site] = d < 0 && p < 0 ? null : { via: p > d ? 'proxy' : 'direct', mbps: Math.max(d, p) };
  }));
  // huggingface.co 不通但 hf-mirror 通：HF 的下载改走镜像
  if (plan.hf == null && plan.mirror) plan.hf = { via: plan.mirror.via, mbps: plan.mirror.mbps, mirror: true };
  else if (plan.hf && plan.mirror && plan.mirror.mbps > plan.hf.mbps * 2) plan.hf = { ...plan.mirror, mirror: true };
  return { results, plan, at: new Date().toISOString() };
}

// 下载时 HF 实际用哪个站：plan 说改走镜像就用 mirror
export function effectiveHub(hub, netPlan) {
  const h = hubKey(hub);
  if (h === 'hf' && netPlan?.hf?.mirror) return 'mirror';
  return h;
}
