/**
 * 交易员工具（只做 A 股，2026-11-30 用户：要有顶级交易员思维，辅助买股票、开盘前预测，
 * 联动全世界股票指标判断当天行情，推荐热点板块和个票；每个交易日 8:45 推送）。
 *
 *   get_market_overview   外围（美股、中概、A50、恐慌指数、美元、原油黄金、日韩）+ A 股四大指数；
 *                         程序按固定规则给“外围对今天 A 股的影响”打分；附上一次预测的复盘
 *   get_hot_sectors       行业 / 概念板块涨幅和主力资金排行 + 涨停池（连板高度、涨停最多的行业）
 *   get_stock_technicals  个股日 K 上算均线、MACD、RSI、量比、20 日支撑压力、趋势
 *   record_market_call    记下今天的大盘判断和推荐个股（参考价自动取），下次复盘用
 *
 * 所有数字都由程序取数和计算，模型只做判断和表达；没取到的项写“没取到”，不编。
 * 数据来源（免费公开接口，有延迟）：腾讯行情 qt.gtimg.cn（美股港股、期货、A 股指数）、
 * 东方财富 push2 / push2ex（A50、美元指数、日韩、板块资金、涨停池；境外服务器访问会被拒，国内服务器可用）、
 * 新浪财经（板块排行和日 K 的备用来源，这两个接口不需要 Referer）。
 * 不构成投资建议：只辅助判断，买卖由用户自己决定。
 */
import { shortSourceRetry } from './lookup/sourceRetry.js';
import { httpError, throwControl } from '../core/networkRequest.js';
import { parseTencentQuote, parseEastQuote, parseTencentSuggest } from './marketQuote.js';
import { stockSymbol } from './stockKline.js';
import { collection } from './store.js';
import { isTradingDay, lastTradingDay } from './holidaysCN.js';

const num = (value) => (value === '' || value === null || value === undefined || value === '-' ? NaN : Number(value));
const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
const invalid = (message) => Object.assign(new Error(message), { name: 'ValidationError', code: 'INVALID_TRADER_INPUT' });
export const beijingDate = (now = Date.now()) => new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
const beijingClock = (now = Date.now()) => new Date(now + 8 * 3600_000).toISOString().slice(11, 16);
export const DISCLAIMER = '免费公开行情有延迟；判断只供参考，不构成投资建议，买卖请自己决定并控制仓位。';

// ---------------------------------------------------------------- 外围与大盘

/** 外围指标：腾讯能取的直接取；东方财富那几项（国内服务器可用）取不到就写“没取到” */
export const GLOBAL = [
  { key: 'dji', name: '道琼斯', tencent: 'usDJI', group: 'us' },
  { key: 'ixic', name: '纳斯达克', tencent: 'usIXIC', group: 'us' },
  { key: 'spx', name: '标普500', tencent: 'usINX', group: 'us' },
  // 腾讯的 VIX 实测停在 2026-09-15 不更新（2026-11-30）：过期就用东方财富
  { key: 'vix', name: 'VIX恐慌指数', tencent: 'usVIX', east: '100.VIX', group: 'risk' },
  { key: 'kweb', name: '中概互联网ETF(KWEB)', tencent: 'usKWEB', group: 'china' },
  { key: 'pgj', name: '金龙中国ETF(PGJ)', tencent: 'usPGJ', group: 'china' },
  { key: 'hsi', name: '恒生指数', tencent: 'hkHSI', group: 'china' },
  { key: 'crude', name: '纽约原油', tencent: 'hf_CL', group: 'commodity', unit: '美元/桶' },
  { key: 'gold', name: '纽约黄金', tencent: 'hf_GC', group: 'commodity', unit: '美元/盎司' },
  { key: 'a50', name: '富时A50期货', east: '104.CN00Y', group: 'china' },
  { key: 'dxy', name: '美元指数', east: '100.UDI', group: 'fx' },
  { key: 'cnh', name: '美元/离岸人民币', east: '133.USDCNH', group: 'fx' },
  { key: 'n225', name: '日经225', east: '100.N225', group: 'asia' },
  { key: 'kospi', name: '韩国KOSPI', east: '100.KS11', group: 'asia' }
];
export const A_INDEXES = [
  { key: 'sh', name: '上证指数', tencent: 's_sh000001', symbol: 'sh000001' },
  { key: 'sz', name: '深证成指', tencent: 's_sz399001', symbol: 'sz399001' },
  { key: 'cyb', name: '创业板指', tencent: 's_sz399006', symbol: 'sz399006' },
  { key: 'kc50', name: '科创50', tencent: 's_sh000688', symbol: 'sh000688' }
];

