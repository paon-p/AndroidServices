import { setTimeout as delay } from 'node:timers/promises';

const apiOrigin = 'https://api.bot.qq.com';
const gatewayHosts = new Set(['api.bot.qq.com', 'api.sgroup.qq.com']);
const mediaHosts = new Set([
  'multimedia.nt.qq.com.cn', 'multimedia.nt.qq.com',
  'c2cpicdw.qpic.cn', 'gchat.qpic.cn', 'grouppro.grouppro.qq.com'
]);
const privateMessages = 1 << 25;
const terminalGatewayCodes = new Set([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915]);
export const maxQqImageBytes = 5 * 1024 * 1024;

export class QqImageError extends Error {}

export async function downloadQqImage(attachment, signal, request = fetch) {
  const type = attachment?.content_type;
  if (type && (typeof type !== 'string' || !/^image(?:\/|$)/i.test(type))) {
    throw new QqImageError('请发送一张 JPG 或 PNG 图片。');
  }
  const source = typeof attachment?.url === 'string' ? attachment.url.trim() : '';
  const url = URL.parse(source.includes('://') ? source : `https://${source.replace(/^\/\//, '')}`);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || !mediaHosts.has(url.hostname)) {
    throw new QqImageError('无法读取这张 QQ 图片，请重新发送原图。');
  }
  if (Number(attachment.size) > maxQqImageBytes) {
    throw new QqImageError('图片超过 5 MiB，请裁剪或压缩后再发送。');
  }

  const chunks = [];
  let size = 0;
  try {
    const response = await request(url, {
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new QqImageError('QQ 图片暂时无法下载，请重新发送。');
    }
    if (Number(response.headers.get('content-length')) > maxQqImageBytes) {
      await response.body.cancel();
      throw new QqImageError('图片超过 5 MiB，请裁剪或压缩后再发送。');
    }
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxQqImageBytes) throw new QqImageError('图片超过 5 MiB，请裁剪或压缩后再发送。');
      chunks.push(chunk);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof QqImageError) throw error;
    throw new QqImageError('QQ 图片暂时无法下载，请重新发送。');
  }
  const data = Buffer.concat(chunks, size);
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { data, mime: 'image/png' };
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return { data, mime: 'image/jpeg' };
  throw new QqImageError('请发送一张 JPG 或 PNG 图片。');
}

export class QqApiError extends Error {
  constructor(status, code = 0) {
    super(`QQ HTTP ${status}${code ? ` / ${code}` : ''}`);
    this.status = status;
    this.code = code;
  }

  get retryable() {
    return !this.status || this.status === 429 || this.status >= 500 ||
      [850027, 40034004, 40034100, 40054006, 40054016, 40093001, 50055002].includes(this.code);
  }
}

export function qqErrorLabel(error) {
  return error instanceof QqApiError ? error.message : 'QQ 通知内部错误';
}

export function createQqClient(credentials, signal, request = fetch) {
  let authorization;
  let expiresAt = 0;
  let refreshing;

  async function call(route, data, token) {
    const headers = {};
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = token;
    let response;
    let result;
    try {
      response = await request(apiOrigin + route, {
        method: data === undefined ? 'GET' : 'POST',
        headers,
        body: data === undefined ? undefined : JSON.stringify(data),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
      });
      result = await response.json();
    } catch {
      throw new QqApiError(response?.status ?? 0);
    }
    const code = Number(result?.code || result?.err_code || 0);
    if (!response.ok || code) throw new QqApiError(response.status, code);
    return result;
  }

  async function getAuthorization() {
    if (authorization && Date.now() < expiresAt) return authorization;
    refreshing ??= call('/app/getAppAccessToken', credentials).then(result => {
      const lifetime = Number(result?.expires_in);
      if (typeof result?.access_token !== 'string' || !result.access_token || !(lifetime > 0)) {
        throw new QqApiError(200);
      }
      authorization = `QQBot ${result.access_token}`;
      expiresAt = Date.now() + Math.max(0, lifetime - 60) * 1000;
      return authorization;
    }).finally(() => { refreshing = undefined; });
    return refreshing;
  }

  async function authorizedCall(route, data) {
    const token = await getAuthorization();
    try {
      return await call(route, data, token);
    } catch (error) {
      if (error.status !== 401) throw error;
      if (authorization === token) expiresAt = 0;
      return call(route, data, await getAuthorization());
    }
  }

  async function sendMessage(openid, data) {
    const result = await authorizedCall(`/v2/users/${encodeURIComponent(openid)}/messages`, data);
    if (!result?.id) throw new QqApiError(200);
  }

  async function sendText(openid, content, msgId, sequence = 1) {
    await sendMessage(openid, { msg_type: 0, content, ...(msgId ? { msg_id: msgId, msg_seq: sequence } : {}) });
  }

  async function sendImage(openid, image) {
    const result = await authorizedCall(`/v2/users/${encodeURIComponent(openid)}/files`, {
      file_type: 1, file_name: 'generated.png',
      file_data: Buffer.from(image.buffer, image.byteOffset, image.byteLength).toString('base64'), srv_send_msg: false
    });
    if (!result?.file_info) throw new QqApiError(200);
    await sendMessage(openid, { msg_type: 7, media: { file_info: result.file_info } });
  }

  async function gateway() {
    const result = await authorizedCall('/gateway');
    const url = URL.parse(result?.url);
    if (!url || !gatewayHosts.has(url.hostname) || !url.href.startsWith(`wss://${url.hostname}/`)) {
      throw new QqApiError(200);
    }
    return { url, token: await getAuthorization() };
  }

  return { gateway, sendImage, sendText };
}

