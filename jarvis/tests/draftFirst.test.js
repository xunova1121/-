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
  // 2026-12-01 起一次写完整篇，不再先推演底稿：只调用 1 次模型
  it('默认先出草稿：一次写完（不推演、不做模型审查），存成 草稿/xx.md，不生成 Word；回执里有概述、提纲和下一步', async () => {
    const counter = { calls: 0 };
    const tool = toolWith([draft], counter);
    const out = await tool.run({ task, format: 'docx', path: '称重平台方案.docx', research: false }, { sessionId: 'draft-1' });
    expect(out).toMatch(/^草稿已写好，存为 草稿\/称重平台方案\.md/);
    expect(out).toMatch(/首年投入约 80–120 万元/);
    expect(out).toMatch(/二、项目背景/);
    expect(out).toMatch(/stage=final/);
    expect(counter.calls).toBe(2); // 写正文 1 次 + 提取架构分层配图 1 次（2026-12-02 方案自动配架构图）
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
    const responses = [draft];
    const tool = createTools({ llm: async () => { counter.calls++; const v = responses.shift(); return typeof v === 'string' ? v : JSON.stringify(v); } }).find((t) => t.name === 'create_document');
    const out = await tool.run({ format: 'docx', path: '资产平台建设方案.docx', title: '资产平台建设方案', content: body, requirements: '资产平台建设方案，10页以内' }, { sessionId: 'bypass-1', rawRequestText: '按照你的建议写，篇幅10页以内' });
    expect(out).toMatch(/专业流程/);
    expect(out).toMatch(/草稿已写好/);
    expect(counter.calls).toBe(2); // 写正文 1 次 + 提取架构分层配图 1 次（2026-12-02 方案自动配架构图）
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
    const tool = toolWith([draft], counter);
    const out = await tool.run({ task: `${task}，重新生成Word文档`, format: 'docx', path: '方案二.docx', research: false }, { sessionId: 'draft-3', rawRequestText: '写吧' });
    expect(out).toMatch(/^草稿已写好/);
    expect(counter.calls).toBe(2); // 写正文 1 次 + 提取架构分层配图 1 次（2026-12-02 方案自动配架构图）
  });

  it('草稿有必须改的问题：不再调用模型修订，问题列进回执', async () => {
    const counter = { calls: 0 };
    // 2026-12-01 起程序只查明显的错（占位没填、合计对不上、引用不存在的章节、整句重复）
    const bad = draft + '\n\n## 四、投资估算\n\n| 科目 | 金额（万元） |\n|---|---|\n| 软件 | 50 |\n| 实施 | 40 |\n| 合计 | 120 |\n\n责任单位为 XXX。';
    const tool = toolWith([bad], counter);
    const out = await tool.run({ task, format: 'docx', path: '方案三.docx', research: false }, { sessionId: 'draft-4', rawRequestText: task });
    expect(counter.calls).toBe(2); // 写正文 1 次 + 提取架构分层配图 1 次（2026-12-02 方案自动配架构图）
    expect(out).toMatch(/程序检查要改的地方/);
    expect(out).toMatch(/合计行写的是 120/);
    expect(out).toMatch(/XXX/);
  });
});

