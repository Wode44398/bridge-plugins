#!/usr/bin/env node
// 假的 venv 转发器：Windows 上 venv\Scripts\python.exe 只是个转发器，真正跑 server.py 的是它拉起的子进程。
//   node fake-launcher.mjs --pidfile <文件> -- <子进程参数…>
// 用同一个 node 起子进程（参数是 -- 后面那些），把子进程 PID 写进 pidfile，自己一直等到子进程退出再退。活满 3 分钟自杀。
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const i = argv.indexOf('--pidfile');
const pidfile = i >= 0 ? argv[i + 1] : '';
const rest = argv.slice(argv.indexOf('--') + 1);
const c = spawn(process.execPath, rest, { stdio: 'inherit', env: process.env });
if (pidfile) writeFileSync(pidfile, String(c.pid));
c.on('exit', (code) => process.exit(code ?? 0));
setTimeout(() => process.exit(0), 3 * 60_000).unref();
