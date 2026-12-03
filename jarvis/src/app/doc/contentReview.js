import { LIMITS, readJson, workflowError } from './workflowSchema.js';
import { WRITING_RULES } from './workflowPolicy.js';
import { hedgeIssue, roleReview } from './writingRoles.js';
import { manuscriptIssues } from './manuscriptChecks.js';

export function validateReview(value, plan, draft) {
  if (!value || (!Array.isArray(value.issues) && !Array.isArray(value.coverage))) throw workflowError('内容审查格式无效', 'DOCUMENT_RESPONSE');
  // 审查结果格式不完美时不整篇失败：编号不认识、重复的忽略；没审到的需求一律按“缺失”，绝不默认通过
  const byId = new Map();
  for (const item of Array.isArray(value.coverage) ? value.coverage : []) {
    if (!item || byId.has(item.id)) continue;
    byId.set(item.id, item);
  }
  const coverage = plan.brief.requirements.map(({ id }) => {
    const item = byId.get(id);
    if (!item) return { id, result: 'missing', quote: '' };
    const quote = String(item.quote ?? '').slice(0, 1600);
    const result = ['supported', 'partial', 'missing'].includes(item.result) ? item.result : 'partial';
    return { id, result: result === 'supported' && (!quote.trim() || !draft.includes(quote)) ? 'missing' : result, quote };
  });
  const issues = (Array.isArray(value.issues) ? value.issues : [])
    .filter((item) => item && String(item.problem ?? '').trim())
    .slice(0, LIMITS.issues)
    .map((item, index) => ({
      id: `ISSUE-${index + 1}`,
      severity: item.severity === 'must_fix' ? 'must_fix' : 'warning',
      location: String(item.location || '（未注明位置）').slice(0, 300),
      problem: String(item.problem).slice(0, 1600),
      fix: String(item.fix || '按问题说明修改').slice(0, 1600)
    }));
  for (const item of coverage.filter((item) => item.result !== 'supported')) {
    issues.push({
      id: `COVERAGE-${item.id}`,
      severity: 'must_fix',
      location: item.id,
      problem: '明确需求未充分落实，不能靠关键词声称通过',
      fix: '恢复该要求，写明推荐方案及实施条件'
    });
  }
  return { coverage, issues, outcome: issues.some((item) => item.severity === 'must_fix') ? 'needs_revision' : 'model_reviewed' };
}

export async function reviewDocument(input, plan, draft, ask, stage = 'reviewing') {
  const output = await ask(stage, {
    system: `你是严格的文档内容审查员，不因文风正式而认可方案。${WRITING_RULES}${roleReview(input.role)}只输出JSON。`,
    prompt: `核对完整原始要求，不只核对底稿。检查需求遗漏或降级、业务断点、无依据的数字、事实与建议混淆、重复空话、验收场景。再换成一位不懂技术的决策者从头读一遍：看不懂的自造词和缩写、没交代过的前提（如要求里没提的“原平台”）、把一个道理切成好几句的碎句和口号句，都按 must_fix 提出，并给出改成完整白话段落的写法。\n原始要求：${input.task}\n材料：${input.material}\n底稿与推演：${JSON.stringify(plan)}\n正文：\n${draft}\n输出{"coverage":[{"id":"REQ-1","result":"supported或partial或missing","quote":"正文中逐字存在的支撑片段；缺失留空"}],"issues":[{"severity":"must_fix或warning","location":"具体标题或段落","problem":"具体缺陷及理由","fix":"可执行修改要求"}]}。每条需求必须出现且只出现一次；严重问题最多30项。不要输出数字评分，不把需求词出现当作需求落实，不作未执行的事实核实或视觉检查声明。`
  });
  const review = validateReview(readJson(output), plan, draft);
  // 对外文档推辞话术太多：程序数出来，不靠审查模型自觉（它自己也常是满篇“待确认”的来源）
  const hedge = hedgeIssue(input.role, draft);
  if (hedge) {
    review.issues.push({ id: `ISSUE-${review.issues.length + 1}`, ...hedge });
    review.outcome = 'needs_revision';
  }
  // 过程话、“落点”标题、悬空引用、重复、方案缺钱/时间/人/风险/资质/止损：程序数出来（manuscriptChecks.js）
  for (const issue of manuscriptIssues(input.task, draft)) {
    review.issues.push({ id: `CHECK-${review.issues.length + 1}`, ...issue });
    review.outcome = 'needs_revision';
  }
  return review;
}
