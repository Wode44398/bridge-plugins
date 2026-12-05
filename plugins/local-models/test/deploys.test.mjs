// 0.3.0：一个模型多份部署。登记表的存 / 读 / 改、老记录升级与并模型、新版 Strata 的 launch 参数、请求改写、调度按「模型 + 部署」认槽。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dataPaths, ensureDirs } from '../lib/paths.mjs';
import { createStateFile } from '../lib/store.mjs';
import { createRegistry, cleanModel, flatten, splitRef, DEP_META } from '../lib/registry.mjs';
import { migrateDeploys } from '../lib/migrate.mjs';
import { launchArgs, lastJson, configOfCmd } from '../lib/strata-cli.mjs';
import { rewriteBody } from '../lib/thinking.mjs';
import { modelSpec, menuLabel } from '../lib/publish.mjs';
import { strata2Estimate, strataCtxMax, spdOf } from '../lib/deploys.mjs';
import { createSupervisor } from '../lib/supervisor.mjs';
import { createRouter } from '../lib/router.mjs';
import { createReqLog } from '../lib/reqlog.mjs';
import { findFreePort } from '../lib/proc.mjs';
import { testEngine, tmpDir, sleep } from './helpers.mjs';

const llamaRec = (o = {}) => ({
  id: 'qwen4-35b-a3b', label: 'Qwen4 35B-A3B', kind: 'llamacpp', engine: 'llamacpp-b1-cuda',
  files: { model: 'E:\\LLM\\Qwen4-UD-Q4_K_M-00001-of-00002.gguf', mmproj: 'E:\\LLM\\mmproj.gguf' },
  launch: { ctx: 131072, kv: 'q8_0', vision: true, spec: 'mtp', specN: 2 },
  thinking: { template: 'qwen4' }, agents: ['claude', 'dimensio'],
  meta: { arch: 'qwen4exp', ctxTrain: 262144, quant: 'UD-Q4_K_M', sizeBytes: 36e9, bench: { decode: 131 }, calib: { vramMiB: 27074 }, source: { hub: 'modelscope', repo: 'unsloth/Qwen4-35B-A3B-GGUF' } },
  ...o,
});
// 存盘的样子：模型层 + deploys（顶层不带部署字段；带了就当成「拍平的视图写回」）
const withDeploys = (deploys, active) => ({ id: 'qwen4-35b-a3b', label: 'Qwen4 35B-A3B', thinking: { template: 'qwen4' }, agents: ['claude'], meta: { arch: 'qwen4exp' }, deploys, active });
const strataDep = (o = {}) => ({
  id: 'strata', kind: 'strata', engine: 'strata-release', build: 'UD-Q4_K_XL',
  strata: { family: 'qwen4-35b-a3b', model: 'UD-Q4_K_XL', modelPath: 'E:\\LLM\\Qwen4-UD-Q4_K_XL', files: [{ role: '权重', path: 'E:\\LLM\\Qwen4-UD-Q4_K_XL\\a.gguf', bytes: 1 }] },
  launch: { ctx: 262144, kv: 'int8', vision: true, mtp: 2, parallel: 1 },
  meta: { quant: 'UD-Q4_K_XL', bench: { decode: 183 } },
  ...o,
});

