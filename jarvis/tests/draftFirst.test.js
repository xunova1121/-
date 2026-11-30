import { beforeEach, afterEach, it, expect, describe } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTools } from '../src/agent/tools.js';
import { createFileStore } from '../server/fileStore.mjs';
import { useBackend } from '../src/agent/store.js';
import * as ws from '../src/agent/workspace.js';
import { createExecutionReview } from '../src/agent/executionReview.js';
import { fixture } from './helpers/documentWorkflowCases.js';
import { DRAFT_FIRST, DIRECT_FILE } from '../src/agent/professionalDocumentTools.js';
import { proposalBypass } from '../src/agent/documentTools.js';

// 2026-11-30 用户：一份方案写七八分钟（大半在审查和复核），不能定稿的文件先在对话里沟通修改，确定后再生成 Word
let directory;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-draft-first-')); useBackend(createFileStore(directory)); });
afterEach(() => { useBackend(null); fs.rmSync(directory, { recursive: true, force: true }); });

const task = '写一个电子秤称重交易平台建设方案，必须电子秤自动称重，并对接银行结算，要 Word';
const draft = '# 称重交易平台建设方案\n\n## 一、项目概述\n\n> 建设电子秤自动称重和银行结算平台，首年投入约 80–120 万元，周期 6 个月。\n\n## 二、项目背景\n\n电子秤自动称重，现场确认净重。\n\n## 三、建设内容\n\n对接银行结算。';
const toolWith = (responses, counter) => createTools({
  llm: async () => { counter.calls++; const v = responses.shift(); return typeof v === 'string' ? v : JSON.stringify(v); }
}).find((t) => t.name === 'write_professional_document');

describe('方案先出草稿，定稿后再生成 Word', () => {
  it('默认先出草稿：只做底稿和起草（不做模型审查和复核），存成 草稿/xx.md，不生成 Word；回执里有概述、提纲和下一步', async () => {
    const counter = { calls: 0 };
    const tool = toolWith([fixture(), draft], counter);
    const out = await tool.run({ task, format: 'docx', path: '称重平台方案.docx', research: false }, { sessionId: 'draft-1' });
    expect(out).toMatch(/^草稿已写好，存为 草稿\/称重平台方案\.md/);
    expect(out).toMatch(/首年投入约 80–120 万元/);
    expect(out).toMatch(/二、项目背景/);
    expect(out).toMatch(/stage=final/);
    expect(counter.calls).toBe(2); // 底稿 + 起草；原来还要审查、修订、复核
    expect(await ws.readText('草稿/称重平台方案.md')).toContain('对接银行结算');
    expect(await ws.exists('称重平台方案.docx')).toBe(false);
  });

  it('定稿：按确认过（改过）的草稿直接排版成 Word，不再调用模型', async () => {
    const counter = { calls: 0 };
    await ws.write('草稿/称重平台方案.md', draft.replace('周期 6 个月', '周期 8 个月'));
    const tool = toolWith([], counter);
    const out = await tool.run({ stage: 'final', draft_path: '草稿/称重平台方案.md', path: '称重平台方案.docx', task }, { sessionId: 'draft-2' });
    expect(counter.calls).toBe(0);
    expect(out).toMatch(/没有再调用模型改写正文/);
    expect((await ws.readBlob('称重平台方案.docx')).size).toBeGreaterThan(1000);
  });

  it('什么时候直接出文件：用户明说直接出 Word / 定稿、指定了模板、不是方案报告类', () => {
    expect(DRAFT_FIRST.test(task)).toBe(true);
    expect(DIRECT_FILE.test('直接出Word')).toBe(true);
    expect(DIRECT_FILE.test('定稿了，生成word')).toBe(true);
    expect(DIRECT_FILE.test('写一个建设方案')).toBe(false);
    expect(DRAFT_FIRST.test('写一封感谢信')).toBe(false);
  });

  it('交付核对：只交了待确认草稿时，不把“要的 Word 没交付”算成缺口；定稿生成后恢复核对', () => {
    const review = createExecutionReview('写一个建设方案，要 Word 文件');
    review.record({ name: 'write_professional_document', args: { path: '方案.docx' }, ok: true, output: '草稿已写好，存为 草稿/方案.md（3000 字），还没有生成 Word。' });
    expect(review.report().pendingFormats).toEqual([]);
    review.record({ name: 'write_professional_document', args: { path: '方案.docx' }, ok: true, output: '已生成 方案.docx' });
    expect(review.report().pendingFormats).toContain('docx'); // 不是草稿回执：没读回到 Word 就仍算缺口
  });
});

