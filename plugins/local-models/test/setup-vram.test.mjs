import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../lib/vram.mjs';

afterEach(() => V._setRunner(null));

const SMI_NEW = 'NVIDIA-SMI 621.40                 KMD Version: 621.40        CUDA UMD Version: 13.5     |';
const SMI_OLD = '| NVIDIA-SMI 551.86                 Driver Version: 551.86       CUDA Version: 12.4     |';

function fakeNvidia(csv, header) {
  return {
    _fakeWin: false,
    run: async (file, args) => {
      if (file === 'nvidia-smi' && args.length === 0) return header;
      if (file === 'nvidia-smi' && String(args[0]).startsWith('--query-gpu')) return csv;
      if (file === 'nvidia-smi' && String(args[0]).startsWith('--query-compute-apps')) return '4242, llama-server, 20480\n111, chrome, 300\n';
      if (file === 'reg') return '';
      throw new Error('没有这个命令');
    },
    ps: async () => '',
  };
}

test('N 卡：nvidia-smi 读型号 / 显存 / 驱动 / 算力，新旧两种表头都认 CUDA 版本', async () => {
  V._setRunner(fakeNvidia('NVIDIA GeForce RTX 5090, 32607, 5025, 621.40, 12.0\n', SMI_NEW));
  let g = await V.gpuInfo();
  assert.equal(g.name, 'NVIDIA GeForce RTX 5090'); assert.equal(g.totalMiB, 32607); assert.equal(g.usedMiB, 5025);
  assert.equal(g.backend, 'cuda'); assert.equal(g.cuda, '13.5'); assert.equal(g.driver, '621.40');
  V._setRunner(fakeNvidia('NVIDIA GeForce RTX 3060, 12288, 900, 551.86, 8.6\n', SMI_OLD));
  g = await V.gpuInfo();
  assert.equal(g.cuda, '12.4'); assert.equal(g.totalMiB, 12288);
});

test('没有 N 卡也没有别的显卡：backend none', async () => {
  V._setRunner({ run: async () => { throw new Error('nope'); }, ps: async () => '' });
  const g = await V.gpuInfo();
  if (process.platform === 'darwin') return; // Mac 上走统一内存
  assert.equal(g.backend, 'none'); assert.equal(g.totalMiB, 0);
});

test('Windows 注册表：认 AMD 独显、跳过核显与虚拟显示器', () => {
  const text = [
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0000',
    '    DriverDesc    REG_SZ    AMD Radeon RX 7800 XT',
    '    DriverVersion    REG_SZ    32.0.12011.1036',
    '    MatchingDeviceId    REG_SZ    pci\\ven_1002&dev_747e',
    '    HardwareInformation.qwMemorySize    REG_QWORD    0x400000000',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0001',
    '    DriverDesc    REG_SZ    GameViewer Virtual Display Adapter',
    '    MatchingDeviceId    REG_SZ    Root\\GameViewerIddDriver',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0004',
    '    DriverDesc    REG_SZ    AMD Radeon(TM) Graphics',
    '    MatchingDeviceId    REG_SZ    PCI\\VEN_1002&DEV_13C0&REV_E5',
    '    HardwareInformation.qwMemorySize    REG_QWORD    0x80000000',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0005',
    '    DriverDesc    REG_SZ    Intel(R) Arc(TM) A770 Graphics',
    '    MatchingDeviceId    REG_SZ    PCI\\VEN_8086&DEV_56A0',
    '    HardwareInformation.qwMemorySize    REG_QWORD    0x3f8000000',
  ].join('\r\n');
  const list = V.parseRegAdapters(text);
  assert.equal(list.length, 3);
  assert.deepEqual(list.map((x) => [x.vendor, x.totalMiB, x.integrated]), [['amd', 16384, false], ['amd', 2048, true], ['intel', 16256, false]]);
});

