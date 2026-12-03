import { formalTone, duplicateSentences, numberHeadings, manuscriptIssues as allIssues } from '../src/app/doc/manuscriptChecks.js';
import { describe, it, expect } from 'vitest';
import {
  processTalk, landingHeadings, sectionIds, danglingRefs, repeats, decisionGaps, decisionGuide, manuscriptIssues,
  longParagraphs, tableCount, specJargonCount, DECISION_MIN_CHARS, DEFAULT_DECISION_WORDS
} from '../src/app/doc/manuscriptChecks.js';
import { detectRole, hedges, hedgeIssue, roleGuide } from '../src/app/doc/writingRoles.js';
import { WRITING_RULES } from '../src/app/doc/workflowPolicy.js';
import { planDigest, groupOutlineBlocks } from '../src/app/doc/documentWorkflow.js';
import { createWorkflowStore } from '../src/app/doc/workflowStore.js';
import { PROCESS_FILE } from '../src/agent/taskFileReceipts.js';
import { boldNumberedHeadings, parseDoc } from '../src/agent/docModel.js';
import { coverTitleLines } from '../src/agent/docxWriter.js';
import { planDocument } from '../src/agent/documentPlan.js';
import { METHOD } from '../src/agent/writingGuide.js';

// 2026-11-30 用户对比两份“股票交易平台建设方案”：未央那份 4.9 万字、像接口规格书、没有预算排期团队资质、
// 漏进“此前讨论”、“本节的落点”当标题、引用不存在的第 12 节、同一个例子说 5 遍、首页整块绿色、2.2.1 掉标题样式、文件空间一堆 state json
const filler = (n) => '平台按日频行情计算候选股并留存来源与时间，'.repeat(n);
const longBody = (extra = '') => `# A股交易推荐平台建设方案\n\n## 1 结论与建议\n\n${filler(30)}${extra}\n\n## 2 总体架构\n\n### 2.1 分层\n\n${filler(30)}\n\n## 3 风险\n\n${filler(30)}`;

