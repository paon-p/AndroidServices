const get = id => document.getElementById(id);
const form = document.querySelector('form');
const token = document.querySelector('meta[name="local-token"]').content;
const source = get('source');
const result = get('result');
const target = get('target');
const picker = get('image');
const preview = get('preview');
const lowMemory = get('low-memory');
const noRepack = get('no-repack');
const memoryWarning = get('memory-warning');
const shutdown = get('shutdown');
const recognize = get('recognize');
const translate = get('translate');
const copy = get('copy');
const cancel = get('cancel');
const clear = get('clear-image');
const status = get('status');
let image;
let controller;
let imageLimit;
let ready = false;
let stopped = false;

function show(text, error = false) {
  status.textContent = text;
  status.classList.toggle('error', error);
}

function refresh() {
  picker.disabled = clear.disabled = lowMemory.disabled = noRepack.disabled = stopped || Boolean(controller);
  source.readOnly = stopped || Boolean(controller);
  target.disabled = translate.disabled = !ready || Boolean(controller);
  recognize.disabled = stopped || !image || Boolean(controller);
  copy.disabled = !result.value || Boolean(controller);
  cancel.hidden = stopped || !controller;
  translate.textContent = image && !source.value.trim() ? '识别并翻译' : '翻译';
}

function select(file) {
  if (file && (!['image/png', 'image/jpeg'].includes(file.type) || file.size > imageLimit || !file.size)) {
    show('请选择不超过 32 MiB 的 PNG 或 JPEG 图片。', true);
    return;
  }
  if (!file) picker.value = '';
  if (!preview.hidden) URL.revokeObjectURL(preview.src);
  image = file;
  clear.hidden = preview.hidden = !image;
  if (image) {
    preview.src = URL.createObjectURL(image);
    source.value = '';
    result.value = '';
  } else {
    preview.removeAttribute('src');
  }
  get('image-name').textContent = image?.name || '也可直接粘贴 PNG 或 JPEG';
  show('');
  refresh();
}

async function request(route, body, type, signal) {
  const response = await fetch(`/api/${route}`, {
    method: 'POST',
    headers: { 'X-Local-Token': token, 'X-Keep-Loaded': lowMemory.checked ? '0' : '1', 'Content-Type': type },
    body, signal
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '请求失败，请重试。');
  return data.text;
}

async function checkMemory(repack, signal) {
  const response = await fetch('/api/memory', { signal });
  if (!response.ok) throw new Error('无法读取系统可用内存，请重试。');
  const { availableBytes, peakBytes } = await response.json();
  const peak = repack ? peakBytes.repack : peakBytes.noRepack;
  if (availableBytes >= peak) return true;

  const toMiB = bytes => `${Math.floor(bytes / 1024 ** 2).toLocaleString('zh-CN')} MiB`;
  const mode = repack ? '开启' : '关闭';
  get('memory-details').textContent =
    `当前可用 ${toMiB(availableBytes)}。${mode}权重重排时的参考峰值约为 ${toMiB(peak)}。继续翻译时系统可能变慢。`;
  memoryWarning.returnValue = '';
  memoryWarning.showModal();
  return new Promise(resolve => {
    memoryWarning.addEventListener('close', () => resolve(memoryWarning.returnValue === 'continue'), { once: true });
  });
}

async function run(onlyOcr) {
  if (controller || !ready) return;
  if (!image && !source.value.trim()) {
    show('请输入原文，或上传、粘贴截图。', true);
    source.focus();
    return;
  }
  controller = new AbortController();
  const { signal } = controller;
  const repack = !noRepack.checked;
  refresh();
  try {
    if (!onlyOcr) {
      show('正在检查可用内存…');
      if (!await checkMemory(repack, signal)) {
        show('已取消翻译。');
        return;
      }
    }
    result.value = '';
    if (onlyOcr || !source.value.trim()) {
      show('正在识别图片…');
      const text = await request('ocr', image, image.type, signal);
      source.value = text;
    }
    if (onlyOcr) {
      show('识别完成，可编辑原文后翻译。');
    } else {
      show('正在翻译…');
      result.value = await request('translate', JSON.stringify({ text: source.value, target: target.value, repack }),
        'application/json', signal);
      result.lang = target.value;
      show('翻译完成。');
    }
  } catch (error) {
    if (!stopped) show(signal.aborted ? '任务已取消。' : error.message, !signal.aborted);
  } finally {
    controller = undefined;
    refresh();
  }
}

picker.addEventListener('change', () => select(picker.files[0]));
source.addEventListener('input', refresh);
clear.addEventListener('click', () => select());
recognize.addEventListener('click', () => void run(true));
cancel.addEventListener('click', () => controller?.abort());
get('memory-cancel').addEventListener('click', () => memoryWarning.close());
get('memory-continue').addEventListener('click', () => memoryWarning.close('continue'));
shutdown.addEventListener('click', async () => {
  if (!window.confirm('关闭本地翻译服务会取消正在运行的任务。确定关闭？')) return;
  shutdown.disabled = true;
  try {
    await request('shutdown');
    stopped = true;
    ready = false;
    controller?.abort();
    refresh();
    show('服务已关闭。双击 start.bat 可重新启动。');
  } catch (error) {
    shutdown.disabled = false;
    show(error.message, true);
  }
});
form.addEventListener('submit', event => {
  event.preventDefault();
  void run(false);
});
document.addEventListener('paste', event => {
  const file = Array.from(event.clipboardData?.files || []).find(item => item.type.startsWith('image/'));
  if (!file || controller || stopped) return;
  event.preventDefault();
  picker.value = '';
  select(file);
});
copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(result.value);
    show('已复制译文。');
  } catch {
    result.focus();
    result.select();
    show('译文已选中，请按 Ctrl+C 复制。');
  }
});
const savedMode = localStorage.getItem('unload-after-task');
if (savedMode !== null) lowMemory.checked = savedMode === 'true';
noRepack.checked = localStorage.getItem('disable-weight-repack') !== 'false';
noRepack.addEventListener('change', () => {
  localStorage.setItem('disable-weight-repack', String(noRepack.checked));
});
lowMemory.addEventListener('change', async () => {
  localStorage.setItem('unload-after-task', String(lowMemory.checked));
  if (!lowMemory.checked) return;
  try {
    await request('unload');
    show('空闲模型已卸载。');
  } catch (error) {
    show(error.message, true);
  }
});

try {
  const response = await fetch('/api/options');
  if (!response.ok) throw new Error();
  const options = await response.json();
  imageLimit = options.imageLimit;
  source.maxLength = options.textLimit;
  for (const { id, name } of options.languages) target.add(new Option(name, id));
  target.value = 'zh';
  ready = true;
  refresh();
} catch {
  show('无法读取翻译设置，请刷新页面。', true);
}
