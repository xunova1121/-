import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStore } from '../server/fileStore.mjs';
import { useBackend } from '../src/agent/store.js';
import { isTradingDay, lastTradingDay } from '../src/agent/holidaysCN.js';
import {
  parseTencentExtra, scoreGlobal, parseSinaBoards, parseEastBoards, summarizeLimitUp, computeTechnicals, parseKlineRows,
  judgeCall, isStale, createTraderTools, TRADER_TOOLS, beijingDate
} from '../src/agent/marketTrader.js';

// 样本是 2026-11-30 从腾讯、新浪、东方财富真实接口取下来的原文
const FX = path.resolve(import.meta.dirname, 'fixtures/trader');
const read = (name) => fs.readFileSync(path.join(FX, name), 'utf8');
const NOW = Date.parse('2026-12-01T00:45:00Z'); // 北京时间 2026-12-01 08:45（周二，交易日）

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-')); useBackend(createFileStore(root)); });
afterEach(() => { useBackend(null); fs.rmSync(root, { recursive: true, force: true }); });

describe('交易日', () => {
  it('周末、法定假日不开市；调休补班的周末交易所也不开市', () => {
    expect(isTradingDay('2026-11-30')).toBe(true); // 周一
    expect(isTradingDay('2026-11-29')).toBe(false); // 周日
    expect(isTradingDay('2026-10-05')).toBe(false); // 国庆
    expect(isTradingDay('2026-10-10')).toBe(false); // 周六补班，股市照样休市
    expect(lastTradingDay('2026-11-30', { includeSelf: false })).toBe('2026-11-27');
    expect(lastTradingDay('2026-10-08')).toBe('2026-10-08');
    expect(lastTradingDay('2026-10-07')).toBe('2026-09-30');
  });
});

describe('外围行情与打分', () => {
  it('腾讯简要行情和期货格式都能读出来', () => {
    const rows = parseTencentExtra(read('tencent-global.txt'));
    expect(rows.s_sh000001).toMatchObject({ name: '上证指数', price: 3674.49, changePct: 1.89 });
    expect(rows.hf_CL).toMatchObject({ name: '纽约原油', price: 84.33, changePct: 1.51, time: '2026-11-30 17:57:04' });
    expect(rows.hf_CL.prevClose).toBeCloseTo(83.08);
  });

  it('打分按固定规则：美股、中概、A50、VIX、美元、人民币各自加减分，理由写清楚', () => {
    const up = scoreGlobal({ dji: { changePct: 1.2 }, ixic: { changePct: 2.3 }, spx: { changePct: 1.6 }, kweb: { changePct: 4.4 }, pgj: { changePct: 3 }, a50: { changePct: 0.6 } });
    expect(up).toMatchObject({ score: 6, label: '偏多', used: 3 });
    expect(up.reasons.join('\n')).toMatch(/中概股/);
    const down = scoreGlobal({ dji: { changePct: -1.5 }, ixic: { changePct: -2 }, spx: { changePct: -1.8 }, vix: { price: 31, changePct: 25 }, dxy: { changePct: 0.7 } });
    expect(down.score).toBe(-2 - 2 - 1 - 1);
    expect(down.label).toBe('偏空');
    expect(scoreGlobal({ dji: { changePct: 0.1 } }).label).toBe('数据不足');
    expect(scoreGlobal({ dji: { changePct: 0.1 }, kweb: { changePct: 0 }, crude: { changePct: -4 } }).notes.join()).toMatch(/石油/);
  });

  it('行情时间太旧算过期（腾讯的 VIX 停在 9 月不更新）', () => {
    expect(isStale('2026-09-15 09:30:00', NOW)).toBe(true);
    expect(isStale('2026-11-27 13:38:45', NOW, 9)).toBe(false);
    expect(isStale(null, NOW)).toBe(false);
  });
});

