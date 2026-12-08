import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { createImageJobs } from './image-jobs.mjs';
import { createImageGenerator, imageOptions, imageReady, readImageProgress } from './image.mjs';
import { createTranslator } from './translation.mjs';

const prompt = '蓝色雪山和红屋顶，水彩插画';
const english = 'Blue snowy mountains and a red roof, watercolor illustration';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAYAAAAGAAQAAAACMvIgSAAAAKElEQVR42u3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAfBlJgAABj+atdQAAAABJRU5ErkJggg==', 'base64');
const referenceImage = `data:image/png;base64,${png.toString('base64')}`;
let root;

async function makeFiles(directory, files) {
  const target = path.join(root, 'data/models', directory);
  await mkdir(target, { recursive: true });
  await Promise.all(files.map(file => writeFile(path.join(target, file), 'fixture', { mode: 0o700 })));
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'android-image-'));
  await makeFiles('sdxl-lightning', ['sd-cli', 'sdxl_lightning_4step.q4_0.gguf', 'taesdxl.safetensors']);
  await makeFiles('comic-diffusion', ['comic-diffusion-V2.safetensors']);
  await makeFiles('anima-turbo', ['anima-turbo-v1.1-Q4_0.gguf', 'Qwen3-0.6B-Base.Q8_0.gguf']);
  await makeFiles('sd-turbo', ['sd_turbo_q4_0.gguf']);
  await makeFiles('hy-mt2', ['Hy-MT2-1.8B-Q4_K_M.gguf']);
});

after(() => rm(root, { recursive: true, force: true }));

function guardedGenerator(events, execute = async () => assert.fail('Unexpected translation')) {
  const ensureMemory = async required => {
    if (required === 2 * 1024 ** 3) {
      events.push('translation memory check');
      return true;
    }
    assert.equal(required, 6 * 1024 ** 3);
    events.push('memory check');
    return false;
  };
  const translator = createTranslator(root, ensureMemory, { execute });
  return createImageGenerator(root, ensureMemory, {
    async acquire(id) {
      events.push(`acquire ${id}`);
      return () => events.push(`release ${id}`);
    },
    isStarting: () => false
  }, translator);
}

test('the model catalog includes installed checkpoints with their default sizes', async () => {
  assert.equal(await imageReady(root), true);
  const options = await imageOptions(root);
  assert.equal(options.dimensionStep, 64);
  assert.deepEqual(options.models.map(({ id, width, height }) => [id, width, height]), [
    ['lightning', 1024, 1024], ['comic', 512, 512], ['turbo', 512, 512]
  ]);
  assert.equal(options.models[0].reference, undefined);
  assert.equal(options.models[2].reference.defaultStrength, 0.5);
});

test('sampling steps arrive without a newline and exclude weight and decoder progress', context => {
  context.mock.method(console, 'log', () => {});
  const events = [];
  const receive = readImageProgress(event => events.push(event));
  receive('\r  |################| 4/4 - 55.00MB/s\x1b[K\n[I] sampling star');
  receive('ted: method=euler, steps=4 --- sample.cpp:42\n');
  receive('\r  |====>           | 1/4 - 50.25s/it - ETA 2m 30s\x1b[');
  receive('K');
  assert.deepEqual(events, [
    { phase: 'sampling', completed: 0, total: 4 },
    { phase: 'sampling', completed: 1, total: 4 }
  ]);
  receive('\r  |========>       | 2/4 - 5.21it/s\x1b[K\r  |================| 4/4 - 51.21s/it\x1b[K\n');
  receive('[I] sampling completed, taking 200.32s --- sample.cpp:78\n');
  receive('\r  |====>           | 1/4 - 2.56s/it\x1b[K');
  assert.deepEqual(events.slice(2), [
    { phase: 'sampling', completed: 2, total: 4 },
    { phase: 'sampling', completed: 4, total: 4 },
    { phase: 'decoding' }
  ]);
});

test('invalid models and dimensions are rejected before acquiring a service', async () => {
  const events = [];
  const generate = guardedGenerator(events);
  for (const settings of [
    { model: 'missing' },
    { width: '512' },
    { width: 513 },
    { model: 'comic', height: 832 },
    { model: 'comic', width: 512, height: 768 }
  ]) {
    await assert.rejects(generate({ prompt: english, ...settings }, new AbortController().signal), { status: 400 });
  }
  assert.deepEqual(events, []);
});

