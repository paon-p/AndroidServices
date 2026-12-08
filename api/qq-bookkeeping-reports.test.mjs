import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBookkeepingReportReader, dueBookkeepingReports } from './qq-bookkeeping-reports.mjs';

test('reports become due at 09:00 Beijing time and cover complete calendar periods', () => {
  assert.deepEqual(dueBookkeepingReports(Date.parse('2027-02-01T08:59:59+08:00')), []);
  const reports = dueBookkeepingReports(Date.parse('2027-02-01T09:00:00+08:00'));
  assert.deepEqual(reports.map(({ key, start, end }) => [key, new Date(start).toISOString(), new Date(end).toISOString()]), [
    ['日报-2027-02-01', '2027-01-30T16:00:00.000Z', '2027-01-31T16:00:00.000Z'],
    ['周报-2027-02-01', '2027-01-24T16:00:00.000Z', '2027-01-31T16:00:00.000Z'],
    ['月报-2027-02-01', '2026-12-31T16:00:00.000Z', '2027-01-31T16:00:00.000Z']
  ]);
  assert.deepEqual(dueBookkeepingReports(Date.parse('2027-02-02T01:00:00Z')).map(report => report.title), ['日报']);
});

test('reports read inclusive ledger seconds and summarize income and expenses by currency', async () => {
  const transactions = [
    { type: 2, sourceAmount: 100000001, sourceAccount: { currency: 'CNY' } },
    { type: 3, sourceAmount: 134556, sourceAccount: { currency: 'CNY' } },
    { type: 3, sourceAmount: -100, sourceAccount: { currency: 'CNY' } },
    { type: 3, sourceAmount: 123456, sourceAccount: { currency: 'USD' } },
    { type: 4, sourceAmount: 5000 },
    { type: 1, sourceAmount: 6000 }
  ];
  const report = dueBookkeepingReports(Date.parse('2027-02-01T01:00:00Z'))[0];
  const read = createBookkeepingReportReader('test-token', async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.pathname, '/api/v1/transactions/list/all.json');
    assert.equal(endpoint.searchParams.get('start_time'), String(report.start / 1000));
    assert.equal(endpoint.searchParams.get('end_time'), String(report.end / 1000 - 1));
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    return Response.json({ success: true, result: transactions });
  });
  const signal = new AbortController().signal;
  assert.equal(await read(report, signal), [
    '记账日报｜2027-01-31',
    'CNY · 3 笔',
    '收入 1,000,000.01｜支出 1,344.56｜净额 998,655.45',
    'USD · 1 笔',
    '收入 0.00｜支出 1,234.56｜净额 -1,234.56'
  ].join('\n'));
  transactions.length = 0;
  assert.equal(await read(report, signal), '记账日报｜2027-01-31\n这段时间没有收支记录。');
});
