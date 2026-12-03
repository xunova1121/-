import { describe, it, expect, afterEach } from 'vitest';
import { createOpenAIAdapter, THINK_OFF } from '../src/llm/openai.js';
import { hedgeFor, HEDGE_MS, QUICK_HEDGE_MS } from '../src/agent/hedgedRequest.js';

const sse = (text) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const req = (model, effort) => ({ model, effort, system: ['s', ''], messages: [{ role: 'user', content: '你好' }], tools: [], onText: () => {} });

describe('日常对话关掉混合模型的思考（2026-11-30 手机连云服务器 + DeepSeek）', () => {
  it('DeepSeek 日常对话带关思考参数；要深想时不带；reasoner 和不认识的模型不带', async () => {
    const bodies = [];
    globalThis.fetch = async (_u, init) => { bodies.push(JSON.parse(init.body)); return sse('好'); };
    const ds = createOpenAIAdapter({ baseURL: 'https://api.deepseek.com/v1', apiKey: 'k' });
    await ds.stream(req('deepseek-v4-pro', 'low'));
    expect(bodies.at(-1)).toMatchObject(THINK_OFF);
    await ds.stream(req('deepseek-v4-pro', undefined));
    expect(bodies.at(-1).thinking).toBeUndefined();
    await ds.stream(req('deepseek-reasoner', 'low'));
    expect(bodies.at(-1).thinking).toBeUndefined();
    const other = createOpenAIAdapter({ baseURL: 'https://api.openai.com/v1', apiKey: 'k' });
    await other.stream(req('gpt-6.1', 'low'));
    expect(bodies.at(-1).thinking).toBeUndefined();
    expect(bodies.at(-1).enable_thinking).toBeUndefined();
    // 中转站上的千问：按型号认出来
    await createOpenAIAdapter({ baseURL: 'https://relay.example.com/v1', apiKey: 'k' }).stream(req('qwen3-max', 'low'));
    expect(bodies.at(-1).enable_thinking).toBe(false);
  });

  it('服务商不认关思考参数：去掉重试一次、记住，不影响回答', async () => {
    const bodies = [];
    globalThis.fetch = async (_u, init) => {
      const b = JSON.parse(init.body);
      bodies.push(b);
      if (b.thinking) return new Response('{"error":{"message":"Unrecognized request argument supplied: thinking"}}', { status: 400 });
      return sse('好');
    };
    const a = createOpenAIAdapter({ baseURL: 'https://glm-relay.example.com/v1', apiKey: 'k' });
    let out = '';
    await a.stream({ ...req('glm-5-picky', 'low'), onText: (d) => { out += d; } });
    expect(out).toBe('好');
    expect(bodies.map((b) => Boolean(b.thinking))).toEqual([true, false]);
    expect(bodies[1].reasoning_effort).toBe('low'); // 只去掉关思考参数，不连带去掉别的
    await a.stream(req('glm-5-picky', 'low'));
    expect(bodies.length).toBe(3);
    expect(bodies[2].thinking).toBeUndefined();
  });

  it('日常对话 5 秒没反应就同时问备用模型；要深想的仍等 10 秒', () => {
    expect(hedgeFor('low')).toBe(QUICK_HEDGE_MS);
    expect(QUICK_HEDGE_MS).toBe(5000);
    expect(hedgeFor(undefined)).toBe(HEDGE_MS);
    expect(HEDGE_MS).toBe(10_000);
  });
});
