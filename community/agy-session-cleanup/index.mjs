// agy-session-cleanup：Antigravity 会话的批量整理。
// 列表走公开的只读操作 sessions.list（ctx.ops.call）。隐藏和彻底删除走 Antigravity 扩展自己的路由：
// /api/agy/sessions/hide 和 /api/agy/session/purge，经 bridge 的进程内请求以服务器主机身份发出，
// 路由里的准入、停止运行、关闭挂载、删除文件、清理索引照常执行。
// 用到的 @bridge/core/agent-api/internal.mjs 是内部接口：加载失败或路由不在时，删除功能自动停用并在面板说明。
// agy 和 Claude 的工具只生成「待确认清单」，真正执行只能由用户在面板里点确认。

const P = '/api/plugin/agy-session-cleanup';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST = { kind: 'admin', user: null };

export function apply(ctx) {
  let internalRequest = null;
  let internalErr = '正在加载';
  const ready = import('@bridge/core/agent-api/internal.mjs').then((m) => {
    if (typeof m.internalRequest !== 'function') throw new Error('internalRequest 不存在');
    internalRequest = m.internalRequest; internalErr = '';
  }).catch((e) => {
    internalErr = 'bridge 内部接口变了，删除和隐藏功能已停用（' + (e?.message || e) + '）';
    ctx.warn(internalErr);
  }).finally(() => ctx.status.refresh());

  const proposals = new Map();   // id -> { id, by, createdAt, action, filter, ids, sample, count }
  let seq = 0;

  async function listAll({ archived = false } = {}) {
    const out = [];
    let cursor;
    for (let i = 0; i < 100; i++) {
      const r = await ctx.ops.call('sessions.list', { agent: 'agy', archived, limit: 200, ...(cursor ? { cursor } : {}) });
      out.push(...(r.sessions || []).map((s) => ({ ...s, hidden: archived })));
      if (!r.more || !r.cursor) break;
      cursor = r.cursor;
    }
    return out;
  }

  async function pendingIds() {
    try {
      const r = await ctx.ops.call('chat.pending', { agent: 'agy' });
      return new Set((r.pending || []).map((p) => p.sessionId));
    } catch { return new Set(); }
  }

  const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

  function protectedReason(s, waiting) {
    // 正在干活（运行中且没在等审批）的会话一律保护；在等审批的只保护最近 30 分钟内有动静的，
    // 早已没人管、卡在审批上几个小时的孤儿会话允许清理
    if (ctx.config.protectRunning) {
      if (s.running && !waiting.has(s.id)) return '正在运行';
      if (waiting.has(s.id) && Date.now() - Number(s.updatedAt || 0) < 30 * 60e3) return '在等审批';
    }
    if (ctx.config.protectFavorites && s.favorite) return '已收藏';
    return '';
  }

  async function snapshot() {
    const [visible, hidden, waiting] = await Promise.all([listAll(), listAll({ archived: true }).catch(() => []), pendingIds()]);
    const all = [...visible, ...hidden].map((s) => ({ ...s, waiting: waiting.has(s.id), protected: protectedReason(s, waiting) }));
    return { all, waiting };
  }

  function match(s, f) {
    if (f.folder && !(norm(s.cwd) === norm(f.folder) || (f.includeSubfolders !== false && norm(s.cwd).startsWith(norm(f.folder) + '\\')))) return false;
    if (f.titleContains && !String(s.title || '').toLowerCase().includes(String(f.titleContains).toLowerCase())) return false;
    if (f.olderThanHours && !(Date.now() - Number(s.updatedAt || 0) > Number(f.olderThanHours) * 3600e3)) return false;
    if (!f.includeHidden && s.hidden) return false;
    return true;
  }

  async function execute(action, ids) {
    if (!internalRequest) throw Object.assign(new Error(internalErr), { status: 503 });
    const { all } = await snapshot();
    const byId = new Map(all.map((s) => [s.id, s]));
    const ok = [], skipped = [], failed = [];
    const targets = [];
    for (const id of [...new Set(ids)]) {
      const s = byId.get(id);
      if (!UUID.test(id) || !s) { skipped.push({ id, why: '找不到这个会话' }); continue; }
      if (s.protected) { skipped.push({ id, title: s.title, why: s.protected }); continue; }
      if (action === 'hide' && s.hidden) { skipped.push({ id, title: s.title, why: '已经隐藏' }); continue; }
      targets.push(s);
    }
    if (action === 'hide') {
      for (let i = 0; i < targets.length; i += 200) {
        const chunk = targets.slice(i, i + 200);
        const r = await internalRequest(HOST, 'POST', '/api/agy/sessions/hide', { ids: chunk.map((s) => s.id) }, { timeoutMs: 120_000 });
        if (r.status === 404 && !r.json) throw Object.assign(new Error('隐藏接口不在了（bridge 升级后内部接口变化），已停止'), { status: 503 });
        if (r.status >= 200 && r.status < 300) ok.push(...chunk.map((s) => s.id));
        else failed.push(...chunk.map((s) => ({ id: s.id, title: s.title, why: r.json?.error || `HTTP ${r.status}` })));
      }
    } else if (action === 'purge') {
      for (const s of targets) {
        const r = await internalRequest(HOST, 'POST', '/api/agy/session/purge', { id: s.id }, { timeoutMs: 60_000 });
        if (r.status === 404 && !r.json) throw Object.assign(new Error('删除接口不在了（bridge 升级后内部接口变化），已停止'), { status: 503 });
        if (r.status >= 200 && r.status < 300 && r.json?.ok !== false) ok.push(s.id);
        else failed.push({ id: s.id, title: s.title, why: r.json?.error || `HTTP ${r.status}` });
      }
    } else throw Object.assign(new Error('未知动作'), { status: 400 });
    ctx.log(`${action === 'purge' ? '彻底删除' : '隐藏'}：成功 ${ok.length}，跳过 ${skipped.length}，失败 ${failed.length}`);
    ctx.status.refresh();
    return { ok: ok.length, skipped, failed };
  }

  const send = async (req, res, fn) => {
    if (!ctx.http.host(req, res)) return;
    await ready;
    try { ctx.http.json(res, 200, await fn()); }
    catch (e) { ctx.http.json(res, e?.status || 500, { error: e?.message || String(e) }); }
  };

  ctx.route('GET', P + '/sessions', (req, res) => send(req, res, async () => {
    const { all } = await snapshot();
    return { sessions: all, canDelete: !!internalRequest, disabledReason: internalErr,
      proposals: [...proposals.values()].sort((a, b) => b.createdAt - a.createdAt) };
  }));
  ctx.route('POST', P + '/execute', (req, res) => send(req, res, async () => {
    const b = await ctx.http.body(req);
    const ids = Array.isArray(b?.ids) ? b.ids.map(String) : [];
    if (!ids.length) throw Object.assign(new Error('没有选中会话'), { status: 400 });
    return execute(b.action, ids);
  }));
  ctx.route('POST', P + '/proposal', (req, res) => send(req, res, async () => {
    const b = await ctx.http.body(req);
    const p = proposals.get(String(b?.id || ''));
    if (!p) throw Object.assign(new Error('这份清单已经处理或过期'), { status: 404 });
    proposals.delete(p.id);
    ctx.status.refresh();
    if (b.decision !== 'confirm') return { rejected: true };
    return execute(p.action, p.ids);
  }));

  ctx.tools.add({
    name: 'prepare_agy_session_cleanup',
    agents: ['agy', 'claude'],
    access: 'read',
    description: '按条件列出要清理的 Antigravity 会话，生成一份「待确认清单」交给用户在「agy 会话清理」面板里确认；本工具自己不删除也不隐藏任何会话。'
      + '收藏的、正在运行或在等审批的会话自动排除。返回匹配数量与标题样例。',
    params: {
      action: { type: 'string', required: true, desc: 'hide（隐藏，可恢复）或 purge（彻底删除，不可恢复）' },
      folder: { type: 'string', desc: '只清理这个文件夹（绝对路径）下的会话' },
      includeSubfolders: { type: 'boolean', desc: '连子文件夹一起，缺省 true' },
      titleContains: { type: 'string', desc: '标题包含这段文字' },
      olderThanHours: { type: 'number', desc: '最近活动早于多少小时以前' },
      includeHidden: { type: 'boolean', desc: '已隐藏的会话也算进来（彻底删除时有用），缺省 false' },
      note: { type: 'string', desc: '给用户看的一句说明：为什么要清理这些' },
    },
    handler: (args, turn) => propose(args, turn?.sessionId, turn?.agent || 'agent'),
  });

  async function propose(args, selfSession, by) {
    {
      const action = args.action === 'purge' ? 'purge' : args.action === 'hide' ? 'hide' : '';
      if (!action) return '参数 action 只能是 hide 或 purge';
      if (!args.folder && !args.titleContains && !args.olderThanHours) return '至少给一个筛选条件（folder / titleContains / olderThanHours），不接受「全部」';
      const { all } = await snapshot();
      const hit = all.filter((s) => match(s, args));
      const ids = hit.filter((s) => !s.protected && s.id !== selfSession).map((s) => s.id);
      const excluded = hit.length - ids.length;
      if (!ids.length) return `没有可清理的会话（匹配 ${hit.length} 个，全部受保护或是当前会话）`;
      const id = 'p' + (++seq) + '-' + Date.now().toString(36);
      const sample = hit.filter((s) => ids.includes(s.id)).slice(0, 8).map((s) => s.title || s.id);
      proposals.set(id, { id, by, note: String(args.note || '').slice(0, 200), createdAt: Date.now(), action,
        filter: { folder: args.folder || '', titleContains: args.titleContains || '', olderThanHours: args.olderThanHours || 0, includeHidden: !!args.includeHidden },
        ids, count: ids.length, sample });
      ctx.status.refresh();
      return `已生成待确认清单 ${id}：${action === 'purge' ? '彻底删除' : '隐藏'} ${ids.length} 个会话（另有 ${excluded} 个受保护被排除）。`
        + `样例：${sample.join('；')}。请提醒用户到 设置 › 插件 ›「agy 会话清理」面板里确认，确认前不会执行。`;
    }
  }

  // 同一功能的 agent 操作：脚本经 /agent/v1/agy_session_cleanup.prepare 调用（agy 会话里工具太多看不到插件工具时用）
  ctx.agentOp({ name: 'prepare', title: '生成 agy 会话待确认清理清单（不执行删除）', access: 'read',
    desc: '参数同 prepare_agy_session_cleanup：action(hide|purge)、folder、includeSubfolders、titleContains、olderThanHours、includeHidden、note。只生成清单，用户在面板确认后才执行。',
    params: {
      action: { type: 'string', required: true, desc: 'hide 或 purge' },
      folder: { type: 'string' }, includeSubfolders: { type: 'boolean' }, titleContains: { type: 'string' },
      olderThanHours: { type: 'number' }, includeHidden: { type: 'boolean' }, note: { type: 'string' },
    },
    handler: async (who, args) => ({ message: await propose(args || {}, '', 'agy') }) });

  // 自检：用只读的搜索路由确认内部请求的身份被 Antigravity 扩展接受（不改任何东西）
  ctx.agentOp({ name: 'selftest', title: '自检内部接口是否可用（只读）', access: 'read', handler: async () => {
    await ready;
    if (!internalRequest) return { ok: false, reason: internalErr };
    const r = await internalRequest(HOST, 'GET', '/api/agy/search?q=__selftest__&limit=1', null, { timeoutMs: 20_000 });
    return { ok: r.status === 200, status: r.status, error: r.json?.error || '' };
  } });

  ctx.status(() => ({
    tone: internalRequest ? (proposals.size ? 'warn' : 'ok') : 'error',
    text: internalRequest ? (proposals.size ? `${proposals.size} 份清理清单等你确认` : '就绪') : internalErr,
  }));
  ctx.log('已启用');
}
