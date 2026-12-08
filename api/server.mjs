import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { readFileSync, mkdirSync, statfsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { authorizeRpc, RpcPermissionError } from './rpc.mjs';
import { createDownloadProxy, downloadProxyPort } from './download-proxy.mjs';
import { createServiceManager, ServiceUnavailable, servicePermission } from './services.mjs';
import { proxyService } from './service-proxy.mjs';
import { availableMemory, createMemoryGuard } from './memory.mjs';
import { createImageGenerator, ImageError, imageOptions, imageReady, imageRequestLimit } from './image.mjs';
import { createImageJobs } from './image-jobs.mjs';
import { createQqAssistant, createQqBookkeepingAssistant } from './qq-assistant.mjs';
import { createQqNotifications } from './qq-notifications.mjs';
import { createQqLottery } from './qq-lottery.mjs';
import { createTranslator, TranslationError, translationOptions } from './translation.mjs';
import { createSpeechProcessor, MAX_SYNTHESIS_BODY_BYTES, MAX_WAVE_BYTES, SpeechError, speechOptions } from './speech.mjs';
import { AiWebError, lookupWeb } from './ai-web.mjs';
import { AccountError, canAccess, createAccounts, servicePermissions, sessionCookie } from './accounts.mjs';
import { readBookkeepingConfig } from './bookkeeping.mjs';
import { createQqBookkeeping } from './qq-bookkeeping.mjs';
import { createBookkeepingReportReader } from './qq-bookkeeping-reports.mjs';
import { createReceiptOcr, maxOcrImageBytes, OcrError } from './receipt-ocr.mjs';

const root = process.env.SERVICES_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const secrets = JSON.parse(readFileSync(path.join(root, 'config/secrets.json'), 'utf8'));
const serviceManager = createServiceManager(root);
const { unavailableState } = serviceManager;
const ensureMemory = createMemoryGuard(serviceManager);
const translator = createTranslator(root, ensureMemory);
const transcribeImage = createReceiptOcr(root, ensureMemory);
const generateImage = createImageGenerator(root, ensureMemory, serviceManager, translator);
const processSpeech = createSpeechProcessor(root, ensureMemory);
const speechControllers = new Set();
mkdirSync(path.join(root, 'data/db'), { recursive: true });
const db = new DatabaseSync(path.join(root, 'data/db/services.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, created_at TEXT NOT NULL);
  INSERT INTO events(kind,created_at) VALUES('api_started',datetime('now'));
  DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 1000);`);
const accounts = createAccounts(db, secrets.username, secrets.password);
const imageJobs = createImageJobs(db, generateImage, (text, image) => qq.notify(text, image));
const bookkeeping = readBookkeepingConfig(root);
const qqBookkeepingRobot = secrets.qqBookkeepingRobot;
const qqBookkeeping = qqBookkeepingRobot && bookkeeping?.token
  ? createQqBookkeeping(db, bookkeeping, transcribeImage) : undefined;
const { lottery, readDrawReports } = createQqLottery(root);
const qqAssistant = createQqAssistant({
  services: serviceManager,
  lottery,
  translate: translateText,
  transcribe: transcribeImage,
  listImageModels: () => imageOptions(root),
  startImageJob: (input, options) => imageJobs.start({ admin: true }, input, options)
});
const qq = createQqNotifications(root, db, secrets.qqRobot, qqAssistant, { readDrawReports });
const qqBookkeepingBot = createQqNotifications(root, db, qqBookkeepingRobot,
  createQqBookkeepingAssistant({ services: serviceManager, bookkeeping: qqBookkeeping }),
  { bookkeepingOnly: true, readReport: bookkeeping?.token && createBookkeepingReportReader(bookkeeping.token) });
const downloadDirectory = path.join(root, 'data/shared/downloads');
const portalTemplate = readFileSync(path.join(root, 'web/index.html'), 'utf8');
const unavailableTemplate = readFileSync(path.join(root, 'web/service-unavailable.html'), 'utf8');
const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' };

function notifyCompletion(account, service, started, image = null) {
  if (!account.admin) return;
  const elapsed = (performance.now() - started) / 1000;
  if (image || elapsed >= 30) qq.notify(`${service}已完成，用时 ${Math.round(elapsed)} 秒。`, image);
}

function translateText(input, signal) {
  if (serviceManager.isActive('image')) {
    throw new TranslationError(429, '手机正在生图，请在生图结束后翻译。');
  }
  return translator.translate(input, signal);
}

function renderPortal(account) {
  const hasServices = Object.keys(servicePermissions).some(permission => canAccess(account, permission));
  const username = account.username.replace(/[&<>"']/g, character => htmlEntities[character]);
  return portalTemplate
    .replace(/<template data-bookkeeping>([\s\S]*?)<\/template>/g,
      (_match, contents) => bookkeeping && account.admin ? contents : '')
    .replace(/<template data-permission="([a-z]+)">([\s\S]*?)<\/template>/g,
      (_match, permission, contents) => canAccess(account, permission) ? contents : '')
    .replace('{{portal-message}}', hasServices ? '' : '当前账号暂无服务权限。')
    .replace('{{username}}', () => username);
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function png(res, image) {
  res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': image.length, 'Cache-Control': 'no-store' });
  res.end(image);
}

function unavailable(req, res, account, error) {
  const details = error.details(canAccess(account, 'admin'));
  if (!req.headers.accept?.includes('text/html')) return json(res, 503, details);
  const html = unavailableTemplate
    .replaceAll('{{name}}', details.service.name)
    .replace('{{message}}', details.error)
    .replace('{{start-button}}', details.service.canStart
      ? `<button id="unavailable-start" class="primary-button" data-service="${details.service.id}" type="button">开启服务</button>`
      : '');
  res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  return res.end(html);
}

async function checkStart(id) {
  if (id === 'image' && !await imageReady(root)) {
    return { status: 503, error: '生图模型或推理程序尚未安装。' };
  }
  if (id !== 'ai') return;
  if (serviceManager.isActive('image')) return { status: 409, error: '生图任务正在运行，请等待完成后开启本地 AI。' };
  if (!await ensureMemory(3 * 1024 ** 3, 'ai')) {
    return { status: 503, error: '可用内存不足，暂时无法开启本地 AI。' };
  }
}

function listening(port) {
  return new Promise(resolve => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(1500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
async function bytes(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) { const e = new Error('Request too large'); e.status = 413; throw e; }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
async function body(req, limit = 8 * 1024 * 1024) {
  return JSON.parse((await bytes(req, limit)).toString('utf8'));
}
async function imageBody(req) {
  try {
    return await body(req, imageRequestLimit);
  } catch (error) {
    if (error instanceof SyntaxError) throw new ImageError(400, '无法读取生图请求。');
    if (error.status === 413) throw new ImageError(413, '生图请求过大，请缩小参考图后重试。');
    throw error;
  }
}
function sameOrigin(req) {
  return req.headers.origin === `http://${req.headers.host}`;
}
async function accountBody(req) {
  if (!sameOrigin(req)) throw new AccountError(403, '请从本站提交账号操作。');
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AccountError(415, '请求必须使用 JSON 格式。');
  }
  return body(req, 4096);
}

