// 实时订阅仍逐条发送，回放合并连续文字并保留每个原始序号的边界。
const MAX_EVENTS = 3000,
  MAX_BYTES = 4 * 1024 * 1024,
  MAX_PARTS = 128;
const size = (e) => (e.type === 'text' ? Buffer.byteLength(e.delta) + 48 : Buffer.byteLength(JSON.stringify(e)));
export function appendReplay(task, event) {
  const list = task.events;
  const last = list.at(-1);
  const bytes = size(event);
  task.replayBytes = (task.replayBytes || 0) + bytes;
  if (event.seq > 128 && event.type === 'text' && last?.type === 'text' && last.seq + 1 === event.seq && (last.parts?.length || 1) < MAX_PARTS) {
    if (!last.parts) last.parts = [last.delta];
    last.parts.push(event.delta);
    last.delta += event.delta;
    last.seq = event.seq;
    last.bytes += bytes;
  } else list.push({ ...event, bytes });
  if (list.length <= MAX_EVENTS && task.replayBytes <= MAX_BYTES) return;
  // 优先淘汰瞬时进度，按批回收，终态另有完整正文和文件回执。
  const keep = [];
  for (let i = 0; i < list.length; i++) {
    const old = list[i];
    if (i < list.length / 2 && ['state', 'tool_progress', 'diagnostic'].includes(old.type)) task.replayBytes -= old.bytes;
    else keep.push(old);
  }
  let start = 0;
  while (start < keep.length - 1 && (keep.length - start > MAX_EVENTS * 0.85 || task.replayBytes > MAX_BYTES * 0.85)) {
    const removed = keep[start++];
    if (removed.type === 'text') task.trimmedText = removed.seq;
    task.replayBytes -= removed.bytes;
  }
  task.events = keep.slice(start);
}

export function replayAfter(task, after = 0) {
  const items = [];
  if (task.trimmedText > after)
    items.push({ type: 'tool_progress', id: 'history', seq: task.trimmedText, text: '较早的流式片段已归档，完整回答以最终消息为准。' });
  for (const { parts, bytes, ...event } of task.events) {
    if (event.seq <= after) continue;
    if (parts && after > event.seq - parts.length) event.delta = parts.slice(parts.length - (event.seq - after)).join('');
    items.push(event);
  }
  return items;
}
