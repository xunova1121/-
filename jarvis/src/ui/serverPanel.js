import { createServerUsersPanel } from './serverUsersPanel.js';
import { saveFile } from './saveFile.js';
import { localDiagnostics } from '../app/localDiagnostics.js';
import { diagnosticsReport } from '../../shared/diagnosticsLog.js';
/**
 * 设置 → 服务器模式：填网址和访问密码登录；开关；把本机的模型设置（含密钥）传到服务器。
 * 开关切换后重新加载页面：对话列表要换成服务器上的（或换回本机的）。
 */
import { loadServerSettings, saveServerSettings, createServerClient, normalizeUrl } from '../core/serverClient.js';
import { listLocal } from '../agent/sessions.js';
import { createServerSecurityPanel } from './serverSecurityPanel.js';
import { initCodeReposPanel } from './codeReposPanel.js';
import { serverRequestLabel, serverRequestDiagnostic } from '../core/serverConnection.js';

const $ = (s) => document.querySelector(s);

/**
 * @param {{ getLlmConfig: () => object, toast: (t: string) => void, reload?: () => void, onConfigSaved?: () => void, onImported?: () => void }} o
 */
export function initServerPanel({ getLlmConfig, toast, reload = () => location.reload(), onConfigSaved = () => {}, onImported = () => {}, onOpenModels }) {
  const on = $('#server-on');
  if (!on) return;
  initCodeReposPanel();
  const status = $('#server-status');
  const cfg = loadServerSettings();
  $('#server-url').value = cfg.url;
  $('#server-pass').placeholder = '主人密码 / 个人访问码';
  $('#server-pass').setAttribute('aria-label', '主人密码或个人访问码');
  on.checked = cfg.enabled;
  on.disabled = !cfg.token;
  const say = (t) => { status.textContent = t; };
  // 编辑地址不等于已登录新服务器；不能把旧凭证带到尚未验证的新地址。
  const client = () => {
    const saved = loadServerSettings();
    if (!saved.url || !saved.token) throw Object.assign(new Error('请先登录服务器'), { status: 401 });
    return createServerClient({ base: saved.url, token: saved.token });
  };

  $('#server-net')?.after(createServerSecurityPanel({ client, toast }), createServerUsersPanel({ client, toast }));

  // 最近几次请求花了多久、走的哪种网络：还嫌慢时截图这一行，能看出卡在哪
  function showNet() {
    const list = globalThis.__jarvisServerClient?.timings ?? [];
    $('#server-net').textContent = list.length
      ? `最近请求：${list.slice(0, 5).map((t) => `${serverRequestLabel(t.path)} ${(t.ms / 1000).toFixed(1)} 秒（${serverRequestDiagnostic(t)}）${t.via ? `·${t.via === 'native' ? '原生网络' : '网页网络'}` : ''}`).join('；')}`
      : '';
  }
  if ($('#server-net')) addEventListener('jarvis:panel', (e) => { if (e.detail === 'settings') showNet(); });

  async function check() {
    showNet();
    if (!cfg.enabled || !cfg.token) { say(cfg.token ? '已登录，未开启' : '还没登录'); return; }
    try {
      const s = await client().status();
      say(`已连接 ${normalizeUrl(cfg.url)} · ${s.tasks.length ? `正在做 ${s.tasks.length} 个任务` : '空闲'}`);
    } catch (e) { say(`连不上服务器：${e.message}`); }
    showVersion();
  }

  $('#btn-server-login').addEventListener('click', async () => {
    const url = normalizeUrl($('#server-url').value);
    const pass = $('#server-pass').value;
    if (!url || !pass) { say('请填网址和主人密码或个人访问码'); return; }
    say('正在登录…');
    try {
      const account = await createServerClient({ base: url }).loginAccount(pass);
      saveServerSettings({ url, ...account, enabled: true });
      $('#server-pass').value = '';
      toast('已开启服务器模式，正在切换到服务器上的对话');
      reload();
    } catch (e) { say(e.status === 401 ? '密码不对' : `登录失败：${e.message}`); }
  });

  on.addEventListener('change', () => {
    saveServerSettings({ ...loadServerSettings(), enabled: on.checked });
    toast(on.checked ? '已开启服务器模式' : '已关闭服务器模式，任务回到本机做');
    reload();
  });

  // 服务器版本和自动更新：显示当前版本、上次检查的结果；“立即更新”让服务器马上检查并安装新版（服务会重启 1–3 分钟）
  const verLine = (u) => {
    const last = u.last ? `；${u.last.at} ${u.last.message}` : '';
    return `服务器版本 ${u.version || '未知'} · ${u.auto ? '每天凌晨自动更新' : '还没装自动更新（在服务器上用新版安装包运行一次 install.sh）'}${last}`;
  };
  async function showVersion() {
    if (!cfg.enabled || !cfg.token) return;
    try { $('#server-version').textContent = verLine(await client().updateInfo()); } catch { /* 旧版服务器没有这个接口 */ }
  }
  // 导出诊断信息：连着服务器导出服务器上的，否则导出本机的；只有模型、用时、工具成败和出错类型，不含对话内容和密钥（2026-12-02）
  $('#btn-diagnostics')?.addEventListener('click', async () => {
    const btn = $('#btn-diagnostics');
    btn.disabled = true;
    try {
      const report = loadServerSettings().enabled && loadServerSettings().token ? await client().diagnostics() : diagnosticsReport({ source: 'local', tasks: localDiagnostics.snapshot() });
      const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace(/[-: ]/g, '').slice(0, 12);
      say(await saveFile(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), `未央诊断-${stamp}.json`) + `（最近 ${report.tasks?.length ?? 0} 次任务）`);
    } catch (error) {
      say(`导出诊断信息失败：${error.message}`);
    } finally {
      btn.disabled = false;
    }
  });
  $('#btn-server-update').addEventListener('click', async () => {
    if (!loadServerSettings().token) { say('请先登录'); return; }
    const btn = $('#btn-server-update');
    btn.disabled = true;
    try {
      const before = await client().updateInfo().catch(() => ({}));
      await client().requestUpdate();
      say('已让服务器检查更新：有新版会自动安装，服务重启 1–3 分钟；有任务在做时先等它做完再重启（最多等 15 分钟）');
      // 每 5 秒看一次，最多 20 分钟（可能要等任务做完；重启那会儿连不上是正常的）
      for (let i = 0; i < 240; i++) {
        await new Promise((r) => setTimeout(r, 5000));
        const u = await client().updateInfo().catch(() => null);
        if (!u) { $('#server-version').textContent = '服务器正在重启…'; continue; }
        $('#server-version').textContent = verLine(u);
        const fresh = u.last && u.last.at !== before.last?.at;
        if (!u.requested && fresh && ['latest', 'done', 'error'].includes(u.last.state)) {
          say(u.last.state === 'error' ? `更新没成功：${u.last.message}` : u.last.message);
          if (u.last.state === 'done') onConfigSaved();
          break;
        }
      }
    } catch (e) { say(`没能更新：${e.message}`); } finally { btn.disabled = false; }
  });

  $('#btn-server-config').addEventListener('click', async () => {
    if (onOpenModels) { onOpenModels(); return; }
    if (!loadServerSettings().token) { say('请先登录'); return; }
    try {
      const { voice, stt, ...models } = getLlmConfig(); // 语音还在手机上，不用传
      await client().putConfig(models);
      say('已把模型设置传到服务器（密钥经 HTTPS 加密传输，只存在服务器上）');
      onConfigSaved();
    } catch (e) { say(`上传失败：${e.message}`); }
  });
  // 把本机保存的对话一段段传上去（服务器上已有的跳过）；图片缩略图不传，省流量
  $('#btn-server-import').addEventListener('click', async () => {
    if (!loadServerSettings().token) { say('请先登录'); return; }
    const btn = $('#btn-server-import');
    btn.disabled = true;
    try {
      const all = (await listLocal()).filter((x) => x.messages?.length);
      if (!all.length) { say('本机没有保存的对话'); return; }
      let done = 0, skipped = 0, failed = 0;
      for (const [i, one] of all.entries()) {
        say(`正在上传第 ${i + 1} / ${all.length} 段对话…`);
        try {
          const r = await client().importSession({ ...one, messages: one.messages.map(({ thumbs, ...m }) => m) });
          if (r.skipped) skipped++; else done++;
        } catch { failed++; }
      }
      say(`传好了 ${done} 段${skipped ? `，${skipped} 段服务器上已经有了` : ''}${failed ? `，${failed} 段没传上去（可以再点一次）` : ''}`);
      onImported();
    } finally { btn.disabled = false; }
  });
  check();
}

