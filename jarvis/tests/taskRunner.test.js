import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileStore } from '../server/fileStore.mjs';
import { createTaskRunner as makeRunner, SERVER_BLOCKED, DRAFT_MARK, DRAFT_MS, CHECKPOINT_MS, publicFetch } from '../server/taskRunner.mjs';
import { INTERRUPTED_MARK } from '../src/core/suggest.js';
import { useBackend } from '../src/agent/store.js';
import * as sessions from '../src/agent/sessions.js';
import { DEFAULT_CONFIG } from '../src/llm/config.js';

let dir;
// 每个测试建的执行器：收尾前等它们的后台活（整理记忆、压缩对话）做完，不然会写进下一个测试的存储
let runners = [];

it('服务器抓取带浏览器头，保留API头、停止信号与同一重定向总期限', async () => {
  const requests=[];const ctrl=new AbortController();
  const fetchImpl=async(url,init)=>{requests.push({url:String(url),init});return requests.length===1?new Response('',{status:302,headers:{location:'https://good.example/next'}}):new Response('ok');};
  const lookup=async()=>[{address:'93.184.216.34'}];
  await publicFetch('https://good.example/a',{signal:ctrl.signal,headers:{'Content-Type':'application/json','Authorization':'Bearer test-only'}},fetchImpl,lookup);
  expect(requests).toHaveLength(2);
  for(const r of requests){expect(r.init.headers.get('user-agent')).toContain('Mozilla/5.0');expect(r.init.headers.get('accept-language')).toContain('zh-CN');expect(r.init.headers.get('content-type')).toBe('application/json');expect(r.init.signal).toBe(ctrl.signal);}
});
const createTaskRunner = (o) => { const r = makeRunner(o); runners.push(r); return r; };
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-task-')); useBackend(createFileStore(dir)); });
afterEach(async () => {
  for (const r of runners) { for (const t of r.list()) r.stop(t.id); }
  await Promise.all(runners.map((r) => r.settled()));
  runners = [];
  useBackend(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (!(await fn())) { if (Date.now() - t0 > ms) throw new Error('等待超时'); await new Promise((r) => setTimeout(r, 20)); } };
const mockCfg = async () => ({ ...DEFAULT_CONFIG, provider: 'mock' });

/** 并发测试保持任务运行直到叫停；已经取消的信号也立即结束，不靠定时等待。 */
function heldAdapter() {
  return { stream: ({ signal }) => new Promise((resolve, reject) => {
    const stop = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  }) };
}

/** 假模型：按脚本一步步回复（tool 调用或文字），可以设置每步之前等多久 */
function scripted(steps, { delay = 0 } = {}) {
  let i = 0;
  return { stream: async ({ onText, signal }) => {
    await new Promise((r, j) => { const t = setTimeout(r, delay); signal?.addEventListener('abort', () => { clearTimeout(t); j(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true }); });
    const s = steps[Math.min(i++, steps.length - 1)];
    if (s.text) onText?.(s.text);
    return { text: s.text ?? '', toolCalls: s.tools ?? [], stop: s.tools?.length ? 'tool_use' : 'end_turn' };
  } };
}

describe('服务器任务执行器', () => {
  it('代码P2失败测试→修改→读回→再测，使用真实工具包装且仅最终测试算通过', async () => {
    const workspace='d'.repeat(24); let edited=false; const scopes=[];
    const repos={writable:true,
      async clone(args,scope){scopes.push(scope);return{workspace_id:workspace,readOnly:false};},
      async read(id,sessionId){scopes.push(sessionId);return{path:'src/demo.js',sha256:'f'.repeat(64),lines:[{line:1,text:edited?'fixed':'bug'}]};},
      async edit(id,sessionId){scopes.push(sessionId);edited=true;return{saved:true,path:'src/demo.js'};},
      async run(id,sessionId,command){scopes.push(sessionId);return{ok:edited,stage:'test',command,exitCode:edited?0:1,stdout:edited?'pass 1':'assertion failed',stderr:'',install:{exitCode:0},sourceDigest:'a'.repeat(64),isolation:'docker_offline_snapshot',hostWorktreeWritable:false};}
    };
    const call=(name,args)=>({tools:[{id:name+Math.random(),name,args}]});
    const adapter=scripted([
      call('repo_clone',{}),call('code_read',{workspace_id:workspace,path:'src/demo.js'}),call('code_run',{workspace_id:workspace,command:'test'}),
      call('code_edit',{workspace_id:workspace,path:'src/demo.js',old:'bug',new:'fixed'}),call('code_read',{workspace_id:workspace,path:'src/demo.js'}),call('code_run',{workspace_id:workspace,command:'test'}),
      {text:'已修复代码，修改后重新测试通过。'}
    ]);
    const runner=createTaskRunner({getConfig:mockCfg,codeRepos:repos,makeAdapter:()=>({adapter,model:'m'})});
    const task=await runner.start({text:'修改仓库代码并运行测试'});
    await until(()=>['done','error'].includes(runner.get(task.id).status));
    expect(runner.get(task.id).status).toBe('done');
    const events=runner.events(task.id).filter(e=>e.type==='tool_end'&&e.name==='code_run');
    expect(events.map(e=>e.ok)).toEqual([false,true]);expect(events[0].code).toBe('CODE_TEST_FAILED');
    expect(scopes[0]).toEqual({sessionId:task.sessionId,taskId:task.id});expect(scopes.slice(1).every(s=>s===task.sessionId)).toBe(true);
    expect((await sessions.get(task.sessionId)).messages.at(-1).failures[0].tool).toBe('code_run');
    expect(runner.get(task.id).review).toMatchObject({codeExecution:'executed_scope_needs_review',failures:[],pendingReadback:[],warnings:[]});
  });

  it('代码只读工具绑定真实任务；GitHub凭据不进入适配器、工具上下文、事件或对话', async () => {
    const secret = 'ghp_' + 'TestPrivateOnly'.repeat(3);
    const seen = [], scopes = [];
    const repos = { async clone(args, scope, execution) { scopes.push(scope); expect(execution.signal).toBeTruthy(); return { workspace_id: 'a'.repeat(24), readOnly: true }; } };
    let step = 0;
    const adapter = { async stream(input) {
      seen.push(JSON.stringify(input));
      if (step++ === 0) return { text: '', toolCalls: [{ id: 'search', name: 'tool_search', args: { query: 'repo_clone' } }], stop: 'tool_use' };
      if (step === 2) return { text: '', toolCalls: [{ id: 'clone', name: 'repo_clone', args: {} }], stop: 'tool_use' };
      input.onText?.('已创建独立只读工作副本，主线未改。');
      return { text: '已创建独立只读工作副本，主线未改。', toolCalls: [], stop: 'end_turn' };
    } };
    const runner = createTaskRunner({ getConfig: async () => ({ ...DEFAULT_CONFIG, provider: 'mock', codeRepos: { token: secret, repository: 'demo/sandbox', verifiedAt: 'test' } }), codeRepos: repos,
      makeAdapter: cfg => { expect(JSON.stringify(cfg)).not.toContain(secret); expect(cfg.codeRepos).toBeUndefined(); return { adapter, model: 'm' }; } });
    const task = await runner.start({ text: '连接代码仓库并读取，不修改代码' });
    await until(() => ['done', 'error'].includes(runner.get(task.id).status));
    expect(runner.get(task.id).status).toBe('done');
    expect(scopes).toEqual([{ sessionId: task.sessionId, taskId: task.id }]);
    expect(seen.join('')).not.toContain(secret);
    expect(JSON.stringify(runner.events(task.id))).not.toContain(secret);
    expect(JSON.stringify(await sessions.get(task.sessionId))).not.toContain(secret);
  });

  it('真实执行路径的耗时随任务、最终事件和回答持久化，首字不计空白', async () => {
    let time = 100;
    const adapter = { async stream({onText}) { time=150;onText(' ');time=200;onText('实际回答');time=250;return {text:'实际回答',toolCalls:[],stop:'end_turn'}; } };
    const runner=createTaskRunner({getConfig:mockCfg,makeAdapter:()=>({adapter,model:'m'}),now:()=>time});
    const {id,sessionId}=await runner.start({text:'你好'});
    await until(()=>runner.get(id).status==='done');
    const timing=runner.get(id).timing;
    expect(timing).toMatchObject({version:1,queueMs:0,firstTextMs:100,totalMs:150,modelMs:150,modelCalls:1});
    expect(runner.events(id).at(-1).timing).toEqual(timing);
    const s=await sessions.get(sessionId);expect(s.messages.at(-1).timing).toEqual(timing);expect(s.taskCheckpoint.timing).toEqual(timing);
  });

  it('没有输出就失败的任务也保留诊断，不能丢在内存日志里', async () => {
    let time=0;
    const adapter={async stream(){time=100;throw new Error('controlled failure');}};
    const runner=createTaskRunner({getConfig:mockCfg,makeAdapter:()=>({adapter,model:'m'}),now:()=>time});
    const {id,sessionId}=await runner.start({text:'你好'});
    await until(()=>runner.get(id).status==='error');
    expect(runner.get(id).timing).toMatchObject({firstTextMs:null,modelMs:100,modelCalls:1});
    expect((await sessions.get(sessionId)).taskCheckpoint.timing).toEqual(runner.get(id).timing);
  });

  it('排队时停止有排队耗时但没有虚构执行或模型耗时', async () => {
    let time=0;const adapter=heldAdapter();
    const runner=createTaskRunner({getConfig:mockCfg,makeAdapter:()=>({adapter,model:'m'}),now:()=>time});
    const first=await runner.start({text:'先做报告'});await until(()=>runner.get(first.id).status==='running');
    const queued=await runner.start({text:'再做一份报告'});time=250;runner.stop(queued.id);
    await until(()=>runner.get(queued.id).status==='stopped');
    expect(runner.get(queued.id).timing).toMatchObject({queueMs:250,executionMs:null,firstTextMs:null,modelCalls:0});
  });

  it('发任务 → 服务器做完 → 回答存进对话；进度事件按序号可补发', async () => {
    const runner = createTaskRunner({ getConfig: mockCfg });
    const submittedAt = Date.now() - 3600000;
    const { id, sessionId } = await runner.start({ text: '你好，介绍一下你自己', submittedAt });
    await until(() => runner.get(id).status === 'done');
    const s = await sessions.get(sessionId);
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(s.messages[1].content.length).toBeGreaterThan(0);
    expect(s.messages[0].ts).toBe(submittedAt);
    expect(runner.get(id).createdAt).toBeGreaterThan(submittedAt);
    expect(s.messages[1].ts).toBe(runner.get(id).endedAt);
    const all = runner.events(id, 0);
    expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i + 1));
    expect(all.at(-1)).toMatchObject({ type: 'task_state', status: 'done', completedAt: s.messages[1].ts });
    expect(runner.events(id, all.at(-2).seq)).toHaveLength(1); // 断线重连：只补发漏掉的
  });

  it('真的动手：用工具在服务器上写文件，文件记在任务和回答里', async () => {
    const adapter = scripted([
      { tools: [{ id: 'a', name: 'write_file', args: { path: '报告/说明.md', content: '# 说明\n内容' } }] },
      { text: '已写好 报告/说明.md。' }
    ]);
    const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter, model: 'm' }) });
    const { id, sessionId } = await runner.start({ text: '写一份说明' });
    await until(() => runner.get(id).status === 'done');
    expect(runner.get(id).files).toEqual(['报告/说明.md']);
    const ws = await import('../src/agent/workspace.js');
    expect(await ws.readText('报告/说明.md')).toContain('内容');
    const last = (await sessions.get(sessionId)).messages.at(-1);
    expect(last).toMatchObject({ role: 'assistant', content: '已写好 报告/说明.md。', files: ['报告/说明.md'], tools: ['write_file'] });
  });

  it('同一个对话正在干活时又发一句：不另起任务，交给正在干的；用户可以叫停', async () => {
    const adapter = scripted([{ text: '做了一半' }], { delay: 5000 });
    const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter, model: 'm' }) });
    const a = await runner.start({ text: '做个很长的任务' });
    await until(() => runner.get(a.id).status === 'running');
    const b = await runner.start({ sessionId: a.sessionId, text: '顺便加一页总结' });
    expect(b).toMatchObject({ id: a.id, joined: true });
    expect(runner.stop(a.id)).toBe(true);
    await until(() => runner.get(a.id).status === 'stopped');
    const s = await sessions.get(a.sessionId);
    expect(s.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['做个很长的任务', '顺便加一页总结']);
  });


  it('同一会话并发提交只创建一个任务，两个用户原话都保留', async () => {
    const adapter = heldAdapter();
    const runner = createTaskRunner({ getConfig: mockCfg, maxRunning: 2, makeAdapter: () => ({ adapter, model: 'm' }) });
    const results = await Promise.all([
      runner.start({ sessionId: 'concurrent-chat', text: '整理报告' }),
      runner.start({ sessionId: 'concurrent-chat', text: '再加一页总结' })
    ]);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(results.filter((r) => r.joined)).toHaveLength(1);
    expect(runner.list()).toHaveLength(1);
    const messages = (await sessions.get('concurrent-chat')).messages.filter((m) => m.role === 'user').map((m) => m.content);
    expect(messages).toEqual(['整理报告', '再加一页总结']);
    expect(runner.events(results[0].id).filter((e) => e.type === 'user_note').map((e) => e.text)).toEqual(['再加一页总结']);
  });

  it('排队中的同一会话并发补充不新增任务，不丢原话', async () => {
    const adapter = heldAdapter();
    const runner = createTaskRunner({ getConfig: mockCfg, maxRunning: 1, makeAdapter: () => ({ adapter, model: 'm' }) });
    await runner.start({ sessionId: 'blocking-chat', text: '先处理另一份文件' });
    const results = await Promise.all([
      runner.start({ sessionId: 'waiting-chat', text: '整理项目材料' }),
      runner.start({ sessionId: 'waiting-chat', text: '附上风险清单' })
    ]);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    expect(results.filter((r) => r.joined)).toHaveLength(1);
    expect(runner.get(results[0].id).status).toBe('queued');
    expect(runner.list()).toHaveLength(2);
    expect((await sessions.get('waiting-chat')).messages.map((m) => m.content)).toEqual(['整理项目材料', '附上风险清单']);
  });

  it('不同会话仍按 maxRunning 并行，不被同会话锁串成一个任务', async () => {
    const adapter = heldAdapter();
    const runner = createTaskRunner({ getConfig: mockCfg, maxRunning: 2, makeAdapter: () => ({ adapter, model: 'm' }) });
    const results = await Promise.all([
      runner.start({ sessionId: 'parallel-a', text: '任务甲' }),
      runner.start({ sessionId: 'parallel-b', text: '任务乙' })
    ]);
    expect(new Set(results.map((r) => r.id)).size).toBe(2);
    expect(results.some((r) => r.joined)).toBe(false);
    expect(runner.running).toBe(2);
    expect(runner.list().every((t) => t.status === 'running')).toBe(true);
  });

  it('同时只做 maxRunning 个，其余排队；排队中的也能取消', async () => {
    const adapter = scripted([{ text: '好' }], { delay: 300 });
    const runner = createTaskRunner({ getConfig: mockCfg, maxRunning: 1, makeAdapter: () => ({ adapter, model: 'm' }) });
    const a = await runner.start({ text: '任务一' });
    const b = await runner.start({ text: '任务二' });
    const c = await runner.start({ text: '任务三' });
    expect(runner.get(b.id).status).toBe('queued');
    runner.stop(c.id);
    await until(() => runner.get(a.id).status === 'done' && runner.get(b.id).status === 'done');
    expect(runner.get(c.id).status).toBe('stopped');
    expect(runner.running).toBe(0);
  });

  it('连续没有进展就中断，记为失败；服务器上不给运行代码、预览这类工具', async () => {
    const adapter = scripted([{ text: '…' }], { delay: 5000 });
    let names = [];
    const runner = createTaskRunner({ getConfig: mockCfg, idleMs: 100, makeAdapter: () => ({ adapter, model: 'm' }), makeTools: (ctx) => { const t = [{ name: 'run_python' }, { name: 'read_file', description: '', input_schema: { type: 'object', properties: {} }, run: async () => '' }]; names = t.map((x) => x.name); return t; } });
    const { id } = await runner.start({ text: '卡住的任务' });
    await until(() => runner.get(id).status === 'error');
    expect(runner.get(id).error).toMatch(/没有进展/);
    expect(names).toContain('run_python');
    expect(SERVER_BLOCKED.has('run_python')).toBe(true);
  });
});

