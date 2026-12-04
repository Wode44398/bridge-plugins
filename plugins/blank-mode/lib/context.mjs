// 空白模式的上下文怎么拼：开头一段话（设置里写的）→ CLAUDE.md → 记忆 → 指定文件，每份一个 <document> 块，标明是什么、在哪。
// 只读文本；txt 常见 GBK（尤其是网上下的小说），按 UTF-8 → UTF-16（带 BOM）→ GB18030 的顺序认。
import { promises as fsp } from 'node:fs';
import path from 'node:path';

export const TOOLSETS = Object.freeze({
  none: [],
  read: ['Read', 'Glob', 'Grep'],
  write: ['Read', 'Glob', 'Grep', 'Write', 'Edit'],
});
// 核心收的系统提示词上限是 60 万字，留点余量
export const PROMPT_CAP = 580_000;

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif|avif|tiff?|ico)$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true });
let gb = null;
try { gb = new TextDecoder('gb18030'); } catch { /* 没有完整 ICU 的 Node：只认 UTF-8 */ }

/** Buffer → 文本 | null（像二进制）。 */
export function decodeText(buf) {
  if (!buf || !buf.length) return '';
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  const head = buf.subarray(0, Math.min(buf.length, 8192));
  if (head.includes(0)) return null;
  try { return utf8.decode(buf).replace(/^﻿/, ''); } catch {}
  if (gb) { try { return gb.decode(buf); } catch {} }
  return null;
}

/** 读一个文本文件：{ text, size } | { error: 'missing' | 'dir' | 'binary' | 'image' } */
export async function readTextFile(p) {
  let st;
  try { st = await fsp.stat(p); } catch { return { error: 'missing' }; }
  if (st.isDirectory()) return { error: 'dir' };
  if (IMAGE_EXT.test(p)) return { error: 'image' };
  const text = decodeText(await fsp.readFile(p));
  return text == null ? { error: 'binary' } : { text, size: st.size };
}

