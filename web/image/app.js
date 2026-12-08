import { showServicePrompt } from '../service-unavailable.js';

const form = document.getElementById('image-form');
const input = document.getElementById('image-prompt');
const settings = document.getElementById('image-settings');
const modelSelect = document.getElementById('image-model');
const widthInput = document.getElementById('image-width');
const heightInput = document.getElementById('image-height');
const sizeHint = document.getElementById('image-size-hint');
const referenceSettings = document.getElementById('image-reference');
const referenceFile = document.getElementById('image-reference-file');
const referencePreview = document.getElementById('image-reference-preview');
const sourceImage = document.getElementById('image-source');
const removeReference = document.getElementById('image-reference-remove');
const strengthInput = document.getElementById('image-strength');
const strengthValue = document.getElementById('image-strength-value');
const translation = document.getElementById('image-auto-translate');
const submit = document.getElementById('generate-image');
const cancel = document.getElementById('cancel-image');
const status = document.getElementById('image-status');
const preview = document.getElementById('generated-image');
const result = document.getElementById('image-result');
const download = document.getElementById('download-image');
const resultMeta = document.getElementById('image-result-meta');
const progress = document.getElementById('image-progress');
const currentJob = document.getElementById('image-current');
const stage = document.getElementById('image-stage');
const elapsed = document.getElementById('image-elapsed');
const bar = document.getElementById('image-bar');
const connection = document.getElementById('image-connection');
const queue = document.getElementById('image-queue');
const queueList = document.getElementById('image-queue-list');
const queueItem = document.getElementById('image-queue-item');
const historyList = document.getElementById('image-history-list');
const historyStatus = document.getElementById('image-history-status');
const historyMore = document.getElementById('image-history-more');
const historyItem = document.getElementById('image-history-item');
const jobsPath = '/api/image/jobs';
const referenceFileLimit = 20 * 1024 ** 2;
const translationPreference = 'android-services:image-auto-translate';
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const phases = {
  preparing: '正在准备生图',
  translating: '正在本地翻译描述',
  memory: '正在检查可用内存',
  loading: '正在加载模型并处理输入',
  decoding: '正在解码图片',
  saving: '正在保存图片'
};
let imageOptions;
let active;
let submitting = false;
let syncing = true;
const cancelRequests = new Set();
let liveJobs = new Map();
let refreshing = false;
let paginated = false;
let nextBefore = null;
let viewedId;
let referenceUrl;

try {
  translation.checked = localStorage.getItem(translationPreference) !== 'off';
} catch {
}
translation.addEventListener('change', () => {
  try {
    localStorage.setItem(translationPreference, translation.checked ? 'on' : 'off');
  } catch {
  }
});

function message(text, error = false, element = status) {
  if (element.textContent !== text) element.textContent = text;
  element.hidden = !text;
  element.classList.toggle('error', error);
}

async function request(url, options, timeout = 8_000) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
  if (response.status === 401) location.replace('/login/');
  if (response.status === 204) return null;
  const data = await response.json().catch(() => null);
  if (response.ok && data) return data;
  const error = new Error(data?.error || '手机端暂时无法响应，请稍后重试。');
  error.status = response.status;
  error.details = data;
  throw error;
}

function selectedModel() {
  return imageOptions?.models.find(model => model.id === modelSelect.value);
}

function updateControls() {
  settings.disabled = submit.disabled = syncing || submitting || !selectedModel();
  translation.disabled = submitting;
  cancel.hidden = !active;
  cancel.disabled = cancelRequests.has(active?.id) || active?.state === 'cancelling';
  for (const button of historyList.querySelectorAll('.image-history-use')) button.disabled = submitting;
}

function formatStrength(strength) {
  return `${Math.round(strength * 100)}%`;
}

function updateStrength() {
  const text = formatStrength(strengthInput.valueAsNumber);
  strengthValue.value = text;
  strengthInput.setAttribute('aria-valuetext', text);
}

function updateReferenceCrop() {
  const width = widthInput.valueAsNumber;
  const height = heightInput.valueAsNumber;
  if (width > 0 && height > 0) sourceImage.style.aspectRatio = `${width} / ${height}`;
}

function showReference(source = '') {
  if (referenceUrl) URL.revokeObjectURL(referenceUrl);
  referenceUrl = source.startsWith('blob:') ? source : undefined;
  referencePreview.hidden = !source;
  if (source) sourceImage.src = source;
  else {
    sourceImage.removeAttribute('src');
    referenceFile.value = '';
  }
}

async function prepareReference(width, height) {
  await sourceImage.decode();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  const scale = Math.max(width / sourceImage.naturalWidth, height / sourceImage.naturalHeight);
  const scaledWidth = sourceImage.naturalWidth * scale;
  const scaledHeight = sourceImage.naturalHeight * scale;
  context.drawImage(sourceImage, (width - scaledWidth) / 2, (height - scaledHeight) / 2, scaledWidth, scaledHeight);
  return canvas.toDataURL('image/png');
}

