// 空白模式拼上下文：编码识别、顺序、各档开关、上限、成员只认工作目录里的文件、附件展开。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeText, buildContext, inlineFiles, memoryFiles, roughTokens, TOOLSETS } from './context.mjs';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'blank-mode-'));
test.after(() => { try { rmSync(tmp, { recursive: true, force: true }); } catch {} });

const ws = path.join(tmp, 'ws');
const mem = path.join(tmp, 'mem');
mkdirSync(ws, { recursive: true }); mkdirSync(mem, { recursive: true });
const userMd = path.join(tmp, 'user-CLAUDE.md');
writeFileSync(userMd, '用户级说明');
writeFileSync(path.join(ws, 'CLAUDE.md'), '项目说明');
writeFileSync(path.join(mem, 'MEMORY.md'), '# 索引\n- [a](a.md)');
writeFileSync(path.join(mem, 'MEMORY-x.md'), '分区索引');
writeFileSync(path.join(mem, 'a.md'), '第一篇');
writeFileSync(path.join(mem, 'b.md'), '第二篇'.repeat(500));
writeFileSync(path.join(ws, '设定集.md'), '﻿主角：林舟');
// GB18030 编码的「第一章 风起」
writeFileSync(path.join(ws, 'novel-gbk.txt'), Buffer.from([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x20, 0xb7, 0xe7, 0xc6, 0xf0]));
writeFileSync(path.join(ws, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
writeFileSync(path.join(tmp, 'outside.md'), '工作目录外');
const files = [{ path: userMd, scope: 'user' }, { path: path.join(ws, 'CLAUDE.md'), scope: 'project' }];
const base = { claudeMd: 'all', memory: 'index', extraFiles: [], systemPrompt: '' };

test('缺省只带这个项目的 CLAUDE.md：全局指令（用户级）要明确选 all 才带', async () => {
  const c = await buildContext({ cwd: ws, cfg: { memory: 'none' }, instructionFiles: files, memoryDir: mem });
  assert.ok(!c.prompt.includes('用户级说明') && c.prompt.includes('项目说明'));
});

test('编码：UTF-8（去 BOM）、GBK、UTF-16，二进制认不出', () => {
  assert.equal(decodeText(Buffer.from('﻿你好')), '你好');
  assert.equal(decodeText(Buffer.from([0xc4, 0xe3, 0xba, 0xc3])), '你好');
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好', 'utf16le')])), '你好');
  assert.equal(decodeText(Buffer.from([1, 2, 0, 3])), null);
});

test('顺序：开头的话 → CLAUDE.md（用户级在前）→ 记忆索引 → 指定文件；每份一个 document 块', async () => {
  const c = await buildContext({ cwd: ws, cfg: { ...base, systemPrompt: '你是续写者。', extraFiles: ['设定集.md', 'novel-gbk.txt', '不存在.md', 'pic.png'] }, instructionFiles: files, memoryDir: mem });
  const order = ['你是续写者。', '用户级说明', '项目说明', '# 索引', '主角：林舟', '第一章 风起'].map((s) => c.prompt.indexOf(s));
  assert.ok(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), JSON.stringify(order));
  assert.ok(!c.prompt.includes('第一篇'), '只带索引');
  assert.match(c.prompt, /<document kind="CLAUDE.md（用户级）" path="/);
  assert.deepEqual(c.parts.filter((p) => p.note).map((p) => [path.basename(p.path), p.note]), [['不存在.md', '找不到'], ['pic.png', '不是文本文件']]);
  assert.ok(c.tokens > 0);
});

test('开关：只项目级 CLAUDE.md、不带记忆；记忆全文按 索引 → 分区索引 → 其余 排、到上限截断', async () => {
  const c = await buildContext({ cwd: ws, cfg: { ...base, claudeMd: 'project', memory: 'none' }, instructionFiles: files, memoryDir: mem });
  assert.ok(!c.prompt.includes('用户级说明') && c.prompt.includes('项目说明') && !c.prompt.includes('索引'));
  assert.deepEqual((await memoryFiles(mem, 'all')).map((p) => path.basename(p)), ['MEMORY.md', 'MEMORY-x.md', 'a.md', 'b.md']);
  const full = await buildContext({ cwd: ws, cfg: { ...base, claudeMd: 'none', memory: 'all', memoryCap: 1000 }, instructionFiles: files, memoryDir: mem });
  const notes = full.parts.map((p) => [path.basename(p.path), p.note || '']);
  assert.deepEqual(notes.map((n) => n[0]), ['MEMORY.md', 'MEMORY-x.md', 'a.md', 'b.md']);
  assert.ok(notes.some((n) => n[1] === '截断' || n[1].includes('没放')), JSON.stringify(notes));
  const none = await buildContext({ cwd: ws, cfg: { ...base, claudeMd: 'none', memory: 'none' }, instructionFiles: files, memoryDir: mem });
  assert.equal(none.prompt, '');
});

test('成员：指定文件只认工作目录里的', async () => {
  const c = await buildContext({ cwd: ws, cfg: { ...base, claudeMd: 'none', memory: 'none', extraFiles: [path.join(tmp, 'outside.md'), '设定集.md'] }, restrict: true });
  assert.ok(!c.prompt.includes('工作目录外') && c.prompt.includes('主角'));
  assert.equal(c.parts[0].note, '在工作目录外，没放');
});

test('inlineFiles：附件格式、图片 / 找不到跳过、总字数上限', async () => {
  const r = await inlineFiles([path.join(ws, '设定集.md'), path.join(ws, 'pic.png'), path.join(ws, 'nope.txt')], { cwd: ws, tag: 'attachment' });
  assert.match(r.text, /^<attachment name="设定集.md" path="[^"]+">\n主角：林舟\n<\/attachment>$/);
  assert.deepEqual(r.used, [path.join(ws, '设定集.md')]);
  assert.deepEqual(r.skipped.map((s) => s.why), ['是图片', '找不到']);
  const capped = await inlineFiles(['设定集.md', 'novel-gbk.txt'], { cwd: ws, cap: 6 });
  assert.equal(capped.used.length, 1);
  assert.match(capped.skipped[0].why, /上限/);
});

test('工具档与 token 粗估', () => {
  assert.deepEqual(TOOLSETS.none, []);
  assert.deepEqual(TOOLSETS.write, ['Read', 'Glob', 'Grep', 'Write', 'Edit']);
  assert.ok(roughTokens('一二三四五六七八九十') >= 9 && roughTokens('abcdefghijklmnopqrstuvwxyz') < 10);
});