// 2026-12-01 用户：“按照你的建议写，篇幅10页以内”，模型自己写好正文用 create_document 78 秒打包成 Word，
// 绕开了常规章节、文风规则和先出草稿，出来的还是“结论与建议…需要拍板的事项”和口语化写法
describe('方案类文档不能绕开专业流程', () => {
  const body = '## 一、结论与建议\n\n' + '建议立项，盘点从年度突击变成日常随手核。'.repeat(80);

  it('模型自写方案正文用 create_document 打包：改交专业流程先出草稿，不直接出 Word', async () => {
    const counter = { calls: 0 };
    const responses = [fixture(), draft];
    const tool = createTools({ llm: async () => { counter.calls++; const v = responses.shift(); return typeof v === 'string' ? v : JSON.stringify(v); } }).find((t) => t.name === 'create_document');
    const out = await tool.run({ format: 'docx', path: '资产平台建设方案.docx', title: '资产平台建设方案', content: body, requirements: '资产平台建设方案，10页以内' }, { sessionId: 'bypass-1', rawRequestText: '按照你的建议写，篇幅10页以内' });
    expect(out).toMatch(/专业流程/);
    expect(out).toMatch(/草稿已写好/);
    expect(counter.calls).toBe(2);
    expect(await ws.exists('资产平台建设方案.docx')).toBe(false);
  });

  it('不转的情况：整理已有内容、只排版、定稿、套模板、短文、非方案类', () => {
    const base = { format: 'docx', path: '资产平台建设方案.docx', content: body };
    expect(proposalBypass('create_document', base, '写一份资产平台建设方案')).toBe(true);
    expect(proposalBypass('create_document', base, '把上面的内容整理成Word文档')).toBe(false);
    expect(proposalBypass('create_document', base, '定稿了，生成word')).toBe(false);
    expect(proposalBypass('create_document', { ...base, template_id: 'gov' }, '写一份资产平台建设方案')).toBe(false);
    expect(proposalBypass('create_document', { ...base, source_path: 'a.docx' }, '写一份资产平台建设方案')).toBe(false);
    expect(proposalBypass('create_document', { ...base, content: '短方案' }, '写一份资产平台建设方案')).toBe(false);
    expect(proposalBypass('create_document', { ...base, path: '感谢信.docx' }, '写一封感谢信')).toBe(false);
    expect(proposalBypass('create_document', { ...base, format: 'xlsx' }, '写一份资产平台建设方案')).toBe(false);
    expect(proposalBypass('write_file', base, '写一份资产平台建设方案')).toBe(false);
  });
});

// 2026-12-01 用户：“写吧”之后 11 分钟还在“修订具体问题”——模型转述的 task 带“生成 Word”被当成直接出文件，走了整套审查修订
describe('草稿判断只看用户原话，草稿阶段不自动修订', () => {
  it('模型 task 里写了“生成Word”，用户原话只是“写吧”：仍先出草稿', async () => {
    const counter = { calls: 0 };
    const tool = toolWith([fixture(), draft], counter);
    const out = await tool.run({ task: `${task}，重新生成Word文档`, format: 'docx', path: '方案二.docx', research: false }, { sessionId: 'draft-3', rawRequestText: '写吧' });
    expect(out).toMatch(/^草稿已写好/);
    expect(counter.calls).toBe(2);
  });

  it('草稿有必须改的问题：不再调用模型修订，问题列进回执', async () => {
    const counter = { calls: 0 };
    const bad = draft + '\n\n## 四、需要拍板的事项\n\n按写作要求，全文控制在 10 页以内。';
    const tool = toolWith([fixture(), bad], counter);
    const out = await tool.run({ task, format: 'docx', path: '方案三.docx', research: false }, { sessionId: 'draft-4', rawRequestText: task });
    expect(counter.calls).toBe(2);
    expect(out).toMatch(/程序检查要改的地方/);
  });
});

