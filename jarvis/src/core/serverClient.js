import { userStorageSuffix } from './userStorage.js';
import { createAgentProfileClient } from './agentProfileClient.js';
import { createStudioClient } from './studioClient.js';
import { createPhoneClient } from './phoneClient.js';
import { createTenderClient } from './tenderClient.js';
import { onServerResume } from './serverResume.js';
import { canStreamTaskStart, startAndStreamTask } from './serverTaskStream.js';
import { serverModelPreview } from './serverModelPreview.js';
/**
 * 服务器模式的客户端：手机 / 电脑把任务交给自己的云服务器做（服务器端见 server/serverMode.mjs）。
 *
 *   createServerClient({ base, token })  登录后的各种请求
 *   runRemote(client, o)                 和 runAgent 一样的用法：发任务、把服务器的进度事件交给 emit，做完返回结果。
 *                                        网络断了自动重连，从断开的地方接着收；用户叫停时让服务器也停下
 *   remoteSessions(client)               对话的读写交给服务器（sessions.useRemote 用）
 */
import { errorKind } from './suggest.js';
import { retryWait } from '../llm/openai.js';
import { abortableFetch, withAbortSignals } from './abortableFetch.js';
const KEY = 'jarvis.server.v1';
const DEVICE_KEY = 'jarvis.server.device.v1';
const migrations = new Map(); // 最多16台服务器，合并同一浏览器并发的旧登录换发。
function deviceId() {
  try {
    const saved = globalThis.localStorage?.getItem(DEVICE_KEY);
    if (/^[\w-]{16,100}$/.test(saved || '')) return saved;
  } catch { /* 存储受限时只用本次页面设备编号。 */ }
  const value = globalThis.crypto?.randomUUID?.() || 'device_' + Date.now().toString(36) + Math.random().toString(36).slice(2);
  try { globalThis.localStorage?.setItem(DEVICE_KEY, value); } catch { /* 不保存密码。 */ }
  return value;
}

/** 设置：{ url, token, enabled }，只存此设备登录凭证，不存访问密码。 */
export function loadServerSettings(storage = globalThis.localStorage) {
  try { return { url: '', token: '', enabled: false, ...JSON.parse(storage?.getItem(KEY) || '{}') }; } catch { return { url: '', token: '', enabled: false }; }
}
export function saveServerSettings(s, storage = globalThis.localStorage) {
  try { storage?.setItem(KEY, JSON.stringify({ url: s.url || '', token: s.token || '', enabled: Boolean(s.enabled), ...(s.userId && { userId: s.userId, role: s.role }) })); } catch { /* 存不了就算了 */ }
}
/** 网址整理成 https://域名（去掉结尾的 /） */
export const normalizeUrl = (u) => {
  const t = String(u || '').trim().replace(/\/+$/, '');
  return !t ? '' : /^https?:\/\//i.test(t) ? t : `https://${t}`;
};

/** 把 SSE 文本切成事件：返回解析出的事件和没收完的剩余部分 */
export function parseSse(buf) {
  const events = [];
  const blocks = buf.split('\n\n');
  const rest = blocks.pop();
  for (const b of blocks) {
    const line = b.split('\n').find((l) => l.startsWith('data: '));
    if (!line) continue;
    try { events.push(JSON.parse(line.slice(6))); } catch { /* 不完整或心跳 */ }
  }
  return { events, rest };
}

/** Blob → Base64（分段转换，大文件也不会超出调用栈） */
export async function toBase64(blob) {
  const u8 = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const finish = () => { signal?.removeEventListener('abort', abort); resolve(); };
  const t = setTimeout(finish, ms);
  const abort = () => { clearTimeout(t); signal?.removeEventListener('abort', abort); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); };
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
});

/**
 * @param {{ base: string, token?: string, fetchImpl?: typeof fetch }} o
 */
/** 发任务第一次最多等多久（之后换新连接重发） */
export const FIRST_WRITE_MS = 6000;
/** 边收边显示：这么久还没收到任何东西就算这条路不通，退回一次给全的方式 */
export const STREAM_FIRST_MS = 6000;
/** 唤醒连接的最短间隔 */
const WARM_GAP_MS = 30_000;
export const QUICK_READ_MS = 5000;
/** 边收边显示失败后，隔多久再试一次（原来 24 小时） */
export const STREAM_RETRY_MS = 10 * 60_000;

