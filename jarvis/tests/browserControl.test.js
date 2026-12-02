import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createBrowser } from '../desktop/browser.mjs';
import { createBrowserTools, BROWSER_COMMIT } from '../src/agent/desktopTools.js';
import { taskToolCore } from '../src/agent/taskToolProfile.js';

// 2026-12-02 用户：PageAgent 可以给到未央吗 → 电脑版内置浏览器里操作网页；网页控制在隔离环境，密钥不进网页
function fakeElectron() {
  const calls = [];
  const listeners = {};
  const webContents = {
    loadURL: (u) => calls.push(['load', u]),
    isLoading: () => false,
    getURL: () => 'https://example.com/',
    getTitle: () => '示例',
    on: (ev, fn) => ((listeners[ev] ||= []).push(fn)),
    off: () => {},
    setWindowOpenHandler: () => {},
    navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack: () => {} },
    send: () => {},
    loadFile: () => {},
    executeJavaScriptInIsolatedWorld: async (world, [{ code }]) => {
      calls.push(['world', world, code.slice(0, 60)]);
      if (code === 'typeof globalThis.__weiyangPageControl') return calls.some((c) => c[0] === 'world' && c[2].startsWith('/*!')) ? 'object' : 'undefined';
      if (code.startsWith('globalThis.__weiyangPageControl[')) return { url: 'https://example.com/', title: '示例', content: '[0]<button >查询 />' };
      return undefined;
    }
  };
  class View { constructor() { this.webContents = { ...webContents }; } setBounds() {} }
  class Win { constructor() { this.contentView = { addChildView: () => {} }; } getContentSize() { return [1000, 800]; } on() {} show() {} isMinimized() { return false; } restore() {} focus() {} setTitle() {} }
  return { calls, deps: { BaseWindow: Win, WebContentsView: View, ipcMain: { on: () => {} }, shell: { openExternal: () => {} }, session: { fromPartition: () => ({}) }, here: path.resolve('desktop') } };
}

describe('电脑版内置浏览器操作网页', () => {
  it('打开网页后在隔离环境（world 1999）里注入一次控制代码、只认白名单动作；只开 http/https', async () => {
    const { calls, deps } = fakeElectron();
    const browser = createBrowser(deps);
    const state = await browser.control('open', { url: 'https://example.com' });
    expect(state.content).toContain('[0]');
    const worlds = calls.filter((c) => c[0] === 'world');
    expect(worlds.every((c) => c[1] === 1999)).toBe(true);
    expect(worlds.filter((c) => c[2].startsWith('/*!'))).toHaveLength(1); // 控制代码只注入一次
    await browser.control('state');
    expect(calls.filter((c) => c[0] === 'world' && c[2].startsWith('/*!'))).toHaveLength(1);
    await expect(browser.control('executeJavascript', { script: 'alert(1)' })).rejects.toThrow(/不支持/);
    await expect(browser.control('open', { url: 'file:///etc/passwd' })).rejects.toThrow(/http/);
  });

  it('点击：提交付款类按钮要确认；编号核对不上不点；普通按钮直接点', async () => {
    const done = [];
    const desktop = { invoke: async (op, { action, ...a }) => (action === 'label' ? { found: true, text: a.index === 1 ? '立即支付' : '查询', tag: 'button' } : (done.push([action, a]), { success: true, message: 'Clicked' })) };
    const click = createBrowserTools(desktop).find((t) => t.name === 'browser_click');
    expect(click.approval({ index: 0, label: '查询' })).toBeNull();
    expect(click.approval({ index: 1, label: '立即支付' }).title).toMatch(/立即支付/);
    expect(await click.run({ index: 1, label: '查询' })).toMatch(/对不上/);
    expect(await click.run({ index: 0, label: '查询' })).toMatch(/Clicked/);
    expect(done).toEqual([['click', { index: 0 }]]);
    expect(BROWSER_COMMIT.test('提交订单')).toBe(true);
    expect(BROWSER_COMMIT.test('下一页')).toBe(false);
  });

  it('说在网站上操作时，模型拿得到这几个工具', () => {
    const core = taskToolCore(null, '帮我在12306网站上查一下明天南京到上海的车次');
    expect(core.has('browser_open') && core.has('browser_click')).toBe(true);
  });

  it('打包文件与源码一致（含 PageAgent 的 MIT 许可说明）', () => {
    expect(execFileSync(process.execPath, ['scripts/build-page-control.mjs', '--check'], { encoding: 'utf8' })).toMatch(/一致/);
  });
});