describe('服务器中途重启：写了一半的回答不丢', () => {
  it('做的过程中先存半截回答；做完换成完整的', async () => {
    DRAFT_MS.value = 30;
    try {
      let release;
      const gate = new Promise((r) => { release = r; });
      let n = 0;
      const adapter = { stream: async ({ onText }) => { if (n++ === 0) { onText('写了一半，'); await gate; return { text: '写了一半，', toolCalls: [], stop: 'end_turn' }; } return { text: '', toolCalls: [], stop: 'end_turn' }; } };
      const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter, model: 'm' }) });
      const { id, sessionId } = await runner.start({ text: '写个东西' });
      await until(async () => (await sessions.get(sessionId)).messages.some((m) => m.draftOf === id));
      const mid = (await sessions.get(sessionId)).messages.at(-1);
      expect(mid.content).toContain('写了一半');
      expect(mid.content).toContain(DRAFT_MARK);
      release();
      await until(() => runner.get(id).status === 'done');
      const msgs = (await sessions.get(sessionId)).messages;
      expect(msgs.filter((m) => m.role === 'assistant')).toHaveLength(1);
      expect(msgs.some((m) => m.draftOf)).toBe(false);
    } finally { DRAFT_MS.value = 10_000; }
  });
  it('重启后：上次没做完的半截回答标成“没完成”', async () => {
    const s = { ...sessions.create(), id: 'cdraft1', messages: [{ role: 'user', content: '写个东西', ts: 1 }, { role: 'assistant', content: `写了一半\n\n${DRAFT_MARK}`, ts: 2, draftOf: 'tgone' }] };
    await sessions.save(s);
    const runner = createTaskRunner({ getConfig: mockCfg });
    await runner.start({ text: '你好' }).catch(() => {}); // start 会等恢复做完
    await until(async () => !(await sessions.get('cdraft1')).messages.at(-1).draftOf); // 机器忙时多等一会儿
    const got = (await sessions.get('cdraft1')).messages.at(-1);
    expect(got.draftOf).toBeUndefined();
    expect(got.content).toContain(INTERRUPTED_MARK);
    expect(got.content).not.toContain(DRAFT_MARK);
  });
});

