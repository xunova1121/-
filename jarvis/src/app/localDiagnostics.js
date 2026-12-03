/** 本机模式（不连服务器）的诊断记录：和服务器同一套白名单（见 shared/diagnosticsLog.js） */
import { createDiagnosticsLog } from '../../shared/diagnosticsLog.js';

export const localDiagnostics = createDiagnosticsLog();
let seq = 0;

/** 包一层本轮事件：记诊断后照常交给原来的处理 */
export function withDiagnostics(emit) {
  const id = `local-${Date.now().toString(36)}-${++seq}`;
  localDiagnostics.begin(id, { kind: 'local' });
  return (event) => {
    try {
      localDiagnostics.event(id, event);
    } catch {
      // 诊断记录出错不影响对话
    }
    return emit(event);
  };
}
