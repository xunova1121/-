#!/usr/bin/env node
/**
 * ══════════ 探路：唱歌的戏怎么出 —— 两条路同时发，放一起比 ══════════
 *
 * 这是一个**探路脚本**，不是产品功能。它不改任何项目数据，
 * 所有产出都写到数据目录下的 probe\sing-<时间>\ 里。
 *
 * ── 同一镜、同一张首帧、同一段歌词，同时发两条 ──
 *
 *   A  照着歌对口型   把**你提供的那首歌**切出这一镜的那几秒，
 *                    连同首帧一起发给万相（input.audio_url），
 *                    让画面里的人跟着这段歌声张嘴、换气、摆动。
 *                    唱的就是那首歌 —— 旋律、嗓音都是原样的。
 *
 *   B  模型自己唱     不给音频，只把歌词写进提示词，让能出声的模型自己唱。
 *                    旋律和嗓音由模型发挥 —— 一定不是你要模仿的那首，
 *                    那正是要确认的代价。
 *
 * 两条互不影响：一条被厂商拒了，另一条照样等到出片。
 *
 * ── 用法（在 desktop 目录下）──
 *
 *   node scripts/probe-singing.mjs
 *       列出所有项目
 *
 *   node scripts/probe-singing.mjs <项目名或id>
 *       列出这个项目里出好图的镜头，和项目里挂着的歌（剪辑台上传的那首）
 *
 *   node scripts/probe-singing.mjs <项目> --shot 5 --from 32.5 --b-model <Seedance 1.5 pro 的 ID>
 *       预览：切出歌的那一段、打印两条会发出去的请求，不发
 *
 *   ... 同上 ... --go
 *       真的发。会**同时**调用两次视频生成，按厂商计费。
 *
 * ── 开关 ──
 *
 *   --shot <镜号>        用哪一镜的首帧（必须已经出了图）
 *   --song <文件>        歌。不填就用这个项目在剪辑台上传的那首
 *   --from <秒>          从歌的第几秒开始切（默认 0）
 *   --seconds 5|10       这一镜多长（默认 5；歌就切这么长）
 *   --lyrics "<歌词>"    这几秒唱的词。不填就用这一镜的台词
 *   --vibe "<曲风>"      只给 B 用：比如"抒情慢歌，温柔女声"
 *   --a-model <ID>       A 用的万相模型（默认 wan2.6-i2v）
 *   --b-via volcengine|dashscope   B 走哪家（默认 volcengine）
 *   --b-model <ID>       B 用的模型。走火山时必填（Seedance 1.5 pro 起，
 *                        ID 带日期后缀，从控制台原样复制 —— 我不猜）；
 *                        走百炼时默认 wan2.6-i2v
 *   --metaso             再加一条 C：秘塔的 MiniMax H3，也把那段歌带上，三条同时发
 *   --only-metaso        **只发 C**。只要秘塔的密钥，不用百炼、火山，也不用配对象存储 ——
 *                        图和歌直接传到秘塔自己的文件接口（拿回 mm_file://…）
 *   --line               不用歌，用**这一镜我们配好的台词音频**：
 *                        验的是"照着我们的配音对口型" —— 成了的话，每一句台词都能
 *                        既保住角色的固定音色、又让嘴对得上
 *   --c-model <ID>       C 用的模型（默认 MiniMax-H3）
 *
 * ── C 这条在问什么 ──
 *
 * H3 是"全模态"的，请求里能带音频（content 里的 audio_url）。但它**拿这段音频做什么**
 * 没查到原文：可能是照着它对口型（那就能做唱段），也可能只当音色/风格参考，
 * 或者直接当背景音铺进去（那嘴就是它自己编的）。只有真发一次才知道 ——
 * 所以 C 和 A 用同一张首帧、同一段歌、同一句词，放一起比。
 *
 * ── 请求怎么写：照着秘塔自己的开源节点 ──
 *
 * github.com/meta-sota/ComfyUI-MiniMaxH3-API（秘塔推荐的 ComfyUI 节点）里写得很清楚：
 *   提交    POST {base}/v2/video_generation
 *   查任务  GET  {base}/v2/query/video_generation/{task_id}   → task.status / task.content.url
 *   传文件  POST {base}/v1/files/upload（purpose=video_generation_input）→ mm_file://{file_id}
 *   音频    { type: 'audio_url', audio_url: { url } }，2~15 秒，不能单独发，要配图或视频
 *   带音频时是"参考生视频"：图要标 role: 'reference_image'，提示词里按
 *   Image 1 / Audio 1 指代
 * 被参数校验拒了（不计费）才换 audio_url: "<地址>" 再试一次 —— 留着当保险。
 *
 * ── 前提 ──
 *
 * A 那条要把**图和歌都**变成公网地址（百炼只收公网地址）——
 * 设置里要配好「对象存储」或「上传网关」。
 *
 * ⚠ 歌必须是你有权使用的：自己唱的、买了授权的、或用你自己的模型生成的。
 *   脚本不会、也不该替你去网上找歌。拿热门歌的原唱去做要发布的片子，版权风险在你那边。
 *
 * ── 密钥 ──
 *
 * 先从保险箱里取；exe 版的保险箱用普通 node 打不开，那时会让你**当场粘贴**：
 * 不回显、只在这次运行的内存里、不写进任何文件。两家各问一次。
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const store = await import('../core/store.js');
const settings = await import('../core/settings.js');
const vault = await import('../core/vault.js');
const catalog = await import('../core/providers/catalog.js');
const providers = await import('../core/providers/index.js');
const ffmpeg = await import('../core/ffmpeg.js');
const studio = await import('../core/pipeline/studio.js');
const { firstMediaUrl, readTaskState } = await import('../core/providers/adapters.js');
const { DATA_DIR } = await import('../core/paths.js');

// ─────────────────────────── 参数 ───────────────────────────

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] != null && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
};
const VALUED = new Set(['--shot', '--song', '--from', '--seconds', '--lyrics', '--vibe', '--a-model', '--b-via', '--b-model', '--c-model']);
const who = argv.find((a, i) => !a.startsWith('--') && !VALUED.has(argv[i - 1]));

const SHOT = opt('shot');
const FROM = Math.max(0, Number(opt('from')) || 0);
const SECONDS = Number(opt('seconds')) || 5;
const GO = flag('go');
const A_MODEL = opt('a-model') || 'wan2.6-i2v';
const B_VIA = opt('b-via') || 'volcengine';
const B_MODEL = opt('b-model') || (B_VIA === 'dashscope' ? 'wan2.6-i2v' : null);
const ONLY_METASO = flag('only-metaso');
const WITH_METASO = flag('metaso') || ONLY_METASO;
const LINE = flag('line');
const C_MODEL = opt('c-model') || 'MiniMax-H3';

const say = (...a) => console.log(...a);
const hr = () => say('─'.repeat(60));
const bail = (...lines) => { for (const l of lines) say(l); process.exit(1); };

// ─────────────────────────── 找项目 ───────────────────────────

const all = store.list();
if (!who) {
  say('有这些项目（把名字或 id 接在命令后面）：\n');
  for (const p of all) say(`  ${p.id}  ${p.title || '(无名)'}  ${p.shots} 镜`);
  if (!all.length) say(`  （一个都没有 —— 数据目录是 ${DATA_DIR}）`);
  process.exit(0);
}
const hit = all.find((p) => p.id === who) || all.find((p) => String(p.title || '').includes(who));
if (!hit) bail(`找不到项目「${who}」。不带参数跑一次能列出所有项目。`);
const project = store.read(hit.id);
const shots = (project.shots || []).slice().sort((a, b) => a.index - b.index);
const bible = project.bible || { characters: [], scenes: [], style: {} };
const ff = ffmpeg.locate();

/** 这一镜真正要唱/念的词：去掉括注、说话人前缀、外层引号（和另一个探路脚本同一套规则） */
const spoken = (d) => String(d || '')
  .replace(/[（(][^）)]*[）)]/g, '')
  .replace(/^[^：:「“"]{1,8}[：:]/, '')
  .trim()
  .replace(/^[「“"『]+|[」”"』]+$/g, '')
  .trim();

const songPath = opt('song') || project.edit?.music?.path || null;
const songSeconds = songPath && fs.existsSync(songPath) && ff
  ? await ffmpeg.probeDuration(songPath).catch(() => null)
  : null;

say(`项目：${project.title}（${project.id}）`);
say(songPath
  ? `歌：${path.basename(songPath)}${songSeconds ? `（${songSeconds.toFixed(1)} 秒）` : ''}${opt('song') ? '' : ' —— 剪辑台上传的那首'}`
  : '歌：没有。用 --song 指一个文件，或者先在剪辑台上传一首。');
hr();

if (!SHOT) {
  say('【出好图的镜头】挑一镜（--shot 镜号）。带 ♪ 的是台词里像在唱的\n');
  for (const s of shots.filter((x) => x.imagePath)) {
    const line = spoken(s.dialogue);
    const singing = /唱|♪|歌/.test(`${s.dialogue || ''}${s.description || ''}`);
    say(`  #${s.index}${singing ? ' ♪' : '  '} ${(s.characters || []).join('、') || '(无人)'} · ${String(s.description || '').slice(0, 30)}${line ? ` · 「${line.slice(0, 20)}」` : ''}`);
  }
  if (!shots.some((x) => x.imagePath)) say('  （一镜都还没出图 —— 每条路都要首帧，先出图再来）');
  hr();
  say('下一步：只走秘塔的话加上 --shot <镜号> --from <歌的第几秒> --only-metaso 预览要发的请求（要对台词口型就把 --from 换成 --line）。');
  process.exit(0);
}

// ─────────────────────────── 检查 ───────────────────────────

const shot = shots.find((s) => String(s.index) === String(SHOT));
if (!shot) bail(`没有第 ${SHOT} 镜。`);
if (!shot.imagePath || !fs.existsSync(shot.imagePath)) bail(`第 ${SHOT} 镜还没出图（或图片文件不在了），每条路都要首帧。`);
if (![5, 10].includes(SECONDS)) bail('--seconds 只能是 5 或 10（几家都收这两档）。');
if (!ff) bail('找不到 FFmpeg，切不了音频。设置 → 本机环境里配好再跑。');
if (LINE) {
  if (!shot.audioPath || !fs.existsSync(shot.audioPath)) bail(`--line 要用第 ${shot.index} 镜配好的台词音频，而这一镜还没配音。先跑「配音」那一步。`);
} else {
  if (!songPath || !fs.existsSync(songPath)) bail('没有歌可用。用 --song 指一个你有权使用的音频文件。');
  if (songSeconds && FROM + SECONDS > songSeconds + 0.05) {
    bail(`歌只有 ${songSeconds.toFixed(1)} 秒，从第 ${FROM} 秒切 ${SECONDS} 秒会切到外面去。`);
  }
}
// 只走秘塔 / 对台词口型时没有 B 那条（B 是"模型自己唱"，和这两种要验的事无关）
const WITH_B = !ONLY_METASO && !LINE;
if (WITH_B && !['volcengine', 'dashscope'].includes(B_VIA)) bail('--b-via 要填 volcengine 或 dashscope。');
if (WITH_B && !B_MODEL) {
  bail('B 那条走火山，要用 --b-model 填**能出声**的 Seedance 模型 ID（1.5 pro 或更新），',
    '从火山方舟控制台 → 开通管理 原样复制。ID 带日期后缀，我不猜 —— 猜错了你会白等一轮然后看到 404。',
    '或者 --b-via dashscope，B 就用万相 2.6 自己唱。');
}
for (const [label, id, m] of (ONLY_METASO ? [] : [['A', 'dashscope', A_MODEL], ...(WITH_B ? [['B', B_VIA, B_MODEL]] : [])])) {
  if (!catalog.nativeAudioOf(id, m)) {
    say(`⚠ ${label} 用的 ${m} 按名字认不出是能出声的模型 —— 照样发，但它很可能是哑的。`);
  }
}

const lyrics = (opt('lyrics') || spoken(shot.dialogue)).trim();
if (!lyrics) bail(`这一镜没有台词，也没给 --lyrics。至少要知道这几秒${LINE ? '说' : '唱'}的是什么词。`);
const vibe = (opt('vibe') || '').trim();

// ─────────────────────────── 两条提示词 ───────────────────────────

const singer = shot.speaker && shot.speaker !== '旁白' ? shot.speaker : (shot.characters || [])[0] || '画面中的人';
const singerMeta = (bible.characters || []).find((c) => c.name === singer);
const sceneMeta = (bible.scenes || []).find((x) => x.name === shot.scene);
const base = [
  bible.style?.anchor ? `画风：${bible.style.anchor}` : '',
  sceneMeta?.appearance ? `场景：${shot.scene}，${String(sceneMeta.appearance).slice(0, 60)}` : (shot.scene ? `场景：${shot.scene}` : ''),
  singerMeta?.appearance ? `${singer}：${String(singerMeta.appearance).slice(0, 60)}，保持外貌不变` : '',
  `${shot.camera || '中景'}。${shot.description || ''}`
].filter(Boolean);

/**
 * A：歌是现成的，提示词只管"怎么唱"的身体部分。
 * 歌词也写上 —— 模型知道唱的是哪几个字，嘴型更容易对准（尤其是长音和闭口音）。
 */
const promptA = [
  ...base,
  `${singer}正在唱歌，唱的是：「${lyrics}」。`,
  '口型、呼吸和表情跟着传入的歌声走：长音时嘴保持张开，换气时有自然的吸气，',
  '身体随节奏轻轻摆动。是在唱，不是在说话。'
].join('\n');

/**
 * B：没有歌，旋律要模型自己编。
 * ⚠ 明确写"不要伴奏" —— 合成时我们还要不要再垫音乐，得先听清它唱得怎么样。
 */
const promptB = [
  ...base,
  `${singer}开口唱歌，有旋律地唱出来（不是念）：「${lyrics}」。`,
  vibe ? `曲风：${vibe}。` : '',
  '口型和歌声对上。声音只要这段清唱和自然的环境声，不要伴奏，不要背景音乐。'
].filter(Boolean).join('\n');

/**
 * C：秘塔 H3 的"参考生视频"。
 * 它按类型和顺序指代素材（Image 1 / Audio 1）—— 不点名的话，它不一定知道
 * 这段音频是拿来对口型的，还是拿来当背景、当音色参考的。
 */
const promptC = [
  `Image 1 是这一镜的画面：照着它的构图、人物外貌和场景来，${singer}保持 Image 1 里的样子不变。`,
  ...base.slice(0, -1),
  `${shot.camera || '中景'}。${shot.description || ''}`,
  LINE
    ? `${singer}开口说话，说的是：「${lyrics}」。嘴型、表情严格跟着 Audio 1 的声音，Audio 1 就是他的声音，不要换成别的声音。`
    : `${singer}正在唱歌，唱的是：「${lyrics}」。口型、呼吸和表情严格跟着 Audio 1 的歌声：长音时嘴保持张开，换气时自然吸气，身体随节奏轻轻摆动。是在唱，不是在说话。`,
  '声音就用 Audio 1，不要另外加背景音乐。'
].join('\n');

// ─────────────────────────── 素材 ───────────────────────────

const outDir = path.join(DATA_DIR, 'probe', `sing-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
fs.mkdirSync(outDir, { recursive: true });

/**
 * 发给模型的那段音频。
 *   唱歌：从歌里切 --seconds 秒。-ss 放在 -i 前面（从那一秒开始读）
 *   台词（--line）：这一镜配好的那句，原样转成 mp3；不到 2 秒补静音到 2 秒（H3 最短收 2 秒）
 * 都转成单声道 mp3 —— 小，上传快。
 */
const songCut = path.join(outDir, LINE ? 'line.mp3' : 'song-cut.mp3');
try {
  if (LINE) {
    const lineSec = (await ffmpeg.probeDuration(shot.audioPath).catch(() => null)) || 0;
    if (lineSec > 15) bail(`这句台词有 ${lineSec.toFixed(1)} 秒，H3 最多收 15 秒的音频。挑一句短一点的。`);
    await ffmpeg.run(['-y', '-i', shot.audioPath, '-vn', '-af', 'apad', '-t', Math.max(2, lineSec).toFixed(3), '-ac', '1', '-ar', '44100', '-b:a', '128k', songCut]);
  } else {
    await ffmpeg.run(['-y', '-ss', FROM.toFixed(3), '-i', songPath, '-t', String(SECONDS), '-vn', '-ac', '1', '-ar', '44100', '-b:a', '128k', songCut]);
  }
} catch (err) {
  bail(`切音频失败：${err.message.slice(0, 300)}`);
}

/**
 * 图和音频怎么交给模型。
 *   只走秘塔：**发的时候**直接传到秘塔的文件接口（要密钥，所以预览时先占个位），不需要对象存储
 *   带着 A：百炼只收公网地址，现在就转（要对象存储或上传网关）
 */
const isPublic = (u) => /^https?:\/\//i.test(String(u || ''));
let imageRef = '<发的时候传到秘塔：mm_file://…>';
let songRef = '<发的时候传到秘塔：mm_file://…>';
if (!ONLY_METASO) {
  say(`把首帧和${LINE ? '台词音频' : '切好的那段歌'}转成模型能收的地址…`);
  imageRef = await studio.toModelRef(shot.imagePath, {});
  songRef = await studio.toModelRef(songCut, {});
  if (!isPublic(imageRef) || !isPublic(songRef)) {
    bail(`A 那条要把图和${LINE ? '音频' : '歌'}都传成公网地址，而现在转出来的不是（多半是没配对象存储）。`,
      '去「设置 → 对象存储」或「上传网关」配好再来；或者加 --only-metaso 只走秘塔，那条不需要对象存储。');
  }
}
const ratio = project.aspectRatio || settings.get('aspectRatio') || '16:9';

// ─────────────────────────── 两条请求 ───────────────────────────

const dash = catalog.PROVIDERS.find((p) => p.id === 'dashscope');
const dashUrl = providers.interpolate('{{baseUrl}}/api/v1/services/aigc/video-generation/video-synthesis', dash);

/**
 * ⚠ 两条都不写 audio 开关之类的额外字段：百炼对不认识的参数是严格的，
 * 多一个字段整个任务被顶掉，那时候测的就不是唱歌了。
 */
const promptALine = [
  ...base,
  `${singer}开口说话，说的是：「${lyrics}」。嘴型和表情跟着传入的声音走。`
].join('\n');
const routes = ONLY_METASO ? [] : [
  {
    key: 'A', title: LINE ? '万相照着配音对口型' : '照着歌对口型', via: 'dashscope', model: A_MODEL, provider: dash,
    url: dashUrl, headers: { 'X-DashScope-Async': 'enable' },
    body: { model: A_MODEL, input: { prompt: LINE ? promptALine : promptA, img_url: imageRef, audio_url: songRef }, parameters: { resolution: '720P', duration: SECONDS } }
  }
];
if (!WITH_B) {
  // 没有 B
} else if (B_VIA === 'dashscope') {
  routes.push({
    key: 'B', title: '模型自己唱', via: 'dashscope', model: B_MODEL, provider: dash,
    url: dashUrl, headers: { 'X-DashScope-Async': 'enable' },
    body: { model: B_MODEL, input: { prompt: promptB, img_url: imageRef }, parameters: { resolution: '720P', duration: SECONDS } }
  });
} else {
  const volc = catalog.PROVIDERS.find((p) => p.id === 'volcengine');
  routes.push({
    key: 'B', title: '模型自己唱', via: 'volcengine', model: B_MODEL, provider: volc,
    // ⚠ 走 interpolate，不直接拼 baseUrl —— 后者会无视设置里填的中转站地址
    url: providers.interpolate('{{baseUrl}}/contents/generations/tasks', volc),
    body: {
      model: B_MODEL,
      content: [
        { type: 'text', text: `${promptB} --resolution 720p --dur ${SECONDS} --ratio ${ratio}` },
        { type: 'image_url', image_url: { url: imageRef } }
      ],
      generate_audio: true
    }
  });
}

if (WITH_METASO) {
  const ms = catalog.PROVIDERS.find((p) => p.id === 'metaso');
  if (!ms) bail('目录里找不到秘塔（metaso）。');
  /**
   * 和秘塔开源节点里的「参考生视频」一模一样：图标 role: reference_image，音频放 audio_url。
   * 图和音频的地址发的时候才填（只走秘塔时要先传上去拿 mm_file://）。
   */
  const h3 = (img, aud, audioAsString = false) => ({
    model: C_MODEL,
    content: [
      { type: 'text', text: promptC },
      { type: 'image_url', image_url: { url: img }, role: 'reference_image' },
      audioAsString ? { type: 'audio_url', audio_url: aud } : { type: 'audio_url', audio_url: { url: aud } }
    ],
    duration: SECONDS,
    resolution: '768P',
    // 秘塔多要一个 ratio（官方 H3 没有），和产品里那条一样
    ratio
  });
  routes.push({
    key: 'C', title: LINE ? '秘塔 H3 照着配音对口型' : '秘塔 H3 带着歌', via: 'metaso', model: C_MODEL, provider: ms,
    url: providers.interpolate(ms.endpoints?.videoCreate || '{{baseUrl}}/video_generation', ms),
    make: (img, aud) => h3(img, aud),
    // 第一种写法被参数校验拒了才换这一种（校验失败不计费）
    makeAlt: (img, aud) => h3(img, aud, true)
  });
  const c = routes.at(-1);
  c.body = c.make(imageRef, songRef);
  c.altBody = c.makeAlt(imageRef, songRef);
}

const shorten = (body) => JSON.parse(JSON.stringify(body, (k, v) =>
  typeof v === 'string' && v.startsWith('data:') ? `${v.slice(0, 40)}…（base64，${v.length} 字符）` : v));
for (const r of routes) {
  const shown = shorten(r.body);
  fs.writeFileSync(path.join(outDir, `request-${r.key}.json`), JSON.stringify({ url: r.url, body: shown }, null, 2));
  say(`\n【${r.key} · ${r.title}】${r.provider.name} / ${r.model} → ${r.url}\n`);
  say(JSON.stringify(shown, null, 2));
}
hr();
say(LINE
  ? `第 ${shot.index} 镜 · ${singer} · ${SECONDS} 秒 · 用这一镜配好的台词（在 line.mp3，先听一下）`
  : `第 ${shot.index} 镜 · ${singer} · ${SECONDS} 秒 · 歌从第 ${FROM} 秒起（切好的在 song-cut.mp3，先听一下切得对不对）`);
say(`输出目录：${outDir}`);

if (!GO) {
  say(`\n这是预览，一分钱没花。确认没问题后加 --go，${routes.length} 条会同时发。`);
  process.exit(0);
}

// ─────────────────────────── 密钥 ───────────────────────────

async function askHidden(q) {
  process.stdout.write(q);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, terminal: true });
    rl._writeToOutput = () => {};
    rl.question('', (ans) => { rl.close(); process.stdout.write('\n'); resolve(ans.trim()); });
  });
}
async function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(q, (a) => { rl.close(); resolve(a.trim()); }));
}

// 两条都走百炼时只问一次
const keys = {};
for (const r of routes) {
  if (keys[r.via] != null) continue;
  const name = r.provider.auth?.secret;
  let k = name ? vault.getSecret(name) : '';
  if (!k) {
    const st = vault.status();
    say(st.locked
      ? `\n保险箱这里打不开 —— exe 版的保险箱只有 exe 自己解得开。`
      : `\n保险箱里没有 ${name}。`);
    k = await askHidden(`把 ${r.provider.name} 的 API Key 粘贴进来（不回显、不保存）：`);
  }
  if (!k) bail(`没有 ${r.provider.name} 的密钥，停在这里。`);
  keys[r.via] = k;
}

const yes = await ask(`\n这会**同时**调用 ${routes.length} 次视频生成（${routes.map((r) => `${r.key}：${r.model}`).join('，')}），按厂商计费。继续？输入 y：`);
if (yes.toLowerCase() !== 'y') { say('没发。'); process.exit(0); }

/**
 * 只走秘塔：图和音频传到秘塔自己的文件接口，拿回 mm_file://{file_id}。
 * 这样不需要对象存储 —— 秘塔推荐的开源节点就是这么做的。
 * 地址从目录里的 baseUrl 推（…/v2 → …/v1/files/upload），尊重设置里填的中转地址。
 */
async function metasoUpload(provider, key, file) {
  const baseUrl = providers.interpolate('{{baseUrl}}', provider).replace(/\/+$/, '');
  const url = `${baseUrl.replace(/\/v2$/, '')}/v1/files/upload`;
  const fd = new FormData();
  fd.append('purpose', 'video_generation_input');
  fd.append('file', new Blob([fs.readFileSync(file)]), path.basename(file));
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: fd, signal: AbortSignal.timeout(300000) });
  const json = await res.json().catch(() => null);
  if (!res.ok || (json?.base_resp && json.base_resp.status_code !== 0)) {
    throw new Error(`传 ${path.basename(file)} 被拒（HTTP ${res.status}）：${JSON.stringify(json).slice(0, 300)}`);
  }
  if (json?.file?.file_id != null) return `mm_file://${json.file.file_id}`;
  if (json?.file?.download_url) return json.file.download_url;
  throw new Error(`传 ${path.basename(file)} 之后没拿到 file_id：${JSON.stringify(json).slice(0, 300)}`);
}
if (ONLY_METASO) {
  const c = routes.find((r) => r.key === 'C');
  say('\n把首帧和音频传到秘塔…');
  try {
    imageRef = await metasoUpload(c.provider, keys.metaso, shot.imagePath);
    songRef = await metasoUpload(c.provider, keys.metaso, songCut);
  } catch (err) {
    bail(`上传失败，一分钱没花，停在这里：${err.message}`);
  }
  c.body = c.make(imageRef, songRef);
  c.altBody = c.makeAlt(imageRef, songRef);
  fs.writeFileSync(path.join(outDir, 'request-C.json'), JSON.stringify({ url: c.url, body: shorten(c.body) }, null, 2));
  say(`  图：${imageRef}\n  音频：${songRef}`);
}

// ─────────────────────────── 同时发、同时等 ───────────────────────────

const pick = (obj, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), obj);
const state = Object.fromEntries(routes.map((r) => [r.key, '提交中']));
const showState = () => process.stdout.write(`\r  ${routes.map((r) => `${r.key}：${state[r.key]}`).join('   ')}          `);
const save = (r, result) => fs.writeFileSync(path.join(outDir, `result-${r.key}.json`), JSON.stringify(result, null, 2));

/**
 * 每家怎么拿任务号、去哪查、怎么读状态。
 *
 * 百炼、方舟照目录里的 taskPoll；秘塔没有 taskPoll（产品里是靠探路径查的），
 * 这里用同一份 videoQueryShapes，设置里手填过「查视频任务」的话以那个为准。
 */
function pollPlan(r) {
  const cfg = r.provider.taskPoll;
  if (cfg) {
    const ok = cfg.successStates.map((x) => x.toLowerCase());
    const bad = cfg.failureStates.map((x) => x.toLowerCase());
    return {
      idOf: (json) => pick(json, cfg.idPath),
      urlsOf: (id) => [providers.interpolate(cfg.url, r.provider).replace('{taskId}', encodeURIComponent(id))],
      readable: () => true,
      stateOf: (json) => {
        const st = String(pick(json, cfg.statusPath) ?? '').toLowerCase();
        return { label: st, ok: ok.includes(st), bad: bad.includes(st) };
      }
    };
  }
  const base = providers.interpolate('{{baseUrl}}', r.provider);
  const origin = (() => { try { return new URL(base).origin; } catch { return base; } })();
  const fill = (tpl, id) => providers.interpolate(String(tpl).replace('{origin}', origin), r.provider).replace('{taskId}', encodeURIComponent(id));
  const custom = settings.get('endpointOverrides')?.[`${r.via}.videoQuery`] || r.provider.endpoints?.videoQuery;
  const OK = ['success', 'succeeded', 'finished', 'done', 'completed', 'ok'];
  const BAD = ['fail', 'failed', 'error', 'canceled', 'cancelled'];
  return {
    idOf: (json) => json?.task_id || json?.data?.task_id || json?.id || null,
    urlsOf: (id) => {
      if (custom) {
        const u = fill(custom, id);
        return [custom.includes('{taskId}') ? u : `${u}${u.includes('?') ? '&' : '?'}task_id=${encodeURIComponent(id)}`];
      }
      // 秘塔开源节点里写明的那个排第一；目录里登记的几种留着兜底
      return [...new Set(['{{baseUrl}}/query/video_generation/{taskId}', ...(r.provider.videoQueryShapes || [])].map((tpl) => fill(tpl, id)))];
    },
    readable: (json) => Boolean(readTaskState(json) || firstMediaUrl(json, { extensions: ['.mp4', '.mov'] })),
    stateOf: (json) => {
      const st = String(readTaskState(json) || '').toLowerCase();
      const hasUrl = Boolean(firstMediaUrl(json, { extensions: ['.mp4', '.mov'] }));
      return { label: st || (hasUrl ? '有视频地址了' : ''), ok: OK.includes(st) || (!st && hasUrl), bad: BAD.includes(st) };
    }
  };
}

/**
 * 一条路从提交到落盘。**永远不抛** —— 失败也是结果，写进 result 里返回，
 * 这样一条被拒不会把另一条正在等的片子一起带走。
 *
 * 自己轮询、自己带鉴权头，不走 sendAsync：后者轮询时回去找保险箱，
 * 而保险箱在这里多半打不开 —— 提交成功、轮询全 401，钱花了片子拿不回。
 */
async function runRoute(r) {
  const auth = { Authorization: `Bearer ${keys[r.via]}` };
  const result = { route: r.key, title: r.title, provider: r.via, model: r.model, seconds: SECONDS };
  const t0 = Date.now();
  const submit = async (body) => {
    try {
      const res = await providers.send({ provider: r.via, method: 'POST', url: r.url, label: `探路·唱歌 ${r.key}`, headers: { ...(r.headers || {}), ...auth }, body });
      // 海螺系常常 HTTP 200、在 base_resp 里报错 —— 那也是被拒
      const biz = res.json?.base_resp;
      return biz && biz.status_code !== 0 ? { ...res, ok: false } : res;
    } catch (err) {
      return { ok: false, status: 0, json: { error: err.message } };
    }
  };
  let sub = await submit(r.body);
  result.submit = { status: sub.status, reply: sub.json };
  /**
   * 换写法只在"参数校验不过"时做（400 / 422 / base_resp 报错）：那种拒绝不计费。
   * 5xx、超时不换 —— 那种情况下请求可能已经被收下了，再发一次就是两笔钱。
   */
  const isValidation = sub.status === 400 || sub.status === 422 || (sub.status === 200 && !sub.ok);
  if (!sub.ok && r.altBody && isValidation) {
    state[r.key] = '第一种写法被拒，换一种'; showState();
    result.firstShapeRejected = result.submit;
    sub = await submit(r.altBody);
    result.submit = { status: sub.status, reply: sub.json, shape: 'alt' };
    if (sub.ok) fs.writeFileSync(path.join(outDir, `request-${r.key}.json`), JSON.stringify({ url: r.url, body: shorten(r.altBody), note: '第一种写法被拒，这是发通的那一种' }, null, 2));
  }
  if (!sub.ok) { state[r.key] = `被拒 HTTP ${sub.status}`; result.rejected = true; save(r, result); return result; }

  const pl = pollPlan(r);
  const taskId = pl.idOf(sub.json);
  result.taskId = taskId;
  save(r, result);   // 任务号先落盘：中途断了也能去控制台找回
  if (!taskId) { state[r.key] = '提交了但没拿到任务号'; result.noTaskId = true; save(r, result); return result; }
  /**
   * 查任务的地址：百炼、方舟只有一个；秘塔没写清楚，按目录里登记的几种写法挨个试，
   * 认得出任务状态（或者已经给出视频地址）的那个就是。
   */
  const candidates = pl.urlsOf(taskId);
  let pollUrl = candidates.length === 1 ? candidates[0] : null;
  const tried = [];

  for (let i = 1; i <= 180; i += 1) {
    await new Promise((res) => setTimeout(res, Number(settings.get('pollIntervalMs')) || 5000));
    let res = null;
    for (const u of pollUrl ? [pollUrl] : candidates) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const got = await providers.send({ provider: r.via, method: 'GET', url: u, label: `探路·唱歌 ${r.key} 轮询 #${i}`, headers: auth });
        if (pollUrl || pl.readable(got.json)) { pollUrl = u; res = got; break; }
        if (i === 1) tried.push(`${u.replace(taskId, '…')} → HTTP ${got.status} ${JSON.stringify(got.json || {}).slice(0, 100)}`);
      } catch (err) {
        if (i === 1) tried.push(`${u.replace(taskId, '…')} → ${err.message.slice(0, 80)}`);
      }
    }
    if (!res) {
      if (!pollUrl && i >= 3) {
        state[r.key] = '查不到任务状态';
        result.queryUnknown = { taskId, tried };
        save(r, result);
        return result;
      }
      state[r.key] = '查询出错，重试'; showState();
      continue;
    }
    const st = pl.stateOf(res.json);
    state[r.key] = st.label || `HTTP ${res.status}`;
    showState();
    if (st.bad) { result.failed = res.json; save(r, result); return result; }
    if (!st.ok) continue;

    result.elapsedSec = Math.round((Date.now() - t0) / 1000);
    result.final = res.json;
    const url = firstMediaUrl(res.json, { extensions: ['.mp4', '.mov', '.webm'] }) || firstMediaUrl(res.json);
    if (!url) { state[r.key] = '完成但找不到视频地址'; save(r, result); return result; }
    const file = path.join(outDir, `${r.key}.mp4`);
    try {
      await studio.saveMedia({ url }, file);
      result.video = { file: path.basename(file), ...(await ffmpeg.probeStreams(file)) };
      state[r.key] = '已下载';
    } catch (err) {
      result.downloadError = err.message.slice(0, 300);
      state[r.key] = '下载失败';
    }
    save(r, result);
    return result;
  }
  state[r.key] = '等了 15 分钟还没完';
  result.timedOut = true;
  save(r, result);
  return result;
}

