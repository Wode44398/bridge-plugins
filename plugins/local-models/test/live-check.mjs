#!/usr/bin/env node
// 真实网络核对（手动跑，不进自动测试）：
//   node test/live-check.mjs recommend           核对 data/recommend.json：每一项在 ModelScope 与 Hugging Face 上都在、大小与 sha256 对得上
//   node test/live-check.mjs recommend --write   按下面的 SPEC 重新生成 data/recommend.json（只收两边都核实过的条目）
//   node test/live-check.mjs github              看 llama.cpp 最新发布的资产命名，以及本机会挑哪个包
//   node test/live-check.mjs net                 测速（直连 / 走代理）
//   node test/live-check.mjs template <gguf>     本机 GGUF 的聊天模板和官方仓库对照
//   node test/live-check.mjs download            真下一个小文件（< 50 MB）到临时目录，测续传与校验，完了删掉
// 代理：环境变量 LM_PROXY（缺省 HTTPS_PROXY），没有就只走直连。
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import * as S from '../lib/sources.mjs';
import * as L from '../lib/llamabin.mjs';
import { guessThinking, checkTemplate } from '../lib/template.mjs';
import { listGpus } from '../lib/vram.mjs';
import { createDownloads } from '../lib/download.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const RECO = path.join(here, '..', 'data', 'recommend.json');
const proxy = process.env.LM_PROXY ?? process.env.HTTPS_PROXY ?? '';
const net = { proxy };
const [cmd, ...rest] = process.argv.slice(2);

