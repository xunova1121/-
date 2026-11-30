/**
 * A 股盘前早报（2026-11-30 用户：只做 A 股、8:45 推荐）：服务器第一次为某个账号初始化时，
 * 建一个“交易日 08:45”的定时任务，交给“A股交易员”智能体出早报；做完照常进通知（手机开着或后台待机时弹出）。
 * 只建一次：用户删掉或改时间后不再加回来、不覆盖。
 */
import * as scheduler from '../src/agent/scheduler.js';
import { collection } from '../src/agent/store.js';
import { TRADER_AGENT_ID } from '../src/agent/traderAgent.js';

export const MORNING_SCHEDULE = Object.freeze({
  title: 'A股盘前早报',
  prompt: '出一份今天的A股盘前早报：按早报格式写（一句话结论、外围要点、上一交易日情绪、今天关注的板块、2–3只候选个股的买点止损仓位、策略和风控、上次预测复盘和命中率），写完调用 record_market_call 记录今天的判断。',
  kind: 'tradingdays',
  time: '08:45',
  agentId: TRADER_AGENT_ID
});
const FLAG = 'stock-morning-seeded';

/** @returns {Promise<object|null>} 这次新建的定时任务；建过就返回 null */
export async function seedStockMorning({ kv = collection('kv') } = {}) {
  if ((await kv.get(FLAG))?.done) return null;
  const s = await scheduler.upsert({ ...MORNING_SCHEDULE, unattended: false });
  await kv.put({ id: FLAG, done: true, scheduleId: s.id, at: Date.now() });
  return s;
}
