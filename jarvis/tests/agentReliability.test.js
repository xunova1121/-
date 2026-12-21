import { test, expect } from 'vitest';
import { taskContract } from '../src/agent/taskContract.js';
import { createExecutionReview } from '../src/agent/executionReview.js';
import { verifyNumbers, createVerificationTool } from '../src/agent/verifyNumbers.js';
import { runAgent } from '../src/agent/agent.js';
import { createPlanTool } from '../src/agent/plan.js';
import { runWorkflow } from '../src/agent/workflowRun.js';
import { resolveTaskIntent } from '../src/core/taskIntent.js';
import { numericPlan } from '../src/agent/numericIntent.js';
import { createCapabilityUpgrade } from '../src/agent/capabilityUpgrade.js';
import * as memory from '../src/agent/memory.js';
function receipt(action, data) {
  return { name: 'verify_numbers', args: { action, data }, output: JSON.stringify(verifyNumbers(action, data)), ok: true };
}
function inspect(goal, records, text, history = []) {
  const r = createExecutionReview(goal, { history });
  records.forEach((x) => r.record(x));
  const issues = r.checkAnswer(text);
  return { issues, grade: r.report().evidenceGrade };
}
async function simulate(userText, action, data, answer) {
  let turn = 0,
    visible = '';
  const adapter = {
    async stream(request) {
      if (!turn++) return { text: '', stop: 'tool_use', toolCalls: [{ id: 'calc', name: 'verify_numbers', args: { action, data } }] };
      const text = turn === 2 ? answer : '我需要重新核对。';
      request.onText(text);
      return { text, toolCalls: [], stop: 'end_turn' };
    }
  };
  const r = await runAgent({
    adapter,
    userText,
    history: [],
    tools: [createVerificationTool()],
    model: 'fixture',
    context: { dynamic: '' },
    quiet: true,
    emit(e) {
      if (e.type === 'text') visible += e.delta;
    }
  });
  return { turn, visible, answer: r.text, summary: r.review?.numericMemory };
}
test('合计、导出与调度共用需求', async () => {
  const out = {};
  const q = '核对发票100元和200元，合计多少钱？';
  out.requirements = [q, q + '生成Excel'].map((text) => ({
    text,
    route: resolveTaskIntent(text).modelTask,
    calculate: taskContract(text).calculation,
    formats: taskContract(text).formats
  }));
  expect(out.requirements.map((r) => r.calculate)).toEqual([true, true]);
  expect(out.requirements[1].formats).toContain('xlsx');
});
test('用户看不到与回执不符的数字', async () => {
  const out = {};
  const q = '核对发票100元和200元，合计多少钱？';
  out.wrongText = await simulate(q, 'money_total', { amounts: [100, 200] }, '共计400元。');
  expect(out.wrongText.visible).toContain('300');
  expect(out.wrongText.visible).not.toContain('400');
});
test('录错输入不能入账', async () => {
  const out = {};
  out.wrongInput = await simulate(
    '两张票投入各10元，返奖分别为10、0元，合计净亏多少？',
    'settle',
    {
      rows: [
        { cost: 10, income: 10 },
        { cost: 10, income: 10 }
      ]
    },
    '打平。'
  );
  expect(out.wrongInput.visible).toContain('净亏 10 元');
  expect(out.wrongInput.visible).not.toContain('持平');
  expect(out.wrongInput.summary?.net).not.toBe(0);
});
test('两笔合计与并行顺序无关', async () => {
  const out = {};
  const invoices = [
    [3, 7],
    [8, 12]
  ].map((amounts) => receipt('money_total', { amounts }));
  out.separateAmounts = [invoices, [...invoices].reverse()].map((records) => ({
    order: records.map((r) => JSON.parse(r.output).total),
    correct: inspect('分别计算第一张和第二张发票的合计金额', records, '第一笔合计10元，第二笔合计20元。'),
    wrong: inspect('分别计算第一张和第二张发票的合计金额', records, '第一笔合计20元，第二笔合计20元。')
  }));
  for (const r of out.separateAmounts) {
    expect(r.correct.issues).toEqual([]);
    expect(r.wrong.issues.length).toBeGreaterThan(0);
  }
});
test('复核不新增票据', async () => {
  const out = {};
  const history = [10, 0, 0].map((income, i) => ({
    role: 'assistant',
    content: (i === 0 ? '第一张' : i === 1 ? '第二张' : '复核第二张') + '返奖' + income + '元。',
    numericMemory: { action: 'match_rows', cost: 10, income, net: income - 10 }
  }));
  out.recheck = [10, 0].map((first) => ({
    first,
    ...inspect(
      '两张一共亏多少',
      [
        receipt('settle', {
          rows: [
            { cost: 10, income: first },
            { cost: 10, income: 0 }
          ]
        })
      ],
      '净亏' + (20 - first) + '元。',
      history
    )
  }));
  expect(out.recheck[0].issues).toEqual([]);
  expect(out.recheck[1].issues.length).toBeGreaterThan(0);
});
test('官方天气页不支持工资', async () => {
  const out = {};
  out.source = inspect(
    '请查南京的最低工资标准，提供官方依据',
    [{ name: 'fetch_url', ok: true, output: '【网页读取回执】' + JSON.stringify({ url: 'https://www.gov.cn/example' }) + '\n天气预报，今天多云。' }],
    '我已打开官方原文核实，南京最低工资为9000元。'
  );
  expect(out.source.issues.length).toBeGreaterThan(0);
});
test('全部跳过不等于全部完成', async () => {
  const out = {};
  out.skip = await createPlanTool().tool.run({ steps: ['核价', '合计', '制表'].map((text) => ({ text, status: 'skip' })) });
  expect(out.skip).not.toContain('全部完成');
});
test('核价不通过不出单', async () => {
  const out = {};
  const events = [];
  let calls = 0;
  await runWorkflow(
    {
      agent: {
        profile: {
          name: '演示',
          id: 'test',
          steps: [
            { title: '核价', task: '核对价格' },
            { title: '出单', task: '使用核对通过的价格出单' }
          ]
        }
      },
      userText: '核价通过后出单',
      emit: (e) => events.push(e)
    },
    { run: async () => (++calls === 1 ? { text: '尚未取得价格。', review: { outcome: 'partial' } } : { text: '已进入第二步。' }) }
  );
  out.partialStep = { calls, steps: events.filter((e) => e.type === 'tool_end').map((e) => ({ output: e.output, ok: e.ok })) };
  expect(calls).toBe(1);
  expect(out.partialStep.steps[0].ok).toBe(false);
});
test('核算允许申请推理', async () => {
  const out = {};
  const text = '两张票一共亏多少',
    intent = resolveTaskIntent(text);
  const up = createCapabilityUpgrade({ routes: [{ task: 'reason', model: 'fixture-strong' }], intent });
  up.observe([{ c: { name: 'verify_numbers' }, ok: true }]);
  out.route = { kind: numericPlan(text).kind, category: intent.category, upgrade: await up.tool.run({ task: 'reason', reason: 'verification_failed' }) };
  expect(intent.modelTask).toBe('reason');
  expect(up.take()?.model).toBe('fixture-strong');
});
test('催问不销项', async () => {
  const out = {};
  const open = '请把上个月的发票整理成明细表';
  await memory.addEpisode({ summary: '待处理发票', session: { id: 'A' }, open: [open] });
  out.open = { before: (await memory.openItems()).length };
  await memory.reflect([{ role: 'user', content: open + '，怎么还没做完？' }], { session: { id: 'B' } });
  out.open.after = (await memory.openItems()).length;
  expect(out.open).toEqual({ before: 1, after: 1 });
  await memory.reflect([{ role: 'user', content: open + '，不要取消' }], { session: { id: 'B' } });
  expect((await memory.openItems()).map((m) => m.text)).toContain(open);
  await memory.reflect([{ role: 'user', content: open + '，已经完成' }], { session: { id: 'B' } });
  expect((await memory.openItems()).map((m) => m.text)).not.toContain(open);
});
test('翻译不改变身份', async () => {
  const out = {};
  const names = async () => (await memory.contextFor('你好', { vector: false })).basics.map((m) => m.content);
  await memory.remember('用户叫长乐', 'profile');
  out.profile = { before: await names() };
  await memory.reflect([{ role: 'user', content: '请把“我叫张三”翻译成英语。' }], { session: { id: 'C' } });
  out.profile.after = await names();
  expect(out.profile.after).toEqual(['用户叫长乐']);
});