// ── 推荐清单的来源（改清单就改这里，再 --write）───────────────────────────────
const QWEN_SAMPLING = { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0 }; // Qwen3.5 / 3.6 / 3.8 思考模式（Unsloth 写进 3.8 GGUF 头的同一组）
const SPEC = [
  { id: 'qwen3.5-0.8b', label: 'Qwen3.5 0.8B', repo: 'unsloth/Qwen3.5-0.8B-GGUF', model: 'Qwen3.5-0.8B-Q8_0.gguf', launch: { ctx: 32768, kv: 'q8_0', vision: false, spec: 'off' }, maxOut: 16384, sampling: QWEN_SAMPLING, note: '最小最快，只适合简单问答、改写' },
  { id: 'qwen3.5-2b', label: 'Qwen3.5 2B', repo: 'unsloth/Qwen3.5-2B-GGUF', model: 'Qwen3.5-2B-UD-Q4_K_XL.gguf', mmproj: 'mmproj-F16.gguf', launch: { ctx: 32768, kv: 'q8_0', vision: true, spec: 'off' }, maxOut: 16384, sampling: QWEN_SAMPLING, note: '没有显卡也能跑，能看图；复杂任务力不从心' },
  { id: 'qwen3.5-4b', label: 'Qwen3.5 4B', repo: 'unsloth/Qwen3.5-4B-GGUF', model: 'Qwen3.5-4B-UD-Q4_K_XL.gguf', mmproj: 'mmproj-F16.gguf', launch: { ctx: 32768, kv: 'q8_0', vision: true, spec: 'off' }, maxOut: 16384, sampling: QWEN_SAMPLING, note: '小显卡上的均衡之选，能看图' },
  { id: 'qwen3-4b', label: 'Qwen3 4B（官方量化）', repo: 'Qwen/Qwen3-4B-GGUF', model: 'Qwen3-4B-Q4_K_M.gguf', launch: { ctx: 32768, kv: 'q8_0', vision: false, spec: 'off' }, maxOut: 16384, sampling: { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0 }, note: '通义官方出的量化，老一代但稳；不能看图' },
  { id: 'qwen3.5-9b-q4', label: 'Qwen3.5 9B', repo: 'unsloth/Qwen3.5-9B-GGUF', model: 'Qwen3.5-9B-UD-Q4_K_XL.gguf', mmproj: 'mmproj-F16.gguf', launch: { ctx: 65536, kv: 'q8_0', vision: true, spec: 'off' }, maxOut: 32768, sampling: QWEN_SAMPLING, note: '8 GB 显卡放得下的最强一档，能看图' },
  { id: 'qwen3.5-9b-q6', label: 'Qwen3.5 9B（6 位）', repo: 'unsloth/Qwen3.5-9B-GGUF', model: 'Qwen3.5-9B-Q6_K.gguf', mmproj: 'mmproj-F16.gguf', launch: { ctx: 65536, kv: 'q8_0', vision: true, spec: 'off' }, maxOut: 32768, sampling: QWEN_SAMPLING, note: '同一个 9B，量化更细' },
  { id: 'qwen3.5-9b-q8', label: 'Qwen3.5 9B（8 位）', repo: 'unsloth/Qwen3.5-9B-GGUF', model: 'Qwen3.5-9B-Q8_0.gguf', mmproj: 'mmproj-F16.gguf', launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'off' }, maxOut: 32768, sampling: QWEN_SAMPLING, note: '9B 几乎不掉精度的版本' },
  { id: 'gpt-oss-20b', label: 'gpt-oss 20B', repo: 'ggml-org/gpt-oss-20b-GGUF', model: 'gpt-oss-20b-MXFP4.gguf', launch: { ctx: 131072, kv: 'f16', vision: false, spec: 'off' }, maxOut: 32768, sampling: { temperature: 1, top_p: 1, top_k: null, min_p: null }, note: 'OpenAI 的开源权重（llama.cpp 团队原样转换，不掉精度）；不能看图，思考关不掉' },
  { id: 'qwen3.8-27b-iq3', label: 'Qwen3.8 27B（3 位）', repo: 'unsloth/Qwen3.8-27B-GGUF', model: 'Qwen3.8-27B-UD-IQ3_XXS.gguf', mmproj: 'mmproj-F16.gguf', launch: { ctx: 32768, kv: 'q8_0', vision: false, spec: 'off' }, maxOut: 32768, sampling: QWEN_SAMPLING, note: '把 27B 压进 16 GB 卡；比 4 位版弱一些' },
  { id: 'qwen3.8-27b', label: 'Qwen3.8 27B', repo: 'unsloth/Qwen3.8-27B-GGUF', model: 'Qwen3.8-27B-UD-Q4_K_XL.gguf', mmproj: 'mmproj-F16.gguf', draft: 'MTP/mtp-Qwen3.8-27B-Q4_0.gguf', launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp', specN: 3 }, maxOut: 32768, sampling: QWEN_SAMPLING, note: '24–32 GB 卡的主力：能看图、带投机解码，生成快一倍',
    tested: [{ hw: 'RTX 5090 32 GB · Windows 11', engine: 'llama.cpp b11435 CUDA', ctx: 131072, result: '生成 100–180 字/秒（MTP n=3），难题集 41–43/46', note: '测的是 2026-08 下载的文件（17,559,178,144 字节）；作者 11-12 重传（UD3.1）后的新文件没复测' }] },
  { id: 'qwen3.6-35b-a3b', label: 'Qwen3.6 35B-A3B', repo: 'unsloth/Qwen3.6-35B-A3B-GGUF', model: 'Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf', mmproj: 'mmproj-F16.gguf', launch: { ctx: 65536, kv: 'q8_0', vision: true, spec: 'off' }, maxOut: 32768, sampling: QWEN_SAMPLING, note: '混合专家，每个字只动 3B 参数，生成很快；要 24 GB 以上' },
  // Qwen4：两个分片，第二片是 11.5 GB 的 n-gram 表（运行时留在内存，不占显存）；MTP 层在第一片里。llama.cpp b12972 起才认 qwen4exp。
  // 选 UD-Q4_K_M 不选 UD-Q4_K_XL：KLD 0.0387 对 0.0375（top-1 一样），小 1 GB，32 GB 卡上桌面常驻占 4–7 GB 时余量更稳。
  { id: 'qwen4-35b-a3b', label: 'Qwen4 35B-A3B', repo: 'unsloth/Qwen4-35B-A3B-GGUF', model: 'UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf', shards: ['UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf'], mmproj: 'mmproj-F16.gguf',
    pleLastShard: true, minEngine: 'b12972', launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp', specN: 2 }, maxOut: 32768, sampling: QWEN_SAMPLING,
    note: '32 GB 卡上最快的强模型：混合专家每个字只动约 4B，能看图、MTP 投机解码；另要约 12 GB 内存放 n-gram 表',
    tested: [] },
];
const TIERS = {
  cpu: { default: 'qwen3.5-2b', more: ['qwen3.5-0.8b', 'qwen3.5-4b', 'qwen3-4b'] },
  '8g': { default: 'qwen3.5-9b-q4', more: ['qwen3.5-4b', 'qwen3-4b', 'qwen3.5-2b'] },
  '12g': { default: 'qwen3.5-9b-q6', more: ['qwen3.5-9b-q4', 'qwen3.5-4b'] },
  '16g': { default: 'qwen3.5-9b-q8', more: ['qwen3.8-27b-iq3', 'gpt-oss-20b', 'qwen3.5-9b-q6'] },
  '24g': { default: 'qwen3.8-27b', more: ['qwen3.8-27b-iq3', 'gpt-oss-20b', 'qwen3.5-9b-q8'] },
  '32g+': { default: 'qwen3.8-27b', more: ['qwen4-35b-a3b', 'qwen3.6-35b-a3b', 'gpt-oss-20b', 'qwen3.5-9b-q8'] },
  // Mac：统一内存里能给 GPU 的大约 2/3–3/4，按能用的量对到上面的档
  'mac-8': { same: 'cpu' }, 'mac-16': { same: '8g' }, 'mac-24': { same: '16g' }, 'mac-32': { same: '24g' }, 'mac-64': { same: '32g+' }, 'mac-128': { same: '32g+' },
};
// 最低引擎：本机实测跑通 Qwen3.8（qwen35 架构，含 MTP 头）的最老版本是 b10729；Qwen3.5 / 3.6、gpt-oss 支持得更早，统一按它写（保守）
const MIN_ENGINE = 'b10729';

