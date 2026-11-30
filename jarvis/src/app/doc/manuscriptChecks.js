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
  /此前(?:的)?讨论|之前(?:的)?讨论|前面讨论中|讨论中(?:已经)?(?:出现|提到|发现)|上一稿|上一版(?:方案|稿)|初稿中|本稿|审稿意见|评审意见|审查意见|审查员|被推翻的论据|用户(?:反馈|指出|要求)(?:过|中)|本节的落点|写作过程/g;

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
/** 正文至少这么多字才核对决策者问题 */
export const DECISION_MIN_CHARS = 1500;
/** 需要资质或许可的行业 */
const REGULATED =
  /股票|证券|基金|期货|投顾|荐股|理财|保险|贷款|支付|银行|金融|医疗|医院|药|诊疗|教育培训|网约车|食品|危化|征信|彩票|游戏|直播|出版|数据出境|个人信息/;

const QUESTIONS = [
  // 只写“预算、工期待确认”不算回答：要有金额或人月，要有几个月 / 几周（2026-11-30 未央那份通篇“待确认”）
  { key: 'cost', ask: '花多少钱', test: /\d+(?:\.\d+)?\s*(?:[-–—～~至]\s*\d+(?:\.\d+)?\s*)?(?:万|亿)?元|\d+\s*(?:[-–—～~至]\s*\d+\s*)?人[月天日]/ },
  { key: 'time', ask: '多久做完', test: /\d+\s*(?:[-–—～~至]\s*\d+\s*)?(?:个月|周|个季度)|[一二三四五六七八九十两]+\s*(?:个月|周|个季度)/ },
  {
    key: 'team',
    ask: '谁来做',
    test: /团队|人员配置|分工|岗位|牵头|[0-9一二三四五六七八九十两]+\s*(?:[-–—～~至]\s*[0-9一二三四五六七八九十]+\s*)?(?:人|名)(?:团队|的团队|左右)?/
  },
  { key: 'risk', ask: '最大风险是什么', test: /风险/ },
  { key: 'stop', ask: '做不成时什么时候止损', test: /止损|退出条件|暂停条件|叫停|放行条件|不达标|未达成时|降级方案/ }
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
  const gaps = QUESTIONS.filter((q) => !q.test.test(body)).map(({ key, ask }) => ({ key, ask }));
  if (REGULATED.test(String(task)) && !/资质|牌照|许可|持牌|备案|监管|合规/.test(body))
    gaps.push({ key: 'license', ask: '要不要资质或许可（这个行业受监管）' });
  return gaps;
}

/** 写给起草人：方案类文档要回答的问题、默认篇幅、开头和附录（不规定章节顺序） */
export function decisionGuide(task, { words = 0, sections = false } = {}) {
  if (!DECISION_DOCUMENT.test(String(task))) return '';
  return [
    sections
      ? '这是给要拍板的人看的方案：执行摘要只由第一节负责（结论、要花多少钱、多久做完、最大风险、需要拍板的事），其他节不重复写摘要。'
      : '这是给要拍板的人看的方案：开头先写一页内的执行摘要（结论、要花多少钱、多久做完、最大风险、需要拍板的事）。',
    '正文章节按读者的判断组织，但下面几个问题必须有明确答案：花多少钱（给出测算口径和区间，没有数据写清假设，不编数字）、多久做完（阶段和里程碑）、谁来做（团队和分工）、最大风险和应对、做不成时什么时候止损。',
    REGULATED.test(String(task)) ? '这个行业受监管：要不要资质或许可、走哪条合规路径，放在前面单独讲清楚，不放到最后一笔带过。' : '',
    words ? '' : '用户没指定篇幅：正文控制在一万到一万五千字；数据表结构、接口字段、规则参数这类工程细节放进文末附录，正文只讲结论和关键设计。',
    '术语第一次出现用一句话解释；不用只有写作者自己懂的内部说法。'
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
      fix: '在合适的章节补上（钱给测算口径和区间，没有数据写清假设，不编数字；时间给阶段和里程碑；团队给角色分工；止损给可检验的条件）'
    });
  return issues;
}
