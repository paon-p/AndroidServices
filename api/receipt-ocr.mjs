import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { BookkeepingError } from './bookkeeping.mjs';

const exec = promisify(execFile);
const timeout = 60_000;
const requiredMemory = 512 * 1024 ** 2;
const maxTextLength = 1800;

export const maxOcrImageBytes = 5 * 1024 ** 2;

export class OcrError extends BookkeepingError {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createReceiptOcr(root, ensureMemory) {
  const launcher = path.join(root, 'device/receipt-ocr.sh');
  let busy = false;
  return async function transcribe(image, signal) {
    signal.throwIfAborted();
    if (busy) throw new OcrError(429, '已有图片正在识字，请稍后重试。');
    busy = true;
    try {
      return await recognize(image, signal);
    } finally {
      busy = false;
    }
  };

  async function recognize(image, signal) {
    const enoughMemory = await ensureMemory(requiredMemory, 'ai');
    signal.throwIfAborted();
    if (!enoughMemory) {
      throw new OcrError(503, '手机可用内存不足，请在其他任务结束后重试识字。');
    }
    const deadline = AbortSignal.timeout(timeout);
    const cancellation = AbortSignal.any([signal, deadline]);
    const execution = exec('bash', [launcher, 'run'], {
      signal: cancellation, killSignal: 'SIGKILL', maxBuffer: 32 * 1024,
      env: { ...process.env, PPOCR_DISABLE_CTC_VOCAB_SPLIT: '1' }
    });
    const closed = new Promise(resolve => execution.child.once('close', resolve));
    execution.child.stdin?.on('error', () => {});
    execution.child.stdin?.end(image);
    let stdout;
    try {
      ({ stdout } = await execution.finally(() => closed));
      cancellation.throwIfAborted();
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted) throw new OcrError(504, '图片识字超时，请裁剪到需要识别的区域后重试。');
      if (error.code === 'ENOENT' || error.code === 127) {
        throw new OcrError(503, '手机上的 OCR 尚未安装，请联系管理员。');
      }
      if (error.code === 2) throw new OcrError(400, '图片无法解码或像素过大，请裁剪后重试。');
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        throw new OcrError(400, '图片文字太多，请裁剪到需要识别的区域后重试。');
      }
      console.warn('Image OCR failed:', error.code || error.signal || error.name);
      throw new OcrError(502, '手机未能完成识字，请稍后重试。');
    }
    const text = stdout.trim();
    if (text.length > maxTextLength) {
      throw new OcrError(400, '图片文字太多，请裁剪到需要识别的区域后重试。');
    }
    if (!/[\p{L}\p{N}]/u.test(text)) throw new OcrError(422, '图片里没有读到文字，请使用清晰的图片。');
    return text;
  }
}
