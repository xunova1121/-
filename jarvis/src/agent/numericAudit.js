import { matchesWorkbook } from './workbookProof.js';
import { sourceAmounts, explicitRows, checkTotals, slot, unsupportedClaim } from './amountProof.js';
import { verifyNumbers } from './verifyNumbers.js';
import { pageReadSources } from './pageReadReceipt.js';
import { renderAmounts } from './checkedAmounts.js';
import { numericPlan, numericInstructions } from './numericIntent.js';

const originalClaim = /(?:已经?|刚才|刚刚|我|重新|这次).{0,14}(?:打开|读过|阅读|核对|核实|看过|查过).{0,8}(?:官方|官网|原文)|(?:官方原文|官网原文|官网).{0,6}(?:打开|查过|核实过|核对过)|(?:根据|依据|来自|已查阅).{0,5}(?:官方原文|官网原文)/;
const denied = /未能|不能|没有|未读|未打开|无法|没能|没打开|没读|尚未|未成功/;
const official = host => /(^|\.)(?:gov\.cn|gov)$/.test(host);
// 仅表示本轮取得的材料等级；B 还需正文对同一数字形成交叉印证，域名数量本身不能证明可信。
function evidenceGrade(pages, searched, text) {
  if (pages.some(p => official(p.host))) return 'A';
  if (pages.length < 2) return searched || pages.length ? 'C' : 'D';
  for (const n of digits(text).slice(0, 12)) {
    const outlets = new Set(pages.filter(p => /(^|\.)(?:news\.cn|people\.com\.cn|cctv\.com|chinanews\.com\.cn|xinhuanet\.com)$/.test(p.host)
      && digits(p.body).includes(n)).map(p => p.host.replace(/^(?:www\.|[a-z]+\.)?(news\.cn|people\.com\.cn|cctv\.com|chinanews\.com\.cn|xinhuanet\.com)$/, '$1').replace('xinhuanet.com', 'news.cn')));
    if (outlets.size >= 2 && !(Number.isInteger(n) && n>=1900 && n<=2100 && String(text).includes(String(n)+'年'))) return 'B';
  }
  return searched || pages.length ? 'C' : 'D';
}
const digits = text => (String(text).match(/\d+(?:\.\d+)?/g) || []).map(Number);
const money = /(?:金额|合计|总计|总额|总价|亏|赚|工资|税费|支出|收入|货款|盈利|利润|盈亏|成本|返奖|百分比|增长率|总重|平均数|中位数)/;
const trimText = text => String(text).replace(/[*_]|(?<=\d)[,，](?=\d{3}(?:\D|$))/g, '');
const FIELD = [
  ['total', /(?:合计|总计|共计|总额|总价|总金额|加起来)(?:金额|为|是|共|约|等于|[:：=\s])*([+-]?\d+(?:\.\d+)?)/g],
  ['amount', /货款(?:为|是|共|约|[:：=\s])*([+-]?\d+(?:\.\d+)?)/g],
  ['net', /净重(?:为|是|共|约|[:：=\s])*([+-]?\d+(?:\.\d+)?)/g],
  ['average', /平均(?:数|值)?(?:为|是|约|[:：=\s])*([+-]?\d+(?:\.\d+)?)/g],
  ['median', /中位数(?:为|是|约|[:：=\s])*([+-]?\d+(?:\.\d+)?)/g],
  ['percent', /(?:占比|百分比|变化率|增长率)(?:为|是|约|[:：=\s])*([+-]?\d+(?:\.\d+)?)\s*%/g]
];
// 输入明确给出成交数量、买卖单价和总手续费时可独立验算，不以修正措辞当回执。
function tradeAmount(request) {
  const m = request.match(/买入\s*(\d+)股[，,\s]*每股\s*(\d+(?:\.\d+)?)元[;；，,\s]*卖出每股\s*(\d+(?:\.\d+)?)元[，,\s]*手续费合计\s*(\d+(?:\.\d+)?)元/);
  if (!m || !/净盈|盈亏|净赚|净亏/.test(request)) return null;
  const [, qty, buy, sell, fees] = m.map(Number);
  if (![buy, sell, fees].every(v => Number.isSafeInteger(Math.round(v * 100)) && Math.abs(v * 100 - Math.round(v * 100)) < 1e-6)) return null;
  const value = qty * (Math.round(sell * 100) - Math.round(buy * 100)) - Math.round(fees * 100);
  return Number.isSafeInteger(value) ? value / 100 : null;
}
function weighingAmount(request) {
  const parts = request.match(/每箱毛重\s*(\d+(?:\.\d+)?)公斤[，,\s]*(?:筐重|皮重)\s*(\d+(?:\.\d+)?)公斤[，,\s]*共\s*(\d+)箱[，,\s]*单价\s*(\d+(?:\.\d+)?)元\/公斤/);
  if (!parts || /折扣|手续费|折让|另加|税率/.test(request)) return null;
  const [, gross, tare, count, unitPrice] = parts.map(Number);
  try { return verifyNumbers('weighing', { gross, tare, count, unitPrice }); }
  catch { return null; }
}

