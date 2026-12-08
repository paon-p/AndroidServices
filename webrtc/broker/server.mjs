import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const bodyLimit = 64 * 1024;
const sdpLimit = 48 * 1024;
const assetPaths = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function hash(value) {
  return createHash('sha256').update(value).digest();
}

function validateToken(token) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]{24,256}$/.test(token)) {
    throw new Error('Token files must contain 24–256 printable ASCII characters without spaces.');
  }
  return hash(token);
}

function authorized(req, digest) {
  const match = /^Bearer ([\x21-\x7e]{24,256})$/i.exec(req.headers.authorization ?? '');
  return match !== null && timingSafeEqual(hash(match[1]), digest);
}

function reply(res, status, body, contentType = 'application/json; charset=utf-8', head = false) {
  if (res.destroyed || res.writableEnded) return;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', data.length);
  res.writeHead(status).end(head ? undefined : data);
}

async function readJson(req, res) {
  if (Number(req.headers['content-length']) > bodyLimit) {
    res.setHeader('Connection', 'close');
    throw new RequestError(413, '信令请求过大。');
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    res.setHeader('Connection', 'close');
    throw new RequestError(415, '信令请求需要 JSON。');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) {
      res.setHeader('Connection', 'close');
      throw new RequestError(413, '信令请求过大。');
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RequestError(400, '无效的信令 JSON。');
  }
}

function description(value, type) {
  if (value?.type !== type || typeof value.sdp !== 'string' ||
      !/^v=0\r?\n/.test(value.sdp) || Buffer.byteLength(value.sdp) > sdpLimit) {
    throw new RequestError(400, '无效的连接说明。');
  }
  return { type, sdp: value.sdp };
}

export function createBroker({
  browserToken,
  agentToken,
  webRoot = fileURLToPath(new URL('../browser/', import.meta.url)),
  stun = 'stun:stun.l.google.com:19302',
  offerTimeout = 40_000,
  pollTimeout = 15_000,
  maxSessions = 4,
} = {}) {
  const browserDigest = validateToken(browserToken);
  const agentDigest = validateToken(agentToken);
  if (timingSafeEqual(browserDigest, agentDigest)) throw new Error('Browser and receiver tokens must differ.');
  if (stun !== 'none' && !/^stuns?:[^/\s][^\s]*$/.test(stun)) throw new Error('Use a STUN URL or none.');
  const iceServers = stun === 'none' ? [] : [{ urls: stun }];
  const assets = new Map([...assetPaths].map(([route, [name, contentType]]) => [
    route, { data: readFileSync(join(webRoot, name)), contentType },
  ]));
  const sessions = new Map();
  let poll = null;

  function finishSession(id, status, body) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    reply(session.res, status, body);
  }

  function finishPoll(session) {
    if (!poll) return;
    const pending = poll;
    poll = null;
    clearTimeout(pending.timer);
    if (!session) {
      reply(pending.res, 204);
      return;
    }
    if (pending.res.destroyed) return;
    session.claimed = true;
    reply(pending.res, 200, { id: session.id, offer: session.offer });
  }

  const server = createServer({
    maxHeaderSize: 8 * 1024,
    headersTimeout: 10_000,
    requestTimeout: 15_000,
    keepAliveTimeout: 5_000,
    connectionsCheckingInterval: 1000,
  }, async (req, res) => {
    try {
      const { method, url } = req;
      const head = method === 'HEAD';
      if (method === 'GET' || head) {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
          res.setHeader('Connection', 'close');
          throw new RequestError(400, '此请求无需正文。');
        }
        if (url === '/health') {
          reply(res, 200, { ok: true }, undefined, head);
          return;
        }
        const asset = assets.get(url);
        if (asset) {
          reply(res, 200, asset.data, asset.contentType, head);
          return;
        }
      }

      if ((method === 'GET' && url === '/api/config') ||
          (method === 'POST' && url === '/api/offer')) {
        if (!authorized(req, browserDigest)) {
          res.setHeader('Connection', 'close');
          throw new RequestError(401, '访问令牌无效。');
        }
        if (method === 'GET') {
          reply(res, 200, { iceServers });
          return;
        }
        if (sessions.size >= maxSessions) {
          res.setHeader('Connection', 'close');
          throw new RequestError(429, '当前连接请求较多，请稍后重试。');
        }
        const offer = description(await readJson(req, res), 'offer');
        if (res.destroyed) return;
        if (sessions.size >= maxSessions) throw new RequestError(429, '当前连接请求较多，请稍后重试。');
        const id = randomUUID();
        const timer = setTimeout(() => finishSession(id, 504, { error: '等待 Android 应答超时。' }), offerTimeout);
        const session = { id, offer, res, timer, claimed: false };
        sessions.set(id, session);
        res.once('close', () => {
          clearTimeout(timer);
          sessions.delete(id);
        });
        finishPoll(session);
        return;
      }

      if ((method === 'GET' && url === '/api/next') ||
          (method === 'POST' && url === '/api/answer')) {
        if (!authorized(req, agentDigest)) {
          res.setHeader('Connection', 'close');
          throw new RequestError(401, '接收端令牌无效。');
        }
        if (method === 'GET') {
          if (poll) throw new RequestError(409, '接收端已在等待。');
          const pending = { res, timer: setTimeout(() => finishPoll(), pollTimeout) };
          poll = pending;
          res.once('close', () => {
            clearTimeout(pending.timer);
            if (poll === pending) poll = null;
          });
          const waiting = [...sessions.values()].find(session => !session.claimed);
          if (waiting) finishPoll(waiting);
          return;
        }

        const body = await readJson(req, res);
        const session = typeof body.id === 'string' ? sessions.get(body.id) : undefined;
        if (!session?.claimed) throw new RequestError(404, '连接请求已失效。');
        if (typeof body.error === 'string' && body.answer === undefined) {
          finishSession(session.id, 502, { error: 'Android 无法建立连接，请稍后重试。' });
        } else {
          const answer = description(body.answer, 'answer');
          finishSession(session.id, 200, answer);
        }
        reply(res, 204);
        return;
      }

      res.setHeader('Connection', 'close');
      reply(res, 404, { error: '找不到此入口。' });
    } catch (error) {
      if (error instanceof RequestError) {
        reply(res, error.status, { error: error.message });
      } else {
        reply(res, 500, { error: '信令服务无法处理此请求。' });
      }
    }
  });
  server.maxConnections = 128;
  server.timeout = 50_000;
  return server;
}

function main() {
  const { values } = parseArgs({
    options: {
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '8787' },
      'web-root': { type: 'string' },
      'browser-token-file': { type: 'string' },
      'agent-token-file': { type: 'string' },
      stun: { type: 'string' },
    },
  });
  const port = Number(values.port);
  if (!/^\d{1,5}$/.test(values.port) || port > 65535) throw new Error('Invalid port.');
  if (!values['browser-token-file'] || !values['agent-token-file']) {
    throw new Error('Provide --browser-token-file and --agent-token-file.');
  }
  const server = createBroker({
    browserToken: readFileSync(values['browser-token-file'], 'utf8').trim(),
    agentToken: readFileSync(values['agent-token-file'], 'utf8').trim(),
    webRoot: values['web-root'],
    stun: values.stun,
  });
  server.listen(port, values.host, () => {
    const address = server.address();
    console.log(`WebRTC signaling listening on ${address.address}:${address.port}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
