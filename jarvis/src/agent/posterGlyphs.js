/** 海报的报错和取字形：从 posterSvg.js 挪出（那边带着 XML 解析库），字体检查只要这两个（2026-12-02 首屏瘦身） */
export const posterError = (message, code = 'POSTER_INPUT', kind = 'input') => Object.assign(new Error(message), { code, kind });
export const posterGlyphs = text => [...new Set([...text].filter(ch => !/\s/u.test(ch)))];
