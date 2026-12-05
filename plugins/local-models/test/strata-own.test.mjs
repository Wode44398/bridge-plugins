// 改过的权重（Heretic 这种微调版）用新版 Strata 跑：scan 按大小认成 UD-Q4_K_XL，但文件名不是 Strata 清单里的。
// 12-05 真机：插件只传文件夹，setup 按清单名找 → 「…-00001-of-00002.gguf is missing」；
// 就算起来了，准备出来的引擎视图按档位共用，官方那份比微调版新 → 静默跑成官方权重；
// 而 `strata launch --custom-label` 认不出 Qwen4（旧指纹表），不分自定义 id、照官方的 profile 和运行配置起 → 也是官方权重。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, writeFileSync, statSync, existsSync, rmSync } from 'node:fs';
import { createCandidates } from '../lib/strata-cand.mjs';
import { linkOrCopy } from '../lib/jobs.mjs';
import { launchArgs, installOwnArgs } from '../lib/strata-cli.mjs';
import { missingFiles } from '../lib/engines/strata2.mjs';
import { tmpDir } from './helpers.mjs';

const PIN1 = 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf';
const PIN2 = 'Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf';
const OWN1 = 'Qwen4-35B-A3B-Uncensored-Heretic-UD-Q4_K_XL-00001-of-00002.gguf';
const OWN2 = 'Qwen4-35B-A3B-Uncensored-Heretic-UD-Q4_K_XL-00002-of-00002.gguf';

function setup(names) {
  const t = tmpDir();
  const models = path.join(t.dir, 'models');
  const folder = path.join(models, 'Qwen4-35B-A3B-Heretic');
  mkdirSync(folder, { recursive: true });
  mkdirSync(path.join(t.dir, 'packs'), { recursive: true });
  for (const n of [...names, 'mmproj-BF16.gguf']) writeFileSync(path.join(folder, n), 'x'.repeat(8));
  // 官方那份以前准备过：共用 prepared 文件夹里有引擎视图和 MTP 草稿层
  const shared = path.join(models, 'qwen4-35b-a3b', 'prepared', 'UD-Q4_K_XL');
  mkdirSync(path.join(shared, 'mtp-rt'), { recursive: true });
  writeFileSync(path.join(shared, 'trunk40.gguf'), 'y'.repeat(16));
  for (const n of ['dense.bin', 'experts.bin', 'dense.txt']) writeFileSync(path.join(shared, 'mtp-rt', n), n);
  const m = {
    id: 'qwen4-35b-a3b-heretic', label: 'Qwen4 35B-A3B Heretic 无审查', meta: { arch: 'qwen4exp' },
    deploys: [{ id: 'llamacpp', kind: 'llamacpp', engine: 'llamacpp-b1', files: { model: path.join(folder, names[0]), mmproj: path.join(folder, 'mmproj-BF16.gguf') }, meta: { quant: 'UD-Q4_K_XL' } }],
  };
  const f = (n, role, pin) => ({ name: n, path: path.join(folder, n), bytes: 8, role, family: 'qwen4-35b-a3b', pinned_name: pin });
  const scanOut = {
    ok: true,
    files: [f('mmproj-BF16.gguf', 'mmproj', 'mmproj-BF16.gguf'), f(names[0], 'model', PIN1), f(names[1], 'ple', PIN2)],
    builds: [{
      family: 'qwen4-35b-a3b', model: 'UD-Q4_K_XL', can_start: true,
      files: [{ role: 'shard1', path: path.join(folder, names[0]), bytes: 8 }, { role: 'shard2', path: path.join(folder, names[1]), bytes: 8 }, { role: 'mmproj', path: path.join(folder, 'mmproj-BF16.gguf'), bytes: 8 }],
      prepared: [{ what: 'model view for the engine', name: 'trunk40.gguf', bytes: 24_125_226_112 }, { what: 'expert table', name: 'expert-profile-40x256.bin', bytes: 81_944 }],
    }],
    use: { family: 'qwen4-35b-a3b', model: 'UD-Q4_K_XL', gguf_dir: folder },
  };
  const cands = createCandidates({
    registry: { models: () => [m], model: (id) => (id === m.id ? m : null) },
    releaseEngine: () => ({ id: 'strata-release', dir: t.dir, port: 8082, version: '0.2.28' }),
    scan: async () => structuredClone(scanOut),
  });
  return { t, models, folder, shared, m, cands };
}

