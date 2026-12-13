import fsp from 'node:fs/promises';
import path from 'node:path';
import { normPath, pathKey, toFsPath, formatBytes, daysSince, hashKey, within } from './utils.mjs';

const AI_CACHE_KEY = 'aiCache';
const MAX_CACHE_ENTRIES = 500;
const SENSITIVE_NAME_RE = /(secret|token|key|\.env|\.pem|\.p12|\.pfx|credential|password|accounts\.json|config\.json)/i;

function sanitizeSnippet(text) {
  return String(text || '')
    .replace(/([a-zA-Z0-9_-]{20,})/g, (m) => (/^(https?|localhost|workspace|component|function)/i.test(m) ? m : '[REDACTED]'))
    .slice(0, 500);
}

async function extractSafeMetadata(targetPath, nodeHint, runtimeCtx) {
  const np = normPath(targetPath);
  const st = await fsp.lstat(toFsPath(np));
  const isDir = st.isDirectory();

  const meta = {
    name: path.basename(np) || np,
    parentName: path.basename(path.dirname(np)) || '',
    isDir,
    size: nodeHint?.size ?? (st.isFile() ? st.size : 0),
    sizeText: formatBytes(nodeHint?.size ?? (st.isFile() ? st.size : 0)),
    fileCount: nodeHint?.fileCount ?? (isDir ? 0 : 1),
    ageDays: daysSince(nodeHint?.mtimeMs || st.mtimeMs),
    ruleTier: nodeHint?.rawTier || 'unknown',
    ruleId: nodeHint?.ruleId || '',
    ruleReason: nodeHint?.reason || '',
    isRegisteredProject: (runtimeCtx.registeredProjects || []).some((p) => p.pathKey === pathKey(np)),
    isInsideRegisteredProject: (runtimeCtx.registeredProjects || []).some((p) => within(p.path, np)),
    isLocalPlugin: (runtimeCtx.activeLocalPlugins || []).some((p) => pathKey(p) === pathKey(np)),
    isUserSandbox: Boolean(runtimeCtx.usersRoot && within(runtimeCtx.usersRoot, np)),
    topChildren: [],
    extensions: {},
    packageInfo: null,
    readmeSnippet: '',
  };

  if (isDir) {
    let entries = [];
    try {
      entries = await fsp.readdir(toFsPath(np), { withFileTypes: true });
    } catch {
      entries = [];
    }

    const childHintMap = new Map(
      (nodeHint?.children || []).map((c) => [c.name.toLowerCase(), c])
    );

    const kids = [];
    for (const d of entries.slice(0, 200)) {
      if (d.isSymbolicLink()) continue;
      const lower = d.name.toLowerCase();
      const hint = childHintMap.get(lower);
      let sz = hint?.size || 0;
      let mtime = hint?.mtimeMs || 0;
      if (!hint) {
        try {
          const cst = await fsp.lstat(toFsPath(path.join(np, d.name)));
          sz = cst.isFile() ? cst.size : 0;
          mtime = cst.mtimeMs;
        } catch {}
      }
      const ext = d.isDirectory() ? '<dir>' : (path.extname(lower) || '<no-ext>');
      meta.extensions[ext] = (meta.extensions[ext] || 0) + 1;
      kids.push({
        name: SENSITIVE_NAME_RE.test(d.name) ? `[敏感文件:${ext}]` : d.name,
        type: d.isDirectory() ? 'dir' : 'file',
        size: sz,
        sizeText: formatBytes(sz),
        ageDays: daysSince(mtime),
      });
    }
    kids.sort((a, b) => b.size - a.size);
    meta.topChildren = kids.slice(0, 25);

    // Safe package.json name/desc/scripts keys ONLY
    if (entries.some((d) => !d.isDirectory() && d.name.toLowerCase() === 'package.json')) {
      try {
        const pkg = JSON.parse(await fsp.readFile(toFsPath(path.join(np, 'package.json')), 'utf8'));
        meta.packageInfo = {
          name: String(pkg?.name || '').slice(0, 80),
          description: String(pkg?.description || '').slice(0, 160),
          scripts: pkg?.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts).slice(0, 12) : [],
        };
      } catch {}
    }

    // Safe README first 500 chars ONLY
    const readme = entries.find((d) => !d.isDirectory() && /^readme(\.md|\.txt)?$/i.test(d.name));
    if (readme) {
      try {
        const text = await fsp.readFile(toFsPath(path.join(np, readme.name)), 'utf8');
        meta.readmeSnippet = sanitizeSnippet(text.slice(0, 800));
      } catch {}
    }
  }

  return meta;
}

