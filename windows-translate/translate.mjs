import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { freemem } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { languages, TranslationError } from './translation-input.mjs';
import { createEngine, imageLimit, textLimit, translationPeakBytes } from './engine.mjs';

const help = `Windows 本地翻译
  start.bat / stop.bat
  node windows-translate/translate.mjs web [--port 8178] [--keep-loaded]
  node windows-translate/translate.mjs text --target en "要翻译的文字"
  node windows-translate/translate.mjs text --target zh --file article.txt
  node windows-translate/translate.mjs image --target zh screenshot.png [--json]
  node windows-translate/translate.mjs image --ocr-only screenshot.png
  node windows-translate/translate.mjs languages`;

const engine = createEngine();
const loopback = '127.0.0.1';
const shutdown = new AbortController();
const entry = fileURLToPath(import.meta.url);
const instance = createHash('sha256').update(entry.toLowerCase()).digest('hex');
let server;

async function stopServer() {
  shutdown.abort();
  server?.close();
  server?.closeAllConnections();
  await engine.close();
}

async function inspectService(origin) {
  let response;
  try {
    response = await fetch(`${origin}/api/service`, {
      headers: { Connection: 'close' }, signal: AbortSignal.timeout(1000)
    });
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return null;
    throw new Error(`无法连接 ${origin}，请检查端口是否被占用。`);
  }
  const info = await response.json().catch(() => null);
  if (!response.ok || info?.instance !== instance || typeof info.token !== 'string') {
    throw new Error(`${origin} 已被其他程序或另一份翻译服务占用。`);
  }
  return info;
}

function isListening(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: loopback, port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', error => {
      if (error.code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
    socket.setTimeout(500, () => {
      socket.destroy();
      resolve(true);
    });
  });
}

