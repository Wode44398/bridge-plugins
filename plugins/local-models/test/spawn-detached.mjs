// 测试用：扮演「bridge 进程」——用 lib/proc.mjs 脱离进程树起一个假引擎，把 { pid, created, wrapper? } 打到标准输出，
// 然后自己一直活着（等测试用 taskkill /T /F 收它的树）。60 秒后自己退出防孤儿。
//   node spawn-detached.mjs <端口> <模式：direct | wrapped | start>
import { launchDetached } from '../lib/proc.mjs';
import { FAKE } from './helpers.mjs';
import os from 'node:os';
import path from 'node:path';

const port = process.argv[2];
const mode = process.argv[3] || 'direct';
const args = [FAKE, '--port', port, '--load-ms', '200', '--life-min', '2'];
const opts = { exe: process.execPath, args };
if (mode !== 'direct') Object.assign(opts, { env: { LM_TEST: '1' }, logFile: path.join(os.tmpdir(), `lm-detach-${port}.log`) });
if (mode === 'start') opts.via = 'start';
try {
  const h = await launchDetached(opts);
  process.stdout.write(JSON.stringify(h) + '\n');
} catch (e) {
  process.stdout.write(JSON.stringify({ error: String(e?.message || e) }) + '\n');
}
setTimeout(() => process.exit(0), 60_000);
setInterval(() => {}, 1000);