function mismatch(result, text) {
  const answer = trimText(text);
  for (const [key, rule] of FIELD) {
    if (!Number.isFinite(result[key])) continue;
    if ([...answer.matchAll(rule)].some(m => Math.abs(Number(m[1]) - result[key]) > 0.005)) return true;
  }
  if (result.time && result.date) {
    const clocks = [...answer.matchAll(/\b(\d{1,2})[:：](\d{2})\b/g)];
    const clock = clocks.at(-1);
    if (clock && clock[1].padStart(2, '0') + ':' + clock[2] !== result.time.slice(0,5)) return true;
  }
  if (Number.isFinite(result.days)) {
    for (const [,n] of answer.matchAll(/(?:相差|相隔|还有|日差|间隔)\s*([+-]?\d+(?:\.\d+)?)\s*天/g)) {
      if (![result.days, result.calendarDays].includes(Number(n))) return true;
    }
  }
  if (Number.isFinite(result.pnlAmount)) {
    const net = result.pnlAmount;
    if (net && /打平|持平|不赚不赔|不赔不赚/.test(answer)) return true;
    for (const [, label, n] of answer.matchAll(/(净亏|亏损|净赚|净盈利|盈利|盈亏)(?:了|为|是|约|[:：=\s])*([+-]?\d+(?:\.\d+)?)/g)) {
      if (Number(n) * (label.includes('亏') && label !== '盈亏' ? -1 : 1) !== net) return true;
    }
  }
  if (/^\s*[+-]?\d+(?:\.\d+)?\s*(?:元|%|天|公斤|千克)?[。!！]?\s*$/.test(answer)) {
    const n = parseFloat(answer);
    const values = ['total', 'amount', 'net', 'percent', 'average', 'median', 'pnlAmount', 'days', 'result'].map(key => result[key]).filter(Number.isFinite);
    if (values.length && !values.includes(n)) return true;
  }
  return false;
}

// 原始数据只在本轮短暂使用；跨轮只传数字摘要，不传网页正文、图片或模型分析。
function snapshot(action, result, data, objectIndex) {
  const numbers = Object.fromEntries(Object.entries(result).filter(([, n]) => Number.isFinite(n)).slice(0, 12));
  if (!Object.keys(numbers).length) return;
  return { action, ...numbers, ...(objectIndex && {objectIndex}), ...(result.matches && { issue: Number(data.issue) || undefined, counts: result.matches.slice(0, 20).map(m => m.count) }),
    ...(result.items && result.items.length <= 12 && { rows: result.items.map(m => [m.cost, m.income]) }) };
}

function rowMismatch(result, text) {
  if (!Number.isFinite(result.total)) return false;
  for (const line of text.split('\n')) {
    if (!/^\s*\|/.test(line) || !/合计|总计/.test(line)) continue;
    const amount = trimText(line).split('|').map(v => v.trim()).filter(Boolean).at(-1);
    if (/^[+-]?\d+(?:\.\d+)?元?$/.test(amount) && parseFloat(amount) !== result.total) return true;
  }
  return false;
}

