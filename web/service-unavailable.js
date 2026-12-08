async function startService(button, message, onStarted) {
  button.disabled = true;
  message.textContent = '正在开启服务…';
  try {
    const response = await fetch('/api/services', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service: button.dataset.service, action: 'start' }),
      signal: AbortSignal.timeout(35000)
    });
    if (response.status === 401) return location.replace('/login/');
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      if (response.status === 403) button.hidden = true;
      message.textContent = data.error || '无法开启服务，请稍后重试。';
      return;
    }
    onStarted();
  } catch {
    message.textContent = '连接中断，请稍后查看服务状态。';
  } finally {
    button.disabled = false;
  }
}

const navigationButton = document.getElementById('unavailable-start');
if (navigationButton) {
  const message = document.getElementById('unavailable-message');
  navigationButton.addEventListener('click', () => startService(navigationButton, message, () => location.reload()));
}

export function showServicePrompt(details) {
  if (!details?.service || document.querySelector('.service-prompt')) return;
  if (!document.querySelector('link[href="/service-prompt.css"]')) {
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = '/service-prompt.css';
    document.head.append(stylesheet);
  }
  const dialog = document.createElement('dialog');
  dialog.className = 'service-prompt';
  dialog.setAttribute('aria-labelledby', 'service-prompt-title');
  const heading = document.createElement('h2');
  heading.id = 'service-prompt-title';
  heading.textContent = details.service.name;
  const message = document.createElement('p');
  message.setAttribute('role', 'status');
  message.textContent = details.error;
  const actions = document.createElement('div');
  actions.className = 'service-prompt-actions';
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.textContent = details.service.canStart ? '取消' : '关闭';
  dismiss.addEventListener('click', () => dialog.close());
  actions.append(dismiss);
  if (details.service.canStart) {
    const start = document.createElement('button');
    start.type = 'button';
    start.className = 'service-prompt-start';
    start.dataset.service = details.service.id;
    start.textContent = '开启服务';
    start.addEventListener('click', () => startService(start, message, () => {
      start.hidden = true;
      dismiss.textContent = '关闭';
      message.textContent = '服务已开启，可以重试刚才的操作。';
      dismiss.focus();
    }));
    actions.append(start);
  }
  dialog.append(heading, message, actions);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}