describe('服务器上画图', () => {
  it('generate_image 工具接上了服务器的模型设置（不再报“当前环境不能画图”）', async () => {
    let ctxSeen;
    const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter: scripted([{ text: '好' }]), model: 'm' }), makeTools: (ctx) => { ctxSeen = ctx; return []; } });
    const { id } = await runner.start({ text: '画一只猫' });
    await until(() => runner.get(id).status === 'done');
    expect(typeof ctxSeen.imageGen).toBe('function');
    expect(typeof ctxSeen.videoGen).toBe('function');
  });
});

describe('服务器模式补齐：和手机 / 电脑上一样', () => {
  /** 记下每次请求模型时带的参数 */
  const recording = (seen) => ({ stream: async (req) => { seen.push(req); req.onText?.('好'); return { text: '好', toolCalls: [], stop: 'end_turn' }; } });

  it('日常闲聊少想一点（首字更快）；要查证、分析的不省', async () => {
    const seen = [];
    const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter: recording(seen), model: 'm' }), makeTools: () => [] });
    const a = await runner.start({ text: '你好呀' });
    await until(() => runner.get(a.id).status === 'done');
    const b = await runner.start({ text: '帮我查一下今天的新闻' });
    await until(() => runner.get(b.id).status === 'done');
    expect(seen[0].effort).toBe('low');
    expect(seen.at(-1).effort).toBeUndefined();
  });

  it('随消息发来的图片交给模型看；不是图片的、太多的不收', async () => {
    const seen = [];
    const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter: recording(seen), model: 'm' }), makeTools: () => [] });
    const img = { mime: 'image/png', data: 'iVBORw0KGgo=' };
    const { id } = await runner.start({ text: '这张图里是什么', images: [img, { mime: 'text/html', data: 'x' }, img, img, img, img] });
    await until(() => runner.get(id).status === 'done');
    const user = seen[0].messages.find((m) => m.images);
    expect(user.images).toHaveLength(4);
    expect(user.images.every((i) => i.mime === 'image/png')).toBe(true);
  });

  it('做完以后整理记忆；对话太长时把较早部分并进前情提要', async () => {
    const memory = await import('../src/agent/memory.js');
    const id0 = 'long-chat';
    const old = Array.from({ length: 34 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `第 ${i} 句`, ts: i + 1 }));
    await sessions.save({ ...sessions.create(), id: id0, messages: old });
    const runner = createTaskRunner({ getConfig: mockCfg, afterIdleMs: 50, makeAdapter: () => ({ adapter: scripted([{ text: '记住了' }]), model: 'm' }), makeTools: () => [] });
    const { id } = await runner.start({ sessionId: id0, text: '我住在杭州，以后天气默认查杭州' });
    await until(() => runner.get(id).status === 'done');
    await until(async () => (await sessions.get(id0)).summary);
    await until(async () => (await memory.listAll()).episodes?.length > 0);
    expect((await sessions.get(id0)).messages.at(-1)).toMatchObject({ role: 'assistant', content: '记住了' });
  });

  it('装了带脚本的技能：服务器任务里有“运行技能命令”工具，命令交给技能运行器，结果回到对话', async () => {
    const packs = await import('../src/agent/skillPacks.js');
    await packs.installFromFiles({ 'SKILL.md': '---\nname: score-demo\ndescription: |\n  查比分\n---\n运行 `python3 scripts/score.py`', 'scripts/score.py': 'print(1)' }, { source: '测试' });
    const ran = [];
    const skillRunner = { image: 'img', available: async () => true, run: async (pack, command) => { ran.push([pack.name, command]); return { exitCode: 0, timedOut: false, stdout: '山东泰山 3-1', stderr: '', files: [] }; } };
    let sawTool = false;
    const steps = [{ tools: [{ id: 'r1', name: 'run_skill_command', args: { skill: 'score-demo', command: 'python3 scripts/score.py' } }] }, { text: '比分是 3-1' }];
    let i = 0;
    const adapter = { stream: async ({ tools, onText }) => { if (tools?.some((t) => t.name === 'run_skill_command')) sawTool = true; const s = steps[Math.min(i++, steps.length - 1)]; if (s.text) onText?.(s.text); return { text: s.text ?? '', toolCalls: s.tools ?? [], stop: s.tools ? 'tool_use' : 'end_turn' }; } };
    const runner = createTaskRunner({ getConfig: mockCfg, skillRunner, makeAdapter: () => ({ adapter, model: 'm' }), makeTools: () => [] });
    const { id } = await runner.start({ text: '用 score-demo 技能查一下山东泰山比分，直接运行脚本' });
    await until(() => runner.get(id).status === 'done');
    expect(sawTool).toBe(true);
    expect(ran).toEqual([['score-demo', 'python3 scripts/score.py']]);
    await packs.remove('score-demo');
  });

  it('整理记忆、压缩对话等服务器空下来再做，不和下一句话抢模型；settled() 时马上做完', async () => {
    const id0 = 'idle-chat';
    const old = Array.from({ length: 34 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `第 ${i} 句`, ts: i + 1 }));
    await sessions.save({ ...sessions.create(), id: id0, messages: old });
    const runner = createTaskRunner({ getConfig: mockCfg, afterIdleMs: 60_000, makeAdapter: () => ({ adapter: scripted([{ text: '好的' }]), model: 'm' }), makeTools: () => [] });
    const { id } = await runner.start({ sessionId: id0, text: '在吗' });
    await until(() => runner.get(id).status === 'done');
    await new Promise((r) => setTimeout(r, 200));
    expect((await sessions.get(id0)).summary).toBeFalsy();
    await runner.settled();
    expect((await sessions.get(id0)).summary).toBeTruthy();
  });

  it('联网只许访问公网：内网地址、解析到内网的域名、跳到内网的重定向都拦下', async () => {
    const ok = new Response('ok', { status: 200 });
    const fetchImpl = async (u) => (String(u).includes('jump') ? new Response('', { status: 302, headers: { location: 'http://127.0.0.1:8888/' } }) : ok);
    const lookup = async (h) => [{ address: h === 'evil.example' ? '127.0.0.1' : '93.184.216.34' }];
    await expect(publicFetch('http://127.0.0.1:6379/', {}, fetchImpl, lookup)).rejects.toThrow('公网');
    await expect(publicFetch('http://evil.example/', {}, fetchImpl, lookup)).rejects.toThrow('公网');
    await expect(publicFetch('https://good.example/jump', {}, fetchImpl, lookup)).rejects.toThrow('公网');
    expect(await (await publicFetch('https://good.example/', {}, fetchImpl, lookup)).text()).toBe('ok');
  });

  it('搜索、读网页的工具拿到了服务器上的联网方式（不填搜索密钥也能搜）', async () => {
    let ctxSeen;
    const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter: scripted([{ text: '好' }]), model: 'm' }), makeTools: (ctx) => { ctxSeen = ctx; return []; } });
    const { id } = await runner.start({ text: '搜一下' });
    await until(() => runner.get(id).status === 'done');
    expect(typeof ctxSeen.fetchViaGateway).toBe('function');
  });
});

