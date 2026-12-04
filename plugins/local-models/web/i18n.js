// 词条：页面文案一律写中文原句、经 t() 取。英文界面（bridge.ready() 的 lang 是 en）查 i18n-en.js，查不到就照中文显示。
// 占位符写成 {名字}，t('已添加 {name}', { name }) 。
import { EN } from './i18n-en.js';

let cur = 'zh';
export const setLang = (l) => { cur = /^en/i.test(String(l || '')) ? 'en' : 'zh'; document.documentElement.lang = cur === 'en' ? 'en' : 'zh-CN'; };
export const lang = () => cur;
export function t(key, vars) {
  let s = cur === 'en' && EN[key] != null ? EN[key] : key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
  return s;
}
// 列表连接：中文用顿号，英文用逗号
export const joinList = (a) => a.join(cur === 'en' ? ', ' : '、');
