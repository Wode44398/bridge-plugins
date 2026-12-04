import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doctor, tierOf, engineHints } from '../lib/hw.mjs';
import { tmp } from './setup-helpers.mjs';

// 假硬件（方案 11.8：8 GB N 卡、AMD、Mac、无显卡各一份）
const N8 = { name: 'NVIDIA GeForce RTX 4060', vendor: 'nvidia', totalMiB: 8188, usedMiB: 700, driver: '546.33', cuda: '12.3', cc: 8.9, integrated: false, backend: 'cuda' };
const AMD16 = { name: 'AMD Radeon RX 7800 XT', vendor: 'amd', totalMiB: 16384, integrated: false, backend: 'vulkan' };
const MAC32 = { name: 'Apple M3 Pro', vendor: 'apple', totalMiB: 24576, usedMiB: 8000, unified: true, unifiedGB: 32, integrated: false, backend: 'metal' };
const IGPU = { name: 'AMD Radeon(TM) Graphics', vendor: 'amd', totalMiB: 2048, integrated: true, backend: 'vulkan' };
const N32 = { name: 'NVIDIA GeForce RTX 5090', vendor: 'nvidia', totalMiB: 32607, usedMiB: 5000, driver: '621.40', cuda: '13.5', cc: 12, integrated: false, backend: 'cuda' };

const base = (t, extra = {}) => ({ quick: false, modelDir: t.dir, _net: { plan: { github: { via: 'direct', mbps: 40 }, ms: { via: 'direct', mbps: 50 }, hf: { via: 'proxy', mbps: 6 } }, results: {} }, _defender: [], _writable: true, _portFree: true, routerPort: 8090, ...extra });

test('档位', () => {
  assert.equal(tierOf({ gpu: N8, platform: 'win32' }), '8g');
  assert.equal(tierOf({ gpu: { ...N8, totalMiB: 12288 }, platform: 'win32' }), '12g');
  assert.equal(tierOf({ gpu: AMD16, platform: 'linux' }), '16g');
  assert.equal(tierOf({ gpu: { ...N8, totalMiB: 24564 }, platform: 'win32' }), '24g');
  assert.equal(tierOf({ gpu: N32, platform: 'win32' }), '32g+');
  assert.equal(tierOf({ gpu: null, ramGB: 64, platform: 'linux' }), 'cpu');
  assert.equal(tierOf({ gpu: IGPU, platform: 'win32' }), 'cpu');
  assert.equal(tierOf({ gpu: MAC32, ramGB: 32, platform: 'darwin', arch: 'arm64' }), 'mac-32');
  assert.equal(tierOf({ gpu: { ...MAC32, unifiedGB: 16 }, platform: 'darwin', arch: 'arm64' }), 'mac-16');
  assert.equal(tierOf({ gpu: null, ramGB: 16, platform: 'darwin', arch: 'x64' }), 'cpu');
});

test('8 GB N 卡、老驱动：显卡项提示升级驱动，档位 8g', async () => {
  const t = tmp();
  try {
    const r = await doctor(base(t, { _gpus: [{ ...N8, driver: '531.18' }], _ram: { totalGB: 16, usedGB: 6 }, _platform: 'win32', _arch: 'x64', _container: null }));
    assert.equal(r.tier, '8g');
    const g = r.checks.find((c) => c.id === 'gpu');
    assert.equal(g.ok, 'warn'); assert.match(g.fix, /驱动.*太旧/);
    assert.ok(r.checks.find((c) => c.id === 'net-models').value.includes('ModelScope 直连 50'));
    assert.ok(r.checks.every((c) => typeof c.title === 'string' && ['ok', 'warn', 'fail'].includes(c.ok)));
    assert.deepEqual(engineHints(r), { platform: 'win32', arch: 'x64', vendor: 'nvidia', cuda: '12.3', cc: 8.9, driver: '531.18' });
  } finally { t.cleanup(); }
});

test('AMD 16 GB：档位 16g，没有驱动告警', async () => {
  const t = tmp();
  try {
    const r = await doctor(base(t, { _gpus: [AMD16], _ram: { totalGB: 32, usedGB: 8 }, _platform: 'linux', _arch: 'x64', _container: null }));
    assert.equal(r.tier, '16g');
    assert.equal(r.checks.find((c) => c.id === 'gpu').ok, 'ok');
  } finally { t.cleanup(); }
});

test('Docker 里看不到显卡：给出 compose 里要加的几行', async () => {
  const t = tmp();
  try {
    const r = await doctor(base(t, { _gpus: [], _ram: { totalGB: 8, usedGB: 3 }, _platform: 'linux', _arch: 'x64', _container: 'docker' }));
    assert.equal(r.tier, 'cpu');
    const c = r.checks.find((x) => x.id === 'container');
    assert.equal(c.ok, 'warn'); assert.match(c.fix, /driver: nvidia/); assert.match(c.fix, /capabilities: \[gpu\]/);
    assert.equal(r.checks.find((x) => x.id === 'gpu').ok, 'warn');
    assert.equal(r.checks.find((x) => x.id === 'ram').ok, 'warn');
  } finally { t.cleanup(); }
});

test('Mac 32 GB：档位 mac-32；目录写不进去算失败；端口被占给提示；Defender 拦过就明说', async () => {
  const t = tmp();
  try {
    const r = await doctor(base(t, { _gpus: [MAC32], _ram: { totalGB: 32, usedGB: 12 }, _platform: 'darwin', _arch: 'arm64', _container: null, _writable: false, _portFree: false, _defender: [{ res: 'file:_C:\\x\\bin\\llama.cpp\\llama-server.exe', at: '2026-12-01' }] }));
    assert.equal(r.tier, 'mac-32');
    assert.equal(r.checks.find((c) => c.id === 'disk').ok, 'fail');
    assert.equal(r.checks.find((c) => c.id === 'port').ok, 'warn');
    assert.match(r.checks.find((c) => c.id === 'antivirus').fix, /隔离/);
    assert.match(r.summary, /过不去/);
  } finally { t.cleanup(); }
});

test('网络都不通：模型下载项失败，给出别的路', async () => {
  const t = tmp();
  try {
    const r = await doctor(base(t, { _gpus: [N32], _ram: { totalGB: 96, usedGB: 30 }, _platform: 'win32', _arch: 'x64', _container: null, _net: { plan: { github: null, ms: null, hf: null }, results: {} } }));
    assert.equal(r.checks.find((c) => c.id === 'net-github').ok, 'fail');
    assert.equal(r.checks.find((c) => c.id === 'net-models').ok, 'fail');
    assert.equal(r.tier, '32g+');
  } finally { t.cleanup(); }
});

test('quick：不测速、不查杀毒软件', async () => {
  const t = tmp();
  try {
    const r = await doctor({ ...base(t), quick: true, _net: undefined, _defender: undefined, _gpus: [N32], _ram: { totalGB: 96, usedGB: 30 }, _platform: 'win32', _arch: 'x64', _container: null });
    assert.ok(!r.checks.some((c) => c.id.startsWith('net-') || c.id === 'antivirus'));
  } finally { t.cleanup(); }
});
