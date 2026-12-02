import { withWebDeadline } from '../../agent/retrievalBudget.js';
import { generateTaskBrief } from './taskBrief.js';
import { reviewDocument } from './contentReview.js';
import { decisionGuide, DECISION_DOCUMENT, DEFAULT_DECISION_WORDS, manuscriptIssues, numberHeadings, obviousErrors } from './manuscriptChecks.js';
import { reviseDocument } from './targetedRevision.js';
import { boundedText, LIMITS, workflowError } from './workflowSchema.js';
import { documentDepth, WRITING_RULES } from './workflowPolicy.js';
import { detectRole, roleGuide, roleKey, ROLES } from './writingRoles.js';
import { createWorkflowStore } from './workflowStore.js';
import { documentWordBudget } from '../../agent/documentWordBudget.js';
import { writeLongDocument } from '../../agent/longDoc.js';
import { ALL_STYLE_IDS } from '../../agent/pptStyles.js';
import { SHEET_STYLE_IDS } from '../../agent/spreadsheetDesign.js';

function newState(input, execution) {
  const task = boundedText(input.task, LIMITS.task, '原始要求', true);
  const material = boundedText(input.material, LIMITS.material, '用户材料');
  const format = input.format || 'docx';
  const role = input.role === 'internal' ? null : roleKey(input.role) || detectRole(task);
  if (!['docx', 'pdf', 'html', 'md', 'pptx', 'xlsx'].includes(format)) throw workflowError('不支持的文档格式', 'DOCUMENT_INPUT');
  if (format === 'pptx' && input.style && !ALL_STYLE_IDS.includes(input.style)) throw workflowError('PPT风格参数无效', 'DOCUMENT_INPUT');
  if (format === 'xlsx' && input.sheet_style && !SHEET_STYLE_IDS.includes(input.sheet_style)) throw workflowError('Excel风格参数无效', 'DOCUMENT_INPUT');
  const id = globalThis.crypto.randomUUID();
  const referenceTime = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
  return {
    version: 3,
    id,
    folder: `文档流程/${id}`,
    sessionId: execution.sessionId ?? null,
    phase: 'new',
    // 只出草稿（2026-11-30 用户：没定稿的先在对话里看、改，确定后再生成 Word）：不做模型审查和复核，只跑程序检查
    draftOnly: input.draftOnly === true,
    // pipeline=staged：Word/PDF 也走“推演→分节起草→审查”的老流程（PPT、Excel 一直用这套，测试也借它覆盖这套引擎）
    staged: input.pipeline === 'staged',
    calls: 0,
    revisionAttempts: 0,
    timings: [],
    // 写作角色：调用方指定的优先，internal 表示明确要内部分析口吻；auto / 没填按原话认
    input: {
      task,
      material,
      format,
      allowResearch: input.research !== false,
      referenceTime,
      role,
      ...(format === 'pptx' && input.style ? { style: input.style } : {}),
      ...(format === 'xlsx' && input.sheet_style ? { sheetStyle: input.sheet_style } : {})
    },
    // 有写作角色的（给客户的方案、合同、实施方案……）走完整流程：要按角色审一遍、查推辞话术
    depth: role && ['auto', undefined].includes(input.depth) ? 'expert' : documentDepth({ task, format, depth: input.depth }),
    business: 'not_checked',
    tokens: null
  };
}

function resultSummary(state) {
  return {
    stateFile: state.stateFile,
    phase: state.phase,
    depth: state.depth,
    calls: state.calls,
    business: state.business,
    tokens: null,
    unresolved: state.review?.issues?.filter((item) => item.severity === 'must_fix').length ?? 0,
    warningCount: state.review?.issues?.filter((item) => item.severity === 'warning').length ?? 0,
    reviewMode: state.reviewMode || 'not_checked',
    reviewNote:
      state.reviewMode === 'same_model'
        ? '审查与写作为同一模型'
        : state.reviewMode === 'configured_reviewer'
          ? '使用已配置的文档审查线路（是否为不同模型取决于所选型号）'
          : '尚未进行内容审查',
    researchStatus: state.research?.status || 'not_run'
  };
}