test('老的拍平记录升级成一份部署：部署字段与部署那层的 meta 归到部署，别的归模型；读出来是拍平的', () => {
  const rec = cleanModel(llamaRec());
  assert.equal(rec.kind, undefined, '存盘的样子顶层不带部署字段');
  assert.equal(rec.deploys.length, 1);
  const d = rec.deploys[0];
  assert.equal(d.id, 'llamacpp');
  assert.equal(d.kind, 'llamacpp');
  assert.equal(d.build, 'UD-Q4_K_M', '没写 build 的按量化记');
  assert.equal(d.launch.ctx, 131072);
  assert.deepEqual(Object.keys(d.meta).sort(), ['bench', 'calib', 'quant', 'sizeBytes', 'source'].sort());
  assert.deepEqual(Object.keys(rec.meta).sort(), ['arch', 'ctxTrain']);
  assert.equal(rec.active, 'llamacpp');
  const v = flatten(rec);
  assert.equal(v.kind, 'llamacpp');
  assert.equal(v.launch.ctx, 131072);
  assert.equal(v.meta.arch, 'qwen4exp');
  assert.equal(v.meta.bench.decode, 131);
  assert.equal(v.dep, 'llamacpp');
  assert.ok(DEP_META.includes('bench') && !DEP_META.includes('arch'));
  // 图像 / 已在跑的服务不分部署
  assert.equal(cleanModel({ id: 'ext', kind: 'external', external: { baseUrl: 'http://x/v1', remote: 'm' } }).deploys, undefined);
  assert.deepEqual(splitRef('Qwen4-35B-A3B@Strata'), { id: 'qwen4-35b-a3b', dep: 'strata' });
  assert.deepEqual(splitRef('qwen4-35b-a3b'), { id: 'qwen4-35b-a3b', dep: '' });
});

test('登记表：加一份部署、点名找、换在用的、移掉；改的是在用的那份；拍平记录写回只换那一份', () => {
  const t = tmpDir();
  try {
    const paths = dataPaths(t.dir); ensureDirs(paths);
    const reg = createRegistry(paths);
    reg.upsertModel(llamaRec());
    const added = reg.addDeploy('qwen4-35b-a3b', { ...strataDep(), trial: true });
    assert.equal(added.dep, 'strata');
    assert.equal(added.kind, 'strata');
    assert.equal(added.trial, true);
    assert.equal(reg.model('qwen4-35b-a3b').dep, 'llamacpp', '加的不改在用的那份');
    assert.equal(reg.find('qwen4-35b-a3b@strata').kind, 'strata');
    assert.equal(reg.find('qwen4-35b-a3b@nope'), null);
    assert.equal(reg.modelAt('qwen4-35b-a3b', 'strata').launch.ctx, 262144);
    // 试用的那份不能被当成在用的读出来
    assert.equal(reg.model('qwen4-35b-a3b').kind, 'llamacpp');
    // 改指定的那份
    reg.patchDeploy('qwen4-35b-a3b', 'strata', { trial: false, meta: { bench: { decode: 190 } } });
    assert.equal(reg.modelAt('qwen4-35b-a3b', 'strata').trial, undefined);
    assert.equal(reg.modelAt('qwen4-35b-a3b', 'strata').meta.bench.decode, 190);
    assert.equal(reg.model('qwen4-35b-a3b').meta.bench.decode, 131, '在用那份的测速不受影响');
    // patchModel 改在用的那份 + 模型层
    reg.patchModel('qwen4-35b-a3b', { launch: { ctx: 65536 }, agents: ['claude'] });
    assert.equal(reg.modelAt('qwen4-35b-a3b', 'llamacpp').launch.ctx, 65536);
    assert.equal(reg.modelAt('qwen4-35b-a3b', 'strata').launch.ctx, 262144);
    assert.deepEqual(reg.modelAt('qwen4-35b-a3b', 'strata').agents, ['claude'], '去向是模型的');
    // 换在用的
    const sw = reg.setActive('qwen4-35b-a3b', 'strata');
    assert.equal(sw.kind, 'strata');
    assert.equal(reg.model('qwen4-35b-a3b').launch.ctx, 262144);
    assert.throws(() => reg.removeDeploy('qwen4-35b-a3b', 'strata'), /在用的那份/);
    // 拍平的老记录写回（下载完确认这类）：只换在用的那份，另一份留着
    reg.upsertModel({ ...llamaRec(), kind: 'strata', engine: 'strata-release', strata: strataDep().strata, launch: { ctx: 131072, kv: 'int8', vision: true, mtp: 1 } });
    const r = reg.records().find((x) => x.id === 'qwen4-35b-a3b');
    assert.equal(r.deploys.length, 2);
    assert.equal(r.deploys.find((x) => x.id === 'strata').launch.mtp, 1);
    assert.equal(r.deploys.find((x) => x.id === 'llamacpp').launch.ctx, 65536);
    const gone = reg.removeDeploy('qwen4-35b-a3b', 'llamacpp');
    assert.equal(gone.deploys.length, 1);
    // 存盘是 v2、顶层不带部署字段
    const j = JSON.parse(readFileSync(paths.models, 'utf8'));
    assert.equal(j.v, 2);
    assert.equal(j.models[0].kind, undefined);
    assert.equal(j.models[0].deploys[0].kind, 'strata');
  } finally { t.cleanup(); }
});