/** 腾讯简要行情 v_s_sh000001="1~上证指数~000001~现价~涨跌~涨跌幅~…" 和期货 v_hf_CL="现价,涨跌幅,…,昨结(第8项),…,日期,名称" */
export function parseTencentExtra(text) {
  const rows = {};
  for (const [, code, body] of String(text).matchAll(/v_((?:s|hf)_[A-Za-z0-9]+)="([^"]*)"/g)) {
    if (code.startsWith('s_')) {
      const f = body.split('~');
      const price = num(f[3]), change = num(f[4]), pct = num(f[5]);
      if (f[1] && price > 0 && Number.isFinite(pct)) rows[code] = { name: f[1], price, change: Number.isFinite(change) ? change : null, changePct: pct };
    } else {
      const f = body.split(',');
      const price = num(f[0]), pct = num(f[1]), prev = num(f[7]);
      if (price > 0 && Number.isFinite(pct)) rows[code] = { name: f[13] || code, price, changePct: pct, prevClose: prev > 0 ? prev : null, time: [f[12], f[6]].filter(Boolean).join(' ') || null };
    }
  }
  return rows;
}

const level = (value, steps) => {
  for (const [limit, points] of steps) if (limit > 0 ? value >= limit : value <= limit) return points;
  return 0;
};
/** 行情时间离现在超过 5 天就算过期（长假最多连休 9 天的情况交给 maxDays 调） */
export function isStale(time, now = Date.now(), maxDays = 5) {
  const at = Date.parse(String(time || '').replace(' ', 'T') + '+08:00');
  return Number.isFinite(at) && now - at > maxDays * 86_400_000;
}
const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : NaN);

/**
 * 外围对今天 A 股的影响：固定规则打分（不是预测模型，只是把“隔夜外围怎么样”量化，规则写在这里谁都能核对）。
 * @param {Record<string, { changePct: number, price: number }>} by  key → 行情
 */
export function scoreGlobal(by) {
  const reasons = [];
  let score = 0, used = 0;
  const add = (points, text) => { if (points) { score += points; reasons.push(`${points > 0 ? '+' : ''}${points} ${text}`); } };
  const pct = (key) => by[key]?.changePct;
  const us = ['dji', 'ixic', 'spx'].map(pct).filter(Number.isFinite);
  if (us.length) { used++; const v = avg(us); add(level(v, [[1, 2], [0.3, 1], [-1, -2], [-0.3, -1]]), `美股三大指数平均 ${round(v)}%`); }
  const cn = ['kweb', 'pgj'].map(pct).filter(Number.isFinite);
  if (cn.length) { used++; const v = avg(cn); add(level(v, [[1.5, 2], [0.5, 1], [-1.5, -2], [-0.5, -1]]), `中概股 ETF 平均 ${round(v)}%（和 A 股情绪最相关）`); }
  if (Number.isFinite(pct('a50'))) { used++; add(level(pct('a50'), [[0.5, 2], [0.2, 1], [-0.5, -2], [-0.2, -1]]), `富时A50期货 ${round(pct('a50'))}%（夜盘直接映射大盘开盘）`); }
  if (by.vix?.price > 0) {
    used++;
    add(by.vix.price >= 30 ? -2 : by.vix.price >= 25 ? -1 : 0, `VIX ${round(by.vix.price)}（25 以上全球避险）`);
    if (Number.isFinite(pct('vix')) && pct('vix') >= 10) add(-1, `VIX 单日大涨 ${round(pct('vix'))}%`);
  }
  if (Number.isFinite(pct('dxy'))) { used++; add(level(pct('dxy'), [[0.5, -1], [-0.5, 1]]), `美元指数 ${round(pct('dxy'))}%（走强压制新兴市场）`); }
  if (Number.isFinite(pct('cnh'))) { used++; add(level(pct('cnh'), [[0.3, -1], [-0.3, 1]]), `美元/离岸人民币 ${round(pct('cnh'))}%（人民币${pct('cnh') > 0 ? '走弱' : '走强'}）`); }
  const notes = [];
  if (Math.abs(pct('crude')) >= 3) notes.push(`原油 ${round(pct('crude'))}%：留意石油、化工、航空、航运板块`);
  if (pct('gold') >= 1.5) notes.push(`黄金 +${round(pct('gold'))}%：避险情绪升温，黄金股可能受益`);
  const label = used < 2 ? '数据不足' : score >= 3 ? '偏多' : score >= 1 ? '略偏多' : score <= -3 ? '偏空' : score <= -1 ? '略偏空' : '中性';
  return { score, label, used, reasons, notes };
}

// ---------------------------------------------------------------- 板块与涨停池

