import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BookkeepingError, createBookkeepingClient, readBookkeepingConfig } from '../api/bookkeeping.mjs';
import { refundCategoryName } from '../api/qq-bookkeeping.mjs';

const root = process.env.SERVICES_ROOT;
const app = path.join(root, 'data/bookkeeping/ezbookkeeping-2.2.0');
const file = path.join(root, 'config/bookkeeping.json');
const pendingToken = path.join(root, 'config/bookkeeping-token.pending');
const accountName = 'QQ 记账';
const color = '5474A8';
const categoryRoute = 'transaction/categories/add.json';
const refundCategory = { [refundCategoryName]: '3010' };
const defaultCategories = {
  1: {
    工资奖金: '2000',
    经营收入: '201',
    利息理财: '2101',
    礼金红包: '710',
    ...refundCategory
  },
  2: {
    餐饮食品: '1',
    交通出行: '310',
    日用购物: '5102',
    住房缴费: '200',
    医疗健康: '800',
    学习教育: '640',
    阅读与数字内容: '610',
    休闲娱乐: '560'
  }
};

function issueToken() {
  try {
    return readFileSync(pendingToken, 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const token = execFileSync(path.join(app, 'ezbookkeeping'), [
    '--conf-path', path.join(root, 'config/ezbookkeeping.ini'), '--no-boot-log',
    'userdata', 'user-session-new', '-n', 'bookkeeper', '-t', 'api', '-e', '0'
  ], { cwd: app, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).match(/^\[NewToken\]\s+(\S+)\s*$/m)?.[1];
  if (!token) throw new Error('Bookkeeping API token generation failed.');
  writeFileSync(pendingToken, token + '\n', { mode: 0o600 });
  return token;
}

async function setup() {
  const config = readBookkeepingConfig(root);
  const token = config?.token ?? issueToken();
  const call = createBookkeepingClient(token);
  const signal = AbortSignal.timeout(45000);
  const accounts = await call('accounts/list.json', signal);
  const categories = await call('transaction/categories/list.json', signal);
  const addRefundCategory = process.argv.includes('--add-refund-category');
  if (config && !addRefundCategory && !process.argv.includes('--add-default-categories')) return;

  async function ensureCategories(type, fallbackName, fallbackIcon, savedId, defaults = defaultCategories[type]) {
    const base = { type, color };
    const groups = categories[type] ?? [];
    const parent = savedId ? groups.find(group => !group.hidden &&
      group.subCategories?.some(item => item.id === savedId && !item.hidden)) :
      groups.find(group => group.name === accountName && !group.hidden)
        ?? await call(categoryRoute, signal, { ...base, name: accountName, icon: '5030', parentId: '0' });
    if (!parent) throw new BookkeepingError(`账本分类「${fallbackName}」不可用。`);
    const fallback = parent.subCategories?.find(item => !item.hidden && (savedId ? item.id === savedId : item.name === fallbackName))
      ?? await call(categoryRoute, signal, { ...base, name: fallbackName, icon: fallbackIcon, parentId: parent.id });
    const names = new Set(groups.flatMap(group => (group.subCategories ?? []).map(item => item.name)));
    const hasVisibleRefund = groups.some(group => !group.hidden &&
      group.subCategories?.some(item => !item.hidden && item.name === refundCategoryName));
    for (const [name, icon] of Object.entries(defaults)) {
      if (name === refundCategoryName ? !hasVisibleRefund : !names.has(name)) {
        await call(categoryRoute, signal, { ...base, name, icon, parentId: parent.id });
      }
    }
    return fallback;
  }

  if (config && addRefundCategory) {
    await ensureCategories(1, 'QQ 收入', '3010', config.incomeCategoryId, refundCategory);
    return;
  }
  const income = await ensureCategories(1, 'QQ 收入', '3010', config?.incomeCategoryId);
  const expense = await ensureCategories(2, 'QQ 支出', '920', config?.expenseCategoryId);
  if (config) return;
  const account = accounts.find(item => item.name === accountName && item.currency === 'CNY' && !item.hidden && !item.subAccounts?.length)
    ?? await call('accounts/add.json', signal, {
      name: accountName, category: 1, type: 1, icon: '1', color, currency: 'CNY'
    });
  writeFileSync(`${file}.tmp`, JSON.stringify({
    token, accountId: account.id, incomeCategoryId: income.id, expenseCategoryId: expense.id
  }) + '\n', { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  rmSync(pendingToken, { force: true });
}

try {
  await setup();
  console.log('QQ bookkeeping configured.');
} catch (error) {
  console.error(`Bookkeeping setup failed. ${error instanceof BookkeepingError ? error.message : (error.code || error.name)}`);
  process.exitCode = 1;
}
