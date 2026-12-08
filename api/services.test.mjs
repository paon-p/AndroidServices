import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMemoryGuard } from './memory.mjs';
import { createServiceManager, ServiceUnavailable } from './services.mjs';

test('memory reclamation tries idle services in order and stops at the target', async () => {
  const requested = [];
  let available = 100;
  const ensure = createMemoryGuard({
    async pauseIdle(id) {
      requested.push(id);
      if (id === 'ai') return false;
      available = 200;
      return true;
    }
  }, async () => available);
  assert.equal(await ensure(150), true);
  assert.deepEqual(requested, ['ai', 'crawler']);
  assert.equal(await ensure(150), true);
  assert.deepEqual(requested, ['ai', 'crawler']);
});

test('pausing verifies idleness and excludes concurrent requests and essential services', async context => {
  const root = await mkdtemp(path.join(tmpdir(), 'android-services-'));
  const state = path.join(root, 'data/service-state');
  await mkdir(state, { recursive: true });
  context.after(() => rm(root, { recursive: true, force: true }));

  let clock = 0;
  let idle = false;
  let started;
  let finishProbe;
  const calls = [];
  const manager = createServiceManager(root, {
    now: () => clock,
    async execute(_executable, [, command, id]) {
      assert.equal(command, 'pause');
      calls.push(id);
      await writeFile(path.join(state, `${id}.paused`), '');
    },
    async fetchActivity() {
      if (idle) {
        await new Promise(resolve => { finishProbe = resolve; started(); });
      }
      return Response.json({ idle });
    }
  });
  assert.equal(await manager.pauseIdle('crawler'), false);
  clock = 61000;
  assert.equal(await manager.pauseIdle('ssh'), false);
  const release = await manager.acquire('crawler');
  assert.equal(await manager.pauseIdle('crawler'), false);
  release();
  assert.equal(await manager.pauseIdle('crawler'), false);
  clock += 61000;
  assert.equal(await manager.pauseIdle('crawler'), false);
  assert.deepEqual(calls, []);

  idle = true;
  const probing = new Promise(resolve => { started = resolve; });
  const pause = manager.pauseIdle('crawler');
  await probing;
  try {
    await assert.rejects(manager.acquire('crawler'), { state: 'pausing' });
  } finally {
    finishProbe();
  }
  assert.equal(await pause, true);
  assert.deepEqual(calls, ['crawler']);
  assert.equal(await manager.state('crawler'), 'paused');
  await assert.rejects(manager.acquire('crawler'), { state: 'paused' });
});

test('only an administrator receives a start action for a stopped or paused service', () => {
  for (const state of ['stopped', 'paused']) {
    const error = new ServiceUnavailable('image', state);
    assert.equal(error.details(true).service.canStart, true);
    assert.match(error.details(true).error, /是否开启/);
    assert.equal(error.details(false).service.canStart, false);
    assert.match(error.details(false).error, /联系管理员/);
  }
  assert.equal(new ServiceUnavailable('image', 'uninstalled').details(true).service.canStart, false);
});
