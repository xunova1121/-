// 仅核对明确列名的简单明细表。读回保存后的原始数值，不从模型摘要或 CSV 的显示格式取数。
const amount = /^(?:发票|报销|含税|实付|合计)?金额$/;
const cost = /^(?:投入|支出|成本|花费|支出金额)$/;
const income = /^(?:返奖|收入|回款|收入金额|奖金)$/;
const net = /^(?:净额|盈亏|净盈亏|净收入|损益|净收益)$/;
const total = /^(?:总合计|合计|总计|总金额|共计)(?:金额)?$/;
const label = (value) => String(value ?? '').replace(/\s|[（(]元[）)]|[：:]$/g, '');
function number(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const raw = String(value ?? '')
    .trim()
    .replace(/^[￥¥]/, '')
    .replace(/元$/, '');
  return /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(raw) ? Number(raw.replaceAll(',', '')) : null;
}
function table(rows) {
  for (const [i, row] of rows.entries()) {
    const headers = row.map(label);
    const fields = headers.some((h) => cost.test(h)) && headers.some((h) => income.test(h)) ? [cost, income, net] : [amount];
    const indices = fields.map((field) => headers.findIndex((h) => field.test(h)));
    if (indices.includes(-1)) continue;
    if (fields.some((field) => headers.filter((h) => field.test(h)).length > 1)) return null;
    const items = [];
    let totals;
    for (const cells of rows.slice(i + 1)) {
      const values = indices.map((n) => number(cells[n]));
      if (cells.some((v) => total.test(label(v)))) {
        if (totals || values.includes(null)) return null;
        totals = values;
      } else if (indices.some((n) => label(cells[n]) !== '')) {
        if (totals || values.includes(null) || items.length >= 200) return null;
        items.push(values);
      }
    }
    return totals && items.length ? { items, totals } : null;
  }
  return null;
}
export async function workbookProof(blob) {
  const XLSX = await import('xlsx');
  const book = XLSX.read(await blob.arrayBuffer(), { type: 'array', sheetRows: 1001, sheetStubs: true });
  if (book.SheetNames.length !== 1) return null;
  const sheet = book.Sheets[book.SheetNames[0]];
  if (!sheet['!ref'] || sheet['!fullref'] || XLSX.utils.decode_range(sheet['!ref']).e.c > 100) return null;
  return table(XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null, blankrows: false }));
}

export function matchesWorkbook(proof, action, result, amounts) {
  if (!proof?.items?.length) return false;
  if (action === 'money_total') {
    const sorted = (values) => [...values].sort((a, b) => a - b);
    return proof.totals.length === 1 && proof.totals[0] === result.total && JSON.stringify(sorted(proof.items.flat())) === JSON.stringify(sorted(amounts));
  }
  const row = ({ cost, income, net }) => [cost, income, net];
  return JSON.stringify(proof.totals) === JSON.stringify(row(result)) && JSON.stringify(proof.items) === JSON.stringify(result.items.map(row));
}