async function control(mode, port, keepLoaded) {
  const origin = `http://${loopback}:${port}`;
  const running = await inspectService(origin);
  if (mode === 'stop') {
    if (running) {
      const response = await fetch(`${origin}/api/shutdown`, {
        method: 'POST',
        headers: { Origin: origin, 'X-Local-Token': running.token },
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new Error('停止服务失败。');
      for (let attempt = 0; attempt < 30; attempt++) {
        if (!await isListening(port)) return console.log('Service stopped.');
        await delay(100);
      }
      throw new Error('服务仍在监听，请查看运行日志。');
    }
    return console.log('Service is already stopped.');
  }
  if (!running) {
    const logPath = path.join(path.dirname(entry), 'runtime', 'service.log');
    const log = await open(logPath, 'a');
    let child;
    try {
      const args = [entry, 'web', '--port', String(port)];
      if (keepLoaded) args.push('--keep-loaded');
      child = spawn(process.execPath, args, {
        detached: true, windowsHide: true, stdio: ['ignore', log.fd, log.fd]
      });
      child.on('error', error => console.error(error.message));
      child.unref();
    } finally {
      await log.close();
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await inspectService(origin)) return console.log(origin);
      if (child.exitCode !== null) break;
      await delay(100);
    }
    throw new Error(`服务启动失败，请查看 ${logPath}`);
  }
  console.log(origin);
}

async function readBody(request, limit) {
  if (Number(request.headers['content-length']) > limit) {
    request.resume();
    throw new TranslationError(413, '提交内容过大。');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      request.resume();
      throw new TranslationError(413, '提交内容过大。');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function json(response, status, value) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function serve(port, keepLoaded) {
  const origin = `http://${loopback}:${port}`;
  const token = randomUUID();
  const [html, stylesheet, script] = await Promise.all(['index.html', 'style.css', 'app.js']
    .map(file => readFile(new URL(file, import.meta.url), 'utf8')));
  const pages = new Map([
    ['/', ['text/html', html.replace('__LOCAL_TOKEN__', token)
      .replace('__LOW_MEMORY__', keepLoaded ? '' : 'checked')]],
    ['/style.css', ['text/css', stylesheet]],
    ['/app.js', ['text/javascript', script]]
  ]);
  server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src blob:; frame-ancestors 'none'; form-action 'none'");
    const disconnected = new AbortController();
    response.once('close', () => {
      if (!response.writableEnded) disconnected.abort();
    });
    const signal = AbortSignal.any([disconnected.signal, shutdown.signal]);
    try {
      if (request.headers.host !== `${loopback}:${port}`) throw new TranslationError(403, '请通过本机地址访问。');
      const page = pages.get(request.url);
      if (request.method === 'GET' && page) {
        response.writeHead(200, { 'Content-Type': `${page[0]}; charset=utf-8` });
        return response.end(page[1]);
      }
      if (request.method === 'GET' && request.url === '/api/options') {
        return json(response, 200, { languages, textLimit, imageLimit });
      }
      if (request.method === 'GET' && request.url === '/api/service') {
        return json(response, 200, { instance, token });
      }
      if (request.method === 'GET' && request.url === '/api/memory') {
        return json(response, 200, { availableBytes: freemem(), peakBytes: translationPeakBytes });
      }
      if (request.method !== 'POST') throw new TranslationError(404, '页面不存在。');
      if (request.headers.origin !== origin || request.headers['x-local-token'] !== token) {
        throw new TranslationError(403, '请在本地翻译页面中发起请求。');
      }
      if (request.url === '/api/shutdown') {
        shutdown.abort();
        await engine.close();
        if (response.destroyed) return void stopServer();
        response.once('finish', () => { void stopServer(); });
        return json(response, 200, {});
      }
      signal.throwIfAborted();
      const lowMemory = request.headers['x-keep-loaded'] !== '1';
      if (request.url === '/api/unload') {
        await engine.unload();
        return json(response, 200, {});
      }
      if (request.url === '/api/ocr') {
        const image = await readBody(request, imageLimit);
        return json(response, 200, { text: await engine.recognize(image, lowMemory, signal) });
      }
      if (request.url === '/api/translate') {
        const raw = await readBody(request, 128 * 1024);
        let input;
        try {
          input = JSON.parse(raw);
        } catch {
          throw new TranslationError(400, '请求格式无效。');
        }
        const text = await engine.translate(input?.text, input?.target, lowMemory, signal, input?.repack === true);
        return json(response, 200, { text });
      }
      throw new TranslationError(404, '页面不存在。');
    } catch (error) {
      if (!signal.aborted) {
        json(response, error.status || 502, { error: error.status ? error.message : '本地推理失败，请重试。' });
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, loopback, resolve);
  });
  console.log(`本地翻译 ${origin}/\n按 Ctrl+C 退出并释放模型。`);
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, port: { type: 'string' }, target: { type: 'string', short: 't' },
    file: { type: 'string' }, 'keep-loaded': { type: 'boolean' }, 'ocr-only': { type: 'boolean' },
    json: { type: 'boolean' }
  } });
  const [mode, input] = positionals;
  if (values.help || !mode) return console.log(help);
  if (mode === 'languages') {
    for (const { id, name } of languages) console.log(`${id}\t${name}`);
    return;
  }
  if (['web', 'start', 'stop'].includes(mode)) {
    const port = Number(values.port ?? 8178);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('请输入有效的端口号（1024–65535）。');
    return mode === 'web' ? serve(port, values['keep-loaded']) : control(mode, port, values['keep-loaded']);
  }
  if (positionals.length > 2 || !['text', 'image'].includes(mode)) throw new Error(help);
  const signal = shutdown.signal;
  try {
    let source = input;
    if (mode === 'image') {
      if (!input || (await stat(input)).size > imageLimit) throw new Error('请指定不超过 32 MiB 的图片。');
      source = await engine.recognize(await readFile(input), true, signal);
    } else if (values.file) {
      if (input !== undefined || (await stat(values.file)).size > textLimit * 4 + 3) {
        throw new Error('请指定一个 UTF-8 文本文件或一段原文。');
      }
      source = (await readFile(values.file, 'utf8')).replace(/^\uFEFF/, '');
    }
    const text = mode === 'image' && values['ocr-only']
      ? source : await engine.translate(source, values.target ?? 'zh', true, signal);
    console.log(values.json ? JSON.stringify({ source, text }) : text);
  } finally {
    await engine.close();
  }
}

for (const event of ['SIGINT', 'SIGTERM']) {
  process.once(event, () => {
    void stopServer();
  });
}

try {
  await main();
} catch (error) {
  if (!shutdown.signal.aborted) console.error(error.message);
  process.exitCode = shutdown.signal.aborted ? 130 : 1;
}
