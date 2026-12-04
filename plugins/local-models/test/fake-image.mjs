#!/usr/bin/env node
// 假图像服务：长得像 Studio 的 server.py（Qwen Image 2.1），测试与联调用，不碰显卡。
//
//   node fake-image.mjs [--port 8190] [--home <目录>] [--load-ms 500] [--step-ms 20] [--fail-load] [--pad-kb 0] [--life-min 10] [--listen-delay-ms 0]
//   --listen-delay-ms：起来后过这么久才开始听端口（模拟 /health 还没应答的那段）
//   端口 / 目录缺省读环境变量 BRIDGE_LOCAL_IMAGE_PORT / BRIDGE_LOCAL_IMAGE_HOME（同 server.py；插件起它时就是这么给的）。
//   另认环境变量 LM_FAKE_IMAGE_LOAD_MS / LM_FAKE_IMAGE_STEP_MS / LM_FAKE_IMAGE_PAD_KB（联调实例里插件起它时只能经环境变量调）。
//
// - 读 <home>/runtime.key（没有就退出，同 server.py）、<home>/settings.json；所有接口要 Authorization: Bearer <key>，不对 401。
// - GET /health：{ service:'bridge-qwen-image', state:'starting'|'ready'|'busy'|'error', pid, settings, step, steps, phase, batchIndex, count, gpu, error, startedAt }；
//   起来后 load-ms 内 starting，之后 ready（--fail-load：到点变 error）。
// - POST /generate：要 Content-Length（没有回 500「Invalid request size」，同 server.py）；不是 ready 或正忙 → 409；
//   按 steps × step-ms 推进 step（phase encoding → sampling → decoding → saving），回 { images:[{ image(base64 png), seed, width, height, steps, seconds, peakVramMb, hasAlpha }] }；
//   --pad-kb：每张 PNG 后面补这么多 KB（模拟几 MB 的大图回包）。
// - GET /debug/last：上一次 /generate 的请求体统计 { bytes, firstByteAt, lastByteAt, width, height, steps, count, images }（测流式转发用）。
// - POST /shutdown：busy 回 409；否则回 200 然后退出。
// - 活满 life-min 分钟自杀（防孤儿）。

import http from 'node:http';
import path from 'node:path';
import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const flag = (k) => argv.includes('--' + k);

const port = Number(opt('port', process.env.BRIDGE_LOCAL_IMAGE_PORT || '8190'));
const home = opt('home', process.env.BRIDGE_LOCAL_IMAGE_HOME || '');
const loadMs = Number(opt('load-ms', process.env.LM_FAKE_IMAGE_LOAD_MS || '500'));
const stepMs = Number(opt('step-ms', process.env.LM_FAKE_IMAGE_STEP_MS || '20'));
const padKb = Number(opt('pad-kb', process.env.LM_FAKE_IMAGE_PAD_KB || '0'));
const failLoad = flag('fail-load');
const lifeMin = Number(opt('life-min', '10'));
const listenDelayMs = Number(opt('listen-delay-ms', '0'));

let TOKEN;
let SETTINGS = {};
try { TOKEN = readFileSync(path.join(home, 'runtime.key'), 'utf8').trim(); } catch { console.error('没有 runtime.key'); process.exit(2); }
try { SETTINGS = JSON.parse(readFileSync(path.join(home, 'settings.json'), 'utf8')); } catch {}

// 1×1 透明 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = { service: 'bridge-qwen-image', state: 'starting', pid: process.pid, settings: SETTINGS, step: 0, steps: 0, phase: 'idle', batchIndex: 0, count: 0, gpu: 'Fake GPU', error: '', startedAt: Date.now() / 1000 };
let last = null;
let busy = false;

setTimeout(() => {
  if (failLoad) state.state = 'error', state.error = 'CUDA is unavailable in the local image environment';
  else state.state = 'ready', state.phase = 'idle';
}, loadMs);

function reply(res, code, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': body.length });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== 'Bearer ' + TOKEN) return reply(res, 401, { error: 'unauthorized' });
  if (req.method === 'GET' && req.url === '/health') return reply(res, 200, { ...state });
  if (req.method === 'GET' && req.url === '/debug/last') return reply(res, 200, last || {});
  if (req.method !== 'POST') return reply(res, 404, { error: 'not found' });
  if (req.url === '/shutdown') {
    if (state.state === 'busy') return reply(res, 409, { error: 'Image generation is still running' });
    reply(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 50);
    return;
  }
  if (req.url !== '/generate') return reply(res, 404, { error: 'not found' });
  if (state.state !== 'ready' || busy) { req.resume(); return reply(res, 409, { error: 'Image model is not ready or is busy' }); }
  busy = true;
  Object.assign(state, { state: 'busy', phase: 'encoding', step: 0, steps: 0 });
  try {
    const length = Number(req.headers['content-length'] || 0);
    if (!(length > 0 && length <= 140_000_000)) { req.resume(); throw new Error('Invalid request size'); }
    const rec = { bytes: 0, firstByteAt: 0, lastByteAt: 0 };
    const chunks = [];
    await new Promise((resolve, reject) => {
      req.on('data', (c) => { if (!rec.firstByteAt) rec.firstByteAt = Date.now(); rec.bytes += c.length; rec.lastByteAt = Date.now(); chunks.push(c); });
      req.on('end', resolve); req.on('error', reject);
    });
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const width = Number(data.width), height = Number(data.height), steps = Number(data.steps || 40), count = Number(data.count || 1);
    last = { ...rec, width, height, steps, count, images: Array.isArray(data.images) ? data.images.length : 0, prompt: String(data.prompt || '').slice(0, 80) };
    if (!String(data.prompt || '').trim()) throw new Error('Invalid prompt or steps');
    const outputs = [];
    const t0 = Date.now();
    for (let b = 0; b < count; b++) {
      Object.assign(state, { batchIndex: b + 1, count, step: 0, steps, phase: 'encoding' });
      for (let s = 0; s < steps; s++) {
        await sleep(stepMs);
        state.step = s + 1;
        state.phase = s + 1 === steps ? 'decoding' : 'sampling';
      }
      state.phase = 'saving';
      const img = padKb > 0 ? Buffer.concat([PNG, Buffer.alloc(padKb * 1024)]) : PNG;
      outputs.push({ image: img.toString('base64'), seed: 1234 + b, width, height, steps, seconds: (Date.now() - t0) / 1000, peakVramMb: 1, hasAlpha: true });
    }
    reply(res, 200, { images: outputs });
  } catch (e) {
    reply(res, 500, { error: String(e?.message || e).slice(0, 500) });
  } finally {
    Object.assign(state, { state: 'ready', phase: 'idle' });
    busy = false;
  }
});
server.requestTimeout = 0;
setTimeout(() => server.listen(port, '127.0.0.1'), listenDelayMs);
process.on('SIGTERM', () => process.exit(0));
setTimeout(() => process.exit(0), lifeMin * 60_000).unref();
