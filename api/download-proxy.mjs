import { lookup } from 'node:dns/promises';
import http from 'node:http';
import { BlockList, connect, isIP } from 'node:net';
import { pipeline } from 'node:stream';

export const downloadProxyPort = 3001;

const reserved = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]
]) reserved.addSubnet(address, bits);
for (const [address, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]
]) reserved.addSubnet(address, bits, 'ipv6');
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

function publicAddress(address) {
  return isIP(address) === 4 ? !reserved.check(address) :
    globalIPv6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

export function publicDownloadUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\]/u.test(value)) return null;
  const target = URL.parse(value);
  if (!target || target.username || target.password || target.port === '0') return null;
  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname) && !publicAddress(hostname)) return null;
  return target;
}

async function resolveAddress(target) {
  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  const addresses = await lookup(hostname, { all: true, order: 'ipv4first' });
  return addresses.find(entry => publicAddress(entry.address))?.address;
}

export function createDownloadProxy() {
  const proxy = http.createServer(async (req, res) => {
    const target = publicDownloadUrl(req.url);
    if (target?.protocol !== 'http:' || !['GET', 'HEAD'].includes(req.method)) {
      return res.writeHead(403).end();
    }
    try {
      const address = await resolveAddress(target);
      if (!address) return res.writeHead(403).end();
      if (res.destroyed) return;
      const headers = { Host: target.host };
      for (const name of ['range', 'if-range', 'accept', 'accept-encoding', 'user-agent']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const upstream = http.request({
        host: address, port: target.port || 80, method: req.method,
        path: target.pathname + target.search, headers, agent: false, timeout: 30000
      }, response => {
        const forwarded = {};
        for (const name of ['content-type', 'content-length', 'content-encoding', 'content-range',
          'content-disposition', 'location', 'accept-ranges', 'last-modified', 'etag']) {
          if (response.headers[name]) forwarded[name] = response.headers[name];
        }
        res.writeHead(response.statusCode, forwarded);
        pipeline(response, res, () => {});
      });
      res.once('close', () => upstream.destroy());
      upstream.on('timeout', () => upstream.destroy(new Error('Download connection timed out')));
      upstream.on('error', () => {
        if (res.headersSent) res.destroy();
        else if (!res.destroyed) res.writeHead(502).end();
      });
      upstream.end();
    } catch {
      if (!res.destroyed) res.writeHead(502).end();
    }
  });

  proxy.on('connect', async (req, client, head) => {
    const reject = status => client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    client.on('error', () => client.destroy());
    if (!/^(?:\[[0-9a-f:.]+\]|[a-z0-9_.-]+):[0-9]{1,5}$/i.test(req.url)) return reject('403 Forbidden');
    const target = publicDownloadUrl(`https://${req.url}`);
    if (!target) return reject('403 Forbidden');
    try {
      const address = await resolveAddress(target);
      if (!address) return reject('403 Forbidden');
      if (client.destroyed) return;
      const upstream = connect({ host: address, port: Number(target.port || 443), timeout: 30000 });
      let connected = false;
      client.on('close', () => upstream.destroy());
      upstream.on('timeout', () => upstream.destroy(new Error('Download connection timed out')));
      upstream.on('error', () => {
        if (connected) client.destroy();
        else if (!client.destroyed) reject('502 Bad Gateway');
      });
      upstream.on('connect', () => {
        connected = true;
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    } catch {
      if (!client.destroyed) reject('502 Bad Gateway');
    }
  });
  proxy.maxConnections = 48;
  return proxy;
}
