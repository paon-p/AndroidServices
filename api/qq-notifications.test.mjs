import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createQqAssistant } from './qq-assistant.mjs';
import { createQqNotifications } from './qq-notifications.mjs';

class TestQqSocket extends EventTarget {
  static OPEN = 1;
  readyState = 1;

  send() {}

  close() {
    this.dispatchEvent(Object.assign(new Event('close'), { code: 1000 }));
  }

  receive(openid, content, id = openid, attachments) {
    const data = JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE',
      d: { id, author: { user_openid: openid }, content, attachments } });
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

test('QQ lottery sends each game and issue once across polls and restarts', async context => {
  const root = mkdtempSync(path.join(tmpdir(), 'qq-lottery-'));
  mkdirSync(path.join(root, 'run/qq-events'), { recursive: true });
  const db = new DatabaseSync(':memory:');
  const credentials = { appId: '12345', clientSecret: 'test-secret' };
  const reports = [{ game: 'dlt', issue: '26136', content: '大乐透开奖' },
    { game: 'ssq', issue: '2026137', content: '双色球开奖' }];
  const messages = [];
  const originalSocket = globalThis.WebSocket;
  context.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  globalThis.WebSocket = TestQqSocket;
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = new URL(url).pathname;
    if (route === '/app/getAppAccessToken') return Response.json({ access_token: 'token', expires_in: '7200' });
    if (route === '/gateway') return Response.json({ url: 'wss://api.sgroup.qq.com/websocket' });
    assert.equal(route, '/v2/users/owner/messages');
    messages.push(JSON.parse(options.body));
    return Response.json({ id: 'sent' });
  });
  const start = () => createQqNotifications(root, db, credentials, undefined, {
    readDrawReports: async () => reports
  });
  let notifier = start();
  context.after(() => {
    notifier.stop();
    globalThis.WebSocket = originalSocket;
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await setImmediate();
  db.prepare('INSERT INTO qq_recipient(app_id, openid) VALUES (?, ?)').run(credentials.appId, 'owner');
  notifier.stop();
  notifier = start();
  await setImmediate();
  for (const report of reports) {
    context.mock.timers.tick(4000);
    await setImmediate();
    assert.deepEqual(messages.at(-1), { msg_type: 0, content: report.content });
  }
  notifier.stop();
  reports[0] = { game: 'dlt', issue: '26137', content: '大乐透新一期' };
  notifier = start();
  await setImmediate();
  context.mock.timers.tick(4000);
  await setImmediate();
  context.mock.timers.tick(600000);
  await setImmediate();
  context.mock.timers.tick(4000);
  await setImmediate();
  assert.deepEqual(messages.map(message => message.content), ['大乐透开奖', '双色球开奖', '大乐透新一期']);
});