function setDimensions() {
  const model = selectedModel();
  const { dimensionStep } = imageOptions;
  for (const dimension of [widthInput, heightInput]) {
    dimension.min = model.minSide;
    dimension.max = model.maxSide;
    dimension.step = dimensionStep;
  }
  widthInput.value = model.width;
  heightInput.value = model.height;
  sizeHint.textContent = `宽高各 ${model.minSide}–${model.maxSide} 像素，按 ${dimensionStep} 像素递增，总像素不超过 ${model.maxPixels.toLocaleString('zh-CN')}。`;
  referenceSettings.hidden = !model.reference;
  if (model.reference) {
    const { minStrength, maxStrength, defaultStrength } = model.reference;
    strengthInput.min = minStrength;
    strengthInput.max = maxStrength;
    strengthInput.value = defaultStrength;
    updateStrength();
    updateReferenceCrop();
  }
}

function fillSettings(entry) {
  input.value = entry.prompt;
  translation.checked = entry.autoTranslate;
  if (!imageOptions?.models.some(model => model.id === entry.model)) return false;
  modelSelect.value = entry.model;
  setDimensions();
  widthInput.value = entry.width;
  heightInput.value = entry.height;
  showReference();
  if (entry.strength != null && selectedModel().reference) {
    strengthInput.value = entry.strength;
    updateStrength();
    updateReferenceCrop();
    showReference(`${jobsPath}/${entry.id}/reference.png`);
  }
  return true;
}

async function loadModels() {
  try {
    imageOptions = await request('/api/image/models');
    if (!imageOptions.models.length) {
      message('当前没有可用的生图模型，请联系管理员。', true);
      return;
    }
    for (const { id, name } of imageOptions.models) modelSelect.add(new Option(name, id));
    setDimensions();
    if (active) fillSettings(active);
    updateControls();
  } catch {
    message('无法读取生图模型，请刷新后重试。', true);
  }
}