test('迁移：老版 Strata 的三条并回两个模型（IQ3_S 与 NVFP4 是一个模型的两份部署、Orca 单独），旧 id 留作别名；名字里的「 · 」去掉；只做一次', () => {
  const t = tmpDir();
  try {
    const paths = dataPaths(t.dir); ensureDirs(paths);
    const reg = createRegistry(paths);
    const old = (id, variant, label, agents, aliases = []) => ({ id, label, kind: 'strata', engine: 'strata', strata: { variant, configs: [`${variant}.json`], names: [id], required: [] }, launch: { ctx: 131072, kv: 'int8', vision: true, stream: true }, thinking: { template: 'qwen38', def: 'medium' }, agents, aliases, meta: { arch: 'qwen3.8-flash-next', ramGB: 49.8, quant: variant } });
    reg.upsertModel(old('strata-flash-iq3s', 'flash-iq3s', 'Strata · 官方 IQ3_S', ['claude', 'dimensio'], ['strata-orca']));
    reg.upsertModel(old('strata-orca-iq3xxs', 'orca-iq3xxs', 'Strata · Orca 无审查 IQ3_XXS', ['claude']));
    reg.upsertModel(old('strata-flash-nvfp4', 'flash-nvfp4', 'Strata · NVIDIA NVFP4（QAD）', ['dimensio', 'codex']));
    reg.upsertModel({ ...llamaRec({ id: 'qwen4-35b-a3b-heretic', label: 'Qwen4 35B-A3B · Heretic 无审查' }) });
    const r = migrateDeploys({ registry: reg });
    assert.equal(r.done, true);
    const fn = reg.model('qwen3.8-flash-next');
    assert.equal(fn.label, 'Qwen3.8 Flash-Next 125B');
    assert.deepEqual(fn.deploys.map((d) => [d.id, d.build]), [['iq3s', 'GSQ-RCO IQ3_S'], ['nvfp4', 'NVFP4（QAD）']]);
    assert.equal(fn.active, 'iq3s');
    assert.deepEqual(fn.agents, ['claude', 'dimensio', 'codex'], '去向取并集');
    assert.deepEqual(fn.aliases.sort(), ['strata-flash-iq3s', 'strata-flash-nvfp4', 'strata-orca'].sort());
    assert.equal(reg.find('strata-orca').id, 'qwen3.8-flash-next', '老会话的名字照旧找得到');
    assert.equal(reg.find('strata-flash-nvfp4').id, 'qwen3.8-flash-next');
    const orca = reg.model('qwen3.8-flash-next-orca');
    assert.equal(orca.label, 'Qwen3.8 Flash-Next 125B Orca 无审查');
    assert.deepEqual(orca.aliases, ['strata-orca-iq3xxs']);
    assert.equal(reg.model('strata-flash-iq3s'), null);
    assert.equal(reg.model('qwen4-35b-a3b-heretic').label, 'Qwen4 35B-A3B Heretic 无审查');
    assert.equal(reg.modelAt('qwen3.8-flash-next', 'nvfp4').meta.ramGB, 49.8, '部署的 meta 跟着走');
    assert.equal(migrateDeploys({ registry: reg }).done, false, '只做一次');
  } finally { t.cleanup(); }
});