say('');
showState();
const results = await Promise.all(routes.map(runRoute));
say('\n');

// ─────────────────────────── 报告 ───────────────────────────

const line = (x) => {
  if (x.video) return `${x.video.seconds?.toFixed?.(1) ?? '?'} 秒，${x.video.width}x${x.video.height}，**${x.video.hasAudio ? '带音轨' : '没有音轨'}**，生成 ${x.elapsedSec} 秒`;
  if (x.rejected) return `**被厂商拒了**（HTTP ${x.submit.status}）—— 原话在 result-${x.route}.json`;
  if (x.failed) return `**任务失败** —— 原话在 result-${x.route}.json`;
  if (x.timedOut) return `等了 15 分钟没完，任务号 ${x.taskId}（去控制台找）`;
  if (x.queryUnknown) return `**提交成功了，但查不到任务状态**，任务号 ${x.taskId} —— 片子多半已经在平台上出好了，去控制台下载；试过的地址在 result-${x.route}.json`;
  if (x.noTaskId) return `提交了但回复里没有任务号 —— 原话在 result-${x.route}.json`;
  return x.downloadError ? `下载失败：${x.downloadError}` : '完成了但响应里没有视频地址（原话在 result 里）';
};
/** C 用的是哪种音频写法 —— 第一种被拒过的话要写进报告，下次产品里直接用发通的那种 */
const result_c_shape = () => {
  const c = results.find((x) => x.route === 'C');
  if (!c) return '';
  if (c.firstShapeRejected && !c.rejected) return '   （音频按第二种写法 audio_url: "<地址>" 才发通，第一种被拒的原话也在 result-C.json）';
  if (c.firstShapeRejected && c.rejected) return '   （两种音频写法都被拒了 —— 原话在 result-C.json，多半是这家不收音频，或者字段名另有写法）';
  return '';
};
const has = (k) => routes.some((r) => r.key === k);
const audioName = LINE ? 'line.mp3' : 'song-cut.mp3';
const checks = [
  ...(has('A') ? [
    `**A 的口型**：${LINE ? '嘴是不是跟着那句台词在动？快的那几个字跟上了吗？' : '长音时嘴是不是一直张着？换气的地方有没有吸气？快的那几个字跟上了吗？'}`,
    `**A 的声音**：成片里的音轨还是不是你那段${LINE ? '配音' : '歌'}（和 ${audioName} 对着听）？模型有没有自己改掉、叠上别的声音？`
  ] : []),
  ...(has('B') ? [
    '**B 唱没唱出来**：是有旋律地唱，还是把词念了一遍？',
    '**B 像不像**：它的旋律和嗓音一定不是你要模仿的那首 —— 这正是要确认的代价，听听差多远。'
  ] : []),
  ...(has('C') ? [
    `**C（秘塔 H3）拿那段${LINE ? '配音' : '歌'}做了什么** —— 这一条是 C 存在的全部理由：\n`
      + `   · 嘴是跟着它张合的 → ${LINE ? '每一句台词都能照着我们的配音对口型（音色固定 + 口型对上）' : '能做唱段'}\n`
      + `   · 嘴在动但对不上、或者音轨就是 ${audioName} 原样铺上去 → 它只把音频当背景\n`
      + '   · 音轨里是另一个声音 → 它把音频当音色/风格参考'
      + (result_c_shape() ? `\n${result_c_shape()}` : ''),
    `**C 的声音**：成片音轨里除了 ${audioName}，有没有多出它自己加的音乐、环境声？（H3 总是出声，没有开关）`
  ] : []),
  `**人有没有漂**：${routes.length > 1 ? '每一条里的' : ''}脸、衣服和首帧对得上吗？${LINE ? '' : '唱歌时表情幅度大，比说话更容易漂。'}`
];
const report = [
  `# 探路报告：${LINE ? '照着配音对口型' : '唱歌的戏'} · 第 ${shot.index} 镜 · ${singer}`,
  '',
  LINE ? `- 音频：这一镜配好的台词（${audioName}）` : `- 歌：${path.basename(songPath)}，第 ${FROM} 秒起 ${SECONDS} 秒`,
  `- 词：「${lyrics}」`,
  ...results.map((x) => `- **${x.route} ${x.title}**（${x.provider} / ${x.model}）：${line(x)}`),
  '',
  '## 看、听的时候留意这几件事',
  '',
  ...checks.map((c, i) => `${i + 1}. ${c}`),
  '',
  '## 文件',
  '',
  `- ${routes.map((r) => `\`${r.key}.mp4\``).join(' / ')} 出来的片子`,
  `- \`${audioName}\` 发出去的那段${LINE ? '配音' : '歌'}`,
  `- ${routes.map((r) => `\`request-${r.key}.json\``).join(' / ')} 发出去的请求（不含密钥）`,
  `- ${routes.map((r) => `\`result-${r.key}.json\``).join(' / ')} 厂商回的原话、任务号、耗时`,
  '',
  '把整个文件夹打包发给我（里面没有密钥），我照着结果定下一步。'
].join('\n');
fs.writeFileSync(path.join(outDir, 'report.md'), report);

hr();
say(report);
say(`\n都在这儿：${outDir}`);
process.exit(results.some((x) => x.video) ? 0 : 1);
