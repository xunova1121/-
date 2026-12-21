/** 一轮输入整理及模型线路选择；图片缓存仍只保留最近两条消息，不落盘。 */
import { runsHere } from '../core/runPlace.js';
import { followsImage } from '../core/imageFollowup.js';
import { createAdapter } from '../llm/config.js';
import { routeFor, TASKS, effortFor, computerTaskKind } from '../llm/router.js';
import { resolveTaskIntent } from '../core/taskIntent.js';
import { shouldTeam } from '../agent/team.js';
import * as skillPacks from '../agent/skillPacks.js';
import * as compress from '../agent/compress.js';
import { createPCModelAdapter } from '../core/pcModelClient.js';
import { isAuto } from '../ui/modelPicker.js';
import { $, DESKTOP, COMPACT } from './env.js';

export function createTurnInputs(app) {
  const recentImages = new Map(); // 消息时间 → 最近两条带图消息，仅内存。
  /** 整理这一轮的输入：取走附件、显示并记下这句话、挑出要带给模型的历史和图片 */
  function takeInput(text, echo, queuedFiles, submittedAt = Date.now()) {
    app.cancelCompression?.();
    // 持续聊天也保持有界；先重画已完成的历史，再追加本轮，避免重复消息。
    app.prepareTranscriptForTurn?.();
    const files = queuedFiles ?? app.attachments.splice(0);
    if (!queuedFiles) app.renderAttachments();
    // 压缩包标一句怎么打开，模型不会把它当普通文件去读
    const userText = files.length
      ? `${text}\n\n[已上传到工作区：${files.map((f) => (/\.(zip|tar|tgz|gz|rar|7z)$/i.test(f.path) ? `${f.path}（压缩包，用open_archive打开）` : f.path)).join('、')}]`
      : text;
    const imgs = files.filter((f) => f.image).map((f) => f.image);
    const thumbs = files.filter((f) => f.image).map((f) => ({ src: f.image.thumb, path: f.path }));
    if (echo) app.transcript.add('user', userText, submittedAt, { thumbs }); // echo=false：这句话之前已经显示并记下了
    app.director.onUserText(text);
    app.hud.newTurn();
    app.hud.think(`◂ 收到：${text.slice(0, 30)}`);
    // 之前发过的图片（最近两条带图的消息）继续带给模型：追问“第二张图里……”时模型还看得到
    // 只在这句话提到图片时才带（不然后面每句闲聊都会被当成看图任务、多花流量）
    const refersToImage = !imgs.length && followsImage(text, app.history, recentImages);
    // 长对话：已压缩进摘要的消息不再原样发送，其余（至少最近 20 条）原样发送，见 compress.js
    const recent = compress.unsummarized(app.history, app.session.summary);
    const withImages = new Set(
      refersToImage
        ? recent
            .filter((m) => m.role === 'user' && recentImages.has(m.ts))
            .slice(-2)
            .map((m) => m.ts)
        : []
    );
    const llmHistory = recent.map(({ role, content, ts, numericMemory, checkHistory }) => ({
      role,
      content,
      ...(numericMemory && { numericMemory }),
      ...(checkHistory && { checkHistory }),
      ...(withImages.has(ts) && { images: recentImages.get(ts) })
    }));
    if (echo) app.rememberTurn('user', userText, { ts: submittedAt, ...(thumbs.length && { thumbs }) });
    if (imgs.length) {
      recentImages.set(
        app.history.at(-1).ts,
        imgs.map(({ mime, data }) => ({ mime, data }))
      );
      while (recentImages.size > 2) recentImages.delete(recentImages.keys().next().value);
    }
    return { files, userText, imgs, withImages, llmHistory };
  }

  /** 这一轮用哪个模型：按这句话的类型分工；服务器模式下动这台电脑的事留在本机做 */
  function chooseModel(text, turn, st, { imgs, withImages }) {
    const taskIntent = resolveTaskIntent(text, { history: app.history.slice(0, -1), state: app.session.taskContext, images: imgs.length + withImages.size });
    // 模型分工：按这句话的类型换模型；日常对话让推理模型少想一点（首字更快）
    const computerKind = DESKTOP
      ? computerTaskKind(text, {
          history: app.history,
          serverRepositories: Boolean(app.server),
          codeTaskKnown: Boolean(app.session?.taskCheckpoint?.codeTaskId)
        })
      : null;
    const task =
      computerKind === 'gui'
        ? 'vision'
        : shouldTeam(text, app.settings.teamMode === 'auto' && !app.helperLlm() ? 'off' : app.settings.teamMode)
          ? 'reason'
          : taskIntent.modelTask;
    const route = routeFor(app.llmConfig, task);
    // 输入框里选了“本机”（runWhere.js）：整段对话在本机做，模型用服务器上设的
    const here = runsHere({ server: Boolean(app.server), canLocal: true, chosenLocal: Boolean(app.runLocal?.()), computerKind, desktop: Boolean(DESKTOP) });
    const remotePC = Boolean(app.server && (computerKind || here));
    const local = createAdapter(route.cfg, { gateway: app.gateway });
    const model = remotePC ? '服务器模型' : local.model;
    st.usedModel = model;
    const adapter = remotePC
      ? createPCModelAdapter(app.server, {
          task,
          onModel: (m) => {
            st.usedModel = m;
          }
        })
      : local.adapter;
    const problem = remotePC ? null : local.problem;
    if (COMPACT && isAuto(app.llmConfig) && model && !app.server) $('#model-chip-text').textContent = `自动 · ${model}`;
    // 日常闲聊少想一点（首字更快）；要查证、分析、算结果的不省
    const effort = effortFor(task, text, app.llmConfig);
    if (route.routed && !remotePC) app.hud.think(`◇ 模型分工：${TASKS[task].name} → ${route.model}`);
    // 服务器模式下电脑版：要动这台电脑的事（桌面、文件夹、打开软件……）留在本机做，其余交给服务器
    turn.remote = Boolean(app.server && !here);
    if (here) app.hud.think(computerKind ? '◇ 服务器模型推理，电脑工具在本机执行' : '◇ 在本机运行，模型用服务器上设的');
    return { computerKind, task, taskIntent, route, remotePC, model, adapter, problem, effort, here };
  }

  /** “/技能名 内容” → 明确要求模型使用该技能（界面上仍显示用户原话） */
  async function expandSlash(text) {
    if (!text.startsWith('/')) return text;
    const names = (await skillPacks.enabled().catch(() => [])).map((p) => p.name);
    const m = skillPacks.matchSlash(text, names);
    return m ? `请使用技能「${m.name}」完成：${m.rest || '（用户没有补充内容，先说明这个技能能做什么并询问需要的材料）'}` : text;
  }

  return { recentImages, takeTurnInput: takeInput, chooseTurnModel: chooseModel, expandSlash };
}
