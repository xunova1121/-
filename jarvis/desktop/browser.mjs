/**
 * 内置浏览器：对话里点链接、未央替用户操作网页时，网页显示在主窗口右侧“网页”分页里，可一键转到系统浏览器。
 *
 *   - 网页和未央完全隔开：单独的登录存储（persist:jarvis-browser），没有 preload，拿不到未央的任何接口
 *   - 只在里面打开 http / https；mailto、tel 等交给系统，其他协议（file、javascript……）一律不开
 *   - 网页里再点“新窗口”的链接：就在当前窗口打开，不弹一堆窗口
 */
import path from 'node:path';
import fs from 'node:fs';


/** 地址栏输入 → 网址：像网址的补上 https://，否则当搜索词（国内用必应） */
export function addressToUrl(input) {
  const t = String(input ?? '').trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) return safeUrl(t);
  if (!/\s/.test(t) && /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(t)) return safeUrl(`https://${t}`);
  return `https://cn.bing.com/search?q=${encodeURIComponent(t)}`;
}

/** 能在内置浏览器里打开的网址：只要 http / https，其余返回 null */
export function safeUrl(url) {
  try {
    const u = new URL(String(url));
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

/** 交给系统处理的链接（发邮件、打电话） */
const SYSTEM_SCHEME = /^(mailto|tel|sms):/i;

/**
 * 网页贴在主窗口右侧“网页”分页里（2026-12-03 用户：PC 的内置浏览器是弹窗，不是显示在右侧的）：
 * 页面（src/app/browserPane.js）告诉主进程分页显示区域在哪，这里把网页层放在主窗口的那块位置上；
 * 切到别的分页时藏起来但保持加载。工具栏（后退、前进、刷新、地址栏、用系统浏览器打开）由页面自己画。
 * @param {{ WebContentsView, shell, session, here: string, host: () => any }} deps  host：主窗口
 * @returns {{ open: (url: string) => boolean, control: Function, attach: Function, detach: Function, nav: Function }}
 */
export function createBrowser({ WebContentsView, shell, session, here, host }) {
  let page = null;
  let owner = null;
  let shown = false;

  const external = (url) => {
    if (safeUrl(url) || SYSTEM_SCHEME.test(String(url))) shell.openExternal(String(url));
  };
  const tell = (event, payload = {}) => {
    try {
      host()?.webContents?.send('jarvis:browser', { event, ...payload });
    } catch {
      // 主窗口关了
    }
  };
  const state = () => {
    if (!page) return;
    const wc = page.webContents;
    const nav = wc.navigationHistory;
    tell('state', { url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), back: nav.canGoBack(), forward: nav.canGoForward() });
  };

  function ensurePage() {
    const win = host();
    if (!win) throw new Error('未央主窗口还没打开');
    if (page && owner === win) return page;
    // 网页层：不给 preload，单独的存储，和未央本体互不相通
    page = new WebContentsView({
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, session: session.fromPartition('persist:jarvis-browser') }
    });
    owner = win;
    page.setVisible?.(false);
    win.contentView.addChildView(page);
    win.on?.('closed', () => {
      page = owner = null;
      shown = false;
    });
    const wc = page.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      if (safeUrl(url)) wc.loadURL(url);
      else external(url);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => {
      if (safeUrl(url)) return;
      e.preventDefault();
      external(url);
    });
    for (const ev of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(ev, state);
    return page;
  }

  function load(url) {
    ensurePage().webContents.loadURL(url);
    tell('show'); // 页面切到“网页”分页，再把显示区域告诉主进程（attach）
    state();
  }

  // ---------------------------------------------------------------- 让未央操作网页（2026-12-02）
  // 网页控制代码注入到“隔离环境”（和浏览器插件同一机制）：能读、能点网页，但网站自己的脚本看不到也碰不到它；
  // 里面不调模型、没有密钥。打包文件见 pageControl.bundle.js（含 PageAgent 的 page-controller，MIT）。
  const WORLD = 1999;
  let bundle = null;
  const loaded = (wc, ms = 20000) =>
    new Promise((resolve) => {
      if (!wc.isLoading()) return resolve();
      const done = () => {
        clearTimeout(timer);
        wc.off('did-stop-loading', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      wc.on('did-stop-loading', done);
    });
  async function inPage(action, args = {}) {
    if (!page) throw new Error('内置浏览器还没打开网页，先用 browser_open 打开');
    const wc = page.webContents;
    await loaded(wc);
    bundle ??= fs.readFileSync(path.join(here, 'pageControl.bundle.js'), 'utf8');
    const ready = await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: 'typeof globalThis.__weiyangPageControl' }]);
    if (ready !== 'object') await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: bundle }]);
    return wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `globalThis.__weiyangPageControl[${JSON.stringify(action)}](${JSON.stringify(args)})` }], true);
  }
  const CONTROL = new Set(['state', 'label', 'click', 'input', 'select', 'scroll', 'clear']);

  return {
    /** 未央操作网页：open 打开并等加载完；其余在网页隔离环境里执行（只认这几个动作） */
    async control(action, args = {}) {
      if (action === 'open') {
        const target = safeUrl(args.url);
        if (!target) throw new Error('只能打开 http / https 网址');
        load(target);
        await loaded(page.webContents);
        return inPage('state');
      }
      if (action === 'back') {
        if (page?.webContents.navigationHistory.canGoBack()) page.webContents.navigationHistory.goBack();
        await new Promise((r) => setTimeout(r, 300));
        return inPage('state');
      }
      if (!CONTROL.has(action)) throw new Error(`不支持的网页操作：${action}`);
      const out = await inPage(action, args);
      // 点击、输入后页面可能跳转或刷新：等它稳定再交回
      if (['click', 'input', 'select'].includes(action)) {
        await new Promise((r) => setTimeout(r, 400));
        await loaded(page.webContents, 10000);
      }
      return out;
    },
    /** 在右侧“网页”分页里打开（不是 http / https 的不开，返回 false） */
    open(url) {
      const target = safeUrl(url);
      if (!target) return false;
      load(target);
      return true;
    },
    /** 页面告诉主进程：“网页”分页的显示区域（CSS 像素，相对主窗口内容区） */
    attach(bounds = {}) {
      if (!page) return { attached: false };
      const r = (n) => Math.max(0, Math.round(Number(n) || 0));
      page.setBounds({ x: r(bounds.x), y: r(bounds.y), width: r(bounds.width), height: r(bounds.height) });
      page.setVisible?.(true);
      shown = true;
      state();
      return { attached: true };
    },
    /** 切到别的分页、收起右侧面板：藏起来，网页保持加载 */
    detach() {
      if (page) page.setVisible?.(false);
      shown = false;
      return { attached: false };
    },
    get shown() {
      return shown;
    },
    /** 工具栏按钮 */
    nav(action, value) {
      if (!page) return { ok: false };
      const wc = page.webContents;
      const nav = wc.navigationHistory;
      if (action === 'back' && nav.canGoBack()) nav.goBack();
      else if (action === 'forward' && nav.canGoForward()) nav.goForward();
      else if (action === 'reload') wc.isLoading() ? wc.stop() : wc.reload();
      else if (action === 'go') {
        const url = addressToUrl(value);
        if (url) wc.loadURL(url);
      } else if (action === 'external') external(wc.getURL());
      return { ok: true };
    }
  };
}
