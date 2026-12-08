import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { imageReady } from './image.mjs';

const run = promisify(execFile);
const services = [
  { id: 'ai', name: '本地 AI', controllable: true, permission: 'ai' },
  { id: 'image', name: '本地生图', controllable: true, permission: 'ai', onDemand: true },
  { id: 'crawler', name: '爱丽丝书屋爬虫', controllable: true, permission: 'crawler' },
  { id: 'files', name: '文件服务', controllable: true, permission: 'files' },
  { id: 'downloads', name: '下载服务', controllable: true, permission: 'downloads' },
  { id: 'ssh', name: 'SSH / SFTP', controllable: true },
  { id: 'backup', name: '自动备份', controllable: true },
  { id: 'api', name: '应用接口', controllable: false },
  { id: 'nginx', name: '网页入口', controllable: false }
];
const byId = new Map(services.map(service => [service.id, service]));
const commands = new Map([['start', 'enable'], ['stop', 'disable']]);
const idleGrace = 60000;
const activityUrls = {
  ai: 'http://127.0.0.1:8091/ai-native/slots',
  crawler: 'http://127.0.0.1:8765/api/idle'
};

export const servicePermission = id => byId.get(id)?.permission;

export class ServiceUnavailable extends Error {
  constructor(id, state) {
    super(`Service ${id} is ${state}`);
    this.id = id;
    this.state = state;
  }

  details(admin) {
    const { id, name, controllable } = byId.get(this.id);
    const state = this.state;
    const stopped = state === 'stopped' || state === 'paused';
    const canStart = admin && controllable && stopped;
    const messages = {
      stopped: `${name}尚未开启。`,
      paused: `${name}因内存不足已自动暂停。`,
      pausing: `${name}正在暂停，请稍后重试。`,
      starting: `${name}正在启动，请稍后重试。`,
      stopping: `${name}正在停止，请稍后重试。`,
      uninstalled: `${name}的模型或推理程序尚未安装，请联系管理员。`,
      unknown: `${name}暂时无法连接，请稍后重试。`
    };
    const prompt = stopped ? canStart ? '是否开启服务？' : '请联系管理员开启服务。' : '';
    return { error: messages[state] + prompt, service: { id, name, state, canStart } };
  }
}

export function createServiceManager(root, { now = Date.now, execute = run, fetchActivity = fetch } = {}) {
  const prefix = process.env.PREFIX || '/data/data/com.termux/files/usr';
  const serviceDirectory = process.env.SVDIR || path.join(prefix, 'var/service');
  const stateDirectory = path.join(root, 'data/service-state');
  const pending = new Map();
  const active = new Map();
  const lastUse = new Map();
  const started = now();

  async function markerExists(id, marker) {
    try {
      await access(path.join(stateDirectory, `${id}.${marker}`));
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  }

  async function markedState(id) {
    if (await markerExists(id, 'disabled')) return 'stopped';
    if (await markerExists(id, 'paused')) return 'paused';
    if (id === 'image' && !await imageReady(root)) return 'uninstalled';
    return null;
  }

  async function blockedState(id) {
    return pending.get(id) || await markedState(id) || pending.get(id);
  }

  async function state(id) {
    const blocked = await blockedState(id);
    if (blocked) return blocked;
    if (byId.get(id).onDemand) return 'running';
    const directory = path.join(serviceDirectory, `android-${id}`);
    const { stdout } = await execute(path.join(prefix, 'bin/sv'), ['status', directory], { timeout: 3000 })
      .catch(() => ({ stdout: '' }));
    if (stdout.startsWith('run: ')) return 'running';
    if (stdout.startsWith('down: ')) return 'stopped';
    return 'unknown';
  }

  async function unavailableState(id) {
    const current = await state(id);
    return new ServiceUnavailable(id, current === 'running' ? 'unknown' : current);
  }

  async function acquire(id, noteUse = true) {
    active.set(id, (active.get(id) || 0) + 1);
    const release = () => {
      const count = active.get(id) - 1;
      if (count) active.set(id, count);
      else active.delete(id);
    };
    try {
      const blocked = await blockedState(id);
      if (blocked) throw new ServiceUnavailable(id, blocked);
    } catch (error) {
      release();
      throw error;
    }
    return () => {
      release();
      if (noteUse) lastUse.set(id, now());
    };
  }

  const control = (command, id) => execute(path.join(prefix, 'bin/bash'),
    [path.join(root, 'device/control.sh'), command, id], { timeout: 27000 });

  async function pauseIdle(id) {
    if (!Object.hasOwn(activityUrls, id) || pending.has(id) || active.has(id) ||
        now() - (lastUse.get(id) ?? started) < idleGrace) return false;
    pending.set(id, 'pausing');
    try {
      if (await markedState(id)) return false;
      const response = await fetchActivity(activityUrls[id], { signal: AbortSignal.timeout(2000) });
      if (!response.ok) return false;
      const activity = await response.json();
      const idle = id === 'ai'
        ? Array.isArray(activity) && activity.length > 0 && activity.every(slot => slot.is_processing === false)
        : activity.idle === true;
      if (!idle) return false;
      await control('pause', id);
      return await markerExists(id, 'paused');
    } catch {
      return false;
    } finally {
      pending.delete(id);
    }
  }

  async function change(id, action, checkStart) {
    const command = commands.get(action);
    if (!byId.get(id)?.controllable || !command) return { status: 400, error: '不支持该服务或操作。' };
    if (pending.has(id)) return { status: 409, error: '该服务正在启停，请稍后刷新。' };
    if (id === 'image' && action === 'stop' && active.has(id)) {
      return { status: 409, error: '生图任务正在运行，请等待完成或取消任务。' };
    }

    pending.set(id, action === 'start' ? 'starting' : 'stopping');
    try {
      if (action === 'start') {
        const issue = await checkStart?.(id);
        if (issue) return issue;
      }
      await control(command, id);
      if (action === 'start') {
        lastUse.set(id, now());
        if (id === 'ai') {
          const startup = AbortSignal.timeout(12000);
          while (!startup.aborted) {
            const response = await fetchActivity('http://127.0.0.1:8091/ai-native/health', { signal: startup })
              .catch(() => null);
            await response?.body?.cancel();
            if (response?.ok) return { status: 200 };
            await wait(500);
          }
          return { status: 503, error: '本地 AI 已启动进程，仍在加载模型，请稍后刷新。' };
        }
      }
      return { status: 200 };
    } catch (error) {
      console.error(`Service ${id} ${action} failed:`, error.message);
      return { status: 502, error: '服务操作未完成，请查看当前状态。' };
    } finally {
      pending.delete(id);
    }
  }

  return {
    list: () => Promise.all(services.map(async service => ({ ...service, state: await state(service.id) }))),
    acquire, blockedState, state, unavailableState, change, pauseIdle,
    isActive: id => active.has(id),
    isStarting: id => pending.get(id) === 'starting'
  };
}
