// llama.cpp 引擎：插件直接拼 llama-server 的参数（不再经 E:\LLM\start-qwen.bat）。
// start-qwen.bat 里的每个开关都是登记表字段：
//   -m 模型   --mmproj 识图模块（launch.vision）   -md 草稿 + --spec-type draft-mtp|draft-dflash + --spec-draft-n-max（launch.spec / specN）
//   （MTP 层在主文件里的模型——meta.mtpBuiltin，Qwen4——不带 -md）
//   -ot per_layer_token_embd=CPU（meta.pleBytes > 0：Qwen4 的 n-gram 表留在内存）
//   -c 上下文   --cache-type-k / -v（launch.kv：q8_0 / q8q4 = K q8 V q4 / q4_0 / f16）   -ngl   -fa 1   --jinja   --reasoning-preserve
//   --parallel   --temp / --top-p / --top-k / --min-p（模型登记的采样，作为服务端默认；请求里没带时路由也会补）
//   --host 127.0.0.1 --port   --log-file（脱离进程树起的进程没有标准输出可接）
//   --chat-template-file（meta.template.override：官方模板和 GGUF 里的对不上时 C2 下好的）
//   launch.extra：额外参数，按空格拆（双引号括起来的算一个）
// 接口同 lib/engines/*.mjs：start / ready / stop / running / requiredFiles。

import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { launchDetached, killPid, procsByName, alive } from '../proc.mjs';

const WIN = process.platform === 'win32';
export const EXE_NAME = WIN ? 'llama-server.exe' : 'llama-server';
const KV_ARGS = { q8_0: ['q8_0', 'q8_0'], q8q4: ['q8_0', 'q4_0'], q4_0: ['q4_0', 'q4_0'], f16: ['f16', 'f16'] };

/** 「额外参数」按空格拆，双引号括起来的算一个。 */
export function splitArgs(s) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(s || '')))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

export function exeOf(engine) {
  return engine?.exe || (engine?.dir ? path.join(engine.dir, EXE_NAME) : '');
}

/** 拼 llama-server 的参数。opts：{ port, logFile, templatesDir } */
export function buildArgs(model, engine, { port, logFile, templatesDir } = {}) {
  const l = model.launch || {};
  const f = model.files || {};
  const a = ['-m', f.model];
  if (l.vision && f.mmproj) a.push('--mmproj', f.mmproj);
  if (l.spec === 'mtp' && f.draft) a.push('-md', f.draft, '--spec-type', 'draft-mtp', '--spec-draft-n-max', String(l.specN || 3));
  else if (l.spec === 'mtp' && builtinMtp(model)) a.push('--spec-type', 'draft-mtp', '--spec-draft-n-max', String(l.specN || 2));
  else if (l.spec === 'dflash' && f.dflash) a.push('-md', f.dflash, '--spec-type', 'draft-dflash', '--spec-draft-n-max', String(l.specN || 3));
  const [k, v] = KV_ARGS[l.kv] || KV_ARGS.q8_0;
  a.push('--parallel', String(l.parallel || 1), '-c', String(l.ctx || 32768), '-ngl', String(l.ngl ?? 999), '-fa', '1',
    '--cache-type-k', k, '--cache-type-v', v, '--jinja', '--reasoning-preserve');
  const tpl = model.meta?.template?.override;
  if (tpl && templatesDir) a.push('--chat-template-file', path.join(templatesDir, path.basename(tpl)));
  const s = model.sampling || {};
  if (s.temperature != null) a.push('--temp', String(s.temperature));
  if (s.top_p != null) a.push('--top-p', String(s.top_p));
  if (s.top_k != null) a.push('--top-k', String(s.top_k));
  if (s.min_p != null) a.push('--min-p', String(s.min_p));
  a.push('--host', '127.0.0.1', '--port', String(port));
  if (logFile) a.push('--log-file', logFile);
  // n-gram 表（Qwen4 的 per_layer_token_embd，IQ4_NL 也有 11.5 GB）钉在内存：-ngl 999 不会把它搬进显存，
  // llama.cpp 再按 --lazy-mode（默认对 4 GiB 以上的表开）从盘上按需读行。额外参数里自己写了这张表的放法就不加。
  if (model.meta?.pleBytes > 0 && !/per_layer_token_embd/.test(l.extra || '')) a.push('-ot', 'per_layer_token_embd=CPU');
  if (l.extra) a.push(...splitArgs(l.extra));
  return a;
}

/** MTP 层就在模型文件里（GGUF 头里有 nextn 张量），不用另挂草稿文件。 */
export function builtinMtp(model) {
  return !model?.files?.draft && !!model?.meta?.mtpBuiltin;
}

