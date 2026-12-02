/** 把 desktop/pageControlEntry.js 打成一个注入网页隔离环境用的文件（desktop/pageControl.bundle.js）；--check 只核对是否需要重建 */
import { build } from 'esbuild';
import fs from 'node:fs/promises';
const check = process.argv.includes('--check');
const license = (await fs.readFile('node_modules/@page-agent/page-controller/LICENSE', 'utf8')).trim();
const motion = await fs.readFile('node_modules/ai-motion/LICENSE', 'utf8').then((t) => t.trim()).catch(() => 'ai-motion 0.4.8: MIT License');
const banner = `/*!\n * 未央内置浏览器网页控制（自动生成，勿手改：node scripts/build-page-control.mjs）\n * 含 @page-agent/page-controller 1.12.4（https://github.com/alibaba/page-agent）与 ai-motion 0.4.8，均为 MIT 许可：\n *\n${[license, motion].join('\n\n').split('\n').map((line) => ` * ${line}`.trimEnd()).join('\n')}\n */`;
const result = await build({ entryPoints: ['desktop/pageControlEntry.js'], bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', minify: true, write: false, banner: { js: banner }, loader: { '.css': 'text' }, legalComments: 'none' });
const text = result.outputFiles[0].text;
if (check) {
  if ((await fs.readFile('desktop/pageControl.bundle.js', 'utf8').catch(() => '')) !== text) throw Error('desktop/pageControl.bundle.js 与源码不一致，请运行 node scripts/build-page-control.mjs');
  console.log('网页控制打包文件与源码一致');
} else {
  await fs.writeFile('desktop/pageControl.bundle.js', text);
  console.log(`已生成 desktop/pageControl.bundle.js（${Math.round(text.length / 1024)} KB）`);
}