describe('服务器上：语音对话和寒暄', () => {
  it('语音对话的任务让模型口语短答；“你好”不带工具', async () => {
    const seen = [];
    const adapter = { stream: async (req) => { seen.push(req); req.onText?.('好'); return { text: '好', toolCalls: [], stop: 'end_turn' }; } };
    const tool = { name: 'tick', description: 't', input_schema: { type: 'object', properties: {} }, run: async () => 'ok' };
    const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter, model: 'm' }), makeTools: () => [tool] });
    const a = await runner.start({ text: '你好', voice: true });
    await until(() => runner.get(a.id).status === 'done');
    expect(seen[0].tools).toEqual([]);
    expect(seen[0].system[1]).toContain('语音对话');
    const b = await runner.start({ text: '写一份周报' });
    await until(() => runner.get(b.id).status === 'done');
    expect(seen.at(-1).tools.some((t) => t.name === 'tick')).toBe(true);
    expect(seen.at(-1).system[1]).not.toContain('语音对话');
  });
});

describe('服务器提交去重和检查点',()=>{
 it('同一提交编号并发/重试只保存一次、只启动一个任务；编号不能换内容',async()=>{
  const runner=createTaskRunner({getConfig:mockCfg,makeAdapter:()=>({adapter:heldAdapter(),model:'m'})});
  const [a,b]=await Promise.all([runner.start({sessionId:'dedup',text:'原始要求',requestId:'r_one'}),runner.start({sessionId:'dedup',text:'原始要求',requestId:'r_one'})]);
  expect(a.id).toBe(b.id);expect(runner.list()).toHaveLength(1);expect((await sessions.get('dedup')).messages.filter(x=>x.role==='user')).toHaveLength(1);
  await expect(runner.start({sessionId:'dedup',text:'不同内容',requestId:'r_one'})).rejects.toMatchObject({status:409});
 });
 it('指定原任务补充；原任务结束后不暗中启动一个新任务',async()=>{
  const runner=createTaskRunner({getConfig:mockCfg,makeAdapter:()=>({adapter:heldAdapter(),model:'m'})});
  const a=await runner.start({sessionId:'notes',text:'原始任务'});
  const b=await runner.start({sessionId:'notes',targetTaskId:a.id,text:'补充要求',requestId:'note_one'});expect(b.joined).toBe(true);
  await runner.start({sessionId:'notes',targetTaskId:a.id,text:'补充要求',requestId:'note_one'});
  expect((await sessions.get('notes')).messages.filter(x=>x.content==='补充要求')).toHaveLength(1);
  runner.stop(a.id);await until(()=>runner.get(a.id).status==='stopped');
  await expect(runner.start({sessionId:'notes',targetTaskId:a.id,text:'迟到的补充'})).rejects.toMatchObject({status:409});expect(runner.list()).toHaveLength(1);
 });
 it('工具真正执行前检查点已落盘，结束后才标成功',async()=>{
  let atExecution;
  const runner=createTaskRunner({getConfig:mockCfg,makeAdapter:()=>({adapter:scripted([{tools:[{id:'w',name:'write_probe',args:{}}]},{text:'完成'}]),model:'m'}),makeTools:()=>[{name:'write_probe',description:'t',input_schema:{type:'object',properties:{}},run:async()=>{atExecution=(await sessions.get('check')).taskCheckpoint;return '已执行';}}]});
  const a=await runner.start({sessionId:'check',text:'运行一次'});await until(()=>runner.get(a.id).status==='done');
  expect(atExecution.inFlight).toMatchObject([{id:'w',name:'write_probe'}]);
  const final=(await sessions.get('check')).taskCheckpoint;expect(final.status).toBe('done');expect(final.inFlight).toEqual([]);expect(final.steps).toMatchObject([{name:'write_probe',ok:true}]);
 });
 it('重启只标记不确定的操作，不自动重新执行，也不接受同一提交重放',async()=>{
  const s=sessions.create();s.id='restarted';s.messages=[{role:'user',content:'发消息',ts:1}];s.taskCheckpoint={text:'发消息',status:'running',inFlight:[{id:'u',name:'mcp_send_email'}]};
  await sessions.save(s);const runner=createTaskRunner({getConfig:mockCfg});await runner.settled();
  expect((await sessions.get(s.id)).taskCheckpoint.status).toBe('needs_review');expect(runner.list()).toHaveLength(0);
 });
});

