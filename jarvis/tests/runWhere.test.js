import { describe, it, expect } from 'vitest';
import { runsHere, createRunPlaceStore } from '../src/core/runPlace.js';

// 2026-12-03 用户：PC 能否在对话框里点一下就是本地，默认是服务器；手机版也是这个原则
describe('输入框选“在哪做”：服务器（默认）/ 本机', () => {
  it('没连服务器：本来就在本机做，不算“本机转接”', () => {
    expect(runsHere({ server: false, canLocal: true, chosenLocal: true, computerKind: 'files', desktop: true })).toBe(false);
  });
  it('连着服务器、默认服务器：普通聊天交给服务器；电脑版要动电脑的事仍自动留在本机', () => {
    expect(runsHere({ server: true, canLocal: true, chosenLocal: false, computerKind: null, desktop: true })).toBe(false);
    expect(runsHere({ server: true, canLocal: true, chosenLocal: false, computerKind: 'browser', desktop: true })).toBe(true);
    expect(runsHere({ server: true, canLocal: true, chosenLocal: false, computerKind: null, desktop: false })).toBe(false);
  });
  it('选了本机：电脑版和手机 App 的任何事都在本机做', () => {
    expect(runsHere({ server: true, canLocal: true, chosenLocal: true, computerKind: null, desktop: true })).toBe(true);
    expect(runsHere({ server: true, canLocal: true, chosenLocal: true, computerKind: null, desktop: false })).toBe(true);
    expect(runsHere({ server: true, canLocal: false, chosenLocal: true, computerKind: null, desktop: false })).toBe(false);
  });
  it('按对话记住，新对话默认服务器；存储坏了或存不了也不出错', () => {
    const data = {};
    const storage = { getItem: (k) => data[k] ?? null, setItem: (k, v) => (data[k] = v) };
    const store = createRunPlaceStore(storage);
    expect(store.isLocal('a')).toBe(false);
    store.set('a', true);
    expect(store.isLocal('a')).toBe(true);
    expect(store.isLocal('b')).toBe(false);
    store.set('a', false);
    expect(store.isLocal('a')).toBe(false);
    for (let i = 0; i < 400; i++) store.set(`s${i}`, true);
    expect(JSON.parse(Object.values(data)[0]).length).toBe(300);
    data['jarvis.runLocal.v1'] = '{坏的';
    expect(store.isLocal('a')).toBe(false);
    const broken = createRunPlaceStore({ getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } });
    expect(() => broken.set('a', true)).not.toThrow();
    expect(broken.isLocal('a')).toBe(false);
    expect(createRunPlaceStore(null).isLocal('a')).toBe(false);
  });
});