describe('板块与涨停池', () => {
  it('新浪板块：名称、涨跌幅、领涨股', () => {
    const rows = parseSinaBoards(read('sina-industry.txt'));
    expect(rows.length).toBeGreaterThan(5);
    expect(rows[0]).toMatchObject({ name: '玻璃行业', changePct: 4.83, leader: '*ST华鹏', count: 19 });
  });

  it('东方财富板块：涨跌幅、主力净流入、领涨股', () => {
    const text = JSON.stringify({ data: { diff: [{ f12: 'BK1036', f14: '半导体', f3: 3.2, f62: 1.5e9, f104: 120, f105: 10, f128: '某某科技', f136: 10.01 }, { f12: 'BK0001', f14: '-', f3: '-' }] } });
    expect(parseEastBoards(text)).toEqual([{ code: 'BK1036', name: '半导体', changePct: 3.2, mainNetInflow: 1.5e9, up: 120, down: 10, leader: '某某科技', leaderPct: 10.01 }]);
  });

  it('涨停池：家数、连板梯队、涨停最多的行业、连板龙头（按连板数、封板早晚排）', () => {
    const r = summarizeLimitUp(read('eastmoney-zt-pool.json'));
    expect(r.date).toBe('2026-11-30');
    expect(r.total).toBe(40);
    expect(r.highest).toBeGreaterThanOrEqual(2);
    expect(Object.values(r.ladder).reduce((a, b) => a + b, 0)).toBe(40);
    expect(r.leaders[0].boards).toBe(r.highest);
    expect(r.leaders[0].firstSealed).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(r.topIndustries[0].count).toBeGreaterThanOrEqual(r.topIndustries.at(-1).count);
    expect(summarizeLimitUp({ data: null })).toMatchObject({ total: 0, highest: 0 });
  });
});

describe('技术指标', () => {
  it('用真实日K算：均线、MACD、RSI、量比、支撑压力、趋势都在合理范围', () => {
    const bars = parseKlineRows(read('sina-kline-sz300339.json'), 'sina');
    const t = computeTechnicals(bars);
    expect(t.close).toBe(bars.at(-1).close);
    expect(t.ma.ma5).toBeCloseTo(bars.slice(-5).reduce((a, b) => a + b.close, 0) / 5, 2);
    expect(t.rsi14).toBeGreaterThanOrEqual(0);
    expect(t.rsi14).toBeLessThanOrEqual(100);
    expect(t.support20).toBeLessThanOrEqual(t.close);
    expect(t.resistance20).toBeGreaterThanOrEqual(t.support20);
    expect(['金叉', '死叉', 'DIF在DEA上方', 'DIF在DEA下方']).toContain(t.macd.signal);
    expect(t.volumeRatio).toBeGreaterThan(0);
  });

  it('一路上涨：多头排列、RSI 超买、MACD 在上方；一路下跌反过来', () => {
    const mk = (f) => Array.from({ length: 80 }, (_, i) => ({ date: `d${i}`, open: f(i), high: f(i) * 1.01, low: f(i) * 0.99, close: f(i), volume: 1000 }));
    const up = computeTechnicals(mk((i) => 10 + i * 0.2));
    expect(up.trend).toMatch(/多头/);
    expect(up.rsi14).toBe(100);
    expect(up.rsiNote).toBe('超买');
    expect(up.macd.dif).toBeGreaterThan(0);
    const down = computeTechnicals(mk((i) => 40 - i * 0.2));
    expect(down.trend).toMatch(/空头/);
    expect(down.rsi14).toBe(0);
    expect(() => computeTechnicals(mk((i) => 10).slice(0, 20))).toThrow(/不足30条/);
  });
});