export function requiredFiles(model, engine, { templatesDir } = {}) {
  const l = model.launch || {};
  const f = model.files || {};
  const out = [exeOf(engine), f.model];
  if (l.vision && f.mmproj) out.push(f.mmproj);
  if (l.vision && !f.mmproj) out.push(path.join(path.dirname(f.model || ''), '（识图模块）'));
  if (l.spec === 'mtp' && !builtinMtp(model)) out.push(f.draft || path.join(path.dirname(f.model || ''), '（MTP 草稿头）'));
  if (l.spec === 'dflash') out.push(f.dflash || path.join(path.dirname(f.model || ''), '（DFlash 草稿模型）'));
  const tpl = model.meta?.template?.override;
  if (tpl && templatesDir) out.push(path.join(templatesDir, path.basename(tpl)));
  return out.filter(Boolean);
}

export function missingFiles(model, engine, opts) {
  if (!engine) return ['（没有可用的 llama.cpp 引擎）'];
  return requiredFiles(model, engine, opts).filter((p) => !existsSync(p));
}

export async function start(model, engine, { port, logFile, templatesDir } = {}) {
  const exe = exeOf(engine);
  const args = buildArgs(model, engine, { port, logFile, templatesDir });
  // Windows：直接经 CIM 起 llama-server 本身（不套 cmd），PID 就是引擎；日志靠 --log-file
  const h = await launchDetached({ exe, args, cwd: path.dirname(exe) });
  return { ...h, port, kind: 'llamacpp' };
}

export async function ready(port, { timeoutMs = 1500 } = {}) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) return 'ready';
    return r.status === 503 ? 'loading' : 'down';
  } catch { return 'down'; }
}

export async function stop(handle) {
  if (!handle?.pid) return;
  await killPid(handle.pid);
  if (handle.wrapper) await killPid(handle.wrapper);
}

/** 引擎进程还在不在（加载中端口还没绑上时用它判「还在加载」还是「已经退了」）。 */
export function isAlive(handle) {
  return alive(handle?.pid);
}

/**
 * 认在跑的 llama-server：[{ pid, created, port, modelFile, modelId? }]。
 * 按命令行里的 -m 对上登记表里的模型文件（同一个文件 = 同一个模型）；端口从 --port 读。
 */
export async function running(models = []) {
  const procs = await procsByName([EXE_NAME]).catch(() => []);
  const norm = (p) => String(p || '').replace(/\//g, '\\').toLowerCase();
  return procs.map((p) => {
    const cl = p.cmdline || '';
    const file = /(?:^|\s)(?:-m|--model)\s+("([^"]+)"|(\S+))/.exec(cl);
    const modelFile = file ? (file[2] || file[3]) : '';
    const port = Number(/--port\s+"?(\d+)/.exec(cl)?.[1]) || 8080;
    const m = models.find((x) => x.kind === 'llamacpp' && x.files?.model && norm(x.files.model) === norm(modelFile));
    return { pid: p.pid, created: p.created, port, modelFile, ...(m ? { modelId: m.id, ...(m.dep ? { dep: m.dep } : {}) } : {}) };
  });
}

/** 分片模型（…-00001-of-00003.gguf）的全部分片；不是分片的回它自己。 */
export function shardsOf(file) {
  const m = /^(.*-)(\d{5})-of-(\d{5})(\.gguf)$/i.exec(path.basename(String(file || '')));
  if (!m) return file ? [file] : [];
  const n = Number(m[3]);
  return Array.from({ length: n }, (_, i) => path.join(path.dirname(file), `${m[1]}${String(i + 1).padStart(5, '0')}-of-${m[3]}${m[4]}`));
}

const sizeOf = (f) => { try { return statSync(f).size; } catch { return 0; } };

/** 页面「文件」一节：[{ role, path, bytes, missing }]。role 用人话。 */
export function fileList(model, engine, { templatesDir } = {}) {
  const f = model.files || {};
  const out = [];
  const add = (role, p, note) => { if (p) out.push({ role, path: p, bytes: sizeOf(p), missing: !existsSync(p), ...(note ? { note } : {}) }); };
  const shards = shardsOf(f.model);
  // Qwen4：最后一片是 n-gram 表（留在内存，不占显存）；MTP 层在第一片里
  const ple = model.meta?.pleBytes > 0 && shards.length > 1;
  shards.forEach((p, i) => (ple && i === shards.length - 1 ? add('n-gram 表', p, '放内存') : add('权重', p)));
  if (builtinMtp(model)) out.push({ role: 'MTP 头', path: f.model, bytes: 0, missing: false, note: '在权重文件里' });
  add('识图模块', f.mmproj);
  add('MTP 头', f.draft);
  add('草稿模型', f.dflash);
  const tpl = model.meta?.template?.override;
  if (tpl && templatesDir) add('聊天模板', path.join(templatesDir, path.basename(tpl)));
  return out;
}
