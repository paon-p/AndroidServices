const appScriptPath = new URL(document.currentScript.src).pathname;
const basePath = appScriptPath.replace(/\/app\.js$/, '');
const route = path => `${basePath}${path}`;
const form = document.querySelector('#crawl-form');
const input = document.querySelector('#chapter-url');
const pasteButton = document.querySelector('#paste-link');
const submit = document.querySelector('#submit');
const formMessage = document.querySelector('#form-message');
const jobList = document.querySelector('#job-list');
const jobTemplate = document.querySelector('#job-template');
const filters = document.querySelector('#job-filters');
const filterButtons = [...filters.querySelectorAll('button')];
const emptyState = document.querySelector('#job-empty');
const emptyAction = document.querySelector('#job-empty-action');
const completedPagination = document.querySelector('#completed-pagination');
const completedPrevious = document.querySelector('#completed-previous');
const completedNext = document.querySelector('#completed-next');
const completedPageLabel = document.querySelector('#completed-page');
const queueCount = document.querySelector('#queue-count');
const connectionState = document.querySelector('#connection-state');
const connectionError = document.querySelector('#connection-error');
const resumeMessage = document.querySelector('#resume-message');
const deviceState = document.querySelector('#device-state');
const deviceSettings = document.querySelector('#device-settings');
const transferForm = document.querySelector('#transfer-form');
const transferFields = document.querySelector('#transfer-fields');
const transferEnabled = document.querySelector('#transfer-enabled');
const transferUrl = document.querySelector('#transfer-url');
const transferMessage = document.querySelector('#transfer-settings-message');
const settingsSubmit = document.querySelector('#settings-submit');
const settingsRetry = document.querySelector('#settings-retry');
const manualForm = document.querySelector('#manual-form');
const manualFile = document.querySelector('#manual-file');
const manualSubmit = document.querySelector('#manual-submit');
const manualMessage = document.querySelector('#manual-message');
const operationLog = document.querySelector('#operation-log');
const logEmpty = document.querySelector('#log-empty');

const settingsRoute = '/api/transfer-settings';
const statuses = {
  discovering: '查找目录中',
  crawling: '抓取中',
  saving: '生成 TXT 中',
  transferring: '自动传输中',
  complete: '已完成',
  interrupted: '已中断',
  failed: '抓取失败',
};
const emptyText = {
  active: ['暂无进行中的任务', '在上方添加小说链接后，可以在这里查看进度。'],
  complete: ['暂无已完成的任务', '抓取完成后，可以在这里下载 TXT。'],
  resumable: ['暂无待恢复的任务', '抓取中断或失败的任务会出现在这里。'],
};
let activity;
let jobsByFilter;
let exportedFiles = new Set();
let events = [];
let selectedFilter = 'active';
let filterChosen = false;
let completedPage = 1;
let pollTimer;
let refreshVersion = 0;
let submitting = false;
let resumingId = '';
let deletingId = '';
let transferJobId = '';
const transferFeedback = new Map();
let manualPending = false;
let savedDeviceSettings;
let transferAllowed = true;

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function showMessage(element, message) {
  setText(element, message);
  element.hidden = !message;
}

function showNotice(element, message, error = false) {
  element.classList.toggle('error', error);
  showMessage(element, message);
}

async function request(path, options) {
  const response = await fetch(route(path), options);
  if (response.status === 403) {
    throw Object.assign(new Error('当前账号没有此功能的访问权限。'), { status: 403 });
  }
  const data = await response.json();
  if (response.status === 503 && data.service && options?.method === 'POST') {
    const { showServicePrompt } = await import('/service-unavailable.js');
    showServicePrompt(data);
  }
  if (!response.ok) throw new Error(data.error || '请求失败，请重试。');
  return data;
}

