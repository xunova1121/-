import { afterEach, expect, it, vi } from 'vitest';
import { createServerClient } from '../src/core/serverClient.js';
import { createNativeSaver } from '../src/mobile/saveNative.js';
import { wrapFetch } from '../src/mobile/nativeFetch.js';

afterEach(() => vi.unstubAllGlobals());
const ios = { getPlatform: () => 'ios', isNativePlatform: () => true, isPluginAvailable: () => false };

it('iOS 无流插件时，恢复联网仍按游标分批取任务进度', async () => {
  vi.stubGlobal('Capacitor', ios);
  const fetchImpl = vi.fn(async () => new Response('data: {}\n\n'));
  const client = createServerClient({ base: 'https://server.example', fetchImpl });
  expect(client.streaming).toBe(false);
  await client.events('task', 21);
  expect(fetchImpl.mock.calls[0][0]).toContain('/task/events?after=21&batch=1');
});

it('iOS 内置资源不经过外部网络', async () => {
  const web = vi.fn(async () => new Response('ok'));
  const native = vi.fn();
  const fetch = wrapFetch(web, native, 'capacitor://localhost/index.html', {});
  await fetch('./assets/example.js');
  expect(web).toHaveBeenCalledOnce();
  expect(native).not.toHaveBeenCalled();
});

it('iPhone 下载文件保存到应用文档目录', async () => {
  vi.stubGlobal('Capacitor', ios);
  const writeFile = vi.fn().mockResolvedValue({});
  const save = createNativeSaver({ Filesystem: { writeFile }, Directory: { Documents: 'DOCUMENTS' } });
  expect(await save(new Blob(['ok']), '报告.txt')).toContain('未央 / Jarvis / 报告.txt');
  expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'Jarvis/报告.txt', directory: 'DOCUMENTS' }));
});
