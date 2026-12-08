import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, stat, unlink, writeFile, rmdir } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { languages, TranslationError, translationChunks } from './translation-input.mjs';

export const home = path.resolve(process.env.WINDOWS_TRANSLATE_HOME ||
  fileURLToPath(new URL('./runtime', import.meta.url)));
const portablePython = path.join(home, 'python', 'python.exe');
const developmentPython = path.join(home, 'venv', 'Scripts', 'python.exe');
const weights = path.join(home, 'Hy-MT2-1.8B-Q4_K_M.gguf');
const cpuExecutable = path.join(home, 'llama', 'llama-server.exe');
const vulkanExecutable = path.join(home, 'llama-vulkan', 'llama-server.exe');
const exec = promisify(execFile);
export const imageLimit = 32 * 1024 * 1024;
export const textLimit = 20000;
export const translationPeakBytes = { noRepack: 1460 * 1024 ** 2, repack: 2190 * 1024 ** 2 };

function start(command, args, pipe = false) {
  const child = spawn(command, args, {
    windowsHide: true, stdio: pipe ? ['pipe', 'pipe', 'inherit'] : ['ignore', 'ignore', 'ignore']
  });
  const worker = { child, exited: false };
  child.on('error', error => { worker.error = error; });
  worker.closed = new Promise(resolve => child.once('close', () => {
    worker.exited = true;
    resolve();
  }));
  return worker;
}

async function stop(worker) {
  if (!worker) return;
  if (!worker.exited) worker.child.kill();
  await worker.closed;
}

async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

async function requireFiles(files) {
  for (const file of files) {
    await access(file).catch(() => {
      throw new TranslationError(503, '运行环境不完整，请复制含 runtime 子目录的完整离线包。');
    });
  }
}

export async function detectVulkanGpu() {
  try {
    const { size } = await stat(weights);
    const { stdout, stderr } = await exec(vulkanExecutable, ['--list-devices'], {
      windowsHide: true, timeout: 5000
    });
    const minimumMiB = Math.ceil(size / 1024 ** 2) + 512;
    let best = null;
    for (const match of `${stdout}\n${stderr}`.matchAll(
      /^\s*(Vulkan\d+):[ \t]+(.+?) \((\d+) MiB, (\d+) MiB free\)\s*$/gm
    )) {
      const [, device, name, total, free] = match;
      if (Number(total) < minimumMiB || /llvmpipe|swiftshader|microsoft basic render/i.test(name)) continue;
      if (!best || Number(free) > best.free) best = { device, name, free: Number(free) };
    }
    return best;
  } catch {
    return null;
  }
}