/** 东方财富板块排行（fltt=2）：f12代码 f14名称 f3涨跌幅 f62主力净流入(元) f104上涨家数 f105下跌家数 f128领涨股 f136领涨股涨幅 */
export function parseEastBoards(text) {
  const list = JSON.parse(text)?.data?.diff;
  const rows = Array.isArray(list) ? list : Object.values(list || {});
  return rows.map((r) => ({
    code: String(r.f12 || ''), name: String(r.f14 || ''), changePct: num(r.f3),
    mainNetInflow: Number.isFinite(num(r.f62)) ? num(r.f62) : null,
    up: Number.isFinite(num(r.f104)) ? num(r.f104) : null, down: Number.isFinite(num(r.f105)) ? num(r.f105) : null,
    leader: r.f128 && r.f128 !== '-' ? String(r.f128) : null, leaderPct: Number.isFinite(num(r.f136)) ? num(r.f136) : null
  })).filter((r) => r.name && Number.isFinite(r.changePct));
}

/** 新浪板块：var S_Finance_bankuai_xxx = {"key":"代码,名称,家数,均价,涨跌额,涨跌幅,成交量,成交额,领涨代码,领涨涨幅,领涨价,领涨涨跌额,领涨名称",…} */
export function parseSinaBoards(text) {
  const out = [];
  for (const [, row] of String(text).matchAll(/"[^"]+":"([^"]+)"/g)) {
    const f = row.split(',');
    const pct = num(f[5]);
    if (f[1] && Number.isFinite(pct)) out.push({ code: f[0], name: f[1], count: num(f[2]) || null, changePct: round(pct), amount: num(f[7]) || null, leader: f[12] || null, leaderPct: Number.isFinite(num(f[9])) ? num(f[9]) : null, mainNetInflow: null });
  }
  return out;
}

// 概念板块里不是“题材”的分类（指数成分、交易制度、业绩标签等），排行时去掉
const NOT_THEME = /昨日|涨停|连板|首板|炸板|ST|破净|破发|微盘|融资融券|富时|标普|MSCI|沪股通|深股通|港股通|HS300|上证|深证|中证|创业板综|预盈|预增|扭亏|AH股|转债|QFII|社保|基金重仓|机构重仓|次新|注册制|股权激励|送转|高送|B股|央企国企改革|国企改革/;

/** 涨停池（东方财富 push2ex）：c代码 n名称 zdp涨幅 lbc连板数 fbt首次封板(HHMMSS) zbc炸板次数 hybk行业 amount成交额 */
export function summarizeLimitUp(json) {
  const data = typeof json === 'string' ? JSON.parse(json)?.data : json?.data;
  const pool = Array.isArray(data?.pool) ? data.pool : [];
  const clock = (v) => { const s = String(v ?? '').padStart(6, '0'); return /^\d{6}$/.test(s) ? `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4)}` : null; };
  const ladder = {};
  const industries = {};
  for (const p of pool) {
    const n = Math.max(1, Number(p.lbc) || 1);
    ladder[n] = (ladder[n] || 0) + 1;
    if (p.hybk) industries[p.hybk] = (industries[p.hybk] || 0) + 1;
  }
  const leaders = [...pool].sort((a, b) => (Number(b.lbc) || 1) - (Number(a.lbc) || 1) || String(a.fbt).localeCompare(String(b.fbt))).slice(0, 10)
    .map((p) => ({ code: String(p.c), name: String(p.n), boards: Number(p.lbc) || 1, industry: p.hybk || null, firstSealed: clock(p.fbt), breaks: Number(p.zbc) || 0 }));
  return {
    date: data?.qdate ? String(data.qdate).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') : null,
    total: pool.length,
    highest: pool.length ? Math.max(...pool.map((p) => Number(p.lbc) || 1)) : 0,
    ladder: Object.fromEntries(Object.entries(ladder).sort((a, b) => Number(b[0]) - Number(a[0]))),
    topIndustries: Object.entries(industries).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, count })),
    leaders
  };
}

// ---------------------------------------------------------------- 技术指标

const ma = (closes, n) => (closes.length >= n ? avg(closes.slice(-n)) : NaN);
function emaSeries(values, n) {
  const k = 2 / (n + 1);
  const out = [];
  values.forEach((v, i) => out.push(i ? v * k + out[i - 1] * (1 - k) : v));
  return out;
}

/**
 * 日 K → 技术指标（标准算法：MACD 12/26/9，RSI 14 用 Wilder 平滑，量比 = 最新量 / 前 5 日均量）。
 * @param {Array<{ date: string, open: number, high: number, low: number, close: number, volume: number }>} bars 按日期从旧到新
 */
