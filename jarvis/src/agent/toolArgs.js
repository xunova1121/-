/** 工具参数：别名归一、格式整理、按说明校验；文件大小显示（从 tools.js 挪出，首屏不必加载全部工具） */
import { normalizeToolFormats } from './toolInputFormats.js';
import { normalizeFetchUrlArgs, fetchUrlPlan } from './fetchPageTool.js';

const ALIASES = {
  path: ['file_path', 'filepath', 'file', 'filename', 'file_name', 'fileName', 'filePath', 'paths'],
  content: ['text', 'body', 'data'],
  query: ['q', 'keyword', 'keywords', 'search', 'question'],
  url: ['link', 'href', 'uri']
};
export function normalizeArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const { properties = {} } = tool.input_schema ?? {};
  for (const [k, names] of Object.entries(ALIASES)) {
    if (!properties[k] || (args[k] !== undefined && args[k] !== '')) continue;
    const alt = names.find((n) => !properties[n] && args[n] !== undefined && args[n] !== '');
    if (alt === undefined) continue;
    let v = args[alt];
    if (Array.isArray(v) && properties[k].type === 'string') v = v[0];
    args[k] = v;
    delete args[alt];
  }
  normalizeToolFormats(tool, args);
  return tool.name === 'fetch_url' ? normalizeFetchUrlArgs(args) : args;
}

export function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '参数必须是对象';
  normalizeArgs(tool, args);
  const { properties = {}, required = [] } = tool.input_schema;
  const got = () => { const s = JSON.stringify(args); return s === '{}' ? '（这次收到的参数是空的）' : `（这次收到的参数：${s.slice(0, 120)}）`; };
  for (const k of required) if (args[k] === undefined || args[k] === null || args[k] === '') return `缺少必填参数 ${k}${got()}`;
  for (const [k, v] of Object.entries(args)) {
    const p = properties[k];
    if (!p) continue;
    if (p.type === 'string' && typeof v !== 'string') return `参数 ${k} 应为字符串`;
    if (p.type === 'number' && !Number.isFinite(Number(v))) return `参数 ${k} 应为数字`;
    if (p.enum && !p.enum.includes(v)) return `参数 ${k} 只能是 ${p.enum.join(' / ')}`;
  }
  if (tool.name === 'fetch_url' && tool.input_schema?.properties?.url) {
    try { fetchUrlPlan(args); } catch (error) { return error.message; }
  }
  return null;
}


export function fmtSize(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