test('估算：Qwen3.8 27B 用实测拟合（64k / 128k q8、256k q4，识图 + MTP）', () => {
  const meta = { arch: 'qwen35', params: '27B', layers: 65, embd: 5120, kvLayers: 16, kvHeads: 4, headDim: 256, sizeBytes: 17559178144 };
  const full = { vision: true, spec: 'mtp' };
  assert.equal(V.estimate({ meta }, { ctx: 65536, kv: 'q8_0', ...full }).total, 19220 + 44 * 64);
  assert.equal(V.estimate({ meta }, { ctx: 131072, kv: 'q8_0', ...full }).total, 19220 + 44 * 128);
  assert.equal(V.estimate({ meta }, { ctx: 262144, kv: 'q4_0', ...full }).total, 19220 + 28 * 256);
  // 关识图 −1136、关 MTP −2272
  assert.equal(V.estimate({ meta }, { ctx: 65536, kv: 'q8_0', vision: false, spec: 'off' }).total, 19220 - 1136 - 2272 + 44 * 64);
  // 作者重传的新文件大了 100 MB：按差值补
  const newer = V.estimate({ meta: { ...meta, sizeBytes: 17659407264 } }, { ctx: 65536, kv: 'q8_0', ...full }).total;
  assert.equal(newer, 19220 + 44 * 64 + Math.round((17659407264 - 17559178144) / 1048576));
});

test('估算：其余模型从头推，混合注意力只算有 KV 的层；推不出层数就偏大', () => {
  const hybrid = { arch: 'qwen35', params: '9B', layers: 32, kvLayers: 8, kvHeads: 4, headDim: 256, sizeBytes: 6e9 };
  const dense = { ...hybrid, kvLayers: null };
  const a = V.estimate({ meta: hybrid }, { ctx: 65536, kv: 'q8_0' });
  const b = V.estimate({ meta: dense }, { ctx: 65536, kv: 'q8_0' });
  assert.ok(b.kv > a.kv * 3.5);
  assert.equal(a.w, Math.round(6e9 / 1048576) + 450);
  const unknown = V.estimate({ meta: { sizeBytes: 1e9 } }, { ctx: 32768, kv: 'q8_0' });
  assert.ok(unknown.kv > 4000, '不知道结构时按 64 层 × 8 头 × 128 维算，偏大');
  const vis = V.estimate({ meta: hybrid, sizes: { model: 6e9, mmproj: 9e8 } }, { ctx: 32768, kv: 'q8_0', vision: true });
  assert.equal(vis.vision, Math.round(9e8 / 1048576) + 250);
});

test('校准：量到的真实占用优先，上下文不同按 KV 斜率推；落盘回调被调用', () => {
  const saved = [];
  V.configureVram({ saveCalib: (id, c) => saved.push([id, c]) });
  const meta = { arch: 'llama', layers: 32, kvHeads: 8, headDim: 128, sizeBytes: 4e9 };
  const m = { id: 'cal-test', meta };
  const before = V.estimate(m, { ctx: 32768, kv: 'q8_0' }).total;
  V.calibrate('cal-test', { ctx: 32768, kv: 'q8_0', vision: false, spec: 'off' }, { dedicatedMiB: 5000, sharedMiB: 500 });
  const at32 = V.estimate(m, { ctx: 32768, kv: 'q8_0' });
  assert.equal(at32.total, 5000); assert.equal(at32.calibrated, true);
  assert.notEqual(before, 5000);
  const at64 = V.estimate(m, { ctx: 65536, kv: 'q8_0' }).total;
  assert.equal(at64, Math.round(5000 + 32 * V.kvPer1k(meta, 'q8_0')));
  assert.equal(saved.length, 1); assert.equal(saved[0][1].vramMiB, 5000);
  // 换了 kv 量化：不用这条校准
  assert.equal(V.estimate(m, { ctx: 32768, kv: 'q4_0' }).calibrated, undefined);
  V.configureVram({});
});

test('放不放得下', () => {
  assert.equal(V.verdict(20000, 32000), 'ok');
  assert.equal(V.verdict(31000, 32000), 'tight');
  assert.equal(V.verdict(33000, 32000), 'over');
});

test('Linux：按 PID 读进程显存（nvidia-smi --query-compute-apps）', { skip: process.platform === 'win32' }, async () => {
  V._setRunner(fakeNvidia('X, 1, 1, 1, 1\n', SMI_NEW));
  assert.deepEqual(await V.processVram(4242), { dedicatedMiB: 20480, sharedMiB: 0 });
  assert.equal(await V.processVram(9999), null);
});

test('内存读数', () => {
  const r = V.ramInfo();
  assert.ok(r.totalGB > 0 && r.usedGB >= 0 && r.usedGB <= r.totalGB);
});
