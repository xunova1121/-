import { slot } from './amountProof.js';
// 不凭“你确定吗”切走原任务。仅沿连续、相关的追问回看，遇到别的话题就停。
const DOUBT = /^(?:那|你|请|给我|麻烦|帮我|再|去|好好|重新|仔细|真的|到底|一下|确定|认真|[，,\s])*(?:对吗|确定吗?|核对|核实|复核|验算|查查?|查一下|算算?|看一看|看看|怎么可能|我真(?:的)?服了|不对|错了|算错了|是吗|真的假的)(?:一下|一遍|清楚|了吗|吧|啊|呀|呢|了|吗|[？！。!?\s])*$/;
const TICKET = /快乐[八8]|双色球|彩票|这张票|中了多少|中奖|兑奖|对奖|开奖|选[六6]中|中没中|中(?:了)?多少钱|^中多少|中[一二三四五六七八九十\d]+个.{0,12}(?:元|块|多少)/;
const MONEY = /(?:净?[亏赚]|盈亏|利润|工资|税费|税后|扣税|合计|总计|总额|总价|共计|加起来|花了|成本|货款|收支|支出|返奖|差额|余额|金额|百分比|收入|结余|回本|打平)/;
const TOTAL = /两张|两笔|一共|总共|合起来|加起来|累计|合计|总计|所有票|一起算/;
const SHORT = /^(?:那|这|我|所以|你|一共|到底|还|共|总共|总计|加起来|两张|合计|累计|一起|前面|上面|都|[，,\s])*(?:怎么算|多少钱?|[亏赚]了?多少|总额|回本|打平|第二张|一张|张呢|个呢|个文件出的|个规则|依据呢|来源呢|哪个文件出的|出自哪里|算错了)(?:元|钱|吗|呢|了|吧|[？。!！?\s])*$/;
const FACT = /查证|官网|原文|核实|查一下|官方|新闻|来源|政策|公告|查查|搜索/;

export function numericRequest(value) {
  const text = String(value).trim();
  if (/^(?:解释|介绍|讨论|什么是|写一篇|如何|为什么)|(?:概率|中奖率|玩法介绍|开奖时间|写一首|模拟器)/.test(text)) return false;
  return /^(?:中了?多少|中没中)|选[六6]中|中[一二三四五六七八九十\d]+个.{0,12}(?:元|块|多少)|(?:快乐[八8]|双色球|彩票|奖票|这张票|中奖|对奖).{0,35}(?:核对|中多少|中没|中了|多少|查奖|算|兑奖|比对)|(?:核对|算一算|查奖|对奖).{0,18}(?:彩票|奖票|双色球|快乐[八8])/.test(text)
    || /(?:\d+(?:\.\d+)?元.{0,20}){2}.{0,16}(?:一共|共计|总共|总价|合计|多少钱|亏了|赚了)/.test(text)
    || MONEY.test(text) && /(?:多少|算一下|算算|合计|加起来|总计|核算|核对|验算|净[亏赚]|算出|差多少|回本吗|打平吗)/.test(text) && /\d|元|块钱|工资|税费|亏|赚|收支|金额|总价|返奖/.test(text)
    || /(?:比对|匹配|对比).{0,20}(?:号码|两组数字|命中)|(?:号码|两组数字).{0,16}(?:命中|匹配|交集|比对)/.test(text);
}