export function computeTechnicals(bars) {
  const rows = bars.filter((b) => b.close > 0 && b.high > 0 && b.low > 0);
  if (rows.length < 30) throw invalid('日K不足30条，算不出可靠的技术指标（新股或停牌太久）');
  const closes = rows.map((b) => b.close);
  const last = rows.at(-1), prev = rows.at(-2);
  const ema12 = emaSeries(closes, 12), ema26 = emaSeries(closes, 26);
  const dif = closes.map((_, i) => ema12[i] - ema26[i]);
  const dea = emaSeries(dif, 9);
  const hist = dif.map((d, i) => 2 * (d - dea[i]));
  const n = dif.length - 1;
  const cross = dif[n - 1] <= dea[n - 1] && dif[n] > dea[n] ? '金叉' : dif[n - 1] >= dea[n - 1] && dif[n] < dea[n] ? '死叉' : dif[n] > dea[n] ? 'DIF在DEA上方' : 'DIF在DEA下方';
  let gain = 0, loss = 0;
  for (let i = 1; i <= 14; i++) { const d = closes[i] - closes[i - 1]; gain += Math.max(d, 0); loss += Math.max(-d, 0); }
  gain /= 14; loss /= 14;
  for (let i = 15; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; gain = (gain * 13 + Math.max(d, 0)) / 14; loss = (loss * 13 + Math.max(-d, 0)) / 14; }
  const rsi = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  const vols = rows.map((b) => b.volume).filter((v) => v > 0);
  const volumeRatio = vols.length >= 6 ? vols.at(-1) / avg(vols.slice(-6, -1)) : NaN;
  const recent = rows.slice(-20);
  const m5 = ma(closes, 5), m10 = ma(closes, 10), m20 = ma(closes, 20), m60 = ma(closes, 60);
  const trend = !Number.isFinite(m60) ? (last.close > m20 ? '站上20日线' : '在20日线下方')
    : last.close > m20 && m20 > m60 ? '多头排列（价格 > 20日线 > 60日线）'
      : last.close < m20 && m20 < m60 ? '空头排列（价格 < 20日线 < 60日线）' : '震荡（均线交织）';
  const pctFrom = (base) => (base > 0 ? round((last.close / base - 1) * 100) : null);
  return {
    date: last.date, close: last.close, changePct: prev ? pctFrom(prev.close) : null,
    ma: { ma5: round(m5), ma10: round(m10), ma20: round(m20), ma60: round(m60) },
    vsMa20Pct: pctFrom(m20),
    macd: { dif: round(dif[n], 3), dea: round(dea[n], 3), hist: round(hist[n], 3), signal: cross },
    rsi14: round(rsi, 1), rsiNote: rsi >= 80 ? '超买' : rsi <= 20 ? '超卖' : rsi >= 70 ? '偏热' : rsi <= 30 ? '偏冷' : '正常',
    volumeRatio: round(volumeRatio), volumeNote: volumeRatio >= 2 ? '明显放量' : volumeRatio >= 1.3 ? '温和放量' : volumeRatio <= 0.6 ? '明显缩量' : '量能平稳',
    support20: round(Math.min(...recent.map((b) => b.low))), resistance20: round(Math.max(...recent.map((b) => b.high))),
    return5: rows.length > 5 ? pctFrom(rows.at(-6).close) : null, return20: rows.length > 20 ? pctFrom(rows.at(-21).close) : null,
    trend, bars: rows.length
  };
}

/** 新浪日 K：[{day,open,high,low,close,volume}] ；腾讯：[[日期,开,收,高,低,量],…] */
export function parseKlineRows(text, source) {
  if (source === 'sina') {
    const list = JSON.parse(String(text).match(/\[[\s\S]*\]/)?.[0] || '[]');
    return list.map((r) => ({ date: r.day, open: num(r.open), high: num(r.high), low: num(r.low), close: num(r.close), volume: num(r.volume) }));
  }
  return (Array.isArray(text) ? text : []).map((r) => ({ date: r[0], open: num(r[1]), close: num(r[2]), high: num(r[3]), low: num(r[4]), volume: num(r[5]) }));
}

// ---------------------------------------------------------------- 预测记录与复盘

const CALLS = 'stockCalls';
export const MAX_CALLS = 60;
const CALL_LABELS = ['偏多', '略偏多', '中性', '略偏空', '偏空'];

/** 大盘判断对不对：偏多看涨、偏空看跌、中性看波动在 ±0.5% 内 */
export function judgeCall(call, indexPct) {
  if (!Number.isFinite(indexPct)) return null;
  if (/多/.test(call)) return indexPct > 0;
  if (/空/.test(call)) return indexPct < 0;
  return Math.abs(indexPct) <= 0.5;
}

// ---------------------------------------------------------------- 工具

