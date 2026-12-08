import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import { TranslationError } from './translation.mjs';

const timeout = 30 * 60 * 1000;
const requiredMemory = 6 * 1024 ** 3;
const dimensionStep = 64;
const defaultModel = 'lightning';
const referenceLimit = 2 * 1024 ** 2;
const maxQueued = 8;
export const imageRequestLimit = 4 * 1024 + 4 * Math.ceil(referenceLimit / 3);
const modelDirectory = root => path.join(root, 'data/models');
const runtime = 'sdxl-lightning/sd-cli';
const imageModels = new Map([
  ['lightning', {
    name: '通用 · SDXL-Lightning',
    width: 1024, height: 1024, minSide: 512, maxSide: 1280, maxPixels: 1024 ** 2,
    files: {
      '-m': 'sdxl-lightning/sdxl_lightning_4step.q4_0.gguf',
      '--taesd': 'sdxl-lightning/taesdxl.safetensors'
    },
    args: ['--steps', '4', '--cfg-scale', '1', '--sampling-method', 'euler',
      '--scheduler', 'sgm_uniform', '--conv-direct', 'auto,vae=on']
  }],
  ['comic', {
    name: '漫画 · Comic Diffusion V2',
    width: 512, height: 512, minSide: 384, maxSide: 768, maxPixels: 512 * 640,
    files: { '-m': 'comic-diffusion/comic-diffusion-V2.safetensors' },
    args: ['--steps', '16', '--cfg-scale', '6', '--sampling-method', 'dpm++2m',
      '--scheduler', 'karras', '--conv-direct', 'auto,vae=on']
  }],
  ['anime', {
    name: '二次元 · Anima Turbo v1.1',
    width: 512, height: 640, minSide: 512, maxSide: 768, maxPixels: 512 * 768,
    files: {
      '--diffusion-model': 'anima-turbo/anima-turbo-v1.1-Q4_0.gguf',
      '--llm': 'anima-turbo/Qwen3-0.6B-Base.Q8_0.gguf',
      '--vae': 'anima-turbo/qwen_image_vae.safetensors'
    },
    args: ['--steps', '8', '--cfg-scale', '1', '--sampling-method', 'euler',
      '--scheduler', 'sgm_uniform', '--flow-shift', '3', '--vae-tiling']
  }],
  ['turbo', {
    name: '图生图 · SD-Turbo',
    width: 512, height: 512, minSide: 384, maxSide: 512, maxPixels: 512 ** 2,
    reference: { defaultStrength: 0.5, minStrength: 0.25, maxStrength: 0.95, maxBytes: referenceLimit },
    files: { '-m': 'sd-turbo/sd_turbo_q4_0.gguf' },
    args: ['--steps', '4', '--cfg-scale', '1', '--sampling-method', 'euler',
      '--scheduler', 'sgm_uniform', '--prediction', 'eps', '--conv-direct', 'auto,vae=on']
  }]
]);
const pngDataUrl = 'data:image/png;base64,';
const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
const pngIhdr = Buffer.from('0000000d49484452', 'hex');
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');
const han = /\p{Script=Han}/u;

export class ImageError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function modelInstalled(directory, model) {
  return Promise.all([
    access(path.join(directory, runtime), constants.X_OK),
    ...Object.values(model.files).map(file => access(path.join(directory, file), constants.R_OK))
  ]).then(() => true, () => false);
}

export async function imageOptions(root) {
  const models = await Promise.all(Array.from(imageModels, async ([id, model]) => {
    if (!await modelInstalled(modelDirectory(root), model)) return null;
    const { name, width, height, minSide, maxSide, maxPixels, reference } = model;
    return { id, name, width, height, minSide, maxSide, maxPixels, reference };
  }));
  return { dimensionStep, models: models.filter(Boolean) };
}

export async function imageReady(root) {
  return (await imageOptions(root)).models.length > 0;
}

function hasPngDimensions(image, width, height) {
  return image.length >= 45 && image.subarray(0, 8).equals(pngHeader) &&
    image.subarray(8, 16).equals(pngIhdr) &&
    image.readUInt32BE(16) === width && image.readUInt32BE(20) === height &&
    image.subarray(-pngEnd.length).equals(pngEnd);
}

function hasValidPngData(image, width, height) {
  const end = image.length - pngEnd.length;
  const compressed = [];
  for (let offset = pngHeader.length; offset < end;) {
    if (offset + 12 > end) return false;
    const length = image.readUInt32BE(offset);
    const checksum = offset + 8 + length;
    if (checksum + 4 > end || crc32(image.subarray(offset + 4, checksum)) !== image.readUInt32BE(checksum)) {
      return false;
    }
    if (length && image.toString('latin1', offset + 4, offset + 8) === 'IDAT') {
      compressed.push(image.subarray(offset + 8, checksum));
    }
    offset = checksum + 4;
  }
  if (!compressed.length) return false;
  try {
    const maxOutputLength = 8 * width * height + 2 * height;
    return inflateSync(Buffer.concat(compressed), { maxOutputLength }).length > 0;
  } catch {
    return false;
  }
}