test('missing model components release the image lease and allow a retry with custom dimensions', async () => {
  const events = [];
  const generate = guardedGenerator(events);
  const signal = new AbortController().signal;
  await assert.rejects(generate({ prompt: english, model: 'anime' }, signal),
    { status: 503, message: '所选生图模型尚未安装，请联系管理员。' });
  assert.deepEqual(events, ['acquire image', 'release image']);
  events.length = 0;
  await assert.rejects(generate({ prompt: english, model: 'comic', width: 512, height: 640 }, signal), { status: 503 });
  assert.deepEqual(events, ['acquire image', 'memory check', 'release image']);
});

test('image-to-image validates the PNG, size and strength before creating a job', async () => {
  const events = [];
  const generate = guardedGenerator(events);
  const signal = new AbortController().signal;
  const input = { prompt: english, model: 'turbo', width: 384, height: 384 };
  const damaged = Buffer.from(png);
  damaged[48] ^= 1;
  const data = deflateSync(Buffer.alloc(8 * 384 ** 2 + 2 * 384 + 1));
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write('IDAT', 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const expanded = Buffer.concat([png.subarray(0, 33), chunk, png.subarray(-12)]);
  for (const settings of [
    {},
    { referenceImage: 'data:image/jpeg;base64,AAAA' },
    { referenceImage: `data:image/png;base64,${damaged.toString('base64')}` },
    { referenceImage: `data:image/png;base64,${expanded.toString('base64')}` },
    { referenceImage, width: 512 },
    { referenceImage, strength: '0.5' },
    { referenceImage, strength: 0 },
    { referenceImage, strength: 1 },
    { referenceImage, model: 'comic' }
  ]) {
    await assert.rejects(generate({ ...input, ...settings }, signal), { status: 400 });
  }
  const oversized = `data:image/png;base64,${Buffer.alloc(2 * 1024 ** 2 + 1).toString('base64')}`;
  await assert.rejects(generate({ ...input, referenceImage: oversized }, signal), { status: 413 });
  assert.deepEqual(events, []);
  await assert.rejects(generate({ ...input, referenceImage }, signal, {
    onStart(settings, reference) {
      assert.equal(settings.strength, 0.5);
      assert.deepEqual(reference, png);
      events.push('start');
    }
  }), { status: 503 });
  assert.deepEqual(events, ['acquire image', 'start', 'memory check', 'release image']);
});

test('Chinese prompts use the dedicated translator before the image memory check', async () => {
  const events = [];
  const generate = guardedGenerator(events, async (command, args) => {
    assert.equal(command, 'nice');
    assert.equal(args[2], 'llama-completion');
    assert.equal(args[args.indexOf('--model') + 1], path.join(root, 'data/models/hy-mt2/Hy-MT2-1.8B-Q4_K_M.gguf'));
    assert.ok(args[args.indexOf('--prompt') + 1].endsWith(`\n\n${prompt}`));
    events.push('translate');
    return { stdout: `${english} [end of text]\n\n` };
  });
  await assert.rejects(generate({ prompt }, new AbortController().signal), { status: 503 });
  assert.deepEqual(events, [
    'acquire image', 'translation memory check', 'translate', 'memory check', 'release image'
  ]);
});

test('English prompts and disabled translation skip the translator', async () => {
  for (const input of [{ prompt: english }, { prompt, autoTranslate: false }]) {
    const events = [];
    await assert.rejects(guardedGenerator(events)(input, new AbortController().signal), { status: 503 });
    assert.deepEqual(events, ['acquire image', 'memory check', 'release image']);
  }
});

test('incomplete translations stop the request before image generation', async () => {
  for (const stdout of [`${prompt} [end of text]\n`, `${english}\n`]) {
    const events = [];
    const generate = guardedGenerator(events, async () => ({ stdout }));
    await assert.rejects(generate({ prompt }, new AbortController().signal), { status: 502 });
    assert.deepEqual(events, ['acquire image', 'translation memory check', 'release image']);
  }
});

test('cancelling translation releases the image service before a retry', async () => {
  const events = [];
  const controller = new AbortController();
  const generate = guardedGenerator(events, async (_command, _args, { signal }) => {
    controller.abort();
    signal.throwIfAborted();
  });
  await assert.rejects(generate({ prompt }, controller.signal), { name: 'AbortError' });
  assert.deepEqual(events, ['acquire image', 'translation memory check', 'release image']);
  await assert.rejects(generate({ prompt: english }, new AbortController().signal), { status: 503 });
  assert.deepEqual(events.slice(3), ['acquire image', 'memory check', 'release image']);
});

test('image jobs queue across accounts during prompt translation and drain in order after cancellation', async context => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE accounts (username TEXT PRIMARY KEY); INSERT INTO accounts VALUES ('member')");
  context.after(() => db.close());
  const admin = { admin: true };
  const member = { username: 'member' };
  const translating = Promise.withResolvers();
  const releaseTranslation = Promise.withResolvers();
  const events = [];
  const generator = guardedGenerator(events, async () => {
    translating.resolve();
    await releaseTranslation.promise;
    return { stdout: `${english} [end of text]\n` };
  });
  const jobs = createImageJobs(db, generator);
  const completed = [];
  const options = { onComplete: job => completed.push([job.id, job.state]) };
  const first = await jobs.start(admin, { prompt }, options);
  await translating.promise;
  assert.equal(first.state, 'running');
  const canceled = await jobs.start(member, { prompt: english }, options);
  const second = await jobs.start(admin, { prompt: english }, options);
  const third = await jobs.start(member, { prompt: english }, options);
  assert.equal(canceled.queuePosition, 1);
  assert.equal(second.queuePosition, 2);
  assert.equal(third.queuePosition, 3);
  assert.deepEqual(jobs.list(admin).queued.map(job => job.id), [second.id]);
  assert.throws(() => jobs.cancel(admin, third.id), { status: 404 });
  assert.throws(() => jobs.discard(member, third.id), { status: 409 });
  await assert.rejects(generator({ prompt: english }, new AbortController().signal), { status: 429 });
  jobs.cancel(member, canceled.id);
  assert.equal(jobs.get(member, third.id).queuePosition, 2);
  await setImmediate();
  assert.equal(jobs.get(member, canceled.id).state, 'canceled');
  assert.equal(jobs.get(member, canceled.id).elapsedMs, null);
  assert.deepEqual(events.filter(event => event === 'memory check'), []);
  releaseTranslation.resolve();
  await setImmediate();
  assert.deepEqual(completed, [
    [canceled.id, 'canceled'], [first.id, 'failed'], [second.id, 'failed'], [third.id, 'failed']
  ]);
  assert.equal(events.filter(event => event === 'memory check').length, 3);
  await jobs.stop();
});