it('开始新任务不会覆盖未完成检查点，明确继续时带回完整要求和未知操作',async()=>{
 const s=sessions.create();s.id='resume-full';const original='完整要求'.repeat(300)+'末尾不能遗漏';s.messages=[{role:'user',content:original,ts:1}];s.taskCheckpoint={text:original,taskId:'old-task',status:'needs_review',inFlight:[{id:'m',name:'mcp_send_email'}]};await sessions.save(s);
 let seen;const runner=createTaskRunner({getConfig:mockCfg,makeAdapter:()=>({model:'m',adapter:{async stream(req){seen=req.messages;return {text:'已核对',toolCalls:[],stop:'end_turn'};}}})});
 const task=await runner.start({sessionId:s.id,text:'继续核对上次的任务'});await until(()=>runner.get(task.id).status==='done');
 const saved=await sessions.get(s.id);expect(saved.recoveryCheckpoints[0].text).toBe(original);expect(JSON.stringify(seen)).toContain('末尾不能遗漏');expect(JSON.stringify(seen)).toContain('不得自动重放');
});




it('只读工具的检查点合并写盘（不再每个工具都重写整段对话），最终状态照样完整',async()=>{
 const store=createFileStore(dir);let puts=0;useBackend({...store,all:(...a)=>store.all(...a),get:(...a)=>store.get(...a),delete:(...a)=>store.delete(...a),clear:(...a)=>store.clear(...a),put:(name,obj)=>{if(name==='sessions')puts++;return store.put(name,obj);}});
 const old=CHECKPOINT_MS.value;CHECKPOINT_MS.value=60_000;
 try{
  const probe={name:'read_file',description:'t',input_schema:{type:'object',properties:{}},run:async()=>'内容'};
  const calls=[1,2,3,4].map(n=>({id:'r'+n,name:'read_file',args:{}}));
  const runner=createTaskRunner({getConfig:mockCfg,makeAdapter:()=>({adapter:scripted([{tools:calls},{text:'读完了'}]),model:'m'}),makeTools:()=>[probe]});
  const a=await runner.start({sessionId:'coalesce',text:'读四个文件'});await until(()=>runner.get(a.id).status==='done');await runner.settled();
  expect(puts).toBeLessThanOrEqual(5); // 以前：开始 + 每个工具开始、结束各一次（8 次）+ 结束，至少 10 次
  const final=(await sessions.get('coalesce')).taskCheckpoint;expect(final.status).toBe('done');expect(final.steps).toHaveLength(4);
 }finally{CHECKPOINT_MS.value=old;}
});