describe('成稿检查：程序数得出来的问题', () => {
  it('写作 / 讨论过程漏进正文', () => {
    const hits = processTalk('此前讨论中已经出现过没有来源的说法。上一稿里写错了。按评审意见改。');
    expect(hits.map((h) => h.phrase)).toEqual(['此前讨论', '上一稿', '评审意见']);
    expect(processTalk('平台每日收盘后计算。')).toEqual([]);
  });

  it('“落点”写成了标题', () => {
    expect(landingHeadings('## 1 结论\n\n### 1.3 本节的落点\n\n正文')).toEqual(['1.3 本节的落点']);
    expect(landingHeadings('## 1 结论\n\n这一段的落点是先做第一阶段。')).toEqual([]);
  });

  it('悬空引用：标题自带编号和按层级推出的编号都认；第 12 节不存在就报', () => {
    const md = '# 方案\n\n## 1 结论\n\n见第 12 节测算口径。详见 2.1。以 3.5 为准。按 3 个阶段推进。\n\n## 2 架构\n\n### 2.1 分层\n\n正文';
    expect([...sectionIds(md).ids]).toEqual(expect.arrayContaining(['1', '2', '2.1']));
    expect(danglingRefs(md).map((r) => r.ref)).toEqual(['12', '3.5']);
    expect(danglingRefs('# 方案\n\n## 一、背景\n\n见第十二章。\n\n## 二、建设\n\n正文').map((r) => r.ref)).toEqual(['12']);
    expect(danglingRefs('没有标题的短文，见第 3 节。')).toEqual([]);
  });

  it('重复：同一句话、同一个引号里的例子 3 次以上；短文不查', () => {
    const quoted = '这类“早盘半小时成交额折算全天”的口径不可靠。';
    const r = repeats(longBody(quoted + quoted + quoted));
    expect(r.some((x) => x.phrase === '早盘半小时成交额折算全天' && x.times === 3)).toBe(true);
    expect(repeats(quoted + quoted + quoted)).toEqual([]);
  });

  it('方案缺决策者必问的问题：要有金额、工期、团队、风险、止损；受监管行业要讲资质；“待确认”不算回答', () => {
    const vague = longBody('预算、工期、人力仍标“待确认”，待决策者提供后填入。');
    const gaps = decisionGaps('写一个股票交易平台建设方案', vague).map((g) => g.key);
    expect(gaps).toEqual(expect.arrayContaining(['cost', 'time', 'team', 'risk', 'stop', 'license'])); // 风险只出现在标题里也不算
    const full = longBody('首年投入约 200–320 万元，4–5 人团队，9–13 个月分三个阶段，主要风险是合规，未达成时止损，走持牌合作的资质路径。');
    expect(decisionGaps('写一个股票交易平台建设方案', full)).toEqual([]);
    expect(decisionGaps('写一篇读书笔记', vague)).toEqual([]); // 不是方案不查
    expect(decisionGaps('写一个建设方案', '短短一段')).toEqual([]); // 短稿不查
    expect(DECISION_MIN_CHARS).toBe(1500);
  });

  it('决策问题防误放行：交易金额/回测月数/合规团队/止损幅度/泛谈合规都不算回答了预算排期团队止损牌照', () => {
    const deceptive = longBody('单笔交易 5000 元，按近 3 个月历史回测，由合规团队审核技术放行条件和个股止损幅度，严格遵守监管合规要求。');
    const gaps = decisionGaps('写一个股票交易推荐平台建设方案', deceptive).map((g) => g.key);
    expect(gaps).toEqual(expect.arrayContaining(['cost', 'time', 'team', 'stop', 'license']));
  });

  it('可读性门禁：抓文字墙、表海和正文堆砌字段接口，附录里的工程明细豁免', () => {
    const wallPara = '这是一段用于测试阅读体验的超长文字墙，用来模拟一段里塞满层层嵌套从句、字段和解释而完全不分段的难读写法。'.repeat(8);
    const wallDoc = `# 方案\n\n## 一、背景\n\n${Array.from({ length: 9 }, () => wallPara).join('\n\n')}`;
    expect(longParagraphs(wallDoc).length).toBe(9);
    const tbl = '| 列一 | 列二 |\n| --- | --- |\n| 值一 | 值二 |';
    const tblDoc = `# 方案\n\n${Array.from({ length: 24 }, (_, i) => `## 节${i + 1}\n\n${tbl}`).join('\n\n')}`;
    expect(tableCount(tblDoc)).toBe(24);
    const jargonDoc = `# A股平台建设方案\n\n## 一、设计\n\n${filler(160)}${'字段与接口同事务写表结构与状态码。'.repeat(10)}`;
    expect(specJargonCount('A股股票交易推荐平台建设方案', jargonDoc)).toBeGreaterThanOrEqual(30);
    // 工程明细放到文末附录里，不误报
    const withAppendix = `# A股平台建设方案\n\n## 一、业务判断\n\n${filler(160)}\n\n## 附录：字段与接口清单\n\n${'字段与接口同事务写表结构与状态码。'.repeat(15)}`;
    expect(specJargonCount('A股股票交易推荐平台建设方案', withAppendix)).toBe(0);
    // 纯技术详细设计允许谈字段和接口
    expect(specJargonCount('数据中台详细设计', jargonDoc)).toBe(0);
  });

  it('全部问题汇成必须修改的审查意见', () => {
    const md = `${longBody('此前讨论中出现过问题。见第 12 节。')}\n\n### 3.1 本节的落点\n\n正文`;
    const issues = manuscriptIssues('股票交易平台建设方案', md);
    expect(issues.every((i) => i.severity === 'must_fix')).toBe(true);
    expect(issues.map((i) => i.problem).join('\n')).toMatch(/讨论过程[\s\S]*落点[\s\S]*不存在的章节[\s\S]*决策者/);
  });
});

