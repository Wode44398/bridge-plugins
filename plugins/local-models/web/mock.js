// 开发期的假后端：用 demo 的模拟逻辑实现契约第 5 节同一套接口与事件，导出和 SDK 一样的 bridge。
// 地址带 ?mock=1（或 file:// 打开）时 app.js 换成它。另外认这几个参数：
//   sc=now|attention|fresh（三套场景，同 demo）  theme=dark|light  lang=en  mode=standalone
//   gpu=0（没有显卡）  long=1（加一个超长名字、超长路径的模型）  qsfail=<步骤 id>（帮我装好在那一步出错一次）
//   第二轮：imgdel=1（图像模型当插件自己装的：移除时能连文件一起删；默认按从 Studio 迁移来的，不能删）
//           imgq=1（图像生成中、dimensio 有一条文本请求在排队）
//           img=none|found|gen（图像模型没装 / 装好没登记 / 显卡上正在出图）  os=linux（不是 Windows：安装给说明）
//           rec=nofit（推荐为空，配 sc=fresh 看空状态）  探测地址带 :8000 → vLLM、:30000 → SGLang
// 控制台：__mock.request('claude', 'strata-flash-iq3s') 模拟 agent 发一条请求（看排队、加载、切换）；__mock.gen() 让 Media Studio 出一张图。
// 数据取自 demo（这台机器的实测）；后端回来的人话（提示条、体检、错误）照实写中文，界面词条不经这里。

const P = new URLSearchParams(location.search);
const SC = P.get('sc') || 'now';
const GiB = 1073741824;
const now = () => Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (o) => JSON.parse(JSON.stringify(o));
const listeners = new Map();
function emit(ev, p) { for (const fn of listeners.get(ev) || []) { try { fn(clone(p)); } catch (e) { console.error(e); } } }
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

// ═══ 数据 ═══
// 12-05 这台电脑的真实情况：RTX 5090 32 GB、内存 93.4 GB；llama.cpp 三个版本；Strata 两个版本（10 月从源码装的 0.2.1、12-05 装的官方发行版 0.2.28）。
// 速度、显存、内存、加载时间是实测（Qwen4 两份是 12-05 同一套题测的；Flash-Next / Orca 是 10-06、11-07 测的）；
// 「Strata 能不能跑」是 strata scan / strata models list 的真结果。Heretic 用 Strata、Flash-Next 迁到新版、从清单装新包这几条没真跑过，
// 跑完给的数字是示意（界面上标了「示意」）。
const GPU = {
  name: 'NVIDIA GeForce RTX 5090', totalMiB: 32607, backend: 'cuda',
  others: [{ name: 'Wallpaper Engine', mib: 640 }, { name: 'Microsoft Edge', mib: 560 }, { name: 'bridge 桌面客户端', mib: 480 }, { name: '桌面窗口管理器', mib: 520 }, { name: '另外 9 个程序', mib: 560 }],
};
const RAM = { totalGB: 93.4, otherGB: 21.6 };
const LA = '%LOCALAPPDATA%\\Strata';
const STRATA_NEW = () => ({
  id: 'strata-0.2.28', kind: 'strata', version: '0.2.28', channel: 'release', dir: LA, port: 8082, managed: true, addedAt: '2026-12-05', date: '12-05',
  control: '0.1.75.0', parts: [{ name: '通用引擎', version: '0.1.73', build: 'CUDA 13' }, { name: 'Qwen4 引擎', version: '0.1.74', build: 'CUDA 13' }],
});
const STRATA_OLD = () => ({ id: 'strata', kind: 'strata', version: '0.2.1', channel: 'source', dir: 'E:\\Strata', dataDir: 'E:\\Strata-data', startScript: 'E:\\Strata\\start-strata.bat', port: 8081, managed: false, addedAt: '2026-10-05', note: '10 月从源码装的' });
const ENGINES = () => [
  { id: 'llamacpp-b12977-cuda', kind: 'llamacpp', version: 'b12977', backend: 'cuda', variant: '13.5', dir: 'C:\\bridge\\plugin-data\\local-models\\bin\\llama.cpp\\b12977-cuda', exe: 'llama-server.exe', managed: true, addedAt: '2026-12-05' },
  { id: 'llamacpp-b11435-cuda', kind: 'llamacpp', version: 'b11435', backend: 'cuda', dir: 'E:\\LLM\\llama.cpp-b11435\\bin', exe: 'llama-server.exe', managed: false, addedAt: '2026-10-06', note: '从 dimensio 的本机部署迁移来的' },
  { id: 'llamacpp-b10729-cuda', kind: 'llamacpp', version: 'b10729', backend: 'cuda', dir: 'E:\\LLM\\llama.cpp\\bin', exe: 'llama-server.exe', managed: false, addedAt: '2026-08-12', note: '旧版本，留作回滚' },
  ...(SC === 'before' ? [] : [STRATA_NEW()]),
  STRATA_OLD(),
  { id: 'qwen-image', kind: 'qwen-image', script: 'C:\\bridge\\modules\\studio\\local-image\\server.py', managed: false },
];
const STRATA_LATEST = { version: '0.2.28', date: '12-05' };
const LLAMA_NEW = { tag: 'b12977', date: '12-03', mb: 220 };
const QWEN_SAMP = { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0 };
const QWEN_THINK = (def) => ({ template: 'qwen38', efforts: ['off', 'low', 'medium', 'xhigh'], def });
const QWEN4_THINK = () => ({ template: 'qwen4', efforts: ['off', 'low', 'high', 'xhigh'], def: 'high' });
const ALL4 = ['claude', 'dimensio', 'codex', 'agy'];
// llama.cpp 的显存拟合（MiB）：基础 + 每 1k 上下文（按 KV 量化）+ 识图 + 投机解码
const FIT = {
  'qwen3.8-27b': { w: 15812, perK: { q8_0: 44, q8q4: 36, q4_0: 28, f16: 80 }, vision: 1136, mtp: 2272, dflash: 1480, speed: { decode: 99, prefill: 1880, ttft: 0.42 }, loadSec: 11 },
  'qwen3.8-9b': { w: 10156, perK: { q8_0: 22, q8q4: 18, q4_0: 14, f16: 40 }, vision: 980, mtp: 900, dflash: 0, speed: { decode: 196, prefill: 5200, ttft: 0.21 }, loadSec: 14 },
  // Qwen4：128k + q8 + 识图 + 内置 MTP 实测进程 26.4 GiB，256k 溢出（28.5 GiB）
  'qwen4-35b-a3b': { w: 22528, perK: { q8_0: 22, q8q4: 17, q4_0: 12, f16: 42 }, vision: 1130, mtp: 600, dflash: 0, speed: { decode: 131, prefill: 5000, ttft: 0.18 }, loadSec: 13 },
  'qwen4-35b-a3b-heretic': { w: 23388, perK: { q8_0: 22, q8q4: 17, q4_0: 12, f16: 42 }, vision: 1130, mtp: 600, dflash: 0, speed: { decode: 130, prefill: 5000, ttft: 0.18 }, loadSec: 14 },
};
const fitOf = (id) => FIT[id] || FIT['qwen3.8-9b'];
const accRes = (bad = []) => [
  { id: 'tool', title: '调一次工具', pass: !bad.includes('tool'), note: bad.includes('tool') ? '没按要求调工具，直接编了一个结果' : '', ms: 3100 },
  { id: 'think-on', title: '思考开着答一道题', pass: true, ms: 8200 },
  { id: 'think-off', title: '思考关着答一道题', pass: !bad.includes('think-off'), note: bad.includes('think-off') ? '关了思考还在输出 <think>：模板没认关闭写法' : '', ms: 2400 },
  { id: 'needle', title: '长文里找暗号（64k）', pass: !bad.includes('needle'), note: bad.includes('needle') ? '没找到暗号：上下文可能被截断' : '', ms: 21500 },
  { id: 'zh', title: '写一段中文', pass: true, ms: 4600 },
];
const cl = (v) => (v === undefined ? undefined : clone(v));

// ═══ 部署 ═══
// 一个模型 = 一份权重（对外一个名字、一套思考写法和采样、一组去向）；部署 = 用哪个引擎、哪份文件、什么启动参数去跑它，外加实测。
// 一个模型可以有几份部署，同一时间用一份（active）。M.models 里每个模型的顶层字段就是在用那份部署
// （老代码照旧读 m.kind / m.engine / m.launch / m.files / m.meta.bench），别的部署存在 m.deps 里；换的时候先把顶层存回去，再把要换的那份铺上来。
const DEP_KEYS = ['kind', 'engine', 'build', 'files', 'fileList', 'launch', 'strata', 'spd', 'userTuned', 'addedAt', 'demo'];
const DEP_META = ['quant', 'sizeBytes', 'bench', 'calib', 'accepted', 'ramGB', 'mtpBuiltin'];
function saveTop(m) {
  const d = m.deps?.find((x) => x.id === m.active);
  if (!d) return;
  for (const k of DEP_KEYS) d[k] = cl(m[k]);
  d.meta = {};
  for (const k of DEP_META) if (m.meta[k] !== undefined) d.meta[k] = cl(m.meta[k]);
}
function loadTop(m, id) {
  const d = m.deps.find((x) => x.id === id);
  for (const k of DEP_KEYS) { if (d[k] !== undefined) m[k] = cl(d[k]); else delete m[k]; }
  for (const k of DEP_META) { if (d.meta?.[k] !== undefined) m.meta[k] = cl(d.meta[k]); else delete m.meta[k]; }
  m.active = id;
}
function mkModel(base, deps, active) {
  const m = { addedAt: now(), updatedAt: now(), ...base, meta: { ...(base.meta || {}) }, deps, active: active || deps[0].id };
  loadTop(m, m.active);
  return m;
}
const engOf = (id) => M.engines.find((e) => e.id === id);
const depLabel = (d) => { const e = engOf(d.engine); return d.kind === 'llamacpp' ? `llama.cpp ${e?.version || ''}` : d.kind === 'strata' ? `Strata ${e?.version || ''}` : ''; };

// —— Qwen3.8 27B：只有 llama.cpp（strata scan：「Strata does not know this model」）——
const D27 = 'E:\\LLM\\models\\Qwen3.8-27B\\';
const q27 = () => mkModel({
  id: 'qwen3.8-27b', label: 'Qwen3.8 27B', agents: ['dimensio'], aliases: [], sampling: { ...QWEN_SAMP }, thinking: QWEN_THINK('xhigh'), maxOut: 32768,
  meta: { arch: 'qwen35', params: '27B', ctxTrain: 262144, source: { hub: 'migrate', repo: 'unsloth/Qwen3.8-27B-GGUF', official: false, checkedAt: now() - 3600e3 }, template: { same: true, checkedAt: now() - 3600e3 } },
  tryOn: { engine: 'strata-0.2.28', status: 'no' },
}, [{
  id: 'llamacpp', kind: 'llamacpp', engine: 'llamacpp-b11435-cuda', build: 'UD-Q4_K_XL', addedAt: '10-06',
  files: { model: D27 + 'Qwen3.8-27B-UD-Q4_K_XL.gguf', mmproj: D27 + 'mmproj-F16.gguf', draft: D27 + 'MTP\\mtp-Qwen3.8-27B-Q4_0.gguf', dflash: D27 + 'DFlash\\Qwen3.8-27B-DFlash2-Q4_K_M.gguf' },
  fileList: [
    { role: '权重', path: D27 + 'Qwen3.8-27B-UD-Q4_K_XL.gguf', gb: 17.6 },
    { role: '识图模块', path: D27 + 'mmproj-F16.gguf', gb: 0.93 },
    { role: 'MTP 头', path: D27 + 'MTP\\mtp-Qwen3.8-27B-Q4_0.gguf', gb: 1.37 },
    { role: '草稿模型', path: D27 + 'DFlash\\Qwen3.8-27B-DFlash2-Q4_K_M.gguf', gb: 1.06 },
  ],
  launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp', specN: 3, ngl: 999, parallel: 1, extra: '' },
  meta: { quant: 'UD-Q4_K_XL', sizeBytes: 21 * GiB, bench: { at: Date.parse('2026-12-03T22:31:00'), ttft: 420, prefill: 1880, decode: 107 }, calib: { vramMiB: 25497, loadMs: 11000 }, accepted: { at: now() - 7200e3, pass: true, results: accRes() } },
  spd: { ctxMax: 262144, ctxNote: '256k 要换 q4 缓存', zh: 99, think: null, prefill: 1880, vramGB: 24.9, ramGB: 3, loadSec: 11, diskGB: 21.0, at: '10-06' },
}]);