function parseJsonVerdict(text) {
  const raw = String(text || '').trim();
  const block = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = block ? block[1].trim() : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(candidate.slice(start, end + 1));
      const verdict = ['safe', 'keep', 'review'].includes(obj.verdict) ? obj.verdict : 'review';
      return {
        verdict,
        summary: String(obj.summary || '').trim().slice(0, 180) || '已分析目录结构',
        reason: String(obj.reason || '').trim().slice(0, 300) || '请结合业务需求确认',
        risk: String(obj.risk || '').trim().slice(0, 220) || '清理前建议先移入隔离区观察 7 天',
      };
    } catch {}
  }
  return {
    verdict: 'review',
    summary: 'AI 已返回文字建议',
    reason: raw.slice(0, 280) || '无法自动解析结构化结论，建议人工核查',
    risk: '建议先移入隔离区保留观察',
  };
}

async function callOpenAiCompatible(cfg, prompt) {
  const baseUrl = String(cfg.openaiBaseUrl || 'https://api.deepseek.com/v1').trim().replace(/\/+$/, '');
  const apiKey = String(cfg.openaiApiKey || '').trim();
  const model = String(cfg.openaiModel || 'deepseek-chat').trim();
  if (!baseUrl) throw new Error('请先在设置中填写自定义接口的 Base URL');
  if (!apiKey) throw new Error('请先在设置中填写自定义接口的 API Key（或切回「Bridge 内置 Claude」零配置模式）');
  if (!model) throw new Error('请先在设置中填写自定义模型名（例如 deepseek-chat）');

  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  let r;
  try {
    r = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content: '你是谨慎的磁盘空间清理与工程目录研判助手，只输出严格 JSON 对象，不要输出 Markdown 或额外文字。',
          },
          { role: 'user', content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (e) {
    throw new Error(`连接自定义模型接口失败：${e?.cause?.code || e?.message || e}`);
  }

  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  if (!r.ok) {
    const msg = j?.error?.message || j?.message || text.slice(0, 220);
    throw new Error(`自定义模型接口返回 ${r.status}：${msg}`);
  }
  const content = j?.choices?.[0]?.message?.content;
  if (!content || typeof content !== 'string') {
    throw new Error('自定义模型返回内容为空');
  }
  return { text: content, modelLabel: `${model} (直连API)` };
}

export function createAiAdvisor(ctx, getConfig) {
  const cache = new Map();
  const stored = ctx.store.get(AI_CACHE_KEY, []);
  if (Array.isArray(stored)) {
    for (const item of stored) {
      if (item && item.pathKey && item.result) {
        cache.set(item.pathKey, item);
      }
    }
  }

  function persistCache() {
    let arr = [...cache.values()];
    if (arr.length > MAX_CACHE_ENTRIES) {
      arr.sort((a, b) => (b.analyzedAt || 0) - (a.analyzedAt || 0));
      arr = arr.slice(0, MAX_CACHE_ENTRIES);
      cache.clear();
      for (const it of arr) cache.set(it.pathKey, it);
    }
    ctx.store.set(AI_CACHE_KEY, arr);
  }

  function applyBudget() {
    const limit = Math.max(0, Number(getConfig()?.aiDailyLimit ?? 50));
    try {
      ctx.chat.configure({ daily: { turns: limit, costUsd: 0 }, maxParallel: 2 });
    } catch {}
  }

  applyBudget();

  async function analyze(targetPath, nodeHint, runtimeCtx, force = false) {
    const np = normPath(targetPath);
    const pk = pathKey(np);
    const curSize = nodeHint?.size ?? -1;
    const curMtime = nodeHint?.mtimeMs ?? -1;

    if (!force && cache.has(pk)) {
      const hit = cache.get(pk);
      if (curSize < 0 || (hit.size === curSize && hit.mtimeMs === curMtime)) {
        return { cached: true, ...hit.result, analyzedAt: hit.analyzedAt };
      }
    }

    applyBudget();
    const meta = await extractSafeMetadata(np, nodeHint, runtimeCtx);

    const prompt = [
      '你是一名谨慎的磁盘空间清理与工程目录诊断助手。请根据下面提供的目录/文件【安全元数据摘要】，判断它的用途并给出清理建议。',
      '请严格只输出一个 JSON 对象，不要包含额外解释，字段如下：',
      '{"verdict":"safe|keep|review","summary":"一句话中文概括这是什么目录/文件","reason":"为什么建议清理、保留或人工确认","risk":"如果清理掉可能有什么影响（没有风险则写低风险及原因）"}',
      '',
      '判断原则：',
      '- safe：明确的临时产物、测试残留、可重建缓存、过期中间渲染帧等，删了不影响业务成果。',
      '- keep：仍在活跃使用的代码项目、重要文档、客户交付方案、配置数据。',
      '- review：拿不准的旧项目、大体积生成媒体、多版本草稿、跨用户数据，需要管理员自己拍板。',
      '',
      '目标元数据 JSON：',
      JSON.stringify(meta, null, 2),
    ].join('\n');

    const cfg = getConfig() || {};
    const provider = String(cfg.aiProvider || 'bridge').trim();
    const selectedEffort = String(cfg.aiEffort || 'medium').trim() || 'medium';

    let rawReplyText = '';
    let usedModelLabel = '';

    if (provider === 'openai') {
      const apiRes = await callOpenAiCompatible(cfg, prompt);
      rawReplyText = apiRes.text;
      usedModelLabel = apiRes.modelLabel;
    } else {
      let selectedModel = String(cfg.aiModel || '').trim();
      // Guard against legacy `custom:p-...` IDs which Bridge plugin sandbox cannot route
      if (selectedModel.startsWith('custom:')) {
        selectedModel = 'claude-haiku-5-5';
      }

      const sandbox = ctx.sandbox('cleaner-ai', { web: false });
      const runOpts = {
        as: sandbox,
        session: `diag-${hashKey(pk)}`,
        message: prompt,
        format: 'plain',
        effort: selectedEffort,
        fast: true,
        label: `空间清理 · AI 研判 (${meta.name})`,
      };
      if (selectedModel) runOpts.model = selectedModel;

      const turn = ctx.chat.run(runOpts);
      const res = await turn.result;
      if (!res || !res.ok) {
        const code = res?.code || 'engine';
        if (code === 'budget') {
          throw new Error('已达到今日 AI 研判次数上限，可在插件设置中调高上限');
        }
        if (code === 'quota') {
          throw new Error('服务器模型额度不足，暂时无法执行 AI 研判');
        }
        throw new Error(`AI 研判失败（${code}）：${res?.text || '未知错误'}`);
      }
      rawReplyText = res.text;
      usedModelLabel = selectedModel || 'Bridge 默认';
    }

    const parsed = parseJsonVerdict(rawReplyText);
    parsed.model = usedModelLabel;
    parsed.effort = provider === 'openai' ? 'api' : selectedEffort;
    const entry = {
      pathKey: pk,
      path: np,
      size: curSize >= 0 ? curSize : meta.size,
      mtimeMs: curMtime >= 0 ? curMtime : 0,
      result: parsed,
      analyzedAt: Date.now(),
    };
    cache.set(pk, entry);
    persistCache();

    return { cached: false, ...parsed, analyzedAt: entry.analyzedAt };
  }

  return {
    cache,
    applyBudget,
    analyze,
  };
}