describe('写作规则', () => {
  it('“建设方案 / 可行性 / 立项”给决策层看（即使同时提架构设计/技术路线）；纯技术方案、详细设计才给技术负责人', () => {
    expect(detectRole('写一个股票交易平台建设方案')).toBe('proposal');
    expect(detectRole('写一份A股股票交易推荐平台建设方案，含架构设计和技术路线')).toBe('proposal');
    expect(detectRole('企业AI中台建设方案与总体设计')).toBe('proposal');
    expect(detectRole('写一份智慧园区可行性研究报告')).toBe('proposal');
    expect(detectRole('写一份海洋渔业宽带卫星组网的技术方案')).toBe('solution');
    expect(detectRole('数据中台详细设计')).toBe('solution');
    expect(roleGuide('proposal')).toMatch(/决策层/);
    expect(roleGuide('proposal')).toMatch(/估算区间/);
  });

  it('推辞话：补上“待决策者填入”“设计初值”等说法；门槛封顶 8 处，不被篇幅稀释', () => {
    expect(hedges('金额待决策者提供后填入；采用设计初值；不保证收益').length).toBe(3);
    const long = '正文'.repeat(25000) + '另行确认。'.repeat(10); // 5 万字、10 处
    expect(hedgeIssue('proposal', long)).not.toBeNull();
  });

  it('规则写明：估算要给区间、正文不提讨论过程、只引用真实章节；落点不当标题、短段扫读与克制用表', () => {
    expect(WRITING_RULES).toMatch(/估算区间/);
    expect(WRITING_RULES).toMatch(/此前讨论/);
    expect(WRITING_RULES).toMatch(/真实存在的章节/);
    expect(METHOD).toMatch(/不要写成“本节的落点”/);
    // 2026-11-30 用户：“一句话都说不完整，全是断句短句”——原断言要求“50–120 字短段”“每 2–3 段加粗”，正是病根；按用户反馈改成新要求
    expect(METHOD).toMatch(/100–250 字/);
    expect(METHOD).toMatch(/加粗只用在读者需要拍板的数字和结论上，全篇不超过 10 处/);
    expect(METHOD).toMatch(/因为、所以、但是/);
    expect(METHOD).not.toMatch(/每 2–3 段把最核心的一句判断\*\*加粗\*\*/);
    expect(METHOD).toMatch(/不超过 15 张/);
  });

  it('方案类指引：执行摘要、五个问题、默认篇幅；分节起草时摘要只由第一节写', () => {
    expect(decisionGuide('股票交易平台建设方案')).toMatch(/执行摘要[\s\S]*花多少钱[\s\S]*一万到一万五千字/);
    expect(decisionGuide('股票交易平台建设方案')).toMatch(/资质或许可/);
    expect(decisionGuide('股票交易平台建设方案')).toMatch(/引用块/);
    expect(decisionGuide('股票交易平台建设方案', { words: 3000 })).not.toMatch(/一万到一万五千字/);
    expect(decisionGuide('股票交易平台建设方案', { sections: true })).toMatch(/只由第一节负责/);
    expect(decisionGuide('写一封感谢信')).toBe('');
    expect(DEFAULT_DECISION_WORDS).toBe(12000);
  });

  it('过碎章节归并：超过 6 节的常规方案合并成 5 个连贯大块，≤5 节保持不变', () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ heading: `第${i + 1}章`, points: [`要点${i + 1}`] }));
    const merged = groupOutlineBlocks(ten, 5);
    expect(merged).toHaveLength(5);
    expect(merged[0].heading).toBe('第1章');
    expect(merged[0].points.join(' ')).toContain('第2章');
    expect(groupOutlineBlocks(ten.slice(0, 5), 5)).toHaveLength(5);
  });

  it('分节起草给每节的底稿要点是精简短句，并要求只在相关章节展开', () => {
    const digest = planDigest({ brief: { purpose: '给决策层', requirements: ['电子秤自动称重'], facts: [], assumptions: [], unknowns: [], direction: '先试点' }, scenarios: { normal: ['称重交付'], exceptions: ['复称留痕'], settlement: [], acceptance: ['不重复记账'], structure: [] } });
    expect(digest).toMatch(/只在和本节相关时展开/);
    expect(digest).toContain('复称留痕');
    expect(digest).not.toContain('{"brief"');
  });
});