describe('一次写完整篇', () => {
  it('模型单次输出被截断（写得很长、没有结束标记、最后一句断在半截）才接着写；写完忘了标记、短文档、要点结尾都不白白多调', async () => {
    const counter = { calls: 0 };
    const head = '# 资产平台建设方案\n\n## 一、项目概述\n\n' + '为解决资产账实不符问题，拟建设全生命周期管理平台。'.repeat(260) + '平台建成后';
    const tail = '可实现资产从购置入账到报废核销的全过程记录。\n\n## 二、项目背景\n\n集团资产分散在各下属单位。\n<<<全文完>>>';
    const tool = toolWith([head, tail], counter);
    const out = await tool.run({ task: '做一份资产平台的建设方案', format: 'docx', path: '续写方案.docx', research: false }, { sessionId: 'whole-1', rawRequestText: '做一份资产平台的建设方案' });
    expect(counter.calls).toBe(2);
    const text = await ws.readText('草稿/续写方案.md');
    expect(text).toContain('平台建成后可实现资产从购置入账');
    expect(text).not.toContain('<<<全文完>>>');
    expect(out).toMatch(/二、项目背景/);

    const once = { calls: 0 };
    await toolWith(['# 方案\n\n## 一、项目概述\n\n正文写完了。'], once).run({ task: '做一份资产平台的建设方案', format: 'docx', path: '一次.docx', research: false }, { sessionId: 'whole-2', rawRequestText: '做一份资产平台的建设方案' });
    expect(once.calls).toBe(1);
  });

  it('写作提示里没有那些条条框框：不带写法清单、文种结构、角色口吻', async () => {
    const seen = [];
    const tool = createTools({ llm: async (request) => { seen.push(request); return draft; } }).find((t) => t.name === 'write_professional_document');
    await tool.run({ task: '把需求整理成给客户汇报的建设方案', format: 'docx', path: '提示.docx', research: false }, { sessionId: 'whole-3', rawRequestText: '写吧' });
    expect(seen).toHaveLength(2); // 写正文 1 次 + 提取架构分层配图 1 次（2026-12-02 方案自动配架构图）
    const all = seen[0].system + seen[0].prompt;
    expect(all).not.toMatch(/【写法】|写作角色|100–250 字|加粗|止损|常规章节/);
    expect(seen[0].system.length).toBeLessThan(400);
  });
});

// 2026-12-02：PPT 最后一行是要点、本来不带句号，被误判成写断了，两页 PPT 接着写成六页
it('短文档、以要点或表格行结尾的不当成被截断', async () => {
  const { looksCut } = await import('../src/app/doc/documentWorkflow.js');
  expect(looksCut('## 分工\n\n- 复核：留下处理记录')).toBe(false);
  expect(looksCut('正文'.repeat(4000) + '\n- 最后一条要点')).toBe(false);
  expect(looksCut('正文'.repeat(4000) + '\n| 合计 | 100')).toBe(false);
  expect(looksCut('正文。'.repeat(3000) + '平台建成后')).toBe(true);
});


