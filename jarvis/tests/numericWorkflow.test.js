import { expect, it, describe } from 'vitest';
import { runAgent } from '../src/agent/agent.js';
import { createVerificationTool, verifyNumbers } from '../src/agent/verifyNumbers.js';
import { numericPlan } from '../src/agent/numericIntent.js';
import { taskContract } from '../src/agent/taskContract.js';
import { createExecutionReview } from '../src/agent/executionReview.js';

const ticket = { game: '快乐8选六', issue: 2026338, cost: 10,
  draw: [2, 8, 9, 13, 16, 20, 24, 25, 28, 32, 38, 39, 48, 49, 55, 63, 67, 73, 76, 77],
  rows: [[12,21,23,57,62,75],[3,8,38,52,66,68],[8,35,45,48,63,67],[9,37,49,52,65,69],[2,40,42,54,55,78]].map(values => ({ values })),
  awards: { 0: 0, 2: 0, 4: 10 } };
const source = '快乐8第2026338期开奖号码 ' + ticket.draw.join('、');
const table = '选六中0个不中奖，中2个不中奖，中3个3元，中4个10元';
const ask = '快乐8第2026338期中多少？';
const history = [{role:'user', content:ask}, {role:'assistant', content:'快乐8第2026338期返奖10元，收入10元。'}];
const ledger = { rows: [{cost:10, income:10},{cost:10,income:0}] };
const check = (action, data) => ({name:'verify_numbers',ok:true,args:{action,data},output: JSON.stringify(verifyNumbers(action,data))});
const page = (body,host='www.cwl.gov.cn') => ({name:'fetch_url',ok:true,output:'【网页读取回执】'+JSON.stringify({url:'https://'+host+'/article'})+'\n'+body});
const say = text => ({text,toolCalls:[],stop:'end_turn'});
const call = (action,data) => ({text:'',stop:'tool_use',toolCalls:[{id:'calc',name:'verify_numbers',args:{action,data}}]});
async function run(userText, replies, overrides={}) {
  let count = 0;
  const events = [], seen = [];
  const adapter = {async stream(request) {
    seen.push(request);
    const reply = replies[count++] || say('无更多信息。');
    if (reply.text) request.onText(reply.text);
    return reply;
  }};
  const result = await runAgent({ adapter, userText, history:[], tools:[createVerificationTool()], model:'primary', context:{dynamic:''}, quiet:true,emit:e=>events.push(e), ...overrides });
  return {...result,seen,events,visible:events.filter(e=>e.type==='text').map(e=>e.delta).join('')};
}