function ledgerMismatch(plan, request, result) {
  if (/两张|两笔/.test(request) && result.items.length !== 2) return true;
  const explicit=explicitRows(request);
  if (explicit.length && JSON.stringify(explicit)!==JSON.stringify(result.items.map(r=>[r.cost,r.income]))) return true;
  if (!plan.inherit || /更正|改成|实际是|改为/.test(request)) return false;
  const earlier = plan.memory.filter(m => m.action === 'match_rows' && Number.isFinite(m.net));
  if (earlier.length < 2) return false;
  const pair = m => [m.cost, m.income].join('/');
  const expected = earlier.slice(-(/两张|两笔/.test(request) ? 2 : earlier.length)).map(pair).sort();
  return expected.join(',') !== result.items.map(pair).sort().join(',');
}

function drawFound(data, source) {
  const index = source.indexOf(String(data.issue));
  if (index < 0) return false;
  const values = digits(source.slice(index + String(data.issue).length, index + 650));
  const drawn = data.draw.map(Number).sort((a, b) => a - b);
  return values.some((_, i) => {
    if (data.bonus != null && values[i + drawn.length] !== Number(data.bonus)) return false;
    const group = values.slice(i, i + drawn.length).sort((a, b) => a - b);
    return drawn.every((n, j) => group[j] === n);
  });
}

const han = '零一二三四五六七八九';
function ruleFound(key, amount, body, game) {
  const normalized = body.replace(/[零一二三四五六七八九]/g, c => han.indexOf(c)).replace(/[*\s]/g, '');
  const scope = game === '双色球' ? '双色球' : '选6';
  const start = normalized.indexOf(scope);
  if (start < 0) return false;
  const rule = normalized.slice(start + scope.length, start + 1800).split(/选[1-9]/)[0];
  const hit = key.replace('+', '\\+');
  const price = amount === 0 ? '(?:0元|不中奖|未中|无奖|不派奖)' : String(amount).replace('.', '\\.') + '(?:\\.0+)?元';
  return new RegExp('(?:中|命中|[|，,。；;])' + hit + '(?:个|号|码)?(?:[|，,:：=→]|奖金|为|是|中|奖|得|每注|单注|固定)*' + price + '(?!\\d)').test(rule);
}

function ticketProof(data, result, materials, sources) {
  if (!data.game) return '请确认玩法和期号，不能按普通集合推算奖金。';
  const pages = sources.filter(p => /(^|\.)cwl\.gov\.cn$/.test(p.host));
  const refs = [...materials, ...pages.map(p => p.body)];
  for (const material of materials) {
    const explicit = [...material.matchAll(/(?:^|\n)\s*([A-Z])\s*(?:注)?\s*[：:]\s*((?:\d{1,2}[ 、,，+]+){5,6}\d{1,2})\s*(?=\n|$)/g)];
    if (explicit.length && material.includes(String(data.issue))) {
      const rows = explicit.map(m => digits(m[2]));
      if (rows.length !== result.matches.length || rows.some((numbers, i) => {
        const row = data.rows[i];
        const expected = row.values.map(Number);
        if (row.bonus != null) expected.push(Number(row.bonus));
        return numbers.join() !== expected.join();
      })) return '逐注输入与原始明细不一致。';
    }
  }
  if (!refs.some(body => drawFound(data, body))) return '缺少该期完整开奖号码的原文或用户材料。';
  for (const m of result.matches) {
    if (m.amount == null || !refs.some(body => ruleFound(m.key, m.amount, body, data.game))) return '缺少对应玩法和命中档位的奖金依据。';
  }
  return '';
}

