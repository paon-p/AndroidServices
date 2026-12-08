import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBroker } from './server.mjs';

const browserToken = 'browser-test-token-abcdefg';
const agentToken = 'receiver-test-token-abcdefg';
const offer = { type: 'offer', sdp: 'v=0\r\ns=test-offer\r\n' };
const answer = { type: 'answer', sdp: 'v=0\r\ns=test-answer\r\n' };

async function start(t, options = {}) {
  const webRoot = mkdtempSync(join(tmpdir(), 'webrtc-broker-'));
  for (const name of ['index.html', 'app.js', 'styles.css', 'private.txt']) {
    writeFileSync(join(webRoot, name), name);
  }
  const server = createBroker({ browserToken, agentToken, webRoot, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(webRoot, { recursive: true });
  });
  return (path, { token, json, ...rest } = {}) => fetch(origin + path, {
    ...rest,
    method: json === undefined ? rest.method : 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...rest.headers,
    },
    body: json === undefined ? rest.body : JSON.stringify(json),
  });
}

test('only intended static files and role-specific endpoints are available', async t => {
  const send = await start(t, { stun: 'none' });
  const health = await send('/health');
  assert.deepEqual(await health.json(), { ok: true });
  const page = await send('/');
  assert.equal(await page.text(), 'index.html');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const head = await send('/app.js', { method: 'HEAD' });
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('content-type'), 'text/javascript; charset=utf-8');

  assert.equal((await send('/private.txt')).status, 404);
  assert.equal((await send('/api/upload', { token: browserToken, json: {} })).status, 404);
  assert.equal((await send('/api/config')).status, 401);
  assert.equal((await send('/api/config', { token: agentToken })).status, 401);
  assert.equal((await send('/api/next', { token: browserToken })).status, 401);
  assert.equal((await send('/api/answer', { token: browserToken, json: {} })).status, 401);
  assert.deepEqual(await (await send('/api/config', { token: browserToken })).json(), { iceServers: [] });
});

test('long polling exchanges one offer and answer with distinct tokens', async t => {
  const send = await start(t);
  assert.deepEqual(await (await send('/api/config', { token: browserToken })).json(), {
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  });
  const next = send('/api/next', { token: agentToken });
  const response = send('/api/offer', { token: browserToken, json: offer });
  const incoming = await next;
  assert.equal(incoming.status, 200);
  const { id, offer: forwardedOffer } = await incoming.json();
  assert.deepEqual(forwardedOffer, offer);
  const invalid = await send('/api/answer', { token: agentToken, json: { id, answer: offer } });
  assert.equal(invalid.status, 400);
  assert.equal((await send('/api/answer', { token: agentToken, json: { id, answer } })).status, 204);
  const result = await response;
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), answer);
  assert.equal((await send('/api/answer', { token: agentToken, json: { id, answer } })).status, 404);
});

test('session bounds, expiry, malformed and oversized payloads are handled', async t => {
  const send = await start(t, { offerTimeout: 400, pollTimeout: 40, maxSessions: 1 });
  assert.equal((await send('/api/next', { token: agentToken })).status, 204);
  assert.equal((await send('/api/offer', { token: browserToken, json: { type: 'offer' } })).status, 400);
  assert.equal((await send('/api/offer', {
    token: browserToken,
    json: { ...offer, sdp: offer.sdp + 'a'.repeat(65 * 1024) },
  })).status, 413);

  const first = send('/api/offer', { token: browserToken, json: offer });
  const { id } = await (await send('/api/next', { token: agentToken })).json();
  assert.equal((await send('/api/offer', { token: browserToken, json: offer })).status, 429);
  assert.equal((await first).status, 504);
  assert.equal((await send('/api/answer', { token: agentToken, json: { id, answer } })).status, 404);

  const retry = send('/api/offer', { token: browserToken, json: offer });
  const claimed = await (await send('/api/next', { token: agentToken })).json();
  const remoteError = 'private receiver details';
  assert.equal((await send('/api/answer', { token: agentToken, json: { id: claimed.id, error: remoteError } })).status, 204);
  const failed = await retry;
  assert.equal(failed.status, 502);
  assert.ok(!(await failed.text()).includes(remoteError));
});

test('oversized chunked request receives 413 without crashing the broker', async t => {
  const send = await start(t);
  const health = await send('/health');
  const status = await new Promise((resolve, reject) => {
    const req = request(new URL('/api/offer', health.url), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${browserToken}`,
        'Content-Type': 'application/json',
      },
    }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.write('a'.repeat(33 * 1024));
    req.end('a'.repeat(33 * 1024));
  });
  assert.equal(status, 413);
  assert.equal((await send('/health')).status, 200);
});

test('browser cancellation releases its session and rejects later answers', async t => {
  const send = await start(t, { maxSessions: 1 });
  const controller = new AbortController();
  const canceled = assert.rejects(send('/api/offer', {
    token: browserToken,
    json: offer,
    signal: controller.signal,
  }), { name: 'AbortError' });
  const first = await (await send('/api/next', { token: agentToken })).json();
  controller.abort();
  await canceled;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const controller = new AbortController();
    const pending = send('/api/offer', { token: browserToken, json: offer, signal: controller.signal });
    try {
      const result = await Promise.race([pending, new Promise(resolve => setTimeout(resolve, 25))]);
      if (result?.status === 429) continue;
      assert.equal((await send('/api/answer', {
        token: agentToken,
        json: { id: first.id, answer },
      })).status, 404);
      return;
    } finally {
      controller.abort();
    }
  }
  assert.fail('The canceled session kept occupying the only slot.');
});