function post(path, data) {
  return request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

function errorMessage(error) {
  if (error instanceof TypeError) return '无法连接本机服务，请稍后重试。';
  if (error instanceof SyntaxError) return '本机服务返回了无法读取的响应，请稍后重试。';
  return error.message;
}

function syncButtons() {
  const jobActionPending = submitting || Boolean(resumingId || deletingId);
  submit.disabled = !activity || jobActionPending;
  setText(submit, submitting ? '正在添加…' : '添加任务');
  for (const button of jobList.querySelectorAll('.job-resume:not([hidden])')) {
    const pending = button.closest('.job-row').dataset.jobId === resumingId;
    button.disabled = jobActionPending;
    setText(button, pending ? '正在恢复…' : '继续抓取');
  }
  for (const button of jobList.querySelectorAll('.job-delete:not([hidden])')) {
    const pending = button.closest('.job-row').dataset.jobId === deletingId;
    button.disabled = jobActionPending;
    setText(button, pending ? '正在删除…' : '删除');
  }
  for (const button of jobList.querySelectorAll('.job-transfer:not([hidden])')) {
    const row = button.closest('.job-row');
    const pending = row.dataset.jobId === transferJobId;
    button.disabled = pending || !savedDeviceSettings?.url;
    setText(button, pending ? '正在传输…' : '传输');
  }
  manualFile.disabled = manualPending || !exportedFiles.size;
  manualSubmit.disabled = manualFile.disabled || !manualFile.value || !savedDeviceSettings?.url;
  setText(manualSubmit, manualPending ? '正在传输…' : '传输到设备');
}

function renderJob(row, job, position) {
  row.dataset.jobId = job.id;
  row.dataset.status = job.status;
  const title = job.title || job.url;
  setText(row.querySelector('.book-title'), title);
  setText(row.querySelector('.job-badge'), position ? `排队第 ${position} 位` : statuses[job.status]);
  const chapterCount = job.total ? `${job.completed} / ${job.total} 章` : `已保存 ${job.completed} 章`;
  showMessage(row.querySelector('.chapter-count'), job.total || job.completed ? chapterCount : '');

  const canDownload = job.filename && exportedFiles.has(job.filename);
  const details = {
    crawling: job.chapter_title ? `最近读取：${job.chapter_title}` : '',
    failed: job.error,
    complete: job.filename && !canDownload ? '本地 TXT 文件已不存在。' : '',
  };
  showMessage(row.querySelector('.job-detail'), details[job.status] || '');
  const progress = row.querySelector('progress');
  progress.hidden = job.status !== 'crawling' || !job.total;
  if (!progress.hidden) {
    progress.setAttribute('aria-label', `${title}的章节抓取进度`);
    progress.max = job.total;
    progress.value = job.completed;
  }

  const transferResult = row.querySelector('.transfer-result');
  const transferLabels = {
    failed: job.transfer_error ? `传输失败：${job.transfer_error}` : '传输失败',
    sent: '已传输到设备',
    unknown: '传输结果未确认，请检查设备上的文件。',
  };
  const feedback = transferFeedback.get(job.id);
  transferResult.classList.toggle('error', feedback?.error || job.transfer_result === 'failed');
  showMessage(transferResult, feedback?.message || transferLabels[job.transfer_result] || '');

  const download = row.querySelector('.job-download');
  download.hidden = !canDownload;
  if (canDownload) {
    download.href = route(`/api/jobs/${job.id}/download`);
    download.download = job.filename;
    download.setAttribute('aria-label', `下载 TXT：${title}`);
  }
  const transfer = row.querySelector('.job-transfer');
  transfer.hidden = !transferAllowed || job.status !== 'complete' || !canDownload;
  if (!transfer.hidden) transfer.setAttribute('aria-label', `传输到设备：${title}`);
  const resume = row.querySelector('.job-resume');
  resume.hidden = job.status !== 'interrupted' && job.status !== 'failed';
  if (!resume.hidden) resume.setAttribute('aria-label', `继续抓取：${title}`);
  const remove = row.querySelector('.job-delete');
  remove.hidden = job.status !== 'failed';
  if (!remove.hidden) remove.setAttribute('aria-label', `删除失败任务：${title}`);
  row.querySelector('.job-actions').hidden = download.hidden && transfer.hidden && resume.hidden && remove.hidden;
}

function renderJobs() {
  if (!activity) return;
  const jobs = jobsByFilter[selectedFilter];
  const rows = new Map(Array.from(jobList.children, row => [row.dataset.jobId, row]));
  jobs.forEach((job, index) => {
    const row = rows.get(job.id) || jobTemplate.content.firstElementChild.cloneNode(true);
    rows.delete(job.id);
    renderJob(row, job, job.status === 'queued' ? index - activity.running.length + 1 : 0);
    if (jobList.children[index] !== row) jobList.insertBefore(row, jobList.children[index] || null);
  });
  for (const row of rows.values()) row.remove();
  jobList.hidden = !jobs.length;
  emptyState.hidden = Boolean(jobs.length);
  if (!jobs.length) {
    const [title, description] = emptyText[selectedFilter];
    setText(emptyState.querySelector('.empty-title'), title);
    showMessage(emptyState.querySelector('.empty-description'), description);
    const nextFilter = selectedFilter === 'active' && jobsByFilter.resumable.length ? 'resumable' : 'complete';
    emptyAction.hidden = selectedFilter !== 'active' || !jobsByFilter[nextFilter].length;
    emptyAction.dataset.filter = nextFilter;
    setText(emptyAction, nextFilter === 'resumable' ? '查看待恢复任务' : '查看已完成任务');
  }
  const { completed_page: page, completed_pages: pages } = activity;
  completedPagination.hidden = selectedFilter !== 'complete' || pages <= 1;
  completedPrevious.disabled = page <= 1;
  completedNext.disabled = page >= pages;
  setText(completedPageLabel, `第 ${page} / ${pages} 页`);
  syncButtons();
}

function renderFilters() {
  for (const button of filterButtons) {
    const { filter } = button.dataset;
    button.setAttribute('aria-pressed', String(filter === selectedFilter));
    const count = filter === 'complete' ? activity?.completed_total : jobsByFilter?.[filter].length;
    showMessage(button.querySelector('.filter-count'), count ? String(count) : '');
  }
}

function selectFilter(filter, focus = false) {
  filterChosen = true;
  selectedFilter = filter;
  renderFilters();
  renderJobs();
  if (focus) filterButtons.find(button => button.dataset.filter === filter).focus();
}

function renderFiles(files) {
  if (activity && files.length === exportedFiles.size && files.every(name => exportedFiles.has(name))) return;
  exportedFiles = new Set(files);
  const previous = manualFile.value;
  const placeholder = new Option(files.length ? '选择要传输的文件' : '暂无导出的 TXT', '');
  placeholder.disabled = true;
  manualFile.replaceChildren(placeholder, ...files.map(name => new Option(name.replace(/-[a-f0-9]{32}(?=\.txt$)/, ''), name)));
  manualFile.value = exportedFiles.has(previous) ? previous : '';
}

function renderLog(newEvents) {
  showMessage(logEmpty, newEvents.length ? '' : '暂无操作日志。');
  operationLog.hidden = !newEvents.length;
  if (newEvents.length === events.length && newEvents.every((event, index) => {
    return event.at === events[index].at && event.message === events[index].message;
  })) return;
  events = newEvents;
  operationLog.replaceChildren(...events.map(event => {
    const item = document.createElement('li');
    const time = document.createElement('time');
    time.dateTime = event.at;
    time.textContent = new Date(event.at).toLocaleString('zh-CN');
    item.append(time, event.message);
    return item;
  }));
}

function showActivity(next) {
  const { running, queued, recent, resumable, workers, events, files } = next;
  renderFiles(files);
  jobsByFilter = { active: [...running, ...queued], complete: recent, resumable };
  if (!activity && !filterChosen && !jobsByFilter.active.length) {
    if (resumable.length) selectedFilter = 'resumable';
    else if (recent.length) selectedFilter = 'complete';
  }
  activity = next;
  completedPage = next.completed_page;
  showMessage(queueCount, `${running.length} / ${workers} 个任务运行 · ${queued.length} 个排队`);
  renderFilters();
  renderJobs();
  renderLog(events);
}

async function refresh() {
  clearTimeout(pollTimer);
  const version = ++refreshVersion;
  try {
    const next = await request(`/api/activity?completedPage=${completedPage}`);
    if (version !== refreshVersion) return;
    showActivity(next);
    connectionState.dataset.state = 'online';
    setText(connectionState, '本机服务已连接');
    connectionError.hidden = true;
    const busy = next.running.length || next.queued.length;
    pollTimer = setTimeout(refresh, busy ? 1500 : 6000);
  } catch {
    if (version !== refreshVersion) return;
    connectionState.dataset.state = 'retrying';
    setText(connectionState, '正在重新连接');
    connectionError.hidden = false;
    if (!activity) setText(emptyState.querySelector('.empty-title'), '等待本机服务响应');
    pollTimer = setTimeout(refresh, 3000);
  }
}

async function runAction(path, data, message, successMessage = '') {
  showNotice(message, '');
  try {
    const result = await post(path, data);
    showNotice(message, result.message || successMessage);
    return true;
  } catch (error) {
    showNotice(message, errorMessage(error), true);
    return false;
  } finally {
    refresh();
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.disabled) return;
  const value = input.value;
  submitting = true;
  syncButtons();
  try {
    if (await runAction('/api/jobs', { url: value.trim() }, formMessage, '任务已添加。')) {
      if (input.value === value) input.value = '';
      selectFilter('active');
      if (document.activeElement === document.body) input.focus();
    }
  } finally {
    submitting = false;
    syncButtons();
  }
});

