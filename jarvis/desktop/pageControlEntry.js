/**
 * 内置浏览器里操作网页的那一半（打包成 desktop/pageControl.bundle.js 注入网页的隔离环境）：
 * 读网页、给可操作元素编号、按编号点击 / 输入 / 选择 / 滚动。不调模型、不碰密钥——模型由未央自己调。
 * 读网页和操作元素用的是阿里巴巴开源的 PageAgent 的 @page-agent/page-controller（MIT，见打包文件开头的许可说明）。
 */
import { PageController } from '@page-agent/page-controller';

const controller = new PageController({ enableMask: false, viewportExpansion: 0 });
// 密码框、银行卡号这类不交给模型代填
const SECRET = /password|passwd|pwd|card.?num|cvv|cvc|security.?code/i;
const describe = (el) => (el ? [el.innerText, el.value, el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder'), el.getAttribute('alt')].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '');
const element = (index) => controller.selectorMap?.get(Number(index))?.ref ?? null;

globalThis.__weiyangPageControl = {
  async state() {
    const s = await controller.getBrowserState();
    return { url: s.url, title: s.title, header: s.header, content: String(s.content).slice(0, 30000), footer: s.footer };
  },
  async label({ index }) {
    await controller.updateTree();
    const el = element(index);
    return { found: Boolean(el), text: describe(el), tag: el?.tagName?.toLowerCase() ?? null, type: el?.getAttribute?.('type') ?? null };
  },
  async click({ index }) {
    return controller.clickElement(Number(index));
  },
  async input({ index, text }) {
    const el = element(index);
    if (el && (el.type === 'password' || SECRET.test(`${el.name || ''} ${el.id || ''} ${el.autocomplete || ''}`))) return { success: false, message: '这是密码、卡号一类的输入框，未央不代填，请用户自己输入' };
    return controller.inputText(Number(index), String(text ?? ''));
  },
  async select({ index, option }) {
    return controller.selectOption(Number(index), String(option ?? ''));
  },
  async scroll({ down = true, pages = 1 }) {
    return controller.scroll({ down: Boolean(down), numPages: Math.max(0.5, Math.min(5, Number(pages) || 1)) });
  },
  async clear() {
    await controller.cleanUpHighlights();
    return { success: true, message: '' };
  }
};
