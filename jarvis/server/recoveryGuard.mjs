import { createHash } from 'node:crypto';
const guarded =
  /^(?:generate_image|process_image|sing_song|create_document|write_long_document|write_professional_document|write_file|edit_file|edit_spreadsheet|edit_office_document|schedule_task|make_poster|create_visual_demo)$/;
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, canonical(value[k])])
  );
}
// 只对同一任务的显式续做生效，普通新请求可以重新生成。参数仅存摘要。
export function operationStart(event, previous) {
  if (event.type !== 'tool_start' || !guarded.test(event.name)) return event;
  const key = createHash('sha256')
    .update(JSON.stringify([event.name, canonical(event.args)]))
    .digest('hex');
  if (previous?.inFlight?.some((item) => item.name === event.name))
    throw Object.assign(new Error('上次操作的结果未知，请先核实实际产物或订单，不自动重放。'), { code: 'OPERATION_UNKNOWN' });
  if (previous?.steps?.some((item) => item.ok && item.operation === key))
    throw Object.assign(new Error('原任务已执行相同操作，请读取已有产物，只补缺项。'), { code: 'OPERATION_REPEATED' });
  return { ...event, operation: key };
}