export function createTraderTools(ctx = {}) {
  const get = ctx.fetchViaGateway ?? ctx.fetchImpl ?? ((...args) => fetch(...args));
  const now = () => (typeof ctx.now === 'function' ? ctx.now() : Date.now());
  const kv = () => (ctx.kv ?? collection('kv'));

  async function read(url, { signal, retrieval, source, gbk = false }) {
    return shortSourceRetry(async (requestSignal) => {
      retrieval?.consume('read');
      const response = await get(url, { signal: requestSignal });
      if (!response.ok) throw httpError(response.status, '', source);
      if (!gbk || typeof response.arrayBuffer !== 'function') return response.text();
      const bytes = await response.arrayBuffer();
      try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* 不是 UTF-8 */ }
      try { return new TextDecoder('gbk').decode(bytes); } catch { return new TextDecoder().decode(bytes); }
    }, { signal });
  }
  /** 一个来源失败不影响别的：记下失败原因，返回 null */
  const attempt = async (failed, label, work, signal) => {
    try { return await work(); } catch (error) {
      throwControl(error, signal);
      failed.push(`${label}：${String(error.cause?.code || error.code || error.status || error.message || '失败').slice(0, 60)}`);
      return null;
    }
  };

  async function tencentQuotes(codes, opts) {
    const text = await read('https://qt.gtimg.cn/q=' + codes.join(','), { ...opts, source: '腾讯行情', gbk: true });
    const full = Object.fromEntries(parseTencentQuote(text).map((r) => [r.symbol, r]));
    return { ...full, ...parseTencentExtra(text) };
  }

  /** 最近一次（今天之前）的判断：用最新指数和个股价格复盘，写回结果 */
  async function reviewLastCall(indexNow, opts, failed) {
    const store = (await kv().get(CALLS)) ?? { items: [] };
    const today = beijingDate(now());
    const last = [...store.items].reverse().find((c) => c.date < today && !c.reviewed);
    const done = store.items.filter((c) => c.reviewed && typeof c.right === 'boolean');
    const stats = done.length ? { reviewed: done.length, right: done.filter((c) => c.right).length } : null;
    if (!last) return { last: null, stats };
    const indexPct = indexNow > 0 && last.indexPrice > 0 ? round((indexNow / last.indexPrice - 1) * 100) : null;
    const picks = last.picks?.length ? await attempt(failed, '复盘个股报价', () => tencentQuotes(last.picks.map((p) => p.symbol), opts), opts.signal) : null;
    const pickResults = (last.picks || []).map((p) => {
      const q = picks?.[p.symbol];
      const pct = q?.price > 0 && p.refPrice > 0 ? round((q.price / p.refPrice - 1) * 100) : null;
      return { name: p.name, symbol: p.symbol, refPrice: p.refPrice, price: q?.price ?? null, pct, stopHit: Boolean(p.stop && q?.price > 0 && q.price <= p.stop) };
    });
    const right = judgeCall(last.call, indexPct);
    if (right !== null) {
      Object.assign(last, { reviewed: true, right, indexPct, pickResults, reviewedAt: now() });
      await kv().put({ id: CALLS, items: store.items });
    }
    const all = store.items.filter((c) => c.reviewed && typeof c.right === 'boolean');
    return {
      last: { date: last.date, call: last.call, indexPct, right, picks: pickResults },
      stats: all.length ? { reviewed: all.length, right: all.filter((c) => c.right).length, hitRate: round((all.filter((c) => c.right).length / all.length) * 100, 0) } : stats
    };
  }

  const overview = {
    name: 'get_market_overview',
    description: 'A股盘前/盘中全景：隔夜美股三大指数、中概股ETF、富时A50、VIX、美元指数、人民币、原油黄金、日韩股市，加A股四大指数；程序按固定规则给出外围对今天A股的影响（偏多/中性/偏空和理由），并附上一次大盘判断的复盘和历史命中率。做盘前早报、判断当天行情先调它。',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    run: async (_args = {}, { signal, retrieval } = {}) => {
      const opts = { signal, retrieval };
      const failed = [];
      const tencent = await attempt(failed, '腾讯行情', () => tencentQuotes([...GLOBAL.filter((g) => g.tencent).map((g) => g.tencent), ...A_INDEXES.map((i) => i.tencent)], opts), signal) ?? {};
      const by = {};
      const stale = [];
      for (const g of GLOBAL.filter((x) => x.tencent)) {
        const row = tencent[g.tencent];
        if (row && isStale(row.time, now(), 9)) stale.push(`${g.name}（腾讯行情停在 ${row.time}）`);
        else if (row) by[g.key] = row;
      }
      await Promise.all(GLOBAL.filter((g) => g.east && !by[g.key]).map((g) => attempt(failed, g.name, async () => {
        const url = `https://push2.eastmoney.com/api/qt/stock/get?secid=${g.east}&fltt=2&invt=2&fields=f43,f44,f45,f46,f58,f60,f86,f169,f170`;
        const row = parseEastQuote(await read(url, { ...opts, source: '东方财富行情' }), g.east);
        if (row && !isStale(row.time, now(), 9)) by[g.key] = row;
      }, signal)));
      throwControl(null, signal);
      const global = GLOBAL.map((g) => (by[g.key] ? { name: g.name, price: by[g.key].price, changePct: by[g.key].changePct, ...(g.unit && { unit: g.unit }), ...(by[g.key].time && { time: by[g.key].time }) } : { name: g.name, missing: true }));
      const aShares = A_INDEXES.map((i) => (tencent[i.tencent] ? { name: i.name, price: tencent[i.tencent].price, changePct: tencent[i.tencent].changePct } : { name: i.name, missing: true }));
      const review = await attempt(failed, '复盘', () => reviewLastCall(tencent.s_sh000001?.price, opts, failed), signal);
      const date = beijingDate(now());
      return JSON.stringify({
        date, clock: beijingClock(now()), tradingDay: isTradingDay(date), lastTradingDay: lastTradingDay(date, { includeSelf: false }),
        globalImpact: scoreGlobal(by), global, aShares, review, failedSources: failed, staleSkipped: stale,
        note: '外围打分是固定规则（见reasons），只说明隔夜外围对开盘的方向性影响，不等于全天走势；没取到的项标missing，不要补数字。' + DISCLAIMER
      });
    }
  };

  const sectors = {
    name: 'get_hot_sectors',
    description: 'A股热点：行业和概念板块涨幅排行、主力资金净流入排行（东方财富，取不到时用新浪涨幅排行），加最近一个交易日的涨停池（涨停家数、连板高度梯队、涨停最多的行业、连板龙头）。找主线板块、推荐板块和个股前调它。',
    input_schema: { type: 'object', properties: { top: { type: 'integer', minimum: 3, maximum: 20, description: '每个排行取前几名，默认8' } }, additionalProperties: false },
    run: async ({ top = 8 } = {}, { signal, retrieval } = {}) => {
      const opts = { signal, retrieval };
      const failed = [];
      const n = Math.max(3, Math.min(20, Number(top) || 8));
      const east = async (fs, fid) => parseEastBoards(await read(`https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${n + 15}&po=1&np=1&fltt=2&invt=2&fid=${fid}&fs=${encodeURIComponent(fs)}&fields=f12,f14,f3,f62,f104,f105,f128,f136`, { ...opts, source: '东方财富板块' }));
      const sina = async (url) => parseSinaBoards(await read(url, { ...opts, source: '新浪板块', gbk: true })).sort((a, b) => b.changePct - a.changePct);
      const pick = (rows) => rows?.filter((r) => !NOT_THEME.test(r.name)).slice(0, n) ?? null;
      let source = '东方财富';
      // 几个来源同时取（一个个排队试，取不到时要多等好几秒）
      const today = beijingDate(now());
      const opened = isTradingDay(today) && beijingClock(now()) >= '09:30';
      let day = opened ? today : lastTradingDay(today, { includeSelf: false });
      const zt = async (d) => summarizeLimitUp(await read(`https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=300&sort=fbt:asc&date=${d.replace(/-/g, '')}`, { ...opts, source: '东方财富涨停池' }));
      let [industry, concept, inflow, limitUp] = await Promise.all([
        attempt(failed, '东方财富行业板块', () => east('m:90+t:2', 'f3'), signal).then(pick),
        attempt(failed, '东方财富概念板块', () => east('m:90+t:3', 'f3'), signal).then(pick),
        attempt(failed, '东方财富主力资金', () => east('m:90+t:2', 'f62'), signal).then(pick),
        attempt(failed, '涨停池', () => zt(day), signal)
      ]);
      if (!industry?.length || !concept?.length) {
        source = '新浪财经（无资金流向）';
        [industry, concept] = await Promise.all([
          industry?.length ? industry : attempt(failed, '新浪行业板块', () => sina('https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php'), signal).then(pick),
          concept?.length ? concept : attempt(failed, '新浪概念板块', () => sina('https://vip.stock.finance.sina.com.cn/q/view/newFLJK.php?param=class'), signal).then(pick)
        ]);
      }
      // 涨停池：交易日 9:30 前看上一交易日；当天还没数据也退回上一交易日
      if (limitUp && !limitUp.total && opened) { day = lastTradingDay(today, { includeSelf: false }); limitUp = await attempt(failed, '涨停池', () => zt(day), signal); }
      throwControl(null, signal);
      if (!industry?.length && !concept?.length && !limitUp?.total) throw Object.assign(new Error('板块和涨停数据都没取到：' + failed.join('；')), { code: 'NO_MARKET_DATA' });
      return JSON.stringify({
        source, industry, concept, mainInflow: inflow, limitUp: limitUp ? { ...limitUp, requestedDate: day } : null, failedSources: failed,
        note: '板块涨幅是盘中实时（盘前是上一交易日收盘）；mainNetInflow单位元。主线板块看三点：涨幅靠前、资金净流入、涨停家数多且有连板龙头，三者重合的才算。' + DISCLAIMER
      });
    }
  };

  const technicals = {
    name: 'get_stock_technicals',
    description: 'A股个股技术面：程序用日K算均线(5/10/20/60)、MACD(金叉死叉)、RSI14(超买超卖)、量比、20日支撑和压力位、5日和20日涨幅、趋势排列，附最新价。给个股买点、止损位前先调它，止损和买点参考支撑压力位，不凭感觉写数字。',
    input_schema: { type: 'object', properties: { stock: { type: 'string', description: '六位代码（如300339）或股票名字' } }, required: ['stock'], additionalProperties: false },
    run: async ({ stock } = {}, { signal, retrieval } = {}) => {
      const opts = { signal, retrieval };
      const value = String(stock || '').trim().slice(0, 20);
      if (!value) throw invalid('请给股票代码或名字');
      let symbol;
      if (/^(?:sh|sz|bj)?\d{6}$/i.test(value)) symbol = stockSymbol(value);
      else {
        const hits = parseTencentSuggest(await read(`https://smartbox.gtimg.cn/s3/?v=2&t=all&q=${encodeURIComponent(value)}`, { ...opts, source: '腾讯代码查询', gbk: true }));
        symbol = hits.find((h) => /^(?:sh|sz|bj)\d{6}$/.test(h.symbol) && /^GP/.test(h.type))?.symbol;
        if (!symbol) throw invalid(`没找到“${value}”对应的A股，请给六位代码`);
      }
      const failed = [];
      let bars = null, source = '';
      const sina = await attempt(failed, '新浪日K', async () => parseKlineRows(await read(`https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=120`, { ...opts, source: '新浪日K' }), 'sina'), signal);
      if (sina?.length >= 30) { bars = sina; source = '新浪财经'; }
      else {
        const tx = await attempt(failed, '腾讯日K', async () => {
          const data = JSON.parse(await read(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,120,`, { ...opts, source: '腾讯日K' }))?.data?.[symbol];
          return parseKlineRows(data?.day ?? data?.qfqday ?? [], 'tencent');
        }, signal);
        if (tx?.length >= 30) { bars = tx; source = '腾讯行情'; }
      }
      if (!bars) throw Object.assign(new Error('日K没取到：' + failed.join('；')), { code: 'NO_MARKET_DATA' });
      const quote = (await attempt(failed, '最新价', () => tencentQuotes([symbol], opts), signal))?.[symbol];
      return JSON.stringify({
        symbol, name: quote?.name ?? null, price: quote?.price ?? null, changePct: quote?.changePct ?? null, quoteTime: quote?.time ?? null,
        source, technicals: computeTechnicals(bars), failedSources: failed,
        note: '日K未复权，末条可能是今天盘中数据；指标按标准公式由程序计算。' + DISCLAIMER
      });
    }
  };

  const record = {
    name: 'record_market_call',
    description: '记下今天对A股大盘的判断和推荐个股（参考价由程序取当时价格），下一次盘前早报会自动复盘对错并统计命中率。盘前早报给出判断和推荐后必须调用一次；同一天再调用会覆盖当天记录。',
    input_schema: {
      type: 'object',
      properties: {
        call: { type: 'string', enum: CALL_LABELS, description: '今天大盘判断' },
        reason: { type: 'string', description: '一句话理由' },
        picks: {
          type: 'array', maxItems: 5,
          items: { type: 'object', properties: { stock: { type: 'string', description: '六位代码' }, name: { type: 'string' }, buyZone: { type: 'string', description: '参考买入区间，如“41.0-41.8”' }, stop: { type: 'number', description: '止损价' }, reason: { type: 'string' } }, required: ['stock'], additionalProperties: false }
        }
      },
      required: ['call'],
      additionalProperties: false
    },
    run: async ({ call, reason = '', picks = [] } = {}, { signal, retrieval } = {}) => {
      if (!CALL_LABELS.includes(call)) throw invalid('call只能是：' + CALL_LABELS.join('、'));
      const list = (Array.isArray(picks) ? picks : []).slice(0, 5).map((p) => ({ ...p, symbol: stockSymbol(p.stock) }));
      const quotes = await tencentQuotes(['s_sh000001', ...list.map((p) => p.symbol)], { signal, retrieval });
      const date = beijingDate(now());
      const item = {
        date, call, reason: String(reason).slice(0, 200), at: now(), indexPrice: quotes.s_sh000001?.price ?? null,
        picks: list.map((p) => ({ symbol: p.symbol, name: p.name || quotes[p.symbol]?.name || p.symbol, refPrice: quotes[p.symbol]?.price ?? null, buyZone: p.buyZone ? String(p.buyZone).slice(0, 40) : null, stop: Number(p.stop) > 0 ? Number(p.stop) : null, reason: p.reason ? String(p.reason).slice(0, 120) : null }))
      };
      if (!(item.indexPrice > 0)) throw Object.assign(new Error('没取到上证指数当前点位，无法记录（复盘要用它对比）'), { code: 'NO_MARKET_DATA' });
      const store = (await kv().get(CALLS)) ?? { items: [] };
      const items = [...store.items.filter((c) => c.date !== date), item].slice(-MAX_CALLS);
      await kv().put({ id: CALLS, items });
      return JSON.stringify({ saved: true, date, call, indexPrice: item.indexPrice, picks: item.picks.map((p) => ({ name: p.name, symbol: p.symbol, refPrice: p.refPrice })) });
    }
  };

  // 批量查询脚本（Code Mode 试点，2026-12-01）：多只股票、多个板块要一起查、按条件筛选排序时，模型写一段程序一次跑完，
  // 不用一只一只来回调。只开放上面三个只读查询，不能下单、记录、改文件；程序在 QuickJS 隔离环境里跑（见 toolScript.js）。
  const script = {
    name: 'run_market_script',
    description:
      '批量查A股并筛选排序：要比较或筛选3只以上股票、从热门板块里挑股时用，写一段JavaScript（async函数体，用return交回结果）一次跑完，比逐只调用快。' +
      '里面可用：await api.overview() 同get_market_overview；await api.hotSectors({top:8}) 同get_hot_sectors；await api.technicals({stock:"300339"}) 同get_stock_technicals（返回对象：name、price、changePct，technicals里有ma.ma5/ma10/ma20/ma60、vsMa20Pct、macd.signal、rsi14、volumeRatio、support20、resistance20、return5、return20、trend）。' +
      '还有：await api.quote({codes:["600519","300339"]}) 一次取多只实时报价（price、changePct、prevClose、high、low）；await api.holdings() 取用户持仓（code、name、shares、cost、stop止损价）。' +
      '可以Promise.all并行（程序限制同时4个、最多60次、60秒）。只能用这三个查询，不能联网、读写文件。单只查不到会抛错，用try/catch跳过并记下。只return筛选后的少量结果（不要把全部原始数据交回）。',
    input_schema: { type: 'object', properties: { code: { type: 'string', description: 'JavaScript 代码（async 函数体），用 api.overview / api.hotSectors / api.technicals 查询，用 return 交回结果' } }, required: ['code'], additionalProperties: false },
    run: async ({ code } = {}, execution = {}) => {
      const { signal, retrieval, progress } = execution;
      const opts = { signal, retrieval };
      const { runToolScript } = await import('./toolScript.js');
      const { result, calls, logs, ms } = await runToolScript(code, {
        signal,
        functions: {
          overview: () => overview.run({}, opts),
          hotSectors: (args = {}) => sectors.run({ top: args.top }, opts),
          technicals: (args = {}) => technicals.run({ stock: typeof args === 'string' ? args : args.stock }, opts),
          // 2026-12-02 交易员第二批：实时报价（一次多只）、用户持仓（含止损价），都是只读
          quote: async (args = {}) => {
            const codes = (Array.isArray(args) ? args : args.codes || [args.code]).filter(Boolean).slice(0, 40);
            if (!codes.length) throw invalid('quote 要给 codes（六位代码数组）');
            const { stockSymbol } = await import('./stockKline.js');
            return tencentQuotes(codes.map((c) => stockSymbol(c)), opts);
          },
          holdings: async () => (await import('./holdings.js')).list()
        },
        onCall: ({ total }) => progress?.(`批量查询中：已查 ${total} 次`)
      });
      return JSON.stringify({ result, queries: calls.length, failedQueries: calls.filter((c) => !c.ok).length, ms, logs: logs.slice(0, 20), note: '数据来自脚本里的查询结果，由程序筛选；' + DISCLAIMER });
    }
  };

  return [overview, sectors, technicals, record, script];
}

export { TRADER_TOOLS } from './traderToolNames.js';