describe('排版与文件', () => {
  it('“建设方案”不再套森林绿：项目建议书配方改用商务蓝', () => {
    const plan = planDocument({ format: 'docx', task: '写一个股票交易平台建设方案' });
    expect(plan.templateId).toBe('word-proposal');
    expect(plan.theme).toBe('business');
  });

  it('封面长标题按语义断行，不让最后一个字单独掉下去', () => {
    expect(coverTitleLines('A股股票交易推荐平台建设方案')).toEqual(['A股股票交易推荐平台', '建设方案']);
    expect(coverTitleLines('水产养殖数字化建设方案')).toEqual(['水产养殖数字化建设方案']);
    expect(coverTitleLines('一二三四五六七八九十一二三四五六七').every((l) => l.length >= 8)).toBe(true);
  });

  it('整行加粗的“**2.2.1 标题**”在上一级是真标题时改成下一级标题（进目录、有样式）', () => {
    const md = '## 2 需求\n\n### 2.2 硬约束\n\n**2.2.1 证据链约束：数字只能由程序产生**\n\n正文\n\n**9.9.9 孤立加粗**';
    expect(boldNumberedHeadings(md)).toContain('#### 2.2.1 证据链约束：数字只能由程序产生');
    expect(boldNumberedHeadings(md)).toContain('**9.9.9 孤立加粗**');
    expect(parseDoc(md).some((b) => b.type === 'heading' && b.level === 4)).toBe(true);
  });

  it('文档流程的阶段进度：只留最新一份，不当成果列出来', async () => {
    expect(PROCESS_FILE.test('文档流程/abc/state-3-x.json')).toBe(true);
    const files = new Map();
    const workspace = {
      list: async (prefix) => [...files.keys()].filter((p) => p.startsWith(prefix + '/')).map((path) => ({ path })),
      write: async (path, text) => { files.set(path, text); return { path }; },
      removeVirtual: async (path) => { files.delete(path); }
    };
    const store = createWorkflowStore({ documentWorkspace: workspace }, { checkpoint: async () => {} });
    const state = { id: 't', folder: '文档流程/t', phase: 'new', saves: 0 };
    for (let i = 0; i < 5; i++) await store.save(state);
    expect([...files.keys()]).toEqual([state.stateFile]);
    expect(state.stateFile).toMatch(/^文档流程\/t\/state-5-/);
  });
});

