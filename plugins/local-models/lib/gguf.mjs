// 读 GGUF 文件头（v2 / v3）：只读元数据，不读权重。
// 做法：带缓冲地顺序读；字符串数组（词表十几万条）必须逐条读长度才能跳过，数值数组按「个数 × 宽度」直接跳。
// 一般几 MB 内读完；分片模型读第一片，大小按同名分片求和。
import { open, stat, readdir } from 'node:fs/promises';
import path from 'node:path';

const T = { U8: 0, I8: 1, U16: 2, I16: 3, U32: 4, I32: 5, F32: 6, BOOL: 7, STR: 8, ARR: 9, U64: 10, I64: 11, F64: 12 };
const WIDTH = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

// general.file_type 的取值（llama.cpp 的 llama_ftype）
const FTYPE = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 7: 'Q8_0', 8: 'Q5_0', 9: 'Q5_1', 10: 'Q2_K', 11: 'Q3_K_S', 12: 'Q3_K_M',
  13: 'Q3_K_L', 14: 'Q4_K_S', 15: 'Q4_K_M', 16: 'Q5_K_S', 17: 'Q5_K_M', 18: 'Q6_K', 19: 'IQ2_XXS', 20: 'IQ2_XS',
  21: 'Q2_K_S', 22: 'IQ3_XS', 23: 'IQ3_XXS', 24: 'IQ1_S', 25: 'IQ4_NL', 26: 'IQ3_S', 27: 'IQ3_M', 28: 'IQ2_S',
  29: 'IQ2_M', 30: 'IQ4_XS', 31: 'IQ1_M', 32: 'BF16', 36: 'TQ1_0', 37: 'TQ2_0', 38: 'MXFP4',
};

// ggml 张量类型 → [每块元素数, 每块字节]：算单个张量占多少字节（n-gram 表要知道多大，显存估算才能把它扣掉）
const GGML_TYPE = {
  0: [1, 4], 1: [1, 2], 2: [32, 18], 3: [32, 20], 6: [32, 22], 7: [32, 24], 8: [32, 34], 9: [32, 36],
  10: [256, 84], 11: [256, 110], 12: [256, 144], 13: [256, 176], 14: [256, 210], 15: [256, 292],
  16: [256, 66], 17: [256, 74], 18: [256, 98], 19: [256, 50], 20: [32, 18], 21: [256, 110], 22: [256, 82], 23: [256, 136],
  24: [1, 1], 25: [1, 2], 26: [1, 4], 27: [1, 8], 28: [1, 8], 29: [256, 56], 30: [1, 2], 34: [256, 54], 35: [256, 66], 39: [32, 17],
};
function tensorBytes(type, n) {
  const t = GGML_TYPE[type];
  return t ? Math.ceil(n / t[0]) * t[1] : null;
}
// 留在内存里的 n-gram 表（Qwen4 的 per-layer n-gram embedding，llama.cpp 里叫 per_layer_token_embd）
const PLE_RE = /^per_layer_token_embd\b/;

// 文件名里的量化名（社区版常比 file_type 更准，例如 Unsloth 的 UD-Q4_K_XL 在头里只记 Q4_K_M）
const QUANT_RE = /(UD-)?(IQ[1-4]_(?:XXS|XS|S|M|NL)(?:_XL)?|Q[2-8]_K(?:_XL|_[SML])?|Q[4-8]_[01]|MXFP4(?:_MOE)?|BF16|F16|F32|TQ[12]_0)/i;

export function quantFromName(file) {
  const m = path.basename(String(file || '')).match(QUANT_RE);
  return m ? (m[1] ? 'UD-' : '') + m[2].toUpperCase() : null;
}