test('QQ authorizes and deduplicates private requests and retries image delivery', async context => {
  const root = mkdtempSync(path.join(tmpdir(), 'qq-notifications-'));
  mkdirSync(path.join(root, 'run/qq-events'), { recursive: true });
  const db = new DatabaseSync(':memory:');
  const credentials = { appId: '12345', clientSecret: 'synthetic-key-for-local-test' };
  const originalSocket = globalThis.WebSocket;
  const messages = [];
  const requests = [];
  let socket;
  let uploadAttempts = 0;
  let processing;
  context.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  globalThis.WebSocket = class extends TestQqSocket {
    constructor() {
      super();
      socket = this;
    }
  };
  const png = Buffer.from([137, 80, 78, 71]);
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = new URL(url).pathname;
    const body = options.body && JSON.parse(options.body);
    const success = result => Response.json(result);
    if (route === '/app/getAppAccessToken') {
      assert.deepEqual(body, credentials);
      return success({ access_token: 'test-token', expires_in: '7200' });
    }
    assert.equal(options.headers.Authorization, 'QQBot test-token');
    if (route === '/gateway') return success({ url: 'wss://api.sgroup.qq.com/websocket' });
    assert.match(route, /^\/v2\/users\/owner\/(?:files|messages)$/);
    if (route.endsWith('/files')) {
      assert.deepEqual(body, {
        file_type: 1, file_name: 'generated.png', file_data: png.toString('base64'), srv_send_msg: false
      });
      if (++uploadAttempts === 1) return Response.json({}, { status: 503 });
      return success({ file_info: 'test-file-info' });
    }
    messages.push(body);
    return success({ id: 'sent' });
  });
  const assistant = createQqAssistant({});
  const notifier = createQqNotifications(root, db, credentials, (content, delivery) => {
    if (content === '帮助') return assistant(content, delivery);
    requests.push({ content, delivery });
    processing = Promise.withResolvers();
    return processing.promise;
  });
  context.after(() => {
    notifier.stop();
    globalThis.WebSocket = originalSocket;
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await setImmediate();
  const pairingCode = 'Binding12345';
  const digest = createHash('sha256').update(pairingCode).digest('hex');
  db.prepare('INSERT INTO qq_recipient(app_id, code_hash, code_expires) VALUES (?, ?, ?)').run(
    credentials.appId, digest, Date.now() + 60000);
  const queued = db.prepare('SELECT count(*) AS total FROM qq_outbox');
  notifier.notify('图像生成完成', png);
  assert.equal(queued.get().total, 0);

  socket.receive('other', '绑定 wrong1234567');
  socket.receive('owner', `绑定 ${pairingCode}`);
  await setImmediate();
  socket.receive('other', `绑定 ${pairingCode}`);
  assert.equal(db.prepare('SELECT openid FROM qq_recipient').get().openid, 'owner');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].msg_id, undefined);

  notifier.notify('图像生成完成', png);
  context.mock.timers.tick(4000);
  await setImmediate();
  assert.deepEqual(messages[1], { msg_type: 0, content: '图像生成完成' });
  context.mock.timers.tick(4000);
  await setImmediate();
  assert.equal(uploadAttempts, 1);
  assert.equal(queued.get().total, 1);

  context.mock.timers.tick(16000);
  await setImmediate();
  assert.equal(uploadAttempts, 2);
  assert.equal(queued.get().total, 0);
  assert.deepEqual(messages.slice(2), [{ msg_type: 7, media: { file_info: 'test-file-info' } }]);

  socket.receive('other', '帮我画一只猫', 'unauthorized');
  socket.receive('owner', `绑定 ${pairingCode}`, 'replayed-code');
  assert.equal(requests.length, 0);
  socket.receive('owner', '帮我画一只猫', 'first');
  socket.receive('owner', '帮我画一只猫', 'first');
  socket.receive('owner', '解释一下 HTTPS', 'busy');
  await setImmediate();
  assert.deepEqual(requests.map(({ content }) => content), ['帮我画一只猫']);
  assert.deepEqual(messages[3], {
    msg_type: 0, content: '还有一条 QQ 请求在处理，请稍后重试。', msg_id: 'busy', msg_seq: 1
  });
  socket.receive('other', '帮助', 'unauthorized-help');
  socket.receive('owner', '帮助', 'help');
  await setImmediate();
  assert.equal(messages.length, 5);
  assert.equal(messages[4].msg_id, 'help');
  assert.match(messages[4].content, /彩票预测/);
  assert.deepEqual(requests.map(({ content }) => content), ['帮我画一只猫']);
  processing.resolve('生图任务 #7 已开始。');
  await setImmediate();
  assert.deepEqual(messages[5], {
    msg_type: 0, content: '生图任务 #7 已开始。', msg_id: 'first', msg_seq: 1
  });
  assert.equal(requests[0].delivery.isCurrent(), true);
  db.prepare('UPDATE qq_recipient SET bound_at = bound_at + 1').run();
  context.mock.timers.tick(1);
  assert.equal(requests[0].delivery.isCurrent(), false);
  requests[0].delivery.notify('原绑定提交的图片', png);
  assert.equal(queued.get().total, 0);

  const attachments = [{ content_type: 'image/png', url: 'multimedia.nt.qq.com.cn/download' }];
  socket.receive('other', undefined, 'other-image', attachments);
  assert.equal(requests.length, 1);
  socket.receive('owner', undefined, 'receipt-image', attachments);
  socket.receive('owner', undefined, 'receipt-image', attachments);
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].content, '');
  assert.deepEqual(requests[1].delivery.attachments, attachments);
  assert.equal(requests[1].delivery.messageId, 'receipt-image');
  assert.equal(requests[1].delivery.binding.openid, 'owner');
  processing.resolve(['截图译文第一段', '截图译文第二段']);
  await setImmediate();
  assert.deepEqual(messages.at(-1), {
    msg_type: 0, content: '截图译文第一段', msg_id: 'receipt-image', msg_seq: 1
  });
  context.mock.timers.tick(4000);
  await setImmediate();
  assert.deepEqual(messages.at(-1), {
    msg_type: 0, content: '截图译文第二段', msg_id: 'receipt-image', msg_seq: 2
  });
});