export function createServerClient({ base, token = '', fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 20000 }) {
  const root = normalizeUrl(base);
  const preview = serverModelPreview();
  const account = loadServerSettings();
  const quickRead = (path, options = {}) => req(path, { timeout: Math.min(timeoutMs, QUICK_READ_MS), ...options });
  const thisDevice = deviceId();
  async function migrate(signal) {
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('已停止'), { name: 'AbortError' });
    if (!/^[a-f0-9]{64}$/.test(token)) return;
    const saved = loadServerSettings();
    if (normalizeUrl(saved.url) === root && saved.token && saved.token !== token && !/^[a-f0-9]{64}$/.test(saved.token)) { token = saved.token; return; }
    let pending = migrations.get(root);
    if (!pending || pending.old !== token) {
      if (migrations.size >= 16 && !migrations.has(root)) migrations.delete(migrations.keys().next().value);
      const old = token;
      pending = { old, promise: (async () => {
        // 登录换发是一次性事务：调用者停止查天气等操作不能半途丢掉新凭证。
        const res = await send('/api/server/auth/migrate', { method: 'POST', body: {}, headers: { 'x-jarvis-device': thisDevice }, timeout: timeoutMs });
        if (res.status === 404) return old; // 新客户端连旧服务时沿用既有登录，升级服务后再换发。
        const result = await res.json().catch(() => ({}));
        if (!res.ok || !/^[A-Za-z0-9_-]{43,}$/.test(result.token || '')) throw Object.assign(new Error('服务器登录换发未完成，请在服务器设置核对登录状态'), { status: res.status || 401, code: 'SESSION_MIGRATION' });
        const current = loadServerSettings();
        if (normalizeUrl(current.url) === root && current.token === old) saveServerSettings({ ...current, token: result.token, ...(result.userId && { userId: result.userId, role: result.role }) });
        return result.token;
      })() };
      migrations.set(root, pending);
      pending.promise.finally(() => { if (migrations.get(root) === pending) migrations.delete(root); }).catch(() => {});
    }
    const transaction = pending.promise.then(value => { token = value; return value; });
    if (!signal) { await transaction; return; }
    await new Promise((resolve, reject) => {
      const stop = () => reject(signal.reason ?? Object.assign(new Error('已停止'), { name: 'AbortError' }));
      if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
      transaction.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
  }
  /** 最近几次请求花了多久、走的哪种网络（设置 → 服务器模式里显示，查“为什么慢”用） */
  const timings = [];
  const responseTimings = new WeakMap();
  let taskProtocol = null;
  const requestId = () => globalThis.crypto?.randomUUID?.() || 'r_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2);
  async function retryWriteIfSupported(path, payload, e) {
    if (e.status || (e.name === 'AbortError' && !e.timeout)) throw e;
    taskProtocol ??= quickRead('/api/server/status', { retry: false }).then((x) => Boolean(x.features?.taskRequestIds)).catch(() => false);
    if (!(await taskProtocol)) throw e;
    return req(path, { method: 'POST', body: payload });
  }
  async function taskWrite(path, body) {
    // 只有服务器明确支持请求去重时才重试写请求；旧服务器保持不自动重发。
    const payload={...body,requestId:body.requestId||requestId()};
    // 手机放一会儿再发，旧连接常常已经悄悄断了，请求会一直挂着等超时：第一次只等几秒就换新连接重发
    // （服务器按请求编号去重，重发不会做两遍）；带图片的数据大，照旧多等
    const firstTimeout = body.images?.length ? timeoutMs : Math.min(FIRST_WRITE_MS, timeoutMs);
    try{return await req(path,{method:'POST',body:payload,timeout:firstTimeout});}
    catch(e){return retryWriteIfSupported(path, payload, e);}
  }
  const note = (path, t0, ok, extra = {}) => {
    const via = globalThis.__jarvisNetVia?.(`${root}${path}`);
    timings.unshift({ path: path.split('?')[0], ms: Date.now() - t0, ok, ...(via && { via }), at: Date.now(), ...extra });
    timings.length = Math.min(timings.length, 8);
    return timings[0];
  };
  async function send(path, { method, body, signal, headers, binary, stream, timeout, attempt = 1 }) {
    // 超时：网络卡住时不一直等，报错让上层重试或提示（事件流不设，它本来就一直开着）
    const ctrl = new AbortController();
    const stop = () => ctrl.abort(signal?.reason);
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    const timer = timeout ? setTimeout(() => { ctrl.timedOut = true; ctrl.abort(); }, timeout) : 0;
    const t0 = Date.now();
    try {
      const res = await abortableFetch(fetchImpl, `${root}${path}`, {
        method, signal: ctrl.signal,
        ...(timeout && { connectTimeout: Math.min(timeout, 20000), readTimeout: timeout }),
        // 手机 App 退到原生网络时：binary 让它按原始字节读（不然 Word、图片这类文件会被当成文字读坏）
        ...(binary && { binary: true }),
        // stream：要边收边显示（事件流），手机 App 不走一次性返回的原生网络
        ...(stream && { stream: true }),
        headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && !(body instanceof Blob) && { 'Content-Type': 'application/json' }), ...headers },
        ...(body !== undefined && { body: body instanceof Blob ? body : JSON.stringify(body) })
      });
      const receipt = note(path, t0, res.ok, { method, status: res.status, kind: res.ok ? 'response' : 'api', attempt });
      responseTimings.set(res, { path: receipt.path, method, status: res.status, kind: receipt.kind, attempt });
      return res;
    } catch (e) {
      const failure = signal?.aborted ? signal.reason ?? e : ctrl.timedOut
        ? Object.assign(new Error(`连服务器超时（${Math.round(timeout / 1000)} 秒没有回应）`), { timeout: true, kind: 'timeout', name: 'TimeoutError' }) : e;
      const receipt = note(path, t0, false, { method, status: Number.isFinite(failure?.status) ? failure.status : 0, kind: errorKind(failure), attempt });
      if (failure && typeof failure === 'object' && Object.isExtensible(failure)) failure.requestTiming = receipt;
      throw failure;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  }
  async function req(path, { method = 'GET', body, raw = false, signal, headers = {}, binary = false, stream = false, timeout = raw ? 0 : timeoutMs, retry = true } = {}) {
    if (path !== '/api/server/login') await migrate(signal);
    let res;
    try {
      res = await send(path, { method, body, signal, headers, binary, stream, timeout });
    } catch (e) {
      // 读数据的请求网络一抖就失败：再试一次（写数据的不重试，免得做两遍）
      if (!retry || method !== 'GET' || signal?.aborted || e?.code === 'RETRIEVAL_BUDGET' || !['network', 'timeout'].includes(errorKind(e))) throw e;
      await sleep(retryWait(250, e), signal);
      res = await send(path, { method, body, signal, headers, binary, stream, timeout, attempt: 2 });
    }
    if (raw) return res;
    const data = await res.json().catch((error) => {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'RETRIEVAL_BUDGET') throw signal?.reason ?? error;
      return {};
    });
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('已停止'), { name: 'AbortError' });
    if (!res.ok) throw Object.assign(new Error(res.status === 401 ? '服务器登录已失效，请到 设置 → 服务器模式 重新登录' : data.error || `服务器返回 ${res.status}`), { status: res.status, requestTiming: responseTimings.get(res), ...(data.code && { code: data.code }), ...(data.kind && { kind: data.kind }), ...(data.upstreamStatus && { upstreamStatus: data.upstreamStatus }) });
    return data;
  }
  async function fileTrashRequest(path, options) {
    try { return await req(path, options); }
    catch (error) {
      if (error.status === 404 && !error.code && error.message === 'not found')
        throw Object.assign(new Error('当前服务器尚未支持文件回收站，请先更新服务器。'), { status: 404, code: 'WORKSPACE_TRASH_UNSUPPORTED' });
      throw error;
    }
  }
  let warmedAt = -Infinity, warming = null;
  // 流式连接失败的设备改用分批响应，按已有游标续接；旧服务器仍可返回普通 SSE。
  const streamKey = `jarvis.server.noStream:${root}`;
  // 原来一次失败记 24 小时：手机进电梯断一次，一整天回复都一顿一顿的（2026-11-30 用户反馈手机连云服务器慢）。
  // 现在 10 分钟后、或网络恢复时重新试边收边显示；还不通会再次退回分批响应，不丢内容。
  let failedAt = 0;
  try { failedAt = Number(globalThis.localStorage?.getItem(streamKey)) || 0; } catch { /* 读不了就照常试 */ }
  // iOS 原生 HTTP 一次性返回内容，不能等待长连接结束后再显示回复。
  const batchOnly = globalThis.Capacitor?.getPlatform?.() === 'ios' && !canStreamTaskStart();
  let streaming = !batchOnly && !(failedAt > Date.now() - STREAM_RETRY_MS);
  try { globalThis.addEventListener?.('online', () => { streaming = !batchOnly; }); } catch { /* 没有窗口事件（服务器、测试）就只按时间 */ }
  return {
    get streaming() {
      if (!batchOnly && !streaming && Date.now() - failedAt >= STREAM_RETRY_MS) streaming = true;
      return streaming;
    },
    /** 边收边显示这次没收到东西：之后改用分批响应（返回 true 表示刚切换） */
    streamFailed() {
      if (!streaming) return false;
      streaming = false;
      failedAt = Date.now();
      try { globalThis.localStorage?.setItem(streamKey, String(failedAt)); } catch { /* 存不了就只管这次 */ }
      return true;
    },
    base: root,
    get account() {
      const saved = loadServerSettings();
      return normalizeUrl(saved.url) === root && saved.token === token ? saved : account;
    },
    agentProfiles: createAgentProfileClient(req),
    studio: createStudioClient(req),
    tenders: createTenderClient(req),
    phone: createPhoneClient(req),
    timings,
    /** 唤醒连接：点输入框、回到 App 时先轻轻问一下服务器，断掉的旧连接在发消息前就换掉（30 秒内只问一次） */
    warm({ force = false } = {}) {
      if (warming) return warming;
      if (!force && Date.now() - warmedAt < WARM_GAP_MS) return;
      warmedAt = Date.now();
      warming = quickRead('/api/health', { retry: false }).catch(() => {}).finally(() => { warming = null; });
      return warming;
    },
    /** @returns {Promise<string>} 令牌 */
    loginAccount: password => req('/api/server/login', { method: 'POST', body: { password } }),
    users: () => req('/api/server/users'),
    createUser: name => req('/api/server/users', { method: 'POST', body: { name } }),
    updateUser: (id, action) => req('/api/server/users/' + encodeURIComponent(id), { method: 'PATCH', body: { action } }),
    async login(password) { return (await req('/api/server/login', { method: 'POST', body: { password } })).token; },
    health: () => quickRead('/api/health'),
    workshopTvPlayers: (signal) => quickRead('/api/workshop/tv-players', {signal}),
    workshopTvSources: (signal) => quickRead('/api/server/workshop-tv-sources', { signal }),
    syncWorkshopTvSources: (body, signal) => req('/api/server/workshop-tv-sources/sync', { method: 'POST', body, signal }),
    status: (signal) => quickRead('/api/server/status',{signal}),
    diagnostics: () => req('/api/server/diagnostics'),
    async getConfig() {
      const config = await quickRead('/api/server/config');
      const current = loadServerSettings();
      if (normalizeUrl(current.url) === root && current.token === token) preview.save({ base: root, account: current }, config);
      return config;
    },
    weather: (city, signal) => req('/api/weather?' + new URLSearchParams({ latitude: String(city.latitude), longitude: String(city.longitude) }), { signal, timeout: 15000 }),
    weatherCities: (query, signal) => req('/api/weather/cities?' + new URLSearchParams({ q: String(query).slice(0, 80) }), { signal, timeout: 8000 }),
    workshopNews: signal => req('/api/workshop/news', { signal, timeout: 12500, retry: false }),
    workshopNewsArticle: (url, signal) => req('/api/workshop/news/article?url=' + encodeURIComponent(url), { signal, timeout: 9500, retry: false }),
    sportsScores: (query, signal) => req('/api/sports/scores?' + new URLSearchParams(query), { signal, timeout: 20000 }),
    listDocumentStyles: () => req('/api/server/document-styles'),
    memoryStatus: () => req('/api/server/memory-status'),
    lookupHealth: (probe = false, signal) => req('/api/server/lookup-health', { method: probe ? 'POST' : 'GET', signal, timeout: 45000 }),
    deleteDocumentStyle: id => req(`/api/server/document-styles/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    probeStockImages: (provider, signal) => req('/api/server/stock-images/probe', { method: 'POST', body: { provider, network: 'cn' }, signal, timeout: 30000 }),
    readiness: (signal) => req('/api/server/readiness', { method: 'POST', body: {}, signal, timeout: 30000 }),
    security: () => req('/api/server/security'),
    revokeDevice: id => req('/api/server/security/devices/' + encodeURIComponent(id), { method: 'DELETE' }),
    createEvaluationToken: value => req('/api/server/security/evaluations', { method: 'POST', body: value }),
    revokeEvaluationToken: id => req('/api/server/security/evaluations/' + encodeURIComponent(id), { method: 'DELETE' }),
    resourceTicket: resource => req('/api/server/security/tickets', { method: 'POST', body: { resource } }),
    putConfig: (cfg) => req('/api/server/config', { method: 'PUT', body: cfg }),
    testDeepseekSearch: (kind, signal) => req('/api/server/search-test', { method: 'POST', body: { kind }, signal, timeout: 30000 }),
    testOpenaiSearch: (signal) => req('/api/server/search-test', { method: 'POST', body: { kind: 'openai' }, signal, timeout: 30000 }),
    companyQuery: (body, signal) => req('/api/server/company-query', { method: 'POST', body, signal, timeout: 60000 }),
    listModels: (provider, signal) => req('/api/server/models', { method: 'POST', body: { provider }, signal }),
    updateInfo: () => req('/api/server/update'),
    requestUpdate: () => req('/api/server/update', { method: 'POST' }),
    modelEvents: (body,signal) => req('/api/server/pc-model',{method:'POST',body,raw:true,signal,headers:{Accept:'text/event-stream'}}),
    startTask: (o) => taskWrite('/api/tasks',o),
    async startTaskStream(body, signal) {
      const payload = { ...body, requestId: body.requestId || requestId() };
      const firstTimeout = body.images?.length ? timeoutMs : Math.min(FIRST_WRITE_MS, timeoutMs);
      try {
        const res = await req('/api/tasks?stream=1', {
          method: 'POST',
          body: payload,
          raw: true,
          stream: true,
          retry: false,
          timeout: firstTimeout,
          signal,
          headers: { Accept: 'text/event-stream' }
        });
        return { res, payload };
      } catch (e) {
        if (e && typeof e === 'object' && Object.isExtensible(e)) e.taskPayload = payload;
        throw e;
      }
    },
    retryStartTask: (payload, err) => retryWriteIfSupported('/api/tasks', payload, err),
    appendTaskNote: (id,text,submittedAt) => taskWrite(`/api/tasks/${encodeURIComponent(id)}/notes`,{text, ...(submittedAt && { submittedAt })}),
    getTask: (id) => quickRead(`/api/tasks/${id}`),
    stopTask: (id) => req(`/api/tasks/${id}/stop`, { method: 'POST' }),
    // 要求事件流：手机 App 退到原生网络时也边收边显示（见 mobile/nativeFetch.js 的 wantsStream）
    events: (id, after, signal) => req(`/api/tasks/${id}/events?after=${after}${streaming ? '' : '&batch=1'}`, { raw: true, stream: streaming, signal, timeout: streaming ? STREAM_FIRST_MS : timeoutMs, headers: { Accept: 'text/event-stream' } }),
    listSessions: () => quickRead('/api/sessions'),
    /** 服务器上的技能和技能运行器状态 */
    listSchedules: () => req('/api/server/schedules'),
    listCodeProjects: (sessionId) => req('/api/server/code-projects?session=' + encodeURIComponent(sessionId)),
    saveCodeAccount: (value) => req('/api/server/code-projects/account', { method: 'PUT', body: value }),
    prepareCodeProject: (value) => req('/api/server/code-projects/prepare', { method: 'POST', body: value }),
    connectCodeProject: (value) => req('/api/server/code-projects/connect', { method: 'POST', body: value }),
    bindCodeProject: (value) => req('/api/server/code-projects/bind', { method: 'POST', body: value }),
    selectCodeWorkspace: (value) => req('/api/server/code-projects/workspace', { method: 'POST', body: value }),
    prepareCodeSave: (value) => req('/api/server/code-projects/save', { method: 'POST', body: value }),
    confirmCodeProject: (value) => req('/api/server/code-projects/confirm', { method: 'POST', body: value, timeout: 180000 }),
    previewCodeProject: (value) => req('/api/server/code-projects/preview', { method: 'POST', body: value, timeout: 30000 }),
    codeRepository: () => req('/api/server/code-repos'),
    connectCodeRepository: (value) => req('/api/server/code-repos', { method: 'PUT', body: value, timeout: 45000 }),
    disconnectCodeRepository: () => req('/api/server/code-repos', { method: 'DELETE' }),
    addSchedule: (o) => req('/api/server/schedules', { method: 'POST', body: o }),
    patchSchedule: (id, patch) => req(`/api/server/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
    removeSchedule: (id) => req(`/api/server/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    runSchedule: (id) => req(`/api/server/schedules/${encodeURIComponent(id)}/run`, { method: 'POST', timeout: 3600_000 }),
    notices: (after = 0) => req(`/api/server/notices?after=${Number(after) || 0}`),
    listSkills: () => req('/api/server/skills'),
    /** 把手机 / 电脑上装好的技能传到服务器（files：packToFiles 的结果；大技能多等一会儿） */
    installSkill: (files, source) => req('/api/server/skills', { method: 'POST', body: { files, source }, timeout: 120000 }),
    setSkillEnabled: (name, enabled) => req(`/api/server/skills/${encodeURIComponent(name)}`, { method: 'PATCH', body: { enabled } }),
    /** 手机 / 电脑上卸载技能时，服务器上的也删掉 */
    removeSkill: (name) => req(`/api/server/skills/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    getSession: (id) => quickRead(`/api/sessions/${encodeURIComponent(id)}`).catch((e) => { if (e.status === 404) return null; throw e; }),
    patchSession: (id, patch) => req(`/api/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
    deleteSession: (id) => req(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    trashSession: (id) => req(`/api/sessions/${encodeURIComponent(id)}/trash`, { method: 'POST' }),
    restoreSession: (id) => req(`/api/sessions/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
    listTrash: () => req('/api/sessions/trash'),
    importSession: (session) => req('/api/sessions/import', { method: 'POST', body: session }),
    truncateSession: (id, keep) => req(`/api/sessions/${encodeURIComponent(id)}/truncate`, { method: 'POST', body: { keep } }),
    appendSession: (id, messages) => req(`/api/sessions/${encodeURIComponent(id)}/append`, { method: 'POST', body: { messages } }),
    searchSessions: (q) => req(`/api/sessions/search?q=${encodeURIComponent(q)}`),
    listFiles: () => req('/api/files'),
    listTrashedFiles: () => fileTrashRequest('/api/files/trash'),
    trashFile: (path, expected) => fileTrashRequest('/api/files/trash', { method: 'POST', body: { path, expected } }),
    restoreTrashedFile: (path, expected) => fileTrashRequest('/api/files/restore', { method: 'POST', body: { path, expected } }),
    listWorkRecords: ({ signal, ...options } = {}) => req('/api/work-records?' + new URLSearchParams(Object.entries(options).map(([key, value]) => [key, String(value)])), { signal, timeout: 5000 }),
    renameWorkRecord: (id, title) => req('/api/work-records/' + encodeURIComponent(id), { method: 'PATCH', body: { title } }),
    removeWorkRecord: (id) => req('/api/work-records/' + encodeURIComponent(id), { method: 'DELETE' }),
    async download(path) {
      const res = await req(`/api/files/raw?path=${encodeURIComponent(path)}`, { raw: true, binary: true, timeout: 120000 });
      if (!res.ok) throw new Error(`下载 ${path} 失败（${res.status}）`);
      return res.blob();
    },
    // 上传用 Base64 包在 JSON 里：手机 App 退到原生网络时，原始字节会被当成文字传坏
    upload: async (path, blob) => req(`/api/files/raw?path=${encodeURIComponent(path)}&encoding=base64`, { method: 'PUT', body: { data: await toBase64(blob) }, timeout: 120000 })
  };
}

/**
 * 收一个任务的进度：断线自动重连（从收到的最后一个序号接着收），直到任务结束
 * @returns {Promise<object>} 结束时的 task_state 事件
 */
export async function followTask(client, id, { onEvent, signal, after = 0, retryMs = [1000, 2000, 4000, 8000], checkMs = 10000, idleMs = 45000, firstMs = STREAM_FIRST_MS, maxConsecutiveFailures = 5, subscribeResume = onServerResume } = {}) {
  let last = after, failures = 0, reader = null, attempt = null;
  let touched = Date.now(), checking = false;
  let connection = 'connected', finalFailure = null, downgraded = false, closed = false;
  const limit = Number.isInteger(maxConsecutiveFailures) && maxConsecutiveFailures > 0 ? maxConsecutiveFailures : 5;
  const waiting = new AbortController();
  const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
  const terminal = (value, path = `/api/tasks/${encodeURIComponent(id)}/events`) => {
    const status = value?.status;
    if (![401, 403, 404].includes(status)) return null;
    return Object.assign(new Error(status === 404 ? '服务器上找不到这个任务了（可能服务器重启过），结果请看对话记录' :
      status === 401 ? '服务器登录已失效，请到 设置 → 服务器模式 重新登录' : '服务器拒绝访问，请检查服务器访问权限'),
    { status, final: true, requestTiming: value.requestTiming || { path, method: 'GET', status, kind: 'api', attempt: failures + 1 } });
  };
  const connectionState = (state, count) => {
    if (connection === state) return;
    connection = state;
    onEvent?.({ type: 'server_connection', state, attempt: count });
  };
  // 仅重开同一任务的观察连接，不停止或重新提交服务器任务。
  const reconnect = () => { attempt?.abort(); reader?.cancel().catch(() => {}); };
  const stop = () => { closed = true; waiting.abort(); reconnect(); };
  if (signal?.aborted) throw aborted();
  signal?.addEventListener('abort', stop, { once: true });
  let wakeEpoch = 0, retryWake = null;
  const unwatch = subscribeResume(() => {
    if (closed || finalFailure || signal?.aborted) return;
    wakeEpoch++;
    retryWake?.abort();
    reconnect();
  });
  const watch = setInterval(async () => {
    if (closed) return;
    if (Date.now() - touched >= idleMs) reconnect();
    if (checking) return;
    checking = true;
    const current = attempt;
    try {
      const t = await client.getTask(id);
      if (closed) return;
      if (current === attempt && ['done', 'error', 'stopped'].includes(t?.status) && t.seq > last) reconnect();
    } catch (error) {
      // 状态查询也可能先发现登录失效；立即结束观察，但不取消服务器任务。
      if (!closed && current === attempt && (finalFailure = terminal(error, `/api/tasks/${encodeURIComponent(id)}`))) { waiting.abort(); reconnect(); }
    }
    finally { checking = false; }
  }, checkMs);
  try {
    for (;;) {
      if (signal?.aborted) throw aborted();
      if (finalFailure) throw finalFailure;
      attempt = new AbortController();
      const epoch = wakeEpoch;
      touched = Date.now();
      let got = false, batchEnded = false, firstTimer = null, fastRetry = false;
      const trying = Boolean(client.streaming);
      const downgrade = () => {
        if (!trying || got || downgraded) return;
        if (client.streamFailed?.()) { downgraded = true; fastRetry = true; }
      };
      try {
        const res = await client.events(id, last, attempt.signal);
        if (signal?.aborted) throw aborted();
        if (finalFailure) throw finalFailure;
        const denied = terminal(res);
        if (denied) throw denied;
        if (!res.ok || !res.body) throw new Error(`服务器返回 ${res.status}`);
        reader = res.body.getReader();
        if (signal?.aborted || attempt.signal.aborted) { await reader.cancel(); if (signal?.aborted) throw aborted(); throw new Error('任务观察连接已中断'); }
        // 服务器一连上就会先补发已有的进度：几秒都没收到任何东西，说明这条边收边显示的路不通
        if (trying) firstTimer = setTimeout(() => { if (!got) { downgrade(); reconnect(); } }, firstMs);
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (signal?.aborted) throw aborted();
          if (finalFailure) throw finalFailure;
          if (attempt.signal.aborted) break;
          if (done) break;
          const input = buf + dec.decode(value, { stream: true });
          const { events, rest } = parseSse(input);
          buf = rest;
          if (!trying && /(?:^|\n): batch-end\n\n/.test(input)) batchEnded = true;
          // 只认有效事件或SSE心跳；HTTP 200 空响应/错误页不能冒充恢复。
          if (events.length || /(?:^|\n):[^\n]*\n/.test(input)) {
            got = true;
            touched = Date.now(); // 心跳只维持观察连接，不冒充模型进展。
            connectionState('connected', failures + 1);
            failures = 0;
          }
          for (const ev of events) {
            if (ev.seq <= last) continue;
            last = ev.seq;
            onEvent?.(ev);
            if (ev.type === 'task_state' && ['done', 'error', 'stopped'].includes(ev.status)) return ev;
          }
        }
        // 有意结束的一批（包括空闲心跳）立即续接同一个任务。无结束标记的断流仍走故障重试。
        if (batchEnded && !attempt.signal.aborted) continue;
      } catch (e) {
        if (signal?.aborted) throw aborted();
        if (finalFailure) throw finalFailure;
        const denied = terminal(e);
        if (denied) throw denied;
        if (e.final) throw e;
        // 边收边显示的路一点东西都没收到就断了：马上换传输方式重连。
        if (epoch === wakeEpoch) downgrade();
        // 观察连接自行中断（含失活检测）时继续按序号重连。
      } finally {
        clearTimeout(firstTimer);
        reader?.cancel().catch(() => {});
        reader = null;
        attempt?.abort();
      }
      if (epoch !== wakeEpoch) continue; // 前台主动续接不算传输故障，不把流式路线误降级。
      failures++;
      // 一次瞬断透明恢复；持续断线只在状态变化时提示，避免重复刷屏。
      if (failures >= 2) connectionState('reconnecting', failures);
      if (signal?.aborted) throw aborted();
      if (failures >= limit) throw Object.assign(new Error('任务已提交，但暂时无法接收服务器进度；服务器可能继续运行，请稍后打开原对话查看。'), { code: 'TASK_OBSERVATION_LOST', kind: 'network' });
      if (fastRetry) continue;
      retryWake = new AbortController();
      try {
        const delay = retryMs[Math.min(failures - 1, retryMs.length - 1)];
        await withAbortSignals([waiting.signal, retryWake.signal], wake => sleep(delay, wake));
      }
      catch (error) { if (signal?.aborted) throw aborted(); if (finalFailure || epoch === wakeEpoch) throw finalFailure || error; }
      finally { retryWake = null; }
    }
  } finally {
    closed = true;
    unwatch?.();
    clearInterval(watch);
    signal?.removeEventListener('abort', stop);
    reconnect();
  }
}

  /**
   * 和 runAgent 一样的用法：服务器做，进度事件原样交给 emit（文字、工具卡片、任务清单都和本机一样显示）
   * @param {object} client  createServerClient 的结果
   * @param {{ sessionId: string, userText: string, images?: Array<{ mime: string, data: string }>, emit: (e: object) => void, signal?: AbortSignal, onFile?: (path: string) => void, onStarted?: (task: { id: string }) => void, taskId?: string }} o
   * @returns {Promise<{ text: string, toolCalls: number, steps: number }>}
   */
  export async function runRemote(client, { sessionId, userText, localPassages=[], submittedAt, images = [], voice = false, emit, signal, onFile, onStarted, taskId = null, agentId = null, agentForm = null, observation = {} }) {
    if(signal?.aborted)throw Object.assign(new Error('aborted'),{name:'AbortError'});
    const handleEvent = (ev) => {
      if (ev.type === 'file') {
        if (ev.fileVersion) onFile?.(ev.path, ev.fileVersion);
        else onFile?.(ev.path);
      }
      else if (ev.type === 'task_state') { if (ev.status === 'queued' && ev.position) emit({ type: 'tool_progress', id: 'queue', text: `排队中，前面还有 ${ev.position} 个任务` }); }
      else if (ev.type !== 'user_note') emit(ev);
    };
    const finishEnd = (end) => {
      const completedAt = end.completedAt ?? end.at;
      if (end.status === 'error') throw Object.assign(new Error(end.error || '服务器上的任务出错了'), { kind: end.errorKind, code: end.code, completedAt });
      if (end.status === 'stopped') throw Object.assign(new Error('aborted'), { name: 'AbortError', completedAt });
      return { text: end.text ?? '', toolCalls: end.toolCalls ?? 0, steps: 1, ...(Array.isArray(end.fileDelivery?.files) && end.fileDelivery.files.length && { fileDelivery: end.fileDelivery }), ...(Number.isFinite(completedAt) && { completedAt }), ...(end.timing && { timing: end.timing }) };
    };
    const body = { sessionId, text: userText, ...(localPassages.length && {localPassages}), ...(submittedAt && { submittedAt }), ...(images.length && { images }), ...(voice && { voice: true }), ...(agentId && { agentId }), ...(agentId && agentForm && { agentForm }) };
    let task = null;
    let after = 0;
    let startedNotified = false;
    if (!taskId && client.streaming && typeof client.startTaskStream === 'function' && canStreamTaskStart()) {
      const streamed = await startAndStreamTask(client, body, {
        parseSse,
        firstMs: observation.firstMs ?? STREAM_FIRST_MS,
        ...(observation.idleMs && { idleMs: observation.idleMs }),
        signal,
        onStarted,
        onEvent: handleEvent,
        ...(observation.subscribeResume && { subscribeResume: observation.subscribeResume })
      });
      if (streamed.mode === 'done') return finishEnd(streamed.end);
      task = streamed.task;
      after = streamed.after || 0;
      startedNotified = Boolean(streamed.startedNotified);
    } else {
      task = taskId ? { id: taskId } : await client.startTask(body);
    }
    const stop = () => client.stopTask(task.id).catch(() => {});
    if(signal?.aborted){await stop();throw Object.assign(new Error('aborted'),{name:'AbortError'});}
    signal?.addEventListener('abort', stop, { once: true });
    try {
      if (!startedNotified) await onStarted?.(task);
      if(signal?.aborted)throw Object.assign(new Error('aborted'),{name:'AbortError'});
      const end = await followTask(client, task.id, {
        ...observation,
        after,
        signal,
        onEvent: handleEvent
      });
      return finishEnd(end);
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

/** 手机 / 电脑上留一份服务器对话的副本：打开 App、切换对话时先显示它，再从服务器取最新的 */
const CACHE_KEY = 'jarvis.server.cache.v1';
/** 副本里最多留几段对话、每段最多几条消息（太大存不下） */
const CACHE_SESSIONS = 12;
const CACHE_MESSAGES = 80;

/** 对话的读写交给服务器：标题、钉住、删除改服务器上的；消息由服务器自己记，这里保存是空操作 */
export function remoteSessions(client, { storage = globalThis.localStorage } = {}) {
  const cacheKey = CACHE_KEY + userStorageSuffix(storage);
  let cache = { list: null, sessions: {} };
  try { cache = { list: null, sessions: {}, ...JSON.parse(storage?.getItem(cacheKey) || '{}') }; } catch { /* 坏了就从空的开始 */ }
  // 写副本合并成一次（切换对话、刷新时会连着改好几次）：少做大块的存储读写，手机上更稳
  let saveTimer = 0;
  const persist = () => { clearTimeout(saveTimer); saveTimer = setTimeout(writeNow, 800); };
  const writeNow = () => {
    // 存不下（手机存储满）就少存几段再试
    for (let n = CACHE_SESSIONS; n >= 0; n -= 4) {
      try {
        const keep = Object.entries(cache.sessions).sort((a, b) => (b[1].cachedAt ?? 0) - (a[1].cachedAt ?? 0)).slice(0, n);
        cache.sessions = Object.fromEntries(keep);
        storage?.setItem(cacheKey, JSON.stringify(cache));
        return;
      } catch { /* 再少存一点 */ }
    }
  };
  const remember = (s) => {
    if (!s?.id) return s;
    const { taskId, taskStatus, taskReceipts, recoveryCheckpoints, ...rest } = s;
    cache.sessions[s.id] = { ...rest, messages: (s.messages ?? []).slice(-CACHE_MESSAGES), cachedAt: Date.now() };
    persist();
    return s;
  };
  // 切到后台（可能被系统杀掉）前把没写的副本写掉
  globalThis.addEventListener?.('pagehide', () => { clearTimeout(saveTimer); writeNow(); });
  globalThis.document?.addEventListener?.('visibilitychange', () => { if (globalThis.document.hidden) { clearTimeout(saveTimer); writeNow(); } });
  let listing = null; // 同时有好几处要列表（启动、抽屉、对话面板）：共用一次请求
  return {
    list() {
      listing ??= client.listSessions().then((rows) => {
        cache.list = rows.map(({ taskId, taskStatus, ...x }) => x);
        persist();
        return rows.map((x) => ({ ...x, messages: [] }));
      }).finally(() => { setTimeout(() => { listing = null; }, 1500); });
      return listing;
    },
    get: (id) => client.getSession(id).then((s) => (s ? remember(s) : (delete cache.sessions[id], persist(), s))),
    /** 副本里的列表 / 某段对话（没有就是 null），马上能拿到 */
    cachedList: () => cache.list?.map(({ taskId, taskStatus, ...x }) => ({ ...x, messages: [] })) ?? null,
    cachedGet: (id) => {
      if (!cache.sessions[id]) return null;
      const { taskId, taskStatus, ...saved } = cache.sessions[id];
      return { ...saved, cached: true };
    },
    /** 马上把副本写进存储（App 切到后台前用；平时攒一下再写） */
    flush: () => { clearTimeout(saveTimer); writeNow(); },
    save: async (s) => s,
    rename: (id, title) => client.patchSession(id, { title }).then((r) => { if (cache.sessions[id]) cache.sessions[id].title = title; listing = null; return r; }),
    setPinned: (id, pinned) => client.patchSession(id, { pinned }).then((r) => { listing = null; return r; }),
    remove: (id) => client.deleteSession(id).then((r) => { delete cache.sessions[id]; cache.list = cache.list?.filter((x) => x.id !== id) ?? null; persist(); listing = null; return r; }),
    // 回收站：删的先留 7 天（服务器上），副本里同样去掉
    trash: (id) => client.trashSession(id).then((r) => { delete cache.sessions[id]; cache.list = cache.list?.filter((x) => x.id !== id) ?? null; persist(); listing = null; return r; }),
    restore: (id) => client.restoreSession(id).then((r) => { listing = null; return r; }),
    listTrash: () => client.listTrash(),
    searchContent: (q) => client.searchSessions(q),
    async search(query) {
      const q = String(query || '').trim().toLowerCase();
      const all = await this.list();
      return q ? all.filter((s) => String(s.title).toLowerCase().includes(q)) : all;
    }
  };
}
