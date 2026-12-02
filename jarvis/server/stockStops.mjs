/**
 * 持仓止损提醒（2026-12-02 交易员第二批）：交易日盘中每 10 分钟用程序查一次设了止损价的持仓，
 * 现价跌到止损价以下就给手机发通知；同一只一天只提醒一次。不调模型、不下单，仅供参考。
 *
 * 另：交易日 15:20 的“A股收盘复盘”定时任务，和 8:45 早报一样只建一次（用户删掉或改时间后不再加回来）。
 */
import * as holdings from '../src/agent/holdings.js';
import * as scheduler from '../src/agent/scheduler.js';
import { collection } from '../src/agent/store.js';
import { isTradingDay } from '../src/agent/holidaysCN.js';
import { parseTencentQuote } from '../src/agent/marketQuote.js';
import { stockSymbol } from '../src/agent/stockKline.js';
import { TRADER_AGENT_ID } from '../src/agent/traderAgent.js';

const BJ = 8 * 3600_000;
const bjDate = (t) => new Date(t + BJ).toISOString().slice(0, 10);
const bjClock = (t) => new Date(t + BJ).toISOString().slice(11, 16);

/** 交易日 9:30–11:30、13:00–15:00（北京时间） */
export function inTradingSession(t = Date.now()) {
  if (!isTradingDay(bjDate(t))) return false;
  const c = bjClock(t);
  return (c >= '09:30' && c <= '11:30') || (c >= '13:00' && c <= '15:00');
}

async function fetchQuotes(symbols, { fetchImpl, signal }) {
  const response = await fetchImpl('https://qt.gtimg.cn/q=' + symbols.join(','), { signal });
  if (!response.ok) throw new Error(`腾讯行情 ${response.status}`);
  const bytes = await response.arrayBuffer();
  let text;
  try {
    text = new TextDecoder('gbk').decode(bytes);
  } catch {
    text = new TextDecoder().decode(bytes);
  }
  return Object.fromEntries(parseTencentQuote(text).map((row) => [row.symbol, row]));
}

/**
 * 查一次止损：返回这次发出的提醒
 * @param {{ now?: number, fetchImpl?: Function, notify: (n: { title: string, body: string }) => Promise<void>, kv?: object, force?: boolean }} o
 */
export async function checkStopLoss({ now = Date.now(), fetchImpl = (...a) => fetch(...a), notify, kv = collection('kv'), force = false, signal } = {}) {
  if (!force && !inTradingSession(now)) return [];
  const watched = (await holdings.list()).filter((h) => h.stop > 0);
  if (!watched.length) return [];
  const symbols = watched.map((h) => stockSymbol(h.code));
  const quotes = await fetchQuotes(symbols, { fetchImpl, signal });
  const date = bjDate(now);
  const sent = [];
  for (const h of watched) {
    const q = quotes[stockSymbol(h.code)];
    if (!q || !(q.price > 0) || q.price > h.stop) continue;
    const key = `stop-alert:${h.code}:${date}`;
    if ((await kv.get(key))?.sent) continue;
    const loss = h.cost > 0 ? (((q.price - h.cost) / h.cost) * 100).toFixed(1) : null;
    const notice = {
      title: `持仓跌破止损：${h.name || h.code}`,
      body: `${h.name || ''}（${h.code}）现价 ${q.price}，已跌破你设的止损价 ${h.stop}${loss !== null ? `，相对成本 ${h.cost} ${loss}%` : ''}。行情有延迟，仅供参考，买卖请自己决定。`
    };
    await notify(notice);
    await kv.put({ id: key, sent: true, at: now, price: q.price });
    sent.push({ code: h.code, price: q.price, stop: h.stop });
  }
  return sent;
}

/** 每 10 分钟最多查一次；查价失败只记日志，不影响定时任务 */
export function createStopWatcher({ notify, now = Date.now, everyMs = 10 * 60_000, fetchImpl } = {}) {
  let last = 0;
  return async function maybeCheck() {
    const t = now();
    if (t - last < everyMs || !inTradingSession(t)) return [];
    last = t;
    try {
      return await checkStopLoss({ now: t, notify, ...(fetchImpl && { fetchImpl }) });
    } catch (error) {
      console.warn('[止损提醒]', error?.message || error);
      return [];
    }
  };
}

export const CLOSE_SCHEDULE = Object.freeze({
  title: 'A股收盘复盘',
  prompt:
    '做今天的A股收盘复盘：先 get_market_overview 看四大指数收盘和外围；再 get_hot_sectors 看今天真正的主线；对照今天盘前早报的判断和候选股说清对错；用户有持仓时用 list_holdings，再用 run_market_script 一次批量看持仓股的收盘价、是否跌破止损价和20日线。最后写明天要注意什么。数字只用工具结果，结尾写一次“仅供参考，不构成投资建议”。',
  kind: 'tradingdays',
  time: '15:20',
  agentId: TRADER_AGENT_ID
});
const CLOSE_FLAG = 'stock-close-seeded';

/** @returns {Promise<object|null>} 这次新建的定时任务；建过就返回 null */
export async function seedStockClose({ kv = collection('kv') } = {}) {
  if ((await kv.get(CLOSE_FLAG))?.done) return null;
  const s = await scheduler.upsert({ ...CLOSE_SCHEDULE, unattended: false });
  await kv.put({ id: CLOSE_FLAG, done: true, scheduleId: s.id, at: Date.now() });
  return s;
}