// 工厂不提前摘取其他模块，实际调用时才从app取得模型和工作区。
export function createDocumentWorkflow(app) {
  async function run(input, execution = {}, prepareOnly = false) {
    const store = createWorkflowStore(app, execution);
    const state = input.state_file ? await store.load(input.state_file) : newState(input, execution);
    if (state.phase === 'completed') return { ...resultSummary(state), draft: state.draft };
    const save = () => store.save(state);
    const ask = createAsk(app, state, execution, save);
    if (state.depth === 'expert') execution.retrieval?.upgrade?.(state.input.task);
    await save();
    try {
      if (state.phase === 'new' && state.depth === 'expert' && !state.research && app.documentResearch) {
        state.pendingStage = 'researching';
        await save();
        if (state.input.allowResearch === false) {
          state.research = { status: 'not_requested', reason: 'USER_SOURCE_LIMIT', sources: [] };
        } else {
          state.research = await app.documentResearch({ id: state.id, ...state.input }, execution);
        }
        state.timings = [...state.timings, { stage: 'researching', elapsedMs: state.research.elapsedMs || 0 }].slice(-(LIMITS.calls + 1));
        await save();
      }
      if (state.phase === 'new' && state.depth === 'expert' && (prepareOnly || !freeWriting(state))) {
        execution.progress?.('分析任务要求与业务场景…');
        state.plan = await generateTaskBrief(state.input, ask);
        state.phase = 'planned';
        await save();
      }
      if (prepareOnly) return { ...resultSummary(state), plan: state.plan };
      if (state.phase === 'new' || state.phase === 'planned') {
        state.draft = await draftDocument(state, ask, execution);
        if (DECISION_DOCUMENT.test(String(state.input.task)) && ['docx', 'pdf', 'md', 'html'].includes(state.input.format))
          state.draft = numberHeadings(state.draft);
        state.original = state.draft;
        state.phase = 'drafted';
        await save();
      }
      if (freeWriting(state)) await checkObvious(state, ask, save, execution);
      else if (state.draftOnly) await checkDraft(state, ask, save, execution);
      else if (state.depth === 'expert') await inspectAndRevise(state, ask, save, execution);
      state.phase = 'completed';
      await save();
      return { ...resultSummary(state), draft: state.draft, issues: state.draftOnly ? state.review?.issues || [] : undefined };
    } catch (error) {
      // 不把停止、预算、模型故障改写成通过；上一成功阶段仍可按文件恢复。
      error.stateFile = state.stateFile;
      if (!error.code && error.name !== 'AbortError') error.code = 'DOCUMENT_WORKFLOW';
      if (error.name !== 'AbortError' && error.code !== 'RETRIEVAL_BUDGET') error.message += `；恢复文件：${state.stateFile}`;
      throw error;
    }
  }
  return { run, prepare: (input, execution) => run({ ...input, depth: 'expert' }, execution, true) };
}

function createAsk(app, state, execution, save) {
  return async (stage, request, { timeoutMs = 180000 } = {}) => {
    execution.signal?.throwIfAborted();
    if (state.calls >= LIMITS.calls) throw workflowError('文档调用次数已达上限，保留已完成内容', 'DOCUMENT_CALL_LIMIT');
    // 默认同一写作模型；只有显式提供documentReviewer才使用独立审查配置。
    const isReview = ['reviewing', 'verifying'].includes(stage);
    const llm = isReview ? (app.documentReviewer ?? app.llm) : app.llm;
    if (!llm) throw workflowError('专业文档工作流需要配置真实模型', 'DOCUMENT_MODEL_REQUIRED');
    const research = await app.documentResearchContext?.(state.research, execution);
    execution.signal?.throwIfAborted();
    execution.retrieval?.consume('model');
    state.calls++;
    state.pendingStage = stage;
    if (isReview) state.reviewMode = app.documentReviewer ? 'configured_reviewer' : 'same_model';
    await save();
    const started = Date.now();
    try {
      const text = await withWebDeadline(
        (signal) =>
          llm({
            ...request,
            prompt: request.prompt + `\n${documentWordBudget(state.input.task).note}` + (research ? `\n${research}` : ''),
            system: request.system + `\n任务建立时的北京时间：${state.input.referenceTime || '未记录，不猜当前日期'}`,
            signal,
            allowWebSearch: false,
            maxWebSearches: 0,
            maxTransientRetries: 0,
            maxPartialRetries: 0
          }),
        { signal: execution.signal, timeoutMs }
      );
      return boundedText(text, LIMITS.response, '模型响应', true);
    } finally {
      state.timings = [...state.timings, { stage, elapsedMs: Date.now() - started }].slice(-(LIMITS.calls + 1));
    }
  };
}

/**
 * 把过碎的章节合并成连贯大块：10 个小节并行各写各的，既慢又容易车轱辘重复；
 * 常规篇幅（≤1.5 万字）超过 6 节时按顺序归并成 5 个大块，每块内连贯写出各子章（2026-11-30）。
 */