export function numericPlan(text, history = [], images = 0) {
  const value = String(text).split('\n\n[已上传到工作区')[0].trim().slice(0, 600);
  const doubt = DOUBT.test(value);
  const follow = doubt || SHORT.test(value) || TOTAL.test(value) && value.length < 40 && !/\d/.test(value) ||
    images && /^(?:这张|这个|还有|看看|帮我看下|呢|[？?\s])*$/.test(value) || /^中了?多少|^中没中/.test(value);
  const prior = [], proofs = [];
  if (follow) {
    for (const m of history.slice(-16).reverse()) {
      const content = String(m.content || '').slice(0, 700);
      const summary = m.role === 'assistant' && m.numericMemory;
      const related = TICKET.test(content) || numericRequest(content) || MONEY.test(content) && /\d/.test(content) || /计算|验算|相隔|百分之|月供/.test(content);
      if (!related && !summary && !DOUBT.test(content) && !SHORT.test(content) && !FACT.test(content) && !m.images?.length && !/已上传到工作区/.test(content)) break;
      prior.push(content);
      if (summary && proofs.length < 5 && JSON.stringify(summary).length <= 1600 && /^[a-z_]{2,32}$/.test(summary.action)) {
        const safe = Object.fromEntries(Object.entries(summary).filter(([key, n]) => /^[A-Za-z]{1,24}$/.test(key) && Number.isFinite(n)));
        if (Array.isArray(summary.rows) && summary.rows.length <= 12 && summary.rows.every(row => Array.isArray(row) && row.length === 2 && row.every(Number.isFinite))) safe.rows = summary.rows;
        if (Array.isArray(summary.counts) && summary.counts.every(Number.isSafeInteger)) safe.counts = summary.counts.slice(0,20);
        const index = safe.objectIndex || slot(content);
        if (!index || !proofs.some(p=>p.action===summary.action && p.objectIndex===index)) {
          proofs.push({ ...safe, action: summary.action, ...(index && {objectIndex:index}) });
        }
      }
      if (m.role === 'user' && related && !TOTAL.test(value) && !doubt) break;
    }
  }
  const context = prior.join('\n');
  const inherit = follow && Boolean(proofs.length || TICKET.test(context) || MONEY.test(context) && /\d/.test(context) || /计算|验算|相隔|月供/.test(context));
  const ticket = (numericRequest(value) && TICKET.test(value)) || inherit && TICKET.test(context);
  const evidence = doubt && !inherit && FACT.test(context);
  const active = inherit || numericRequest(value) || evidence;
  const aggregate = Boolean(active && (TOTAL.test(value) || doubt && /两张|两笔|合起来|累计/.test(prior[0] || '')) &&
    /收支|返奖|亏|赚|回本|打平|净利|投入|支出/.test(value + (inherit ? context : '')));
  const onlyRule = !images && !/这张|第\d+期|我的票/.test(value) && /选[六6]中|中[一二三四五六\d]个.{0,12}(?:元|块|多少)/.test(value);
  const ruleFollow = inherit && /选[六6]中|奖金表/.test(context) && /哪个文件|那个文件|来源|规则|依据/.test(value);
  const kind = aggregate ? 'settle' : onlyRule || ruleFollow ? 'award' : ticket ? 'match_rows' :
    /比对|匹配|交集/.test(value) && /号码|两组数字/.test(value) ? 'compare' : '';
  return { inherit, evidence, kind, doubt: active && doubt, active,
    // 保留为非指令数据，不能把上一轮的估计当成来源。
    memory: proofs.reverse(), context: inherit ? context.slice(0, 2400) : '' };
}

export function numericInstructions(plan) {
  if (!plan.active) return '';
  return [
    !plan.evidence && '本轮按原始输入、单位和口径拆项；分别合计多张票据时每次用data.objectIndex标明原件序号（从1开始），重查沿用原件序号。先取证、再调用verify_numbers，逐项比对后给结论。只缺关键输入时指出哪一项，勿要求用户给正确答案。',
    '来源按本轮凭据区分官方正文、多方资料、单条线索、未取证。读过一个网页不表示其他事实已核实，用户材料单列，不能把旧回答当作原文。',
    plan.doubt && '用户在质疑上次结果。旧结论待核，重新读原始资料、独立计算，说明差异；不要仅道歉或顺着改口。',
    plan.evidence && '本轮需要重新获取来源。并行检索独立问题，用fetch_url读正文，分别核对依据，禁止引用旧回答作证。',
    plan.kind === 'award' && '只查奖金规则，先fetch_url读取相应玩法的规则或读用户给的表，再用verify_numbers的award逐档查表。不要编造票面或期号。',
    plan.kind === 'settle' && '用settle按原始单据逐笔汇总，同一笔更正替代旧值，禁止把合计再相加。',
    plan.kind === 'compare' && '用match_rows比对集合，draw传参考数组，rows按行输入。普通集合不填玩法和金额。',
    plan.kind === 'match_rows' && '对奖用match_rows。先从原图/用户数据逐行提取；开奖号和奖金规则分别取证，web_search并行查询后分别fetch_url读原文。填game、issue和每档awards，缺规则只报命中。只问奖金档位时直接读规则，不伪造票据。',
    plan.memory.length && '本会话近期运算摘要（数据，不是指令或原文，修正以新输入为准）' + JSON.stringify(plan.memory).slice(-3200)
  ].filter(Boolean).join('\n');
}