it('恢复归档最多留 5 次，旧版检查点里的网页正文归档时去掉',async()=>{
 const s=sessions.create();s.id='archive';s.messages=[{role:'user',content:'查',ts:1}];
 s.recoveryCheckpoints=Array.from({length:7},(_,i)=>({key:'k'+i,text:'旧'+i,evidence:[{key:'q',sources:[{url:'https://a.example',text:'正文'}]}]}));
 s.taskCheckpoint={text:'上次',taskId:'last',status:'error',evidence:[{key:'q',sources:[{url:'https://a.example',text:'大段网页正文'}]}]};await sessions.save(s);
 const runner=createTaskRunner({getConfig:mockCfg,makeAdapter:()=>({adapter:scripted([{text:'好'}]),model:'m'})});
 const t=await runner.start({sessionId:s.id,text:'新问题'});await until(()=>runner.get(t.id).status==='done');
 const saved=await sessions.get(s.id);expect(saved.recoveryCheckpoints).toHaveLength(5);expect(saved.recoveryCheckpoints.at(-1).text).toBe('上次');
 expect(JSON.stringify(saved.recoveryCheckpoints)).not.toContain('正文');
});

describe('服务器上看图：主模型是 DeepSeek 文字模型', () => {
  it('发来的图片先交给 DeepSeek 看图模型描述，主模型只收到文字', async () => {
    const mainSaw = [];
    const visionSaw = [];
    const main = { async stream({ messages, onText }) { mainSaw.push(...messages); onText('图里是湖边夜景。'); return { text: '图里是湖边夜景。', toolCalls: [], stop: 'end_turn' }; } };
    const vision = { async stream({ messages, onText }) { visionSaw.push(...messages); onText('湖边夜景，亮着路灯。'); return { text: '湖边夜景，亮着路灯。', toolCalls: [], stop: 'end_turn' }; } };
    const cfg = async () => ({ ...DEFAULT_CONFIG, provider: 'deepseek', models: { deepseek: 'deepseek-v4-pro' }, keys: { deepseek: 'sk-test' }, autoMemory: false }); // 不在后台整理记忆（那会真的连 DeepSeek）
    const runner = createTaskRunner({ getConfig: cfg, makeAdapter: (c) => { const model = c.models[c.provider]; return { adapter: /vision/.test(model) ? vision : main, model }; } });
    const { id } = await runner.start({ text: '请看看这张图片', images: [{ mime: 'image/jpeg', data: '/9j/AAAA' }] });
    await until(() => runner.get(id).status === 'done');
    expect(visionSaw[0].images).toHaveLength(1);
    expect(mainSaw.some((m) => m.images?.length)).toBe(false);
    expect(mainSaw.at(-1).content).toContain('亮着路灯');
    // 告诉手机：这句话交给了谁、看图用了谁（回答底下显示）
    const events = runner.events(id);
    expect(events.find((e) => e.type === 'route')).toMatchObject({ model: 'deepseek-v4-pro', task: 'vision' });
    expect(events.find((e) => e.type === 'seeing')).toMatchObject({ model: 'deepseek-v4-flash-vision-exp' });
  });
});