export const within = (base, p) => { const r = path.relative(base, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
export const resolveIn = (cwd, p) => path.resolve(cwd || '.', String(p || '').trim());

const esc = (s) => String(s).replace(/"/g, '&quot;');
export const docBlock = (kind, p, body) => `<document kind="${esc(kind)}" path="${esc(p)}">\n${String(body).trim()}\n</document>`;

/** 粗估 token：中日韩字约 1 个一 token，其余约 3.8 个字符一 token。只用来给人看个量级。 */
export function roughTokens(s) {
  const t = String(s || '');
  const cjk = (t.match(/[　-鿿가-힯＀-￯]/g) || []).length;
  return Math.round(cjk * 0.95 + (t.length - cjk) / 3.8);
}

/** 记忆目录里放哪些篇：index 只 MEMORY.md；all = MEMORY.md、各分区索引 MEMORY-*.md、再按名字排其余 .md（只看第一层）。 */
export async function memoryFiles(dir, mode) {
  if (!dir || mode === 'none') return [];
  let names = [];
  try { names = (await fsp.readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && /\.md$/i.test(e.name)).map((e) => e.name); } catch { return []; }
  if (mode === 'index') return names.includes('MEMORY.md') ? [path.join(dir, 'MEMORY.md')] : [];
  const rank = (n) => (n === 'MEMORY.md' ? 0 : /^MEMORY-/i.test(n) ? 1 : 2);
  names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return names.map((n) => path.join(dir, n));
}

/**
 * 拼空白模式的系统提示词。
 * o = { cwd, cfg, instructionFiles: [{ path, scope }], memoryDir, restrict（成员：指定文件只认工作目录里的）}
 * → { prompt, parts: [{ kind, path, chars, note? }], tokens }
 */
export async function buildContext({ cwd, cfg, instructionFiles = [], memoryDir = null, restrict = false }) {
  const parts = [];
  const blocks = [];
  let used = 0;
  const push = (kind, p, text, cap = Infinity) => {
    let body = text;
    let note = '';
    const room = Math.min(cap, PROMPT_CAP - used);
    if (body.length > room) {
      body = room > 0 ? body.slice(0, room) + '\n（……后面还有 ' + (body.length - room) + ' 字，超过上限没放进来）' : '';
      note = room > 0 ? '截断' : '超过上限，没放';
    }
    if (!body) { parts.push({ kind, path: p, chars: 0, note: note || '空' }); return 0; }
    blocks.push(docBlock(kind, p, body));
    used += body.length;
    parts.push({ kind, path: p, chars: body.length, ...(note ? { note } : {}) });
    return body.length;
  };

  const preface = String(cfg.systemPrompt || '').trim();
  if (preface) { blocks.push(preface); used += preface.length; parts.push({ kind: '开头的话', path: '', chars: preface.length }); }

  // 全局指令（用户级）只在明确选了 all 时带：它是所有项目共用的写代码规矩，不是这个工作空间的东西
  const scopes = cfg.claudeMd === 'none' ? [] : cfg.claudeMd === 'all' ? ['user', 'project', 'local'] : ['project', 'local'];
  for (const f of instructionFiles || []) {
    if (!scopes.includes(f.scope)) continue;
    const r = await readTextFile(f.path);
    if (r.error) { parts.push({ kind: 'CLAUDE.md', path: f.path, chars: 0, note: '读不了' }); continue; }
    push(f.scope === 'user' ? 'CLAUDE.md（用户级）' : f.scope === 'local' ? 'CLAUDE.local.md' : 'CLAUDE.md', f.path, r.text);
  }

  let memLeft = cfg.memory === 'all' ? Math.max(1000, Number(cfg.memoryCap) || 200_000) : Infinity;
  const mem = await memoryFiles(memoryDir, cfg.memory);
  for (const p of mem) {
    const r = await readTextFile(p);
    if (r.error) continue;
    if (memLeft <= 0) { parts.push({ kind: '记忆', path: p, chars: 0, note: '超过记忆上限，没放' }); continue; }
    memLeft -= push(path.basename(p) === 'MEMORY.md' ? '记忆索引' : '记忆', p, r.text, memLeft);
  }

  for (const raw of Array.isArray(cfg.extraFiles) ? cfg.extraFiles : []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const p = resolveIn(cwd, raw);
    if (restrict && !within(cwd, p)) { parts.push({ kind: '指定文件', path: p, chars: 0, note: '在工作目录外，没放' }); continue; }
    const r = await readTextFile(p);
    if (r.error) { parts.push({ kind: '指定文件', path: p, chars: 0, note: r.error === 'missing' ? '找不到' : '不是文本文件' }); continue; }
    push('指定文件', p, r.text);
  }

  const prompt = blocks.join('\n\n');
  return { prompt, parts, tokens: roughTokens(prompt) };
}

/**
 * 把一组文件拼进消息（空白调用的 files、空白模式里展开文本附件共用）：
 * → { text, used: [路径], skipped: [{ path, why }] }。cap = 总字数上限。
 */
export async function inlineFiles(paths, { cwd, cap = Infinity, restrict = false, tag = 'document' } = {}) {
  const out = [];
  const used = [];
  const skipped = [];
  let total = 0;
  for (const raw of paths || []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const p = resolveIn(cwd, raw);
    if (restrict && !within(cwd, p)) { skipped.push({ path: p, why: '在工作目录外' }); continue; }
    const r = await readTextFile(p);
    if (r.error) { skipped.push({ path: p, why: { missing: '找不到', dir: '是文件夹', binary: '不是文本文件', image: '是图片' }[r.error] }); continue; }
    if (total + r.text.length > cap) { skipped.push({ path: p, why: '加上它超过 ' + cap + ' 字的上限' }); continue; }
    total += r.text.length;
    used.push(p);
    out.push(tag === 'attachment'
      ? `<attachment name="${esc(path.basename(p))}" path="${esc(p)}">\n${r.text.trim()}\n</attachment>`
      : docBlock(path.basename(p), p, r.text));
  }
  return { text: out.join('\n\n'), used, skipped, chars: total };
}
