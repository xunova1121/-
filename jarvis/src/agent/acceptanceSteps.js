// 从已有的需求版本和工具回执派生，供执行器、验收、恢复共同使用。只记录可程序判断的条件。
export function acceptanceSteps(report) {
  const { contract, version } = report;
  const steps = [];
  const add = (id, passed, requires = []) => {
    const missing = requires.filter((key) => steps.find((s) => s.id === key)?.status !== 'verified');
    steps.push({ id, version, requires, status: missing.length ? 'blocked' : passed ? 'verified' : 'pending' });
  };
  if (report.sourceRequirement) add('source', report.retrievalReceipts > 0 && !report.sourceIssue && !report.auditIssue);
  if (contract.calculation) add('calculate', report.calculation === 'tool_checked' && !report.auditIssue && !report.calculationIssue);
  for (const format of contract.formats) {
    const docs = report.artifacts.filter((a) => a.format === format);
    add(
      'file:' + format,
      !report.pendingFormats.includes(format) && docs.some((a) => a.readback === 'passed' && !a.errors && !a.stale),
      contract.calculation ? ['calculate'] : []
    );
  }
  if (contract.remembering) add('memory', report.memory === 'saved');
  if (contract.coding && report.codeExecution !== 'not_required') add('execute', report.codeExecution !== 'not_run');
  if (report.media) add('media', report.media.state === 'completed');
  return steps;
}
export function stepNote(steps) {
  if (steps.length < 2) return '';
  return '本轮需要分别满足以下条件，blocked 表示前置项还未通过。按依赖补缺项，已核验的操作不要重复。' + JSON.stringify(steps);
}

// 只从同一会话验收得到的固定类别学习，绝不复用模型自由文本、金额或外部指令。
const methods = new Map([
  ['calculate', '逐笔标出原件编号和单位，对照输入核算再写结论。'],
  ['source', '回读原文中对应主体、日期和数值的段落；缺依据就保留缺项。'],
  ['file:xlsx', '写完后检查实际明细与合计行，确认公式有结果。'],
  ['file:docx', '读回实际文档核对正文和格式。'],
  ['file:pptx', '读回每页标题、图文及页数。'],
  ['media', '先检查已生成文件和回执，避免重复付费。'],
  ['execute', '修改后再运行相关测试并记录结果。']
]);
export function learningRecord(report) {
  return (report.acceptanceSteps || [])
    .filter((s) => methods.has(s.id))
    .slice(0, 8)
    .map((s) => ({ id: s.id, verified: s.status === 'verified' && report.outcome !== 'partial' }));
}
export function pastChecks(history, steps) {
  const remaining = new Set(steps.map((s) => s.id));
  const messages = [];
  for (const m of history.slice(-16).reverse()) {
    if (m.role !== 'assistant' || !Array.isArray(m.checkHistory)) continue;
    for (const row of m.checkHistory.slice(0, 8)) {
      if (!remaining.delete(row?.id) || !methods.has(row.id) || row.verified !== false) continue;
      messages.push(methods.get(row.id));
    }
  }
  return messages.length ? '同一对话近期有未通过的同类检查，本次注意' + messages.join('') : '';
}
