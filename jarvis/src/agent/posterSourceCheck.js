import { DOMParser } from '@xmldom/xmldom';
import { openOfficePackage, orderedSlidePaths } from './officePackage.js';
import { throwControl } from '../core/networkRequest.js';
import * as ws from './workspace.js';

function parseXml(xml) {
  return new DOMParser({ onError: () => { throw new Error('源文件 XML 无法解析'); } }).parseFromString(xml, 'application/xml');
}

async function checkSource(file) {
  const blob = await ws.readBlob(file.path);
  if (file.format === 'svg') {
    const root = parseXml(await blob.text()).documentElement;
    return root.localName === 'svg' && root.namespaceURI === 'http://www.w3.org/2000/svg' &&
      ['text', 'path', 'image', 'rect', 'circle', 'polygon'].some(tag => root.getElementsByTagNameNS(root.namespaceURI, tag).length > 0);
  }
  const zip = await openOfficePackage(blob);
  const slides = await orderedSlidePaths(zip);
  if (!zip.file('[Content_Types].xml') || slides.length !== 1) return false;
  const slide = parseXml(await zip.file(slides[0]).async('string'));
  const presentation = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  return slide.documentElement.localName === 'sld' && slide.documentElement.namespaceURI === presentation &&
    Array.from(slide.getElementsByTagNameNS(presentation, 'txBody')).some(body =>
      Array.from(body.getElementsByTagNameNS(drawing, 't')).some(node => node.textContent.trim()));
}

export async function verifyPosterSources(files, request, signal) {
  const checked = [];
  const clauses = request.split(/[，,。；;！!？?\n]/).filter(clause =>
    !/不要|不用|无需|不需要|不(?:必|用|要)?(?:导出|生成|提供)/.test(clause));
  const needsSvg = clauses.some(clause => /\bSVG\b/i.test(clause));
  const needsPptx = clauses.some(clause => /\bPPTX?\b|幻灯片|PowerPoint/i.test(clause)) ||
    (!needsSvg && clauses.some(clause => /可编辑.{0,6}(?:源[稿文件]|版|文件)/.test(clause)));
  for (const [format, requested] of [['svg', needsSvg], ['pptx', needsPptx]]) {
    const file = files.find(item => item.format === format);
    if (!file && !requested) continue;
    throwControl(null, signal);
    let passed = false;
    if (file) {
      try { passed = await checkSource(file); }
      catch (error) { throwControl(error, signal); }
    }
    throwControl(null, signal);
    checked.push({ format, path: file?.path, status: passed ? 'passed' : 'failed' });
  }
  return checked;
}
