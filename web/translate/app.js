import { translationChunks } from './chunks.js';
import { recognizeScreenshot } from './screenshot/image.js';

const form = document.getElementById('translation-form');
const source = document.getElementById('translation-source');
const target = document.getElementById('translation-target');
const result = document.getElementById('translation-result');
const submit = document.getElementById('translation-submit');
const cancel = document.getElementById('translation-cancel');
const copy = document.getElementById('translation-copy');
const count = document.getElementById('translation-count');
const status = document.getElementById('translation-status');
const imageInput = document.getElementById('translation-image');
const preview = document.getElementById('translation-preview');
let image;
let previewUrl;
let current;
let maxLength = source.maxLength;

function message(text, error = false) {
  status.textContent = text;
  status.classList.toggle('error', error);
}

function updateCount() {
  const length = source.value.length.toLocaleString('zh-CN');
  count.textContent = imageInput ? `${length} 字符` : `${length} / ${maxLength.toLocaleString('zh-CN')}`;
  if (imageInput) submit.textContent = source.value.trim() ? '翻译' : '识别并翻译';
}

function selectImage(file) {
  if (!file) return;
  if (!['image/png', 'image/jpeg'].includes(file.type) || !file.size) {
    imageInput.value = '';
    message('请选择 PNG 或 JPEG 图片。', true);
    return;
  }
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  image = file;
  previewUrl = URL.createObjectURL(file);
  preview.src = previewUrl;
  preview.hidden = false;
  source.value = '';
  result.value = '';
  copy.disabled = true;
  updateCount();
  message('');
}

async function loadOptions() {
  try {
    const response = await fetch('/api/translate');
    if (response.status === 401) return location.replace('/login/');
    if (!response.ok) throw new Error();
    const options = await response.json();
    maxLength = options.maxLength;
    for (const { id, name } of options.languages) target.add(new Option(name, id));
    if (imageInput) target.value = 'zh';
    else source.maxLength = maxLength;
    updateCount();
    target.disabled = false;
    submit.disabled = false;
  } catch {
    message('无法加载目标语言，请刷新页面后重试。', true);
  }
}

async function requestText(url, body, type) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': type },
    body,
    signal: current.signal
  });
  if (response.status === 401) location.replace('/login/');
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    const error = new Error(details.error || '请求失败，请稍后重试。');
    error.status = response.status;
    throw error;
  }
  return (await response.json()).text;
}

source.addEventListener('input', updateCount);
cancel.addEventListener('click', () => current?.abort());
if (imageInput) {
  imageInput.addEventListener('change', () => selectImage(imageInput.files[0]));
  document.addEventListener('paste', event => {
    const file = event.clipboardData?.files[0];
    if (!file || current) return;
    event.preventDefault();
    imageInput.value = '';
    selectImage(file);
  });
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (current || target.disabled) return;
  let text = source.value.trim();
  if (!text && !image) {
    message(imageInput ? '请上传或粘贴截图。' : '请输入要翻译的文字。', true);
    source.focus();
    return;
  }
  current = new AbortController();
  if (imageInput) imageInput.disabled = true;
  source.readOnly = true;
  target.disabled = true;
  submit.disabled = true;
  cancel.hidden = false;
  copy.disabled = true;
  result.value = '';
  try {
    if (!text) {
      text = await recognizeScreenshot(image, blob => requestText('/api/translate/ocr', blob, blob.type),
        message, current.signal);
      source.value = text;
      updateCount();
    }
    const chunks = imageInput ? translationChunks(text, maxLength) : [text];
    const translated = [];
    for (const chunk of chunks) {
      current.signal.throwIfAborted();
      message(chunks.length > 1 ? `正在翻译（${translated.length + 1}/${chunks.length}）…` : '正在翻译…');
      translated.push(await requestText('/api/translate', JSON.stringify({ text: chunk, target: target.value }),
        'application/json'));
    }
    result.value = translated.join('\n');
    result.lang = target.value;
    copy.disabled = false;
    message('翻译完成。');
  } catch (error) {
    if (current.signal.aborted) message('已取消翻译。');
    else if (error.status !== 401) {
      message(error instanceof TypeError ? '翻译连接中断，请稍后重试。' : error.message, true);
    }
  } finally {
    current = undefined;
    if (imageInput) imageInput.disabled = false;
    source.readOnly = false;
    target.disabled = false;
    submit.disabled = false;
    cancel.hidden = true;
  }
});

copy.addEventListener('click', async () => {
  if (!result.value) return;
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(result.value);
      message('已复制译文。');
      return;
    }
  } catch {
  }
  result.focus();
  result.select();
  if (document.execCommand('copy')) message('已复制译文。');
  else message('已选中译文，请长按或使用复制快捷键。');
});

loadOptions();

