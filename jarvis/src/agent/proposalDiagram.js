/**
 * 方案自动配架构图（2026-12-02 用户“全部修改”，原待办“方案自动配架构图”）：
 * 建设方案写完后，从“总体架构 / 技术架构 / 建设内容”那一章让模型提取分层，交给现有画图工具画成 PNG，
 * 插在这一章第一段后面。草稿阶段就做好（看草稿时能看到图，定稿出 Word 直接带上）；画不出来就跳过并说明，不影响方案本身。
 */

export const ARCH_HEADING = /总体架构|技术架构|系统架构|平台架构|架构设计|总体方案|建设内容/;
const ROLES = ['interface', 'application', 'capability', 'data', 'acquisition', 'infrastructure', 'system', 'security'];

/** 找架构那一章：优先“总体架构/技术架构”，没有再用“总体方案/建设内容” */
export function architectureSection(markdown) {
  const lines = String(markdown).split('\n');
  const heads = lines.map((line, i) => [i, /^(#{2,3})\s+(.*)$/.exec(line)]).filter(([, m]) => m);
  const pick = heads.find(([, m]) => /架构/.test(m[2])) || heads.find(([, m]) => ARCH_HEADING.test(m[2]));
  if (!pick) return null;
  const [start, m] = pick;
  const level = m[1].length;
  const next = heads.find(([i, n]) => i > start && n[1].length <= level);
  const end = next ? next[0] : lines.length;
  return { heading: m[2].trim(), start, end, text: lines.slice(start, end).join('\n') };
}

/** 把模型给的分层整理成画图工具要的格式；不合格返回 null */
export function normalizeLayers(value) {
  const layers = Array.isArray(value?.layers) ? value.layers : [];
  const out = layers
    .slice(0, 6)
    .map((layer, li) => ({
      title: String(layer?.title || '').slice(0, 48),
      ...(ROLES.includes(layer?.role) && { role: layer.role }),
      nodes: (Array.isArray(layer?.nodes) ? layer.nodes : [])
        .slice(0, 8)
        .map((node, ni) => ({ id: `l${li + 1}n${ni + 1}`, title: String(typeof node === 'string' ? node : node?.title || '').slice(0, 48) }))
        .filter((node) => node.title)
    }))
    .filter((layer) => layer.title && layer.nodes.length);
  return out.length >= 2 ? out : null;
}

function readJson(text) {
  const raw = String(text || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * @param {{ markdown: string, llm: Function, makeDiagram: Function, base: string, signal?: AbortSignal, exists?: (path: string) => Promise<boolean> }} o
 * @returns {Promise<{ markdown: string, note: string, path?: string }>}
 */
export async function addProposalDiagram({ markdown, llm, makeDiagram, base, signal, exists = null }) {
  const section = architectureSection(markdown);
  if (!section || !llm || !makeDiagram) return { markdown, note: '' };
  if (/!\[[^\]]*\]\(/.test(section.text)) return { markdown, note: '' }; // 这一章已经有图
  try {
    const answer = await llm({
      signal,
      system: '你从建设方案的架构章节里提取架构分层，只用原文里有的名称，不新增内容。只输出 JSON。',
      prompt: `章节原文：\n${section.text.slice(0, 4000)}\n\n输出 {"title":"图的标题（如“总体架构图”）","layers":[{"title":"层名称","role":"interface|application|capability|data|acquisition|infrastructure|system|security 之一","nodes":["这一层的组成部分名称"]}]}，从上到下 3–6 层，每层 2–6 个组成部分。`
    });
    const value = readJson(answer);
    const layers = normalizeLayers(value);
    if (!layers) return { markdown, note: '架构那一章没提取出清楚的分层，这次没有配图。' };
    const title = String(value.title || `${section.heading}图`).slice(0, 40);
    const path = `图/${String(base || '方案').replace(/[\\/:*?"<>|]+/g, '_')}-架构图.png`;
    await makeDiagram({ path, title, layers, formats: ['png', 'svg'], diagramType: 'architecture', view: 'overview' }, { signal });
    // 有 PNG 用 PNG；运行环境没有 PNG 渲染器时只出 SVG，就用 SVG（Word 生成器会把 SVG 嵌进去）
    // 先用正式 PNG；没配看图模型时画图工具只把同一张图的真实渲染存成“-预览.png”；都没有再用 SVG
    const candidates = [path, path.replace(/\.png$/, '-预览.png'), path.replace(/\.png$/, '.svg')];
    let picked = candidates[2];
    for (const candidate of candidates) {
      if (!exists || (await exists(candidate))) {
        picked = candidate;
        break;
      }
    }
    // 插在这一章标题后的第一段后面
    const lines = String(markdown).split('\n');
    let at = section.start + 1;
    while (at < section.end && !lines[at].trim()) at++;
    while (at < section.end && lines[at].trim() && !/^#{1,6}\s/.test(lines[at])) at++;
    lines.splice(at, 0, '', `![${title}](${picked})`, '');
    return { markdown: lines.join('\n'), note: `已在“${section.heading}”一章配了架构图（${picked}），图里的名称都取自正文。`, path: picked };
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    return { markdown, note: `架构图没画成（${String(error?.message || error).slice(0, 60)}），方案正文不受影响。` };
  }
}