test('a full queue rejects extra submissions and shutdown records pending jobs as interrupted', async context => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE accounts (username TEXT PRIMARY KEY)');
  context.after(() => db.close());
  const admin = { admin: true };
  const translation = Promise.withResolvers();
  const activeTranslation = Promise.withResolvers();
  const generator = guardedGenerator([], async () => {
    activeTranslation.resolve();
    return translation.promise;
  });
  const jobs = createImageJobs(db, generator);
  const first = await jobs.start(admin, { prompt });
  await activeTranslation.promise;
  for (let position = 1; position <= 8; position++) {
    const job = await jobs.start(admin, { prompt: english });
    assert.equal(job.queuePosition, position);
  }
  await assert.rejects(jobs.start(admin, { prompt: english }), { status: 429, message: /队列已满/ });
  const ids = [first.id, ...jobs.list(admin).queued.map(job => job.id)];
  const stopped = jobs.stop();
  translation.resolve({ stdout: `${english} [end of text]\n` });
  await stopped;
  for (const id of ids) {
    assert.equal(jobs.get(admin, id).state, 'failed');
    assert.match(jobs.get(admin, id).error, /重启/);
  }
  assert.deepEqual(jobs.list(admin).queued, []);
  assert.equal(jobs.list(admin).active, null);
});