test('QQ bots isolate binding and replies and only the assistant consumes completion events', async context => {
  const root = mkdtempSync(path.join(tmpdir(), 'qq-bots-'));
  const directory = path.join(root, 'run/qq-events');
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(':memory:');
  const sockets = new Map();
  const messages = [];
  const requests = [];
  const assistantId = '12345';
  const bookkeepingId = '67890';
  const originalSocket = globalThis.WebSocket;
  context.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  globalThis.WebSocket = class extends TestQqSocket {
    constructor(url) {
      super();
      sockets.set(url.searchParams.get('app'), this);
    }
  };
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = new URL(url).pathname;
    const body = options.body && JSON.parse(options.body);
    if (route === '/app/getAppAccessToken') {
      return Response.json({ access_token: body.appId, expires_in: '7200' });
    }
    const appId = options.headers.Authorization.slice('QQBot '.length);
    if (route === '/gateway') return Response.json({ url: `wss://api.sgroup.qq.com/websocket?app=${appId}` });
    messages.push({ appId, route, body });
    return Response.json({ id: 'sent' });
  });
  const answer = async (_content, { binding }) => {
    requests.push(binding);
    return '已收到';
  };
  const assistant = createQqNotifications(root, db, { appId: assistantId, clientSecret: 'test-assistant' }, answer);
  const bookkeeping = createQqNotifications(root, db, { appId: bookkeepingId, clientSecret: 'test-bookkeeping' }, answer,
    { bookkeepingOnly: true });
  context.after(() => {
    assistant.stop();
    bookkeeping.stop();
    globalThis.WebSocket = originalSocket;
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await setImmediate();
  db.prepare('INSERT INTO qq_recipient(app_id, openid, bound_at) VALUES (?, ?, ?)').run(assistantId, 'assistant-owner', Date.now());
  const pairingCode = 'Binding12345';
  const hash = createHash('sha256').update(pairingCode).digest('hex');
  db.prepare('INSERT INTO qq_recipient(app_id, code_hash, code_expires) VALUES (?, ?, ?)').run(
    bookkeepingId, hash, Date.now() + 60000);
  const event = path.join(directory, 'download-0123456789abcdef');
  writeFileSync(event, '');
  const general = sockets.get(assistantId);
  const dedicated = sockets.get(bookkeepingId);
  general.receive('other', `绑定 ${pairingCode}`, 'wrong-bot');
  dedicated.receive('receipt-owner', `绑定 ${pairingCode}`, 'bind-receipt');
  await setImmediate();
  assert.equal(existsSync(event), true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].appId, bookkeepingId);
  assert.equal(messages[0].route, '/v2/users/receipt-owner/messages');
  assert.equal(messages[0].body.msg_id, 'bind-receipt');
  assert.match(messages[0].body.content, /记账已绑定/);

  dedicated.receive('assistant-owner', '记账', 'unauthorized');
  general.receive('receipt-owner', '你好', 'unauthorized');
  context.mock.timers.tick(4000);
  await setImmediate();
  assert.deepEqual(requests, []);
  assert.equal(existsSync(event), false);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].appId, assistantId);
  assert.equal(messages[1].route, '/v2/users/assistant-owner/messages');
  assert.match(messages[1].body.content, /下载任务已完成/);

  dedicated.receive('receipt-owner', '记账', 'shared-message-id');
  general.receive('assistant-owner', '你好', 'shared-message-id');
  await setImmediate();
  assert.deepEqual(requests.map(({ appId, openid }) => [appId, openid]), [
    [bookkeepingId, 'receipt-owner'], [assistantId, 'assistant-owner']
  ]);
});