export function groupOutlineBlocks(sections, maxBlocks = 5) {
  if (!Array.isArray(sections) || sections.length <= maxBlocks) return sections || [];
  const out = [];
  const size = Math.ceil(sections.length / maxBlocks);
  for (let i = 0; i < sections.length; i += size) {
    const group = sections.slice(i, i + size);
    if (group.length === 1) {
      out.push(group[0]);
      continue;
    }
    const mergedPoints = group.flatMap((g, idx) => {
      const prefix = idx === 0 ? '' : `衔接子章「${g.heading}」（另起 ## 标题连贯展开）：`;
      return g.points.length ? g.points.map((p) => prefix + p) : [prefix ? `${prefix}按大纲展开` : g.heading];
    });
    out.push({ heading: group[0].heading, points: mergedPoints });
  }
  return out;
}

/**
 * 底稿里的一条章节：“七、合规结论是立项前置项｜论点：……”或“背景：……” → 标题 + 要点。
 * 原来只按冒号切，“｜论点”留在了章节标题里（2026-11-30 用户方案第七章标题带着“｜论点”）。
 */
export function splitStructureItem(item) {
  const text = String(item ?? '').trim();
  const cut = text.search(/[：:｜|]/);
  const heading = (cut > 0 && cut <= 40 ? text.slice(0, cut) : text.slice(0, 30)).trim();
  const rest =
    cut > 0
      ? text
          .slice(cut + 1)
          .replace(/^\s*(?:论点|要点|内容|说明)?\s*[：:｜|]?\s*/, '')
          .trim()
      : '';
  return { heading, points: rest ? [rest] : [] };
}

/** 长文（Word / PDF / 网页 / Markdown）按推演出的章节分节写：整篇一次写完，长方案在时限内写不完、写不深 */
function sectionOutline(state) {
  const structure = state.plan?.scenarios?.structure || [];
  const budget = documentWordBudget(state.input.task);
  // 约两千字的短方案仍做底稿/审查，但整篇起草，避免逐节重复展开。
  if (budget.compact) return null;
  if (state.depth !== 'expert' || !['docx', 'pdf', 'md', 'html'].includes(state.input.format) || structure.length < 3) return null;
  const parsed = structure.slice(0, 10).map((item) => {
    return splitStructureItem(item);
  });
  // 用户没要求超长篇（>1.5 万字）且超过 6 节时，合并为 5 个连贯大块（保留 ≤6 节的原有粒度）
  if ((!budget.target || budget.target <= 15000) && parsed.length > 6) return groupOutlineBlocks(parsed, 5);
  return parsed;
}

/**
 * 分节起草给每节的底稿要点：精简成短句，并说明只在相关章节展开。
 * 原来整份底稿 JSON（正常流、异常、结算、验收、未知事项……）原样塞给十个并行章节，每节都把异常、验收、待确认写一遍（2026-11-30）。
 */
export function planDigest(plan) {
  if (!plan) return '';
  const clip = (v, n = 90) =>
    String(v ?? '')
      .replace(/\s+/g, ' ')
      .slice(0, n);
  const list = (items, n = 8) =>
    Array.isArray(items)
      ? items
          .slice(0, n)
          .map((x) => clip(x))
          .filter(Boolean)
          .join('；')
      : clip(items);
  const b = plan.brief || {};
  const sc = plan.scenarios || {};
  const lines = [
    ['用途与读者', clip(b.purpose, 160)],
    ['推荐方向', clip(b.direction, 200)],
    [
      '明确要求',
      list(
        (b.requirements || []).map((r) => (typeof r === 'string' ? r : r?.text)),
        20
      )
    ],
    ['用户事实', list(b.facts)],
    ['建议与假设', list(b.assumptions)],
    ['影响决策的未知', list(b.unknowns, 5)],
    ['正常流程', list(sc.normal)],
    ['异常与责任', list(sc.exceptions)],
    ['资金与费用', list(sc.settlement)],
    ['验收场景', list(sc.acceptance)]
  ].filter(([, v]) => v);
  return `任务底稿要点（写作依据，不要原样抄进正文；这些是全文要点，只在和本节相关时展开，别的章节已经展开的一句带过，不要每节都写一遍异常、验收和未知事项）：\n${lines.map(([k, v]) => `- ${k}：${v}`).join('\n')}`;
}

