export const BUILTIN_CLAUDE_MODELS = [
  { value: 'claude-haiku-5-5', label: 'Haiku 5.5（快速省额度 · 推荐）' },
  { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5（均衡推荐）' },
  { value: 'claude-opus-5-5', label: 'Opus 5.5（深度研判）' },
  { value: 'claude-fable-5-2', label: 'Fable 5.2' },
  { value: 'claude-fable-5-1', label: 'Fable 5.1' },
  { value: 'claude-fable-5', label: 'Fable 5' },
  { value: 'claude-opus-5', label: 'Opus 5' },
  { value: 'claude-sonnet-5', label: 'Sonnet 5' },
  { value: 'claude-opus-4-8', label: 'Opus 4.8' },
  { value: 'claude-opus-4-7', label: 'Opus 4.7' },
  { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { value: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
];

export const EFFORT_OPTIONS = [
  { value: 'low', label: '低 (low)' },
  { value: 'medium', label: '中等 (medium · 默认)' },
  { value: 'high', label: '高 (high)' },
  { value: 'xhigh', label: '超高 (xhigh)' },
  { value: 'max', label: '最高 (max)' },
];

// Bridge plugin sandbox (ctx.chat.run with ctx.sandbox) only supports builtin Claude models.
// For DeepSeek / third-party OpenAI-compatible models, use the direct OpenAI-compatible provider mode.
export function discoverAllModels() {
  return {
    custom: [],
    builtin: BUILTIN_CLAUDE_MODELS,
    efforts: EFFORT_OPTIONS,
  };
}
