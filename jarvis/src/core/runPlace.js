/** 输入框选“在哪做”的判断和记忆（不碰页面，方便测试）；界面见 src/app/runWhere.js */
const KEY = 'jarvis.runLocal.v1';
const KEEP = 300;

/** 这一轮在本机做吗：选了本机，或（选服务器时）明显要动这台电脑的事（computerKind，电脑版原有规则） */
export function runsHere({ server, canLocal, chosenLocal, computerKind, desktop }) {
  if (!server) return false;
  if (canLocal && chosenLocal) return true;
  return Boolean(desktop && computerKind);
}

/** 记住哪些对话选了本机（只存对话编号，最多 KEEP 个） */
export function createRunPlaceStore(storage) {
  const read = () => {
    try {
      const list = JSON.parse(storage?.getItem(KEY) || '[]');
      return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  return {
    isLocal: (id) => Boolean(id) && read().includes(id),
    set(id, local) {
      if (!id) return;
      const list = read().filter((x) => x !== id);
      if (local) list.push(id);
      try {
        storage?.setItem(KEY, JSON.stringify(list.slice(-KEEP)));
      } catch {
        /* 存不了：这次打开期间仍按选的做 */
      }
    }
  };
}