test('改过名字的权重：另起「<文件夹>-Strata」硬链接成清单名、带自己的名字、引擎视图不用共用的那份', async () => {
  const { t, models, folder, shared, m, cands } = setup([OWN1, OWN2]);
  try {
    await cands.refreshAll();
    const c = cands.get(m.id);
    assert.equal(c.status, 'ok');
    assert.equal(c.own, true);
    const target = path.join(models, 'Qwen4-35B-A3B-Heretic-Strata');
    const s = c.plan.strata;
    assert.equal(s.modelPath, target);
    assert.equal(s.customLabel, 'Qwen4 35B-A3B Heretic', '名字只留 ASCII（Strata 拿它做文件名时中文会被丢掉）');
    assert.deepEqual(c.plan.link.map((l) => [path.basename(l.from), path.basename(l.to), path.dirname(l.to)]), [
      [OWN1, PIN1, target], [OWN2, PIN2, target], ['mmproj-BF16.gguf', 'mmproj-BF16.gguf', target],
    ]);
    assert.ok(s.files.every((f) => path.dirname(f.path) === target));
    // 共用文件夹里官方的视图不能算「以前准备过」
    const view = c.files.find((f) => f.t === '引擎视图');
    assert.equal(view.st, 'prep');
    assert.deepEqual(c.plan.mtp, { from: path.join(shared, 'mtp-rt'), to: path.join(target, 'mtp-rt') });
    // 第一次经 strata install 装成「自定义」：文件夹 + 自己的名字 + 引擎视图准备在文件旁边；数据目录沿用模型文件夹上两层（那里有 packs）
    assert.deepEqual(c.plan.install, { family: 'qwen4-35b-a3b', model: 'UD-Q4_K_XL', dir: target, label: 'Qwen4 35B-A3B Heretic', dataDir: t.dir });
    const ia = installOwnArgs({ ...c.plan.install, dataDir: 'E:\LLM' }, c.launch);
    assert.deepEqual(ia, ['install', '--yes', '--no-start', '--family', 'qwen4-35b-a3b', '--model', 'UD-Q4_K_XL', '--gguf-dir', target, '--custom-label', 'Qwen4 35B-A3B Heretic',
      '--prepared-beside-files', '--context', '262144', '--vision', 'yes', '--mtp', 'on', '--kv', 'int8', '--data-dir', 'E:\LLM']);
    // 装好以后按自定义 id 起，带自己的 preset 名（profile 不和官方的 ud-q4_k_xl-256k 撞）；不再带 --model-path / --custom-label
    const a = launchArgs({ ...s, customId: 'qwen4-35b-a3b-custom-qwen4-35b-a3b-heretic' }, c.launch, 8082);
    assert.deepEqual(a.slice(0, 7), ['launch', '--family', 'qwen4-35b-a3b', '--model', 'qwen4-35b-a3b-custom-qwen4-35b-a3b-heretic', '--save-preset', 'Qwen4 35B-A3B Heretic']);
    assert.ok(!a.includes('--model-path') && !a.includes('--custom-label'));
    assert.ok(!a.some((x) => String(x).startsWith('mtp=')), '草稿层还没在文件旁边：不硬塞 --mtp（引擎会起不来）');

    // 任务里那一步：硬链接
    for (const l of c.plan.link) linkOrCopy(l.from, l.to);
    assert.equal(statSync(path.join(target, PIN1)).ino, statSync(path.join(folder, OWN1)).ino, '是硬链接，不是复制');

    // 准备好了（有内容、有 Strata 的戳）：再算候选就标「准备过」，不再链 MTP
    const trunk = path.join(target, 'trunk40.gguf');
    writeFileSync(trunk, 'z'.repeat(32));
    writeFileSync(trunk + '.prepared.json', '{}');
    mkdirSync(path.join(target, 'mtp-rt'), { recursive: true });
    writeFileSync(path.join(target, 'mtp-rt', 'dense.bin'), 'd');
    cands.invalidate(m.id);
    await cands.refreshAll();
    const c2 = cands.get(m.id);
    assert.equal(c2.files.find((f) => f.t === '引擎视图').st, 'ok');
    assert.equal(c2.plan.mtp, null);
    // 草稿层在文件旁边了：Strata 不给自定义版本开 MTP（按型号名判断），插件按官方的起法经 --set 交给引擎
    const am = launchArgs({ ...s, customId: 'qwen4-35b-a3b-custom-qwen4-35b-a3b-heretic' }, c.launch, 8082);
    const at = am.indexOf('--mtp');
    assert.deepEqual(am.slice(at, at + 8), ['--mtp', 'on', '--set', `mtp=${path.join(target, 'mtp-rt')}`, '--set', 'spec=3', '--set', 'spec-min-p=0.5']);
    assert.deepEqual(launchArgs({ ...s, customId: 'x' }, { ...c.launch, mtp: 4 }, 8082).filter((x) => /^spec=/.test(x)), ['spec=4']);
    const off = launchArgs({ ...s, customId: 'x' }, { ...c.launch, mtp: 0 }, 8082);
    assert.ok(off.includes('off') && !off.some((x) => /^mtp=/.test(x)), 'MTP 关掉时不加');
    assert.ok(!launchArgs({ family: 'qwen4-35b-a3b', model: 'UD-Q4_K_XL', modelPath: target }, c.launch, 8082).some((x) => /^mtp=/.test(x)), '官方那份照旧交给 Strata 自己');

    // 自定义版本文件旁边的引擎视图没了：报缺（不能让 Strata 去共用文件夹拿官方的）；别处准备的（打包）缺了照旧不算
    const eng = { dir: t.dir };
    const dep = { strata: { ...s, customId: 'x', files: [...s.files, { role: '引擎视图', path: trunk, prep: true }, { role: '专家打包', path: path.join(models, 'packs', 'x'), prep: true }] } };
    mkdirSync(path.join(t.dir, 'terminal', 'current', 'bin'), { recursive: true });
    writeFileSync(path.join(t.dir, 'terminal', 'current', 'bin', process.platform === 'win32' ? 'strata.cmd' : 'strata'), '');
    assert.deepEqual(missingFiles(dep, eng), []);
    rmSync(trunk);
    assert.deepEqual(missingFiles(dep, eng), [trunk]);
    cands.dispose();
  } finally { t.cleanup(); }
});

test('文件名就是清单里的：照旧直接用这个文件夹，不另起、不带自己的名字', async () => {
  const { t, folder, m, cands } = setup([PIN1, PIN2]);
  try {
    await cands.refreshAll();
    const c = cands.get(m.id);
    assert.equal(c.status, 'ok');
    assert.ok(!c.own);
    assert.equal(c.plan.strata.modelPath, folder);
    assert.equal(c.plan.strata.customLabel, undefined);
    assert.equal(c.plan.install, undefined);
    assert.ok(!existsSync(folder + '-Strata'));
    cands.dispose();
  } finally { t.cleanup(); }
});