// —— Qwen4 35B-A3B：llama.cpp 跑 UD-Q4_K_M（128k 是上限）；Strata 0.2.28 跑 UD-Q4_K_XL（12-05 验证 256k）——
const Q4D = 'E:\\LLM\\models\\Qwen4-35B-A3B\\';
const Q4X = 'E:\\LLM\\models\\Qwen4-35B-A3B-UD-Q4_K_XL\\';
const Q4P = 'E:\\LLM\\models\\qwen4-35b-a3b\\prepared\\UD-Q4_K_XL\\';
const q4LlamaDep = () => ({
  id: 'llamacpp', kind: 'llamacpp', engine: 'llamacpp-b12977-cuda', build: 'UD-Q4_K_M', addedAt: '12-05',
  files: { model: Q4D + 'Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf', mmproj: Q4D + 'mmproj-BF16.gguf' },
  fileList: [
    { role: '权重', path: Q4D + 'Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf', gb: 23.7 },
    { role: 'n-gram 表', path: Q4D + 'Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf', gb: 11.5, note: '放内存', same: 'q4-ple' },
    { role: 'MTP 头', path: Q4D + 'Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf', note: '在权重文件里' },
    { role: '识图模块', path: Q4D + 'mmproj-BF16.gguf', gb: 0.9, same: 'q4-mmproj' },
  ],
  launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp', specN: 2, ngl: 999, parallel: 1, extra: '' },
  meta: { quant: 'UD-Q4_K_M', sizeBytes: 36.1 * GiB, mtpBuiltin: true, bench: { at: now() - 150 * 60e3, ttft: 175, prefill: 5000, decode: 131 }, calib: { vramMiB: 27074, loadMs: 12615 } },
  spd: { ctxMax: 131072, ctxNote: '256k 会溢出', zh: 131, think: 204, prefill: 5000, vramGB: 26.4, ramGB: 23, loadSec: 13, diskGB: 23.7, at: '12-05' },
});
const q4StrataDep = () => ({
  id: 'strata', kind: 'strata', engine: 'strata-0.2.28', build: 'UD-Q4_K_XL', addedAt: '12-05',
  files: { model: Q4X + 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', mmproj: Q4X + 'mmproj-BF16.gguf' },
  fileList: [
    { role: '权重', path: Q4X + 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf', gb: 24.7 },
    { role: 'n-gram 表', path: Q4X + 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf', gb: 11.5, note: '放内存', same: 'q4-ple' },
    { role: '识图模块', path: Q4X + 'mmproj-BF16.gguf', gb: 0.9, same: 'q4-mmproj' },
    { role: '引擎视图', path: Q4P + 'trunk40.gguf', gb: 24.1, note: 'Strata 准备的', prep: true },
    { role: '专家打包', path: 'E:\\LLM\\packs\\qwen4-35b-a3b-ud-q4_k_xl', gb: 0.9, note: 'Strata 准备的', prep: true },
  ],
  launch: { ctx: 262144, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
  strata: { family: 'qwen4-35b-a3b', model: 'ud-q4_k_xl' },
  meta: { quant: 'UD-Q4_K_XL', sizeBytes: 37.1 * GiB, bench: { at: now() - 40 * 60e3, prefill: 6917, decode: 183 }, calib: { vramMiB: 26520, loadMs: 45000 } },
  spd: { ctxMax: 1048576, zh: 183, think: 197, prefill: 6900, vramGB: 25.9, ramGB: 40, loadSec: 45, diskGB: 24.7, prepGB: 25.0, at: '12-05', deep: '22.5 万字深处还有 157–166 tok/s' },
});
const q4 = () => mkModel({
  id: 'qwen4-35b-a3b', label: 'Qwen4 35B-A3B', agents: [...ALL4], aliases: [], sampling: { ...QWEN_SAMP }, thinking: QWEN4_THINK(), maxOut: 32768,
  meta: { arch: 'qwen4_moe', params: '35B-A3B', ctxTrain: 1048576, source: { hub: 'modelscope', repo: 'unsloth/Qwen4-35B-A3B-GGUF', official: false, checkedAt: now() - 3 * 3600e3 }, template: { same: true, checkedAt: now() - 5 * 3600e3 } },
  // 今天上午的样子：只有 llama.cpp 那份；Strata 不认 UD-Q4_K_M（scan：not checked against a published file），要补 UD-Q4_K_XL 的第一片
  tryOn: { engine: 'strata-0.2.28', status: 'ok', kind: 'try', build: 'UD-Q4_K_XL',
    files: [
      { t: '第一片 UD-Q4_K_XL', gb: 24.7, st: 'dl', s: '要下载 · ModelScope unsloth/Qwen4-35B-A3B-GGUF' },
      { t: '第二片（n-gram 表）', gb: 11.5, st: 'share', s: '和 llama.cpp 那份是同一个文件（sha256 对过）：建硬链接共用，不另占空间' },
      { t: '识图模块', gb: 0.9, st: 'share', s: '同上，共用' },
      { t: '引擎视图', gb: 24.1, st: 'prep', s: '第一次加载前 Strata 自己准备（约 4 分钟，只做一次）' },
    ],
    why: 'Strata 只认它清单里的文件（按 sha256 核）。llama.cpp 那份 UD-Q4_K_M 不在清单里，UD-Q4_K_XL 在；两份的第二片和识图模块一模一样，所以只补第一片。',
    est: { ctxMax: 1048576, zh: null, prefill: null, vramGB: 26, ramGB: 40, loadSec: 45, diskGB: 24.7, prepGB: 25.0 },
    launch: { ctx: 262144, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
    result: q4StrataDep,
  },
}, SC === 'before' ? [q4LlamaDep()] : [q4StrataDep(), q4LlamaDep()], SC === 'before' ? 'llamacpp' : 'strata');

// —— Qwen4 Heretic：改过 40 个张量的 UD-Q4_K_XL。strata scan：按大小认作 UD-Q4_K_XL、ready to start（没真跑过）——
const Q4H = 'E:\\LLM\\models\\Qwen4-35B-A3B-Heretic\\';
const hereticStrataDep = () => ({
  id: 'strata', kind: 'strata', engine: 'strata-0.2.28', build: 'UD-Q4_K_XL', addedAt: '刚刚', demo: true,
  files: { model: Q4H + 'Qwen4-35B-A3B-Uncensored-Heretic-UD-Q4_K_XL-00001-of-00002.gguf', mmproj: Q4H + 'mmproj-BF16.gguf' },
  fileList: [
    { role: '权重', path: Q4H + 'Qwen4-35B-A3B-Uncensored-Heretic-UD-Q4_K_XL-00001-of-00002.gguf', gb: 24.7, same: 'q4h-w' },
    { role: 'n-gram 表', path: Q4H + 'Qwen4-35B-A3B-Uncensored-Heretic-UD-Q4_K_XL-00002-of-00002.gguf', gb: 11.5, note: '放内存', same: 'q4-ple' },
    { role: '识图模块', path: Q4H + 'mmproj-BF16.gguf', gb: 0.9, same: 'q4-mmproj' },
    { role: '引擎视图', path: 'E:\\LLM\\models\\qwen4-35b-a3b\\prepared\\heretic\\trunk40.gguf', gb: 24.1, note: 'Strata 准备的', prep: true },
  ],
  launch: { ctx: 262144, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
  strata: { family: 'qwen4-35b-a3b', model: 'ud-q4_k_xl', custom: 'heretic' },
  meta: { quant: 'UD-Q4_K_XL', sizeBytes: 37.1 * GiB, bench: { at: now(), prefill: 6810, decode: 181 }, calib: { vramMiB: 26560, loadMs: 46000 } },
  spd: { ctxMax: 1048576, zh: 181, think: 196, prefill: 6800, vramGB: 25.9, ramGB: 40, loadSec: 46, diskGB: 0, prepGB: 24.1, at: '刚刚' },
});
const heretic = () => mkModel({
  id: 'qwen4-35b-a3b-heretic', label: 'Qwen4 35B-A3B Heretic 无审查', agents: [...ALL4], aliases: [], sampling: { ...QWEN_SAMP }, thinking: QWEN4_THINK(), maxOut: 32768,
  meta: { arch: 'qwen4_moe', params: '35B-A3B', ctxTrain: 1048576, source: { hub: 'huggingface', repo: 'OS-Software/Qwen4-35B-A3B-Uncensored-Heretic-GGUF', official: false, checkedAt: now() - 4 * 3600e3 }, template: { same: true, checkedAt: now() - 4 * 3600e3 } },
  tryOn: { engine: 'strata-0.2.28', status: 'ok', kind: 'try', build: 'UD-Q4_K_XL', demo: true,
    files: [
      { t: '第一片', gb: 24.7, st: 'ok', s: '按文件大小认作 UD-Q4_K_XL。Heretic 改过 40 个张量，不是 Strata 发布过的文件：能起来，但没人验证过' },
      { t: '第二片（n-gram 表）', gb: 11.5, st: 'ok', s: '和原版是同一个文件' },
      { t: '识图模块', gb: 0.9, st: 'ok', s: '和原版是同一个文件' },
      { t: '引擎视图', gb: 24.1, st: 'prep', s: '第一次加载前 Strata 自己准备（约 4 分钟，只做一次）' },
    ],
    why: 'strata scan 扫过这个文件夹：ready to start。文件一个都不用下，也不改动。',
    est: { ctxMax: 1048576, zh: '约 180 tok/s', prefill: '约 6,800', vramGB: 26, ramGB: 40, loadSec: 45, diskGB: 0, prepGB: 24.1, basis: '按 Qwen4 35B-A3B 在 Strata 上的实测估' },
    launch: { ctx: 262144, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
    result: hereticStrataDep,
  },
}, [{
  id: 'llamacpp', kind: 'llamacpp', engine: 'llamacpp-b12977-cuda', build: 'UD-Q4_K_XL', addedAt: '12-05',
  files: { model: Q4H + 'Qwen4-35B-A3B-Uncensored-Heretic-UD-Q4_K_XL-00001-of-00002.gguf', mmproj: Q4H + 'mmproj-BF16.gguf' },
  fileList: [
    { role: '权重', path: Q4H + 'Qwen4-35B-A3B-Uncensored-Heretic-UD-Q4_K_XL-00001-of-00002.gguf', gb: 24.7, same: 'q4h-w' },
    { role: 'n-gram 表', path: Q4H + 'Qwen4-35B-A3B-Uncensored-Heretic-UD-Q4_K_XL-00002-of-00002.gguf', gb: 11.5, note: '放内存', same: 'q4-ple' },
    { role: 'MTP 头', path: Q4H + 'Qwen4-35B-A3B-Uncensored-Heretic-UD-Q4_K_XL-00001-of-00002.gguf', note: '在权重文件里' },
    { role: '识图模块', path: Q4H + 'mmproj-BF16.gguf', gb: 0.9, same: 'q4-mmproj' },
  ],
  launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp', specN: 2, ngl: 999, parallel: 1, extra: '' },
  meta: { quant: 'UD-Q4_K_XL', sizeBytes: 37.1 * GiB, mtpBuiltin: true, calib: { vramMiB: 27934, loadMs: 13516 } },
  spd: { ctxMax: 131072, ctxNote: '256k 会溢出', zh: null, think: null, prefill: null, vramGB: 27.3, ramGB: 23, loadSec: 14, diskGB: 24.7, at: '12-05' },
}]);

// —— Qwen3.8 Flash-Next 125B：旧版 Strata 0.2.1 上的两份（同一份权重的两种量化，以前在菜单里是两个模型）——
const DS = 'E:\\Strata-data\\';
const FN_MMPROJ = DS + 'models\\mmproj-Qwen3.8-Flash-Next-BF16.gguf';
const fnIq3s = () => ({
  id: 'iq3s', kind: 'strata', engine: 'strata', build: 'GSQ-RCO IQ3_S', addedAt: '10-06',
  files: { model: DS + 'models\\IQ3_S\\Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00001-of-00002.gguf' },
  fileList: [
    { role: '权重', path: DS + 'models\\IQ3_S\\Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00001-of-00002.gguf', gb: 54.8 },
    { role: 'n-gram 表', path: DS + 'models\\IQ3_S\\Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00002-of-00002.gguf', gb: 28.8, note: '放内存' },
    { role: '识图模块', path: FN_MMPROJ, gb: 0.9, same: 'fn-mmproj' },
    { role: 'MTP 草稿层', path: DS + 'mtp\\rt', gb: 1.9 },
  ],
  launch: { ctx: 131072, kv: 'int8', stream: true, vision: true },
  strata: { variant: 'iq3_s', config: 'strata-flash.json' },
  meta: { quant: 'GSQ-RCO IQ3_S', sizeBytes: 86.4 * GiB, ramGB: 49.8, bench: { at: Date.parse('2026-11-07T03:12:00'), ttft: 900, prefill: 5450, decode: 141 }, calib: { loadMs: 69000 } },
  spd: { ctxMax: 262144, zh: 141, think: null, prefill: 5450, vramGB: 29.0, ramGB: 52, loadSec: 69, diskGB: 86.4, at: '10-06' },
});
const fnNvfp4 = () => ({
  id: 'nvfp4', kind: 'strata', engine: 'strata', build: 'NVFP4（QAD）', addedAt: '11-07',
  files: { model: DS + 'models\\nvidia--Qwen3.8-Flash-Next-FP4-Local\\prepared\\pack' },
  fileList: [
    { role: '权重', path: DS + 'models\\nvidia--Qwen3.8-Flash-Next-FP4-Local\\prepared\\pack', gb: 96.4 },
    { role: '稠密层', path: DS + 'models\\nvidia--Qwen3.8-Flash-Next-FP4-Local\\prepared\\dense.gguf', gb: 3.1 },
    { role: '识图模块', path: FN_MMPROJ, gb: 0.9, same: 'fn-mmproj' },
  ],
  launch: { ctx: 131072, kv: 'int8', stream: true, vision: true },
  strata: { variant: 'nvfp4', config: 'strata-nvfp4.json' },
  meta: { quant: 'NVFP4', sizeBytes: 100.4 * GiB, ramGB: 68, calib: { loadMs: 58000 } },
  spd: { ctxMax: 262144, zh: 60, zhNote: '只测过冷启动', think: null, prefill: null, vramGB: 29.0, ramGB: 68, loadSec: 58, diskGB: 99.5, at: '11-07' },
});
const fnNewDep = () => ({
  id: 'iq3s-new', kind: 'strata', engine: 'strata-0.2.28', build: 'GSQ-RCO IQ3_S', addedAt: '刚刚', demo: true,
  files: { model: DS + 'models\\IQ3_S\\Qwen3.8-Flash-Next-GSQ-RCO-IQ3_S-00001-of-00002.gguf' },
  fileList: fnIq3s().fileList.map((f) => ({ ...f, same: f.same || `fn-${f.role}` })),
  launch: { ctx: 131072, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
  strata: { family: 'qwen', model: 'iq3_s' },
  meta: { quant: 'GSQ-RCO IQ3_S', sizeBytes: 86.4 * GiB, ramGB: 62, bench: { at: now(), prefill: 4100, decode: 118 }, calib: { loadMs: 96000 } },
  spd: { ctxMax: 524288, zh: 118, think: null, prefill: 4100, vramGB: 29.4, ramGB: 70, loadSec: 96, diskGB: 0, at: '刚刚', lowRam: true },
});
const flash = () => mkModel({
  id: 'qwen3.8-flash-next', label: 'Qwen3.8 Flash-Next 125B', agents: [...ALL4], aliases: ['strata-flash-iq3s', 'strata-flash-nvfp4', 'strata-orca'], sampling: { ...QWEN_SAMP }, thinking: QWEN_THINK('medium'), maxOut: 32768,
  meta: { arch: 'qwen4_exp', params: '125B-A6B', ctxTrain: 262144, source: { hub: 'modelscope', repo: 'ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF', official: true }, template: { same: true, checkedAt: now() - 86400e3 } },
  tryOn: { engine: 'strata-0.2.28', status: 'ok', kind: 'migrate', from: 'iq3s', build: 'GSQ-RCO IQ3_S', demo: true,
    files: [
      { t: '权重和 n-gram 表', gb: 83.6, st: 'ok', s: '新版认得这份（strata models list 里有）：文件不动，只另写一份新版的启动配置' },
      { t: '识图模块', gb: 0.9, st: 'ok', s: '同一个文件' },
    ],
    warn: '新版估这份要约 93 GB 内存，现在空着约 72 GB：它会自动换成低内存模式，一部分专家从固态硬盘读，可能比旧版慢。',
    why: '旧版那份照旧能用；新版这份试完对比一下，再决定改不改用。',
    est: { ctxMax: 524288, zh: null, prefill: null, vramGB: 29, ramGB: '约 72 GB（低内存模式）', loadSec: '约 1.5 分钟', diskGB: 0 },
    launch: { ctx: 131072, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
    result: fnNewDep,
  },
}, [fnIq3s(), fnNvfp4()], 'iq3s');
// —— Orca：Flash-Next 的无审查改版（另一份权重，所以是另一个模型）——
const orcaNewDep = () => ({
  id: 'iq3xxs-new', kind: 'strata', engine: 'strata-0.2.28', build: 'IQ3_XXS', addedAt: '刚刚', demo: true,
  files: { model: DS + 'models\\orca\\Qwen3.8-Flash-Next-Uncensored-IQ3_XXS-00001-of-00002.gguf' },
  fileList: [
    { role: '权重', path: DS + 'models\\orca\\Qwen3.8-Flash-Next-Uncensored-IQ3_XXS-00001-of-00002.gguf', gb: 44.6, same: 'orca-1' },
    { role: '权重', path: DS + 'models\\orca\\Qwen3.8-Flash-Next-Uncensored-IQ3_XXS-00002-of-00002.gguf', gb: 40.6, same: 'orca-2' },
    { role: '识图模块', path: DS + 'models\\orca\\mmproj-Qwen3.8-Flash-Next-Uncensored-F16.gguf', gb: 0.9, same: 'orca-mm' },
  ],
  launch: { ctx: 131072, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
  strata: { family: 'qwen', model: 'orca' },
  meta: { quant: 'IQ3_XXS', sizeBytes: 86.1 * GiB, ramGB: 60, bench: { at: now(), prefill: 4300, decode: 98 }, calib: { loadMs: 92000 } },
  spd: { ctxMax: 524288, zh: 98, think: null, prefill: 4300, vramGB: 29.4, ramGB: 68, loadSec: 92, diskGB: 0, at: '刚刚', lowRam: true },
});
const orca = () => mkModel({
  id: 'qwen3.8-flash-next-orca', label: 'Qwen3.8 Flash-Next 125B Orca 无审查', agents: [...ALL4], aliases: ['strata-orca-iq3xxs'], sampling: { ...QWEN_SAMP }, thinking: QWEN_THINK('medium'), maxOut: 32768,
  meta: { arch: 'qwen4_exp', params: '125B-A6B', ctxTrain: 262144, source: { hub: 'huggingface', repo: 'OrcaRouter/Qwen3.8-Flash-Next-Uncensored-GGUF', official: false }, template: { same: true, checkedAt: now() - 5 * 86400e3 } },
  tryOn: { engine: 'strata-0.2.28', status: 'ok', kind: 'migrate', from: 'iq3xxs', build: 'IQ3_XXS', demo: true,
    files: [{ t: '两片权重', gb: 85.2, st: 'ok', s: 'strata scan：ready to start（不是官方发布的文件，按结构认的）' }, { t: '识图模块', gb: 0.9, st: 'ok', s: '同一个文件' }],
    warn: '新版估这份要约 93 GB 内存，现在空着约 72 GB：会自动换成低内存模式，可能比旧版慢。',
    why: '旧版那份照旧能用；新版这份试完对比一下，再决定改不改用。',
    est: { ctxMax: 524288, zh: null, prefill: null, vramGB: 29, ramGB: '约 72 GB（低内存模式）', loadSec: '约 1.5 分钟', diskGB: 0 },
    launch: { ctx: 131072, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
    result: orcaNewDep,
  },
}, [{
  id: 'iq3xxs', kind: 'strata', engine: 'strata', build: 'IQ3_XXS', addedAt: '10-05',
  files: { model: DS + 'models\\orca\\Qwen3.8-Flash-Next-Uncensored-IQ3_XXS-00001-of-00002.gguf' },
  fileList: [
    { role: '权重', path: DS + 'models\\orca\\Qwen3.8-Flash-Next-Uncensored-IQ3_XXS-00001-of-00002.gguf', gb: 44.6, same: 'orca-1' },
    { role: '权重', path: DS + 'models\\orca\\Qwen3.8-Flash-Next-Uncensored-IQ3_XXS-00002-of-00002.gguf', gb: 40.6, same: 'orca-2' },
    { role: '识图模块', path: DS + 'models\\orca\\mmproj-Qwen3.8-Flash-Next-Uncensored-F16.gguf', gb: 0.9, same: 'orca-mm' },
  ],
  launch: { ctx: 131072, kv: 'int8', stream: true, vision: true },
  strata: { variant: 'orca', config: 'strata-orca.json' },
  meta: { quant: 'IQ3_XXS', sizeBytes: 86.1 * GiB, ramGB: 49.8, bench: { at: Date.parse('2026-10-06T21:40:00'), ttft: 1100, prefill: 4900, decode: 107 }, calib: { loadMs: 68000 } },
  spd: { ctxMax: 262144, zh: 107, think: null, prefill: 4900, vramGB: 29.0, ramGB: 52, loadSec: 68, diskGB: 86.1, at: '10-06' },
}]);
// 图像模型（第二轮）：Studio 原来那份本机部署，迁移进来。只有一种跑法，不分部署
const IMG = P.get('img') || '';
const IMG_HOME = 'E:\\LLM\\qwen-image-2.1';
const imageModel = () => ({
  id: 'qwen-image-2.1-local', label: 'Qwen Image 2.1', kind: 'image', engine: 'qwen-image',
  image: { home: IMG_HOME, port: 8190 },
  launch: { dtype: 'bfloat16', offload: 'model', vaeTiling: true, vaeTileSize: 256, tf32: true, cpuThreads: 8 },
  agents: ['studio'], aliases: [], canDeleteFiles: P.get('imgdel') === '1',
  meta: { sizeBytes: 31.2 * GiB, source: { hub: P.get('imgdel') === '1' ? 'install' : 'migrate' }, calib: { loadMs: 48000 } },
  addedAt: now(), updatedAt: now(),
});

// Strata 自己的清单（strata_control 里的 FAMILIES / qwen4_family / hy4_family，大小照它写的）
const CATALOG = () => [
  { k: 'qwen4-35b-a3b', title: 'Qwen4 35B-A3B', sub: '35B 混合专家，每次只算 3B；原生 1M 上下文', model: 'qwen4-35b-a3b', builds: [
    { k: 'ultra', title: 'Strata Ultra', by: 'Strata 官方包', gb: 51.1, parts: '28.1 GB 主包 + 21.8 GB n-gram 表（Q8，内存够时用它）+ MTP 与识图 1.3 GB', fit: '32 GB 显卡用这档' },
    { k: 'balanced', title: 'Strata Balanced', by: 'Strata 官方包', gb: 45.6, fit: '24 GB 显卡' },
    { k: 'compact', title: 'Strata Compact', by: 'Strata 官方包', gb: 34.5, fit: '12 GB 显卡' },
    { k: 'ud-q4_k_xl', title: 'UD-Q4_K_XL', by: 'Unsloth GGUF', gb: 36.2, have: 'qwen4-35b-a3b' },
    { k: 'ud-iq4_xs', title: 'UD-IQ4_XS', by: 'Unsloth GGUF', gb: 32.0, fit: '整个放得进 24 GB 显卡，快一些' },
  ] },
  { k: 'flash-next', title: 'Qwen3.8 Flash-Next 125B', sub: '125B 混合专家，每次算 6B；专家放内存，显卡当缓存', model: 'qwen3.8-flash-next', builds: [
    { k: 'iq3_s', title: 'IQ3_S', by: 'ISTA-DASLab', gb: 83.6, fit: '质量最好；要 64 GB 以上内存', have: 'qwen3.8-flash-next' },
    { k: 'iq3_xxs', title: 'IQ3_XXS', by: 'ISTA-DASLab', gb: 75.8 },
    { k: 'q2_0', title: 'Q2_0', by: 'ISTA-DASLab', gb: 66.4, fit: '最快、最省' },
    { k: 'nvfp4-qad', title: 'NVFP4（QAD）', by: 'NVIDIA', gb: 99.5, have: 'qwen3.8-flash-next' },
  ] },
  { k: 'qwen36', title: 'Qwen3.6 35B-A3B', sub: 'Qwen4 的上一代，同样的分词', builds: [
    { k: 'ud-q4_k_xl', title: 'UD-Q4_K_XL', by: 'Unsloth GGUF', gb: 22.9 },
    { k: 'ud-q6_k_xl', title: 'UD-Q6_K_XL', by: 'Unsloth GGUF', gb: 32.6 },
    { k: 'q8_0', title: 'Q8_0', by: 'Unsloth GGUF', gb: 37.8 },
  ] },
  { k: 'hy4', title: '腾讯 Hy4-Flash', sub: '220B 混合专家，每次算 12B；一次只答一条请求', builds: [
    { k: 'sq-64', title: 'SQ-64', by: 'Strata 官方包', gb: 62.0, fit: '给 64 GB 内存的电脑' },
    { k: 'sq-96', title: 'SQ-96', by: 'Strata 官方包', gb: 89.6, fit: '给 96 GB 内存：这台空着的不够，会从固态硬盘读一部分，慢', warn: true },
    { k: 'sq-128', title: 'SQ-128', by: 'Strata 官方包', gb: 113.7, no: '要 128 GB 内存' },
  ] },
];

const at = (min) => now() - min * 60e3;
const RQ = (t, who, sub, model, dep, inT, outT, pf, sp, d, load) => ({ t: at(t), who, sub: !!sub, model, dep, inT, outT, pfTps: pf, genTps: sp, ttftMs: 420, durMs: d * 1000, queueMs: 0, loadMs: (load || 0) * 1000, status: 200 });
const Q4S = SC === 'before' ? 'llama.cpp b12977' : 'Strata 0.2.28';
const REQS = [
  ...(SC === 'before' ? [] : [
    RQ(3, 'claude', 0, 'qwen4-35b-a3b', Q4S, 226000, 569, 6770, 166, 36.8),
    RQ(9, 'claude', 0, 'qwen4-35b-a3b', Q4S, 31200, 1840, 6900, 181, 14.8),
    RQ(14, 'codex', 0, 'qwen4-35b-a3b', Q4S, 27400, 920, 6850, 183, 9.1),
    RQ(21, 'dimensio', 1, 'qwen4-35b-a3b', Q4S, 19800, 2210, 6800, 179, 59.3, 45),
  ]),
  RQ(64, 'dimensio', 0, 'qwen4-35b-a3b', 'llama.cpp b12977', 27100, 640, 4300, 158, 10.6),
  RQ(81, 'claude', 0, 'qwen4-35b-a3b', 'llama.cpp b12977', 26900, 1220, 4300, 160, 26.2, 13),
  RQ(170, 'dimensio', 0, 'qwen3.8-27b', 'llama.cpp b11435', 21400, 920, 1880, 104, 24.1, 11),
  RQ(195, 'dimensio', 1, 'qwen3.8-27b', 'llama.cpp b11435', 9800, 640, 1910, 107, 7.4),
];
if (IMG !== 'none' && IMG !== 'found') REQS.splice(Math.min(4, REQS.length), 0, { t: at(120), who: 'studio', sub: false, model: 'qwen-image-2.1-local', kind: 'image', count: 2, width: 1328, height: 1328, steps: 40, durMs: 96400, queueMs: 0, loadMs: 47000, status: 200 });

// ═══ 场景 ═══
// now：Qwen4 已经接好两份部署、在跑 Strata 那份；before：今天上午——只有旧版 Strata、Qwen4 只有 llama.cpp 那份
const M = {
  gpu: P.get('gpu') === '0' ? null : clone(GPU), ram: { ...RAM }, engines: ENGINES(), currentEngine: 'llamacpp-b12977-cuda', strataDefault: SC === 'before' ? 'strata' : 'strata-0.2.28',
  models: [q27(), flash(), orca(), ...(IMG === 'none' || IMG === 'found' ? [] : [imageModel()]), q4(), heretic()],
  policy: { autoLoad: true, autoSwitch: true, idleMinutes: 60, queueMaxMinutes: 10, routerPort: 8090, members: false, modelDir: 'E:\\LLM\\models' },
  current: { id: 'qwen4-35b-a3b', phase: 'on', pct: 1, reason: 'request', by: SC === 'before' ? 'dimensio' : 'claude', since: now() - 3600e3 },
  queue: null, lastUse: { who: SC === 'before' ? 'dimensio' : 'claude', at: now() - 140e3 },
  reqs: REQS.slice(), today: { n: SC === 'before' ? 9 : 41, inT: SC === 'before' ? 212000 : 1120000, outT: SC === 'before' ? 9400 : 52000 },
  downloads: [], quickstart: null, notices: [], multiUser: P.get('multi') === '1',
  dirs: ['E:\\LLM\\models'], llamaLatest: null, install: null,
  gen: null, imgInst: { state: 'idle', pct: 0, note: '', logTail: [], error: '' }, imgFound: IMG === 'found',
  strataLatest: null, q4Engine: SC !== 'before', testing: null,
};
if (IMG === 'none') M.engines = M.engines.filter((e) => e.kind !== 'qwen-image');
if (SC === 'before') {
  M.notices = [{ id: 'strata-new', level: 'info', text: 'Strata 出了官方发行版 0.2.28（12-05）：装好后插件能管它的版本和更新，Qwen4 35B-A3B 也能用它跑', action: { label: '去看看', open: 'engine:strata' } }];
  M.strataLatest = { ...STRATA_LATEST, newer: true };
}
if (SC === 'fresh') {
  M.engines = []; M.currentEngine = null; M.models = []; M.current = null; M.lastUse = null; M.reqs = []; M.today = { n: 0, inT: 0, outT: 0 };
}

// ═══ 派生：显存估算、快照 ═══
const otherMiB = () => (M.gpu ? M.gpu.others.reduce((s, o) => s + o.mib, 0) : 0);
const availMiB = () => (M.gpu ? M.gpu.totalMiB - otherMiB() : 0);
const ramAvail = () => M.ram.totalGB - M.ram.otherGB;
// 新版 Strata（0.2.28）：显存里是主干 + 专家缓存（自动用满剩下的显存，Qwen4 的 10240 个专家要 19.9 GiB）+ 最近 32k 的缓存；
// 整段上下文的缓存（int8 每 1k 约 10 MiB）、n-gram 表、专家的内存副本都在内存里——所以上下文开大，涨的是内存不是显存。
function est2(m, L) {
  const ctx = Number(L.ctx) || 262144;
  const kvK = L.kv === 'q4_0' ? 0.5 : L.kv === 'fp16' ? 2 : L.kv === 'k8v4' ? 0.75 : 1;
  const big = m.id?.startsWith('qwen3.8-flash-next');
  const fixed = { trunk: big ? 5200 : 4200, kv: (Math.min(ctx, 32768) / 1024) * 10.1 * kvK, vision: L.vision ? 920 : 0, mtp: Number(L.mtp) ? 720 : 0, par: Math.max(0, (Number(L.parallel) || 1) - 1) * 110 };
  const fixedSum = Object.values(fixed).reduce((a, b) => a + b, 0);
  const expertsMiB = big ? 61440 : 20398;
  const cache = Math.max(0, Math.min(expertsMiB, availMiB() - fixedSum - 512));
  const ram = big ? { experts: 50.3, ple: 28.8 * 0.93, kv: ((ctx / 1024) * 10.08 * kvK) / 1024, run: 6.5 } : { experts: 19.9, ple: 10.7, kv: ((ctx / 1024) * 10.08 * kvK) / 1024, run: 7.4 };
  const need = Object.values(ram).reduce((a, b) => a + b, 0);
  return { strata2: true, w: fixed.trunk + cache, kv: fixed.kv, vision: fixed.vision, spec: fixed.mtp, total: fixedSum + cache, cacheMiB: cache, expertsMiB, fixedMiB: fixedSum, availMiB: availMiB(), ram: { ...ram, needGB: need, availGB: ramAvail() } };
}
function est(m, L) {
  if (m.kind === 'image') { const total = L.offload === 'sequential' ? 9800 : 23600; return { w: total, kv: 0, vision: 0, spec: 0, total }; }
  if (m.kind === 'strata' && m.engine === 'strata-0.2.28') return est2(m, L);
  if (m.kind === 'strata') { const total = availMiB() - 420; return { w: total - 2600, kv: 1800, vision: L.vision ? 800 : 0, spec: 0, total }; }
  const f = fitOf(m.id || m.fitId);
  const kv = Math.round((f.perK[L.kv] || 44) * ((Number(L.ctx) || 131072) / 1024));
  const vision = L.vision ? f.vision : 0;
  const spec = L.spec === 'mtp' ? f.mtp : L.spec === 'dflash' ? f.dflash : 0;
  const ngl = Number(L.ngl ?? 999);
  const w = ngl >= 99 ? f.w : Math.round(f.w * Math.max(0.1, ngl / 64));
  return { w, kv, vision, spec, total: w + kv + vision + spec };
}
const verdict = (total) => { const s = availMiB() - total; return s >= 1500 ? 'ok' : s >= 0 ? 'tight' : 'over'; };
const ramOf = (m) => (m.kind === 'image' ? (m.launch.offload === 'sequential' ? 41 : 26)
  : m.kind === 'strata' && m.engine === 'strata-0.2.28' ? est2(m, m.launch).ram.needGB
    : m.kind === 'strata' ? (m.meta.ramGB || 50) + (m.launch.stream && m.launch.kv !== 'k8v4' ? (m.launch.ctx / 131072) * 1.8 : 0) : m.spd?.ramGB || 1.5);
const model = (id) => M.models.find((m) => m.id === id);
// 给页面的「再加一份部署」候选：引擎还没装就提示先装；已经有这个引擎的同一份文件了就不再列
function tryOnView(m) {
  const c = m.tryOn;
  if (!c) return null;
  if (c.status === 'no') return { engine: c.engine, status: 'no' };
  const has = (m.deps || []).some((d) => d.engine === c.engine && (c.kind !== 'migrate' || d.build === c.build));
  if (has) return null;
  const { result, ...rest } = c;
  if (!engOf(c.engine)) return { ...clone(rest), status: 'need-engine' };
  return clone(rest);
}
function view(m) {
  const v = clone(m);
  const cur = M.current;
  if (m.state === 'downloading' || m.state === 'missing') v.state = m.state;
  else if (cur?.id === m.id) v.state = cur.phase === 'loading' ? 'loading' : 'on';
  else v.state = 'off';
  v.missing = m.missing || [];
  v.est = { total: est(m, m.launch).total };
  if (m.deps) {
    saveTop(m);
    v.deploys = m.deps.map((d) => ({ ...clone(d), active: d.id === m.active, label: depLabel(d) }));
    v.engineLabel = depLabel(m);
    v.tryOn = tryOnView(m);
    delete v.deps;
  }
  return v;
}
function snap() {
  const cur = M.current && clone(M.current);
  if (cur) {
    const m0 = model(cur.id);
    // 试加载一份还没登记的部署时，显卡那一块照它的显存、内存画
    const m = m0 && M.testing?.modelId === m0.id ? { ...m0, ...M.testing.dep, meta: { ...m0.meta, ...M.testing.dep.meta } } : m0;
    if (m && cur.phase === 'on') {
      const self = est(m, m.launch).total;
      cur.selfMiB = Math.min(self, availMiB());
      cur.sharedMiB = Math.max(0, self - availMiB());
      cur.spillMiB = m.kind === 'strata' ? 0 : cur.sharedMiB;   // Strata 不会溢出：显存不够就少缓存几个专家
      cur.ramGB = ramOf(m);
    } else if (m) cur.ramGB = ramOf(m);
    if (m && cur.phase === 'on' && M.gen && M.gen.model === m.id) { const { model: _, ...g } = M.gen; cur.gen = g; }
    if (m0?.deps && !cur.depLabel) cur.depLabel = depLabel(m0);
  }
  const usedRam = M.ram.otherGB + (cur ? (cur.ramGB || 0) * (cur.phase === 'loading' ? cur.pct : 1) : 0);
  return {
    gpu: M.gpu ? { ...clone(M.gpu), usedMiB: otherMiB() + (cur?.selfMiB || 0) } : null,
    ram: { totalGB: M.ram.totalGB, usedGB: usedRam },
    current: cur, queue: M.queue && clone(M.queue), lastUse: M.lastUse,
    policy: { ...M.policy }, models: M.models.map(view), engines: clone(M.engines), currentEngine: M.currentEngine, strataDefault: M.strataDefault,
    downloads: clone(M.downloads), router: { url: `http://127.0.0.1:${M.policy.routerPort}/v1`, port: M.policy.routerPort, keyTail: '7f3a' },
    today: { ...M.today }, multiUser: M.multiUser, quickstart: M.quickstart && clone(M.quickstart), notices: clone(M.notices),
  };
}
const push = () => emit('state', snap());

// ═══ 加载、卸载、切换 ═══
let simTok = 0;
const loadSec = (m) => (m.meta?.calib?.loadMs ? m.meta.calib.loadMs / 1000 : fitOf(m.id).loadSec || 20);

// ═══ 出图（Media Studio 调 /image/<id>/generate 的样子）：读提示词 → 一步步采样 → 解码 → 存图 ═══
let genTok = 0;
async function gen({ count = 1, steps = 40, loop = false } = {}) {
  const id = 'qwen-image-2.1-local';
  const m = model(id);
  if (!m) return;
  const my = ++genTok;
  const t0 = now();
  if (!(M.current?.id === id && M.current.phase === 'on')) { if (!(await switchTo(id, 'request', 'studio'))) return; }
  for (let b = 0; b < count; b++) {
    M.gen = { model: id, who: 'studio', phase: 'encoding', step: 0, steps, batchIndex: b + 1, count };
    push(); await sleep(900); if (my !== genTok) return;
    for (let i = 1; i <= steps; i++) { M.gen.phase = 'sampling'; M.gen.step = i; push(); await sleep(260); if (my !== genTok) return; }
    M.gen.phase = 'decoding'; push(); await sleep(1100); if (my !== genTok) return;
    M.gen.phase = 'saving'; push(); await sleep(400); if (my !== genTok) return;
  }
  M.gen = null;
  addReq({ who: 'studio', model: id, kind: 'image', count, width: 1328, height: 1328, steps, inT: 0, outT: 0, durMs: now() - t0 });
  M.lastUse = { who: 'studio', at: now() };
  push();
  if (loop) { await sleep(2500); if (my === genTok) gen({ count: 2, steps, loop }); }
}

// ═══ 图像模型安装（install.ps1 的样子：建 venv → pip → 下权重，日志尾巴跟着走）═══
const IMG_LOG = [
  'Model home: {h} (about 33 GB)',
  'Creating venv…',
  'Collecting torch==2.9.1+cu130',
  'Collecting diffusers @ git+https://github.com/huggingface/diffusers',
  'Successfully installed accelerate-1.12.0 diffusers-0.36.0 torch-2.9.1+cu130 transformers-4.58.0',
  'Downloading Qwen/Qwen-Image-2.1 from ModelScope',
];
let imgTok = 0;
async function runImgInstall(home) {
  const my = ++imgTok;
  const I = M.imgInst = { state: 'run', pct: 0, note: '', logTail: [], error: '', home };
  const out = () => emit('install-image', { state: I.state, pct: I.pct, note: I.note, logTail: I.logTail.slice(-8), error: I.error });
  const log = (l) => { I.logTail.push(l.replace('{h}', home)); if (I.logTail.length > 40) I.logTail.shift(); };
  for (let i = 0; i < 5; i++) { await sleep(700); if (my !== imgTok) return; log(IMG_LOG[i]); I.pct = (i + 1) * 0.02; I.note = i < 1 ? '建 Python 环境' : '装依赖（torch、diffusers…）'; out(); }
  log(IMG_LOG[5]);
  const shards = 9;
  for (let i = 1; i <= 60; i++) {
    await sleep(160); if (my !== imgTok) return;
    const gb = (31.2 * i) / 60;
    I.pct = 0.1 + 0.9 * (i / 60);
    I.note = `下载权重 · ${gb.toFixed(1)} / 31.2 GB · 46 MB/s`;
    if (i % 7 === 0) log(`transformer/diffusion_pytorch_model-0000${Math.min(shards, Math.ceil(i / 7))}-of-0000${shards}.safetensors  ${(3.4).toFixed(1)} GB  ✓ sha256`);
    out();
  }
  log('Installed.');
  I.state = 'done'; I.pct = 1; I.note = '';
  M.imgFound = false;
  if (!model('qwen-image-2.1-local')) { M.models.push({ ...imageModel(), canDeleteFiles: true, image: { home, port: 8190 }, meta: { ...imageModel().meta, source: { hub: 'install' } } }); if (!M.engines.some((e) => e.kind === 'qwen-image')) M.engines.push(ENGINES()[3]); }
  out(); push();
}
async function doUnload() {
  if (!M.current) return true;
  const my = ++simTok;
  M.current.phase = 'unloading'; push();
  await sleep(800);
  if (my !== simTok) return false;
  M.current = null; push();
  return true;
}
async function doLoad(id, reason, by) {
  const m = model(id);
  const my = ++simTok;
  M.current = { id, phase: 'loading', pct: 0, reason, by: by || null, since: now() };
  push();
  const total = Math.min(6200, 900 + loadSec(m) * 70);
  for (let i = 1; i <= 30; i++) {
    await sleep(total / 30);
    if (my !== simTok) return false;
    const x = i / 30;
    M.current.pct = Math.min(0.95, 1 - Math.pow(1 - x, 1.6));
    push();
  }
  M.current = { id, phase: 'on', pct: 1, reason, by: by || null, since: now() };
  push();
  return true;
}
async function switchTo(id, reason, by) {
  if (M.current && M.current.id !== id) { if (!(await doUnload())) return false; }
  if (M.current?.id === id && M.current.phase === 'on') return true;
  return doLoad(id, reason, by);
}
const spdOf = (m) => (m.spd ? { decode: m.spd.zh || 100, prefill: m.spd.prefill || 3000, ttft: (m.spd.ttft || 400) / 1000 } : fitOf(m.id).speed);
function addReq(r) {
  if (!r.dep && r.model) { const m = model(r.model); if (m?.deps) r.dep = depLabel(m); }
  const rec = { t: now(), sub: false, ttftMs: 400, queueMs: 0, loadMs: 0, status: 200, ...r };
  M.reqs.unshift(rec);
  if (rec.status === 200) { M.today.n++; M.today.inT += rec.inT; M.today.outT += rec.outT; }
  emit('request', rec);
}
async function request(who, id) {
  const m = model(id);
  if (!m) throw err('没有这个模型');
  const sp = spdOf(m);
  const fake = () => ({ inT: Math.round(16000 + Math.random() * 9000), outT: Math.round(400 + Math.random() * 1600) });
  if (m.missing?.length) return addReq({ who, model: id, inT: 0, outT: 0, status: 502, error: '模型缺文件' });
  if (M.current?.id === id && M.current.phase === 'on') {
    await sleep(1100); const f = fake();
    addReq({ who, model: id, ...f, pfTps: sp.prefill, genTps: sp.decode - Math.round(Math.random() * 5), durMs: (f.inT / sp.prefill + f.outT / sp.decode) * 1000 });
    M.lastUse = { who, at: now() }; push(); return;
  }
  if (!M.policy.autoLoad) return addReq({ who, model: id, inT: 0, outT: 0, status: 409, error: '没加载（按需加载关着）' });
  const cur = M.current && model(M.current.id);
  if (cur && M.current.phase === 'on' && !M.policy.autoSwitch) return addReq({ who, model: id, inT: 0, outT: 0, status: 409, error: `本机在跑 ${cur.label}（自动切换关着）` });
  let queued = 0;
  if (cur && M.current.phase === 'on') {
    const my = ++simTok;
    const busyImg = !!(M.gen && M.gen.model === M.current?.id);
    M.queue = { who, to: id, busy: 1, busyWho: [busyImg ? 'studio' : 'dimensio'], busyImage: busyImg, since: now() };
    push();
    for (let i = 0; i < 40; i++) { await sleep(100); if (M.queue?.force || M.queue?.cancel || my !== simTok) break; }
    if (M.queue?.cancel) { M.queue = null; push(); return addReq({ who, model: id, inT: 0, outT: 0, status: 409, error: '你取消了切换' }); }
    const forced = M.queue?.force;
    queued = forced ? 4000 : 23000;
    const f = fake();
    addReq({ who: 'dimensio', model: cur.id, ...f, genTps: 104, pfTps: 1880, durMs: 9200, ...(forced ? { status: 499, error: '切换时被打断' } : {}) });
    M.queue = null;
  }
  if (!(await switchTo(id, 'request', who))) return;
  await sleep(900);
  const f = fake();
  addReq({ who, model: id, ...f, pfTps: sp.prefill, genTps: sp.decode - 3, durMs: loadSec(m) * 1000 + queued + (f.inT / sp.prefill + f.outT / sp.decode) * 1000, loadMs: loadSec(m) * 1000, queueMs: queued });
  M.lastUse = { who, at: now() };
  push();
}

// ═══ 下载 ═══
const REPO9B = {
  repo: 'unsloth/Qwen3.8-9B-GGUF', label: 'Qwen3.8 9B', arch: 'qwen35',
  quants: [{ q: 'Q4_K_M', files: ['Qwen3.8-9B-Q4_K_M.gguf'], gb: 5.62 }, { q: 'UD-Q4_K_XL', files: ['Qwen3.8-9B-UD-Q4_K_XL.gguf'], gb: 5.93 }, { q: 'Q5_K_M', files: ['Qwen3.8-9B-Q5_K_M.gguf'], gb: 6.58 }, { q: 'Q6_K', files: ['Qwen3.8-9B-Q6_K.gguf'], gb: 7.62 }, { q: 'Q8_0', files: ['Qwen3.8-9B-Q8_0.gguf'], gb: 9.79, rec: true }, { q: 'BF16', files: ['Qwen3.8-9B-BF16.gguf'], gb: 18.4 }],
  acc: [{ k: 'mmproj', role: '识图模块', path: 'mmproj-F16.gguf', gb: 0.88 }, { k: 'mtp', role: 'MTP 头', path: 'MTP/mtp-Qwen3.8-9B-Q8_0.gguf', gb: 0.61 }],
};
const SEARCH = {
  ms: [
    { repo: 'unsloth/Qwen3.8-27B-GGUF', note: '已添加：Qwen3.8 27B', added: 'qwen3.8-27b' },
    { repo: 'unsloth/Qwen3.8-9B-GGUF', note: '14 个文件 · 11-28 更新' },
    { repo: 'Qwen/Qwen3.8-9B-GGUF', note: '官方量化 · 6 个文件 · 11-26 更新', official: true },
    { repo: 'unsloth/Qwen3.8-Flash-Next-GGUF', note: '', warn: '125B MoE，最小的量化也要 52 GB：显存放不下，llama.cpp 得把专家放进内存，很慢。这个模型建议用 Strata 跑' },
  ],
  hf: [
    { repo: 'unsloth/Qwen3.8-27B-GGUF', note: '已添加：Qwen3.8 27B', added: 'qwen3.8-27b' },
    { repo: 'unsloth/Qwen3.8-9B-GGUF', note: '14 个文件 · 11-28 更新 · 走代理约 0.5–29 MB/s' },
    { repo: 'bartowski/Qwen3.8-9B-GGUF', note: '22 个文件 · 11-27 更新' },
  ],
};
let dlSeq = 0;
function runDownload(d) {
  const total = d.files.reduce((s, f) => s + f.gb, 0);
  const per = 7000 / total;
  (async () => {
    for (const f of d.files) {
      if (f.done) continue;
      const steps = Math.max(4, Math.round((f.gb * per) / 120));
      for (let i = Math.round(f.pct * steps) + 1; i <= steps; i++) {
        await sleep((f.gb * per) / steps);
        if (d.state === 'cancelled') return;
        f.pct = i / steps;
        d.pct = d.files.reduce((s, x) => s + x.gb * x.pct, 0) / total;
        d.bps = (44 + Math.random() * 5) * 1048576;
        const m = model(d.modelId); if (m?.download) m.download.pct = d.pct;
        emit('download', { id: d.id, pct: d.pct, bps: d.bps, state: 'running' });
      }
      f.done = true;
    }
    d.state = 'done'; d.pct = 1;
    if (!M.engines.some((e) => e.kind === 'llamacpp')) installLlama(LLAMA_NEW.tag, true);
    const m = model(d.modelId);
    if (m) { delete m.state; delete m.download; }
    emit('download', { id: d.id, pct: 1, bps: 0, state: 'done' });
    push();
  })();
}

// ═══ 引擎 ═══
async function installLlama(tag = LLAMA_NEW.tag, quiet) {
  if (M.install && M.install.state === 'running') return;
  M.install = { pct: 0, note: '', state: 'running', tag };
  for (let i = 1; i <= 24; i++) {
    await sleep(quiet ? 40 : 110);
    M.install.pct = i / 24;
    M.install.note = i < 22 ? `直连 GitHub · ${Math.round((i / 24) * LLAMA_NEW.mb)} / ${LLAMA_NEW.mb} MB · 52 MB/s` : '核对 sha256、冒烟测一次…';
    emit('install', M.install);
  }
  const e = { id: `llamacpp-${tag}-cuda`, kind: 'llamacpp', version: tag, backend: 'cuda', variant: '13.5', dir: `E:\\LLM\\llama.cpp-${tag}\\bin`, exe: 'llama-server.exe', managed: true, addedAt: new Date().toISOString().slice(0, 10) };
  if (!M.engines.some((x) => x.id === e.id)) M.engines.unshift(e);
  if (!M.currentEngine) M.currentEngine = e.id;
  M.install = { pct: 1, note: '', state: 'done', tag };
  if (M.llamaLatest) M.llamaLatest.newer = false;
  M.notices = M.notices.filter((n) => n.id !== 'llama-new');
  emit('install', M.install);
  push();
}

// ═══ 帮我装好 ═══
let qsTok = 0;
const QS = [['doctor', '检查这台电脑'], ['engine', '装 llama.cpp'], ['model', '下载 Qwen3.8 9B（Q8_0，11.3 GB）'], ['load', '试加载'], ['bench', '测速'], ['accept', '验收'], ['agents', '勾给 Claude 和 dimensio']];
let qsFailOnce = P.get('qsfail') || '';
async function runQuickstart() {
  const my = ++qsTok;
  if (!M.quickstart || M.quickstart.state === 'done') M.quickstart = { state: 'running', step: 'doctor', steps: QS.map(([id, title]) => ({ id, title, state: 'todo' })), error: null };
  const q = M.quickstart;
  q.state = 'running'; q.error = null;
  const pushQ = () => { emit('quickstart', q); };
  for (const s of q.steps) {
    if (s.state === 'done' || s.state === 'skip') continue;
    if (my !== qsTok) return;
    q.step = s.id; s.state = 'run'; s.error = ''; s.fix = ''; s.pct = null; s.note = '';
    pushQ();
    if (qsFailOnce === s.id) {
      await sleep(900);
      qsFailOnce = '';
      s.state = 'fail';
      if (s.id === 'engine') { s.error = 'CUDA 版 llama-server 起不来：驱动版本 551.86 太旧（要 560 以上）。已经试过 Vulkan 版，也没起来。'; s.fix = '到 NVIDIA 官网更新显卡驱动，装完不用重启 bridge，点「接着来」。\n或者先用 CPU 版（很慢）：在「引擎」里装 CPU 版。'; }
      else if (s.id === 'model') { s.error = 'ModelScope 连不上（超时 30 秒）。'; s.fix = '检查网络；或者在体检里看看 Hugging Face 能不能连，能的话会自动换过去。'; }
      else { s.error = '这一步出错了（模拟）。'; s.fix = '点「接着来」重试这一步。'; }
      q.state = 'failed'; q.error = { step: s.id, message: s.error, fix: s.fix };
      pushQ(); return;
    }
    if (s.id === 'doctor') { await sleep(1200); s.note = 'Windows x64 · RTX 5090 32 GB · 内存 96 GB · 档位 24–32 GB'; }
    else if (s.id === 'engine') {
      if (M.engines.some((e) => e.kind === 'llamacpp')) { s.state = 'skip'; s.note = '已经有了'; pushQ(); continue; }
      installLlama(LLAMA_NEW.tag);
      while (M.install?.state === 'running') { await sleep(200); if (my !== qsTok) return; s.pct = M.install.pct; s.note = M.install.note; pushQ(); }
      s.note = `llama.cpp ${LLAMA_NEW.tag} · CUDA`;
    } else if (s.id === 'model') {
      for (let i = 1; i <= 30; i++) { await sleep(180); if (my !== qsTok) return; s.pct = i / 30; s.note = `ModelScope 直连 · ${(11.28 * i / 30).toFixed(1)} / 11.3 GB · 46 MB/s`; pushQ(); }
      if (!model('qwen3.8-9b')) {
        M.models.push({
          id: 'qwen3.8-9b', label: 'Qwen3.8 9B', kind: 'llamacpp', engine: M.currentEngine,
          files: { model: 'E:\\LocalModels\\Qwen3.8-9B\\Qwen3.8-9B-Q8_0.gguf', mmproj: 'E:\\LocalModels\\Qwen3.8-9B\\mmproj-F16.gguf', draft: 'E:\\LocalModels\\Qwen3.8-9B\\MTP\\mtp-Qwen3.8-9B-Q8_0.gguf' },
          launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp', specN: 3, ngl: 999, parallel: 1, extra: '' },
          sampling: { ...QWEN_SAMP }, thinking: QWEN_THINK('medium'), maxOut: 32768, agents: [], aliases: [],
          meta: { arch: 'qwen35', params: '9B', quant: 'Q8_0', sizeBytes: 9.8 * GiB, ctxTrain: 262144, source: { hub: 'modelscope', repo: 'unsloth/Qwen3.8-9B-GGUF', official: false }, template: { same: true, checkedAt: now() }, calib: { loadMs: 14000 } },
        });
        push();
      }
      s.note = '下好了，sha256 都对';
    } else if (s.id === 'load') { await switchTo('qwen3.8-9b', 'quickstart'); s.note = '用了 128k 上下文：按实测显存算过，还剩 6 GB'; }
    else if (s.id === 'bench') { await sleep(1500); const m = model('qwen3.8-9b'); if (m) m.meta.bench = { at: now(), ttft: 210, prefill: 5200, decode: 196 }; s.note = '生成 196 tok/s · 读入 5,200 tok/s · 首字 0.21 秒'; }
    else if (s.id === 'accept') {
      const rs = accRes();
      for (let i = 0; i < rs.length; i++) { await sleep(500); if (my !== qsTok) return; s.pct = (i + 1) / rs.length; s.note = rs[i].title; pushQ(); }
      const m = model('qwen3.8-9b'); if (m) m.meta.accepted = { at: now(), pass: true, results: rs };
      s.note = '5 题全过';
    } else if (s.id === 'agents') { await sleep(500); const m = model('qwen3.8-9b'); if (m) m.agents = ['claude', 'dimensio']; s.note = '型号菜单里已经有了'; }
    if (my !== qsTok) return;
    s.state = 'done'; s.pct = null;
    pushQ(); push();
  }
  q.state = 'done'; q.modelId = 'qwen3.8-9b';
  pushQ(); push();
}

// ═══ 体检 ═══
function doctor(quick) {
  const g = M.gpu;
  const port8081 = false;
  const checks = [
    { id: 'os', title: '系统', ok: 'ok', value: 'Windows 11 专业版 · x64 · 不在容器里' },
    g ? { id: 'gpu', title: '显卡', ok: 'ok', value: `${g.name} · 32 GB 显存 · 驱动 581.42 · CUDA 13.3` } : { id: 'gpu', title: '显卡', ok: 'warn', value: '没读到能用的显卡', fix: '没有 N 卡 / AMD / Intel 独显，或者驱动没装。本机模型会跑在 CPU 上，很慢。\n在 Docker 里跑的 bridge 要把显卡透进容器，compose 里加：\n  deploy:\n    resources:\n      reservations:\n        devices: [{ driver: nvidia, count: all, capabilities: [gpu] }]' },
    { id: 'ram', title: '内存', ok: 'ok', value: `${M.ram.totalGB} GB · 空着 ${(M.ram.totalGB - M.ram.otherGB).toFixed(0)} GB` },
    { id: 'disk', title: '模型目录', ok: 'ok', value: 'E:\\LLM\\models · 能写 · E 盘剩 1.2 TB' },
    { id: 'net-ms', title: '连 ModelScope', ok: 'ok', value: '直连 46 MB/s' },
    { id: 'net-hf', title: '连 Hugging Face', ok: 'warn', value: '直连超时；走代理约 0.5–29 MB/s', fix: '下载时会优先用 ModelScope。要用 Hugging Face 的受限仓库，先在网页上同意条款，再在设置 › 连接与更新里填代理。' },
    { id: 'net-gh', title: '连 GitHub（装 llama.cpp 用）', ok: 'ok', value: '直连 52 MB/s' },
    { id: 'port', title: '端口', ok: port8081 ? 'fail' : 'ok', value: port8081 ? '8090 空着；8081 被 python.exe（PID 23112）占着' : '8090、8082、8081 都空着', ...(port8081 ? { fix: '8081 是 Strata 要用的端口。在任务管理器里结束 PID 23112（看名字是不是你自己开的 Python 服务），然后点「重新检查」。' } : {}) },
    { id: 'av', title: '杀毒软件', ok: 'ok', value: 'Windows Defender 没拦下载的 exe' },
  ];
  const bad = checks.filter((c) => c.ok !== 'ok').length;
  return { checks: quick ? checks.slice(0, 4).concat(checks.slice(7, 8)) : checks, tier: g ? '24–32 GB' : 'cpu', summary: g ? 'Windows x64 · RTX 5090 32 GB · 内存 93 GB' : 'Windows x64 · 没有显卡 · 内存 93 GB', at: now(), bad };
}

// ═══ 部署的任务：试一份新的部署、装 Strata、从清单装、把旧版的部署迁过去（一步步推 job 事件）═══
const JOBS = {};
let jobSeq = 0;
const kL = (n) => (n >= 1048576 ? `${n / 1048576}M` : `${Math.round(n / 1024)}k`);
const fmtN = (n) => Number(n || 0).toLocaleString('zh-CN');
const ej = (j) => emit('job', j);
const live = (j) => j.state === 'run';
function newJob(o, steps) {
  const j = { id: 'job-' + ++jobSeq, state: 'run', at: now(), ...o, steps: steps.map(([id, title]) => ({ id, title, state: 'todo', pct: null, note: '' })) };
  JOBS[j.id] = j;
  ej(j);
  return j;
}
async function step(j, id, fn) {
  const s = j.steps.find((x) => x.id === id);
  if (!s || !live(j)) return false;
  s.state = 'run'; ej(j);
  const r = await fn(s);
  if (!live(j)) return false;
  s.state = r === 'skip' ? 'skip' : 'done'; s.pct = null; ej(j);
  return true;
}
async function ticks(j, s, ms, n, note) {
  for (let i = 1; i <= n; i++) { await sleep(ms / n); if (!live(j)) return; s.pct = i / n; if (note) s.note = note(i / n); ej(j); }
}
// 试加载：先卸载显卡上在跑的，再按这份（还没登记的）部署加载；显卡那一块照这份的显存、内存画
async function testLoad(j, m, dep, s) {
  const prev = M.current && model(M.current.id);
  if (prev) { s.note = `先卸载 ${prev.label}`; ej(j); await doUnload(); }
  const my = ++simTok;
  M.testing = { modelId: m.id, dep };
  M.current = { id: m.id, phase: 'loading', pct: 0, reason: 'test', by: null, since: now(), depLabel: depLabel(dep) };
  push();
  const sec = typeof dep.spd?.loadSec === 'number' ? dep.spd.loadSec : 45;
  const n = 24;
  for (let i = 1; i <= n; i++) {
    await sleep(Math.min(5200, 700 + sec * 60) / n);
    if (my !== simTok || !live(j)) return;
    M.current.pct = (i / n) * 0.98; s.pct = i / n; s.note = `${Math.round((sec * i) / n)} 秒`;
    push(); ej(j);
  }
  M.current = { id: m.id, phase: 'on', pct: 1, reason: 'test', since: now(), depLabel: depLabel(dep) };
  push();
  s.note = `${sec} 秒加载好` + (dep.spd?.lowRam ? '：内存不够，用的是低内存模式' : '');
}
function endTest() { if (M.testing) { ++simTok; M.current = null; M.testing = null; } }
async function runTry(m, launch) {
  const c = m.tryOn;
  const base = c.result();
  const dep = { ...base, launch: { ...base.launch, ...(launch || {}) } };
  const files = c.files || [];
  const dl = files.filter((f) => f.st === 'dl');
  const prep = files.find((f) => f.st === 'prep');
  const steps = [];
  dl.forEach((f, i) => steps.push(['dl' + i, `下载${f.t}（${f.gb} GB）`]));
  if (dl.length) steps.push(['verify', '核对 sha256']);
  if (files.some((f) => f.st === 'share')) steps.push(['link', '第二片和识图模块：和 llama.cpp 那份共用（建硬链接）']);
  if (c.kind === 'migrate') steps.push(['config', '写一份新版的启动配置（文件不动）']);
  if (m.id.startsWith('qwen4') && !M.q4Engine) steps.push(['engine', '装 Qwen4 引擎 0.1.74（第一次跑 Qwen4 时装一次）']);
  if (prep) steps.push(['prep', `准备引擎视图（${prep.gb} GB，只做一次）`]);
  steps.push(['load', `试加载（${kL(dep.launch.ctx)} 上下文）`]);
  steps.push(['bench', '测速']);
  if (dep.launch.ctx >= 200000) steps.push(['needle', '长文找暗号（读满约九成上下文）']);
  const j = newJob({ kind: 'try', model: m.id, engine: c.engine, dep: dep.id, title: `用 ${depLabel(dep)} 跑 ${m.label}`, demo: !!c.demo }, steps);
  (async () => {
    for (let i = 0; i < dl.length; i++) await step(j, 'dl' + i, (s) => ticks(j, s, 6500, 40, (p) => `ModelScope 直连 · ${(dl[i].gb * p).toFixed(1)} / ${dl[i].gb} GB · 112 MB/s`));
    await step(j, 'verify', async (s) => { await sleep(1400); s.note = 'sha256 对上了'; });
    await step(j, 'link', async (s) => { await sleep(600); s.note = '省下 12.4 GB'; });
    await step(j, 'config', async (s) => { await sleep(800); s.note = '新版认得这份文件'; });
    await step(j, 'engine', async (s) => { await ticks(j, s, 1800, 14, (p) => `GitHub 发布页 · ${Math.round(100 * p)}%`); M.q4Engine = true; s.note = '核过签名，试起过一次'; });
    if (prep) await step(j, 'prep', (s) => ticks(j, s, 4200, 30, (p) => `${(prep.gb * p).toFixed(1)} / ${prep.gb} GB`));
    await step(j, 'load', (s) => testLoad(j, m, dep, s));
    await step(j, 'bench', async (s) => { await sleep(1800); s.note = `生成 ${dep.spd.zh} tok/s · 读入 ${fmtN(dep.spd.prefill)} tok/s`; });
    await step(j, 'needle', async (s) => { await ticks(j, s, 3000, 12, (p) => `读入 ${Math.round(252 * p)}k / 252k token`); s.note = '找到了：青石板-4729（读了 39 秒）'; });
    endTest();
    if (!live(j)) { push(); return; }
    saveTop(m);
    m.deps.push(dep);
    j.state = 'done'; j.result = { dep: dep.id };
    push(); ej(j);
  })();
  return j;
}
async function runStrataInstall() {
  const j = newJob({ kind: 'strata-install', title: '装 Strata 0.2.28' }, [
    ['term', '下载 Strata 终端（61 MB · GitHub 发布页）'], ['sig', '核对签名'], ['engine', '下载通用引擎 0.1.73（CUDA 13）'], ['smoke', '试起一次'],
  ]);
  (async () => {
    await step(j, 'term', (s) => ticks(j, s, 1800, 16, (p) => `${Math.round(61 * p)} / 61 MB · 走代理`));
    await step(j, 'sig', async (s) => { await sleep(700); s.note = '签名对上了'; });
    await step(j, 'engine', (s) => ticks(j, s, 2600, 20, (p) => `${Math.round(100 * p)}%`));
    await step(j, 'smoke', async (s) => { await sleep(1200); s.note = '起来了：认出 RTX 5090'; });
    if (!live(j)) return;
    if (!engOf('strata-0.2.28')) M.engines.splice(M.engines.findIndex((e) => e.id === 'strata'), 0, STRATA_NEW());
    M.strataDefault = 'strata-0.2.28';
    M.strataLatest = { ...STRATA_LATEST, newer: false };
    M.notices = M.notices.filter((n) => n.id !== 'strata-new');
    j.state = 'done'; j.result = { open: 'model:qwen4-35b-a3b' };
    push(); ej(j);
  })();
  return j;
}
// 从 Strata 的清单装一份：有这个模型就挂到它下面成为一份新部署，没有就新建一个模型（结果是示意）
const catDep = (fam, b) => ({
  id: 'cat-' + b.k, kind: 'strata', engine: 'strata-0.2.28', build: b.title, addedAt: '刚刚', demo: true,
  files: { model: `E:\\LLM\\models\\${fam.title.replace(/\s+/g, '-')}-${b.title.replace(/\s+/g, '-')}` },
  fileList: [{ role: '权重', path: `E:\\LLM\\models\\${fam.title.replace(/\s+/g, '-')}\\${b.title.replace(/\s+/g, '-')}`, gb: b.gb }],
  launch: { ctx: 262144, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
  strata: { family: fam.k, model: b.k },
  meta: { quant: b.title, sizeBytes: b.gb * GiB, bench: { at: now(), prefill: 7300, decode: 192 }, calib: { loadMs: 38000 } },
  spd: { ctxMax: 1048576, zh: 192, think: 203, prefill: 7300, vramGB: 26.6, ramGB: 47, loadSec: 38, diskGB: b.gb, at: '刚刚' },
});
async function runCatalog(fk, bk) {
  const fam = CATALOG().find((f) => f.k === fk);
  const b = fam?.builds.find((x) => x.k === bk);
  if (!b) throw err('清单里没有这一份');
  let m = fam.model && model(fam.model);
  const dep = catDep(fam, b);
  const j = newJob({ kind: 'catalog', title: `装 ${fam.title} · ${b.title}`, model: m?.id || null, demo: true }, [
    ['dl', `下载（${b.gb} GB）`], ['verify', '核对 sha256'], ['load', '试加载'], ['bench', '测速'],
  ]);
  (async () => {
    await step(j, 'dl', (s) => ticks(j, s, 6000, 40, (p) => `${(b.gb * p).toFixed(1)} / ${b.gb} GB · 105 MB/s`));
    await step(j, 'verify', async (s) => { await sleep(1200); s.note = 'sha256 对上了'; });
    if (!m) {
      m = mkModel({ id: fk, label: fam.title, agents: [], aliases: [], sampling: { ...QWEN_SAMP }, thinking: QWEN4_THINK(), maxOut: 32768, meta: { arch: fk, ctxTrain: 1048576, source: { hub: 'strata' } } }, [dep]);
      M.models.push(m);
      j.model = m.id;
    }
    await step(j, 'load', (s) => testLoad(j, m, dep, s));
    await step(j, 'bench', async (s) => { await sleep(1600); s.note = `生成 ${dep.spd.zh} tok/s · 读入 ${fmtN(dep.spd.prefill)} tok/s`; });
    endTest();
    if (!live(j)) { push(); return; }
    if (!m.deps.includes(dep)) { saveTop(m); m.deps.push(dep); }
    j.state = 'done'; j.result = { dep: dep.id, model: m.id };
    push(); ej(j);
  })();
  return j;
}
// 旧版 0.2.1 上的几份一起在新版上各试一份（文件不动，结果是示意）
async function runMigrate() {
  const items = [
    { m: model('qwen3.8-flash-next'), mk: fnNewDep, t: 'Flash-Next 125B · IQ3_S' },
    { m: model('qwen3.8-flash-next'), mk: () => ({ ...fnNewDep(), id: 'nvfp4-new', build: 'NVFP4（QAD）', fileList: fnNvfp4().fileList, spd: { ...fnNewDep().spd, zh: 74, prefill: 3900, ramGB: 72, loadSec: 88 } }), t: 'Flash-Next 125B · NVFP4' },
    { m: model('qwen3.8-flash-next-orca'), mk: orcaNewDep, t: 'Orca 无审查 · IQ3_XXS' },
  ].filter((x) => x.m && !x.m.deps.some((d) => d.engine === 'strata-0.2.28' && d.id === x.mk().id));
  const j = newJob({ kind: 'migrate', title: '把旧版上的部署迁到 Strata 0.2.28', demo: true }, items.map((x, i) => ['m' + i, `${x.t}：写新配置、试加载、测速`]));
  (async () => {
    for (let i = 0; i < items.length; i++) {
      const { m, mk } = items[i];
      const dep = mk();
      await step(j, 'm' + i, async (s) => { await testLoad(j, m, dep, s); await sleep(900); s.note = `低内存模式 · 生成 ${dep.spd.zh} tok/s · 读入 ${fmtN(dep.spd.prefill)} tok/s`; });
      endTest();
      if (!live(j)) { push(); return; }
      saveTop(m); m.deps.push(dep);
      push();
    }
    j.state = 'done'; j.result = { n: items.length };
    push(); ej(j);
  })();
  return j;
}
function strataInfo() {
  const vs = M.models.map(view);
  const deps = vs.flatMap((m) => (m.deploys || []).filter((d) => d.kind === 'strata').map((d) => ({ model: m.id, label: m.label, dep: d.id, engine: d.engine, build: d.build, active: d.active })));
  const prep = vs.flatMap((m) => (m.deploys || []).flatMap((d) => (d.fileList || []).filter((f) => f.prep && !f.gone).map((f) => ({ ...f, model: m.label }))));
  const famOf = (id) => (id.startsWith('qwen4') ? 'qwen4-35b-a3b' : id.startsWith('qwen3.8-flash-next') ? 'flash-next' : null);
  return {
    versions: M.engines.filter((e) => e.kind === 'strata').map((e) => ({ ...clone(e), deps: deps.filter((x) => x.engine === e.id) })),
    current: M.strataDefault, latest: M.strataLatest,
    catalog: CATALOG().map((f) => ({
      ...f,
      mine: vs.filter((m) => famOf(m.id) === f.k || m.id === f.k).map((m) => {
        const sd = (m.deploys || []).filter((d) => d.kind === 'strata');
        const act = (m.deploys || []).find((d) => d.active);
        return { id: m.id, label: m.label, strata: sd.map((d) => d.build), old: sd.length > 0 && sd.every((d) => d.engine === 'strata'), using: act?.label || '', canTry: !!m.tryOn && m.tryOn.status !== 'no' };
      }),
      builds: f.builds.map((b) => ({ ...b, have: !!b.have && vs.some((m) => m.id === b.have && (m.deploys || []).some((d) => d.kind === 'strata' && (d.build || '').includes(b.title.split('（')[0]))) })),
    })),
    disk: [
      engOf('strata-0.2.28') && { k: 'app', title: '0.2.28 的引擎和终端', gb: 1.8, path: LA },
      { k: 'prep', title: '准备好的文件', gb: Math.round(prep.reduce((s, f) => s + (f.gb || 0), 0) * 10) / 10, path: 'E:\\LLM\\models\\…\\prepared、E:\\LLM\\packs', items: prep.map((f) => `${f.model} · ${f.role} ${f.gb} GB`), clean: prep.length > 0 },
      engOf('strata-0.2.28') && { k: 'spill', title: '对话缓存', gb: 0, path: 'E:\\LLM\\conversation-spill' },
    ].filter(Boolean),
  };
}

// ═══ 接口 ═══
async function handle(path, body) {
  const [p, qs] = path.split('?');
  const Q = new URLSearchParams(qs || '');
  await sleep(60 + Math.random() * 120);
  switch (p) {
    case 'state': return snap();
    case 'requests': return { items: M.reqs.slice(0, Number(Q.get('limit')) || 50), today: { ...M.today } };
    case 'load': { const m = model(body.id); if (!m) throw err('没有这个模型', 404); if (m.missing?.length) throw err(`${m.label} 缺文件，加载不了`); switchTo(body.id, 'manual'); return { ok: true }; }
    case 'unload': doUnload(); return { ok: true };
    case 'cancel-load': ++simTok; M.current = null; push(); return { ok: true };
    case 'queue/force':
      // imgq 场景：没有请求循环在等，这里直接演「结束出图进程 → 这张作废 → 换过去」
      if (M.queue?.scene) { const to = M.queue.to; ++genTok; M.gen = null; M.queue = null; addReq({ who: 'studio', model: 'qwen-image-2.1-local', kind: 'image', count: 1, inT: 0, outT: 0, status: 499, error: '切换时被打断' }); switchTo(to, 'request', 'dimensio'); return { ok: true }; }
      if (M.queue) M.queue.force = true; return { ok: true };
    case 'queue/cancel': if (M.queue?.scene) { M.queue = null; push(); return { ok: true }; } if (M.queue) M.queue.cancel = true; return { ok: true };
    case 'models/agents': {
      for (const id of body.ids) { const m = model(id); if (!m) continue; m.agents = body.mode === 'add' ? ['claude', 'dimensio', 'codex', 'agy'].filter((a) => m.agents.includes(a) || body.agents.includes(a)) : ['claude', 'dimensio', 'codex', 'agy'].filter((a) => body.agents.includes(a)); }
      push();
      return { models: body.ids.map((id) => view(model(id))).filter(Boolean) };
    }
    case 'models/update': {
      const m = model(body.id); if (!m) throw err('没有这个模型', 404);
      const pt = body.patch || {};
      const launchChanged = pt.launch && JSON.stringify(pt.launch) !== JSON.stringify(m.launch);
      if (m.kind === 'image' && launchChanged && M.gen && M.current?.id === m.id) throw err('Media Studio 正在生成，等这张图出完', 409);
      if (pt.thinking?.template) m.thinking = { ...(m.thinking || {}), template: pt.thinking.template };
      if (pt.label) m.label = pt.label;
      if (pt.launch) { m.launch = { ...m.launch, ...pt.launch }; m.userTuned = true; }
      if (pt.sampling) m.sampling = { ...m.sampling, ...pt.sampling };
      if (pt.thinking?.def) m.thinking = { ...(m.thinking || {}), def: pt.thinking.def };
      if (pt.engine) m.engine = pt.engine;
      if (pt.agents) m.agents = pt.agents;
      const reload = !!(launchChanged && M.current?.id === m.id && M.current.phase === 'on');
      if (reload) (async () => { await doUnload(); await doLoad(m.id, 'reload'); })();
      push();
      return { model: view(m), reload };
    }
    case 'models/remove': {
      const m = model(body.id); if (!m) throw err('没有这个模型', 404);
      if (M.current?.id === m.id) { ++simTok; M.current = null; }
      M.models = M.models.filter((x) => x !== m);
      push();
      return { removed: m, filesKept: !body.deleteFiles || (m.kind === 'image' && m.canDeleteFiles === false) };
    }
    case 'models/add': { const r = body.record; if (model(r.id)) throw err(`已经有叫 ${r.id} 的模型了`); const m = { sampling: { ...QWEN_SAMP }, thinking: QWEN_THINK('medium'), aliases: [], meta: { arch: 'qwen35', quant: 'Q4_K_M', sizeBytes: 5.6 * GiB, ctxTrain: 131072 }, ...r }; M.models.push(m); push(); return { model: view(m) }; }
    case 'models/bench': {
      const m = model(body.id); if (!m) throw err('没有这个模型', 404);
      if (m.kind === 'image') throw err('图像模型不用这个');
      if (!(M.current?.id === m.id && M.current.phase === 'on')) { if (!(await switchTo(m.id, 'bench'))) throw err('加载被打断了'); }
      await sleep(1500);
      const sp = spdOf(m);
      const b = { ttft: Math.round((sp.ttft + Math.random() * 0.06) * 1000), prefill: Math.round(sp.prefill * (0.97 + Math.random() * 0.05)), decode: sp.decode - Math.round(Math.random() * 3) };
      m.meta.bench = { at: now(), ...b };
      push();
      return b;
    }
    case 'models/accept': {
      const m = model(body.id); if (!m) throw err('没有这个模型', 404);
      if (m.kind === 'image') throw err('图像模型不用这个');
      if (m.missing?.length) throw err(`${m.label} 缺文件，验收不了`);
      const rs = accRes([]);
      for (const r of rs) { await sleep(600); emit('accept', { id: m.id, step: r.id, result: r }); }
      const pass = rs.every((r) => r.pass);
      m.meta.accepted = { at: now(), pass, results: rs };
      push();
      return { pass, results: rs };
    }
    case 'estimate': {
      const L = JSON.parse(Q.get('launch') || '{}');
      let m;
      if (Q.get('id')) m = model(Q.get('id'));
      else { const q = REPO9B.quants.find((x) => x.q === Q.get('quant')) || REPO9B.quants[4]; m = { id: 'qwen3.8-9b', fitId: 'qwen3.8-9b' }; FIT['_q'] = { ...FIT['qwen3.8-9b'], w: Math.round(q.gb * 953.7) + 820 }; m = { id: '_q' }; }
      if (!m) throw err('没有这个模型', 404);
      // 「再加一份部署」那张单子：按候选的引擎估（还没有这份部署）
      if (Q.get('engine') === 'strata-0.2.28' || (m.kind === 'strata' && m.engine === 'strata-0.2.28')) { const e = est2(m, L); return { ...e, verdict: e.cacheMiB >= e.expertsMiB ? 'ok' : 'partial' }; }
      if (m.kind === 'strata') {
        const resident = m.meta.ramGB || 50;
        const stream = L.stream && L.kv !== 'k8v4' ? (L.ctx / 131072) * 1.8 : 0;
        const e = est(m, L);
        return { ...e, availMiB: availMiB(), verdict: 'ok', ram: { needGB: resident + stream, availGB: M.ram.totalGB - M.ram.otherGB, residentGB: resident, streamGB: stream, cacheMiB: availMiB() - 420 - (L.vision ? 1000 : 0) - (stream ? 0 : (L.ctx / 131072) * 2300) } };
      }
      const e = est(m, L);
      return { ...e, availMiB: availMiB(), verdict: verdict(e.total) };
    }
    case 'doctor': return doctor(Q.get('quick') === '1');
    case 'recommend':
      if (P.get('rec') === 'nofit') return { tier: M.gpu ? 'small' : 'cpu', default: null, more: [], reason: 'no-fit', ramGB: 16, gpu: M.gpu ? { name: 'NVIDIA GeForce GTX 1650', totalMiB: 4096 } : null };
      return M.gpu ? { tier: '24–32 GB', default: { repo: 'unsloth/Qwen3.8-9B-GGUF', label: 'Qwen3.8 9B', quant: 'Q8_0', gb: 11.3 }, more: [{ repo: 'unsloth/Qwen3.8-27B-GGUF', label: 'Qwen3.8 27B', quant: 'UD-Q4_K_XL', gb: 19.9 }, { repo: 'ggml-org/gpt-oss-20b-GGUF', label: 'gpt-oss 20B', quant: 'MXFP4', gb: 12.1 }] }
      : { tier: 'cpu', default: { repo: 'unsloth/Qwen3.8-1.7B-GGUF', label: 'Qwen3.8 1.7B', quant: 'Q4_K_M', gb: 1.1 }, more: [] };
    case 'sources/search': { await sleep(500); const items = (SEARCH[Q.get('hub')] || []).map((r) => ({ ...r, added: r.added && model(r.added) ? r.added : undefined })); return { items: /qwen|gguf/i.test(Q.get('q') || '') ? items : [] }; }
    case 'sources/repo': await sleep(400); return { ...clone(REPO9B), repo: Q.get('repo') || REPO9B.repo };
    case 'downloads/start': {
      const r = REPO9B;
      const q = r.quants.find((x) => x.q === body.quant) || r.quants[4];
      const dir = `${M.policy.modelDir || 'E:\\LocalModels'}\\Qwen3.8-9B\\`;
      const files = [{ path: dir + q.files[0], gb: q.gb, pct: 0, done: false }, ...r.acc.filter((a) => body.acc?.[a.k]).map((a) => ({ path: dir + a.path.replace(/\//g, '\\'), gb: a.gb, pct: 0, done: false }))];
      const id = 'dl-' + ++dlSeq;
      const modelId = 'qwen3.8-9b' + (model('qwen3.8-9b') ? '-' + dlSeq : '');
      const d = { id, modelId, files, pct: 0, bps: 0, state: 'running', quant: q.q, acc: body.acc };
      M.downloads.push(d);
      M.models.push({
        id: modelId, label: 'Qwen3.8 9B', kind: 'llamacpp', engine: M.currentEngine, files: { model: files[0].path, ...(body.acc?.mmproj ? { mmproj: files[1]?.path } : {}), ...(body.acc?.mtp ? { draft: files[files.length - 1].path } : {}) },
        launch: { ctx: 131072, kv: 'q8_0', vision: !!body.acc?.mmproj, spec: body.acc?.mtp ? 'mtp' : 'off', specN: 3, ngl: 999, parallel: 1, extra: '' },
        sampling: { ...QWEN_SAMP }, thinking: QWEN_THINK('medium'), maxOut: 32768, agents: [], aliases: [],
        meta: { arch: 'qwen35', params: '9B', quant: q.q, sizeBytes: q.gb * GiB, ctxTrain: 262144, source: { hub: body.hub === 'hf' ? 'huggingface' : 'modelscope', repo: body.repo } },
        state: 'downloading', download: { id, pct: 0 },
      });
      push();
      runDownload(d);
      return { id };
    }
    case 'downloads': return { items: clone(M.downloads) };
    case 'downloads/cancel': { const d = M.downloads.find((x) => x.id === body.id); if (d) { d.state = 'cancelled'; M.downloads = M.downloads.filter((x) => x !== d); M.models = M.models.filter((m) => m.id !== d.modelId); push(); } return { ok: true }; }
    case 'downloads/finish': {
      const d = M.downloads.find((x) => x.id === body.id); if (!d) throw err('没有这个下载');
      const m = model(d.modelId); if (!m) throw err('下载对应的模型不在了');
      if (body.modelId !== m.id && model(body.modelId)) throw err(`已经有叫 ${body.modelId} 的模型了`);
      Object.assign(m, { id: body.modelId, label: body.label, launch: { ...m.launch, ...body.launch }, agents: body.agents || [] });
      m.meta.template = { same: true, checkedAt: now() };
      delete m.state; delete m.download;
      M.downloads = M.downloads.filter((x) => x !== d);
      push();
      if (body.load) switchTo(m.id, 'test');
      return { model: view(m) };
    }
    case 'local/scan': await sleep(300); return { dirs: M.dirs.slice(), items: [{ path: 'E:\\LLM\\models\\Qwen3.8-27B\\Qwen3.8-27B-UD-Q4_K_XL.gguf', gb: 17.56, registered: true, arch: 'qwen35' }, ...(M.dirs.includes('D:\\Models') ? [{ path: 'D:\\Models\\gemma-4-12b-it-Q4_K_M.gguf', gb: 7.3, registered: !!model('gemma-4-12b-it-q4-k-m'), arch: 'gemma4' }] : [])] };
    case 'local/probe': {
      await sleep(400);
      const pth = body.path || '';
      if (/qwen3\.8-27b/i.test(pth)) return { error: '已经登记过：Qwen3.8 27B' };
      if (/9b/i.test(pth)) return { arch: 'qwen35', name: 'Qwen3.8 9B', params: '9B', quant: 'Q8_0', ctxTrain: 262144, chatTemplate: '{% ... %}', sizeBytes: 9.79 * GiB };
      if (/gemma/i.test(pth)) return { arch: 'gemma4', name: 'gemma-4-12b-it', params: '12B', quant: 'Q4_K_M', ctxTrain: 131072, chatTemplate: '{% ... %}', sizeBytes: 7.3 * GiB };
      return { error: `找不到 ${pth}` };
    }
    case 'local/dirs': { if (body.add && !M.dirs.includes(body.add)) M.dirs.push(body.add); if (body.remove) M.dirs = M.dirs.filter((x) => x !== body.remove); return { dirs: M.dirs.slice() }; }
    case 'endpoints/probe': {
      await sleep(700);
      const u = body.url || '';
      if (/:8090/.test(u)) return { ok: false, note: '这是本插件自己的路由，不用另外登记。' };
      if (/192\.168|10\.0/.test(u)) return { ok: true, models: ['qwen3.8-27b', 'gemma-4-27b-it', 'nomic-embed-text'] };
      if (/:8000/.test(u)) return { ok: true, engine: 'vllm', models: [{ remote: 'Qwen/Qwen3-32B-AWQ', label: 'Qwen3 32B AWQ', contextWindow: 32768, template: 'enable_thinking' }] };
      if (/:30000/.test(u)) return { ok: true, engine: 'sglang', models: [{ remote: 'openai/gpt-oss-120b', label: 'gpt-oss 120B', contextWindow: 131072, template: 'reasoning_effort' }, { remote: 'zai-org/GLM-4.6-FP8', label: 'GLM-4.6 FP8', contextWindow: 202752, template: 'enable_thinking' }] };
      const host = u.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      return { ok: false, note: `连不上：${host} 没有服务在听。${/11434/.test(u) ? 'Ollama 没开？' : /1234/.test(u) ? 'LM Studio 的本地服务没开？' : ''}` };
    }
    case 'endpoints/add': {
      const out = [];
      for (const r of body.models || []) {
        const id = r.remote.toLowerCase().replace(/[^a-z0-9._-]+/g, '-') + '-lan';
        const tpl = r.template || 'none';
        const m = { id, label: r.label, kind: 'external', external: { baseUrl: body.url, remote: r.remote, remoteHost: true }, launch: r.contextWindow ? { ctx: r.contextWindow } : {}, sampling: { temperature: null, top_p: null, top_k: null, min_p: null }, thinking: { template: tpl, efforts: tpl === 'none' ? [] : ['off', 'low', 'medium', 'xhigh'], def: tpl === 'none' ? '' : 'medium' }, agents: [], aliases: [], meta: { engine: body.engine || '' } };
        M.models.push(m); out.push(view(m));
      }
      push();
      return { models: out };
    }
    case 'deploys/switch': {
      const m = model(body.id); if (!m?.deps) throw err('没有这个模型', 404);
      if (!m.deps.some((d) => d.id === body.to)) throw err('没有这份部署', 404);
      if (m.active === body.to) return { model: view(m) };
      const loaded = M.current?.id === m.id && M.current.phase === 'on';
      saveTop(m); loadTop(m, body.to);
      if (loaded) (async () => { await doUnload(); await doLoad(m.id, 'switch-dep'); })();
      push();
      return { model: view(m), reload: loaded };
    }
    case 'deploys/remove': {
      const m = model(body.id); if (!m?.deps) throw err('没有这个模型', 404);
      if (m.active === body.dep) throw err('在用的那份不能移除：先改用别的');
      saveTop(m); m.deps = m.deps.filter((d) => d.id !== body.dep); push();
      return { model: view(m) };
    }
    case 'deploys/try': {
      const m = model(body.id); if (!m?.tryOn || m.tryOn.status === 'no') throw err('这个模型没有能试的');
      if (!engOf(m.tryOn.engine)) throw err('先装 Strata 0.2.28');
      if (Object.values(JOBS).some((x) => x.state === 'run')) throw err('另一个任务还在跑：等它做完');
      return { job: (await runTry(m, body.launch)).id };
    }
    case 'jobs': return { items: Object.values(JOBS) };
    case 'jobs/cancel': { const j = JOBS[body.id]; if (j && j.state === 'run') { j.state = 'cancelled'; endTest(); ej(j); push(); } return { ok: true }; }
    case 'engines/strata': return strataInfo();
    case 'engines/strata/check': await sleep(900); M.strataLatest = { ...STRATA_LATEST, newer: !engOf('strata-0.2.28') }; return M.strataLatest;
    case 'engines/strata/install': return { job: (await runStrataInstall()).id };
    case 'engines/strata/select': M.strataDefault = body.id; push(); return { ok: true };
    case 'engines/strata/clean': {
      let freed = 0;
      for (const m of M.models) { saveTop(m); for (const d of m.deps || []) for (const f of d.fileList || []) if (f.prep && !f.gone) { f.gone = true; freed += f.gb || 0; } if (m.deps) loadTop(m, m.active); }
      push();
      return { ok: true, freedGB: Math.round(freed * 10) / 10 };
    }
    case 'engines/strata/migrate': return { job: (await runMigrate()).id };
    case 'strata/install': return { job: (await runCatalog(body.family, body.build)).id };
    case 'engines': return { engines: clone(M.engines), current: M.currentEngine, latest: M.llamaLatest };
    case 'engines/llamacpp/check': await sleep(900); M.llamaLatest = { tag: LLAMA_NEW.tag, date: LLAMA_NEW.date, newer: !M.engines.some((e) => e.version === LLAMA_NEW.tag) }; return M.llamaLatest;
    case 'engines/llamacpp/install': installLlama(body?.tag || LLAMA_NEW.tag); return { ok: true };
    case 'engines/llamacpp/select': M.currentEngine = body.id; push(); return { ok: true };
    case 'quickstart/start': runQuickstart(); return { ok: true };
    case 'quickstart/cancel': ++qsTok; if (M.quickstart) { M.quickstart.state = M.quickstart.state === 'failed' ? 'cancelled' : 'cancelled'; for (const s of M.quickstart.steps) if (s.state === 'run' || s.state === 'fail') { s.state = 'todo'; s.error = ''; s.fix = ''; } M.quickstart.error = null; emit('quickstart', M.quickstart); } return { ok: true };
    case 'quickstart': return M.quickstart;
    case 'policy': Object.assign(M.policy, body); if (!M.policy.autoLoad) M.policy.autoSwitch = M.policy.autoSwitch; push(); return { policy: { ...M.policy } };
    case 'image/install': {
      if (!body) {
        const I = M.imgInst;
        const linux = P.get('os') === 'linux';
        return { state: I.state, pct: I.pct, note: I.note, logTail: I.logTail.slice(-8), error: I.error, platform: linux ? 'linux' : 'win32',
          home: model('qwen-image-2.1-local')?.image?.home || (linux ? '/data/qwen-image-2.1' : IMG_HOME), found: M.imgFound && !model('qwen-image-2.1-local') ? 'D:\\AI\\qwen-image-2.1' : '',
          python: linux ? undefined : { id: 'python', title: 'Python', ok: 'ok', value: 'Python 3.12.7（py -3）' }, catalog: { label: 'Qwen Image 2.1', gb: 31.2, vramGB: 24, ramGB: 64 } };
      }
      if (P.get('os') === 'linux') throw err('这台不是 Windows：照页面上的说明装');
      if (M.imgInst.state === 'run') return { ok: true };
      runImgInstall(body.home || IMG_HOME);
      return { ok: true };
    }
    case 'image/install/cancel': ++imgTok; M.imgInst = { ...M.imgInst, state: 'cancelled', note: '' }; emit('install-image', { ...M.imgInst, logTail: M.imgInst.logTail.slice(-8) }); return { ok: true };
    case 'image/register': { if (model('qwen-image-2.1-local')) throw err('已经登记过了'); if (!body?.home) throw err('要给装好的目录'); const m = { ...imageModel(), image: { home: body.home, port: 8190 } }; M.models.push(m); M.imgFound = false; if (!M.engines.some((e) => e.kind === 'qwen-image')) M.engines.push(ENGINES()[3]); push(); return { model: view(m) }; }
    case 'router/key': return { key: 'lm-5d0c41b9e27a8f6630d1c47f3a' };
    default: throw err(`没有这个接口：${p}`, 404);
  }
}

// ═══ 和 SDK 同形的 bridge ═══
const theme = P.get('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.dataset.theme = theme;
const info = { pluginId: 'local-models', theme, lang: P.get('lang') || 'zh', platform: P.get('platform') || 'web', user: null, mode: P.get('mode') || 'panel', app: null };
const themeFns = new Set();
export const bridge = {
  get info() { return info; },
  pluginId: 'local-models',
  embedded: false,
  ready: async () => info,
  async json(path, body) { try { return clone(await handle(path, body)); } catch (e) { console.warn('[mock]', path, e.message); throw e; } },
  on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); return () => listeners.get(ev).delete(fn); },
  onTheme(fn) { themeFns.add(fn); return () => themeFns.delete(fn); },
  toast(text) { console.log('[toast]', text); },
  async confirm({ title, desc }) { return window.confirm([title, desc].filter(Boolean).join('\n\n')); },
  back() { console.log('[mock] back'); },
  config: { get: async () => ({ schema: {}, config: { ...M.policy } }), set: async (p) => { Object.assign(M.policy, p); push(); return { ...M.policy }; } },
};
// 控制台用
window.__mock = {
  request, gen, state: () => snap(), M,
  theme(t) { document.documentElement.dataset.theme = t; info.theme = t; themeFns.forEach((fn) => fn(t)); },
};
// 「有要留意的」：那个下载接着走
// 显卡上正在出图（一张接一张）
if (P.get('imgq') === '1') {
  M.current = { id: 'qwen-image-2.1-local', phase: 'on', pct: 1, reason: 'request', by: 'studio', since: now() - 600e3 };
  M.gen = { model: 'qwen-image-2.1-local', who: 'studio', phase: 'sampling', step: 12, steps: 40, batchIndex: 1, count: 1 };
  M.queue = { who: 'dimensio', to: 'qwen3.8-27b', busy: 1, busyWho: ['studio'], busyImage: true, since: now() - 8000, scene: true };
  (async () => { for (let i = 13; i <= 40; i++) { await sleep(400); if (!M.gen || M.queue?.force || M.queue?.cancel) break; M.gen.step = i; push(); } })();
}
if (IMG === 'gen') { M.current = { id: 'qwen-image-2.1-local', phase: 'on', pct: 1, reason: 'request', by: 'studio', since: now() - 600e3 }; setTimeout(() => gen({ count: 2, steps: 40, loop: true }), 300); }
