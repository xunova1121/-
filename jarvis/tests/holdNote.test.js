import { describe, it, expect } from 'vitest';
import { runAgent, HOLD_NOTE } from '../src/agent/agent.js';

const ctx = { memory: '', lessons: [], skills: [], summary: null, dynamic: '' };

describe('答案扣住核对时告诉用户在干什么（2026-11-30 手机上觉得慢）', () => {
  it('要先核对的回答：第一段文字到时发一次“正在核对”，核对完照常显示', async () => {
    const events = [];
    const adapter = { async stream({ onText }) { onText('南京今天多云，'); onText('8～15℃。'); return { text: '南京今天多云，8～15℃。', toolCalls: [], stop: 'end_turn' }; } };
    const r = await runAgent({ adapter, model: 'm', history: [], userText: '南京今天天气', tools: [], context: ctx, quiet: true, emit: (e) => events.push(e) });
    const notes = events.filter((e) => e.type === 'tool_progress' && e.id === 'answer-check');
    expect(notes).toHaveLength(1); // 每轮模型输出只提示一次
    expect(notes[0].text).toBe(HOLD_NOTE);
    const noteAt = events.indexOf(notes[0]);
    const firstText = events.findIndex((e) => e.type === 'text');
    expect(firstText === -1 || noteAt < firstText).toBe(true);
    expect(r.text).toContain('8～15℃');
  });

  it('不扣留的普通聊天不发这条提示', async () => {
    const events = [];
    const adapter = { async stream({ onText }) { onText('你好呀！'); return { text: '你好呀！', toolCalls: [], stop: 'end_turn' }; } };
    await runAgent({ adapter, model: 'm', history: [], userText: '你好', tools: [], context: ctx, quiet: true, emit: (e) => events.push(e) });
    expect(events.some((e) => e.id === 'answer-check')).toBe(false);
  });
});
