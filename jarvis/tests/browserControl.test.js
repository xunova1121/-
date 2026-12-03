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
  // 2026-12-03 起网页贴在主窗口右侧分页里（不再弹窗）：host 给出主窗口
  const win = Object.assign(new Win(), { webContents: { send: () => {} } });
  return { calls, deps: { host: () => win, BaseWindow: Win, WebContentsView: View, ipcMain: { on: () => {} }, shell: { openExternal: () => {} }, session: { fromPartition: () => ({}) }, here: path.resolve('desktop') } };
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

// 2026-12-03 用户：没看到浏览器打开——服务器模式下“在 12306 上查车次”被交给服务器（没有内置浏览器）
describe('网页操作留在电脑本机做', () => {
  it('网站上查、填、点、用浏览器打开：判成浏览器任务（服务器模式也留在本机，不切看图模型）；其他请求不受影响', async () => {
    const { computerTaskKind } = await import('../src/llm/router.js');
    for (const text of ['帮我在12306网站上查一下明天南京到上海的车次', '用浏览器打开百度搜索未央', '去携程查一下周末杭州的酒店', '帮我在网页上填一下表', '打开京东搜一下iPhone价格']) expect([text, computerTaskKind(text, {})]).toEqual([text, 'browser']);
    for (const text of ['今天天气怎么样', '明天欧冠几点开始', '帮我写个方案']) expect(computerTaskKind(text, {})).toBeNull();
    expect(computerTaskKind('把桌面上的报告打开', {})).toBe('files');
  });

  it('浏览器任务时模型拿得到内置浏览器工具；打开程序工具说明里写明网页操作用 browser_open', async () => {
    const { taskToolCore } = await import('../src/agent/taskToolProfile.js');
    expect(taskToolCore(null, '帮我在12306网站上查车次', { computerTask: 'browser' }).has('browser_open')).toBe(true);
    const tools = (await import('../src/agent/desktopTools.js')).createDesktopTools({ invoke: async () => ({}), platform: 'win32' });
    expect(tools.find((t) => t.name === 'computer_open').description).toMatch(/browser_open/);
  });
});


// 2026-12-03 用户：PC 的内置浏览器是弹窗，不是显示在右侧的 → 网页贴在主窗口里，分页给位置才显示
describe('内置浏览器显示在主窗口右侧', () => {
  it('打开时加到主窗口、通知页面切到“网页”分页；attach 才显示，detach 藏起来；不再新建窗口', async () => {
    const added = [];
    const sent = [];
    const vis = [];
    class View {
      constructor() {
        this.webContents = { loadURL: () => {}, isLoading: () => false, getURL: () => 'https://example.com/', getTitle: () => '示例', on: () => {}, off: () => {}, setWindowOpenHandler: () => {}, navigationHistory: { canGoBack: () => false, canGoForward: () => false } };
      }
      setVisible(v) { vis.push(v); }
      setBounds(b) { this.bounds = b; }
    }
    const win = { contentView: { addChildView: (v) => added.push(v) }, webContents: { send: (ch, info) => sent.push([ch, info.event]) }, on: () => {} };
    const browser = createBrowser({ WebContentsView: View, shell: { openExternal: () => {} }, session: { fromPartition: () => ({}) }, here: '.', host: () => win });
    expect(browser.open('https://example.com')).toBe(true);
    expect(added).toHaveLength(1);
    expect(sent).toContainEqual(['jarvis:browser', 'show']);
    expect(vis).toEqual([false]);
    browser.attach({ x: 600.4, y: 200, width: 640, height: 700 });
    expect(added[0].bounds).toEqual({ x: 600, y: 200, width: 640, height: 700 });
    expect(browser.shown).toBe(true);
    browser.detach();
    expect(browser.shown).toBe(false);
    browser.open('https://example.com/b');
    expect(added).toHaveLength(1); // 复用同一个网页层
    expect(browser.open('file:///etc/passwd')).toBe(false);
  });
});