export function createNumericAudit(request, { history = [], images = 0 } = {}) {
  const plan = numericPlan(request, history, images);
  // 用户的疑问（如“中4个3元吗”）不是奖级表。只将明确给出的材料用于档位核对。
  const pages = [], materials = [];
  const addMaterial = value => {
    const text = String(value).slice(0, 8000);
    if (/开奖号码|奖级表|奖金表|规则如下|我的号码|票面|\d{7}期[：:]/.test(text)) materials.push(text);
  };
  addMaterial(request);
  if (plan.inherit) for (const m of history.slice(-12)) {
    if (m.role === 'user' && plan.context.includes(String(m.content).slice(0, 700))) addMaterial(m.content);
  }
  const totals = new Map();
  let last, grade, timeResult, codeResult = false, scalarResult = false, issue = '', checked = false, searched = false;
  function record(tool, ok, args, output) {
    if (ok && tool === 'web_search' && String(output).trim()) searched = true;
    if (tool === 'time_calc') {
      timeResult = null;
      try { if (ok) timeResult = JSON.parse(output); } catch { /* 无结构化回执不推断日期 */ }
    }
    if (ok && tool === 'fetch_url') {
      for (const p of pageReadSources(output) || []) {
        if (!p.read || pages.length >= 12) continue;
        const body = String(output).startsWith('【网页读取回执】') && !String(output).split('\n', 1)[0].includes('"pages"')
          ? String(output).split('\n').slice(1).join('\n').split('【页面内链接')[0].slice(0, 12000) : p.summary;
        pages.push({ host: new URL(p.url).hostname, url: p.url, body });
      }
    }
    if (ok && /^(?:inspect_image|read_image_text|read_file)$/.test(tool) && materials.length < 18) materials.push(String(output).slice(0, 8000));
    if (/^(run_javascript|run_python)$/.test(tool)) codeResult = ok && /\d/.test(output);
    if (tool !== 'verify_numbers') return;
    checked = false;
    scalarResult = false;
    last = null;
    if (!ok) return;
    let result;
    try { result = JSON.parse(output); } catch { return; }
    scalarResult = Number.isFinite(result);
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.error || !args.action) return;
    if (['award', 'settle', 'match_rows','money_total'].includes(args.action)) {
      // 再从结构化输入重建，不接受外部同名工具返回的任意表格或金额。
      try {
        if (JSON.stringify(verifyNumbers(args.action, args.data)) !== JSON.stringify(result)) return;
      } catch { return; }
    }
    const index = Number.isSafeInteger(args.data?.objectIndex) && args.data.objectIndex>0 && args.data.objectIndex<=99 ? args.data.objectIndex : /分别|各自/.test(request) ? 0 : slot(request);
    last = { action: args.action, data: args.data || {}, result, index };
    if (args.action === 'money_total' && (totals.size<32||totals.has(index))) totals.set(index || -(totals.size+1),last);
  }
  function problem(text, contract, status, file) {
    const claim = text.split(/[。！；\n]/).find(s => originalClaim.test(s) && !denied.test(s));
    if (claim && (!pages.length || /官网|官方/.test(claim) && !pages.some(p => official(p.host)))) return '没有与“已核对原文”相符的读取回执。请先读相关原文或撤回该说法。';
    if (plan.evidence && !pages.length && !denied.test(text)) return '需要重新读取原文，不能沿用旧回答作为证据。';
    for (const sentence of text.split(/[。！；\n]/)) {
      if(originalClaim.test(sentence) && !denied.test(sentence) && unsupportedClaim(pages.filter(p=>!/官网|官方/.test(sentence)||official(p.host)),sentence))
        return '没有与该结论相符的原文回执，请核对主体、日期、单位和数字。';
    }
    if (!contract.calculation || contract.coding || contract.media) return '';
    const amounts = sourceAmounts(trimText(request));
    if (amounts.length>1 && last && last.action!=='money_total' && !plan.kind && !/百分|增长|占比|差额|平均/.test(request)) return '合计需要对应原始输入的金额求和回执。';
    if (last?.action==='money_total' && /分别|各自/.test(request) && (totals.size>1 || /两张|两笔|第二[张笔]/.test(request))) {
      if(totals.size<2) return '多笔合计缺少独立的计算回执。';
      return checkTotals([...totals.values()],trimText(text)) ? '' : '请按原件编号逐笔列出各项合计，核对每笔金额。';
    }
    if (contract.formats.includes('xlsx') && last && (last.action === 'settle' || amounts.length > 1 && last.action === 'money_total')) {
      if (!matchesWorkbook(file, last.action, last.result, amounts)) {
        const columns = last.action === 'settle' ? '支出、收入、净额' : '金额';
        return 'Excel读回的明细或合计缺失、含糊或与本轮金额不一致。请核对单表中的' + columns + '列与合计行。';
      }
    }
    if (timeResult && !last && mismatch(timeResult, text)) return '回答中的时间或天数与本轮日期运算结果不一致。';
    if (plan.kind === 'award') {
      if (!last?.result.levels || last.action !== 'award') return '请先读取奖金规则并用verify_numbers的award查表。';
      const docs = [...materials, ...pages.filter(p => /(^|\.)cwl\.gov\.cn$/.test(p.host)).map(p => p.body)];
      const asked = [...request.matchAll(/中([零一二三四五六0-6])/g)].map(m => han.includes(m[1]) ? han.indexOf(m[1]) : Number(m[1]));
      if (asked.some(n => !last.result.levels.some(l => l.count === n))) return '未逐一核对提问中的档位。';
      if (!last.result.levels.every(l => docs.some(body => ruleFound(String(l.count), l.amount, body, last.data.game)))) return '没有取得对应档位的奖金规则正文。';
      return '';
    }
    if (plan.kind === 'match_rows') {
      if (/双色球/.test(request) && last?.data.game === '快乐8选六' || /快乐[八8]/.test(request) && last?.data.game === '双色球') return '核对的玩法和票面不一致。';
      if (last?.data.game && /第\d{7}期/.test(request) && !request.includes('第' + last.data.issue + '期')) return '期号和本次指定期号不一致。';
      if (!last?.result.matches || last.action !== 'match_rows') return '对奖必须调用verify_numbers的match_rows，逐行核对，不用旧回答或无关工具代替。';
      return ticketProof(last.data, last.result, materials, pages);
    }
    if (plan.kind === 'settle' && (!last?.result.items || last.action !== 'settle')) return '请用verify_numbers的settle逐笔列支出与收入，计算净额。';
    // 仅在两笔纯文本收支无歧义、没有额外费用/文档时，程序独立取数重算。
    if(last?.action==='settle' && !contract.formats.length && !plan.inherit &&
       /^(?:两张票|两笔)(?:投入|支出|成本|花费)/.test(request) && !/另|税|费率|手续费|扣|除|改|但|如果|补充|折|美元|外币/.test(request) &&
       (request.match(/\d+(?:\.\d+)?/g)||[]).length===3){
      const rows=explicitRows(request).map(([cost,income])=>({cost,income}));
      if(rows.length===2 && ledgerMismatch(plan,request,last.result)){
        try {last={action:'settle',data:{rows},result:verifyNumbers('settle',{rows}),recalculated:true};}
        catch {return '收支无法按原文重新计算，请核对金额和单位。';}
      }
    }
    if (last?.action === 'settle' && ledgerMismatch(plan, request, last.result)) return '逐笔收支与本次要求或前面已计算的票据不符，请复核是否漏算或重复。';
    if (plan.kind === 'compare' &&
        last?.action !== 'match_rows' && !codeResult) return '需要按原始数字逐行比对。';
    if (plan.active && money.test(request) && last && /^(date_add|date_difference|gestational_age|unit_convert)$/.test(last.action)) return '日期或换算结果不能代替金额计算。';
    if (last?.action === 'money_total') {
      const inputs = amounts;
      if (inputs.length > 1 &&
          inputs.slice().sort().join() !== last.data.amounts?.slice().sort().join()) return '合计所用金额与原始输入不一致。';
    }
    if (last?.action === 'money_total' && rowMismatch(last.result, text)) return '表格合计与金额回执不符，请核对各行与正文。';
    if (last && !last.result.items && !last.result.matches && mismatch(last.result, text)) return '回答数字或盈亏方向与计算回执不符，请按回执重新核算。';
    const weighing = weighingAmount(request);
    if (weighing && /^\s*\d+(?:\.\d+)?\s*(?:元)?[。]?\s*$/.test(text) && parseFloat(text) === weighing.amount) return '';
    const trade = tradeAmount(request);
    if (trade !== null && /净亏|亏损|净赚|净盈利|盈利|盈亏/.test(text) && !mismatch({ pnlAmount: trade }, text) && digits(text).includes(Math.abs(trade))) return '';
    if (status === 'tool_checked' && plan.active && money.test(request) && !last && !codeResult && !scalarResult) return '缺少对应金额的运算结果，不能以无关工具代替。';
    if (status === 'not_checked' && (plan.active || money.test(request) || /相隔|几岁|几天|几点|百分比|比率|日期差/.test(request)) && /\d|回本|打平|已核/.test(text)) return '缺少本轮对应的计算结果。';
    return '';
  }
  return {
    plan, record, instructions: numericInstructions(plan),
    guard: () => plan.active || /原文|官网|官方|查证|核实|核对来源/.test(request) && (searched || /原文|官网|官方/.test(request)),
    check(text, contract, status, file) {
      checked = true;
      grade = evidenceGrade(pages, searched, String(text));
      issue = problem(String(text), contract, status, file);
      if(issue?.includes('相符的原文回执')) grade='C';
      return issue;
    },
    issue: () => issue,
    grade: () => grade,
    memory: () => checked && !issue && last && !(totals.size>1 && /分别|各自/.test(request)) ? snapshot(last.action, last.result, last.data, last.index) : undefined,
    render() {
      if (issue && last?.result.matches && issue.startsWith('缺少对应玩法')) {
        const counts = last.result.matches.map(m => '第' + m.index + '注命中' + m.count + '个' +
          ('bonusHit' in m ? (m.bonusHit ? '，蓝球中' : '，蓝球未中') : '')).join('；');
        return '按输入号码逐注比对，' + counts + '。缺少对应玩法的完整奖金依据，暂不报金额。';
      }
      if (issue) {
        if (issue.includes('没有与')) return '我没能取得可核对的原文，暂时无法确认这条信息。';
        if (issue.includes('逐行核对')) return '我没能完成逐注比对，暂时无法确认命中数和奖金。';
        if (issue.includes('查表')) return '我还没取得能核对这个档位的奖金表，暂时无法确认金额。';
        if (issue.includes('settle')) return '还没核清每笔支出和收入，暂时无法确认总盈亏。';
        return '本轮核对未通过。' + issue.split('。')[0] + '。暂不下结论。';
      }
      if (last?.action === 'match_rows' && !last.data.game) return last.result.matches.map(m =>
        '第' + m.index + '组匹配' + m.count + '个（' + (m.hits.join('、') || '无') + '）' +
        ('bonusHit' in m ? (m.bonusHit ? '，附加区匹配' : '，附加区不匹配') : '')).join('\n\n');
      if (last?.action === 'award' && last.result.levels) {
        const rule = pages.find(p => /(^|\.)cwl\.gov\.cn$/.test(p.host) && last.result.levels.every(l => ruleFound(String(l.count), l.amount, p.body, last.data.game)));
        return '按快乐8选六奖金表，' + last.result.levels.map(l => '中' + l.count + '个为' + l.amount + '元').join('，') + '。' +
          (rule ? '\n\n规则来源 ' + rule.url : '\n\n按本轮材料核算，未确认官方规则链接。');
      }
      if (last?.action==='money_total' && sourceAmounts(trimText(request)).length>1 &&
        !/分别|各自|明细|解释|分析|比较|对比|列出|表格|平均/.test(request) && request.length<=64 &&
        /合计|总计|共计/.test(request)) return '合计 '+last.result.total+'元。';
      if (!['settle','match_rows'].includes(last?.action)) return '';
      const source = last.recalculated?'已按你原文中的两笔收支重新核算。\n\n':last.action === 'match_rows' && last.data.game ? last.data.game + '第' + last.data.issue + '期，按提供的号码与规则比对。\n\n' : '按输入数据逐笔核算。\n\n';
      const urls = pages.filter(p => /(^|\.)cwl\.gov\.cn$/.test(p.host)).slice(0, 3).map(p => p.url);
      return source + renderAmounts(last.result) + (last.data.game && urls.length ? '\n\n本轮读取 ' + urls.join(' ') : '');
    }
  };
}
