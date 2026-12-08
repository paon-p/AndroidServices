const $ = id => document.getElementById(id);
const SAMPLE_RATE = 16000;
const MAX_SYNTHESIS_TEXT_LENGTH = 5000;
const synthesisText = $('text');
const stopButton = $('synthesize-stop');
const modelSelect = $('speech-model');
const speakerSelect = $('speech-speaker');
const previewAudio = $('speech-preview-audio');
const previewButton = $('speech-preview-button');
const previewStatus = $('speech-preview-status');
const player = $('player');
const synthesizeButton = $('synthesize-submit');
const transcribeButton = $('transcribe').querySelector('button[type="submit"]');
let synthesisModels = [];
let busy = false;
let recordingUrl;
let synthesisController;
let selectedPreviewUrl;

function updateTextCount() {
  const length = synthesisText.value.trim().length;
  const overLimit = length > MAX_SYNTHESIS_TEXT_LENGTH;
  $('text-count').textContent = length;
  $('text-hint').classList.toggle('error', overLimit);
  synthesisText.setCustomValidity(overLimit ? `朗读文本最多 ${MAX_SYNTHESIS_TEXT_LENGTH} 字。` : '');
}

synthesisText.addEventListener('input', updateTextCount);
stopButton.addEventListener('click', () => synthesisController?.abort());
updateTextCount();

function updateButtons() {
  transcribeButton.disabled = busy;
  synthesizeButton.disabled = busy || synthesisModels.length === 0;
}

function updatePreviewButton() {
  previewButton.textContent = previewAudio.paused || previewAudio.ended ? '试听音色' : '暂停试听';
}

function updatePreview() {
  const model = synthesisModels.find(({ id }) => id === modelSelect.value);
  const speaker = model?.speakers.find(({ id }) => id === Number(speakerSelect.value));
  const url = speaker?.previewUrl;
  if (selectedPreviewUrl === url) return;
  selectedPreviewUrl = url;
  previewAudio.pause();
  if (previewAudio.hasAttribute('src')) {
    previewAudio.removeAttribute('src');
    previewAudio.load();
  }
  $('speech-preview').hidden = !url;
  previewStatus.textContent = '';
  updatePreviewButton();
}

previewButton.addEventListener('click', async () => {
  if (!previewAudio.paused && !previewAudio.ended) {
    previewAudio.pause();
    return;
  }
  const url = selectedPreviewUrl;
  if (!url) return;
  player.pause();
  previewStatus.textContent = '';
  if (previewAudio.getAttribute('src') !== url) previewAudio.src = url;
  else if (previewAudio.error) previewAudio.load();
  try {
    await previewAudio.play();
  } catch (error) {
    if (error.name !== 'AbortError' && selectedPreviewUrl === url) {
      previewStatus.textContent = '试听加载失败，请重试。';
    }
  }
});
for (const event of ['play', 'pause', 'ended', 'error']) {
  previewAudio.addEventListener(event, updatePreviewButton);
}
player.addEventListener('play', () => previewAudio.pause());
speakerSelect.addEventListener('change', updatePreview);

function updateSpeakers() {
  const model = synthesisModels.find(({ id }) => id === modelSelect.value);
  const groups = new Map();
  for (const speaker of model.speakers) {
    if (!groups.has(speaker.group)) {
      const group = document.createElement('optgroup');
      group.label = speaker.group;
      groups.set(speaker.group, group);
    }
    groups.get(speaker.group).append(new Option(speaker.name, speaker.id));
  }
  speakerSelect.replaceChildren(...groups.values());
  speakerSelect.value = model.defaultSpeaker;
  $('speaker-field').hidden = model.speakers.length < 2;
  updatePreview();
}

