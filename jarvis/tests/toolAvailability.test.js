import { it, expect } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

// 2026-12-01 用户：足球赛程的工具没了？所有工具状态都查一下。
// 1.0.502 起工具按需加载，只靠几个关键词判断：“明天欧冠几点开始”“国足今晚踢谁”“茅台现在多少钱”“我的持仓赚了多少”
// “周末冷不冷”“我设了哪些提醒”“这个网址讲了什么”等常见问法都拿不到对应工具。这里按真实对话入口逐类核对。
// （联网搜索、深度调研、操作手机要配置搜索服务或连手机才注册；画架构图的严格流水线按设计只在专门请求时给，不在此列）
const CASES = [
  ['明天上海下雨吗', 'get_weather'], ['这周末北京冷不冷', 'get_weather'],
  ['茅台现在多少钱', 'get_market_quote'], ['今天大盘怎么样', 'get_market_quote'], ['金价涨了没', 'get_market_quote'], ['300339最近走势', 'get_stock_kline'],
  ['我的持仓赚了多少', 'holding_profit'], ['我买了1000股茅台记一下', 'record_holding'],
  ['今天主线板块是什么', 'get_hot_sectors'], ['这几只哪些站上20日线 300339 600519', 'run_market_script'],
  ['今天有什么新闻', 'get_today_news'], ['最近科技圈发生了什么', 'get_today_news'],
  ['明天欧冠几点开始', 'get_sports_scores'], ['国足今晚踢谁', 'get_sports_scores'], ['今晚NBA湖人对谁', 'get_sports_scores'], ['中超今天几场', 'get_sports_scores'], ['足彩今天哪几场', 'get_sports_scores'], ['利物浦最近一场比分', 'get_sports_scores'],
  ['距离春节还有几天', 'time_calc'], ['月供怎么算 贷款100万30年', 'verify_numbers'],
  ['明早8点提醒我开会', 'schedule_task'], ['我设了哪些提醒', 'list_schedules'], ['把开会提醒取消', 'cancel_schedule'],
  ['这个网址讲了什么 https://example.com', 'fetch_url'],
  ['查一下华为的股东', 'lookup_company'], ['最近有什么电子秤的招标', 'search_tenders'],
  ['写一份工作总结做成Word', 'write_professional_document'], ['把上面的内容整理成Word文档', 'create_document'], ['做一个季度汇报PPT', 'create_document'], ['做一个考勤表Excel', 'create_document'],
  ['画个流程图', 'create_flowchart'], ['把这些数据画成柱状图', 'create_chart'],
  ['做一张中秋海报', 'make_poster'], ['帮我生成一张猫的图片', 'generate_image'], ['唱首歌', 'sing_song'],
  ['工作区里有哪些文件', 'list_files'], ['找一下合同文件', 'find_files'],
  ['我之前跟你说过我住哪', 'search_conversations'], ['昨天我们聊了什么', 'search_conversations'], ['在知识库里查一下报销流程', 'kb_search'],
  ['写个Python脚本统计字数并运行', 'run_python'], ['帮我写一份请示', 'check_gongwen']
];

it('每类常用工具在常见问法下都交得到模型手上（或由程序直接调用）', async () => {
  globalThis.indexedDB = new IDBFactory();
  const agent = await import('../src/agent/agent.js');
  const { createTools } = await import('../src/agent/tools.js');
  const tools = createTools({ fetchImpl: async () => new Response('', { status: 502 }) });
  const missing = [];
  for (const [question, want] of CASES) {
    let offered = null;
    const ran = [];
    const adapter = {
      async stream(o) {
        offered ??= o.tools.map((t) => t.name);
        o.onText('好');
        return { text: '好', toolCalls: [], stop: 'end_turn' };
      }
    };
    await agent.runAgent({ adapter, model: 'm', history: [], userText: question, tools, emit: (e) => e.type === 'tool_start' && ran.push(e.name), quiet: true }).catch(() => {});
    if (!(offered || []).includes(want) && !ran.includes(want)) missing.push(`${question} → ${want}`);
  }
  expect(missing).toEqual([]);
}, 600_000);