class Reader {
  constructor(fh, size) { this.fh = fh; this.size = size; this.buf = Buffer.alloc(0); this.bufPos = 0; this.filePos = 0; }
  async fill(n) {
    if (this.buf.length - this.bufPos >= n) return;
    const keep = this.buf.subarray(this.bufPos);
    const want = Math.max(n - keep.length, 1 << 20);
    const chunk = Buffer.alloc(want);
    const { bytesRead } = await this.fh.read(chunk, 0, want, this.filePos);
    this.filePos += bytesRead;
    this.buf = Buffer.concat([keep, chunk.subarray(0, bytesRead)]);
    this.bufPos = 0;
    if (this.buf.length < n) throw new Error('文件提前结束（不完整或不是 GGUF）');
  }
  get offset() { return this.filePos - (this.buf.length - this.bufPos); }
  async skip(n) {
    const inBuf = this.buf.length - this.bufPos;
    if (n <= inBuf) { this.bufPos += n; return; }
    this.filePos += n - inBuf; this.buf = Buffer.alloc(0); this.bufPos = 0;
    if (this.filePos > this.size) throw new Error('文件提前结束（不完整或不是 GGUF）');
  }
  async u32() { await this.fill(4); const v = this.buf.readUInt32LE(this.bufPos); this.bufPos += 4; return v; }
  async u64() {
    await this.fill(8); const v = this.buf.readBigUInt64LE(this.bufPos); this.bufPos += 8;
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('长度字段异常（文件损坏？）');
    return Number(v);
  }
  async str() {
    const n = await this.u64();
    if (n > 64 << 20) throw new Error('字符串长度异常（文件损坏？）');
    await this.fill(n); const s = this.buf.toString('utf8', this.bufPos, this.bufPos + n); this.bufPos += n; return s;
  }
  async scalar(t) {
    const w = WIDTH[t]; if (!w) throw new Error(`未知的值类型 ${t}`);
    await this.fill(w); const b = this.buf, p = this.bufPos; this.bufPos += w;
    switch (t) {
      case T.U8: return b.readUInt8(p); case T.I8: return b.readInt8(p);
      case T.U16: return b.readUInt16LE(p); case T.I16: return b.readInt16LE(p);
      case T.U32: return b.readUInt32LE(p); case T.I32: return b.readInt32LE(p);
      case T.F32: return b.readFloatLE(p); case T.BOOL: return b.readUInt8(p) !== 0;
      case T.U64: return Number(b.readBigUInt64LE(p)); case T.I64: return Number(b.readBigInt64LE(p));
      case T.F64: return b.readDoubleLE(p);
    }
  }
  // keepSmall：短数组（≤ 4096 个数值，如每层的 KV 头数）留着；长的只记长度
  async value(t, keepSmall = true) {
    if (t === T.STR) return this.str();
    if (t !== T.ARR) return this.scalar(t);
    const et = await this.u32(); const n = await this.u64();
    if (et === T.STR) {
      const keep = keepSmall && n <= 64; const out = keep ? [] : null;
      for (let i = 0; i < n; i++) {
        const len = await this.u64();
        if (keep) { await this.fill(len); out.push(this.buf.toString('utf8', this.bufPos, this.bufPos + len)); this.bufPos += len; } else await this.skip(len);
      }
      return keep ? out : { array: 'string', length: n };
    }
    if (et === T.ARR) throw new Error('不支持嵌套数组');
    const w = WIDTH[et]; if (!w) throw new Error(`未知的数组元素类型 ${et}`);
    if (keepSmall && n <= 4096) { const out = []; for (let i = 0; i < n; i++) out.push(await this.scalar(et)); return out; }
    await this.skip(n * w);
    return { array: et, length: n };
  }
}

// 读原始键值表与张量表（张量只读名字与形状，用来数参数量）
async function parseRaw(r, size, tensors) {
  await r.fill(4);
  if (r.buf.toString('latin1', 0, 4) !== 'GGUF') throw new Error('不是 GGUF 文件（开头没有 GGUF 标记）');
  r.bufPos = 4;
  const version = await r.u32();
  if (version < 2 || version > 3) throw new Error(`GGUF 版本 ${version} 不支持（只认 v2 / v3）`);
  const nTensors = await r.u64(); const nKv = await r.u64();
  const kv = {};
  for (let i = 0; i < nKv; i++) {
    const key = await r.str(); const t = await r.u32();
    kv[key] = await r.value(t, true);
  }
  let paramCount = null;
  // pleBytes：n-gram 表的字节数（算不出类型宽度时记 null）；nextn：自带 MTP 层的张量数（Qwen4 的 MTP 头就在主文件里）
  let pleBytes = 0; let nextn = 0;
  if (tensors) {
    try {
      paramCount = 0;
      for (let i = 0; i < nTensors; i++) {
        const name = await r.str(); const nd = await r.u32(); let p = 1;
        for (let d = 0; d < nd; d++) p *= await r.u64();
        const type = await r.u32(); await r.u64(); // 类型、偏移
        paramCount += p;
        if (PLE_RE.test(name)) { const b = tensorBytes(type, p); pleBytes = b == null || pleBytes == null ? null : pleBytes + b; }
        if (name.includes('.nextn.')) nextn++;
      }
    } catch (e) { if (!r.partial) throw e; paramCount = null; } // 只拿到文件开头一段（远程读头）时张量表可能不全
  }
  return { version, nTensors, kv, paramCount, pleBytes, nextn, headerBytes: r.offset, fileBytes: size };
}