function readReference(input, model, width, height) {
  const { referenceImage, strength = model.reference?.defaultStrength } = input;
  if (!model.reference) {
    if (referenceImage !== undefined || strength !== undefined) {
      throw new ImageError(400, '请选择支持参考图的模型。');
    }
    return null;
  }
  if (typeof referenceImage !== 'string' || !referenceImage.startsWith(pngDataUrl)) {
    throw new ImageError(400, '图生图需要一张 PNG 参考图。');
  }
  const { minStrength, maxStrength, maxBytes } = model.reference;
  if (!Number.isFinite(strength) || strength < minStrength || strength > maxStrength) {
    throw new ImageError(400, `重绘强度需在 ${minStrength} 至 ${maxStrength} 之间。`);
  }
  if (referenceImage.length > pngDataUrl.length + 4 * Math.ceil(maxBytes / 3)) {
    throw new ImageError(413, '处理后的参考图不能超过 2 MiB。');
  }
  const base64 = referenceImage.slice(pngDataUrl.length);
  const png = Buffer.from(base64, 'base64');
  if (png.length > maxBytes) throw new ImageError(413, '处理后的参考图不能超过 2 MiB。');
  if (png.toString('base64') !== base64 || !hasPngDimensions(png, width, height) || !hasValidPngData(png, width, height)) {
    throw new ImageError(400, `参考图须为 ${width} × ${height} 像素的有效 PNG。`);
  }
  return { png, strength };
}

async function translatePrompt(translator, prompt, signal) {
  const translated = await translator.translate({ text: prompt, target: 'en' }, signal).catch(error => {
    if (!(error instanceof TranslationError)) throw error;
    throw new ImageError(error.status, `${error.message}也可以关闭自动翻译使用原文。`);
  });
  if (!/[a-z]/i.test(translated) || han.test(translated)) {
    throw new ImageError(502, '本地翻译未返回完整的英文描述，请重试或关闭自动翻译使用原文。');
  }
  return translated;
}

