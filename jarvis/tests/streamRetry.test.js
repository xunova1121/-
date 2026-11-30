import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServerClient, STREAM_RETRY_MS } from '../src/core/serverClient.js';

const orig = globalThis.localStorage;
afterEach(() => { globalThis.localStorage = orig; vi.useRealTimers(); });
const memory = () => { const store = new Map(); return { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }; };
const client = () => createServerClient({ base: 'https://s.example.com', token: 't', fetchImpl: async () => new Response('') });

describe('手机断一次流不再一整天都走分批响应（2026-11-30）', () => {
  it('10 分钟内不再试，过了 10 分钟自动重新边收边显示', () => {
    vi.useFakeTimers({ now: new Date('2026-11-30T08:00:00Z') });
    globalThis.localStorage = memory();
    const c = client();
    expect(c.streaming).toBe(true);
    expect(c.streamFailed()).toBe(true);
    expect(c.streaming).toBe(false);
    expect(client().streaming).toBe(false); // 新开 App 也记得
    vi.setSystemTime(Date.now() + STREAM_RETRY_MS - 1000);
    expect(c.streaming).toBe(false);
    vi.setSystemTime(Date.now() + 2000);
    expect(c.streaming).toBe(true);
    expect(client().streaming).toBe(true);
    expect(STREAM_RETRY_MS).toBeLessThanOrEqual(10 * 60_000);
  });

  it('再次失败重新计时；网络恢复时立刻重试', () => {
    vi.useFakeTimers({ now: new Date('2026-11-30T08:00:00Z') });
    globalThis.localStorage = memory();
    const listeners = {};
    const add = globalThis.addEventListener;
    globalThis.addEventListener = (type, fn) => { listeners[type] = fn; };
    try {
      const c = client();
      c.streamFailed();
      expect(c.streaming).toBe(false);
      listeners.online?.();
      expect(c.streaming).toBe(true);
      expect(c.streamFailed()).toBe(true);
      expect(c.streaming).toBe(false);
    } finally {
      globalThis.addEventListener = add;
    }
  });
});