function listenToGateway({ url, token }, session, onMessage, signal, onReady) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve(1000);
    const socket = new WebSocket(url);
    const close = () => socket.close();
    const send = (op, data) => socket.send(JSON.stringify({ op, d: data }));
    const handshake = setTimeout(close, 20000);
    let heartbeat;
    let acknowledged = true;
    signal.addEventListener('abort', close, { once: true });
    socket.addEventListener('close', event => {
      clearTimeout(handshake);
      clearInterval(heartbeat);
      signal.removeEventListener('abort', close);
      resolve(event.code);
    }, { once: true });
    socket.addEventListener('message', ({ data }) => {
      if (signal.aborted || socket.readyState !== WebSocket.OPEN) return;
      let payload;
      try { payload = JSON.parse(data); } catch { return; }
      if (Number.isInteger(payload?.s)) session.sequence = payload.s;
      switch (payload?.op) {
        case 10: {
          const period = payload.d?.heartbeat_interval;
          if (heartbeat || !Number.isInteger(period) || period <= 0) return close();
          if (session.id) send(6, { token, session_id: session.id, seq: session.sequence });
          else send(2, { token, intents: privateMessages, shard: [0, 1] });
          heartbeat = setInterval(() => {
            if (socket.readyState !== WebSocket.OPEN) return;
            if (!acknowledged) return close();
            acknowledged = false;
            send(1, session.sequence);
          }, period);
          break;
        }
        case 0:
          if (payload.t === 'READY' || payload.t === 'RESUMED') {
            if (payload.t === 'READY') session.id = payload.d?.session_id;
            clearTimeout(handshake);
            onReady();
          } else if (payload.t === 'C2C_MESSAGE_CREATE') onMessage(payload.d);
          break;
        case 1:
          send(1, session.sequence);
          break;
        case 7:
          close();
          break;
        case 9:
          if (payload.d !== true) Object.assign(session, { id: null, sequence: null });
          close();
          break;
        case 11:
          acknowledged = true;
          break;
      }
    });
  });
}

export async function receiveQqMessages(client, onMessage, signal, label = 'QQ notifications') {
  const session = { id: null, sequence: null };
  let wait = 3000;
  let lastError;
  function report(message) {
    if (message !== lastError) console.warn(message);
    lastError = message;
  }
  while (!signal.aborted) {
    try {
      const gateway = await client.gateway();
      const code = await listenToGateway(gateway, session, onMessage, signal, () => {
        wait = 3000;
        lastError = undefined;
        console.log(`${label} gateway ready`);
      });
      if (signal.aborted) return;
      if ([4006, 4007].includes(code) || (code >= 4900 && code <= 4913)) {
        Object.assign(session, { id: null, sequence: null });
      }
      report(`${label} gateway closed (${code})`);
      if (terminalGatewayCodes.has(code)) return;
    } catch (error) {
      if (signal.aborted) return;
      report(`${label} gateway: ${qqErrorLabel(error)}`);
    }
    await delay(wait, undefined, { signal, ref: false }).catch(() => {});
    wait = Math.min(wait * 2, 60000);
  }
}
