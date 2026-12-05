// 聊天模板对照：GGUF 里带的 tokenizer.chat_template 和官方仓库的比（规范化空白后比）。
// 对不上就把官方的存到 <数据目录>/templates/<模型 id>.jinja，C1 起 llama.cpp 时用 --chat-template-file。
// 官方仓库从哪来（按顺序）：调用方给的 officialRepo → 模型登记里的 meta.source.templateRepo → GGUF 头的
// general.base_model.0.repo_url。官方文件先找 chat_template.jinja，没有再读 tokenizer_config.json 的 chat_template。
// 取文件先走 ModelScope（同名仓库多半有镜像、直连快），再走 Hugging Face。
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readGguf } from './gguf.mjs';
import { getText, fileUrl, withRoute } from './sources.mjs';

/** 规范化：去掉 BOM、统一换行、空白折成一个空格、去首尾空白。 */
export function normalizeTemplate(t) {
  return String(t || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

/** https://huggingface.co/Qwen/Qwen3.8-27B → Qwen/Qwen3.8-27B */
export function repoFromUrl(u) {
  if (!u) return null;
  const m = String(u).match(/(?:huggingface\.co|hf-mirror\.com|modelscope\.cn\/models)\/([^/\s]+\/[^/\s?#]+)/i);
  if (m) return m[1];
  return /^[\w.-]+\/[\w.-]+$/.test(u) ? u : null;
}

/** 从模板内容推思考写法（契约 2.4 的 template 名）与可选档位。 */
export function guessThinking(tpl) {
  const t = String(tpl || '');
  if (!t) return { template: 'none', efforts: [], def: '' };
  // Qwen4 系：模板自己列了一组认的档位（reasoning_effort not in ('xhigh', 'high', 'low', 'off')），列表外的值直接 raise_exception。
  // 没有 medium、有 off 和 high 的就是它；默认档从「… else 'high'」里读。
  const allowed = effortTuple(t);
  if (allowed && allowed.includes('off') && allowed.includes('high') && !allowed.includes('medium')) {
    const efforts = ['off', 'low', 'high', 'xhigh'].filter((e) => allowed.includes(e));
    const d = t.match(/reasoning_effort\s+if\s+reasoning_effort\s+is\s+not\s+none\s+else\s+['"](\w+)['"]/);
    return { template: 'qwen4', efforts, def: d && efforts.includes(d[1]) ? d[1] : 'high' };
  }
  // Qwen3.8 系：chat_template_kwargs 里的 reasoning_effort（low / medium / xhigh）+ enable_thinking
  if (/reasoning_effort/.test(t) && /enable_thinking/.test(t)) return { template: 'qwen38', efforts: ['off', 'low', 'medium', 'xhigh'], def: 'medium' };
  // gpt-oss 这类：顶层 reasoning_effort（low / medium / high），关不掉
  if (/reasoning_effort/.test(t)) return { template: 'reasoning_effort', efforts: ['low', 'medium', 'high'], def: 'medium' };
  if (/enable_thinking/.test(t)) return { template: 'enable_thinking', efforts: ['off', 'medium'], def: 'medium' };
  return { template: 'none', efforts: [], def: '' };
}

/** 模板里「reasoning_effort not in (…)」列出的档位；没有这种写法回 null。 */
function effortTuple(t) {
  const m = t.match(/reasoning_effort\s+not\s+in\s*[([]([^)\]]*)[)\]]/);
  if (!m) return null;
  const vals = [...m[1].matchAll(/['"]([\w-]+)['"]/g)].map((x) => x[1].toLowerCase());
  return vals.length ? vals : null;
}

// 第一处不同（给 note 用）：规范化后逐字比，前后各取一小段
function firstDiff(a, b) {
  const n = Math.min(a.length, b.length); let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return { at: i, ours: a.slice(Math.max(0, i - 30), i + 50), theirs: b.slice(Math.max(0, i - 30), i + 50) };
}

/** 取官方模板：{ text, from }，取不到回 null。 */
export async function fetchOfficialTemplate(repo, net = {}) {
  const tries = [];
  for (const hub of ['ms', 'hf']) {
    for (const file of ['chat_template.jinja', 'tokenizer_config.json']) tries.push({ hub, file });
  }
  for (const { hub, file } of tries) {
    try {
      const text = await withRoute(hub === 'ms' ? 'ms' : 'hf', net, (proxy) => getText(fileUrl(hub, repo, file), { proxy, timeoutMs: 15000, signal: net.signal }));
      if (file.endsWith('.jinja')) { if (text.trim()) return { text, from: `${hub === 'ms' ? 'ModelScope' : 'Hugging Face'} ${repo}/${file}` }; continue; }
      const j = JSON.parse(text);
      let t = j.chat_template;
      if (Array.isArray(t)) t = (t.find((x) => x?.name === 'default') || t[0])?.template;
      if (typeof t === 'string' && t.trim()) return { text: t, from: `${hub === 'ms' ? 'ModelScope' : 'Hugging Face'} ${repo}/${file}` };
    } catch { /* 这个来源没有，试下一个 */ }
  }
  return null;
}

/**
 * 对照模板。model：ModelRecord（至少 { id, files:{ model }, meta? }）。
 * opts：{ templatesDir（缺省 <dataDir>/templates）, dataDir, officialRepo, net:{ proxy, netPlan, signal }, ggufInfo（已读过的头，可省） }
 * 返回 { same, official?, file?, note, from?, guess }；对不上时 file = 存下的文件名（相对 templates 目录）。
 */
export async function checkTemplate(model, opts = {}) {
  const info = opts.ggufInfo || (model?.files?.model ? await readGguf(model.files.model) : null);
  const ours = info?.chatTemplate || '';
  const repo = repoFromUrl(opts.officialRepo) || repoFromUrl(model?.meta?.source?.templateRepo) || repoFromUrl(info?.baseRepo);
  const guess = guessThinking(ours);
  if (!repo) return { same: true, note: 'GGUF 里没写原模型仓库，没法对照；先按文件自带的模板用', guess };
  const off = await fetchOfficialTemplate(repo, opts.net || {});
  if (!off) return { same: true, official: repo, note: `没取到 ${repo} 的官方模板（仓库里没有或网络不通），先按文件自带的模板用`, guess };
  if (!ours) {
    const file = await saveTemplate(model.id, off.text, opts);
    return { same: false, official: repo, file, from: off.from, note: '文件里没带聊天模板，已换用官方模板', guess: guessThinking(off.text) };
  }
  const a = normalizeTemplate(ours); const b = normalizeTemplate(off.text);
  if (a === b) return { same: true, official: repo, from: off.from, note: '和官方模板一致', guess };
  const d = firstDiff(a, b);
  // 量化作者注明「修过」的（Unsloth 在模板末尾写 {#- Unsloth fixes - … #}）：是有意改的（补 developer 角色、
  // 合并多条 system、工具调用更宽容），官方原版反而会在这些情况下直接报错——保留文件自带的，只记一笔。
  const fixNote = intentionalFix(ours, off.text);
  if (fixNote && !opts.forceOfficial) {
    return { same: false, keep: true, official: repo, from: off.from, guess, diff: d, note: `和官方模板不一样，但量化作者注明是有意修的（${fixNote}），保留文件自带的` };
  }
  const risky = /\{%-?\s*generation\s*-?%\}/.test(off.text) ? '；官方模板里有 {% generation %} 标记，个别旧版 llama.cpp 解析不了，起不来就回到文件自带的' : '';
  const file = await saveTemplate(model.id, off.text, opts);
  return {
    same: false, official: repo, file, from: off.from, guess: guessThinking(off.text),
    note: `和官方模板不一样（文件 ${a.length} 字、官方 ${b.length} 字，第 ${d.at} 字起不同），已存下官方的，启动时改用它${risky}`,
    diff: d,
  };
}

/** 文件自带的模板里有、官方没有的「修过」注释 → 返回注释内容（截短），否则 null。 */
export function intentionalFix(ours, official) {
  const re = /\{#-?\s*([^#]*?\bfix(?:es|ed)?\b[^#]*?)\s*-?#\}/gi;
  let m;
  while ((m = re.exec(String(ours || '')))) {
    const c = m[1].trim();
    if (!String(official || '').includes(c)) return c.slice(0, 120);
  }
  return null;
}

async function saveTemplate(id, text, opts) {
  const dir = opts.templatesDir || (opts.dataDir ? path.join(opts.dataDir, 'templates') : null);
  if (!dir) throw new Error('没给模板目录');
  await mkdir(dir, { recursive: true });
  const name = `${String(id).replace(/[^a-z0-9._-]/gi, '_')}.jinja`;
  await writeFile(path.join(dir, name), text, 'utf8');
  return name;
}
