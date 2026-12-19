import { decimal } from './commonCalculations.js';

function requireInput(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { name: 'ValidationError', code: 'INVALID_FACT_INPUT' });
}

function cents(value) {
  const n = decimal(value, '金额');
  requireInput(n >= 0 && n <= 1e10 && /^\d+(?:\.\d{1,2})?$/.test(String(n)), '金额需非负且最多两位小数');
  return Math.round(n * 100);
}

// 每行独立计费，合计从分计数，避免先把多笔金额当成一笔或浮点抵消。
export function settle(rows) {
  requireInput(Array.isArray(rows) && rows.length && rows.length <= 200, '请提交1到200笔同币种收支');
  let spent = 0, received = 0;
  const items = rows.map((row, i) => {
    const cost = cents(row?.cost), income = cents(row?.income);
    spent += cost;
    received += income;
    return { index: i + 1, cost: cost / 100, income: income / 100, net: (income - cost) / 100 };
  });
  return { items, cost: spent / 100, income: received / 100, net: (received - spent) / 100 };
}

function numbers(values, max) {
  requireInput(Array.isArray(values) && values.length && values.length <= max, '号码组不能为空或超出范围');
  const list = values.map(v => decimal(v, '号码'));
  requireInput(list.every(n => Number.isInteger(n) && n >= 1 && n <= max) && new Set(list).size === list.length, '同组号码不得重复或越界');
  return list;
}

// 主区和附加区分开比对。同一号码可在不同注反复命中。规则缺项保持未知，不能默认为0。
export function matchRows({ draw, rows, bonus, awards, cost, issue, game }) {
  requireInput(Array.isArray(rows) && rows.length && rows.length <= 100, '需要1到100组号码');
  const double = game === '双色球', six = game === '快乐8选六';
  requireInput(!game || double || six, '当前仅支持快乐8选六、双色球单式或无玩法的普通集合比对');
  requireInput(!game || /^\d{7}$/.test(String(issue)), '请先核对期号');
  requireInput(!game || double === (bonus != null), '请检查附加区');
  const max = double ? 33 : six ? 80 : 9999;
  const target = numbers(draw, max);
  requireInput(target.length <= 100 && (!game || target.length === (double ? 6 : 20)), '开奖号码数量异常');
  const extra = bonus == null ? null : numbers([bonus], double ? 16 : 9999)[0];
  const matches = rows.map((row, i) => {
    const picked = numbers(row?.values, max);
    requireInput(picked.length <= 100 && (!game || picked.length === 6), '请核对每行选号个数');
    const hits = picked.filter(n => target.includes(n));
    requireInput(extra !== null || row.bonus == null, '附加区不完整');
    const blue = extra === null ? null : numbers([row.bonus], double ? 16 : 9999)[0];
    const key = hits.length + (blue === null ? '' : '+' + Number(blue === extra));
    const amount = awards && Object.hasOwn(awards, key) ? cents(awards[key]) / 100 : null;
    return { index: i + 1, hits, count: hits.length, ...(blue !== null && { bonusHit: blue === extra }), key, amount };
  });
  const complete = matches.every(m => m.amount !== null);
  const total = complete ? matches.reduce((sum, m) => sum + cents(m.amount), 0) : null;
  const spent = cost == null ? null : cents(cost);
  return { matches, cost: spent === null ? null : spent / 100, income: complete ? total / 100 : null,
    net: complete && spent !== null ? (total - spent) / 100 : null,
    note: '仅对输入逐行运算，期号、原始数据和所有适用档位均须另核。缺项不能判未中。' };
}

export function amountSummary(result) {
  const { cost, income, net } = result;
  return '合计支出 ' + cost + ' 元，收入 ' + income + ' 元，' +
    (net === 0 ? '收支持平' : (net < 0 ? '净亏 ' : '净赚 ') + Math.abs(net) + ' 元') + '。';
}

export function renderAmounts(result) {
  const lines = result.matches
    ? ['| 注 | 命中号码 | 个数 | 返奖 |', '|---|---|---:|---:|',
        ...result.matches.map(m => '| ' + m.index + ' | ' + (m.hits.join('、') || '无') +
          ('bonusHit' in m ? (m.bonusHit ? '，蓝球中' : '，蓝球未中') : '') + ' | ' + m.count + ' | ' + (m.amount ?? '待核') + ' |')]
    : ['| 笔 | 支出 | 收入 | 净额 |', '|---|---:|---:|---:|',
        ...result.items.map(m => '| ' + m.index + ' | ' + m.cost + ' | ' + m.income + ' | ' + m.net + ' |')];
  if (result.net != null) lines.push('', amountSummary(result));
  else if (result.income != null) lines.push('', '返奖合计 ' + result.income + ' 元。');
  return lines.join('\n');
}
