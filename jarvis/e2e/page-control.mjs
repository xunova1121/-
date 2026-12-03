/**
 * 电脑版内置浏览器操作网页（2026-12-02，网页控制借用 PageAgent 的 page-controller，MIT）：
 * 真实 Chromium 里把 desktop/pageControl.bundle.js 注入“隔离环境”（和 Electron executeJavaScriptInIsolatedWorld 同一机制），
 * 再通过未央的 browser_* 工具读网页、填表、选下拉、点按钮。核对：网站自己的脚本看不到控制代码、
 * “提交”类按钮先要确认、对不上的编号不点、密码框不代填。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createBrowserTools } from '../src/agent/desktopTools.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundle = fs.readFileSync(path.join(here, '..', 'desktop', 'pageControl.bundle.js'), 'utf8');
const html = `<!doctype html><meta charset="utf-8"><title>订单查询</title>
<h1>订单查询</h1>
<label>手机号<input id="phone" name="phone"></label>
<label>登录密码<input id="pwd" type="password" name="pwd"></label>
<select id="city"><option>南京</option><option>上海</option></select>
<button id="search" onclick="document.body.dataset.searched = phone.value + '|' + city.value">查询</button>
<button id="submit" onclick="document.body.dataset.submitted = 'yes'">提交订单</button>
<script>window.siteSaw = typeof window.__weiyangPageControl;</script>`;

const browser = await chromium.launch();
let checks = 0;
try {
  const page = await browser.newPage();
  await page.setContent(html);
  const cdp = await page.context().newCDPSession(page);
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'weiyang-page-control' });
  const inWorld = async (expression) => {
    const r = await cdp.send('Runtime.evaluate', { expression, contextId: executionContextId, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await inWorld(bundle);
  // 模拟电脑版主进程：browserControl 只认这几个动作，在隔离环境里执行
  const desktop = {
    invoke: async (op, { action, ...args }) => {
      assert.equal(op, 'browserControl');
      return inWorld(`globalThis.__weiyangPageControl[${JSON.stringify(action)}](${JSON.stringify(args)})`);
    }
  };
  const tools = Object.fromEntries(createBrowserTools(desktop).map((t) => [t.name, t]));

  // 网站自己的脚本看不到控制代码（隔离环境）
  assert.equal(await page.evaluate(() => typeof window.__weiyangPageControl), 'undefined');
  assert.equal(await page.evaluate(() => window.siteSaw), 'undefined');
  checks++;

  const read = await tools.browser_read.run({});
  const idx = (re) => Number(new RegExp(`\\[(\\d+)\\]<[^\\n]*${re}`).exec(read)?.[1]);
  assert.match(read, /订单查询/);
  assert.ok(Number.isInteger(idx('phone')) && Number.isInteger(idx('提交订单')), read);
  checks++;

  assert.match(await tools.browser_input.run({ index: idx('phone'), text: '13800000000' }), /Input text/);
  assert.match(await tools.browser_input.run({ index: idx('password'), text: 'secret' }), /不代填/);
  assert.equal(await page.inputValue('#pwd'), '');
  checks++;

  assert.match(await tools.browser_select.run({ index: idx('select'), option: '上海' }), /Selected/);
  assert.equal(tools.browser_click.approval({ index: idx('查询'), label: '查询' }), null);
  assert.match(await tools.browser_click.run({ index: idx('查询'), label: '查询' }), /Clicked/);
  assert.equal(await page.evaluate(() => document.body.dataset.searched), '13800000000|上海');
  checks++;

  // 对不上的编号不点；“提交”类按钮要确认；把提交按钮说成别的名字也不会被点
  assert.match(await tools.browser_click.run({ index: idx('提交订单'), label: '查询' }), /对不上/);
  assert.ok(tools.browser_click.approval({ index: idx('提交订单'), label: '提交订单' })?.title.includes('提交订单'));
  assert.equal(await page.evaluate(() => document.body.dataset.submitted), undefined);
  checks++;
  console.log(`网页控制 ${checks} 项通过：隔离环境看不到、读网页编号、代填与密码拒填、下拉与点击、提交需确认且编号核对`);
} finally {
  await browser.close();
}
