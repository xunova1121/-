import { describe, it, expect, beforeEach, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { isCannedRefusal, mayBeRefusal, REFUSAL_GIVE_UP } from '../src/agent/cannedRefusal.js';

// 2026-12-02 用户：每日重点新闻对话里“小未央”“为啥”“现在想法男孩叫徐景行”，连着 1.5 秒回“抱歉，我无法回答这个问题”——
// 服务商内容审核把整段上下文拦了，却伪装成一句正常回答，未央原样显示了
describe('认出服务商的客套拒答', () => {
  it('几种说法都认得出；正常回答不误判', () => {
    for (const t of ['抱歉，我无法回答这个问题。', '您的问题我无法回答。', '抱歉，您的问题我无法识别。', '你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。']) expect(isCannedRefusal(t)).toBe(true);
    for (const t of ['在呢，长乐。', '抱歉，刚才那几条是故障，现在可以聊了。', '我不能确定，但可以帮你查一下明天的天气，你要哪个城市？', '好的']) expect(isCannedRefusal(t)).toBe(false);
  });

  it('回答开头像拒答才先攒着，正常开头立刻显示', () => {
    expect(mayBeRefusal('抱歉')).toBe(true);
    expect(mayBeRefusal('长乐，')).toBe(false);
    expect(mayBeRefusal('我先整理资料。')).toBe(false); // 开头是“我”但不是拒答，马上显示（工具调用前的这句话不能被攒住）
    expect(mayBeRefusal('我')).toBe(true);
    expect(mayBeRefusal('您的问')).toBe(true);
    expect(mayBeRefusal('我查了一下今天的赛程，一共有二十三场比赛，其中十五场已经完场，八场延期。')).toBe(false);
  });
});

describe('拒答后的补救', () => {
  let agent;
  beforeEach(async () => {
    vi.resetModules();
    globalThis.indexedDB = new IDBFactory();
    agent = await import('../src/agent/agent.js');
  });
  const ctx = { dynamic: '测试', kbHits: [] };
  const say = (text, calls) => ({
    kind: 'openai',
    async stream(o) {
      calls?.push(o);
      o.onText(text);
      return { text, toolCalls: [], stop: 'end_turn' };
    }
  });
  const run = async (opts) => {
    const shown = [];
    const events = [];
    const out = await agent.runAgent({ model: 'm', history: [], userText: '小未央', tools: [], context: ctx, quiet: true, emit: (e) => { events.push(e); if (e.type === 'text') shown.push(e.delta); }, ...opts });
    return { out, shown: shown.join(''), events };
  };

  it('主模型拒答：不显示那句话，换备用模型答', async () => {
    const { out, shown, events } = await run({ adapter: say('抱歉，我无法回答这个问题。'), fallbacks: [{ adapter: say('在呢，长乐。'), model: 'backup' }] });
    expect(shown).toBe('在呢，长乐。');
    expect(shown).not.toMatch(/无法回答/);
    expect(out.text).toBe('在呢，长乐。');
    expect(events.some((e) => e.type === 'fallback' && /内容审核/.test(e.reason))).toBe(true);
  });

  it('没有备用模型：去掉较早的对话再试一次', async () => {
    const calls = [];
    let n = 0;
    const adapter = {
      kind: 'openai',
      async stream(o) {
        calls.push(o.messages.length);
        const text = ++n === 1 ? '您的问题我无法回答。' : '在呢，长乐。';
        o.onText(text);
        return { text, toolCalls: [], stop: 'end_turn' };
      }
    };
    const history = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: i === 1 ? '今日新闻：某国领导人会谈……' : `第${i}句` }));
    const { shown } = await run({ adapter, history });
    expect(shown).toBe('在呢，长乐。');
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBeLessThan(calls[0]);
  });

  it('怎么都被拦：说实话，建议新开对话，不回一句“无法回答”就完', async () => {
    const { out, shown } = await run({ adapter: say('抱歉，我无法回答这个问题。'), fallbacks: [{ adapter: say('抱歉，您的问题我无法识别。'), model: 'backup' }] });
    expect(shown).toBe(REFUSAL_GIVE_UP);
    expect(out.refused).toBe(true);
    expect(shown).toMatch(/内容审核/);
    expect(shown).toMatch(/新开一个对话/);
  });

  it('正常回答照常显示，开头像拒答的长回答也不受影响', async () => {
    const text = '我查了一下今天的赛程，一共有二十三场比赛，其中十五场已经完场，八场延期，晚上还有两场亚冠。';
    const { shown } = await run({ adapter: say(text) });
    expect(shown).toBe(text);
  });
});