function duration(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

function dimensions(entry) {
  return `${entry.width} × ${entry.height}`;
}

function imageSettings(entry) {
  const strength = entry.strength == null ? '' : ` · 重绘 ${formatStrength(entry.strength)}`;
  return `${entry.modelName} · ${dimensions(entry)}${strength}`;
}

function imagePath(entry) {
  return `${jobsPath}/${entry.id}/image.png`;
}

function showImage(entry) {
  viewedId = entry.id;
  preview.width = entry.width;
  preview.height = entry.height;
  preview.src = download.href = imagePath(entry);
  download.download = `${entry.model}-${entry.width}x${entry.height}-${entry.id}.png`;
  resultMeta.textContent = `${imageSettings(entry)} · 耗时 ${duration(entry.elapsedMs)}`;
  result.hidden = false;
}

function historyRow(entry) {
  const row = historyItem.content.firstElementChild.cloneNode(true);
  row.dataset.id = entry.id;
  row.querySelector('.image-history-description').textContent = entry.prompt;
  row.querySelector('.image-history-settings').textContent = imageSettings(entry);
  const date = new Date(entry.startedAt);
  const time = row.querySelector('time');
  time.dateTime = date.toISOString();
  time.textContent = dateFormat.format(date);
  const outcome = { succeeded: '已生成', failed: '失败', canceled: '已取消' }[entry.state];
  const timeTaken = entry.elapsedMs === null ? '' : ` · 耗时 ${duration(entry.elapsedMs)}`;
  row.querySelector('.image-history-duration').textContent = ` · ${outcome}${timeTaken}`;
  message(entry.error || '', true, row.querySelector('.image-history-error'));
  if (entry.state === 'succeeded') {
    const thumb = row.querySelector('.image-history-thumb');
    thumb.querySelector('img').src = imagePath(entry);
    thumb.hidden = false;
    thumb.addEventListener('click', () => {
      showImage(entry);
      result.scrollIntoView({ block: 'nearest' });
    });
  }
  const reuse = row.querySelector('.image-history-use');
  reuse.disabled = submitting;
  reuse.addEventListener('click', () => {
    const modelAvailable = fillSettings(entry);
    translation.dispatchEvent(new Event('change'));
    if (!modelAvailable) message('历史记录中的模型当前不可用，已填入图片描述。', true);
    input.focus();
  });
  const remove = row.querySelector('.image-history-delete');
  remove.addEventListener('click', async () => {
    if (!window.confirm('删除这条生图记录及其图片？')) return;
    remove.disabled = true;
    try {
      await request(`${jobsPath}/${entry.id}`, { method: 'DELETE' });
      row.remove();
      if (viewedId === entry.id) {
        viewedId = undefined;
        result.hidden = true;
        preview.removeAttribute('src');
        download.removeAttribute('href');
      }
      if (!historyList.childElementCount && nextBefore) await loadMoreHistory();
      else message(historyList.childElementCount ? '' : '暂无生图记录。', false, historyStatus);
    } catch (error) {
      message(error.status ? error.message : '无法删除记录，请检查连接后重试。', true, historyStatus);
    } finally {
      remove.disabled = false;
    }
  });
  return row;
}

async function loadMoreHistory() {
  if (!nextBefore) return refreshJobs();
  historyMore.disabled = true;
  try {
    const { history, nextBefore: next } = await request(`${jobsPath}?before=${nextBefore}`);
    const rows = history.map(historyRow);
    historyList.append(...rows.filter(row => !historyList.querySelector(`[data-id="${row.dataset.id}"]`)));
    paginated = true;
    nextBefore = next;
    historyMore.hidden = !nextBefore;
    historyMore.textContent = '查看更多';
    message(historyList.childElementCount ? '' : '暂无生图记录。', false, historyStatus);
  } catch (error) {
    message(error.status === 403 ? error.message : '无法读取历史记录，请稍后重试。', true, historyStatus);
    historyMore.textContent = '重试';
    historyMore.hidden = false;
  } finally {
    historyMore.disabled = false;
    updateControls();
  }
}

function tick() {
  const delta = active.connected ? performance.now() - active.received : 0;
  elapsed.textContent = `已用时 ${duration(active.elapsedMs + delta)}`;
  const phaseAge = active.phaseElapsedMs + delta;
  const note = !active.connected ? '暂时无法获取手机端状态，正在重试。' :
    phaseAge >= 60_000 && active.state === 'running' ? `手机端仍可连接，当前进度已有 ${duration(phaseAge)} 未变化。` : '';
  message(note, !active.connected, connection);
}

function showProgress(job) {
  active = { ...job, connected: true, received: performance.now() };
  currentJob.textContent = `#${job.id} · ${job.prompt}`;
  const sampling = job.phase === 'sampling' && job.total > 0 && job.state === 'running';
  const label = job.state === 'cancelling' ? '正在取消生成' : sampling
    ? `正在采样 · ${job.completed} / ${job.total} 步（${Math.floor(job.completed / job.total * 100)}%）`
    : phases[job.phase] || '正在生成图片';
  if (stage.textContent !== label) stage.textContent = label;
  if (sampling) {
    bar.max = job.total;
    bar.value = job.completed;
  } else {
    bar.removeAttribute('value');
  }
  progress.hidden = false;
  tick();
  updateControls();
}

function showOutcome(job) {
  if (job.state === 'succeeded') {
    showImage(job);
    message(`已生成 ${dimensions(job)} 图片，耗时 ${duration(job.elapsedMs)}。`);
  } else if (job.state === 'canceled') {
    message(job.elapsedMs === null ? `已取消排队任务 #${job.id}。` : `已取消生成，用时 ${duration(job.elapsedMs)}。`);
  } else {
    message(job.error || '生图失败，请稍后重试。', true);
  }
}

function showQueue(queued) {
  const ids = new Set(queued.map(job => String(job.id)));
  for (const row of [...queueList.children]) {
    if (!ids.has(row.dataset.id)) row.remove();
  }
  for (const job of queued) {
    let row = queueList.querySelector(`[data-id="${job.id}"]`);
    if (!row) {
      row = queueItem.content.firstElementChild.cloneNode(true);
      row.dataset.id = job.id;
      row.querySelector('.image-history-description').textContent = job.prompt;
      row.querySelector('button').addEventListener('click', () => cancelJob(job.id));
      queueList.append(row);
    }
    row.querySelector('.image-meta').textContent = job.state === 'cancelling'
      ? `#${job.id} · 正在取消` : `#${job.id} · 排队第 ${job.queuePosition} 位`;
    row.querySelector('button').disabled = cancelRequests.has(job.id) || job.state === 'cancelling';
  }
  queue.hidden = !queued.length;
}

async function refreshJobs() {
  if (refreshing) return;
  refreshing = true;
  try {
    const { active: running, queued, history, nextBefore: next } = await request(jobsPath);
    let runningJob = running;
    const records = new Map(history.map(job => [job.id, job]));
    const current = new Map(queued.map(job => [job.id, job]));
    if (running) current.set(running.id, running);
    for (const id of liveJobs.keys()) {
      if (current.has(id)) continue;
      cancelRequests.delete(id);
      if (!records.has(id)) {
        const record = await request(`${jobsPath}/${id}`).catch(() => null);
        if (record?.state === 'queued') {
          queued.push(record);
          current.set(id, record);
          continue;
        }
        if (record?.state === 'running' || record?.state === 'cancelling') {
          runningJob = record;
          current.set(id, record);
          continue;
        }
        if (record) records.set(id, record);
      }
      const record = records.get(id);
      if (record) showOutcome(record);
    }
    liveJobs = current;
    if (runningJob) showProgress(runningJob);
    else {
      active = undefined;
      progress.hidden = true;
    }
    showQueue(queued);
    if (!paginated) {
      const ids = new Set(history.map(job => String(job.id)));
      for (const row of [...historyList.children]) {
        if (!ids.has(row.dataset.id)) row.remove();
      }
      nextBefore = next;
    }
    for (const job of history) {
      if (historyList.querySelector(`[data-id="${job.id}"]`)) continue;
      const older = [...historyList.children].find(row => Number(row.dataset.id) < job.id);
      historyList.insertBefore(historyRow(job), older ?? null);
    }
    historyMore.hidden = !nextBefore;
    historyMore.textContent = '查看更多';
    message(historyList.childElementCount ? '' : '暂无生图记录。', false, historyStatus);
  } catch (error) {
    message(error.status === 403 ? error.message : '无法读取任务，正在重试。', true, historyStatus);
    if (active) {
      active.connected = false;
      tick();
    }
  } finally {
    refreshing = false;
    syncing = false;
    updateControls();
  }
}

modelSelect.addEventListener('change', () => {
  showReference();
  setDimensions();
});
for (const dimension of [widthInput, heightInput]) dimension.addEventListener('input', updateReferenceCrop);
strengthInput.addEventListener('input', updateStrength);
removeReference.addEventListener('click', () => {
  showReference();
  referenceFile.focus();
});
referenceFile.addEventListener('change', async () => {
  const [file] = referenceFile.files;
  if (!file) return;
  if (file.size > referenceFileLimit) {
    showReference();
    message('请选择不超过 20 MiB 的参考图。', true);
    return;
  }
  const url = URL.createObjectURL(file);
  showReference(url);
  message('');
  try {
    await sourceImage.decode();
  } catch {
    if (referenceUrl !== url) return;
    showReference();
    message('无法读取参考图，请选择 PNG、JPEG 或 WebP 图片。', true);
  }
});
historyMore.addEventListener('click', loadMoreHistory);

form.addEventListener('submit', async event => {
  event.preventDefault();
  const prompt = input.value.trim();
  const model = selectedModel();
  if (syncing || submitting || !model) return;
  if (!prompt) {
    message('请输入图片描述。', true);
    input.focus();
    return;
  }
  const width = widthInput.valueAsNumber;
  const height = heightInput.valueAsNumber;
  if (width * height > model.maxPixels) {
    message('当前尺寸超过所选模型的总像素上限，请缩小宽度或高度。', true);
    widthInput.focus();
    return;
  }
  if (model.reference && referencePreview.hidden) {
    message('请先选择一张参考图。', true);
    referenceFile.focus();
    return;
  }
  const autoTranslate = translation.checked;
  submitting = true;
  updateControls();
  message('正在提交生图任务…');
  try {
    const payload = { prompt, autoTranslate, model: model.id, width, height };
    if (model.reference) {
      try {
        payload.referenceImage = await prepareReference(width, height);
        payload.strength = strengthInput.valueAsNumber;
      } catch {
        message('无法读取参考图，请重新选择图片。', true);
        return;
      }
    }
    const job = await request(jobsPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }, 30_000);
    liveJobs.set(job.id, job);
    if (job.state === 'running') showProgress(job);
    if (job.state === 'queued') showQueue([...liveJobs.values()].filter(entry => entry.state === 'queued'));
    message(job.state === 'queued' ? `任务 #${job.id} 已加入队列。` : `任务 #${job.id} 已提交。`);
    await refreshJobs();
  } catch (error) {
    showServicePrompt(error.details);
    message(error.status ? error.message : '提交时连接中断，正在检查任务是否已提交。', true);
    if (!error.status || error.status === 429 || !error.details) {
      await refreshJobs();
    }
  } finally {
    submitting = false;
    updateControls();
  }
});

async function cancelJob(id) {
  if (cancelRequests.has(id)) return;
  cancelRequests.add(id);
  updateControls();
  const button = queueList.querySelector(`[data-id="${id}"] button`);
  if (button) button.disabled = true;
  try {
    await request(`${jobsPath}/${id}/cancel`, { method: 'POST' });
    await refreshJobs();
  } catch {
    cancelRequests.delete(id);
    if (button) button.disabled = false;
    message('暂时无法发送取消请求，请检查连接后重试。', true);
    updateControls();
  }
}

cancel.addEventListener('click', () => {
  if (active) cancelJob(active.id);
});
loadModels();
refreshJobs();
setInterval(refreshJobs, 1600);
setInterval(() => { if (active) tick(); }, 1000);