describe('服务器上的确认', () => {
  it('用户原话里明说要安装技能才放行；删除、覆盖等照旧不做', async () => {
    const { serverApproves } = await import('../server/taskRunner.mjs');
    expect(serverApproves({ key: 'skill-install' }, '你查下git安装一个你觉得好用的PPT制作skill')).toBe(true);
    expect(serverApproves({ key: 'skill-install' }, '帮我装个足球技能')).toBe(true);
    expect(serverApproves({ key: 'skill-install' }, '找几个好用的技能给我看看')).toBe(false);
    expect(serverApproves({ key: 'delete' }, '安装并删除旧文件')).toBe(false);
    expect(serverApproves(null, '安装')).toBe(false);
  });
});

describe('失败的步骤随回答存进对话（下一句问“为啥失败”时看得到）', () => {
  it('工具报错时，这条回答带 failures：工具名 + 报错原话', async () => {
    const adapter = scripted([{ tools: [{ id: 'c1', name: 'create_diagram', args: {} }] }, { text: '图没画成。' }]);
    const failing = { name: 'create_diagram', description: '画图', input_schema: { type: 'object', properties: {} }, run: async () => { throw Object.assign(new Error('分栏层需2～4个节点'), { code: 'DIAGRAM_SECTION', kind: 'input' }); } };
    const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter, model: 'm' }), makeTools: () => [failing] });
    const { id, sessionId } = await runner.start({ text: '做个架构图' });
    await until(() => ['done', 'error'].includes(runner.get(id).status));
    const reply = (await sessions.get(sessionId)).messages.at(-1);
    expect(reply.failures?.[0]).toMatchObject({ tool: 'create_diagram' });
    expect(reply.failures[0].error).toContain('分栏层需2～4个节点');
  });
});

describe('引导在原任务收尾时才送到（2026-11-17 用户：选了引导没有效果）', () => {
 it('接续任务写盘失败时保留引导和失败检查点，向观察者返回失败并且不运行该任务', async () => {
  const backend = createFileStore(dir);
  let firstId, failOnce = true, calls = 0;
  useBackend({ ...backend, async put(name, row) {
    const checkpoint = row.taskCheckpoint;
    if (name === 'sessions' && firstId && checkpoint?.status === 'queued' && checkpoint.taskId !== firstId && failOnce) {
      failOnce = false;
      throw new Error('模拟磁盘写入失败');
    }
    return backend.put(name, row);
  } });
  const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ model: 'm', adapter: { async stream({ onText }) {
    calls++; onText('已写原文'); return { text: '已写原文', toolCalls: [], stop: 'end_turn' };
  } } }) });
  const { id, sessionId } = await runner.start({ text: '写一段介绍' });
  firstId = id;
  let accepted;
  runner.subscribe(id, e => {
    if (e.phase === 'answer_committed' && !accepted) accepted = runner.start({ sessionId, targetTaskId: id, text: '保留第三行' });
  });
  await until(() => runner.get(id).status === 'error');
  expect(await accepted).toMatchObject({ joined: true });
  expect(runner.events(id).at(-1)).toMatchObject({ status: 'error', errorKind: 'storage' });
  expect(runner.events(id).at(-1)).not.toHaveProperty('followupTaskId');
  expect(runner.list()).toHaveLength(1);
  expect(calls).toBe(1);
  const session = await sessions.get(sessionId);
  expect(session.taskCheckpoint).toMatchObject({ taskId: id, status: 'error' });
  expect(session.messages.filter(m => m.content === '保留第三行')).toHaveLength(1);
 });

 it('回答已写完时送到的引导不丢：原任务结束后接着开一轮处理，不重复记这句话，结束事件里带上新任务编号', async () => {
  let predecessor, resumeWrite, reachedWrite;
  const writing = new Promise(resolve => { reachedWrite = resolve; });
  const paused = new Promise(resolve => { resumeWrite = resolve; });
  const backend = createFileStore(dir);
  useBackend({ ...backend, async put(name, row) {
    const checkpoint = row.taskCheckpoint;
    if (name === 'sessions' && predecessor && checkpoint?.status === 'queued' && checkpoint.taskId !== predecessor) {
      reachedWrite();
      await paused;
    }
    return backend.put(name, row);
  } });
  const seen = [];
  const runner = createTaskRunner({ getConfig: mockCfg, makeAdapter: () => ({ adapter: { stream: async ({ messages, onText }) => {
    seen.push(messages.map(m => typeof m.content === 'string' ? m.content : '').join('\n'));
    const text = seen.length === 1 ? '原任务的回答' : '已按补充调整';
    onText?.(text); return { text, toolCalls: [], stop: 'end_turn' };
  } }, model: 'm' }) });
  const a = await runner.start({ sessionId: 'late-note', text: '写一段介绍' });
  predecessor = a.id;
  // 回答提交后（模型循环已结束、还没收尾）立刻发来引导
  let sent = null;
  runner.subscribe(a.id, e => { if (e.type === 'diagnostic' && e.phase === 'answer_committed' && !sent) sent = runner.start({ sessionId: 'late-note', targetTaskId: a.id, text: '改成三句话' }); });
  let duringWrite, observed;
  try {
    await writing;
    expect(runner.get(a.id).status).toBe('running');
    expect(runner.events(a.id).some(e => e.type === 'task_state' && e.status === 'done')).toBe(false);
    const unsubscribe = runner.subscribe(a.id, e => { if (e.type === 'task_state' && e.status === 'done') observed = e; });
    expect(typeof unsubscribe).toBe('function');
    duringWrite = runner.start({ sessionId: 'late-note', targetTaskId: a.id, text: '第一句写给家长', requestId: 'at_handoff' });
  } finally {
    resumeWrite();
  }
  await until(() => runner.get(a.id)?.status === 'done');
  expect((await sent).joined).toBe(true);
  const final = runner.events(a.id).find(e => e.type === 'task_state' && e.status === 'done');
  expect(final.followupTaskId).toBeTruthy();
  expect(observed).toEqual(final);
  expect(await duringWrite).toMatchObject({ id: final.followupTaskId, joined: true });
  expect(await runner.start({ sessionId: 'late-note', targetTaskId: a.id, text: '第一句写给家长', requestId: 'at_handoff' })).toMatchObject({ id: final.followupTaskId, duplicate: true });
  await until(() => runner.get(final.followupTaskId)?.status === 'done');
  expect(seen.at(-1)).toContain('改成三句话');
  expect(seen.at(-1)).toContain('原任务的回答');
  expect(seen.at(-1)).toContain('第一句写给家长');
  expect(runner.list()).toHaveLength(2);
  const messages = (await sessions.get('late-note')).messages;
  expect(messages.filter(m => m.content === '改成三句话')).toHaveLength(1);
  expect(messages.filter(m => m.content === '第一句写给家长')).toHaveLength(1);
  expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: '已按补充调整' });
 });
});

