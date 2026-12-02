import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiagnosticsLog, diagnosticsReport } from '../shared/diagnosticsLog.js';
import { createServer } from '../server/server.mjs';
import { createServerMode, tokenFor } from '../server/serverMode.mjs';
import { useBackend } from '../src/agent/store.js';

// 2026-12-02 用户同意：出问题时导出诊断信息发给开发者，不用再靠猜；只记白名单字段，不记对话内容和密钥
describe('诊断记录', () => {
  it('记模型、换备用、审核拒答、工具成败与用时、出错类型；不记对话内容、工具参数输出、密钥', () => {
    let t = 1000;
    const log = createDiagnosticsLog({ now: () => t });
    log.event('t1', { type: 'text', delta: '我家住南京九龙湖' });
    log.event('t1', { type: 'diagnostic', phase: 'model_start', model: 'deepseek-chat', protocol: 'openai', purpose: 'answer', estimatedSystemTokens: 900 });
    log.event('t1', { type: 'diagnostic', phase: 'canned_refusal', model: 'deepseek-chat', text: '抱歉，我无法回答这个问题。' });
    log.event('t1', { type: 'fallback', from: 'deepseek-chat', to: 'qwen-plus', reason: '401 invalid key sk-abcdef1234567890' });
    log.event('t1', { type: 'tool_start', id: 'c1', name: 'get_sports_scores', args: { team: '国足' } });
    t = 1800;
    log.event('t1', { type: 'tool_end', id: 'c1', name: 'get_sports_scores', ok: false, output: '直播吧比分接口失败：国足对阵……' });
    log.event('t1', { type: 'task_state', status: 'error', error: '模型服务不可用', errorType: 'model', timing: { totalMs: 2000 } });
    const [row] = log.snapshot();
    expect(row).toMatchObject({ status: 'error', refusals: 1, models: [{ model: 'deepseek-chat', protocol: 'openai' }], tools: [{ name: 'get_sports_scores', ok: false, ms: 800 }], errors: [{ code: 'model' }] });
    const text = JSON.stringify(log.snapshot());
    for (const secret of ['九龙湖', '国足', '无法回答这个问题', '直播吧比分接口失败', 'sk-abcdef1234567890']) expect(text).not.toContain(secret);
    expect(row.fallbacks[0].reason).toMatch(/已去除/);
  });

  it('只留最近 30 次任务', () => {
    const log = createDiagnosticsLog();
    for (let i = 0; i < 40; i++) log.event(`t${i}`, { type: 'task_state', status: 'done' });
    expect(log.snapshot()).toHaveLength(30);
    expect(log.snapshot()[0].id).toBe('t39');
    expect(diagnosticsReport({ source: 'local', tasks: log.snapshot() }).note).toMatch(/不含对话内容/);
  });
});

describe('服务器导出诊断信息', () => {
  let dir, server, base;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-diag-'));
    server = createServer({ serverMode: createServerMode({ dataDir: dir, password: 'test-password-123' }), ollama: null });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    useBackend(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('做完一个任务后能导出它的诊断摘要；没登录不能导出', async () => {
    const headers = { Authorization: `Bearer ${tokenFor('test-password-123')}`, 'Content-Type': 'application/json' };
    const { id } = await (await fetch(`${base}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ text: '你好' }) })).json();
    const t0 = Date.now();
    while ((await (await fetch(`${base}/api/tasks/${id}`, { headers })).json()).status !== 'done') {
      if (Date.now() - t0 > 10000) throw new Error('超时');
      await new Promise((r) => setTimeout(r, 50));
    }
    const report = await (await fetch(`${base}/api/server/diagnostics`, { headers })).json();
    expect(report.source).toBe('server');
    expect(report.tasks.find((row) => row.id === id)).toMatchObject({ status: 'done' });
    expect(JSON.stringify(report)).not.toContain('你好');
    expect((await fetch(`${base}/api/server/diagnostics`)).status).toBe(401);
  });
});
