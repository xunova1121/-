// 限定可独立复算的口径。带折扣、费率等情况不能把所有金额直接相加。
export function sourceAmounts(text) {
  if (!/合计|总计|共计|加起来|总金额/.test(text) || /分别|扣|税|优惠|折|运费|费率|减|不含|除外|一共是|合计\s*\d/.test(text)) return [];
  return [...text.matchAll(/([+-]?\d+(?:\.\d+)?)\s*元/g)].map((m) => Number(m[1]));
}

export function explicitRows(text) {
  const m = text.match(
    /(?:投入|支出|成本|花费)\s*各\s*(\d+(?:\.\d+)?)元[，,\s]*(?:返奖|收入|回款)(?:分别)?(?:为|是|[:：])?\s*((?:\d+(?:\.\d+)?元?\s*[、,，]\s*)+\d+(?:\.\d+)?)元/
  );
  return m ? m[2].split(/[、,，]/).map((v) => [Number(m[1]), parseFloat(v)]) : [];
}

export function slot(text) {
  const n = String(text).match(/第([一二三四五六七八九]|[1-9]\d?)(?:张|笔|项|份)/)?.[1];
  return n ? Number(n) || '零一二三四五六七八九'.indexOf(n) : 0;
}

// 对无编号的旧回执只能核对金额多重集。新调用按对象编号核对，不依赖并发完成顺序。
export function checkTotals(records, answer) {
  const claims = [
    ...answer.matchAll(
      /(?:第([一二三四五六七八九]|[1-9]\d?)(?:张|笔|项|份)[^，。\n]{0,18}?)?(?:合计|总计|共计|小计|总额|总金额)(?:金额|为|是|共|约|等于|[:：=\s])*([+-]?\d+(?:\.\d+)?)/g
    )
  ];
  if (
    records.every((r) => r.index) &&
    (claims.some((m) => !m[1]) ||
      new Set(claims.map((m) => slot(m[0]))).size !== records.length ||
      claims.some((m) => !records.some((r) => r.index === slot(m[0]))))
  )
    return false;
  const expected = records.map((r) => r.result.total);
  if (claims.some((m) => m[1] && records.some((r) => r.index === slot(m[0]) && r.result.total !== Number(m[2])))) return false;
  return (
    claims.length === records.length &&
    claims
      .map((m) => Number(m[2]))
      .sort()
      .join() === expected.sort().join()
  );
}

export function unsupportedClaim(pages, sentence) {
  const body = sentence.replace(/https?:\/\/\S+/g, '').replace(/[\s,，]/g, '');
  const claims = [...body.matchAll(/(\d+(?:\.\d+)?)(亿元|万元|元|%|万人|人|公里|吨|千克|公斤|平方米)/g)];
  const terms = body.match(/最低工资|平均工资|居民收入|人口|销售额|营业收入|净利润|失业率|增长率|票价|房价|利率|补贴|[\d]{4}年/g) || [];
  const region = body
    .split(/核实|核对|显示|查到|根据|确认|原文|依据/)
    .at(-1)
    .match(/^([\u4e00-\u9fff]{2,5}?)(?=市?最低工资)/)?.[1];
  if (region && !/官方|核实|原文/.test(region)) terms.push(region);
  return claims.some(
    ([token]) =>
      !pages.some((p) => {
        const text = p.body.replace(/\s|(?<=\d)[,，](?=\d{3}(?:\D|$))/g, '');
        const at = text.indexOf(token);
        return at >= 0 && !/[\d.]/.test(text.charAt(at - 1)) && terms.every((word) => text.slice(Math.max(0, at - 200), at + 160).includes(word));
      })
  );
}