describe('话要说完整、不编前提（2026-11-30 用户：一句话都说不完整，全是断句短句 / 又白话又听不懂）', async () => {
  const m = await import('../src/app/doc/manuscriptChecks.js');
  const { splitStructureItem } = await import('../src/app/doc/documentWorkflow.js');
  const body = (extra) => `# A股交易推荐平台建设方案\n\n## 一、结论\n\n${'平台每天收盘后整理候选股并给出理由和来源，'.repeat(60)}${extra}`;

  it('电报体：满篇加粗金句、“不是……而是……”对仗；按密度算，正常加粗不误报', () => {
    const slogans = Array.from({ length: 20 }, (_, i) => `**第${i}条底线不靠自觉，靠系统。**这不是禁用，是没有。`).join('\n\n');
    expect(m.telegraphStyle(body(slogans))).not.toBeNull();
    expect(m.telegraphStyle(body('**首年投入约 150–240 万元。**'))).toBeNull();
  });

  it('要求里没提的“原平台 / 现有原型”不许当前提；用户说了改造现有系统就不报', () => {
    expect(m.inventedPremise('写一个股票交易平台建设方案', '不重建原平台，以研判单为入口做增强。现有原型里有一个按钮。')).toEqual(['原平台', '现有原型']);
    expect(m.inventedPremise('现有交易系统升级改造方案', '原系统保留。')).toEqual([]);
  });

  it('推脱的标题、反复出现的自造词、写作要求漏进正文都要改', () => {
    expect(m.defensiveHeadings('## 投入给口径，不给一个假装精确的数\n\n## 八、工期、人力、预算给口径不给数字\n\n## 投入估算')).toHaveLength(2);
    expect(m.coinedTerms(`“研判单”是一张单子。${'研判单'.repeat(25)}`)).toEqual([{ term: '研判单', times: 26 }]);
    expect(m.processTalk('全文控制在约 30 页、2.5 万字。表格只留给需要对照的地方，免得读成开发规格书。').map((x) => x.phrase)).toEqual(['全文控制在', '表格只留给', '免得读成']);
  });

  it('文字墙只在 400 字以上才提醒、不强制返工（原来 180 字就必须返工，逼得模型切碎句子）', () => {
    const para = '因为平台要给决策层看，所以每段都要把来龙去脉讲清楚，'.repeat(12);
    const doc = `# 方案\n\n## 一\n\n${Array.from({ length: 9 }, () => para).join('\n\n')}`;
    const wall = m.manuscriptIssues('写一份读书笔记', doc).find((i) => /长段落/.test(i.problem));
    expect(wall).toBeUndefined();
  });

  it('底稿章节“标题｜论点：……”拆成干净的标题和要点（原来“｜论点”留在第七章标题里）', () => {
    expect(splitStructureItem('七、合规结论是立项前置项，不是建设内容｜论点：先拿书面合规意见')).toEqual({ heading: '七、合规结论是立项前置项，不是建设内容', points: ['先拿书面合规意见'] });
    expect(splitStructureItem('背景：现状痛点')).toEqual({ heading: '背景', points: ['现状痛点'] });
    expect(splitStructureItem('只有标题')).toEqual({ heading: '只有标题', points: [] });
  });
});

describe('方案按常规章节写，标题用名称不用结论句（2026-11-30 用户：别拿结论做目录，正常按章节写）', async () => {
  const m = await import('../src/app/doc/manuscriptChecks.js');
  const { roleGuide } = await import('../src/app/doc/writingRoles.js');
  it('写作规范、角色、文种结构都是常规章节名', () => {
    expect(METHOD).toMatch(/项目概述、项目背景、建设目标/);
    expect(METHOD).toMatch(/不写成结论句/);
    expect(roleGuide('proposal')).toMatch(/二、项目背景[\s\S]*三、建设目标[\s\S]*七、投资估算/);
  });
  it('方案里标题写成带逗号的句子、超长句子要改；常规名称和附录不报', () => {
    const md = '# 方案\n\n## 一、项目背景\n\n## 先建可信观察再谈推荐，顺序颠倒的项目最后都在返工\n\n### 闸门顺序固定，默认拒绝\n\n### 5.1 总体架构\n\n## 附录A 工程细节（供开发与验收使用，正文不展开）';
    expect(m.sentenceHeadings('股票交易平台建设方案', md)).toEqual(['先建可信观察再谈推荐，顺序颠倒的项目最后都在返工', '闸门顺序固定，默认拒绝']);
    expect(m.sentenceHeadings('写一封感谢信', md)).toEqual([]);
  });
});