describe('对话实际事故与边界', () => {
  it.each(['中多少','选6中4中多少','中四个3块钱，中3个也三块钱吗',ask,'这张票中了多少','两张票一共亏多少','合计金额多少','工资12000扣税后多少'])('%s', q => expect(taskContract(q).calculation).toBe(true));
  it.each(['你确定吗','你好好核对','我真的服了','怎么可能','再查查','再算一遍','确定吗？','那个文件出的'])('短追问 %s', q => {
    expect(numericPlan(q,history).inherit).toBe(true);
    expect(numericPlan(q,[...history,{role:'user',content:'今天天气好吗'},{role:'assistant',content:'晴天'}]).inherit).toBe(false);
    expect(numericPlan(q,[]).inherit).toBe(false);
  });
  it('票面比对和金额不读旧回答',()=>{
    const r=verifyNumbers('match_rows',ticket);
    expect(r.matches.map(m=>m.count)).toEqual([0,2,4,2,2]);
    expect(r.matches[2].hits).toEqual([8,48,63,67]);
    expect(r.net).toBe(0);
    expect(verifyNumbers('match_rows',{...ticket,awards:{4:10}}).income).toBe(null);
  });
  it('原文只读了开奖页时不报奖金，另有规则才允许报数',()=>{
    const r=createExecutionReview(ask);
    r.record(page(source));r.record(check('match_rows',ticket));
    expect(r.checkAnswer('没中。C注中了3元。').join()).toContain('奖金依据');
    expect(r.numeric().render()).toContain('第3注命中4个');
    expect(r.numeric().render()).not.toContain('元');
    r.record(page(table));
    expect(r.checkAnswer('C注中了10元')).toEqual([]);
    expect(r.numeric().render()).toContain('收支持平');
    expect(r.report().numericMemory).toMatchObject({counts:[0,2,4,2,2],income:10,issue:2026338});
    expect(JSON.stringify(r.report().numericMemory)).not.toContain('https');
    r.revise('第2026339期呢');
    expect(r.report().numericMemory).toBeUndefined();
    expect(r.report().calculation).toBe('not_checked');
  });
  it('只问奖金表无需编造票号，不接受按猜测填3元',()=>{
    const r=createExecutionReview('选六中4中多少');
    const award = amount => check('award',{game:'快乐8选六',counts:[4],awards:{4:amount}});
    r.record(award(3));r.record(page(table));
    expect(r.checkAnswer('3元').length).toBeGreaterThan(0);
    r.record(award(10));
    expect(r.checkAnswer('10元')).toEqual([]);
    expect(r.numeric().render()).toContain('中4个为10元');
  });
  it.each([['web_search',true,source],['fetch_url',false,page(source).output],['fetch_url',true,page(source,'cwl.gov.cn.example.org').output],['fetch_url',true,'原网页读取失败'],['fetch_url',true,page(source.replace('2026338','2026337')).output]])('无效依据 %s %s %s',(name,ok,output)=>{
    const r=createExecutionReview(ask); r.record({name,ok,output}); r.record(check('match_rows',ticket));
    expect(r.checkAnswer('核对完了').length).toBeGreaterThan(0);
    expect(r.report().numericMemory).toBeUndefined();
  });
  it('不把摘要升级为官方原文',()=>{
    const r=createExecutionReview('查官网原文');r.record({name:'web_search',ok:true,output:'https://www.cwl.gov.cn/'});
    expect(r.checkAnswer('这次我把官方原文打开核对过了').join()).toContain('回执');
  });
  it('独立分区与重复号码',()=>{
    const input={game:'双色球',issue:2026145,draw:[4,9,10,14,22,32],bonus:10,rows:[{values:[1,2,3,5,6,10],bonus:8},{values:[1,2,3,5,6,8],bonus:10}],awards:{'1+0':0,'0+1':5}};
    expect(verifyNumbers('match_rows',input).matches.map(m=>m.key)).toEqual(['1+0','0+1']);
    expect(()=>verifyNumbers('match_rows',{...input,bonus:17})).toThrow();
    expect(()=>verifyNumbers('match_rows',{...ticket,draw:[...ticket.draw.slice(0,19),2]})).toThrow();
  });
  it('真正走主循环，错误草稿从未发给用户，收到的是程序金额',async()=>{
    const r=await run('两张票投入各10元，返奖分别为10、0元，合计净亏多少？',[call('settle',ledger),say('两张票正好打平。')]);
    expect(r.text).toContain('净亏 10 元');
    expect(r.visible).not.toContain('打平');
    expect(r.review.numericMemory.rows).toEqual([[10,10],[10,0]]);
  });
  it('短质疑恢复计算和网络入口，可读原始材料才显示金额',async()=>{
    const r=await run('我真的服了',[call('match_rows',ticket),say('全没中。')],{light:true,history:[{role:'user',content:ask+' '+source+' '+table},history[1]]});
    expect(r.seen[0].tools.some(t=>t.name==='verify_numbers')).toBe(true);
    expect(r.visible).not.toContain('全没中');
    expect(r.text).toContain('收入 10 元');
  });
  it('未核验时只纠正一次，二次回答仍未核实不放出草稿',async()=>{
    const r=await run(ask,[say('我已打开官方原文，中3元'),say('没中，10元全亏')]);
    expect(r.seen.length).toBe(2);
    expect(r.visible).not.toMatch(/中3元|10元全亏/);
    expect(r.review.outcome).toBe('partial');
  });
  it('跨轮两张票的凭据不能只统计一张或重复统计',()=>{
    const earlier=[10,0].map((income,i)=>({role:'assistant',content:'彩票返奖'+income+'元',numericMemory:{action:'match_rows',issue:2026338+i,cost:10,income,net:income-10}}));
    const r=createExecutionReview('两张一共亏多少',{history:earlier});
    r.record(check('settle',{rows:[ledger.rows[0],ledger.rows[0]]}));
    expect(r.checkAnswer('打平').length).toBeGreaterThan(0);
    r.record(check('settle',ledger));expect(r.checkAnswer('净亏10元')).toEqual([]);
  });
  it('工资独立复核仅一次，不给第二个模型操作工具',async()=>{
    let calls=0;
    const lookupModel={model:'reviewer',adapter:{async stream(input){calls++; expect(input.tools).toEqual([]);return say('工资合计300元');}}};
    const r=await run('工资100元、200元合计多少',[call('money_total',{amounts:[100,200]}),say('工资合计300元')],{lookupModel});
    expect(calls).toBe(1);expect(r.text).toContain('300元');
  });
  it('闲聊不开复核',async()=>{
    const r=await run('你好',[say('你好呀')],{light:true,history});
    expect(r.seen).toHaveLength(1);expect(r.seen[0].tools).toEqual([]);
  });
});

