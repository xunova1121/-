/**
 * 成稿检查：程序能数出来的问题不靠审查模型自觉（2026-11-30 用户对比两份“股票交易平台建设方案”：
 * 未央那份 4 万字，漏进“此前讨论中……”、把“落点”写成小标题、引用不存在的“第 12 节”、
 * 同一个例子出现 5 次、没有预算排期团队和资质，完整度和阅读体验都不如另一份）。
 *
 *   processTalk     写作 / 讨论过程漏进正文（此前讨论、上一稿、评审意见……）
 *   landingHeadings 标题里出现“落点”（写作规范里的写法，不是给读者的标题）
 *   danglingRefs    “见第 X 节 / 见 X.X”指向不存在的章节
 *   repeats         同一句话、同一个引号里的例子全文出现 3 次以上
 *   decisionGaps    方案类文档缺“决策者必问的问题”（钱、时间、人、风险、资质、止损）
 *
 * 查出的问题作为审查意见交给原有的定点修订（contentReview.js），不另起模型调用；章节结构仍按读者判断组织，不套固定目录。
 */

/** 写作过程用语：读者没参加过“讨论”，也看不到“上一稿” */
const PROCESS_TALK =
  /此前(?:的)?讨论|之前(?:的)?讨论|前面讨论中|讨论中(?:已经)?(?:出现|提到|发现)|上一稿|上一版(?:方案|稿)|初稿中|本稿|审稿意见|评审意见|审查意见|审查员|被推翻的论据|用户(?:反馈|指出|要求)(?:过|中)|本节的落点|写作过程|全文控制在|篇幅控制在|全篇(?:表格)?(?:控制在|不超过)|表格只留给|免得读成|正文不展开|按写作要求/g;