export function readImageProgress(onProgress) {
  let pending = '';
  let total = 0;
  let completed = 0;
  return chunk => {
    const lines = (pending + chunk).split(/\r\n|[\r\n]|\x1b\[K/);
    pending = lines.pop();
    for (const line of lines) {
      const start = /^\[I\] sampling started: method=[^,]+, steps=(\d+)\b/.exec(line);
      if (start) {
        total = Number(start[1]);
        completed = 0;
        onProgress({ phase: 'sampling', completed, total });
        continue;
      }
      const progress = /^\s*\|[=> ]+\|\s+(\d+)\/(\d+)\s+-\s+\S+(?:s\/it|it\/s)\b/.exec(line);
      if (progress && Number(progress[2]) === total) {
        const step = Number(progress[1]);
        if (step > completed && step <= total) {
          completed = step;
          onProgress({ phase: 'sampling', completed, total });
        }
        continue;
      }
      const timing = /^\[I\] ((?:sampling completed|computing (?:vae|taesd) decode graph completed), taking \d+\.\d+s)/.exec(line);
      if (timing) console.log(`Image model: ${timing[1]}`);
      if (/^\[I\] sampling completed\b/.test(line)) {
        total = 0;
        onProgress({ phase: 'decoding' });
      }
    }
  };
}

function runModel(directory, model, width, height, prompt, referenceArgs, output, signal, onProgress) {
  const deadline = AbortSignal.timeout(timeout);
  const cancellation = AbortSignal.any([signal, deadline]);
  const files = Object.entries(model.files).flatMap(([flag, file]) => [flag, path.join(directory, file)]);
  return new Promise((resolve, reject) => {
    const child = spawn('nice', [
      '-n', '10', path.join(directory, runtime), ...files, ...model.args, ...referenceArgs,
      '--mmap', '--prompt', prompt, '--output', output,
      '--width', String(width), '--height', String(height), '--threads', '4',
      '--flash-attn', 'off,diffusion=on'
    ], { stdio: ['ignore', 'pipe', 'ignore'], signal: cancellation, killSignal: 'SIGKILL' });
    child.stdout.setEncoding('utf8').on('data', readImageProgress(onProgress));
    let failure;
    child.once('error', error => { failure = error; });
    child.once('close', (code, killedBy) => {
      if (code === 0 && !cancellation.aborted) return resolve();
      if (deadline.aborted) return reject(new ImageError(504, '生图超时，请稍后重试。'));
      if (!signal.aborted) console.error('Image model failed:', killedBy || failure?.code || code);
      reject(new ImageError(502, '模型未能生成图片，请稍后重试。'));
    });
  });
}

export function createImageGenerator(root, ensureMemory, services, translator) {
  const models = modelDirectory(root);
  const pending = [];
  let busy = false;

  return async function generateImage(input, signal, { onQueued, onStart = () => {}, onProgress = () => {} } = {}) {
    const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt || prompt.length > 1000 || prompt.includes('\0')) {
      throw new ImageError(400, '请输入 1 至 1,000 个字符的图片描述。');
    }
    if (input.autoTranslate !== undefined && typeof input.autoTranslate !== 'boolean') {
      throw new ImageError(400, '自动翻译设置必须为布尔值。');
    }
    const { model: id = defaultModel } = input;
    const model = imageModels.get(id);
    if (!model) throw new ImageError(400, '不支持所选的生图模型。');
    const { width = model.width, height = model.height } = input;
    if (![width, height].every(side => Number.isInteger(side) &&
        side >= model.minSide && side <= model.maxSide && side % dimensionStep === 0)) {
      throw new ImageError(400, `宽和高需在 ${model.minSide} 至 ${model.maxSide} 像素之间，并且是 ${dimensionStep} 的整数倍。`);
    }
    if (width * height > model.maxPixels) {
      throw new ImageError(400, `所选模型的图片总像素数不能超过 ${model.maxPixels}。`);
    }
    const reference = readReference(input, model, width, height);
    signal.throwIfAborted();
    if (busy && !onQueued) throw new ImageError(429, '已有一项生图任务正在运行，请稍后重试。');
    if (!busy && translator.isBusy()) throw new ImageError(429, '有翻译任务正在运行，请在翻译结束后生图。');
    let directory;
    let release;
    let hasSlot = false;
    try {
      release = await services.acquire('image');
      if (!await modelInstalled(models, model)) {
        throw new ImageError(503, '所选生图模型尚未安装，请联系管理员。');
      }
      signal.throwIfAborted();
      const autoTranslate = input.autoTranslate !== false;
      const settings = { prompt, model: id, modelName: model.name, width, height, autoTranslate,
        strength: reference?.strength ?? null };
      if (busy) {
        if (!onQueued) throw new ImageError(429, '已有一项生图任务正在运行，请稍后重试。');
        if (pending.length >= maxQueued) throw new ImageError(429, '生图队列已满，请稍后再提交。');
        onQueued(settings, reference?.png);
        await new Promise((resolve, reject) => {
          const enter = () => {
            signal.removeEventListener('abort', cancel);
            resolve();
          };
          const cancel = () => {
            pending.splice(pending.indexOf(enter), 1);
            reject(signal.reason);
          };
          pending.push(enter);
          signal.addEventListener('abort', cancel, { once: true });
        });
      } else {
        busy = true;
        hasSlot = true;
        onQueued?.(settings, reference?.png);
      }
      hasSlot = true;
      signal.throwIfAborted();
      onStart(settings, reference?.png);
      let imagePrompt = prompt;
      if (autoTranslate && han.test(prompt)) {
        onProgress({ phase: 'translating' });
        imagePrompt = await translatePrompt(translator, prompt, signal);
      }
      onProgress({ phase: 'memory' });
      if (services.isStarting('ai')) throw new ImageError(409, '本地 AI 正在启动，请稍后生图。');
      if (!await ensureMemory(requiredMemory)) {
        throw new ImageError(503, '可用内存不足。已尝试暂停空闲服务，请在其他任务结束后重试。');
      }
      signal.throwIfAborted();
      directory = await mkdtemp(path.join(root, 'run/image-'));
      const output = path.join(directory, 'image.png');
      const referenceArgs = [];
      if (reference) {
        const source = path.join(directory, 'reference.png');
        await writeFile(source, reference.png, { mode: 0o600, signal });
        referenceArgs.push('--init-img', source, '--strength', String(reference.strength));
      }
      onProgress({ phase: 'loading' });
      await runModel(models, model, width, height, imagePrompt, referenceArgs, output, signal, onProgress);
      onProgress({ phase: 'saving' });
      const image = await readFile(output);
      signal.throwIfAborted();
      if (!hasPngDimensions(image, width, height)) {
        throw new ImageError(502, '模型返回的图片不完整，请重试。');
      }
      return image;
    } finally {
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } finally {
        release?.();
        if (hasSlot) {
          const next = pending.shift();
          if (next) next();
          else busy = false;
        }
      }
    }
  };
}