async function buildEntry(sp) {
  const [msFiles, hfFiles, msInfo, hfInfo] = await Promise.all([
    S.listFiles('ms', sp.repo, net), S.listFiles('hf', sp.repo, net), S.repoInfo('ms', sp.repo, net).catch(() => null), S.repoInfo('hf', sp.repo, net),
  ]);
  const pick = (p) => {
    const a = msFiles.find((f) => f.path === p); const b = hfFiles.find((f) => f.path === p);
    if (!a || !b) throw new Error(`${sp.repo}/${p}：${!a ? 'ModelScope' : 'Hugging Face'} 上没有`);
    if (a.size !== b.size || a.sha256 !== b.sha256) throw new Error(`${sp.repo}/${p}：两边不一致（${a.size}/${a.sha256?.slice(0, 8)} vs ${b.size}/${b.sha256?.slice(0, 8)}）`);
    if (!a.sha256) throw new Error(`${sp.repo}/${p}：没有 sha256`);
    return { path: p, size: a.size, sha256: a.sha256 };
  };
  const files = { model: pick(sp.model) };
  if (sp.shards?.length) files.shards = sp.shards.map(pick);
  if (sp.mmproj) files.mmproj = pick(sp.mmproj);
  if (sp.draft) files.draft = pick(sp.draft);
  const total = files.model.size + (files.shards || []).reduce((s, f) => s + f.size, 0);
  const head = await S.remoteGguf('ms', sp.repo, sp.model, net, { totalSize: total });
  // n-gram 表在最后一片：读那一片的头确认，字节数按那一片的大小记
  let pleBytes = 0;
  if (sp.pleLastShard) {
    const last = files.shards.at(-1);
    const tail = await S.remoteGguf('ms', sp.repo, last.path, net);
    if (!(tail.pleBytes > 0)) throw new Error(`${sp.repo}/${last.path}：最后一片里没有 n-gram 表`);
    pleBytes = last.size;
  }
  // 主文件在 ModelScope 上的提交时间 = 现在这份文件是什么时候传的
  const msRaw = await S.getJson(`https://www.modelscope.cn/api/v1/models/${sp.repo}/repo/files?Revision=master&Recursive=true`, { proxy: '' });
  const committed = msRaw.Data.Files.find((f) => f.Path === sp.model)?.CommittedDate;
  const official = S.isOfficialRepo(sp.repo, hfInfo.baseModel);
  return {
    id: sp.id, label: sp.label, note: sp.note,
    repo: { ms: sp.repo, hf: sp.repo }, official, quantizedBy: head.quantizedBy || sp.repo.split('/')[0],
    baseRepo: hfInfo.baseModel || null,
    files,
    size: [files.model, ...(files.shards || []), files.mmproj, files.draft].filter(Boolean).reduce((s, f) => s + f.size, 0),
    publishedAt: committed ? new Date(committed * 1000).toISOString() : hfInfo.updatedAt,
    repoCreatedAt: hfInfo.createdAt,
    license: hfInfo.license || msInfo?.license || head.license || null,
    gated: !!hfInfo.gated,
    minEngine: sp.minEngine || MIN_ENGINE,
    meta: { arch: head.arch, params: head.params, quant: head.quant, ctxTrain: head.ctxTrain, layers: head.layers, kvLayers: head.kvLayers, kvHeads: head.kvHeads, headDim: head.headDim, valueDim: head.valueDim, embd: head.embd,
      ...(head.mtpBuiltin ? { mtpBuiltin: true } : {}), ...(pleBytes ? { pleBytes } : {}) },
    thinking: guessThinking(head.chatTemplate),
    sampling: sp.sampling,
    launch: { ...sp.launch, ctx: Math.min(sp.launch.ctx, head.ctxTrain || sp.launch.ctx) },
    maxOut: Math.min(sp.maxOut, Math.floor((head.ctxTrain || 1e9) / 2)),
    tested: sp.tested || [],
    verifiedAt: new Date().toISOString(),
  };
}

