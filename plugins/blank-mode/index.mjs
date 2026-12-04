// 空白模式：Claude 档位菜单里的一项运行模式（净室），外加给普通对话的「空白调用」工具。
//
//   · 空白模式（ctx.claude.mode，base clean）：这条对话不带 Claude Code 的系统提示词、bridge 的说明与工具、技能、插件、子 agent；
//     系统提示词整段由这里拼——设置里写的开头一段话、工作目录的 CLAUDE.md、记忆、指定的文件（lib/context.mjs）。
//     内置工具按设置给（缺省一个都没有）。没有 Read 时，用户附上的文本文件直接展开进消息（ctx.claude.input + dropAttachments）。
//   · 空白调用（工具 run）：普通对话 / 工作流里的 Claude 把一组文件放进一个干净的上下文问一次（ctx.chat.run clean + fresh，
//     在插件沙箱里跑），回答可以直接写进文件，调用方的上下文只多一行路径。用来做长文分段精读这类活。
//   · 预览（工具 preview）：某个文件夹里空白模式会带上哪些东西、各多少字、粗估多少 token。
//
// 需要 bridge 插件接口九期（claude.mode、chat.clean、chat.fresh、claude.instructions、claude.input.drop）。
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { TOOLSETS, buildContext, inlineFiles, resolveIn, within } from './lib/context.mjs';

const MODE_ID = 'blank';
const ICON = 'M4.5 2.5h4.8l2.7 2.7v8.3H4.5zM9.3 2.5v2.7H12';
const CALL_CAP = 1_500_000;        // 一次空白调用放进消息的文件总字数上限（1M 上下文大约能装下，再多就该拆）
const NEED = ['claude.mode', 'chat.clean', 'chat.fresh', 'claude.instructions', 'claude.input.drop'];
// 工具 handler 拿到的 turn 只有 ctx（身份上下文），launch / 消息改写拿到的另带 cwd
const cwdOf = (turn) => (turn && (turn.cwd || turn.ctx?.cwd)) || '';