// 覆盖不同笔数、正负/零、小数进位、重复命中位置、换行排序及两区隔离。
// 期望值由整数分和预先构造的交集生成，不复制生产求和或比对代码。
const cases = Array.from({length:100},(_,i)=>i);
it.each(cases)('收支精度与抵消 %i',i=>{
  const rows=Array.from({length:i+1},(_,j)=>({cost:(j*31+100)/100,income:(j*31+50+i)/100}));
  const r=verifyNumbers('settle',{rows});
  expect(r.cost).toBe((i+1)*(31*i+200)/200);
  expect(r.net).toBe((i+1)*(i-50)/100);
  expect(r.items.every(row=>row.net===(i-50)/100)).toBe(true);
});
it.each(cases)('集合逐行命中与蓝球隔离 %i',i=>{
  const count=i%7, draw=Array.from({length:6},(_,j)=>i+j+1);
  const values=draw.slice(0,count).concat(Array.from({length:6-count},(_,j)=>j+201));
  const r=verifyNumbers('match_rows',{draw,bonus:7,rows:[{values,bonus:7},{values:values.slice().reverse(),bonus:8}]});
  expect(r.matches.map(m=>m.key)).toEqual([count+'+1',count+'+0']);
  expect(r.income).toBe(null);
});
it.each(cases)('计算回执与不同正文、表格矛盾 %i',i=>{
  const r=createExecutionReview('发票金额合计多少');
  r.record(check('money_total',{amounts:[i,0.01]}));
  const answer=['总计','总金额为','合计：','总价是','| 合计 | '][i%5];
  expect(r.checkAnswer(answer+(i+1)+'元').length).toBeGreaterThan(0);
  expect(r.checkAnswer(answer+(i+0.01)+'元')).toEqual([]);
});

it.each([
  ['D',[]],['C',[{name:'web_search',ok:true,output:'候选来源'}]],
  ['B',[page('收入100元','www.news.cn'),page('收入100元','finance.people.com.cn')]],
  ['C',[page('收入100元','www.news.cn'),page('收入300元','finance.people.com.cn')]],
  ['A',[page('公开收入100元')]]
])('实际材料分级 %s',(grade,receipts)=>{
  const review=createExecutionReview('核对官方原文');
  for (const receipt of receipts) review.record(receipt);
  review.checkAnswer('收入100元');
  expect(review.report().evidenceGrade).toBe(grade);
});
it('不允许无关成功冒充工资金额校验，日期和差值另行核对',()=>{
  const r=createExecutionReview('工资1000元，扣税后多少');
  r.record({name:'time_calc',ok:true,output:'{"years":1}'});
  expect(r.checkAnswer('工资900元').length).toBeGreaterThan(0);
  const time=createExecutionReview('23小时后是几点');
  time.record({name:'time_calc',ok:true,output:'{"date":"2026-11-04","time":"14:50:00"}'});
  expect(time.checkAnswer('是14:51。').length).toBeGreaterThan(0);
  expect(time.checkAnswer('是14:50。')).toEqual([]);
});
it('校验回执不能直接信任同名扩展，关闭和中途中断不放出错误数字',()=>{
  const r=createExecutionReview('两张票共亏多少');
  r.record({...check('settle',ledger),output:'{"net":0,"items":[]}'});
  expect(r.checkAnswer('打平').length).toBeGreaterThan(0);
  expect(r.report().numericMemory).toBeUndefined();
});
it.each([-1, 0.001, Infinity, null, true, {}, '1元'])('拒绝不确定的收支 %s',cost=>{
  expect(()=>verifyNumbers('settle',{rows:[{cost,income:0}]})).toThrow();
});

it('用户反问的金额不充当奖金原表',()=>{
  const r=createExecutionReview('选六中4个3元吗？');
  r.record(check('award',{game:'快乐8选六',counts:[4],awards:{4:3}}));
  expect(r.checkAnswer('3元').length).toBeGreaterThan(0);
});
it('模型漏输入一笔也拦截',()=>{
  const r=createExecutionReview('发票100元、200元合计多少');
  r.record(check('money_total',{amounts:[100]}));
  expect(r.checkAnswer('合计100元').join()).toContain('原始输入');
});
it('不接受与明确票面行数不同的工具输入',()=>{
  const r=createExecutionReview(ask+'\n票面\nA: 12 21 23 57 62 75\nB: 03 08 38 52 66 68');
  r.record(check('match_rows',ticket));r.record(page(source));r.record(page(table));
  expect(r.checkAnswer('10元').join()).toContain('明细');
});
it('普通集合不带票据用语，也不展示未知价格',async()=>{
  const r=await run('比对两组数字，求交集',[call('match_rows',{draw:[1,2,3],rows:[{values:[2,3,4]}]}),say('没有交集')]);
  expect(r.visible).toContain('匹配2个（2、3）');
  expect(r.visible).not.toMatch(/返奖|注|没有交集/);
});
