import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runToolScript } from '../src/agent/toolScript.js';
import { createTraderTools, TRADER_TOOLS } from '../src/agent/marketTrader.js';
import { TRADER_AGENT } from '../src/agent/traderAgent.js';
import { createFileStore } from '../server/fileStore.mjs';
import { useBackend } from '../src/agent/store.js';
import { SERVER_DEPS } from '../scripts/serverDeps.mjs';

// Code Mode 试点（2026-12-01 用户同意在交易员批量选股上试）：模型写一段程序，在隔离环境里连着查、筛选，一次交回结果
describe('批量查询脚本的隔离环境', () => {
  const quote = (stock) => async () => {
    await new Promise((r) => setTimeout(r, 20));
    return JSON.stringify({ symbol: stock, price: Number(String(stock).slice(-2)), ma20: 50 });
  };
  const functions = { technicals: ({ stock }) => quote(stock)() };

  it('连着查多只、按条件筛选，只交回筛选结果；记下每次查询', async () => {
    const out = await runToolScript(
      `const rows = await Promise.all(['300301','300360','300390'].map((s) => api.technicals({ stock: s })));
       console.log('查了', rows.length);
       return rows.filter((r) => r.price > r.ma20).map((r) => r.symbol);`,
      { functions }
    );
    expect(out.result).toEqual(['300360', '300390']);
    expect(out.calls).toHaveLength(3);
    expect(out.logs).toEqual(['查了 3']);
  });

  it('里面碰不到服务器：没有 process、require、fetch、文件', async () => {
    const out = await runToolScript('return [typeof process, typeof require, typeof fetch, typeof XMLHttpRequest, typeof importScripts]', { functions });
    expect(out.result).toEqual(['undefined', 'undefined', 'undefined', 'undefined', 'undefined']);
    await expect(runToolScript('return await import("node:fs")', { functions })).rejects.toThrow();
  });

  it('同时最多 4 个查询，最多查 maxCalls 次', async () => {
    let active = 0;
    let peak = 0;
    const slow = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return '1';
    };
    await runToolScript('await Promise.all(Array.from({ length: 10 }, () => api.slow())); return 1', { functions: { slow } });
    expect(peak).toBe(4);
    await expect(runToolScript('for (let i = 0; i < 5; i++) await api.slow(); return 1', { functions: { slow }, maxCalls: 3 })).rejects.toThrow(/上限 3 次/);
  });

  it('死循环、语法错、脚本报错、没有的查询都给明确提示；出错后下次照样能用', async () => {
    await expect(runToolScript('while (true) {}', { functions, timeoutMs: 1000 })).rejects.toMatchObject({ code: 'TOOL_SCRIPT' });
    await expect(runToolScript('return (', { functions })).rejects.toThrow(/语法错误/);
    await expect(runToolScript('throw new Error("坏了")', { functions })).rejects.toThrow(/坏了/);
    await expect(runToolScript('return await api.nope()', { functions })).rejects.toThrow(/脚本出错/);
    expect((await runToolScript('return 42', { functions })).result).toBe(42);
  });

  it('查询还在路上时超时或用户停止，也能及时退出', async () => {
    const hang = () => new Promise(() => {});
    await expect(runToolScript('return await api.hang()', { functions: { hang }, timeoutMs: 600 })).rejects.toMatchObject({ code: 'TOOL_SCRIPT_TIMEOUT' });
    const control = new AbortController();
    setTimeout(() => control.abort(), 200);
    await expect(runToolScript('return await api.hang()', { functions: { hang }, signal: control.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('返回内容太长要求只交回筛选结果', async () => {
    await expect(runToolScript('return "x".repeat(70000)', { functions })).rejects.toThrow(/太长/);
  });
});

describe('交易员的批量选股脚本', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-script-'));
    useBackend(createFileStore(root));
  });
  afterEach(() => {
    useBackend(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 日K用 2026-11-30 新浪真实样本（20 日线约 30.99），最新价按代码给：300339=41、000001=25、600519=35
  const kline = fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/trader/sina-kline-sz300339.json'), 'utf8');
  const prices = { sz300339: 41, sz000001: 25, sh600519: 35 };
  const fetchImpl = async (url) => {
    if (url.includes('getKLineData')) return new Response(kline);
    if (url.includes('qt.gtimg.cn')) {
      const codes = decodeURIComponent(url.split('q=')[1]).split(',');
      return new Response(codes.map((c) => `v_${c}="51~股票${c.slice(-4)}~${c.slice(2)}~${prices[c]}~40.00~40.10~1~1~1~${prices[c]}~1~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261201091500~1~1~${prices[c]}~${prices[c]}~1";`).join('\n'));
    }
    return new Response('', { status: 502 });
  };

  it('一段程序查完 3 只、筛出站上 20 日线的，按幅度排序；进度里能看到查了几次', async () => {
    const tool = createTraderTools({ fetchImpl, now: () => Date.parse('2026-12-01T02:00:00Z') }).find((t) => t.name === 'run_market_script');
    const progress = [];
    const out = JSON.parse(
      await tool.run(
        {
          code: `const list = ['300339', '000001', '600519'];
          const rows = await Promise.all(list.map((s) => api.technicals({ stock: s })));
          return rows.filter((r) => r.price > r.technicals.ma.ma20).sort((a, b) => b.price - a.price).map((r) => ({ symbol: r.symbol, price: r.price }));`
        },
        { progress: (t) => progress.push(t) }
      )
    );
    expect(out.result).toEqual([
      { symbol: 'sz300339', price: 41 },
      { symbol: 'sh600519', price: 35 }
    ]);
    expect(out.queries).toBe(3);
    expect(out.failedQueries).toBe(0);
    expect(progress.at(-1)).toMatch(/已查 3 次/);
  });

  it('只开放三个只读查询：不能借脚本记录判断、下单或调别的工具', async () => {
    const tool = createTraderTools({ fetchImpl }).find((t) => t.name === 'run_market_script');
    await expect(tool.run({ code: 'return await api.record({ call: "看多" })' })).rejects.toThrow(/脚本出错/);
    expect(tool.description).toMatch(/api\.technicals/);
  });

  it('交易员能用到它；服务器安装包带上沙箱依赖', () => {
    expect(TRADER_TOOLS).toContain('run_market_script');
    expect(TRADER_AGENT.tools).toContain('run_market_script');
    expect(TRADER_AGENT.prompt).toMatch(/run_market_script/);
    expect(SERVER_DEPS).toEqual(expect.arrayContaining(['quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync']));
  });
});
