import { showServicePrompt } from './service-unavailable.js';

const service = document.querySelector('script[src="/service-watch.js"]')?.dataset.service;
let checking = false;
let shown;

async function check() {
  if (!service || checking || document.hidden || document.getElementById('unavailable-message')) return;
  checking = true;
  try {
    const response = await fetch(`/api/service-availability/${service}`, { signal: AbortSignal.timeout(5000) });
    if (response.ok) shown = undefined;
    if (response.status !== 503) return;
    const details = await response.json();
    if (details.service?.canStart !== undefined && ['stopped', 'paused'].includes(details.service.state) &&
        shown !== details.service.state) {
      shown = details.service.state;
      showServicePrompt(details);
    }
  } catch {
  } finally {
    checking = false;
  }
}

window.addEventListener('focus', check);
document.addEventListener('visibilitychange', check);
setInterval(check, 10000);
check();
