import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const games = new Map([['大乐透', 'dlt'], ['双色球', 'ssq']]);
const actions = { 更新: 'update', 分析: 'analyze', 预测: 'predict' };
export const lotteryCommandPattern = /^彩票\s*(更新|分析|预测)\s*(.*)$/u;
export const lotteryHelp = '彩票更新｜彩票分析 [大乐透或双色球]｜彩票预测 [大乐透或双色球]';

export function createQqLottery(root) {
  const script = path.join(root, 'lottery', 'service.py');
  const database = path.join(root, 'data', 'lottery', 'lottery.sqlite3');
  let updating = false;
  async function runAction(action, signal, game) {
    const args = ['-X', 'utf8', '-B', script, action, '--db', database];
    if (game) args.push('--game', game);
    const refresh = action === 'update' || action === 'auto';
    if (refresh) updating = true;
    try {
      const { stdout } = await run('python', args, {
        signal, timeout: refresh ? 115_000 : 10_000, maxBuffer: 64 * 1024
      });
      return stdout.trim();
    } finally {
      if (refresh) updating = false;
    }
  }

  async function lottery([, command, argument], signal) {
    const action = actions[command];
    const update = action === 'update';
    const game = games.get(argument);
    if (argument && (update || !game)) return lotteryHelp;
    if (update && updating) return '彩票开奖数据正在更新，请稍后查看。';

    try {
      const result = await runAction(action, signal, game);
      return update ? `彩票开奖数据更新完成。\n${result}` : result;
    } catch (error) {
      signal.throwIfAborted();
      console.warn('QQ lottery failed:', action, error.killed ? 'timeout' : error.code || error.name);
      if (update) return error.killed ? '彩票开奖数据更新超时，请稍后重试。'
        : '彩票开奖数据更新失败，请稍后重试。';
      return '彩票开奖数据读取失败，请发送「彩票更新」后重试。';
    }
  }

  async function readDrawReports(signal) {
    if (updating) return [];
    return JSON.parse(await runAction('auto', signal));
  }

  return { lottery, readDrawReports };
}
