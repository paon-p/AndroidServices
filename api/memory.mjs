import { readFile } from 'node:fs/promises';

const mib = 1024 ** 2;
const lowMemory = 768 * mib;
const reserveMemory = 1280 * mib;

export async function availableMemory() {
  try {
    const info = await readFile('/proc/meminfo', 'utf8');
    const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(info);
    return available ? Number(available[1]) * 1024 : null;
  } catch {
    return null;
  }
}

export function createMemoryGuard(services, readAvailable = availableMemory) {
  let checking;

  async function reclaim(required, exclude) {
    let available = await readAvailable();
    if (available === null) return false;
    const target = required ?? (available < lowMemory ? reserveMemory : available);
    for (const id of ['ai', 'crawler']) {
      if (available >= target) break;
      if (id !== exclude && await services.pauseIdle(id)) {
        available = await readAvailable();
        if (available === null) return false;
        console.log(`Paused idle service ${id} to reclaim memory`);
      }
    }
    return available >= target;
  }

  return async function ensureMemory(required, exclude) {
    while (checking) await checking;
    checking = reclaim(required, exclude).finally(() => { checking = undefined; });
    return checking;
  };
}