async function loadSpeechModels() {
  const status = $('synthesize-status');
  try {
    const response = await fetch('/api/speech/models', { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error();
    const { models } = await response.json();
    if (models.length === 0) {
      status.classList.add('error');
      status.textContent = '手机上还没有安装朗读模型。';
      return;
    }
    synthesisModels = models;
    modelSelect.replaceChildren(...models.map(model => new Option(model.name, model.id)));
    modelSelect.value = models.find(({ id }) => id === 'melo')?.id ?? models[0].id;
    updateSpeakers();
    $('speech-models').hidden = false;
    status.textContent = '';
    updateButtons();
  } catch {
    status.classList.add('error');
    status.textContent = '读取朗读模型失败，请刷新页面重试。';
  }
}

modelSelect.addEventListener('change', updateSpeakers);

async function toWave(file) {
  if (file.size > 20 * 1024 * 1024) throw new Error('请选择不超过 20 MiB 的音频。');
  let decoded;
  try {
    const decoder = new OfflineAudioContext(1, 1, SAMPLE_RATE);
    decoded = await decoder.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error('浏览器无法解码该文件，请试试 WAV 或 MP3。');
  }
  if (decoded.length > 30 * SAMPLE_RATE) throw new Error('请选择不超过 30 秒的音频。');
  const context = new OfflineAudioContext(1, decoded.length, SAMPLE_RATE);
  const source = context.createBufferSource();
  source.buffer = decoded;
  source.connect(context.destination);
  source.start();
  const mono = (await context.startRendering()).getChannelData(0);

  const wav = new DataView(new ArrayBuffer(44 + mono.length * 2));
  wav.setUint32(0, 0x52494646);
  wav.setUint32(4, wav.byteLength - 8, true);
  wav.setUint32(8, 0x57415645);
  wav.setUint32(12, 0x666d7420);
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, SAMPLE_RATE, true);
  wav.setUint32(28, SAMPLE_RATE * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  wav.setUint32(36, 0x64617461);
  wav.setUint32(40, mono.length * 2, true);
  for (let index = 0; index < mono.length; index++) {
    const sample = Math.max(-1, Math.min(1, mono[index]));
    wav.setInt16(44 + index * 2, sample * (sample < 0 ? 32768 : 32767), true);
  }
  return wav;
}

async function request(action, type, body, signal = AbortSignal.timeout(105_000)) {
  const response = await fetch(`/api/speech/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': type },
    body,
    signal
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || '请求失败，请刷新页面后重试。');
  }
  return response;
}

function onSubmit(action, pending, process) {
  $(action).addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || (action === 'synthesize' && synthesizeButton.disabled)) return;
    busy = true;
    updateButtons();
    const status = $(`${action}-status`);
    status.classList.remove('error');
    status.textContent = pending;
    try {
      status.textContent = await process();
    } catch (error) {
      if (error.name === 'AbortError') {
        status.textContent = '已停止生成。';
      } else {
        status.classList.add('error');
        status.textContent = error.name === 'TimeoutError' ? '处理超时，请稍后重试。' : error.message;
      }
    } finally {
      busy = false;
      updateButtons();
    }
  });
}

onSubmit('transcribe', '正在转写音频…', async () => {
  $('transcript').hidden = true;
  const wave = await toWave($('source').files[0]);
  const response = await request('transcribe', 'audio/wav', wave);
  const { text } = await response.json();
  $('transcript-text').value = text;
  $('transcript').hidden = !text;
  return text ? '转写完成。' : '未识别到文字。';
});

onSubmit('synthesize', '正在生成音频…', async () => {
  $('recording').hidden = true;
  player.pause();
  previewAudio.pause();
  synthesisController = new AbortController();
  const signal = AbortSignal.any([synthesisController.signal, AbortSignal.timeout(1_900_000)]);
  const elapsed = $('synthesize-elapsed');
  const started = performance.now();
  const updateElapsed = () => {
    const seconds = Math.floor((performance.now() - started) / 1000);
    elapsed.textContent = `已用 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  };
  updateElapsed();
  elapsed.hidden = stopButton.hidden = false;
  const timer = setInterval(updateElapsed, 1000);
  try {
    const input = {
      text: synthesisText.value.trim(),
      model: modelSelect.value,
      speaker: Number(speakerSelect.value),
      speed: Number($('speech-speed').value),
      tone: $('speech-tone').value,
      pause: $('speech-pause').value
    };
    const response = await request('synthesize', 'application/json', JSON.stringify(input), signal);
    const audio = await response.blob();
    if (recordingUrl) URL.revokeObjectURL(recordingUrl);
    recordingUrl = URL.createObjectURL(audio);
    player.src = recordingUrl;
    $('download').href = recordingUrl;
    $('recording').hidden = false;
    return '音频已生成。';
  } finally {
    clearInterval(timer);
    elapsed.hidden = stopButton.hidden = true;
    synthesisController = undefined;
  }
});

loadSpeechModels();
