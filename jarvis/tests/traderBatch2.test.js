import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStore } from '../server/fileStore.mjs';
import { useBackend, collection } from '../src/agent/store.js';
import * as holdings from '../src/agent/holdings.js';
import { createHoldingTools } from '../src/agent/holdings.js';
import { checkStopLoss, inTradingSession, seedStockClose, CLOSE_SCHEDULE } from '../server/stockStops.mjs';
import { createServerSchedules, notices } from '../server/serverSchedules.mjs';
import { createTraderTools } from '../src/agent/marketTrader.js';
import * as scheduler from '../src/agent/scheduler.js';

// 2026-12-02 用户“全部修改”：交易员第二批——收盘复盘、持仓止损提醒、批量脚本能查报价和持仓
let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader2-'));
  useBackend(createFileStore(root));
});
afterEach(() => {
  useBackend(null);
  fs.rmSync(root, { recursive: true, force: true });
});

const IN_SESSION = Date.parse('2026-12-02T02:15:00Z'); // 北京时间周三 10:15
const quoteText = (price) => `v_sh600519="1~MOUTAI~600519~${price}~1400.00~1401~1~1~1~${price}~1~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261202101500~-50~-3.5~1405~1340~1";`;
const fetchAt = (price) => async () => new Response(quoteText(price));

describe('持仓止损', () => {
  beforeEach(async () => {
    await holdings.record({ action: 'buy', code: '600519', name: '贵州茅台', shares: 100, price: 1400, date: '2026-11-20' }, IN_SESSION);
  });

  it('能设止损价，持仓描述里带上', async () => {
    const tool = createHoldingTools().find((t) => t.name === 'record_holding');
    expect(await tool.run({ action: 'stop', code: '600519', stop: 1350 })).toMatch(/已设止损价/);
    expect(holdings.describeHolding((await holdings.list())[0])).toMatch(/止损价 1350/);
  });

  it('盘中跌破才提醒，同一只一天只提醒一次；没跌破、不在开盘时间都不提醒', async () => {
    await holdings.record({ action: 'stop', code: '600519', stop: 1350 }, IN_SESSION);
    const sent = [];
    const notify = async (n) => sent.push(n);
    expect(await checkStopLoss({ now: IN_SESSION, fetchImpl: fetchAt(1380), notify })).toEqual([]);
    expect(await checkStopLoss({ now: IN_SESSION, fetchImpl: fetchAt(1340), notify })).toHaveLength(1);
    expect(sent[0].title).toMatch(/跌破止损/);
    expect(sent[0].body).toMatch(/现价 1340.*止损价 1350.*仅供参考/);
    expect(await checkStopLoss({ now: IN_SESSION + 600_000, fetchImpl: fetchAt(1330), notify })).toEqual([]); // 当天不再重复
    expect(inTradingSession(Date.parse('2026-12-02T04:30:00Z'))).toBe(false); // 12:30 午休
    expect(inTradingSession(Date.parse('2026-12-06T02:15:00Z'))).toBe(false); // 周日
    expect(await checkStopLoss({ now: Date.parse('2026-12-02T08:00:00Z'), fetchImpl: fetchAt(1300), notify })).toEqual([]); // 16:00 收盘后
  });

  it('服务器定时器盘中查价，跌破就进手机通知，不调模型', async () => {
    await holdings.record({ action: 'stop', code: '600519', stop: 1350 }, IN_SESSION);
    let started = 0;
    const schedules = createServerSchedules({ runner: { start: async () => { started++; return { id: 'x' }; }, get: () => null, events: () => [], edit: async () => {} }, now: () => IN_SESSION, stopFetch: fetchAt(1340) });
    await schedules.tick();
    expect(started).toBe(0);
    expect((await notices(0)).some((n) => n.kind === 'stop_loss' && /跌破止损/.test(n.title))).toBe(true);
  });
});

describe('收盘复盘与批量脚本', () => {
  it('交易日 15:20 收盘复盘只建一次，交给交易员', async () => {
    const s = await seedStockClose({ kv: collection('kv') });
    expect(s).toMatchObject({ title: 'A股收盘复盘', kind: 'tradingdays', time: '15:20', agentId: CLOSE_SCHEDULE.agentId });
    expect(await seedStockClose({ kv: collection('kv') })).toBeNull();
    expect((await scheduler.list()).filter((x) => x.title === 'A股收盘复盘')).toHaveLength(1);
  });

  it('批量脚本能查实时报价和用户持仓（含止损价）', async () => {
    await holdings.record({ action: 'buy', code: '600519', name: '贵州茅台', shares: 100, price: 1400 }, IN_SESSION);
    await holdings.record({ action: 'stop', code: '600519', stop: 1350 }, IN_SESSION);
    const tool = createTraderTools({ fetchImpl: async () => new Response(quoteText(1340)) }).find((t) => t.name === 'run_market_script');
    const out = JSON.parse(
      await tool.run({
        code: `const mine = await api.holdings(); const q = await api.quote({ codes: mine.map((h) => h.code) });
        return mine.map((h) => ({ code: h.code, price: q['sh' + h.code].price, broke: q['sh' + h.code].price <= h.stop }));`
      })
    );
    expect(out.result).toEqual([{ code: '600519', price: 1340, broke: true }]);
  });
});