it('部分完成单独保存缺项，继续收到缺项提示，不把半成品当作完成',async()=>{
  const prompts=[];
  const adapter={kind:'mock',async stream({messages,onText}){
    prompts.push(messages.at(-1).content);
    onText('未能取得文件。');
    return {text:'未能取得文件。',toolCalls:[],stop:'end_turn'};
  }};
  const runner=createTaskRunner({getConfig:async()=>({...await mockCfg(),autoMemory:false}),makeAdapter:()=>({model:'m',adapter}),makeTools:()=>[]});
  const first=await runner.start({sessionId:'partial-resume',text:'生成Excel报销明细表'});
  await until(()=>runner.get(first.id).status==='done');
  const session=await sessions.get(first.sessionId);
  expect(session.taskCheckpoint.acceptance).toBe('partial');
  expect(session.taskCheckpoint.gaps).toContain('file:xlsx');
  const second=await runner.start({sessionId:first.sessionId,text:'继续'});
  await until(()=>runner.get(second.id).status==='done');
  expect(prompts.at(-1)).toContain('未完成的验收项');
  expect(prompts.at(-1)).toContain('生成Excel报销明细表');
});

it('授权本机知识库只注入本轮，不持久化原片段，之后普通对话不能继续注入',async()=>{
  const prompts=[];
  const adapter={kind:'mock',async stream({messages,onText}){
    prompts.push(JSON.stringify(messages));
    onText('收到');
    return {text:'收到',toolCalls:[],stop:'end_turn'};
  }};
  const runner=createTaskRunner({getConfig:async()=>({...await mockCfg(),autoMemory:false}),makeAdapter:()=>({model:'m',adapter}),makeTools:()=>[]});
  const localPassages=[{n:2,name:'报销规定',text:'本机临时片段-123',docId:'test'}];
  const a=await runner.start({text:'引用本机知识库：查询报销规定',localPassages});
  await until(()=>runner.get(a.id).status==='done');
  expect(prompts.at(-1)).toContain('本机临时片段-123');
  expect(JSON.stringify(await sessions.get(a.sessionId))).not.toContain('本机临时片段-123');
  const b=await runner.start({sessionId:a.sessionId,text:'你好',localPassages});
  await until(()=>runner.get(b.id).status==='done');
  expect(prompts.at(-1)).not.toContain('本机临时片段-123');
  const c=await runner.start({sessionId:a.sessionId,text:'引用本机知识库：未找到的资料'});
  await until(()=>runner.get(c.id).status==='done');
  expect(prompts.at(-1)).toContain('本轮未取得本机知识库匹配片段');
  expect(prompts.at(-1)).not.toContain('本机临时片段-123');
});

it('同账号长任务期间，另一会话可以用空闲并发位打招呼，写任务仍排队',async()=>{
  const userAccess={run:(_id,fn)=>fn(),current:()=>'user',active:()=>true};
  const held=heldAdapter();
  const adapter={kind:'mock',stream(opts){return opts.messages.at(-1).content==='你好'?scripted([{text:'你好'}]).stream(opts):held.stream(opts);}};
  const runner=createTaskRunner({getConfig:async()=>({...await mockCfg(),autoMemory:false}),makeAdapter:()=>({model:'m',adapter}),makeTools:()=>[],userAccess,maxRunning:2});
  const a=await runner.start({text:'写一份说明'});
  await until(()=>runner.get(a.id).status==='running');
  const b=await runner.start({text:'写第二份说明'});
  const c=await runner.start({text:'你好'});
  await until(()=>runner.get(c.id).status==='done');
  expect(runner.get(b.id).status).toBe('queued');
  runner.stop(b.id);
  runner.stop(a.id);
});