const headingsOf = (text) => [...String(text).matchAll(/^(#{1,6})\s+(.+?)\s*$/gm)].map((m) => ({ level: m[1].length, text: m[2].trim(), index: m.index }));
const snippet = (text, index, size = 40) =>
  String(text)
    .slice(Math.max(0, index - size / 2), index + size)
    .replace(/\s+/g, ' ')
    .trim();

export function processTalk(text) {
  const hits = [];
  for (const m of String(text).matchAll(PROCESS_TALK)) {
    if (hits.length >= 8) break;
    hits.push({ phrase: m[0], quote: snippet(text, m.index, 60) });
  }
  return hits;
}

export function landingHeadings(text) {
  return headingsOf(text)
    .filter((h) => /落点/.test(h.text))
    .map((h) => h.text);
}

/**
 * 文中出现的章节编号：标题自带的（“3 总体架构”“3.2 数据流”“三、背景”）和按标题层级推出来的都算
 * （Word 生成器会自动编号，Markdown 标题里可能没写号）。
 */
export function sectionIds(text) {
  const heads = headingsOf(text);
  const ids = new Set();
  if (!heads.length) return { ids, top: 0 };
  // 文档标题（唯一的 #，后面跟着 ##）不算一章
  const top = heads.filter((h) => h.level === 1).length === 1 && heads.some((h) => h.level === 2) ? 2 : Math.min(...heads.map((h) => h.level));
  const counter = [];
  let chapters = 0;
  for (const h of heads) {
    if (h.level < top) continue;
    const depth = h.level - top;
    counter.length = depth + 1;
    counter[depth] = (counter[depth] || 0) + 1;
    for (let i = 0; i < depth; i++) counter[i] ||= 1;
    ids.add(counter.join('.'));
    if (depth === 0) chapters++;
    const own = h.text.match(/^(\d{1,2}(?:\.\d{1,2}){0,3})(?:\s|[、．.])/)?.[1];
    if (own) ids.add(own.replace(/\.$/, ''));
  }
  return { ids, top: chapters };
}

const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15 };

export function danglingRefs(text) {
  const { ids, top } = sectionIds(text);
  if (!ids.size) return [];
  const out = [];
  const body = String(text);
  const check = (raw, index) => {
    const id = String(raw);
    const chapter = Number(id.split('.')[0]);
    const missing = id.includes('.') ? !ids.has(id) : !(chapter >= 1 && chapter <= Math.max(top, ...[...ids].filter((x) => !x.includes('.')).map(Number)));
    if (missing && out.length < 8 && !out.some((x) => x.ref === id)) out.push({ ref: id, quote: snippet(body, index, 60) });
  };
  // “见第 12 节”“详见 5.7”“以 6.2.1 为准”“第十二章”
  for (const m of body.matchAll(/(?:详见|参见|见|以|按)\s*第?\s*(\d{1,2}(?:\.\d{1,2}){0,3})\s*(?:节|章|部分)?(?:的|为准|所述|中)?/g)) {
    if (/^\d{1,2}$/.test(m[1]) && !/第|节|章|部分/.test(m[0])) continue; // “按 3 个阶段”这类数字不是章节
    check(m[1], m.index);
  }
  for (const m of body.matchAll(/第\s*([一二三四五六七八九十]{1,3})\s*[章节]/g)) if (CN_NUM[m[1]]) check(String(CN_NUM[m[1]]), m.index);
  return out;
}

/** 同一句话（≥12字）或同一个引号里的说法（≥6字）全文出现 3 次以上 */
export function repeats(text, min = 3) {
  const body = String(text)
    .replace(/^#{1,6}\s.*$/gm, '')
    .replace(/^\s*\|.*\|\s*$/gm, '');
  if (body.replace(/\s/g, '').length < DECISION_MIN_CHARS) return []; // 短文里一句话说三遍多半是有意强调
  const counts = new Map();
  const bump = (key) => counts.set(key, (counts.get(key) || 0) + 1);
  for (const sentence of body.split(/[。！？!?\n]/)) {
    const s = sentence.replace(/[\s*_`>-]/g, '');
    if (s.length >= 12 && s.length <= 120) bump(s);
  }
  for (const m of body.matchAll(/[“"「]([^”"」\n]{6,40})[”"」]/g)) bump(m[1].trim());
  return [...counts.entries()]
    .filter(([, n]) => n >= min)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([phrase, times]) => ({ phrase: phrase.slice(0, 60), times }));
}

/** 方案、规划、立项类：给要拍板的人看 */
export const DECISION_DOCUMENT = /建设方案|实施方案|可行性|立项|项目方案|规划方案|总体方案|解决方案|平台方案|系统方案|商业计划|项目建议书|投资方案/;
/** 偏商业/立项决策的方案（不含纯技术/详细设计）：正文不应堆成字段接口规格书 */
const PROPOSAL_FOCUS = /建设方案|平台方案|项目方案|总体方案|规划方案|可行性|立项|商业计划|项目建议书|投资方案/;
/** 正文至少这么多字才核对决策者问题 */
export const DECISION_MIN_CHARS = 1500;
/** 可读性门禁（文字墙、工程黑话）起查字数：避开短稿和测试替身 */
export const READABILITY_MIN_CHARS = 3000;
/** 需要资质或许可的行业 */
const REGULATED =
  /股票|证券|基金|期货|投顾|荐股|理财|保险|贷款|支付|银行|金融|医疗|医院|药|诊疗|教育培训|网约车|食品|危化|征信|彩票|游戏|直播|出版|数据出境|个人信息/;

const sentencesOf = (text) =>
  String(text)
    .split(/[。！？!?\n；;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const hasSentenceMatch = (sentences, a, b = null) => sentences.some((s) => a.test(s) && (!b || b.test(s)));

const COST_TOPIC = /预算|投入|成本|费用|报价|投资|资金|经费|开销|首年|年均/;
const COST_NUM = /\d+(?:\.\d+)?\s*(?:[-–—～~至]\s*\d+(?:\.\d+)?\s*)?(?:万|亿)?元|\d+\s*(?:[-–—～~至]\s*\d+\s*)?人[月天日]/;
const TIME_TOPIC = /工期|周期|排期|阶段|里程碑|上线|交付|MVP|建设期|开发期|试运行|分[二两三四五\d]期/i;
const TIME_NUM = /\d+\s*(?:[-–—～~至]\s*\d+\s*)?(?:个月|周|个季度)|[一二三四五六七八九十两]+\s*(?:个月|周|个季度)/;
const TEAM_SPEC =
  /(?:[0-9一二三四五六七八九十两]+\s*(?:[-–—～~至]\s*[0-9一二三四五六七八九十两]+\s*)?(?:人|名)\s*(?:团队|的团队|左右|核心|开发|专职|配置|工程|研发))|(?:人员配置|团队配置|核心岗位|岗位分工|角色分工|专职人员)/;
// 项目级止损/退出：排除“放行条件”“止损幅度”（股票交易指标不是项目止损线）
const STOP_PROJECT =
  /止损线|项目止损|止损条件|退出条件|暂停条件|叫停|暂停投入|预算砍半|砍半|降级方案|降级预案|中止项目|终止条件|(?:未达成|不达标)时[^，。；\n]{0,6}止损/;

const QUESTIONS = [
  // 2026-11-30 校准：必须同句带主题词与量级，防止“单笔 5000 元 / 3 个月回测 / 合规团队 / 止损幅度 / 放行条件”误放行
  { key: 'cost', ask: '花多少钱', check: (_body, sents) => hasSentenceMatch(sents, COST_TOPIC, COST_NUM) },
  { key: 'time', ask: '多久做完', check: (_body, sents) => hasSentenceMatch(sents, TIME_TOPIC, TIME_NUM) },
  { key: 'team', ask: '谁来做', check: (_body, sents) => hasSentenceMatch(sents, TEAM_SPEC) },
  { key: 'risk', ask: '最大风险是什么', check: (body) => /风险/.test(body) },
  { key: 'stop', ask: '做不成时什么时候止损', check: (body) => STOP_PROJECT.test(body) }
];

/**
 * 决策者必问的问题哪些没有答案（只认正文里真的写到了，不认标题里提一句）。
 * @returns {Array<{ key: string, ask: string }>}
 */
export function decisionGaps(task, text) {
  if (!DECISION_DOCUMENT.test(String(task))) return [];
  const body = String(text).replace(/^#{1,6}\s.*$/gm, '');
  // 一两段的短文、提纲、草稿片段不要求写全预算排期（真正的方案正文至少一千五百字）
  if (body.replace(/\s/g, '').length < DECISION_MIN_CHARS) return [];
  const sents = sentencesOf(body);
  const gaps = QUESTIONS.filter((q) => !q.check(body, sents)).map(({ key, ask }) => ({ key, ask }));
  // 受监管行业必须明确讲资质/牌照/许可/持牌/备案，只喊宽泛的“监管”“合规”不算回答
  if (REGULATED.test(String(task)) && !/资质|牌照|许可|持牌|备案|批文/.test(body)) gaps.push({ key: 'license', ask: '要不要资质或许可（这个行业受监管）' });
  return gaps;
}

/** 文字墙检查：单段超过 180 字的正文段（排除标题、表格、引用、列表、代码块） */
export function longParagraphs(text, limit = 180) {
  const clean = String(text ?? '').replace(/```[\s\S]*?```/g, '');
  if (clean.replace(/\s/g, '').length < READABILITY_MIN_CHARS) return [];
  const hits = [];
  for (const block of clean.split(/\n{2,}/)) {
    const t = block.trim();
    if (!t || /^(?:#{1,6}\s|\||>|[-*+]\s|\d+[.、]\s)/.test(t)) continue;
    const len = t.replace(/\s/g, '').length;
    if (len >= limit) hits.push({ len, quote: t.replace(/\s+/g, ' ').slice(0, 48) });
  }
  return hits;
}

/** 表格泛滥检查：统计 Markdown 表格张数 */
export function tableCount(text) {
  const lines = String(text ?? '')
    .replace(/```[\s\S]*?```/g, '')
    .split('\n');
  let count = 0;
  let inTable = false;
  for (let i = 0; i < lines.length; i++) {
    const isRow = /^\s*\|.+\|\s*$/.test(lines[i]);
    if (isRow && !inTable && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
      count++;
      inTable = true;
    } else if (!isRow) {
      inTable = false;
    }
  }
  return count;
}

/** 工程黑话跑偏检查：面向决策层的建设方案正文（不含文末附录）堆砌字段/接口/事务等底层规格词 */
export function specJargonCount(task, text) {
  if (!PROPOSAL_FOCUS.test(String(task))) return 0;
  const full = String(text ?? '');
  if (full.replace(/\s/g, '').length < READABILITY_MIN_CHARS) return 0;
  // 附录里放字段、接口明细是合理做法，只查正文部分
  const appendixAt = full.search(/^#{1,3}\s*.*附录/m);
  const mainBody = appendixAt >= 0 ? full.slice(0, appendixAt) : full;
  return (mainBody.match(/字段|接口|同事务|状态码|表结构|主键|外键|入参|出参/g) ?? []).length;
}

/** 写给起草人：方案类文档要回答的问题、阅读习惯、默认篇幅、开头和附录（不规定章节顺序） */
export function decisionGuide(task, { words = 0, sections = false } = {}) {
  if (!DECISION_DOCUMENT.test(String(task))) return '';
  return [
    sections
      ? '这是给要审批的人看的方案：项目概述（相当于执行摘要）只由第一节负责，开头用 Markdown 引用块（> ...，250–350 字）依次写明建设什么、为什么建、解决哪些主要问题、建成后提升哪些能力，再写投资、工期和主要风险，其他节不重复写概述。'
      : '这是给要审批的人看的方案：开头先用 Markdown 引用块（> ...，250–350 字）写项目概述（相当于执行摘要）：建设什么、为什么建、解决哪些主要问题、建成后提升哪些能力，再写投资、工期和主要风险。',
    '正文按常规章节写（项目概述、项目背景、建设目标、建设原则与依据、建设内容、实施计划、投资估算、效益分析、风险分析与保障措施，可按题目增减），章节和小节标题用名称、不写成结论句，下面几个问题必须有明确答案：花多少钱（给出测算口径和估算区间，没有数据写清假设，不编数字）、多久做完（阶段和里程碑）、谁来做（人数与核心分工）、最大风险和应对、做不成时什么时候止损。',
    REGULATED.test(String(task)) ? '这个行业受监管：要不要资质或许可、走哪条持牌/合规路径，放在前面单独讲清楚，不放到最后一笔带过。' : '',
    words ? '' : '用户没指定篇幅：正文控制在一万到一万五千字；数据表结构、接口字段、规则参数这类工程细节放进文末附录，正文只讲结论和关键设计。',
    '写法要求：用方案、可研报告的正式书面语，像正式上报的文件，不像当面汇报；段落写完整（通常 100–250 字），一段围绕一个主题连贯展开，用“因为、所以、同时”把道理连起来，不切成碎句、不写口语和对仗金句；正文不写写作过程和评审场景（这一节讲、不是口号、评审时）；测算假设集中写在投资估算的测算依据里，其他章节不逐段写“初步判断、可能、待核定”；标题用常规章节名称；加粗全篇不超过 10 处；全篇表格控制在 10–15 张以内；术语第一次出现用一句话解释；平台、产品类方案要讲清谁用、谁付钱、怎么回本。'
  ]
    .filter(Boolean)
    .join('');
}

/** 默认篇幅：方案类没指定字数时按 1.2 万字起草（原来不设上限，分节各自写满，一份写到 4 万字） */
export const DEFAULT_DECISION_WORDS = 12000;

/**
 * 全部检查 → 审查意见（must_fix 的才会触发定点修订）
 * @returns {Array<{ severity: string, location: string, problem: string, fix: string }>}
 */
export function manuscriptIssues(task, text) {
  const issues = [];
  const talk = processTalk(text);
  if (talk.length)
    issues.push({
      severity: 'must_fix',
      location: talk
        .map((x) => x.quote)
        .join(' / ')
        .slice(0, 300),
      problem: `正文提到了写作或讨论过程（${[...new Set(talk.map((x) => x.phrase))].join('、')}），读者没参加过这些讨论`,
      fix: '把这些句子改成直接陈述事实或要求，去掉“此前讨论中”“上一稿”“评审意见”等说法；被否定的说法不要当反例反复引用'
    });
  const landing = landingHeadings(text);
  if (landing.length)
    issues.push({
      severity: 'must_fix',
      location: landing.join('、').slice(0, 300),
      problem: '标题里出现“落点”：这是写法要求，不是给读者看的标题',
      fix: '删掉这个小标题，把内容并入本节结尾的结论句，或换成说明内容的标题'
    });
  const refs = danglingRefs(text);
  if (refs.length)
    issues.push({
      severity: 'must_fix',
      location: refs
        .map((x) => x.quote)
        .join(' / ')
        .slice(0, 300),
      problem: `引用了不存在的章节：${refs.map((x) => x.ref).join('、')}`,
      fix: '改成引用真实存在的章节；要引用的内容没写的，在本处直接写清楚，不留悬空引用'
    });
  const dup = repeats(text);
  if (dup.length)
    issues.push({
      severity: 'must_fix',
      location: dup
        .map((x) => `“${x.phrase}”×${x.times}`)
        .join('；')
        .slice(0, 300),
      problem: '同一句话或同一个例子在全文反复出现',
      fix: '只在最相关的一处展开，其他地方删掉或用一句话带过'
    });
  const gaps = decisionGaps(task, text);
  if (gaps.length)
    issues.push({
      severity: 'must_fix',
      location: '全文',
      problem: `方案没回答决策者必问的问题：${gaps.map((g) => g.ask).join('、')}`,
      fix: '在合适的章节补上（钱给测算口径和估算区间，没有数据写清假设，不编数字；时间给阶段和里程碑；团队给人数与核心分工；止损给可检验的项目级条件；受监管行业写清资质/持牌路径）'
    });
  // 文字墙：2026-11-30 用户反馈“一句话都说不完整，全是断句短句”——原来 180 字就算文字墙、8 段就必须返工，
  // 模型为了躲检查把道理切成碎句。现在 400 字以上才算、只做提醒，不强制返工
  const walls = longParagraphs(text, 400);
  if (walls.length >= 5)
    issues.push({
      severity: 'warning',
      location: walls
        .slice(0, 4)
        .map((w) => `${w.quote}…(${w.len}字)`)
        .join(' / ')
        .slice(0, 300),
      problem: `正文有 ${walls.length} 段超过 400 字的长段落`,
      fix: '按意思拆成两三段，每段仍要讲完一个完整的意思，不要切成碎句'
    });
  const tables = tableCount(text);
  if (tables > 22)
    issues.push({
      severity: 'must_fix',
      location: '全文',
      problem: `全篇塞了 ${tables} 张表格，阅读节奏被频繁打断`,
      fix: '把非必要的表格合并或改成 3–4 行简短列表，全篇表格控制在 15 张以内'
    });
  const jargon = specJargonCount(task, text);
  if (jargon >= 25)
    issues.push({
      severity: 'must_fix',
      location: '正文（非附录）',
      problem: `决策类建设方案正文里高频出现字段/接口/事务等工程规格词（${jargon} 处），读起来像开发规格书`,
      fix: '正文只保留业务判断与关键架构取舍，把字段清单、接口定义、状态码和规则参数移到文末附录'
    });
  const tele = telegraphStyle(text);
  if (tele)
    issues.push({
      severity: 'must_fix',
      location: tele.location,
      problem: tele.problem,
      fix: '改成完整的段落：每段讲清是什么、为什么、怎么做，句子有主语，用“因为、所以、但是”把道理连起来；加粗全篇不超过 10 处，只留给需要拍板的数字和结论；少用“不是……而是……”对仗句'
    });
  const premise = inventedPremise(task, text);
  if (premise.length)
    issues.push({
      severity: 'must_fix',
      location: premise.join('、'),
      problem: `正文假定存在“${premise.join('、')}”，但用户的要求里没有提到`,
      fix: '按用户的原始要求写；不知道有没有现成系统时，按新建来写，或者在假设里写明“如已有系统，可改为对接”'
    });
  const defensive = defensiveHeadings(text);
  if (defensive.length)
    issues.push({
      severity: 'must_fix',
      location: defensive.join('、').slice(0, 300),
      problem: '标题在推脱（“不给数字”“给口径不给”“待填”），和正文给出的测算自相矛盾',
      fix: '标题直接说明这节给出了什么，如“投入估算：首年约 150–240 万元”'
    });
  const sentences = sentenceHeadings(task, text);
  if (sentences.length >= 3)
    issues.push({
      severity: 'must_fix',
      location: sentences.slice(0, 5).join('；').slice(0, 300),
      problem: `有 ${sentences.length} 个标题写成了句子，目录读起来像一串结论`,
      fix: '标题改成常规名称（如“二、项目背景”“5.1 总体架构”），把结论挪到这一节正文的第一句'
    });
  const coined = coinedTerms(text);
  if (coined.length)
    issues.push({
      severity: 'must_fix',
      location: coined.map((c) => `“${c.term}”×${c.times}`).join('；'),
      problem: '自造的名词反复出现，不懂技术的读者看不懂',
      fix: '第一次出现时用一句话解释；正文多数地方换成大白话说法，不要通篇用自造词'
    });
  const tone = formalTone(task, text);
  if (tone.colloquial.length >= 4)
    issues.push({
      severity: 'must_fix',
      location: tone.colloquial.slice(0, 8).join('、'),
      problem: `正文口语化（${tone.colloquial.length} 处），读起来像当面汇报，不像正式方案`,
      fix: '改成方案的规范书面语，如“改一处就行”改为“只需调整适配层配置”，“没人盯”改为“缺少专人跟踪”，“说得清”改为“有据可查”'
    });
  if (tone.meta.length >= 2)
    issues.push({
      severity: 'must_fix',
      location: tone.meta.slice(0, 6).join('、'),
      problem: '正文在说自己怎么写、给谁评审（“这一节讲”“不是口号”“评审时”），不是方案内容',
      fix: '删掉这些话，直接写方案内容'
    });
  if (tone.hedges > 10)
    issues.push({
      severity: 'must_fix',
      location: `“初步判断/可能/待核定/假设”等 ${tone.hedges} 处`,
      problem: '正文逐段写免责的话，整份方案读起来没有底气',
      fix: '测算依据和假设集中写在投资估算的测算依据里，其他章节按方案口吻正面写'
    });
  const twice = DECISION_DOCUMENT.test(String(task)) ? duplicateSentences(text) : [];
  if (twice.length)
    issues.push({
      severity: 'must_fix',
      location: twice.slice(0, 3).join(' / ').slice(0, 300),
      problem: '同一句话在正文里原样出现了两次',
      fix: '删掉重复的一处'
    });
  return issues;
}

const COLLOQUIAL =
  /就行|就好|卡住|没人盯|靠人盯|说得清|说不清|拿得出|省力得多|基本功|全看|认不认真|翻箱倒柜|扯皮|空中楼阁|垃圾进垃圾出|随手|拼数|干活|一句话[：:]|说白了|讲白了|大白话|不用愁|兜底/g;
const META_TALK =
  /这一节(?:讲|把|先|说)|本节(?:讲|说)|下面(?:讲|说)|不是口号|代价(?:也)?要说(?:清楚|明白)|评审时|评审(?:专家)?不必|反过来说|先说结论|说清楚(?:这|几)/g;
const HEDGES = /初步判断|以下为(?:立项)?假设|可能存在|可能不一致|可能对不上|待核定|待确认|假设值|初始假设/g;

/** 方案的语体：口语、元话语、逐段免责（2026-12-01 用户：写的什么味，每段都像断句一样）；投资估算章节里的“假设、待核定”不算 */
export function formalTone(task, text) {
  if (!DECISION_DOCUMENT.test(String(task))) return { colloquial: [], meta: [], hedges: 0 };
  const body = String(text).replace(/^#{1,6}\s*.*?(?:投资估算|测算依据|附录)[\s\S]*?(?=^#{1,2}\s|$(?![\s\S]))/gm, '');
  const all = (re) => [...String(text).matchAll(re)].map((m) => m[0]);
  return { colloquial: all(COLLOQUIAL), meta: all(META_TALK), hedges: (body.match(HEDGES) || []).length };
}

/** 同一句话（20 字以上）原样出现两次：分节并行起草时常见 */
export function duplicateSentences(text) {
  const seen = new Set();
  const out = new Set();
  for (const line of String(text).split('\n')) {
    if (/^\s*(?:#|\|)/.test(line)) continue;
    for (const raw of line.split(/(?<=[。！？])/)) {
      const sentence = raw.replace(/^[>\s\-*]+/, '').trim();
      if (Array.from(sentence).length < 20 || !/[。！？]$/.test(sentence)) continue; // 只比完整句子，目录行、表格线不算
      if (seen.has(sentence)) out.add(sentence);
      seen.add(sentence);
    }
  }
  return [...out];
}

/** 电报体、口号腔：满篇加粗金句、“不是……而是……”对仗（2026-11-30 用户：一句话都说不完整，全是断句短句） */
export function telegraphStyle(text) {
  const body = String(text)
    .replace(/^#{1,6}\s.*$/gm, '')
    .replace(/^\s*\|.*$/gm, '');
  const chars = body.replace(/\s/g, '').length;
  if (chars < DECISION_MIN_CHARS) return null;
  const bold = (body.match(/\*\*[^*\n]+\*\*/g) ?? []).length;
  const contrast = (body.match(/不是[^，。；\n]{1,16}[，,]\s*(?:而)?是|不靠[^，。；\n]{1,16}[，,]\s*靠|这是两回事/g) ?? []).length;
  const perK = (n) => (n / chars) * 1000;
  // 按密度算：另一份写得好的方案每千字加粗 1.3 处、对仗 8 处，未央那份每千字 7.2 处、对仗 19 处
  if (perK(bold) <= 3 && contrast < 12) return null;
  return {
    location: `加粗 ${bold} 处（每千字 ${perK(bold).toFixed(1)} 处）、对仗句 ${contrast} 处`,
    problem: '满篇加粗金句和“不是……而是……”对仗句，读起来像一串口号，道理没讲完整'
  };
}

/** 用户没提过的前提：“原平台 / 现有系统 / 现有原型” */
export function inventedPremise(task, text) {
  const words = [...new Set(String(text).match(/原平台|原系统|原有平台|原有系统|现有平台|现有系统|现有原型|旧平台|老系统/g) ?? [])];
  if (/现有|已有|原有|改造|升级|对接|旧/.test(String(task))) return [];
  return words;
}

/** 方案类标题写成了句子（带逗号或句号、或者很长）：用户要按常规章节写（2026-11-30：别拿结论做目录） */
export function sentenceHeadings(task, text) {
  if (!DECISION_DOCUMENT.test(String(task))) return [];
  return [...String(text).matchAll(/^#{2,4}\s+(.*)$/gm)]
    .map((m) => m[1].replace(/^[\d.、一二三四五六七八九十（）()]+\s*/, '').trim())
    .filter((h) => !/^附录/.test(h) && (/[，,。；;！？]/.test(h) || Array.from(h).length > 20));
}

/** 推脱的标题 */
export function defensiveHeadings(text) {
  return [...String(text).matchAll(/^#{1,6}\s+(.*)$/gm)].map((m) => m[1]).filter((h) => /不给数字|给口径不给|不给一个|假装精确|待填/.test(h));
}

/** 带引号定义过、之后又反复出现的自造词（“研判单”出现 60 次） */
export function coinedTerms(text, min = 20) {
  const body = String(text);
  const seen = new Set();
  const out = [];
  for (const m of body.matchAll(/[“"]([\u4e00-\u9fff]{2,5})[”"]/g)) {
    const term = m[1];
    if (seen.has(term)) continue;
    seen.add(term);
    const times = body.split(term).length - 1;
    if (times >= min) out.push({ term, times });
  }
  return out.sort((a, b) => b.times - a.times).slice(0, 5);
}

const CHAPTER_NUM = [
  '一',
  '二',
  '三',
  '四',
  '五',
  '六',
  '七',
  '八',
  '九',
  '十',
  '十一',
  '十二',
  '十三',
  '十四',
  '十五',
  '十六',
  '十七',
  '十八',
  '十九',
  '二十'
];
const OLD_NUMBER =
  /^(?:第[一二三四五六七八九十]+[章节部分][\s、.：:]*|[一二三四五六七八九十]+[、.．]\s*|（[一二三四五六七八九十]+）\s*|\d+(?:\.\d+)*[.、．]?\s+|\d+(?:\.\d+)+\s*)/;

/**
 * 方案章节统一编号：章“一、二、”，节“1.1、1.2”，三级“1.1.1”（2026-12-01 用户那份：章没有编号、投资估算下面是 4.1、风险是 5.1，
 * 因为各块分头并行起草、各编各的）。文档标题（#）和附录不编号；没有“##”章节时原样返回。
 */
export function numberHeadings(markdown) {
  const lines = String(markdown).split('\n');
  if (!lines.some((line) => /^##\s/.test(line))) return String(markdown);
  let fence = false;
  let chapter = 0;
  let section = 0;
  let sub = 0;
  let appendix = false;
  return lines
    .map((line) => {
      if (/^\s*```/.test(line)) fence = !fence;
      const m = !fence && /^(#{2,4})\s+(.*)$/.exec(line);
      if (!m) return line;
      const level = m[1].length;
      const title = m[2].trim().replace(OLD_NUMBER, '').trim();
      if (level === 2) {
        appendix = /^附录|^附件/.test(title);
        if (appendix) return line;
        chapter++;
        section = 0;
        sub = 0;
        return `## ${CHAPTER_NUM[chapter - 1] || chapter}、${title}`;
      }
      if (appendix || !chapter) return line;
      if (level === 3) {
        section++;
        sub = 0;
        return `### ${chapter}.${section} ${title}`;
      }
      sub++;
      return `#### ${chapter}.${section}.${sub} ${title}`;
    })
    .join('\n');
}

/** 没填的占位：XXX、〔待补充〕、TODO */
export function placeholders(text) {
  return [...new Set(String(text).match(/X{3,}|x{3,}|〔待补充〕|【待补充】|\[待补充\]|TODO/g) || [])];
}

const NUM = /(-?\d+(?:\.\d+)?)(?:\s*[–—~～-]\s*(\d+(?:\.\d+)?))?/;
const cellRange = (cell) => {
  const m = NUM.exec(String(cell).replace(/,/g, ''));
  return m ? [Number(m[1]), Number(m[2] ?? m[1])] : null;
};

/** 表格里“合计/总计”行和上面各行加起来对不上（区间按下限、上限分别加） */
export function tableTotals(text) {
  const out = [];
  for (const block of String(text).split(/\n(?!\|)/)) {
    const rows = block
      .split('\n')
      .filter((line) => /^\s*\|/.test(line) && !/^\s*\|?\s*:?-{3,}/.test(line))
      .map((line) =>
        line
          .replace(/^\s*\||\|\s*$/g, '')
          .split('|')
          .map((cell) => cell.trim())
      );
    const totalAt = rows.findIndex((row, index) => index > 0 && /^(?:\*\*)?(?:合计|总计)/.test(row[0] || ''));
    if (totalAt < 2) continue;
    const items = rows.slice(1, totalAt);
    for (let col = 1; col < rows[totalAt].length; col++) {
      if ([rows[totalAt][col], ...items.map((row) => row[col] ?? '')].some((cell) => /^=/.test(String(cell).trim()))) continue; // Excel 公式不算
      const total = cellRange(rows[totalAt][col]);
      const parts = items.map((row) => cellRange(row[col] ?? ''));
      if (!total || parts.some((part) => !part)) continue;
      const low = parts.reduce((sum, part) => sum + part[0], 0);
      const high = parts.reduce((sum, part) => sum + part[1], 0);
      const off = (a, b) => Math.abs(a - b) > Math.max(1, Math.abs(b) * 0.01);
      if (off(low, total[0]) || off(high, total[1]))
        out.push({
          header: rows[0][col] || `第 ${col + 1} 列`,
          total: rows[totalAt][col],
          sum: low === high ? `${+low.toFixed(2)}` : `${+low.toFixed(2)}–${+high.toFixed(2)}`
        });
    }
  }
  return out;
}

/**
 * 只查明显的错（2026-12-01 用户：条条框框非得限制他？该怎么写交给大模型）：引用不存在的章节、没填的占位、
 * 合计对不上、同一句话写了两遍。语气、段落长短、加粗、标题怎么起一律不查，不因为这些逼模型返工。
 */
export function obviousErrors(task, text) {
  const issues = [];
  const refs = danglingRefs(text);
  if (refs.length)
    issues.push({
      severity: 'must_fix',
      location: refs.map((x) => x.ref).join('、'),
      problem: `引用了不存在的章节：${refs.map((x) => x.ref).join('、')}`,
      fix: '改成实际存在的章节号，或删掉这处引用'
    });
  const holes = placeholders(text);
  if (holes.length)
    issues.push({
      severity: 'must_fix',
      location: holes.join('、'),
      problem: `正文里留着没填的占位：${holes.join('、')}`,
      fix: '填上实际内容，或改写成不需要占位的说法'
    });
  for (const t of tableTotals(text))
    issues.push({
      severity: 'must_fix',
      location: `${t.header}：合计 ${t.total}`,
      problem: `表格“${t.header}”一列各项加起来是 ${t.sum}，合计行写的是 ${t.total}`,
      fix: '把合计改成各项之和，或调整分项'
    });
  const twice = duplicateSentences(text);
  if (twice.length)
    issues.push({
      severity: 'must_fix',
      location: twice.slice(0, 3).join(' / ').slice(0, 300),
      problem: '同一句话在正文里原样出现了两次',
      fix: '删掉重复的一处'
    });
  return issues;
}
