import http from 'node:http';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';

function forwarded(headers) {
  const result = { ...headers };
  for (const name of [
    ...(headers.connection || '').split(',').map(name => name.trim().toLowerCase()),
    'connection', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'
  ]) delete result[name];
  return result;
}

export function proxyService(req, res, port, path, timeout, onComplete) {
  if (res.destroyed) return Promise.resolve();
  const headers = forwarded(req.headers);
  delete headers.authorization;
  delete headers.cookie;
  return new Promise((resolve, reject) => {
    const upstream = http.request({ hostname: '127.0.0.1', port, path, headers, method: req.method, timeout }, response => {
      const headers = forwarded(response.headers);
      if (onComplete && response.statusCode === 200) {
        const streaming = headers['content-type']?.startsWith('text/event-stream');
        let tail = '';
        if (streaming) response.on('data', chunk => { tail = (tail + chunk.subarray(-64).toString('utf8')).slice(-64); });
        res.once('finish', () => {
          if (response.complete && (!streaming || /^data:\s*\[DONE\]\s*$/m.test(tail))) onComplete();
        });
      }
      const html = port === 8091 && req.method === 'GET' && response.statusCode === 200 &&
        headers['content-type']?.startsWith('text/html') && headers['content-encoding'] === 'gzip';
      if (html) {
        delete headers['content-encoding'];
        delete headers['content-length'];
        delete headers.etag;
      }
      res.writeHead(response.statusCode, headers);
      if (html) pipeline(response, createGunzip(), res, () => {});
      else pipeline(response, res, () => {});
    });
    res.once('close', () => {
      upstream.destroy();
      resolve();
    });
    upstream.once('timeout', () => upstream.destroy(new Error('Application connection timed out')));
    upstream.once('error', error => {
      if (res.headersSent || res.destroyed) res.destroy(error);
      else reject(error);
    });
    req.once('error', error => upstream.destroy(error));
    req.pipe(upstream);
  });
}