// 2026-12-02 用户“所有修复”：PPT、Excel 也交给模型一次写完，只说生成器要的格式
describe('PPT、Excel 一次写完', () => {
  it('PPT：只调一次模型，不推演，提示只有格式说明、没有写作规矩', async () => {
    const seen = [];
    const tool = createTools({ llm: async (request) => { seen.push(request); return '## 季度汇报\n\n2026 年第三季度\n\n## 主要进展\n\n- 完成称重接口联调\n- 上线银行结算'; } }).find((t) => t.name === 'write_professional_document');
    await tool.run({ task: '做一个季度汇报PPT', format: 'pptx', path: '季度.pptx', research: false }, { sessionId: 'ppt-1', rawRequestText: '做一个季度汇报PPT' });
    expect(seen).toHaveLength(1);
    expect(seen[0].system).toMatch(/每页用 ## 开头/);
    expect(seen[0].system + seen[0].prompt).not.toMatch(/【写法】|写作角色|观点标题|短段为主/);
    expect((await ws.readBlob('季度.pptx')).size).toBeGreaterThan(1000);
  });

  it('Excel：公式单元格不算“合计对不上”', async () => {
    const { tableTotals } = await import('../src/app/doc/manuscriptChecks.js');
    expect(tableTotals('| 科目 | 金额 |\n|---|---|\n| 软件 | 50 |\n| 实施 | 40 |\n| 合计 | =SUM(B2:B3) |')).toEqual([]);
    const seen = [];
    const tool = createTools({ llm: async (request) => { seen.push(request); return '## 预算\n\n| 科目 | 金额 |\n|---|---|\n| 软件 | 50 |\n| 实施 | 40 |\n| 合计 | =SUM(B2:B3) |'; } }).find((t) => t.name === 'write_professional_document');
    await tool.run({ task: '做一个项目预算表', format: 'xlsx', path: '预算.xlsx', research: false }, { sessionId: 'xlsx-1', rawRequestText: '做一个项目预算表' });
    expect(seen).toHaveLength(1);
    expect(seen[0].system).toMatch(/公式，以 = 开头/);
    expect((await ws.readBlob('预算.xlsx')).size).toBeGreaterThan(1000);
  });
});

// 2026-12-02 用户“全部修改”：方案自动配架构图（原待办）
describe('方案自动配架构图', () => {
  const plan = '# 资产平台建设方案\n\n## 一、项目概述\n\n为解决资产账实不符问题，拟建设国有资产全生命周期管理平台。\n\n## 二、总体架构\n\n平台分为展示层、应用层、数据层和基础设施层。展示层包括驾驶舱和移动端；应用层包括资产台账、权属管理和盘点管理；数据层包括资产主数据和档案库；基础设施层为政务云。\n\n## 三、实施计划\n\n分两期建设。';
  const layers = { title: '总体架构图', layers: [{ title: '展示层', role: 'interface', nodes: ['驾驶舱', '移动端'] }, { title: '应用层', role: 'application', nodes: ['资产台账', '权属管理', '盘点管理'] }, { title: '数据层', role: 'data', nodes: ['资产主数据', '档案库'] }, { title: '基础设施层', role: 'infrastructure', nodes: ['政务云'] }] };

  it('草稿里在“总体架构”一章插进架构图，图片真的生成；定稿的 Word 带上这张图', async () => {
    // 带上服务器同款 SVG→PNG 渲染器（服务器模式实际就是这样）
    const { renderSvg } = await import('../server/svgRender.mjs');
    const responses = [plan, layers];
    const ctx = { renderSvg, llm: async () => { const v = responses.shift(); return typeof v === 'string' ? v : JSON.stringify(v); } };
    const tool = createTools(ctx).find((t) => t.name === 'write_professional_document');
    const out = await tool.run({ task: '写一份资产平台建设方案', format: 'docx', path: '资产方案.docx', research: false }, { sessionId: 'diagram-1', rawRequestText: '写一份资产平台建设方案' });
    expect(out).toMatch(/配了架构图/);
    const draftText = await ws.readText('草稿/资产方案.md');
    const image = /## 二、总体架构\n\n平台分为[^\n]+\n\n!\[总体架构图\]\((图\/资产方案-架构图[^)]*)\)/.exec(draftText);
    expect(image?.[1]).toMatch(/\.png$/); // 真实 PNG（正式版或同一张图的渲染预览）
    expect((await ws.readBlob(image[1])).size).toBeGreaterThan(1000);
    const finalTool = createTools({ renderSvg, llm: async () => '不应调用' }).find((t) => t.name === 'write_professional_document');
    await finalTool.run({ stage: 'final', draft_path: '草稿/资产方案.md', path: '资产方案.docx', task: '写一份资产平台建设方案' }, { sessionId: 'diagram-2' });
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(await (await ws.readBlob('资产方案.docx')).arrayBuffer());
    expect(Object.keys(zip.files).some((name) => /^word\/media\//.test(name))).toBe(true);
  });

  it('提取不出分层：不配图、不影响方案，回执里说明', async () => {
    const tool = toolWith([plan, '这一章说不清'], { calls: 0 });
    const out = await tool.run({ task: '写一份资产平台建设方案', format: 'docx', path: '资产方案2.docx', research: false }, { sessionId: 'diagram-3', rawRequestText: '写一份资产平台建设方案' });
    expect(out).toMatch(/没有配图/);
    expect(await ws.readText('草稿/资产方案2.md')).not.toMatch(/!\[/);
  });
});