test('新版 Strata 的 launch 参数：Qwen4 不另指草稿器；Flash-Next 系一律 MTP（不另下 DFlash2）；MTP 关 / 改草稿数；用自己的文件', () => {
  const a = launchArgs({ family: 'qwen4-35b-a3b', model: 'UD-Q4_K_XL', modelPath: 'E:\\LLM\\Q' }, { ctx: 262144, kv: 'int8', vision: true, mtp: 2, parallel: 1 }, 8082);
  assert.deepEqual(a, ['launch', '--family', 'qwen4-35b-a3b', '--model', 'UD-Q4_K_XL', '--model-path', 'E:\\LLM\\Q', '--context', '262144', '--kv', 'int8', '--vision', 'on', '--parallel', '1', '--mtp', 'on', '--port', '8082', '--access', 'local', '--no-api-key', '--tune', 'skip']);
  const b = launchArgs({ family: 'qwen', model: 'iq3_s' }, { ctx: 131072, mtp: 3, vision: false }, 8082);
  assert.ok(b.includes('--drafting') && b[b.indexOf('--drafting') + 1] === 'mtp');
  assert.ok(b.includes('--set') && b[b.indexOf('--set') + 1] === 'spec=3');
  assert.equal(b[b.indexOf('--vision') + 1], 'off');
  const c = launchArgs({ family: 'unsloth', model: 'UD-IQ3_XXS', modelPath: 'E:\\o', customLabel: 'Orca' }, { ctx: 131072, mtp: 0 }, 8083);
  assert.equal(c[c.indexOf('--mtp') + 1], 'off');
  assert.equal(c[c.indexOf('--custom-label') + 1], 'Orca');
  assert.equal(c[c.indexOf('--port') + 1], '8083');
  assert.deepEqual(lastJson('Loading…\n{"schema_version": 1, "ok": true, "urls": ["http://127.0.0.1:8082"]}\n').urls, ['http://127.0.0.1:8082']);
  assert.equal(configOfCmd('python.exe -m serve.server --engine strata --config C:\\Users\\x\\AppData\\Local\\Strata\\launch\\ud-256k.json --port 8082'), 'C:\\Users\\x\\AppData\\Local\\Strata\\launch\\ud-256k.json');
});

test('请求改写：新版 Strata 顶层也写档位（关 → none），流式补 include_usage；老版照旧换服务名', () => {
  const v2 = flatten(cleanModel(withDeploys([strataDep()], 'strata')));
  assert.equal(v2.kind, 'strata');
  const on = rewriteBody({ model: 'x', stream: true, reasoning_effort: 'medium', messages: [] }, v2);
  assert.equal(on.chat_template_kwargs.reasoning_effort, 'high', 'Qwen4 模板没有 medium');
  assert.equal(on.reasoning_effort, 'high');
  assert.deepEqual(on.stream_options, { include_usage: true });
  assert.equal(on.model, 'x', '新版不换名字');
  const off = rewriteBody({ model: 'x', chat_template_kwargs: { enable_thinking: false }, messages: [] }, v2);
  assert.equal(off.reasoning_effort, 'none');
  assert.equal(off.stream_options, undefined, '非流式不加');
  const v1 = flatten(cleanModel({ id: 'f', kind: 'strata', engine: 'strata', strata: { variant: 'flash-iq3s', names: ['strata-flash-iq3s'] }, thinking: { template: 'qwen38' } }));
  const o1 = rewriteBody({ model: 'f', messages: [] }, v1);
  assert.equal(o1.model, 'strata-flash-iq3s');
  assert.equal(o1.reasoning_effort, undefined);
});

test('发布：菜单名带在用那份的引擎；上下文跟着在用的那份；新版 Strata 有识图文件才标能看图', () => {
  const rec = cleanModel(withDeploys([{ id: 'llamacpp', kind: 'llamacpp', engine: 'l', files: llamaRec().files, launch: { ctx: 131072, vision: true } }, strataDep()], 'strata'));
  const s = modelSpec(flatten(rec));
  assert.equal(s.label, 'Qwen4 35B-A3B · Strata');
  assert.equal(s.contextWindow, 262144);
  assert.equal(s.vision, false, '登记的文件里没有识图模块');
  const withMm = flatten(cleanModel(withDeploys([strataDep({ strata: { ...strataDep().strata, files: [{ role: '识图模块', path: 'E:\\m\\mmproj-BF16.gguf', bytes: 1 }] } })], 'strata')));
  assert.equal(modelSpec(withMm).vision, true);
  assert.equal(menuLabel(flatten(cleanModel(llamaRec()))), 'Qwen4 35B-A3B · llama.cpp');
  assert.equal(menuLabel({ label: 'Ollama 里的', kind: 'external' }), 'Ollama 里的');
});