export async function readGgufRaw(file, { tensors = true } = {}) {
  const st = await stat(file);
  const fh = await open(file, 'r');
  try { return await parseRaw(new Reader(fh, st.size), st.size, tensors); } finally { await fh.close(); }
}

/** 从内存里的文件开头一段读（远程 Range 取回的前若干 MB）。totalSize = 整个文件的大小（知道就给）。 */
export async function readGgufBuffer(buf, { totalSize, tensors = true } = {}) {
  const fh = { read: async (chunk, off, len, pos) => { const n = Math.max(0, Math.min(len, buf.length - pos)); if (n) buf.copy(chunk, off, pos, pos + n); return { bytesRead: n }; } };
  const r = new Reader(fh, buf.length); r.partial = true;
  return parseRaw(r, totalSize || buf.length, tensors);
}

// 分片文件：xxx-00001-of-00003.gguf → 同目录同前缀的全部分片
const SPLIT_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;
export async function splitParts(file) {
  const m = path.basename(file).match(SPLIT_RE);
  if (!m) return [file];
  const dir = path.dirname(file); const total = Number(m[3]);
  const parts = [];
  for (let i = 1; i <= total; i++) parts.push(path.join(dir, `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`));
  return parts;
}

function sizeLabel(n) {
  if (!n) return null;
  if (n >= 1e9) return `${+(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)}B`;
  return `${Math.round(n / 1e6)}M`;
}

function pickSampling(kv) {
  const r = (k) => (typeof kv[k] === 'number' ? Math.round(kv[k] * 1000) / 1000 : null);
  const s = { temperature: r('general.sampling.temp'), top_p: r('general.sampling.top_p'), top_k: r('general.sampling.top_k'), min_p: r('general.sampling.min_p') };
  return Object.values(s).some((v) => v != null) ? s : null;
}

// 每层 KV 头数可能是数组（混合注意力 / 滑窗模型）：取「有 KV 的层」的数与最大头数
function kvLayout(kv, arch, layers) {
  const raw = kv[`${arch}.attention.head_count_kv`];
  if (Array.isArray(raw)) {
    const kvLayers = raw.filter((x) => x > 0).length;
    return { kvHeads: Math.max(0, ...raw), kvLayers };
  }
  // 混合注意力（线性注意力层没有 KV）：Qwen3-Next / Qwen3.5+ 这类有 full_attention_interval
  const interval = kv[`${arch}.full_attention_interval`];
  if (typeof interval === 'number' && interval > 1 && layers) return { kvHeads: raw ?? null, kvLayers: Math.floor(layers / interval) };
  return { kvHeads: raw ?? null, kvLayers: layers ?? null };
}

/**
 * 读 GGUF 头，返回契约第 3 节的形状（另多给几项：kvLayers、kind、paramCount、slidingWindow、keys）。
 * kind：'model' 主模型 / 'mmproj' 识图模块 / 'draft' 草稿或 MTP 头（按元数据与文件名猜，猜不出算 model）。
 */
export async function readGguf(file) {
  const parts = await splitParts(file);
  const first = parts[0];
  const raw = await readGgufRaw(first);
  let sizeBytes = raw.fileBytes;
  if (parts.length > 1) {
    sizeBytes = 0;
    for (const p of parts) { try { sizeBytes += (await stat(p)).size; } catch { sizeBytes = null; break; } }
    // 其余分片只读张量表：Qwen4 的 n-gram 表单独放在最后一片，MTP 层也可能不在第一片
    for (const p of parts.slice(1)) {
      try {
        const r = await readGgufRaw(p);
        raw.pleBytes = r.pleBytes == null || raw.pleBytes == null ? null : raw.pleBytes + r.pleBytes;
        raw.nextn += r.nextn;
      } catch { /* 分片不在或读不了：按已读到的算 */ }
    }
  }
  return describeGguf(raw, { file: first, sizeBytes, nParts: parts.length });
}

