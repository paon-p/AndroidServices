import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAccounts } from './accounts.mjs';
import { createImageJobs } from './image-jobs.mjs';
import { ImageError } from './image.mjs';

const admin = { admin: true, username: 'admin' };
const settings = {
  prompt: 'watercolor mountains', model: 'lightning', modelName: 'SDXL-Lightning',
  width: 512, height: 512, autoTranslate: false
};

function database(context) {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  return { db, accounts: createAccounts(db, admin.username, 'test-owner-secret') };
}

test('active progress and completed PNGs remain private to their account', async context => {
  const { db, accounts } = database(context);
  const member = await accounts.create({ username: 'member', secret: 'test-member-secret', permissions: ['ai'] });
  const completed = Promise.withResolvers();
  const png = Buffer.from('test image bytes');
  const notices = [];
  const jobs = createImageJobs(db, async (input, _signal, { onQueued, onStart, onProgress }) => {
    onQueued(input);
    onStart();
    onProgress({ phase: 'sampling', completed: 2, total: 4 });
    return completed.promise;
  }, (...notice) => notices.push(notice));
  const { id } = await jobs.start(member, settings);
  const { active, history } = jobs.list(member);
  assert.deepEqual(history, []);
  assert.equal(active.id, id);
  assert.equal(active.completed, 2);
  assert.equal(active.total, 4);
  assert.ok(active.elapsedMs >= 0);
  assert.equal(jobs.list(admin).active, null);
  assert.throws(() => jobs.get(admin, id), { status: 404 });
  assert.throws(() => jobs.cancel(admin, id), { status: 404 });
  assert.throws(() => jobs.discard(member, id), { status: 409 });

  completed.resolve(png);
  await setImmediate();
  assert.deepEqual(notices, []);
  const restored = createImageJobs(db, async () => assert.fail('Unexpected generation'));
  const [entry] = restored.list(member).history;
  assert.equal(entry.id, id);
  assert.equal(entry.prompt, settings.prompt);
  assert.equal(entry.autoTranslate, false);
  assert.equal(entry.state, 'succeeded');
  assert.ok(entry.elapsedMs >= active.elapsedMs);
  assert.deepEqual(Buffer.from(restored.image(member, id)), png);
  assert.throws(() => restored.image(admin, id), { status: 404 });
  assert.deepEqual(restored.list(admin).history, []);
  accounts.deleteAccount(member.username);
  assert.deepEqual(restored.list(member).history, []);
  assert.throws(() => restored.image(member, id), { status: 404 });
});

test('failed and canceled jobs record their outcome while rejected submissions create no history', async context => {
  const { db } = database(context);
  const notices = [];
  const result = Buffer.from('generated image');
  const jobs = createImageJobs(db, async (input, signal, { onQueued, onStart }) => {
    if (!input) throw new ImageError(400, 'Invalid image input');
    onQueued(settings);
    onStart();
    if (input === 'failure') throw new ImageError(503, 'Insufficient memory');
    if (input === 'success') return result;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  }, (...notice) => notices.push(notice));
  await assert.rejects(jobs.start(admin, null), { status: 400 });
  assert.deepEqual(jobs.list(admin).history, []);

  const { id: failed } = await jobs.start(admin, 'failure');
  await setImmediate();
  assert.equal(jobs.get(admin, failed).state, 'failed');
  assert.equal(jobs.get(admin, failed).error, 'Insufficient memory');
  const { id: canceled } = await jobs.start(admin, settings);
  jobs.cancel(admin, canceled);
  assert.equal(jobs.get(admin, canceled).state, 'cancelling');
  await setImmediate();
  assert.equal(jobs.get(admin, canceled).state, 'canceled');
  assert.throws(() => jobs.image(admin, canceled), { status: 404 });
  jobs.discard(admin, canceled);
  assert.deepEqual(jobs.list(admin).history.map(entry => entry.id), [failed]);
  assert.deepEqual(notices, []);

  const { id } = await jobs.start(admin, 'success');
  await setImmediate();
  assert.equal(notices.length, 1);
  assert.match(notices[0][0], new RegExp(`生图任务 #${id} 已完成`));
  assert.deepEqual(notices[0][1], result);
});

test('old history survives the upgrade and reference images stay private', async context => {
  const { db, accounts } = database(context);
  const member = await accounts.create({ username: 'member', secret: 'test-member-secret', permissions: ['ai'] });
  const result = Buffer.from('test image bytes');
  const original = createImageJobs(db, async (input, _signal, { onQueued, onStart }) => {
    onQueued(input);
    onStart();
    return result;
  });
  const { id: legacy } = await original.start(member, settings);
  await original.stop();
  db.exec('ALTER TABLE image_jobs DROP COLUMN strength; ALTER TABLE image_jobs DROP COLUMN reference_png');

  const reference = Buffer.from('test reference bytes');
  const jobs = createImageJobs(db, async (input, _signal, { onQueued, onStart }) => {
    onQueued(input, reference);
    onStart();
    return result;
  });
  const { id } = await jobs.start(member, { ...settings, model: 'turbo', modelName: 'SD-Turbo', strength: 0.65 });
  await setImmediate();
  assert.equal(jobs.get(member, legacy).strength, null);
  assert.deepEqual(Buffer.from(jobs.image(member, legacy)), result);
  assert.throws(() => jobs.reference(member, legacy), { status: 404 });
  const [entry] = jobs.list(member).history;
  assert.equal(entry.strength, 0.65);
  assert.equal(entry.reference, undefined);
  assert.deepEqual(Buffer.from(jobs.reference(member, id)), reference);
  assert.throws(() => jobs.reference(admin, id), { status: 404 });
  jobs.discard(member, id);
  assert.throws(() => jobs.reference(member, id), { status: 404 });
});
