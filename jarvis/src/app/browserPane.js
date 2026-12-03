/**
 * 电脑版右侧“网页”分页（2026-12-03 用户：PC 的内置浏览器是弹窗，不是显示在右侧的）：
 * 网页本身是主进程放在主窗口上的一层（desktop/browser.mjs），这里画工具栏，并把分页的显示区域告诉主进程；
 * 分页没在显示、右侧面板收起、或有对话框打开（网页那层会盖住它）时，让主进程先把网页藏起来。
 * 网页和未央互不相通，未央替用户操作网页见 desktopTools.createBrowserTools。
 */
const DESKTOP = typeof window !== 'undefined' ? window.jarvisDesktop : null;

export function createBrowserPane(app) {
  const pane = document.querySelector('[data-pane="browser"]');
  const railButton = document.querySelector('.rail-btn[data-panel="browser"]');
  if (!DESKTOP?.onBrowser || !pane) {
    pane?.remove();
    railButton?.remove();
    return {};
  }
  const host = pane.querySelector('#browser-host');
  const address = pane.querySelector('#browser-address');
  const title = pane.querySelector('#browser-title');
  const back = pane.querySelector('#browser-back');
  const forward = pane.querySelector('#browser-forward');
  const reload = pane.querySelector('#browser-reload');
  let opened = false;
  let last = '';

  const nav = (action, value) => DESKTOP.invoke('browserNav', { action, value }).catch(() => {});
  back.addEventListener('click', () => nav('back'));
  forward.addEventListener('click', () => nav('forward'));
  reload.addEventListener('click', () => nav('reload'));
  pane.querySelector('#browser-external').addEventListener('click', () => nav('external'));
  pane.querySelector('#browser-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (address.value.trim()) nav('go', address.value.trim());
  });

  /** 显示区域变了、分页切换、对话框开关：告诉主进程网页放哪或藏起来 */
  function sync() {
    if (!opened) return;
    // 工作台布局下打开“网页”：对话留左边、网页在右边（workbenchNavigation.css 的 browser-split）
    const split = !pane.hidden && !document.body.classList.contains('side-closed');
    if (document.body.classList.contains('browser-split') !== split) document.body.classList.toggle('browser-split', split);
    const rect = host.getBoundingClientRect();
    const visible = !pane.hidden && rect.width > 40 && rect.height > 40 && host.offsetParent !== null && !document.querySelector('dialog[open]');
    const key = visible ? [rect.left, rect.top, rect.width, rect.height].map(Math.round).join(',') : 'hidden';
    if (key === last) return;
    last = key;
    if (visible) DESKTOP.invoke('browserAttach', { x: rect.left, y: rect.top, width: rect.width, height: rect.height }).catch(() => {});
    else DESKTOP.invoke('browserDetach').catch(() => {});
  }
  const schedule = () => requestAnimationFrame(sync);
  new ResizeObserver(schedule).observe(host);
  new MutationObserver(schedule).observe(document.body, { attributes: true, attributeFilter: ['class', 'hidden', 'open'], subtree: true });
  window.addEventListener('resize', schedule);

  DESKTOP.onBrowser((info = {}) => {
    if (info.event === 'show') {
      opened = true;
      railButton.hidden = false;
      last = '';
      app.showPanel?.('browser');
      schedule();
    } else if (info.event === 'state') {
      if (document.activeElement !== address) address.value = info.url || '';
      title.textContent = info.title || '网页';
      back.disabled = !info.back;
      forward.disabled = !info.forward;
      reload.textContent = info.loading ? '✕' : '↻';
      reload.title = info.loading ? '停止' : '刷新';
    }
  });
  return { syncBrowserPane: schedule };
}
