import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStore } from '../server/fileStore.mjs';
import { useBackend } from '../src/agent/store.js';
import * as scheduler from '../src/agent/scheduler.js';
import { seedStockMorning, MORNING_SCHEDULE } from '../server/stockMorning.mjs';

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'morning-')); useBackend(createFileStore(root)); });
afterEach(() => { useBackend(null); fs.rmSync(root, { recursive: true, force: true }); });
// 测试进程的时区可能不是北京：按本地时间构造，和 nextRun 的算法一致（服务器启动时已把时区设成 Asia/Shanghai）
const local = (y, m, d, hh = 0, mm = 0) => new Date(y, m - 1, d, hh, mm).getTime();

describe('定时任务：交易日（A 股开市日）', () => {
  it('说“交易日 8:45”认得出；只在开市日跑，跳过周末、国庆长假和调休补班的周六', () => {
    expect(scheduler.parseWhen('每个交易日早上8:45')).toEqual({ kind: 'tradingdays', time: '08:45' });
    expect(scheduler.describe({ kind: 'tradingdays', time: '08:45' })).toBe('交易日 08:45');
    const s = { kind: 'tradingdays', time: '08:45' };
    expect(scheduler.nextRun(s, local(2026, 11, 27, 9, 0))).toBe(local(2026, 11, 30, 8, 45)); // 周五盘中 → 下周一
    expect(scheduler.nextRun(s, local(2026, 9, 30, 9, 0))).toBe(local(2026, 10, 8, 8, 45)); // 国庆 → 10月8日
    expect(scheduler.nextRun(s, local(2026, 10, 9, 9, 0))).toBe(local(2026, 10, 12, 8, 45)); // 10月10日周六补班不开市
  });
});

describe('A股盘前早报：服务器自动建一次', () => {
  it('第一次建好（交易日 08:45、交给 A股交易员）；再启动不重复建；用户删了不再加回来', async () => {
    const s = await seedStockMorning();
    expect(s).toMatchObject({ title: 'A股盘前早报', kind: 'tradingdays', time: '08:45', agentId: 'stock-trader', enabled: true });
    expect(s.prompt).toMatch(/record_market_call/);
    expect(await seedStockMorning()).toBeNull();
    expect((await scheduler.list()).length).toBe(1);
    await scheduler.remove(s.id);
    expect(await seedStockMorning()).toBeNull();
    expect(await scheduler.list()).toEqual([]);
    expect(MORNING_SCHEDULE.kind).toBe('tradingdays');
  });
});