async function draftBySections(state, outline, ask, execution) {
  execution.progress?.(`按推演出的 ${outline.length} 个章节分头起草（同时写 3 节）…`);
  const budget = documentWordBudget(state.input.task).target;
  // 方案类没指定字数：按 1.2 万字分给各节（原来不设上限，十节各自写满，一份写到 4 万字）
  const words = budget || (DECISION_DOCUMENT.test(state.input.task) ? DEFAULT_DECISION_WORDS : 0);
  const task = `${state.input.task}\n\n${planDigest(state.plan)}\n\n${WRITING_RULES}${decisionGuide(state.input.task, { words: budget, sections: true })}先给明确建议，用真实场景、数据和对比讲透关键判断，短段为主，克制用表。${roleGuide(state.input.role)}`;
  // 每节的模型调用照样计数、扣预算、可停止；单节最多 4 分钟
  const llm = ({ system, prompt }) => ask('drafting', { system, prompt }, { timeoutMs: 240000 });
  const r = await writeLongDocument({
    task,
    material: state.input.material,
    outline,
    words,
    review: false,
    checks: false,
    llm,
    onProgress: (t) => execution.progress?.(t),
    signal: execution.signal
  });
  return boundedText(r.markdown.replace(/^# .*\n+/, ''), LIMITS.draft, '正文', true);
}

/**
 * Word / PDF / 网页 / Markdown：交给模型一次写完整篇，不塞写作规矩、不先推演、不拆块分头写
 * （2026-12-01 用户：条条框框非得限制他？该怎么写交给大模型就可以了。原来每节带约 4500 字规矩、拆 5 块并行写，
 * 写出来口气别扭、前后重复、编号各编各的）。2026-12-02 用户“所有修复”：PPT、Excel 也一样，只告诉模型生成器要的格式。
 */
export function freeWriting(state) {
  return !state.staged && ['docx', 'pdf', 'md', 'html', 'pptx', 'xlsx'].includes(state.input.format);
}

const DONE_MARK = '<<<全文完>>>';
const FREE_SYSTEM = `你是资深的文档撰稿人。按这类文档在国内的正式写法，写一份完整、可以直接交付的文档。用户材料里没有的事实不要编造，需要估算的数字说明是估算。直接输出 Markdown 正文（# 文档标题，## 章，### 节），只写文档本身，不要写解释或说明。写完后单独一行写 ${DONE_MARK}。`;

/** 没写到结束标记、而且最后一句断在半截，才算被输出上限截断（模型写完忘了写标记时不白白接着写） */
export function looksCut(text) {
  if (String(text).includes(DONE_MARK)) return false;
  const tail = String(text).trimEnd();
  // 模型单次输出上限通常在几千字以上，写得短的不可能是被截断；PPT 要点、Excel 表格行本来就不带句号（2026-12-02 两页 PPT 被误接成六页）
  if (Array.from(tail).length < 6000) return false;
  const last = tail.split('\n').at(-1).trim();
  if (/^(?:[-*+]\s|\d+[.、]\s?|\||#)/.test(last)) return false;
  return !/[。！？；：”’）)|*\]】》.!?`]$/.test(tail);
}

/** 一次写完；模型单次输出有上限，没写到结束标记就接着写（最多再接 4 次） */
// 生成器只认这些格式，其余怎么写交给模型
const FORMAT_NOTE = {
  pptx: '这是一份演示文稿：每页用 ## 开头写这一页的标题，页内内容简洁；第一页是标题页。',
  xlsx: '这是一份 Excel：每个工作表用 ## 工作表名 开头，内容写成 Markdown 表格；需要计算的单元格写公式，以 = 开头。'
};

async function writeWhole(state, ask, execution) {
  execution.progress?.('撰写全文…');
  const system = FORMAT_NOTE[state.input.format] ? `${FREE_SYSTEM}\n${FORMAT_NOTE[state.input.format]}` : FREE_SYSTEM;
  const material = state.input.material ? `\n\n用户提供的材料：\n${state.input.material}` : '';
  let text = await ask('drafting', { system, prompt: `用户的要求：\n${state.input.task}${material}` }, { timeoutMs: 600000 });
  for (let round = 0; round < 4 && looksCut(text); round++) {
    execution.progress?.('接着往下写…');
    const headings = [...text.matchAll(/^#{1,3}\s+.+$/gm)].map((m) => m[0]).join('\n');
    const more = await ask(
      'drafting',
      {
        system,
        prompt: `用户的要求：\n${state.input.task}${material}\n\n你正在写这份文档，写到一半中断了。已经写好的标题：\n${headings}\n\n已写内容的最后一段：\n${text.slice(-3000)}\n\n从中断的地方接着往下写，不要重复已经写过的内容，不要重写文档标题。`
      },
      { timeoutMs: 600000 }
    );
    if (!more.trim()) break;
    text += more.replace(/^```(?:markdown|md)?\s*\n/i, ''); // 截在半句：直接接上，不另起一行
  }
  const body = text
    .split(DONE_MARK)[0]
    .replace(/^```(?:markdown|md)?\s*\n/i, '')
    .replace(/\n```\s*$/, '')
    .trim();
  return boundedText(body, LIMITS.draft, '正文', true);
}

/** 只查明显的错；草稿留给用户看、在对话里改，直接出文件时有明显的错才定点改一次 */
async function checkObvious(state, ask, save, execution) {
  const issues = obviousErrors(state.input.task, state.draft).map((issue, index) => ({ id: `CHECK-${index + 1}`, ...issue }));
  state.review = { coverage: [], issues, outcome: issues.length ? 'needs_revision' : 'program_checked' };
  if (issues.length && !state.draftOnly && state.revisionAttempts < 1) {
    execution.progress?.('改正明显的错…');
    state.revisionAttempts++;
    await save();
    state.draft = await reviseDocument(state.input, null, state.draft, state.review, ask, {});
    const left = obviousErrors(state.input.task, state.draft).map((issue, index) => ({ id: `CHECK-${index + 1}`, ...issue }));
    state.review = { coverage: [], issues: left, outcome: left.length ? 'needs_revision' : 'program_checked' };
  }
  state.business = state.review.outcome === 'needs_revision' ? 'needs_revision' : state.draftOnly ? 'draft_checked' : 'program_checked';
  await save();
}

async function draftDocument(state, ask, execution) {
  if (freeWriting(state)) return writeWhole(state, ask, execution);
  const outline = sectionOutline(state);
  if (outline) return draftBySections(state, outline, ask, execution);
  execution.progress?.('根据业务推演起草正文…');
  const text = await ask(
    'drafting',
    {
      system: `你是专业文档撰稿人${ROLES[state.input.role] ? `，这篇以${ROLES[state.input.role].name}的身份写` : ''}，先给明确建议，用真实场景和对比讲透关键判断，短段为主，克制用表。${WRITING_RULES}${roleGuide(state.input.role)}${decisionGuide(state.input.task, { words: documentWordBudget(state.input.task).target })}只输出交付正文，不附底稿或内部分析。`,
      prompt: `格式：${state.input.format}，输出适合现有Office生成器的Markdown（Excel输出分工作表的Markdown表格，公式用=开头；PPT用##分页面，观点标题、每页简洁）。\n用户原始要求：${state.input.task}\n用户材料：${state.input.material}\n${state.plan ? planDigest(state.plan) : '这是简单任务，直接完成，不扩成冗长报告。'}\n保持精简且足够深入，不增加未经要求的封面、声明或重复免责声明。`
    },
    { timeoutMs: 240000 }
  );
  return boundedText(text.replace(/^```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/, ''), LIMITS.draft, '正文', true);
}

/**
 * 草稿阶段的检查：只跑程序检查（过程话、编造前提、口号、标题写成句子、缺预算工期……），
 * 有必须改的就定点修一次，不再调用模型审查和复核——一份方案原来要七八分钟，大半花在审查和复核上（2026-11-30）
 */
async function checkDraft(state, ask, save, execution) {
  const toReview = () => {
    const issues = manuscriptIssues(state.input.task, state.draft).map((issue, index) => ({ id: `CHECK-${index + 1}`, ...issue }));
    return { coverage: [], issues, outcome: issues.some((issue) => issue.severity === 'must_fix') ? 'needs_revision' : 'program_checked' };
  };
  // 草稿要给用户看、按意见再改，这里不再让模型整篇修一遍（2026-12-01 用户：11 分钟还没好）；问题列进回执
  state.review = toReview();
  state.business = state.review.outcome === 'needs_revision' ? 'needs_revision' : 'draft_checked';
  await save();
}

async function inspectAndRevise(state, ask, save, execution) {
  if (state.phase === 'drafted') {
    execution.progress?.('对照原始要求审查业务内容…');
    state.review = await reviewDocument(state.input, state.plan, state.draft, ask);
    state.business = state.review.outcome;
    state.phase = 'reviewed';
    await save();
  }
  if (state.phase === 'reviewed' && state.business === 'needs_revision' && state.revisionAttempts < 1) {
    execution.progress?.('修订具体问题，保留原始初稿…');
    state.revisionAttempts++;
    await save();
    state.initialReview = state.review;
    const report = {};
    state.draft = await reviseDocument(state.input, state.plan, state.draft, state.review, ask, report);
    state.revisionSkipped = report.skipped || 0; // 对不上原文、没改的修改意见条数
    state.phase = 'revised';
    await save();
  }
  if (state.phase === 'revised') {
    execution.progress?.('复核修订后的需求覆盖…');
    state.review = await reviewDocument(state.input, state.plan, state.draft, ask, 'verifying');
    state.business = state.review.outcome;
    await save();
  }
}