const server = http.createServer(async (req, res) => {
  let account;
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const token = await accounts.login(req.headers, await accountBody(req));
      res.setHeader('Set-Cookie', sessionCookie(token));
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/logout' && req.method === 'POST') {
      if (!sameOrigin(req)) throw new AccountError(403, '请从本站退出登录。');
      accounts.logout(req.headers);
      res.setHeader('Set-Cookie', sessionCookie());
      if (url.searchParams.get('redirect') === 'login') {
        return res.writeHead(303, { Location: '/login/', 'Cache-Control': 'no-store' }).end();
      }
      return json(res, 200, { ok: true });
    }
    account = accounts.identify(req.headers);
    const access = /^\/_(access|require)\/([a-z]+)$/.exec(url.pathname);
    if (access && req.method === 'GET') {
      const [, kind, id] = access;
      const permission = kind === 'require' ? servicePermission(id) : id;
      if (!account && permission === 'files') {
        res.setHeader('WWW-Authenticate', 'Basic realm="Android Services", charset="UTF-8"');
      }
      if (!canAccess(account, permission)) return res.writeHead(account ? 403 : 401).end();
      const blocked = kind === 'require' && await serviceManager.blockedState(id);
      return res.writeHead(blocked ? 403 : 204).end();
    }
    if (!account) return json(res, 401, { error: '请先登录。' });
    if (url.pathname === '/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: '不支持该请求方法。' });
      const html = renderPortal(account);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    if (url.pathname === '/api/session' && req.method === 'GET') {
      return json(res, 200, { account });
    }
    const speechAction = /^\/api\/speech\/(models|transcribe|synthesize)$/.exec(url.pathname)?.[1];
    const offlineId = /^\/_service-unavailable\/([a-z]+)$/.exec(url.pathname)?.[1];
    const availabilityId = /^\/api\/service-availability\/([a-z]+)$/.exec(url.pathname)?.[1];
    const aiProxy = url.pathname.startsWith('/ai-native/');
    const crawlerProxy = url.pathname.startsWith('/crawler/');
    const imageRequest = url.pathname === '/api/image/generate';
    const imageModels = url.pathname === '/api/image/models';
    const imageJob = /^\/api\/image\/jobs(?:\/([1-9]\d{0,14})(?:\/(cancel|image\.png|reference\.png))?)?$/.exec(url.pathname);
    const translationRequest = url.pathname === '/api/translate';
    const screenshotOcr = url.pathname === '/api/translate/ocr';
    const crawlerAdmin = ['/crawler/api/transfer-settings', '/crawler/api/files/transfer'].includes(url.pathname);
    const permission = speechAction ? 'speech' :
      offlineId || availabilityId ? servicePermission(offlineId || availabilityId) :
      aiProxy || imageRequest || imageModels || imageJob || translationRequest || screenshotOcr || url.pathname === '/ai/lookup' ? 'ai' :
      crawlerProxy && !crawlerAdmin ? 'crawler' :
      url.pathname === '/api/downloads/rpc' ? 'downloads' : 'admin';
    if (!canAccess(account, permission)) return json(res, 403, { error: '当前账号没有此功能的访问权限。' });

    if (offlineId) return unavailable(req, res, account, await unavailableState(offlineId));
    if (availabilityId && req.method === 'GET') {
      const state = await serviceManager.state(availabilityId);
      if (state === 'running') return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      return unavailable(req, res, account, new ServiceUnavailable(availabilityId, state));
    }
    if (aiProxy || crawlerProxy) {
      const canonical = decodeURIComponent(url.pathname).replace(/\/+/g, '/');
      if (/^\/ai-native\/slots(?:\/|$)/.test(canonical) || /^\/crawler\/api\/idle(?:\/|$)/.test(canonical)) {
        return json(res, 404, { error: 'Not found' });
      }
      if (crawlerProxy && ['/crawler/api/transfer-settings', '/crawler/api/files/transfer'].includes(canonical) &&
          !canAccess(account, 'admin')) return json(res, 403, { error: '当前账号没有此功能的访问权限。' });
      const id = aiProxy ? 'ai' : 'crawler';
      const poll = crawlerProxy && ['/crawler/api/activity', '/crawler/api/jobs/current'].includes(url.pathname);
      const release = await serviceManager.acquire(id, !poll);
      try {
        const upstreamPath = aiProxy ? req.url : url.pathname.slice('/crawler'.length) + url.search;
        const chatCompletion = secrets.qqRobot && account.admin && req.method === 'POST' &&
          canonical === '/ai-native/v1/chat/completions';
        const started = performance.now();
        await proxyService(req, res, aiProxy ? 8091 : 8765, upstreamPath, aiProxy ? 300000 : 3600000,
          chatCompletion ? () => notifyCompletion(account, '本地问答', started) : undefined);
      } catch {
        if (!res.destroyed) throw await unavailableState(id);
      } finally {
        release();
      }
      return;
    }

    if (url.pathname === '/api/accounts') {
      if (req.method === 'GET') return json(res, 200, { accounts: accounts.list(), permissions: servicePermissions });
      if (req.method === 'POST') return json(res, 201, { account: await accounts.create(await accountBody(req)) });
      return json(res, 405, { error: '不支持该请求方法。' });
    }
    const username = /^\/api\/accounts\/([a-z0-9_.-]+)$/.exec(url.pathname)?.[1];
    if (username) {
      if (req.method === 'PUT') return json(res, 200, { account: await accounts.edit(username, await accountBody(req)) });
      if (req.method === 'DELETE') {
        if (!sameOrigin(req)) throw new AccountError(403, '请从本站提交账号操作。');
        accounts.deleteAccount(username);
        return json(res, 200, { ok: true });
      }
      return json(res, 405, { error: '不支持该请求方法。' });
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(res, 200, { ok: true, service: 'android-services-api', database: db.prepare('SELECT 1 AS ok').get().ok === 1 ? 'ok' : 'error', timestamp: new Date().toISOString() });
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const [crawler, files, downloads, ssh, availableBytes] = await Promise.all([
        listening(8765), listening(5000), listening(6800), listening(8022), availableMemory()
      ]);
      const disk = statfsSync(path.join(root, 'data/shared'));
      return json(res, 200, {
        ok: crawler && files && downloads && ssh,
        uptimeSeconds: Math.floor(process.uptime()),
        memory: { totalBytes: os.totalmem(), freeBytes: os.freemem(), availableBytes },
        disk: { totalBytes: disk.blocks * disk.bsize, availableBytes: disk.bavail * disk.bsize },
        services: { api: true, crawler, files, downloads, ssh },
        lastStarted: db.prepare('SELECT created_at FROM events ORDER BY id DESC LIMIT 1').get().created_at,
        timestamp: new Date().toISOString()
      });
    }
    if (url.pathname === '/api/services') {
      if (req.method === 'GET') return json(res, 200, { services: await serviceManager.list() });
      if (req.method !== 'POST') return json(res, 405, { error: '不支持该请求方法。' });
      if (req.headers.origin !== `http://${req.headers.host}`) {
        return json(res, 403, { error: '请从服务管理页面提交操作。' });
      }
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return json(res, 415, { error: '请求必须使用 JSON 格式。' });
      }
      const { service, action } = await body(req, 1024) ?? {};
      const { status, error } = await serviceManager.change(service, action, checkStart);
      return json(res, status, error ? { error } : { ok: true });
    }
    if (url.pathname === '/ai/lookup') {
      if (req.method !== 'POST') return json(res, 405, { error: '请使用 POST 请求。' });
      if (req.headers.origin !== `http://${req.headers.host}`) {
        return json(res, 403, { error: '请从本地问答页面提交联网请求。' });
      }
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return json(res, 415, { error: '请求必须使用 JSON 格式。' });
      }
      const release = await serviceManager.acquire('ai');
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try {
        const input = await body(req, 24 * 1024);
        return json(res, 200, await lookupWeb(input, controller.signal));
      } catch (error) {
        if (error instanceof SyntaxError) return json(res, 400, { error: '无法读取联网请求。' });
        throw error;
      } finally {
        res.off('close', cancel);
        release();
      }
    }
    if (imageModels) {
      if (req.method !== 'GET') return json(res, 405, { error: '请使用 GET 请求。' });
      return json(res, 200, await imageOptions(root));
    }
    if (imageJob) {
      const [, jobId, action] = imageJob;
      const id = Number(jobId);
      const method = req.method;
      if (method === 'GET') {
        if (!jobId) return json(res, 200, imageJobs.list(account, url.searchParams.get('before')));
        if (!action) return json(res, 200, imageJobs.get(account, id));
        if (action === 'image.png') return png(res, imageJobs.image(account, id));
        if (action === 'reference.png') return png(res, imageJobs.reference(account, id));
      }
      if (req.headers.origin && !sameOrigin(req)) return json(res, 403, { error: '请从本地生图页面提交。' });
      if (!jobId && method === 'POST') {
        if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return json(res, 415, { error: '请求必须使用 JSON 格式。' });
        }
        const job = await imageJobs.start(account, await imageBody(req));
        if (!res.destroyed) return json(res, 202, job);
        return;
      }
      if (action === 'cancel' && method === 'POST') imageJobs.cancel(account, id);
      else if (jobId && !action && method === 'DELETE') imageJobs.discard(account, id);
      else return json(res, 405, { error: '不支持该请求方法。' });
      return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
    }
    if (imageRequest) {
      if (req.method !== 'POST') return json(res, 405, { error: '请使用 POST 请求。' });
      if (req.headers.origin && !sameOrigin(req)) return json(res, 403, { error: '请从本地生图页面提交。' });
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return json(res, 415, { error: '请求必须使用 JSON 格式。' });
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const started = performance.now();
      res.once('close', cancel);
      try {
        const input = await imageBody(req);
        const image = await generateImage(input, controller.signal);
        if (!res.destroyed) {
          png(res, image);
          notifyCompletion(account, '生图任务', started, image);
        }
        return;
      } finally {
        res.off('close', cancel);
      }
    }
    if (screenshotOcr) {
      if (req.method !== 'POST') return json(res, 405, { error: '请使用 POST 请求。' });
      if (req.headers.origin && !sameOrigin(req)) return json(res, 403, { error: '请从截图翻译页面提交。' });
      const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (type !== 'image/png' && type !== 'image/jpeg') {
        return json(res, 415, { error: '请上传 PNG 或 JPEG 图片。' });
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try {
        const image = await bytes(req, maxOcrImageBytes);
        const signature = Buffer.from(type === 'image/png' ? '89504e470d0a1a0a' : 'ffd8ff', 'hex');
        if (!image.subarray(0, signature.length).equals(signature)) {
          throw new OcrError(400, '图片内容与文件格式不符，请重新选择截图。');
        }
        const text = await transcribeImage(image, controller.signal);
        if (!res.destroyed) json(res, 200, { text });
      } finally {
        res.off('close', cancel);
      }
      return;
    }
    if (translationRequest) {
      if (req.method === 'GET') return json(res, 200, translationOptions);
      if (req.method !== 'POST') return json(res, 405, { error: '请使用 POST 请求。' });
      if (req.headers.origin && !sameOrigin(req)) return json(res, 403, { error: '请从本地翻译页面提交。' });
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return json(res, 415, { error: '请求必须使用 JSON 格式。' });
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const started = performance.now();
      res.once('close', cancel);
      try {
        const input = await body(req, 8192);
        const text = await translateText(input, controller.signal);
        if (!res.destroyed) {
          json(res, 200, { text });
          notifyCompletion(account, '本地翻译', started);
        }
      } finally {
        res.off('close', cancel);
      }
      return;
    }
    if (speechAction) {
      if (speechAction === 'models') {
        if (req.method !== 'GET') return json(res, 405, { error: '请使用 GET 请求。' });
        return json(res, 200, await speechOptions(root));
      }
      if (req.method !== 'POST') return json(res, 405, { error: '请使用 POST 请求。' });
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) {
        return json(res, 403, { error: '请从语音工具页面提交。' });
      }
      const transcribe = speechAction === 'transcribe';
      const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
      if (type !== (transcribe ? 'audio/wav' : 'application/json')) {
        return json(res, 415, { error: transcribe ? '请上传 WAV 音频。' : '请求必须使用 JSON 格式。' });
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const started = performance.now();
      speechControllers.add(controller);
      res.once('close', cancel);
      try {
        const readInput = transcribe ? () => bytes(req, MAX_WAVE_BYTES) : () => body(req, MAX_SYNTHESIS_BODY_BYTES);
        const result = await processSpeech(speechAction, readInput, controller.signal);
        if (res.destroyed) return;
        notifyCompletion(account, transcribe ? '语音转写' : '语音朗读', started);
        if (transcribe) return json(res, 200, result);
        res.writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': result.length,
          'Cache-Control': 'no-store'
        });
        return res.end(result);
      } finally {
        speechControllers.delete(controller);
        res.off('close', cancel);
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/downloads/rpc') {
      // Browser requests must originate from the same site. CLI requests may omit Origin.
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return json(res, 403, { error: 'Origin denied' });
      const input = await body(req);
      let request;
      try {
        const directory = account.admin ? null : downloadDirectory;
        if (Array.isArray(input)) {
          if (!input.length || input.length > 100) throw new Error('Invalid RPC batch');
          request = input.map(call => authorizeRpc(call, secrets.rpcSecret, directory));
        } else request = authorizeRpc(input, secrets.rpcSecret, directory);
      } catch (error) {
        if (error instanceof RpcPermissionError) {
          return json(res, 403, { jsonrpc: '2.0', id: input?.id ?? null, error: { code: -32000, message: error.message } });
        }
        return json(res, 400, { jsonrpc: '2.0', id: input?.id ?? null, error: { code: -32600, message: 'Invalid or unsupported RPC request' } });
      }
      try {
        const blocked = await serviceManager.blockedState('downloads');
        if (blocked) throw new ServiceUnavailable('downloads', blocked);
        const upstream = await fetch('http://127.0.0.1:6800/jsonrpc', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request), signal: AbortSignal.timeout(15000)
        }).catch(async () => { throw await unavailableState('downloads'); });
        return json(res, upstream.status, await upstream.json());
      } catch (error) {
        if (!(error instanceof ServiceUnavailable)) throw error;
        const details = error.details(canAccess(account, 'admin'));
        return json(res, 503, { jsonrpc: '2.0', id: input?.id ?? null,
          error: { code: -32000, message: details.error, data: details.service } });
      }
    }
    json(res, 404, { error: 'Not found' });
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof ServiceUnavailable) return unavailable(req, res, account, error);
    if (error instanceof SpeechError || error instanceof AiWebError || error instanceof AccountError ||
        error instanceof ImageError || error instanceof TranslationError || error instanceof OcrError) {
      return json(res, error.status, { error: error.message });
    }
    console.error(new Date().toISOString(), error.message);
    json(res, error.status || (error instanceof SyntaxError || error instanceof URIError ? 400 : 502),
      { error: error.status === 413 ? 'Request too large' : 'Request failed' });
  }
});
server.requestTimeout = 30000;
server.headersTimeout = 10000;
const downloadProxy = createDownloadProxy();
downloadProxy.listen(downloadProxyPort, '127.0.0.1');
server.listen(Number(process.env.PORT || 3000), '127.0.0.1', () => console.log(`API listening on 127.0.0.1:${server.address().port}`));
const maintenance = setInterval(() => {
  ensureMemory().catch(error => console.error('Memory check failed:', error.message));
  try {
    qqBookkeeping?.pruneExpired();
  } catch (error) {
    console.warn('QQ bookkeeping draft cleanup:', error.code || error.name);
  }
}, 15000);
maintenance.unref();
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    clearInterval(maintenance);
    for (const controller of speechControllers) controller.abort();
    qq.stop();
    qqBookkeepingBot.stop();
    const imageStopped = imageJobs.stop();
    downloadProxy.close();
    server.close(async () => { await imageStopped; db.close(); process.exit(0); });
  });
}