export function apply(ctx, config) {
  const missing = NEED.filter((f) => !ctx.has(f));
  if (missing.length) {
    ctx.warn('这个版本的 bridge 还没有：' + missing.join('、') + '。请先升级 bridge。');
    ctx.status(() => ({ tone: 'error', text: '需要更新的 bridge：缺 ' + missing.join('、') }));
    return;
  }
  const cfg = config || {};
  const shape = `mode:${ctx.id}/${MODE_ID}`;
  const isMine = (turn) => turn && turn.mode === shape;

  // 这一轮（或预览）在某个文件夹里会带上什么
  async function contextFor(cwd, who) {
    const [instructionFiles, memoryDir] = await Promise.all([
      cfg.claudeMd === 'none' ? [] : ctx.claude.instructionFiles(cwd, { who }),
      cfg.memory === 'none' ? null : ctx.claude.memoryDir(cwd, { who }),
    ]);
    return buildContext({ cwd, cfg, instructionFiles: instructionFiles || [], memoryDir, restrict: !!(who && who.sandbox) });
  }

  ctx.claude.mode(MODE_ID, {
    label: '空白',
    description: '只带 CLAUDE.md、记忆和指定的文件',
    labelEn: 'Blank',
    descriptionEn: 'Only CLAUDE.md, memory and the files you pick',
    icon: ICON,
    who: cfg.members ? 'members' : 'host',
    timeout: 30_000,
    launch: async (turn) => {
      const { prompt } = await contextFor(cwdOf(turn), turn.ctx);
      return { systemPrompt: prompt, tools: TOOLSETS[cfg.tools] || [] };
    },
  });

  // 空白模式里没有 Read 时：附件里的文本文件直接展开进消息，并从附件清单里拿掉（不然模型会看到「请用 Read 读取」）
  ctx.claude.input(async ({ message, attachments }, turn) => {
    if (!isMine(turn) || cfg.expandAttachments === false || !(attachments || []).length) return undefined;
    const r = await inlineFiles(attachments, { cwd: cwdOf(turn), cap: Number(cfg.attachCap) || 400_000, restrict: !!turn.ctx?.sandbox, tag: 'attachment' });
    if (!r.used.length) return undefined;
    const skippedText = r.skipped.filter((s) => s.why !== '是图片' && s.why !== '是文件夹');
    const note = skippedText.length ? '\n\n（这些附件没展开：' + skippedText.map((s) => path.basename(s.path) + '，' + s.why).join('；') + '）' : '';
    return { message: (message ? message + '\n\n' : '') + r.text + note, dropAttachments: r.used };
  }, { who: cfg.members ? 'members' : 'host' });

  // —— 给普通对话的工具 ——
  if (cfg.callTool !== false) {
    ctx.chat.configure({ maxParallel: Number(cfg.callParallel) || 3, daily: { costUsd: Number(cfg.callDailyUsd) || 0 } });
    const box = ctx.sandbox('blank-calls', { web: false });
    ctx.claude.tool({
      name: 'run',
      description: '空白调用：把一组文本文件按顺序全文放进一个干净的上下文（没有 Claude Code 的系统提示词、没有任何工具），连同 message 交给一个新的 Claude 问一次，返回它的回答。'
        + '适合长文分段精读、提取设定、按原文风格续写这类对上下文敏感的活；可以在工作流里并行调用。给了 out 就把回答写进那个文件、只回路径和字数（省你的上下文）。txt 自动识别 UTF-8 / GBK。',
      params: {
        message: { type: 'string', required: true, desc: '这次的任务说明，放在所有文件之后' },
        files: { type: 'array', desc: '文件路径（绝对路径，或相对你当前的工作目录），按顺序全文放进上下文' },
        system: { type: 'string', desc: '这次调用的系统提示词；不给就用插件设置里的默认那段' },
        context: { type: 'boolean', default: false, desc: '也带上空白模式那套背景（当前工作目录的 CLAUDE.md、记忆、指定文件）' },
        model: { type: 'string', desc: '模型 id（如 claude-opus-5-5）；不给用插件设置 / bridge 默认' },
        effort: { type: 'string', desc: '推理强度（low / medium / high / xhigh / max）' },
        out: { type: 'string', desc: '把回答写进这个文件（绝对路径或相对当前工作目录；已有的会被覆盖）' },
      },
      when: (turn) => !turn.mode,
      handler: async (args, turn) => {
        const cwd = cwdOf(turn);
        const files = Array.isArray(args.files) ? args.files : [];
        const inl = await inlineFiles(files, { cwd, cap: CALL_CAP });
        if (inl.skipped.length) return { content: [{ type: 'text', text: '这些文件放不进去，没有调用：\n' + inl.skipped.map((s) => '- ' + s.path + '：' + s.why).join('\n') }], isError: true };
        let system = typeof args.system === 'string' ? args.system : String(cfg.callPrompt || '');
        if (args.context) {
          const c = await contextFor(cwd, turn.ctx);
          system = [system.trim(), c.prompt].filter(Boolean).join('\n\n');
        }
        const message = [inl.text, String(args.message || '').trim()].filter(Boolean).join('\n\n');
        const run = ctx.chat.run({
          as: box,
          session: 'call-' + randomBytes(6).toString('hex'),
          message,
          prompt: system,
          clean: true,
          fresh: true,
          model: args.model || cfg.callModel || undefined,
          effort: args.effort || cfg.callEffort || undefined,
          label: '空白调用',
        });
        const r = await run.result;
        if (!r.ok) return { content: [{ type: 'text', text: `空白调用没成功（${r.code}）：${r.text}` }], isError: true };
        const cost = r.usage && r.usage.costUsd ? `，花费 $${r.usage.costUsd}` : '';
        const secs = r.usage ? Math.round((r.usage.durationMs || 0) / 1000) : 0;
        if (args.out) {
          const dest = resolveIn(cwd, args.out);
          if (turn.ctx?.sandbox && !within(cwd, dest)) return { content: [{ type: 'text', text: 'out 只能写在你的工作目录里' }], isError: true };
          await fsp.mkdir(path.dirname(dest), { recursive: true });
          await fsp.writeFile(dest, r.text, 'utf8');
          return `已写入 ${dest}（${r.text.length} 字，用时 ${secs} 秒${cost}）`;
        }
        return r.text + `\n\n（空白调用：放进去 ${inl.used.length} 个文件 ${inl.chars} 字，用时 ${secs} 秒${cost}）`;
      },
    });
  }

  ctx.claude.tool({
    name: 'preview',
    description: '看空白模式在某个文件夹里会带上什么：哪些 CLAUDE.md、记忆、指定文件，各多少字，合计粗估多少 token。不花钱。',
    params: { folder: { type: 'string', desc: '文件夹的绝对路径；不给 = 当前会话的工作目录' } },
    access: 'read',
    who: cfg.members ? 'members' : 'host',
    handler: async (args, turn) => {
      const home = cwdOf(turn);
      const cwd = args.folder ? resolveIn(home, args.folder) : home;
      if (turn.ctx?.sandbox && !within(home, cwd)) return { content: [{ type: 'text', text: '只能看你自己的工作目录' }], isError: true };
      const c = await contextFor(cwd, turn.ctx);
      const lines = c.parts.map((p) => `- ${p.kind}${p.path ? '：' + p.path : ''} —— ${p.chars} 字${p.note ? '（' + p.note + '）' : ''}`);
      return [`空白模式在 ${cwd} 会带上：`, ...(lines.length ? lines : ['（什么都没有）']),
        `合计 ${c.prompt.length} 字，粗估 ${c.tokens} token；另有 Claude Code 去不掉的底座约 570 token。工具：${(TOOLSETS[cfg.tools] || []).join('、') || '无'}。`].join('\n');
    },
  });

  ctx.status(() => {
    const md = { all: '这个项目的 CLAUDE.md + 全局指令', project: '这个项目的 CLAUDE.md', none: '' }[cfg.claudeMd || 'project'];
    const mem = { index: '记忆索引', all: '记忆全文', none: '' }[cfg.memory || 'index'];
    const extra = (cfg.extraFiles || []).filter(Boolean).length;
    const what = [md, mem, extra ? `指定文件 ${extra} 个` : ''].filter(Boolean).join(' · ') || '什么都不带';
    return {
      tone: 'ok',
      text: '空白模式带上：' + what,
      items: [
        { label: '工具', value: (TOOLSETS[cfg.tools] || []).join('、') || '无' },
        { label: '谁能选', value: cfg.members ? '主机和成员' : '只有主机' },
        { label: '空白调用工具', value: cfg.callTool === false ? '关' : `开（同时 ${Number(cfg.callParallel) || 3} 路）` },
      ],
    };
  });

  ctx.manual('manual');
}

