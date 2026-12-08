import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createQqClient, maxQqImageBytes, qqErrorLabel, receiveQqMessages } from './qq-client.mjs';
import { imageCommandPattern, isQqHelpCommand } from './qq-assistant.mjs';
import { lotteryCommandPattern } from './qq-lottery.mjs';
import { dueBookkeepingReports } from './qq-bookkeeping-reports.mjs';

const pairLifetime = 60 * 60 * 1000;
const notificationLifetime = 24 * 60 * 60 * 1000;
const retryDelays = [15000, 60000, 300000];
const expiredReplies = new Set([304103, 40034005, 40034026, 40034128]);
const eventName = /^(download-[a-f0-9]{16}|crawler-[a-f0-9]{32})$/;
const hash = value => createHash('sha256').update(value).digest('hex');

function notificationStore(db, appId) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS qq_recipient (
      app_id TEXT PRIMARY KEY,
      openid TEXT,
      bound_at INTEGER NOT NULL DEFAULT 0,
      code_hash TEXT,
      code_expires INTEGER,
      last_delivery TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS qq_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      app_id TEXT NOT NULL,
      openid TEXT NOT NULL,
      event_key TEXT UNIQUE,
      content TEXT,
      image BLOB,
      queued_at INTEGER NOT NULL,
      due_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      reply_to TEXT,
      reply_sequence INTEGER NOT NULL DEFAULT 1
    ) STRICT;
    CREATE TABLE IF NOT EXISTS qq_requests (
      app_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, message_id)
    ) STRICT;
  `);
  const outboxColumns = new Set(db.prepare('PRAGMA table_info(qq_outbox)').all().map(column => column.name));
  if (!outboxColumns.has('reply_to')) {
    db.exec('ALTER TABLE qq_outbox ADD COLUMN reply_to TEXT');
  }
  if (!outboxColumns.has('reply_sequence')) {
    db.exec('ALTER TABLE qq_outbox ADD COLUMN reply_sequence INTEGER NOT NULL DEFAULT 1');
  }
  const settings = db.prepare(`SELECT openid, bound_at AS boundAt, code_expires AS codeExpires,
    last_delivery AS lastDelivery FROM qq_recipient WHERE app_id = ?`);
  const createCode = db.prepare(`INSERT INTO qq_recipient(app_id, code_hash, code_expires) VALUES (?, ?, ?)
    ON CONFLICT(app_id) DO UPDATE SET code_hash = excluded.code_hash, code_expires = excluded.code_expires`);
  const bind = db.prepare(`UPDATE qq_recipient SET openid = ?, bound_at = ?, code_hash = NULL,
    code_expires = NULL, last_delivery = NULL WHERE app_id = ? AND code_hash = ? AND code_expires > ?`);
  const lastDelivery = db.prepare('UPDATE qq_recipient SET last_delivery = ? WHERE app_id = ? AND openid = ? AND bound_at = ?');
  const claim = db.prepare(`INSERT INTO qq_requests(app_id, message_id, received_at)
    SELECT app_id, ?, ? FROM qq_recipient WHERE app_id = ? AND openid = ? AND bound_at = ?
    ON CONFLICT(app_id, message_id) DO NOTHING`);
  const pruneRequests = db.prepare('DELETE FROM qq_requests WHERE received_at < ?');
  const enqueue = db.prepare(`INSERT INTO qq_outbox(app_id, openid, event_key, content, image, queued_at, due_at, reply_to)
    SELECT app_id, openid, ?, ?, ?, ?, ?, ? FROM qq_recipient
    WHERE app_id = ? AND openid IS NOT NULL AND bound_at <= ?
      AND openid = coalesce(?, openid) AND bound_at = coalesce(?, bound_at)
    ON CONFLICT(event_key) DO NOTHING`);
  const prune = db.prepare(`DELETE FROM qq_outbox WHERE queued_at < ? OR NOT EXISTS (
    SELECT 1 FROM qq_recipient WHERE qq_recipient.app_id = qq_outbox.app_id
    AND qq_recipient.openid = qq_outbox.openid AND qq_recipient.bound_at <= qq_outbox.queued_at)`);
  const enqueueReplies = db.prepare(`INSERT INTO qq_outbox(app_id, openid, content, queued_at, due_at, reply_to, reply_sequence)
    SELECT app_id, openid, value, ?, ?, ?, key + 1 FROM qq_recipient, json_each(?)
    WHERE app_id = ? AND openid = ? AND bound_at = ? ORDER BY key`);
  const pending = db.prepare(`SELECT next.id, next.openid, next.content, next.image IS NOT NULL AS hasImage, next.attempts,
    next.reply_to AS replyTo, next.reply_sequence AS replySequence FROM qq_outbox AS next
    WHERE next.app_id = ? AND next.due_at <= ? AND NOT EXISTS (
      SELECT 1 FROM qq_outbox AS earlier WHERE earlier.app_id = next.app_id AND earlier.openid = next.openid
      AND earlier.reply_to = next.reply_to AND earlier.reply_sequence < next.reply_sequence
    ) ORDER BY next.id LIMIT 1`);
  const image = db.prepare('SELECT image FROM qq_outbox WHERE id = ?');
  const markTextSent = db.prepare('UPDATE qq_outbox SET content = NULL, attempts = 0, due_at = ? WHERE id = ?');
  const reschedule = db.prepare('UPDATE qq_outbox SET attempts = attempts + 1, due_at = ? WHERE id = ?');
  const rescheduleProactive = db.prepare('UPDATE qq_outbox SET reply_to = NULL, due_at = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM qq_outbox WHERE id = ?');
  return {
    settings: () => settings.get(appId),
    newCode(now) {
      const code = randomBytes(9).toString('base64url');
      createCode.run(appId, hash(code), now + pairLifetime);
      return code;
    },
    bind: (openid, code, now) => bind.run(openid, now, appId, hash(code), now).changes === 1,
    claim: (id, now, binding) => claim.run(id, now, appId, binding.openid, binding.boundAt).changes === 1,
    recordDelivery: (binding, result) => lastDelivery.run(result, appId, binding.openid, binding.boundAt),
    enqueue(content, attachment, now, eventKey = null, { binding, replyTo = null } = {}) {
      return enqueue.run(eventKey, content, attachment, now, now, replyTo, appId, now,
        binding?.openid ?? null, binding?.boundAt ?? null);
    },
    enqueueReplies(parts, now, binding, replyTo) {
      return enqueueReplies.run(now, now, replyTo, JSON.stringify(parts), appId, binding.openid, binding.boundAt);
    },
    prune(now) {
      const oldest = now - notificationLifetime;
      prune.run(oldest);
      pruneRequests.run(oldest);
    },
    pending: now => pending.get(appId, now),
    image: id => image.get(id)?.image,
    markTextSent: (id, now) => markTextSent.run(now, id),
    reschedule: (id, now) => reschedule.run(now, id),
    rescheduleProactive: (id, now) => rescheduleProactive.run(now, id),
    remove: id => remove.run(id),
    unbind: () => db.prepare('DELETE FROM qq_recipient WHERE app_id = ?').run(appId)
  };
}

function collectEvents(directory, store) {
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (!file.isFile() || !eventName.test(file.name)) continue;
    const target = path.join(directory, file.name);
    const { mtimeMs } = statSync(target);
    if (mtimeMs >= Date.now() - notificationLifetime) {
      const label = file.name.startsWith('download-') ? '下载任务已完成' : '小说抓取已完成';
      const id = file.name.split('-')[1];
      store.enqueue(`${label}（${id}）。`, null, Math.floor(mtimeMs), file.name);
    }
    unlinkSync(target);
  }
}

export function createQqNotifications(root, db, credentials, assistant, {
  bookkeepingOnly = false, readReport, readDrawReports
} = {}) {
  if (!credentials) return { notify() {}, stop() {} };
  const store = notificationStore(db, credentials.appId);
  const directory = path.join(root, 'run/qq-events');
  const controller = new AbortController();
  const { signal } = controller;
  const client = createQqClient(credentials, signal);
  let reportTimer;
  let lotteryTimer;
  let sending = false;
  let testing = false;
  let lastTestMessage;
  let assistantBusy = false;

  function notify(content, image = null, options) {
    if (signal.aborted) return;
    if (image?.length > maxQqImageBytes) {
      image = null;
      content += '\n图片超过 QQ 直传上限，请在网页查看。';
    }
    try {
      const queued = store.enqueue(content, image, Date.now(), null, options);
      if (options?.replyTo && queued.changes) void sendPending();
    } catch (error) {
      console.warn('QQ notification enqueue failed:', error.code || error.name);
    }
  }

  async function sendPending() {
    if (signal.aborted || sending) return;
    sending = true;
    try {
      const now = Date.now();
      store.prune(now);
      if (!bookkeepingOnly) collectEvents(directory, store);
      const pending = store.pending(now);
      if (!pending) return;
      const binding = store.settings();
      if (binding?.openid !== pending.openid) return;
      try {
        if (pending.content) {
          await client.sendText(pending.openid, pending.content, pending.replyTo, pending.replySequence).catch(error => {
            if (!pending.replyTo || error.code !== 40054005) throw error;
          });
        } else await client.sendImage(pending.openid, store.image(pending.id));
        if (signal.aborted) return;
        if (pending.content && pending.hasImage) store.markTextSent(pending.id, Date.now());
        else store.remove(pending.id);
        store.recordDelivery(binding, '发送成功');
        console.log('QQ notification sent:', pending.id);
      } catch (error) {
        if (signal.aborted) return;
        const label = qqErrorLabel(error);
        console.warn('QQ notification failed:', pending.id, label);
        store.recordDelivery(binding, label);
        if (pending.replyTo && expiredReplies.has(error.code)) {
          store.rescheduleProactive(pending.id, Date.now());
        } else if (error.retryable && pending.attempts < retryDelays.length) {
          store.reschedule(pending.id, Date.now() + retryDelays[pending.attempts]);
        } else store.remove(pending.id);
      }
    } catch (error) {
      console.warn('QQ notification queue:', error.code || error.name);
    } finally {
      sending = false;
    }
  }

  async function answerMessage({ id, attachments, timestamp }, content, binding) {
    if (!assistant || (!content && !attachments?.length) || /^(?:绑定|\/bind)(?:\s|$)/i.test(content)) return;
    if (!store.claim(id, Date.now(), binding)) return;
    const reply = text => notify(text, null, { binding, replyTo: id });
    const independent = isQqHelpCommand(content) ||
      (!bookkeepingOnly && (imageCommandPattern.test(content) || lotteryCommandPattern.test(content)));
    if (assistantBusy && !independent) return reply('还有一条 QQ 请求在处理，请稍后重试。');
    if (!independent) assistantBusy = true;
    try {
      const answer = await assistant(content, {
        signal, attachments: Array.isArray(attachments) ? attachments : undefined, timestamp, messageId: id,
        binding: { appId: credentials.appId, openid: binding.openid, boundAt: binding.boundAt },
        isCurrent() {
          if (signal.aborted) return false;
          const current = store.settings();
          return current?.openid === binding.openid && current.boundAt === binding.boundAt;
        },
        notify: (text, image) => notify(text, image, { binding })
      });
      if (Array.isArray(answer)) {
        if (store.enqueueReplies(answer, Date.now(), binding, id).changes) void sendPending();
      } else if (answer) reply(answer);
    } finally {
      if (!independent) assistantBusy = false;
    }
  }

  async function onMessage(message) {
    const openid = message?.author?.user_openid;
    if (typeof openid !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(openid) || message.author.bot ||
        typeof message.id !== 'string' || !message.id) return;
    const content = typeof message.content === 'string' ? message.content.trim() : '';
    const pair = /^(?:绑定|\/bind)\s+([a-z0-9_-]{12})$/i.exec(content);
    const registered = pair && store.bind(openid, pair[1], Date.now());
    if (pair && !registered) return;
    const binding = store.settings();
    if (binding?.openid !== openid) return;
    if (bookkeepingOnly && registered) {
      return notify('QQ 记账已绑定。发送一张小票截图或一笔文字账单开始记账。', null, { binding, replyTo: message.id });
    }
    if (!registered && content !== '通知测试') return answerMessage(message, content, binding);
    if (testing || message.id === lastTestMessage) return;
    testing = true;
    lastTestMessage = message.id;
    try {
      const text = registered ? 'AndroidServices QQ 通知已绑定，可以接收生图和其他耗时任务的通知。' :
        bookkeepingOnly ? 'QQ 记账主动通知测试成功。' : 'AndroidServices QQ 通知测试成功。';
      await client.sendText(openid, text);
      if (!signal.aborted) store.recordDelivery(binding, '发送成功');
    } catch (error) {
      if (signal.aborted) return;
      const label = qqErrorLabel(error);
      store.recordDelivery(binding, label);
      console.warn('QQ notification test:', label);
      const text = registered ? 'QQ 已绑定，主动消息发送失败。' : '主动消息发送失败。';
      await client.sendText(openid, `${text}请检查「允许主动发送」设置，然后发送「通知测试」重试。`, message.id);
    } finally {
      testing = false;
    }
  }

  receiveQqMessages(client, message => {
    onMessage(message).catch(error => {
      if (!signal.aborted) console.warn('QQ notification reply:', qqErrorLabel(error));
    });
  }, signal, bookkeepingOnly ? 'QQ bookkeeping' : 'QQ notifications');
  const timer = setInterval(sendPending, 4000);
  timer.unref();
  if (bookkeepingOnly && readReport) {
    db.exec(`CREATE TABLE IF NOT EXISTS qq_bookkeeping_reports (
      app_id TEXT NOT NULL,
      report_key TEXT NOT NULL,
      PRIMARY KEY (app_id, report_key)
    ) STRICT`);
    const recorded = db.prepare('SELECT 1 FROM qq_bookkeeping_reports WHERE app_id = ? AND report_key = ?');
    const record = db.prepare('INSERT INTO qq_bookkeeping_reports(app_id, report_key) VALUES (?, ?)');
    let preparingReports = false;
    const queueReports = async () => {
      if (signal.aborted || preparingReports) return;
      preparingReports = true;
      try {
        const binding = store.settings();
        if (!binding?.openid) return;
        for (const report of dueBookkeepingReports(Date.now())) {
          if (recorded.get(credentials.appId, report.key)) continue;
          const content = await readReport(report, signal);
          if (signal.aborted) return;
          const now = Date.now();
          if (!dueBookkeepingReports(now).some(current => current.key === report.key)) return;
          db.exec('BEGIN IMMEDIATE');
          try {
            if (!recorded.get(credentials.appId, report.key) &&
                store.enqueue(content, null, now, null, { binding }).changes) {
              record.run(credentials.appId, report.key);
            }
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        }
      } catch (error) {
        if (!signal.aborted) console.warn('QQ bookkeeping report preparation failed:', error.code || error.name);
      } finally {
        preparingReports = false;
      }
    };
    reportTimer = setInterval(queueReports, 60000);
    reportTimer.unref();
    void queueReports();
  }
  if (!bookkeepingOnly && readDrawReports) {
    db.exec(`CREATE TABLE IF NOT EXISTS qq_lottery_reports (
      app_id TEXT NOT NULL,
      game TEXT NOT NULL,
      issue TEXT NOT NULL,
      PRIMARY KEY (app_id, game)
    ) STRICT`);
    const latest = db.prepare('SELECT issue FROM qq_lottery_reports WHERE app_id = ? AND game = ?');
    const record = db.prepare(`INSERT INTO qq_lottery_reports(app_id, game, issue) VALUES (?, ?, ?)
      ON CONFLICT(app_id, game) DO UPDATE SET issue = excluded.issue`);
    let preparingLottery = false;
    const queueDrawReports = async () => {
      if (signal.aborted || preparingLottery) return;
      preparingLottery = true;
      try {
        const binding = store.settings();
        const reports = await readDrawReports(signal);
        if (signal.aborted || !binding?.openid) return;
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const { game, issue, content } of reports) {
            if (issue <= (latest.get(credentials.appId, game)?.issue ?? '')) continue;
            if (store.enqueue(content, null, Date.now(), null, { binding }).changes) {
              record.run(credentials.appId, game, issue);
            }
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      } catch (error) {
        if (!signal.aborted) console.warn('QQ lottery report preparation failed:', error.code || error.name);
      } finally {
        preparingLottery = false;
      }
    };
    lotteryTimer = setInterval(queueDrawReports, 10 * 60_000);
    lotteryTimer.unref();
    void queueDrawReports();
  }
  return {
    notify,
    stop() {
      controller.abort();
      clearInterval(timer);
      clearInterval(reportTimer);
      clearInterval(lotteryTimer);
    }
  };
}

function manageNotifications(action, robot = 'assistant') {
  if (robot !== 'assistant' && robot !== 'bookkeeping') throw new Error('Expected assistant or bookkeeping.');
  const root = process.env.SERVICES_ROOT;
  const { qqRobot, qqBookkeepingRobot } = JSON.parse(readFileSync(path.join(root, 'config/secrets.json'), 'utf8'));
  const credentials = robot === 'bookkeeping' ? qqBookkeepingRobot : qqRobot;
  const label = robot === 'bookkeeping' ? 'QQ 记账' : 'QQ 通知';
  if (!credentials) throw new Error(`The ${robot} QQ robot is not configured on the device.`);
  const db = new DatabaseSync(path.join(root, 'data/db/services.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const store = notificationStore(db, credentials.appId);
    if (action === 'pair') {
      console.log(`绑定 ${store.newCode(Date.now())}`);
    } else if (action === 'unbind') {
      store.unbind();
      store.prune(Date.now());
      console.log(`已解除${label}绑定。`);
    } else if (action === 'status') {
      const binding = store.settings();
      console.log(`${label}${binding?.openid ? '已绑定' : '待绑定'}。`);
      if (binding?.codeExpires > Date.now()) console.log('绑定码有效。');
      if (binding?.lastDelivery) console.log(`最近发送结果：${binding.lastDelivery}`);
    } else throw new Error('Expected pair, unbind or status.');
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  manageNotifications(process.argv[2], process.argv[3]);
}