input.addEventListener('input', () => showNotice(formMessage, ''));

if (navigator.clipboard?.readText) {
  pasteButton.hidden = false;
  pasteButton.parentElement.classList.add('has-paste');
  pasteButton.addEventListener('click', async () => {
    const previous = input.value;
    input.focus();
    try {
      const link = (await navigator.clipboard.readText()).trim();
      if (input.value !== previous) return;
      if (!link) {
        showNotice(formMessage, '剪贴板里没有文本。', true);
      } else if (link.length > input.maxLength) {
        showNotice(formMessage, '剪贴板里的内容太长，请只粘贴小说链接。', true);
      } else {
        input.value = link;
        showNotice(formMessage, '');
      }
    } catch {
      showNotice(formMessage, '无法读取剪贴板，请直接在链接框内粘贴。', true);
    }
  });
}

filters.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button) selectFilter(button.dataset.filter);
});
emptyAction.addEventListener('click', () => selectFilter(emptyAction.dataset.filter, true));

completedPrevious.addEventListener('click', () => {
  completedPage = activity.completed_page - 1;
  refresh();
});
completedNext.addEventListener('click', () => {
  completedPage = activity.completed_page + 1;
  refresh();
});

jobList.addEventListener('click', async event => {
  const transfer = event.target.closest('.job-transfer');
  if (transfer && !transfer.disabled) {
    const row = transfer.closest('.job-row');
    const job = jobsByFilter[selectedFilter].find(item => item.id === row.dataset.jobId);
    if (!job?.filename) return;
    transferJobId = job.id;
    transferFeedback.delete(job.id);
    syncButtons();
    try {
      const result = await runAction('/api/files/transfer', { filename: job.filename }, row.querySelector('.transfer-result'), '已传输到设备。');
      const feedback = row.querySelector('.transfer-result');
      transferFeedback.set(job.id, { message: feedback.textContent, error: feedback.classList.contains('error') });
      if (!result) refresh();
    } finally {
      transferJobId = '';
      syncButtons();
    }
    return;
  }
  const remove = event.target.closest('.job-delete');
  if (remove && !remove.disabled) {
    const row = remove.closest('.job-row');
    const title = row.querySelector('.book-title').textContent;
    if (!window.confirm(`删除「${title}」的失败任务及已保存的章节进度？`)) return;
    deletingId = row.dataset.jobId;
    syncButtons();
    try {
      const deleted = await runAction(`/api/jobs/${deletingId}/delete`, {}, resumeMessage);
      if (deleted && selectedFilter === 'resumable' &&
          (document.activeElement === document.body || document.activeElement === remove)) {
        filters.querySelector('[data-filter="resumable"]').focus();
      }
    } finally {
      deletingId = '';
      syncButtons();
    }
    return;
  }
  const button = event.target.closest('.job-resume');
  if (!button || button.disabled) return;
  resumingId = button.closest('.job-row').dataset.jobId;
  syncButtons();
  try {
    const accepted = await runAction(`/api/jobs/${resumingId}/resume`, {}, resumeMessage, '恢复任务已加入队列。');
    if (accepted && selectedFilter === 'resumable') {
      selectFilter('active', document.activeElement === document.body || document.activeElement === button);
    }
  } finally {
    resumingId = '';
    syncButtons();
  }
});

