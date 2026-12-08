import { ImageError } from './image.mjs';

const pageSize = 8;
const fields = `id, prompt, model, model_name AS modelName, width, height, auto_translate AS autoTranslate,
  strength, started_at AS startedAt, elapsed_ms AS elapsedMs, state, error`;
const ownerOf = account => account.admin ? null : account.username;
const notFound = () => new ImageError(404, '找不到该生图记录。');

export function createImageJobs(db, generateImage, notify = () => {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS image_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT REFERENCES accounts(username) ON DELETE CASCADE,
      prompt TEXT NOT NULL,
      model TEXT NOT NULL,
      model_name TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      auto_translate INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      elapsed_ms INTEGER,
      state TEXT NOT NULL CHECK(state IN ('running', 'succeeded', 'failed', 'canceled')),
      error TEXT,
      png BLOB,
      strength REAL,
      reference_png BLOB
    ) STRICT;
    CREATE INDEX IF NOT EXISTS image_jobs_username_id ON image_jobs(username, id DESC);
    UPDATE image_jobs SET state = 'failed', error = '服务已重启，生图任务中断。' WHERE state = 'running';
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(image_jobs)').all().map(column => column.name));
  if (!columns.has('strength')) db.exec('ALTER TABLE image_jobs ADD COLUMN strength REAL');
  if (!columns.has('reference_png')) db.exec('ALTER TABLE image_jobs ADD COLUMN reference_png BLOB');

  const insert = db.prepare(`INSERT INTO image_jobs
    (username, prompt, model, model_name, width, height, auto_translate, strength, reference_png, started_at, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running')`);
  const finish = db.prepare('UPDATE image_jobs SET state = ?, elapsed_ms = ?, error = ?, png = ? WHERE id = ?');
  const markStarted = db.prepare('UPDATE image_jobs SET started_at = ? WHERE id = ?');
  const find = db.prepare(`SELECT ${fields} FROM image_jobs WHERE username IS ? AND id = ?`);
  const recent = db.prepare(`SELECT ${fields} FROM image_jobs
    WHERE username IS ? AND id < ? AND state <> 'running' ORDER BY id DESC LIMIT ?`);
  const readPng = db.prepare(`SELECT png FROM image_jobs WHERE username IS ? AND id = ? AND state = 'succeeded'`);
  const readReference = db.prepare('SELECT reference_png AS png FROM image_jobs WHERE username IS ? AND id = ?');
  const remove = db.prepare('DELETE FROM image_jobs WHERE username IS ? AND id = ?');
  const executions = new Map();
  const tasks = new Map();
  const shutdown = new ImageError(503, '生图服务正在重启，任务已中断。');
  let stopping = false;

  function view(row) {
    const record = { ...row, autoTranslate: Boolean(row.autoTranslate) };
    if (record.state !== 'running') return record;
    const task = tasks.get(record.id);
    if (!task) {
      return { ...record, state: 'failed', error: '生图任务中断，未能保存结果。' };
    }
    const now = performance.now();
    if (task.started === null) {
      const waiting = [...tasks.values()].filter(entry => entry.started === null && !entry.controller.signal.aborted);
      return {
        ...record,
        state: task.controller.signal.aborted ? 'cancelling' : 'queued',
        queuePosition: waiting.indexOf(task) + 1,
        queuedMs: Math.round(now - task.submitted)
      };
    }
    return {
      ...record,
      ...task.progress,
      state: task.controller.signal.aborted ? 'cancelling' : 'running',
      elapsedMs: Math.round(now - task.started),
      phaseElapsedMs: Math.round(now - task.updated)
    };
  }

  function get(account, id) {
    const row = find.get(ownerOf(account), id);
    if (!row) throw notFound();
    return view(row);
  }

  async function start(account, input, { onComplete } = {}) {
    if (stopping) throw shutdown;
    const controller = new AbortController();
    const ready = Promise.withResolvers();
    const owner = ownerOf(account);
    let task;

    function complete(state, error = null, png = null) {
      if (controller.signal.aborted) {
        const interrupted = controller.signal.reason === shutdown;
        state = interrupted ? 'failed' : 'canceled';
        error = interrupted ? shutdown.message : null;
        png = null;
      }
      const elapsedMs = task.started === null ? null : Math.round(performance.now() - task.started);
      finish.run(state, elapsedMs, error, png, task.id);
      if (onComplete) {
        onComplete({ id: task.id, state, elapsedMs, error }, png);
      } else if (account.admin && state === 'succeeded') {
        notify(`生图任务 #${task.id} 已完成，用时 ${Math.round(elapsedMs / 1000)} 秒。`, png);
      }
    }

    const execution = generateImage(input, controller.signal, {
      onQueued(settings, reference = null) {
        const { prompt, model, modelName, width, height, autoTranslate, strength = null } = settings;
        const { lastInsertRowid: id } = insert.run(owner, prompt, model, modelName, width, height,
          Number(autoTranslate), strength, reference, Date.now());
        task = { id, owner, controller, submitted: performance.now(), started: null };
        tasks.set(id, task);
        ready.resolve(id);
      },
      onStart() {
        if (!find.get(owner, task.id)) throw new ImageError(404, '生图账号已删除。');
        markStarted.run(Date.now(), task.id);
        task.started = task.updated = performance.now();
        task.progress = { phase: 'preparing' };
      },
      onProgress(progress) {
        task.progress = progress;
        task.updated = performance.now();
      }
    }).then(png => complete('succeeded', null, png)).catch(error => {
      if (!task) return ready.reject(error);
      if (!controller.signal.aborted && !(error instanceof ImageError)) {
        console.error('Image job failed:', task.id, error.code || error.name);
      }
      complete('failed', error instanceof ImageError ? error.message : '生图或保存失败，请稍后重试。');
    }).catch(error => {
      console.error('Image job record update failed:', task?.id, error.code || error.name);
    }).finally(() => {
      executions.delete(controller);
      if (task) tasks.delete(task.id);
    });
    executions.set(controller, execution);
    return get(account, await ready.promise);
  }

  function list(account, before = null) {
    if (before !== null && !/^[1-9]\d{0,14}$/.test(before)) throw new ImageError(400, '历史记录页码无效。');
    const owner = ownerOf(account);
    let active = null;
    const queued = [];
    for (const task of tasks.values()) {
      if (task.owner !== owner) continue;
      const row = find.get(owner, task.id);
      if (row?.state !== 'running') continue;
      if (task.started === null) queued.push(view(row));
      else active = view(row);
    }
    const history = recent.all(owner, Number(before ?? Number.MAX_SAFE_INTEGER), pageSize + 1);
    const nextBefore = history.length > pageSize ? history[pageSize - 1].id : null;
    return { active, queued, history: history.slice(0, pageSize).map(view), nextBefore };
  }

  function image(account, id) {
    const row = readPng.get(ownerOf(account), id);
    if (!row) throw notFound();
    return row.png;
  }

  function reference(account, id) {
    const row = readReference.get(ownerOf(account), id);
    if (!row?.png) throw notFound();
    return row.png;
  }

  function cancel(account, id) {
    const record = get(account, id);
    if (record.state === 'running' || record.state === 'queued') tasks.get(id).controller.abort();
  }

  function discard(account, id) {
    const record = get(account, id);
    if (record.state === 'running' || record.state === 'queued' || record.state === 'cancelling') {
      throw new ImageError(409, '请等待任务结束后再删除记录。');
    }
    remove.run(ownerOf(account), id);
  }

  function stop() {
    stopping = true;
    for (const controller of executions.keys()) controller.abort(shutdown);
    return Promise.allSettled(executions.values());
  }

  return { start, get, list, image, reference, cancel, discard, stop };
}
