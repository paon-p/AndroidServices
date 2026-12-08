import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const timeout = 180 * 1000;
const requiredMemory = 2 * 1024 ** 3;
const maxLength = 1000;
const endOfText = ' [end of text]';
const languages = new Map([
  ['en', '英语'], ['zh', '简体中文'], ['zh-Hant', '繁体中文'],
  ['ja', '日语'], ['ko', '韩语'], ['fr', '法语'], ['de', '德语'],
  ['es', '西班牙语'], ['ru', '俄语'], ['pt', '葡萄牙语'], ['it', '意大利语'],
  ['vi', '越南语'], ['th', '泰语'], ['ar', '阿拉伯语']
]);

export const translationOptions = {
  maxLength,
  languages: Array.from(languages, ([id, name]) => ({ id, name }))
};

export class TranslationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function executeUntilClosed(command, args, options) {
  const result = exec(command, args, options);
  const closed = new Promise(resolve => result.child.once('close', resolve));
  return result.finally(() => closed);
}

export function createTranslator(root, ensureMemory, { execute = executeUntilClosed } = {}) {
  const weights = path.join(root, 'data/models/hy-mt2/Hy-MT2-1.8B-Q4_K_M.gguf');
  const missing = () => new TranslationError(503, '请联系管理员安装本地翻译模型。');
  let busy = false;

  async function translate(input, signal) {
    const text = typeof input?.text === 'string' ? input.text.trim() : '';
    if (!text || text.length > maxLength || text.includes('\0')) {
      throw new TranslationError(400, '请输入 1 至 1,000 个字符的原文。');
    }
    const language = languages.get(input.target);
    if (!language) throw new TranslationError(400, '请选择支持的目标语言。');
    signal.throwIfAborted();
    if (busy) throw new TranslationError(429, '已有一项翻译正在运行，请稍后重试。');

    busy = true;
    try {
      await access(weights, constants.R_OK).catch(() => { throw missing(); });
      if (!await ensureMemory(requiredMemory)) {
        throw new TranslationError(503, '可用内存不足，暂时无法翻译。请在其他任务结束后重试。');
      }
      signal.throwIfAborted();
      const deadline = AbortSignal.timeout(timeout);
      const cancellation = AbortSignal.any([signal, deadline]);
      let stdout;
      try {
        ({ stdout } = await execute('nice', [
          '-n', '10', 'llama-completion', '--model', weights, '--device', 'none',
          '--threads', '4', '--ctx-size', '4096', '--predict', '1536', '--no-warmup',
          '--jinja', '--conversation', '--single-turn', '--no-display-prompt',
          '--simple-io', '--color', 'off', '--no-escape', '--no-context-shift', '--log-verbosity', '0',
          '--temp', '0', '--repeat-penalty', '1.05', '--prompt', `将以下文本翻译成${language}，只输出译文：\n\n${text}`
        ], { signal: cancellation, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 }));
        cancellation.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        if (deadline.aborted) throw new TranslationError(504, '翻译超时，请缩短原文后重试。');
        if (error.code === 'ENOENT' || error.code === 126 || error.code === 127) throw missing();
        console.error('Translation model failed:', error.signal || error.code || error.name);
        throw new TranslationError(502, '本地翻译失败，请稍后重试。');
      }
      const output = stdout.trimEnd();
      const translated = output.endsWith(endOfText) ? output.slice(0, -endOfText.length).trim() : '';
      if (!translated || translated.includes('\0')) {
        throw new TranslationError(502, '翻译未返回完整译文，请缩短原文后重试。');
      }
      return translated;
    } finally {
      busy = false;
    }
  }

  return { translate, isBusy: () => busy };
}
