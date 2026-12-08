import { bookkeepingOffset, createBookkeepingClient } from './bookkeeping.mjs';

const day = 86400000;
const offset = bookkeepingOffset * 60000;
const dateLabel = time => new Date(time + offset).toISOString().slice(0, 10);
const amountInteger = new Intl.NumberFormat('en-US', { useGrouping: true });
const amount = cents => {
  const absolute = cents < 0n ? -cents : cents;
  const integer = amountInteger.format(absolute / 100n);
  return `${cents < 0n ? '-' : ''}${integer}.${String(absolute % 100n).padStart(2, '0')}`;
};

export function dueBookkeepingReports(now) {
  const local = new Date(now + offset);
  if (local.getUTCHours() < 9) return [];
  const date = local.getUTCDate();
  const month = local.getUTCMonth();
  const year = local.getUTCFullYear();
  const end = Date.UTC(year, month, date) - offset;
  const periods = [{ title: '日报', start: end - day }];
  if (local.getUTCDay() === 1) periods.push({ title: '周报', start: end - 7 * day });
  if (date === 1) periods.push({ title: '月报', start: Date.UTC(year, month - 1, 1) - offset });
  return periods.map(({ title, start }) => ({ title, start, end, key: `${title}-${dateLabel(end)}` }));
}

export function createBookkeepingReportReader(token, request) {
  const call = createBookkeepingClient(token, request);
  return async ({ title, start, end }, signal) => {
    const transactions = await call(`transactions/list/all.json?start_time=${start / 1000}` +
      `&end_time=${end / 1000 - 1}&trim_category=true&trim_tag=true`, signal);
    if (!Array.isArray(transactions)) throw new TypeError('Invalid bookkeeping report response');
    const totals = new Map();
    for (const transaction of transactions) {
      if (transaction.type !== 2 && transaction.type !== 3) continue;
      const currency = transaction.sourceAccount?.currency;
      if (!/^[A-Z]{3}$/.test(currency ?? '') || !Number.isSafeInteger(transaction.sourceAmount)) {
        throw new TypeError('Invalid bookkeeping report amount or currency');
      }
      const total = totals.get(currency) ?? { income: 0n, expense: 0n, count: 0 };
      if (transaction.type === 2) total.income += BigInt(transaction.sourceAmount);
      else total.expense += BigInt(transaction.sourceAmount);
      total.count++;
      totals.set(currency, total);
    }
    const first = dateLabel(start);
    const last = dateLabel(end - day);
    const lines = [`记账${title}｜${first === last ? first : `${first} 至 ${last}`}`];
    if (!totals.size) lines.push('这段时间没有收支记录。');
    for (const [currency, { income, expense, count }] of [...totals].sort(([left], [right]) => left.localeCompare(right))) {
      lines.push(`${currency} · ${count} 笔`, `收入 ${amount(income)}｜支出 ${amount(expense)}｜净额 ${amount(income - expense)}`);
    }
    return lines.join('\n');
  };
}