/** 原始键值表 → 契约形状。file 只用来从文件名认量化与配件；sizeBytes 是整个模型（各分片之和）。 */
export function describeGguf(raw, { file = '', sizeBytes = null, nParts = 1 } = {}) {
  const first = file;
  const { kv } = raw;
  const arch = kv['general.architecture'] || null;
  const splitCount = kv['split.count'] || (nParts > 1 ? nParts : 1);
  const layers = arch ? kv[`${arch}.block_count`] ?? null : null;
  const embd = arch ? kv[`${arch}.embedding_length`] ?? null : null;
  const heads = arch ? kv[`${arch}.attention.head_count`] : null;
  const headCount = Array.isArray(heads) ? Math.max(...heads) : heads;
  const headDim = arch ? (kv[`${arch}.attention.key_length`] ?? (embd && headCount ? Math.round(embd / headCount) : null)) : null;
  const { kvHeads, kvLayers } = arch ? kvLayout(kv, arch, layers) : { kvHeads: null, kvLayers: null };
  const ft = kv['general.file_type'];
  const quant = quantFromName(first) || (ft != null ? FTYPE[ft] || `type${ft}` : null);
  const base = path.basename(first).toLowerCase();
  let kind = 'model';
  if (arch === 'clip' || kv['general.type'] === 'mmproj' || /mmproj/.test(base)) kind = 'mmproj';
  else if (/(^|[-_.])(mtp|draft|dflash|eagle)/.test(base) || kv['general.type'] === 'draft') kind = 'draft';
  const paramCount = raw.paramCount && splitCount === 1 ? raw.paramCount : null;
  return {
    arch,
    name: kv['general.name'] || null,
    params: kv['general.size_label'] || sizeLabel(paramCount),
    paramCount,
    quant,
    fileType: ft ?? null,
    ctxTrain: arch ? kv[`${arch}.context_length`] ?? null : null,
    layers,
    kvHeads,
    kvLayers,
    headDim,
    valueDim: arch ? kv[`${arch}.attention.value_length`] ?? headDim : null,
    embd,
    slidingWindow: arch ? kv[`${arch}.attention.sliding_window`] ?? null : null,
    chatTemplate: typeof kv['tokenizer.chat_template'] === 'string' ? kv['tokenizer.chat_template'] : null,
    baseRepo: kv['general.base_model.0.repo_url'] || null,
    baseName: kv['general.base_model.0.name'] || null,
    // 模型作者写进头里的推荐采样（Unsloth 等会写），没有就是 null
    sampling: pickSampling(kv),
    // 主模型里自带的 MTP 层数（Qwen3.5+ 的 nextn_predict_layers）；MTP 头另放文件时也会有这个数
    mtpLayers: arch ? kv[`${arch}.nextn_predict_layers`] ?? 0 : 0,
    // MTP 层的权重就在这个模型文件里（Qwen4）：投机解码不用另挂 -md
    mtpBuiltin: (raw.nextn || 0) > 0,
    // 留在内存的 n-gram 表多大（字节；没有就是 0，算不出是 null）：不占显存
    pleBytes: raw.pleBytes === undefined ? 0 : raw.pleBytes,
    license: kv['general.license'] || null,
    quantizedBy: kv['general.quantized_by'] || null,
    splitCount,
    sizeBytes: sizeBytes ?? raw.fileBytes,
    kind,
    keys: Object.keys(kv).length,
    headerBytes: raw.headerBytes,
  };
}

// 扫目录里的 .gguf（不进 node_modules / 隐藏目录；深度 4）
export async function scanGguf(dir, depth = 4) {
  const out = [];
  async function walk(d, lv) {
    let ents; try { ents = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (lv < depth) await walk(p, lv + 1); continue; }
      if (!/\.gguf$/i.test(e.name)) continue;
      const m = e.name.match(SPLIT_RE);
      if (m && m[2] !== '00001') continue; // 分片只列第一片
      try { out.push({ path: p, bytes: (await stat(p)).size }); } catch { /* 读不到就跳过 */ }
    }
  }
  await walk(dir, 0);
  return out;
}
