import { describe, it, expect, beforeEach } from 'vitest';
import * as memory from '../src/agent/memory.js';
import { collection } from '../src/agent/store.js';
import { createTools } from '../src/agent/tools.js';

// 2026-12-02 用户：问“小宝出生叫什么名字来着”，未央摆出徐清越、徐未央两套，后来又改徐景行、徐景年，旧名字一直没作废
beforeEach(async () => {
  for (const c of ['memories', 'episodes', 'lessons', 'skills', 'events', 'sessions']) await collection(c).clear();
  await collection('kv').delete('core');
  memory.configureMemory({});
});

describe('记忆更正后作废旧说法', () => {
  const remember = () => createTools({}).find((t) => t.name === 'remember');

  it('用户亲口更正：点名的旧记忆移进归档，不再出现在上下文里，新记忆记下历史', async () => {
    const old1 = await memory.remember('用户的二胎如果是男孩，大名叫徐清越，小名栩栩', 'fact', { source: '用户明确指令经工具记录' });
    const old2 = await memory.remember('用户的二胎男孩叫徐景行', 'fact', { source: '用户明确指令经工具记录' });
    const out = await remember().run({ content: '用户的二胎如果是男孩，大名叫徐景年', category: 'fact', replaces: [old1.id, old2.id] }, { requestText: '说错了，是徐景年' });
    expect(out).toMatch(/已作废旧说法/);
    expect(out).toMatch(/徐清越/);
    const ctx = await memory.contextFor('小宝叫什么名字');
    const text = JSON.stringify(ctx.memories.map((m) => m.content));
    expect(text).toContain('徐景年');
    expect(text).not.toContain('徐清越');
    expect(text).not.toContain('徐景行');
    const archived = await collection('memories').get(old1.id);
    expect(archived.validTo).toBeTruthy();
    const all = await collection('memories').all();
    expect(all.find((m) => m.content.includes('徐景年')).history.map((h) => h.content).join()).toContain('徐清越');
  });

  it('不是用户在更正（模型自己推测）：不动已确认的旧记忆', async () => {
    const old = await memory.remember('用户的二胎如果是男孩，大名叫徐清越', 'fact', { source: '用户明确指令经工具记录' });
    await remember().run({ content: '用户的二胎男孩可能叫徐景年', category: 'fact', replaces: [old.id] }, { requestText: '景年好听吗' });
    expect((await collection('memories').get(old.id)).validTo).toBeFalsy();
  });
});