describe('工具：取数、预测记录与复盘', () => {
  const quoteText = (index, stock) => `v_s_sh000001="1~上证指数~000001~${index}~0~0.50~1~1~~1~ZS~";\nv_sz300339="51~润和软件~300339~${stock}~40.00~40.10~1~1~1~${stock}~1~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261201091500~1~1~${stock}~${stock}~1";`;
  const fake = (index, stock) => async (url) => {
    if (url.includes('qt.gtimg.cn')) return new Response(quoteText(index, stock));
    return new Response('', { status: 502 });
  };

  it('四个工具都在，名字和文档一致', () => {
    expect(createTraderTools({}).map((t) => t.name)).toEqual(TRADER_TOOLS);
  });

  it('记下判断 → 第二天早报自动复盘：大盘对错、个股涨跌、是否跌破止损、累计命中率', async () => {
    let now = Date.parse('2026-11-30T01:00:00Z');
    let fetchImpl = fake(3600, 41.0);
    const tools = () => createTraderTools({ now: () => now, fetchImpl });
    const record = tools().find((t) => t.name === 'record_market_call');
    const saved = JSON.parse(await record.run({ call: '偏多', reason: '外围大涨', picks: [{ stock: '300339', stop: 39.5, buyZone: '40.5-41.2' }] }));
    expect(saved).toMatchObject({ saved: true, date: '2026-11-30', call: '偏多', indexPrice: 3600 });
    expect(saved.picks[0]).toMatchObject({ name: '润和软件', refPrice: 41 });

    now = NOW;
    fetchImpl = fake(3672, 39.0);
    const overview = JSON.parse(await tools().find((t) => t.name === 'get_market_overview').run({}));
    expect(overview.date).toBe('2026-12-01');
    expect(overview.tradingDay).toBe(true);
    expect(overview.review.last).toMatchObject({ date: '2026-11-30', call: '偏多', indexPct: 2, right: true });
    expect(overview.review.last.picks[0]).toMatchObject({ name: '润和软件', pct: -4.88, stopHit: true });
    expect(overview.review.stats).toMatchObject({ reviewed: 1, right: 1, hitRate: 100 });
    // 东方财富那几项取不到：标 missing、写进 failedSources，不编数字
    expect(overview.global.find((g) => g.name === '富时A50期货')).toEqual({ name: '富时A50期货', missing: true });
    expect(overview.failedSources.join()).toMatch(/富时A50期货/);
    // 同一条不会重复复盘
    const again = JSON.parse(await tools().find((t) => t.name === 'get_market_overview').run({}));
    expect(again.review.last).toBeNull();
    expect(again.review.stats.reviewed).toBe(1);
  });

  it('判断对错的规则', () => {
    expect(judgeCall('偏多', 0.3)).toBe(true);
    expect(judgeCall('略偏空', 0.3)).toBe(false);
    expect(judgeCall('中性', -0.4)).toBe(true);
    expect(judgeCall('中性', 1.2)).toBe(false);
    expect(judgeCall('偏多', null)).toBeNull();
  });

  it('板块全部取不到时明确报错，不返回空排行', async () => {
    const sectors = createTraderTools({ now: () => NOW, fetchImpl: async () => new Response('', { status: 502 }) }).find((t) => t.name === 'get_hot_sectors');
    await expect(sectors.run({})).rejects.toMatchObject({ code: 'NO_MARKET_DATA' });
  });

  it('盘前（9:30 前）涨停池看上一交易日', async () => {
    const urls = [];
    const fetchImpl = async (url) => { urls.push(url); return url.includes('push2ex') ? new Response(read('eastmoney-zt-pool.json')) : new Response('', { status: 502 }); };
    const sectors = createTraderTools({ now: () => NOW, fetchImpl }).find((t) => t.name === 'get_hot_sectors');
    const r = JSON.parse(await sectors.run({}));
    expect(urls.find((u) => u.includes('push2ex'))).toMatch(/date=20261130/);
    expect(r.limitUp.total).toBe(40);
    expect(beijingDate(NOW)).toBe('2026-12-01');
  });
});

describe('A股交易员智能体和工具路由', async () => {
  const { TRADER_AGENT } = await import('../src/agent/traderAgent.js');
  const { validateProfile, ALL_BUILTIN_AGENTS } = await import('../src/agent/agentProfiles.js');
  const { createTools } = await import('../src/agent/tools.js');
  const { taskToolCore, TRADING_REQUEST } = await import('../src/agent/taskToolProfile.js');
  const { agentSkill } = await import('../src/agent/agentSkills.js');

  it('智能体合法、在目录里、用到的工具都已实现、带专业方法', () => {
    expect(validateProfile(TRADER_AGENT)).toEqual(TRADER_AGENT);
    expect(ALL_BUILTIN_AGENTS.map((a) => a.id)).toContain('stock-trader');
    const names = createTools({}).map((t) => t.name);
    for (const n of TRADER_AGENT.tools.filter((n) => !['web_search', 'fetch_url'].includes(n))) expect(names, n).toContain(n);
    expect(TRADER_AGENT.prompt).toMatch(/止损/);
    expect(TRADER_AGENT.prompt).toMatch(/record_market_call/);
    expect(agentSkill(TRADER_AGENT)).toMatch(/主线三重合/);
  });

  it('炒股决策类问题带上交易员工具；只查个价不带', () => {
    for (const q of ['出一份今天的A股盘前早报', '现在主线板块是什么', '帮我看看300339能不能买', '明天大盘会涨吗', '我的持仓该怎么操作']) {
      expect(TRADING_REQUEST.test(q), q).toBe(true);
      expect(taskToolCore({}, q).has('get_market_overview'), q).toBe(true);
    }
    expect(TRADING_REQUEST.test('茅台股价多少')).toBe(false);
    expect(taskToolCore({}, '茅台股价多少').has('get_market_overview')).toBe(false);
    expect(taskToolCore({}, '茅台股价多少').has('get_market_quote')).toBe(true);
  });
});