test('新版 Strata 的估算：显存是固定几样 + 专家缓存（吃满剩下的，不溢出）；上下文开大只涨内存', () => {
  const rec = { strata: { family: 'qwen4-35b-a3b' }, launch: { ctx: 262144, kv: 'int8', vision: true, mtp: 2 } };
  const a = strata2Estimate(rec, {}, { availMiB: 29_800, ramAvailGB: 70 });
  assert.equal(a.cacheMiB, a.expertsMiB, '5090 上专家全进显存');
  assert.ok(a.total < 29_800);
  assert.ok(Math.abs(a.ram.needGB - 40.6) < 0.6, `内存约 40.6 GB：${a.ram.needGB}`);
  const b = strata2Estimate(rec, { ctx: 1_048_576 }, { availMiB: 29_800, ramAvailGB: 70 });
  assert.equal(b.total, a.total, '上下文开大显存不变');
  assert.ok(b.ram.needGB > a.ram.needGB + 7);
  const small = strata2Estimate(rec, {}, { availMiB: 16_000, ramAvailGB: 70 });
  assert.equal(small.verdict, 'partial');
  assert.ok(small.cacheMiB < small.expertsMiB);
  assert.equal(strata2Estimate(rec, {}, { availMiB: 29_800, ramAvailGB: 20 }).verdict, 'over');
  assert.equal(strataCtxMax({ family: 'qwen4-35b-a3b', model: 'UD-Q4_K_XL' }), 1_048_576);
  assert.equal(strataCtxMax({ family: 'qwen4-35b-a3b', model: 'Ultra' }), 524_288);
  assert.equal(strataCtxMax({ family: 'qwen' }), 262_144);
  // 对比表的数：只用量过的
  const sp = spdOf({ kind: 'strata', strata: { family: 'qwen4-35b-a3b' }, launch: { ctx: 262144 }, meta: { bench: { decode: 183.4, think: 197, prefill: 6900, prefillTokens: 8000 }, calib: { vramMiB: 26520, loadMs: 45000 }, ramMeasuredGB: 40.6 } }, {});
  assert.deepEqual([sp.zh, sp.think, sp.prefill, sp.vramGB, sp.ramGB, sp.loadSec, sp.ctxMax], [183, 197, 6900, 25.9, 40.6, 45, 1_048_576]);
  const sp2 = spdOf({ kind: 'llamacpp', launch: { ctx: 131072 }, meta: { bench: { decode: 120, prefill: 180, prefillTokens: 20 } } }, { llamaMax: 131072 });
  assert.equal(sp2.prefill, undefined, '短提示量的读入不算数');
  assert.equal(sp2.ctxNote, '再大会溢出');
});

