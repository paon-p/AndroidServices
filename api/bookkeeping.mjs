import { readFileSync } from 'node:fs';
import path from 'node:path';

export const bookkeepingOrigin = 'http://127.0.0.1:8092';
export const bookkeepingTimezone = 'Asia/Shanghai';
export const bookkeepingOffset = 480;

export class BookkeepingError extends Error {
  constructor(message, rejected = false) {
    super(message);
    this.rejected = rejected;
  }
}

export function readBookkeepingConfig(root) {
  try {
    return JSON.parse(readFileSync(path.join(root, 'config/bookkeeping.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Bookkeeping configuration:', error.code || error.name);
    return null;
  }
}

export function createBookkeepingClient(token, request = fetch) {
  return async function call(endpoint, signal, data) {
    const timeout = AbortSignal.timeout(10000);
    const headers = { Authorization: `Bearer ${token}`, 'X-Timezone-Offset': String(bookkeepingOffset) };
    const multipart = data instanceof FormData;
    if (data !== undefined && !multipart) headers['Content-Type'] = 'application/json';
    let response;
    let body;
    try {
      response = await request(`${bookkeepingOrigin}/api/v1/${endpoint}`, {
        headers, method: data === undefined ? 'GET' : 'POST',
        body: multipart ? data : JSON.stringify(data),
        redirect: 'error', signal: AbortSignal.any([signal, timeout])
      });
      body = await response.json();
    } catch (error) {
      signal.throwIfAborted();
      throw new BookkeepingError('账本暂时无法连接，请稍后重试。', error?.cause?.code === 'ECONNREFUSED');
    }
    if (!response.ok || body?.success !== true) {
      const rejected = response.status < 500 && body?.success === false;
      const status = body?.errorCode;
      throw new BookkeepingError(`账本未能处理请求${Number.isSafeInteger(status) ? `（${status}）` : ''}。`, rejected);
    }
    return body.result;
  };
}
