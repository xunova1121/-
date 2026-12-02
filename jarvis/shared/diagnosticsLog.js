/**
 * 诊断记录（2026-12-02 用户同意）：最近若干次任务用了哪些模型、有没有换备用模型、有没有被服务商审核拒答、
 * 每个工具成没成功和用时、出错类型。出问题时用户在设置里导出发给开发者，不用再靠猜。
 *
 * 只按白名单记字段：不记用户说的话、模型的回答、工具参数和输出、任何密钥。服务器和本机共用。
 */

const clip = (value, n = 80) => (value == null ? null : String(value).replace(/\s+/g, ' ').slice(0, n));
// 报错原因里可能带网址参数或密钥片段：去掉 key/token 之类的值
const scrub = (value) => clip(value)?.replace(/(?:sk|key|token|bearer|password)[-_=:\s]*[A-Za-z0-9._-]{6,}/gi, '［已去除］') ?? null;

export function createDiagnosticsLog({ max = 30, now = Date.now } = {}) {
  const tasks = new Map();
  const touch = (id) => {
    let row = tasks.get(id);
    if (!row) {
      row = { id: clip(id, 40), startedAt: new Date(now()).toISOString(), status: 'running', models: [], fallbacks: [], refusals: 0, tools: [], errors: [], timing: null };
      tasks.set(id, row);
      while (tasks.size > max) tasks.delete(tasks.keys().next().value);
    }
    return row;
  };
  const toolStarts = new Map();

  return {
    begin(id, meta = {}) {
      const row = touch(id);
      if (meta.agent) row.agent = clip(meta.agent, 40);
      if (meta.kind) row.kind = clip(meta.kind, 20);
    },
    event(id, e = {}) {
      if (!id || !e?.type) return;
      const row = touch(id);
      if (e.type === 'diagnostic' && e.phase === 'model_start') {
        if (row.models.length < 40) row.models.push({ model: clip(e.model, 60), protocol: clip(e.protocol, 20), purpose: clip(e.purpose, 30), at: now() });
      } else if (e.type === 'diagnostic' && e.phase === 'canned_refusal') {
        row.refusals++;
      } else if (e.type === 'fallback') {
        if (row.fallbacks.length < 20) row.fallbacks.push({ from: clip(e.from, 60), to: clip(e.to, 60), reason: scrub(e.reason) });
      } else if (e.type === 'tool_start') {
        toolStarts.set(`${id}:${e.id}`, now());
      } else if (e.type === 'tool_end') {
        const started = toolStarts.get(`${id}:${e.id}`);
        toolStarts.delete(`${id}:${e.id}`);
        if (row.tools.length < 80) row.tools.push({ name: clip(e.name, 40), ok: e.ok !== false, ms: Number.isFinite(e.ms) ? e.ms : started ? now() - started : null });
      } else if (e.type === 'error') {
        if (row.errors.length < 10) row.errors.push({ code: clip(e.code, 40), kind: clip(e.kind, 30), message: scrub(e.message ?? e.error) });
      } else if (e.type === 'task_state') {
        row.status = clip(e.status, 20);
        if (e.timing) row.timing = e.timing;
        if ((e.error || e.errorType) && row.errors.length < 10) row.errors.push({ code: clip(e.errorType, 40), kind: null, message: scrub(e.error) });
        if (['done', 'error', 'stopped', 'interrupted', 'needs_review'].includes(e.status)) row.finishedAt = new Date(now()).toISOString();
      }
    },
    end(id, { status = 'done', error = null } = {}) {
      const row = touch(id);
      row.status = clip(status, 20);
      row.finishedAt = new Date(now()).toISOString();
      if (error && row.errors.length < 10) row.errors.push({ code: clip(error.code, 40), kind: clip(error.kind, 30), message: scrub(error.message ?? error) });
    },
    snapshot() {
      return [...tasks.values()].map((row) => ({ ...row, durationMs: row.finishedAt ? Date.parse(row.finishedAt) - Date.parse(row.startedAt) : null })).reverse();
    }
  };
}

/** 导出给用户保存的诊断文件内容 */
export function diagnosticsReport({ source, version = null, tasks = [] }) {
  return {
    note: '未央诊断信息：最近任务用了哪些模型、是否换备用、是否被审核拒答、工具成败与用时、出错类型。不含对话内容、工具参数输出和密钥。',
    source,
    version,
    generatedAt: new Date().toISOString(),
    tasks
  };
}
