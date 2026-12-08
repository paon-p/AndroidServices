const list = document.getElementById('service-list');
const template = document.getElementById('service-template');
const refreshButton = document.getElementById('refresh-services');
const connection = document.getElementById('service-connection');
const feedback = document.getElementById('service-feedback');
const rows = new Map();
const states = {
  running: '运行中',
  stopped: '已停止',
  starting: '启动中',
  stopping: '停止中',
  pausing: '暂停中',
  paused: '自动暂停',
  uninstalled: '未安装',
  unknown: '状态未知'
};
const actions = { start: '启动', stop: '停止' };
let busy = false;
let connected = false;

function showMessage(element, message, error = false) {
  element.textContent = message;
  element.hidden = !message;
  element.classList.toggle('error', error);
}

function syncButtons() {
  refreshButton.disabled = busy;
  for (const button of list.querySelectorAll('.service-action')) {
    button.disabled = busy || !connected || !button.dataset.action;
  }
}

function render(service) {
  let row = rows.get(service.id);
  if (!row) {
    row = template.content.firstElementChild.cloneNode(true);
    row.dataset.service = service.id;
    rows.set(service.id, row);
    list.append(row);
  }
  const { name, state, controllable } = service;
  row.dataset.state = state;
  row.querySelector('.service-name').textContent = name;
  row.querySelector('.service-note').hidden = controllable;
  row.querySelector('.service-state').textContent = service.onDemand && state === 'running' ? '已开启' : states[state] || states.unknown;
  const button = row.querySelector('.service-action');
  const action = { running: 'stop', stopped: 'start', paused: 'start' }[state] || '';
  button.hidden = !controllable;
  button.dataset.action = action;
  button.textContent = actions[action] || '启停';
  button.setAttribute('aria-label', `${button.textContent} ${name}`);
}

async function request(options) {
  const response = await fetch('/api/services', {
    cache: 'no-store',
    signal: AbortSignal.timeout(options ? 30000 : 8000),
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || '服务管理请求失败。');
  return data;
}

async function submitChange(service, action, name) {
  const label = actions[action];
  showMessage(feedback, `正在${label} ${name}…`);
  try {
    await request({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service, action })
    });
    showMessage(feedback, `${name}已${label}。`);
  } catch (error) {
    const message = error.name === 'Error' ? error.message : '操作连接中断，请查看当前状态。';
    showMessage(feedback, message, true);
  }
}

async function refresh(change) {
  if (busy) return;
  busy = true;
  syncButtons();
  try {
    if (change) await submitChange(change.service, change.action, change.name);
    const data = await request();
    data.services.forEach(render);
    connected = true;
    showMessage(connection, '');
  } catch {
    connected = false;
    showMessage(connection, '暂时无法读取服务状态，请刷新重试。', true);
  } finally {
    busy = false;
    syncButtons();
  }
}

list.addEventListener('click', event => {
  const button = event.target.closest('.service-action');
  if (!button || button.disabled) return;
  const row = button.closest('.service-row');
  refresh({
    service: row.dataset.service,
    action: button.dataset.action,
    name: row.querySelector('.service-name').textContent
  });
});
refreshButton.addEventListener('click', () => refresh());
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 15000);