async function recommend(write) {
  // --only <id,…>：只重核这几项，别的条目原样留在清单里（不必把整张清单都重新核一遍）
  const oi = rest.indexOf('--only');
  const only = oi >= 0 ? new Set(String(rest[oi + 1] || '').split(',').filter(Boolean)) : null;
  if (write) {
    const prev = only ? JSON.parse(readFileSync(RECO, 'utf8')).models : [];
    const models = []; const skipped = [];
    for (const sp of SPEC) {
      if (only && !only.has(sp.id)) { const keep = prev.find((m) => m.id === sp.id); if (keep) models.push(keep); continue; }
      try { const e = await buildEntry(sp); models.push(e); console.log('收', e.id, e.files.model.path, (e.size / 1e9).toFixed(2) + ' GB', e.official ? '官方' : '社区', e.publishedAt.slice(0, 10), e.thinking.template); } catch (e) { skipped.push({ id: sp.id, why: e.message }); console.log('不收', sp.id, e.message); }
    }
    const ids = new Set(models.map((m) => m.id));
    const tiers = Object.fromEntries(Object.entries(TIERS).map(([k, v]) => [k, v.same ? v : { default: ids.has(v.default) ? v.default : null, more: v.more.filter((x) => ids.has(x)) }]));
    writeFileSync(RECO, JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), note: '本机模型推荐清单：每一项都在 ModelScope 与 Hugging Face 上用接口核过文件名、大小与 sha256（两边一致才收）。由 test/live-check.mjs recommend --write 生成。', tiers, models }, null, 2) + '\n');
    console.log(`写好 ${RECO}：${models.length} 项，跳过 ${skipped.length} 项`);
    return;
  }
  const list = JSON.parse(readFileSync(RECO, 'utf8'));
  let bad = 0;
  for (const m of list.models) {
    for (const hub of ['ms', 'hf']) {
      try {
        const files = await S.listFiles(hub, m.repo[hub], net);
        for (const [role, f] of Object.entries(m.files).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x, i) => [`${k}[${i}]`, x]) : [[k, v]]))) {
          const r = files.find((x) => x.path === f.path);
          if (!r) { bad++; console.log('✗', hub, m.id, role, '不在了'); continue; }
          if (r.size !== f.size || r.sha256 !== f.sha256) { bad++; console.log('✗', hub, m.id, role, '变了（作者重新上传？）'); continue; }
        }
        console.log('✓', hub, m.id);
      } catch (e) { bad++; console.log('✗', hub, m.id, e.message); }
    }
  }
  console.log(bad ? `${bad} 处对不上` : '全部对得上');
}

async function github() {
  const st = await L.latest({ net });
  console.log('稳定版', st.stable, '→', st.tag, st.date);
  const nt = await L.latest({ channel: 'nightly', net });
  console.log('最新构建', nt.tag, nt.date);
  for (const a of st.assets) console.log('  ', a.name, a.size, a.sha256?.slice(0, 12));
  const g = (await listGpus())[0];
  const hw = { platform: process.platform, arch: os.arch(), vendor: g?.vendor || null, cuda: g?.cuda, cc: g?.cc };
  console.log('本机', hw, '→', L.pickAssets(st.assets, hw).map((c) => `${c.backend}:${c.main.name}`).join(' | '));
}

async function netCheck() {
  const r = await S.measureNet({ proxy });
  console.log(JSON.stringify(r, null, 1));
}

async function template(file) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lm-c2-tpl-'));
  try { console.log(await checkTemplate({ id: 'check', files: { model: file } }, { templatesDir: dir, net })); } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function download() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lm-c2-dl-'));
  try {
    // 挑一个 < 50 MB、带 sha256 的真文件（官方仓库的 tokenizer.json 一般十来 MB）
    const repo = 'Qwen/Qwen3.8-27B';
    const small = (await S.listFiles('ms', repo, net)).filter((x) => x.sha256 && x.size > 1e6 && x.size < 50e6).sort((a, b) => b.size - a.size)[0];
    if (!small) { console.log('没找到 < 50 MB 的文件'); return; }
    console.log('下', repo, small.path, small.size);
    const dls = createDownloads({ file: path.join(dir, 'downloads.json'), net: () => net, onProgress: (id, p) => process.stdout.write(`${p.pct}% ${(p.bps / 1048576).toFixed(1)} MB/s   `) });
    const id = dls.queue({ hub: 'ms', repo, dir, files: [small] });
    for (;;) {
      const it = dls.get(id);
      if (it.state === 'done') { console.log('\n完成，大小与 sha256 都对：', it.files[0].dest); break; }
      if (it.state === 'error') { console.log('\n出错：', it.error); break; }
      await new Promise((r) => setTimeout(r, 300));
    }
    dls.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const jobs = { recommend: () => recommend(rest.includes('--write')), github, net: netCheck, template: () => template(rest[0]), download };
if (!jobs[cmd]) { console.log('用法见文件开头'); process.exit(1); }
await jobs[cmd]();
