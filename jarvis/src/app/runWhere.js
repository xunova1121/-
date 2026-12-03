/**
 * 输入框里选“在哪做”（2026-12-03 用户：PC 能否和其他智能体一样，在对话框里点一下就是本地，默认是服务器；手机版也是这个原则）：
 *   - 服务器（默认）：和以前一样交给未央服务器做
 *   - 本机：这段对话在这台电脑 / 这部手机上做（本机的文件、内置浏览器、软件），
 *     模型仍用服务器上设的那个（经 /api/server/pc-model 转接），密钥留在服务器，不用同步到本机
 * 只在连着服务器、并且是电脑版或手机 App 时出现；按对话记住，新对话默认服务器。
 */
import { DESKTOP, storage as appStorage, toast } from './env.js';
import { MOBILE } from '../config.js';
import { createRunPlaceStore } from '../core/runPlace.js';

export { runsHere } from '../core/runPlace.js';

export function createRunWhere(app) {
  const canLocal = Boolean(DESKTOP || MOBILE);
  const store = createRunPlaceStore(appStorage);
  const memo = new Map(); // 存不了时兜底
  const isLocal = () => {
    const id = app.session?.id;
    return memo.has(id) ? memo.get(id) : store.isLocal(id);
  };

  const form = document.querySelector('#inputbar');
  const anchor = form?.querySelector('#model-chip');
  if (!canLocal || !anchor) return { runLocal: () => false, refreshRunWhere: () => {} };

  const chip = Object.assign(document.createElement('button'), { type: 'button', className: 'run-where-chip', id: 'run-where' });
  chip.setAttribute('aria-haspopup', 'menu');
  chip.setAttribute('aria-expanded', 'false');
  const menu = Object.assign(document.createElement('div'), { className: 'run-where-menu', id: 'run-where-menu', hidden: true });
  menu.setAttribute('role', 'menu');
  const here = MOBILE ? '本机（这部手机）' : '本机（这台电脑）';
  const options = [
    { local: false, icon: '☁', title: '服务器', note: '在未央服务器上运行（默认）' },
    { local: true, icon: MOBILE ? '📱' : '🖥', title: here, note: '在这里运行，模型仍用服务器上设的' }
  ];
  for (const o of options) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'run-where-option' });
    b.setAttribute('role', 'menuitemradio');
    b.dataset.local = String(o.local);
    b.innerHTML = `<span class="run-where-icon" aria-hidden="true">${o.icon}</span><span><b></b><small></small></span><span class="run-where-check" aria-hidden="true">✓</span>`;
    b.querySelector('b').textContent = o.title;
    b.querySelector('small').textContent = o.note;
    b.addEventListener('click', () => {
      choose(o.local);
      close();
    });
    menu.append(b);
  }
  anchor.before(chip);
  form.append(menu);

  function close() {
    menu.hidden = true;
    chip.setAttribute('aria-expanded', 'false');
  }
  chip.addEventListener('click', () => {
    if (app.active && !app.active.streamDone) return toast('这一轮做完再切换');
    menu.hidden = !menu.hidden;
    chip.setAttribute('aria-expanded', String(!menu.hidden));
  });
  document.addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && e.target !== chip && !chip.contains(e.target)) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });

  function choose(local) {
    const id = app.session?.id;
    if (!id) return;
    memo.set(id, local);
    store.set(id, local);
    refresh();
  }

  function refresh() {
    chip.hidden = !app.server;
    const local = isLocal();
    chip.textContent = `${local ? (MOBILE ? '📱 本机' : '🖥 本机') : '☁ 服务器'} ▾`;
    chip.title = local ? `${here}运行，模型用服务器上设的。点击切换` : '在未央服务器上运行。点击切换到本机';
    chip.classList.toggle('local', local);
    document.body.classList.toggle('run-local', Boolean(app.server && local));
    for (const b of menu.querySelectorAll('.run-where-option')) b.setAttribute('aria-checked', String(b.dataset.local === String(local)));
  }

  return {
    /** 当前对话选了本机吗（只在连着服务器时有意义） */
    runLocal: () => Boolean(app.server) && isLocal(),
    refreshRunWhere: refresh
  };
}