test('调度按「模型 + 部署」认槽：agent 要在用的那份；点名一份试用的部署单独加载；换了在用的那份 reload 按新的起', async () => {
  const t = tmpDir();
  const paths = dataPaths(t.dir); ensureDirs(paths);
  const state = createStateFile(paths.state);
  const reg = createRegistry(paths);
  const p1 = await findFreePort(19500 + Math.floor(Math.random() * 300));
  reg.upsertEngine({ id: 'llamacpp-b1-cuda', kind: 'llamacpp', version: 'b1', dir: 'E:\\l' });
  reg.upsertEngine({ id: 'strata-release', kind: 'strata', channel: 'release', version: '0.2.28', dir: 'E:\\s', port: p1 });
  reg.upsertModel(llamaRec());
  reg.addDeploy('qwen4-35b-a3b', { ...strataDep(), trial: true });
  const eng = testEngine();
  const sup = createSupervisor({ registry: reg, engines: { llamacpp: eng, strata: eng }, state, paths, policy: () => ({ autoLoad: true, autoSwitch: true, idleMinutes: 0, routerPort: 0 }), pollMs: 50, healthMs: 0, llamaPortBase: p1 + 1 });
  const waitOn = async (dep) => { for (let i = 0; i < 200; i++) { const c = sup.snapshot().current; if (c && c.phase === 'on' && (c.dep || '') === dep) return c; await sleep(50); } throw new Error('等不到 ' + dep); };
  try {
    // 试用那份
    sup.load('qwen4-35b-a3b', { dep: 'strata' });
    const c1 = await waitOn('strata');
    assert.equal(c1.reason, 'test', '试用部署的加载记成 test');
    assert.equal(sup.current().dep, 'strata');
    // agent 要的是在用的那份（llama.cpp）：要换
    const lease = await sup.ensure('qwen4-35b-a3b', { who: 'claude' });
    assert.equal(sup.current().dep, 'llamacpp');
    lease.release();
    // 点名也认
    const l2 = await sup.ensure('qwen4-35b-a3b@strata', { who: 'bench' });
    assert.equal(sup.current().dep, 'strata');
    l2.release();
    // 换在用的那份 → 在跑旧的那份时 reload 按新的起
    reg.patchDeploy('qwen4-35b-a3b', 'strata', { trial: false });
    sup.load('qwen4-35b-a3b');
    await waitOn('llamacpp');
    reg.setActive('qwen4-35b-a3b', 'strata');
    assert.equal(sup.reload('qwen4-35b-a3b'), true);
    await waitOn('strata');
    assert.equal(eng.starts.length, 5);
    assert.ok(Object.keys(state.get().loadMs).some((k) => k === 'qwen4-35b-a3b@strata'), '加载用时按部署记');
  } finally { sup.dispose(); eng.killAll(); await sleep(100); t.cleanup(); }
});

test('路由点名「模型@部署」：请求交给那一份，不被当成在用的那份换下去（试新部署测速时）', async () => {
  const t = tmpDir();
  const paths = dataPaths(t.dir); ensureDirs(paths);
  const state = createStateFile(paths.state);
  const reg = createRegistry(paths);
  const p1 = await findFreePort(19500 + Math.floor(Math.random() * 300));
  reg.upsertEngine({ id: 'llamacpp-b1-cuda', kind: 'llamacpp', version: 'b1', dir: 'E:\l' });
  reg.upsertEngine({ id: 'strata-release', kind: 'strata', channel: 'release', version: '0.2.28', dir: 'E:\s', port: p1 });
  reg.upsertModel(llamaRec());
  reg.addDeploy('qwen4-35b-a3b', { ...strataDep(), trial: true });
  const eng = testEngine();
  const sup = createSupervisor({ registry: reg, engines: { llamacpp: eng, strata: eng }, state, paths, policy: () => ({ autoLoad: true, autoSwitch: true, idleMinutes: 0, routerPort: 0 }), pollMs: 50, healthMs: 0, llamaPortBase: p1 + 1 });
  const reqlog = createReqLog({ file: paths.requests, oldFile: paths.requestsOld });
  const router = createRouter({ registry: reg, supervisor: sup, reqlog, key: () => 'k', keepaliveMs: 200, nonStreamWaitMs: 30_000 });
  const rport = await router.listen(await findFreePort(19800 + Math.floor(Math.random() * 150)));
  const call = async (model) => {
    const r = await fetch(`http://127.0.0.1:${rport}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer k' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }) });
    await r.text();
    return r.status;
  };
  try {
    assert.equal(await call('qwen4-35b-a3b@strata'), 200);
    assert.equal(sup.current().dep, 'strata');
    assert.equal(await call('qwen4-35b-a3b@strata'), 200);
    assert.equal(eng.starts.length, 1, '点名同一份部署：不换、不重起');
    assert.equal(await call('qwen4-35b-a3b'), 200);
    assert.equal(sup.current().dep, 'llamacpp', '只写模型 id：用在用的那份');
    assert.equal(await call('qwen4-35b-a3b@nope'), 404);
  } finally { sup.dispose(); await router.close(); eng.killAll(); await sleep(100); t.cleanup(); }
});