export function createEngine({ gpu } = {}) {
  let translator;
  let ocr;
  let active;

  async function release() {
    await Promise.all([stop(translator), stop(ocr)]);
    translator = undefined;
    ocr = undefined;
  }

  async function run(lowMemory, outerSignal, task) {
    if (active) throw new TranslationError(429, '已有任务正在运行，请稍后重试。');
    active = new AbortController();
    const deadline = AbortSignal.timeout(10 * 60 * 1000);
    const signal = AbortSignal.any([active.signal, outerSignal, deadline]);
    try {
      signal.throwIfAborted();
      if (lowMemory) await release();
      signal.throwIfAborted();
      const result = await task(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      await release();
      if (deadline.aborted) throw new TranslationError(504, '任务超时，请缩短原文或缩小图片后重试。');
      throw error;
    } finally {
      if (lowMemory) await release();
      active = undefined;
    }
  }

  async function translate(text, target, signal, repack) {
    const language = languages.find(item => item.id === target);
    if (!language) throw new TranslationError(400, '请选择支持的目标语言。');
    if (typeof text !== 'string' || !text.trim() || text.length > textLimit || text.includes('\0')) {
      throw new TranslationError(400, `请输入 1 至 ${textLimit.toLocaleString('en-US')} 个字符的原文。`);
    }
    if (translator && translator.repack !== repack) {
      await stop(translator);
      translator = undefined;
      signal.throwIfAborted();
    }
    if (!translator || translator.exited) {
      const executable = gpu ? vulkanExecutable : cpuExecutable;
      await requireFiles([executable, weights]);
      const port = await freePort();
      signal.throwIfAborted();
      const key = randomUUID();
      translator = Object.assign(start(executable, [
        '--model', weights, '--host', '127.0.0.1', '--port', String(port), '--api-key', key,
        '--device', gpu?.device ?? 'none', '--threads', '4', '--ctx-size', '4096', '--parallel', '1',
        ...(gpu ? ['--gpu-layers', '99'] : []),
        '--load-mode', 'mmap', repack ? '--repack' : '--no-repack',
        '--no-warmup', '--jinja', '--no-webui', '--log-disable'
      ]), {
        repack,
        url: `http://127.0.0.1:${port}`,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
      });
      const gpuStartupDeadline = Date.now() + 60000;
      for (;;) {
        signal.throwIfAborted();
        if (gpu && (translator.exited || Date.now() >= gpuStartupDeadline)) {
          throw new TranslationError(502, `无法在 ${gpu.name} 上加载模型。请释放显存后重试，或关闭 GPU 加速。`);
        }
        if (translator.exited) throw new TranslationError(502, '无法启动 llama-server，请检查运行包和模型。');
        const health = await fetch(`${translator.url}/v1/models`, {
          headers: translator.headers, signal: AbortSignal.any([signal, AbortSignal.timeout(1500)])
        }).catch(() => null);
        if (health?.ok) {
          await health.body.cancel();
          break;
        }
        await health?.body?.cancel();
        await delay(200, undefined, { signal });
      }
    }
    const translated = [];
    for (const chunk of translationChunks(text.trim())) {
      const response = await fetch(`${translator.url}/v1/chat/completions`, {
        method: 'POST', headers: translator.headers, signal,
        body: JSON.stringify({
          messages: [{ role: 'user', content: `将以下文本翻译成${language.name}，只输出译文：\n\n${chunk}` }],
          temperature: 0, repeat_penalty: 1.05, max_tokens: 1536
        })
      });
      const payload = await response.json();
      const choice = payload.choices?.[0];
      const output = choice?.message?.content?.trim();
      if (!response.ok || choice?.finish_reason !== 'stop' || !output) {
        throw new TranslationError(502, '本地模型未返回完整译文，请缩短原文后重试。');
      }
      translated.push(output);
    }
    return translated.join('\n');
  }

  async function recognize(image, signal) {
    if (!image.length || image.length > imageLimit) {
      throw new TranslationError(400, '请选择不超过 32 MiB 的 PNG 或 JPEG 图片。');
    }
    if (!ocr || ocr.exited) {
      const python = await access(portablePython).then(() => portablePython, () => developmentPython);
      await requireFiles([python]);
      signal.throwIfAborted();
      ocr = start(python, ['-B', '-X', 'utf8', '-u', fileURLToPath(new URL('./ocr.py', import.meta.url)), home], true);
      ocr.child.stdin.on('error', () => {});
      ocr.lines = createInterface({ input: ocr.child.stdout })[Symbol.asyncIterator]();
    }
    const directory = await mkdtemp(path.join(os.tmpdir(), 'windows-translate-'));
    const file = path.join(directory, 'image');
    try {
      await writeFile(file, image, { signal });
      signal.throwIfAborted();
      const worker = ocr;
      const cancel = () => worker.child.kill();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        worker.child.stdin.write(`${JSON.stringify(file)}\n`);
        const line = await worker.lines.next();
        signal.throwIfAborted();
        if (line.done) throw new TranslationError(502, 'OCR 进程已退出，请检查安装。');
        const result = JSON.parse(line.value);
        if (result.error) throw new TranslationError(result.status || 502, result.error);
        return result.text;
      } finally {
        signal.removeEventListener('abort', cancel);
        if (signal.aborted) await worker.closed;
      }
    } finally {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      await rmdir(directory);
    }
  }

  return {
    translate: (text, target, lowMemory, signal, repack = false) =>
      run(lowMemory, signal, task => translate(text, target, task, repack)),
    recognize: (image, lowMemory, signal) => run(lowMemory, signal, task => recognize(image, task)),
    async unload() {
      if (active) throw new TranslationError(429, '请等待当前任务结束或先取消任务。');
      return run(true, new AbortController().signal, () => {});
    },
    async close() {
      active?.abort();
      await Promise.all([stop(translator), stop(ocr)]);
    }
  };
}
