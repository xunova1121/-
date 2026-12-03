/**
 * 手机 App 输入框选“在哪做”（2026-12-03 用户：手机版也是这个原则）：连着服务器时默认服务器，
 * 点“本机”后这段对话在手机上做、模型用服务器上设的（经模型桥），不提交云端任务。合成模型，不调外部服务，非真机验收。
 */
import { chromium } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/server.mjs';
import { createServerMode, tokenFor } from '../server/serverMode.mjs';
import { createServerClient } from '../src/core/serverClient.js';
import { useBackend } from '../src/agent/store.js';

const dir = await mkdtemp(path.join(os.tmpdir(), 'mobile-run-local-'));
const results = [], requests = [], errors = [];
const adapter = kind => cfg => ({
  model: cfg.models?.[cfg.provider] || 'fixture-chat',
  adapter: { async stream(input) { const text = kind === 'bridge' ? '手机本机合成回复已收到。' : '云端任务合成回复已收到。'; input.onText?.(text); return { text, toolCalls: [], stop: 'end_turn' }; } }
});
const mode = createServerMode({ dataDir: dir, password: 'fixture-mobile-local', makeTaskAdapter: adapter('task'), makeModelAdapter: adapter('bridge') });
await mode.ready;
const server = createServer({ serverMode: mode, ollama: null });
const web = createServer({ staticDir: path.resolve(process.env.WORKSHOP_MOBILE_DIST || 'dist-mobile'), ollama: null });
for (const s of [server, web]) await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const owner = createServerClient({ base, token: tokenFor('fixture-mobile-local') });
await owner.putConfig({ provider: 'custom', models: { custom: 'fixture-chat' }, keys: { custom: 'NOT_A_REAL_MODEL_KEY' }, baseURLs: { custom: 'https://fixture.invalid/v1' }, routing: { enabled: false } });
const member = await owner.createUser('手机本机合成验收');
const login = await owner.loginAccount(member.accessCode);
server.on('request', req => { const u = new URL(req.url, base); requests.push({ method: req.method, path: u.pathname }); });
const browser = await chromium.launch();
const check = (name, ok) => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}`); if (!ok) throw new Error(name); };
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  await context.addInitScript(({ base, token, userId }) => {
    localStorage.setItem('jarvis.server.v1', JSON.stringify({ url: base, token, userId, role: 'member', enabled: true }));
    localStorage.setItem('jarvis.settings.v1', JSON.stringify({ speechOutput: false, autoMemory: false, teamMode: 'off' }));
  }, { base, token: login.token, userId: member.id });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('http://127.0.0.1:' + web.address().port);
  await page.waitForFunction(() => window.__jarvisServerClient && window.__jarvis?.send, null, { timeout: 30000 });
  await page.evaluate(() => document.querySelector('#app-splash')?.remove());
  const chip = page.locator('#run-where');
  await page.waitForSelector('#run-where', { state: 'attached', timeout: 10000 });
  check('输入框收起时开关和模型名一起藏起，输入框仍是一行', await chip.isHidden());
  await page.locator('#prompt').click();
  await chip.waitFor({ state: 'visible', timeout: 10000 });
  check('手机连着服务器：输入框里有“服务器”开关，默认服务器', (await chip.innerText()).includes('服务器'));
  await chip.click();
  await page.locator('.run-where-option[data-local="true"]').click();
  check('点“本机（这部手机）”后开关显示本机', (await chip.innerText()).includes('本机'));
  await page.locator('#prompt').click();
  await chip.waitFor({ state: 'visible', timeout: 10000 });
  const box = await chip.boundingBox();
  const send = await page.locator('#btn-call').boundingBox();
  check('开关在手机屏幕内，和按钮同一行', box && box.x >= 0 && box.x + box.width <= 390 && send && Math.abs((box.y + box.height / 2) - (send.y + send.height / 2)) < 12);
  const before = requests.length;
  await page.fill('#prompt', '你好');
  await page.locator('#btn-send').click();
  await page.waitForFunction(() => !document.querySelector('#transcript .msg.agent.streaming') && document.querySelector('#transcript')?.textContent.includes('手机本机合成回复已收到'), null, { timeout: 20000 });
  const sent = requests.slice(before);
  check('选本机后在手机上做，用服务器模型（模型桥），不提交云端任务', sent.some(r => r.method === 'POST' && r.path === '/api/server/pc-model') && !sent.some(r => r.method === 'POST' && r.path === '/api/tasks'));
  check('没有脚本异常', errors.length === 0);
} finally {
  await browser.close(); await mode.tenders.stop(); await mode.runner.settled();
  for (const s of [server, web]) { s.closeAllConnections(); if (s.listening) await new Promise(resolve => s.close(resolve)); }
  useBackend(null); await rm(dir, { recursive: true, force: true });
}
console.log(`手机本机开关 ${results.length}/${results.length} 通过（合成模型，非真机验收）`);