// 2026-12-01 用户：资产平台方案“写的什么味，每段写的都像断句一样”——口语、在正文里说自己怎么写、逐段免责、整句重复、章节编号各编各的
describe('方案用正式书面语', () => {
  const task = '做一份资产平台的建设方案';
  const oral = '集团想看收益只能临时拼数，证照到期没人盯，续办迟了才被发现。后面换系统改一处就行，检查时拿得出证据，比事后补材料省力得多。';
  const meta = '这一节讲两件事：守住的规矩和合规要求。这几条原则不是口号，评审时不必逐条看。代价也要说清楚。';
  const hedge = '以下为立项假设，初步判断台账口径可能不一致，金额待核定。'.repeat(4);

  it('口语、元话语、逐段免责都查得出；投资估算里的“假设、待核定”不算；非方案不查', () => {
    const t = formalTone(task, `## 一、项目背景\n\n${oral}${meta}${hedge}`);
    expect(t.colloquial.length).toBeGreaterThanOrEqual(4);
    expect(t.meta.length).toBeGreaterThanOrEqual(3);
    expect(t.hedges).toBeGreaterThan(10);
    expect(formalTone(task, `## 七、投资估算\n\n${hedge}`).hedges).toBe(0);
    expect(formalTone('写一篇游记', oral + meta).colloquial).toEqual([]);
    const issues = allIssues(task, `# 方案\n\n## 一、项目背景\n\n${oral}${meta}${hedge}`).map((i) => i.problem).join('\n');
    expect(issues).toMatch(/口语化/);
    expect(issues).toMatch(/说自己怎么写/);
    expect(issues).toMatch(/免责/);
  });

  it('规范书面语不误报', () => {
    const formal = '为解决集团资产账实不符、权属资料分散和处置审批无留痕等问题，拟建设国有资产全生命周期管理平台。平台通过统一资产编码和集中台账，实现资产从购置入账到报废核销的全过程记录，同时与财务核算系统按月对账，提升资产管理的规范化水平。';
    const t = formalTone(task, `## 一、项目概述\n\n${formal}`);
    expect(t.colloquial).toEqual([]);
    expect(t.meta).toEqual([]);
    expect(t.hedges).toBe(0);
  });

  it('同一句话出现两次查得出；目录行、标题不算', () => {
    const s = '集团层面汇总资产总量需要各单位上报表格后再人工合并。';
    expect(duplicateSentences(`${s}\n\n其他内容。\n\n${s}`)).toEqual([s]);
    expect(duplicateSentences('1.1 问题不在信息不足，而在决策不可验证\n\n1.1 问题不在信息不足，而在决策不可验证')).toEqual([]);
  });

  it('章节统一编号：章“一、”节“1.1”，去掉各块自带的乱编号，附录和文档标题不编', () => {
    const md = '# 资产平台建设方案\n\n## 项目概述\n\n正文\n\n### 1.1 建设内容\n\n## 二、项目背景\n\n### 2.1 现状\n\n## 投资估算\n\n### 4.1 费用构成\n\n### 4.2 测算依据\n\n#### 人员\n\n## 附录A 接口清单\n\n### A.1 财务接口';
    const out = numberHeadings(md);
    expect(out).toContain('# 资产平台建设方案');
    expect(out).toContain('## 一、项目概述');
    expect(out).toContain('### 1.1 建设内容');
    expect(out).toContain('## 二、项目背景');
    expect(out).toContain('## 三、投资估算');
    expect(out).toContain('### 3.1 费用构成');
    expect(out).toContain('### 3.2 测算依据');
    expect(out).toContain('#### 3.2.1 人员');
    expect(out).toContain('## 附录A 接口清单');
    expect(out).toContain('### A.1 财务接口');
    expect(numberHeadings('# 标题\n\n正文')).toBe('# 标题\n\n正文');
  });

  it('写法规则：正式书面语，不再要求“像当面给领导讲”；假设集中写在投资估算', () => {
    expect(METHOD).toMatch(/正式书面语/);
    expect(METHOD).not.toMatch(/当面讲/);
    expect(METHOD).toMatch(/集中写在“投资估算”/);
    expect(decisionGuide(task)).toMatch(/解决哪些主要问题[\s\S]*提升哪些能力/);
    expect(decisionGuide(task)).not.toMatch(/像当面给不懂技术的领导讲清楚/);
  });
});

