import { describe, it, expect, beforeEach, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { condenseScheduledReports } from '../src/agent/scheduledRun.js';

// 2026-12-02 用户：在“每日重点新闻”对话里聊家常，前面新闻里的人名事件连带整段上下文被审核拦下
const report = '**12月2日重点新闻简报**\n\n' + '某国领导人会谈，双方就跨境基础设施达成共识。'.repeat(60);
const history = [
  { role: 'user', content: '【这是定时任务「每日重点新闻」（每天 10:00）自动发起的……】\n请搜索并整理今天的重点新闻' },
  { role: 'assistant', content: report }
];

describe('定时任务简报：聊别的只带开头', () => {
  it('聊别的事：长简报只留开头并注明；追问简报内容照常带全文', () => {
    const short = condenseScheduledReports(history, '现在想法男孩叫徐景行');
    expect(short[1].content.length).toBeLessThan(400);
    expect(short[1].content).toMatch(/只留开头/);
    expect(short[0]).toBe(history[0]);
    expect(condenseScheduledReports(history, '第3条详细说说')[1].content).toBe(report);
    expect(condenseScheduledReports(history, '上面那条新闻的来源是哪')[1].content).toBe(report);
  });

  it('普通对话的长回答不动', () => {
    const normal = [{ role: 'user', content: '写一段介绍' }, { role: 'assistant', content: report }];
    expect(condenseScheduledReports(normal, '小未央')[1].content).toBe(report);
  });

  it('真实对话入口：发给模型的历史里不带整份简报', async () => {
    vi.resetModules();
    globalThis.indexedDB = new IDBFactory();
    const agent = await import('../src/agent/agent.js');
    let sent = null;
    const adapter = { async stream(o) { sent ??= o.messages; o.onText('在呢，长乐。'); return { text: '在呢，长乐。', toolCalls: [], stop: 'end_turn' }; } };
    await agent.runAgent({ adapter, model: 'm', history, userText: '小未央', tools: [], context: { dynamic: '测试', kbHits: [] }, emit: () => {}, quiet: true });
    const sentReport = sent.find((m) => m.role === 'assistant' && String(m.content).includes('重点新闻简报'));
    expect(String(sentReport.content).length).toBeLessThan(400); // 原文约 1300 字
    expect(JSON.stringify(sent)).toMatch(/只留开头/);
  });
});