manualFile.addEventListener('change', () => {
  showNotice(manualMessage, '');
  syncButtons();
});

manualForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (manualSubmit.disabled) return;
  const filename = manualFile.value;
  manualPending = true;
  syncButtons();
  try {
    await runAction('/api/files/transfer', { filename }, manualMessage);
  } finally {
    manualPending = false;
    syncButtons();
  }
});

function renderTransferSettings(settings) {
  savedDeviceSettings = settings;
  transferEnabled.checked = settings.enabled;
  transferUrl.value = settings.url;
  transferUrl.required = settings.enabled;
  setText(deviceState, settings.url
    ? (settings.enabled ? '设备已配置 · 自动传输已开启' : '设备已配置 · 自动传输已关闭')
    : '请在设备设置中保存传输网址。');
  syncButtons();
}

async function loadTransferSettings() {
  settingsRetry.hidden = true;
  setText(deviceState, '正在读取设备设置…');
  showNotice(transferMessage, '');
  try {
    const { settings } = await request(settingsRoute);
    renderTransferSettings(settings);
    transferFields.disabled = false;
  } catch (error) {
    if (error.status === 403) {
      transferAllowed = false;
      document.querySelector('#device-panel').hidden = true;
      document.querySelector('.device-shortcut').hidden = true;
      for (const button of jobList.querySelectorAll('.job-transfer')) button.hidden = true;
      return;
    }
    setText(deviceState, '设备设置读取失败。');
    settingsRetry.hidden = false;
    deviceSettings.open = true;
  }
}

settingsRetry.addEventListener('click', loadTransferSettings);
transferEnabled.addEventListener('change', () => {
  transferUrl.required = transferEnabled.checked;
  showNotice(transferMessage, '');
});
transferUrl.addEventListener('input', () => showNotice(transferMessage, ''));

transferForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (transferFields.disabled) return;
  const data = { enabled: transferEnabled.checked, url: transferUrl.value.trim() };
  transferFields.disabled = true;
  setText(settingsSubmit, '正在保存…');
  showNotice(transferMessage, '');
  try {
    const { settings } = await post(settingsRoute, data);
    renderTransferSettings(settings);
    showNotice(transferMessage, '设置已保存。');
    refresh();
  } catch (error) {
    showNotice(transferMessage, errorMessage(error), true);
  } finally {
    transferFields.disabled = false;
    setText(settingsSubmit, '保存设置');
  }
});

refresh();
loadTransferSettings();
