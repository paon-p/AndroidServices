import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const SAMPLE_RATE = 16000;
const WAVE_HEADER = 44;
const SPEECH_MODELS_DIRECTORY = 'data/models/speech';
const PREVIEW_DIRECTORY = `${SPEECH_MODELS_DIRECTORY}/previews`;
const RUNTIME_DIRECTORY = `${SPEECH_MODELS_DIRECTORY}/sherpa-onnx-v2.0.3-android-aarch64-termux-shared`;
const KOKORO_FRONTEND_DIRECTORY = `${SPEECH_MODELS_DIRECTORY}/kokoro-frontend`;
const SYNTHESIS_EXECUTABLE = `${RUNTIME_DIRECTORY}/bin/sherpa-onnx-offline-tts`;
const MAX_SYNTHESIS_TEXT_LENGTH = 5000;
const MAX_SENTENCE_LENGTH = 160;
const sentenceSegmenter = new Intl.Segmenter('zh', { granularity: 'sentence' });
const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const pauseScales = new Map([['short', 0.1], ['normal', 0.2], ['long', 0.5]]);
const toneGains = new Map([['original', [1, 1]], ['warm', [1, 0.55]], ['bright', [0.65, 1]]]);

function chineseSpeakers(codes, firstId, prefix, group) {
  return codes.map((code, index) => ({
    id: firstId + index, name: `${prefix}_${String(code).padStart(3, '0')}`, group
  }));
}

const synthesisModels = new Map([
  ['kokoro', {
    name: 'Kokoro v1.1',
    directory: 'kokoro-int8-multi-lang-v1_1',
    defaultSpeaker: 3,
    speakers: [
      ...chineseSpeakers([
        1, 2, 3, 4, 5, 6, 7, 8, 17, 18, 19, 21, 22, 23, 24, 26, 27, 28, 32, 36, 38, 39, 40, 42, 43,
        44, 46, 47, 48, 49, 51, 59, 60, 67, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 83, 84, 85, 86, 87,
        88, 90, 92, 93, 94, 99
      ], 3, 'zf', '中文女声'),
      ...chineseSpeakers([
        9, 10, 11, 12, 13, 14, 15, 16, 20, 25, 29, 30, 31, 33, 34, 35, 37, 41, 45, 50, 52, 53, 54, 55,
        56, 57, 58, 61, 62, 63, 64, 65, 66, 68, 69, 80, 81, 82, 89, 91, 95, 96, 97, 98, 100
      ], 58, 'zm', '中文男声'),
      ...['Maple', 'Sol', 'Vale'].map((name, id) => ({ id, name, group: '英文女声' }))
    ],
    files: {
      'kokoro-model': ['model.int8.onnx'],
      'kokoro-voices': ['voices.bin'],
      'kokoro-tokens': ['tokens.txt'],
      'kokoro-lexicon': ['lexicon-us-en.txt', 'lexicon-zh.txt'],
      'tts-rule-fsts': ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst']
    }
  }],
  ['melo', {
    name: 'MeloTTS',
    directory: 'vits-melo-tts-zh_en',
    defaultSpeaker: 0,
    speakers: [{ id: 0, name: '默认', group: 'MeloTTS' }],
    files: {
      'vits-model': ['model.onnx'],
      'vits-lexicon': ['lexicon.txt'],
      'vits-tokens': ['tokens.txt'],
      'tts-rule-fsts': ['phone.fst', 'date.fst', 'number.fst']
    }
  }]
]);
export const MAX_WAVE_BYTES = WAVE_HEADER + 30 * SAMPLE_RATE * 2;
export const MAX_SYNTHESIS_BODY_BYTES = 32 * 1024;

export class SpeechError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isMonoPcmWave(wave) {
  return wave.length > WAVE_HEADER && (wave.length - WAVE_HEADER) % 2 === 0 &&
    wave.toString('ascii', 0, 4) === 'RIFF' && wave.readUInt32LE(4) === wave.length - 8 &&
    wave.toString('ascii', 8, 16) === 'WAVEfmt ' && wave.readUInt32LE(16) === 16 &&
    wave.readUInt16LE(20) === 1 && wave.readUInt16LE(22) === 1 &&
    wave.readUInt32LE(24) > 0 && wave.readUInt32LE(28) === wave.readUInt32LE(24) * 2 &&
    wave.readUInt16LE(32) === 2 && wave.readUInt16LE(34) === 16 &&
    wave.toString('ascii', 36, 40) === 'data' && wave.readUInt32LE(40) === wave.length - WAVE_HEADER;
}

function prepareWave(wave) {
  if (!isMonoPcmWave(wave) || wave.readUInt32LE(24) !== SAMPLE_RATE) {
    throw new SpeechError(400, '请上传 16 kHz 单声道 16 位 PCM WAV。网页会自动转换。');
  }
  if (wave.length - WAVE_HEADER >= 10 * SAMPLE_RATE * 2) return wave;
  const padded = Buffer.alloc(wave.length + 3 * SAMPLE_RATE);
  wave.copy(padded);
  padded.writeUInt32LE(padded.length - 8, 4);
  padded.writeUInt32LE(padded.length - WAVE_HEADER, 40);
  return padded;
}

function splitLongSentence(sentence) {
  if (sentence.length <= MAX_SENTENCE_LENGTH) return [sentence];
  const wordStarts = Array.from(wordSegmenter.segment(sentence), ({ index }) => index);
  const parts = [];
  let start = 0;
  while (sentence.length - start > MAX_SENTENCE_LENGTH) {
    const limit = start + MAX_SENTENCE_LENGTH;
    const boundary = wordStarts.findLast(index => index <= limit && index >= start + MAX_SENTENCE_LENGTH / 2);
    const end = boundary ?? (sentence.codePointAt(limit - 1) > 0xffff ? limit - 1 : limit);
    parts.push(sentence.slice(start, end).trim());
    start = end;
  }
  parts.push(sentence.slice(start).trim());
  return parts;
}

function prepareSynthesisText(text) {
  if (text.length <= MAX_SENTENCE_LENGTH && !/[\r\n]/u.test(text)) return text;
  const parts = text.split(/\r\n?|\n/u)
    .flatMap(line => Array.from(sentenceSegmenter.segment(line.trim()), ({ segment }) => segment.trim()))
    .flatMap(splitLongSentence)
    .filter(Boolean);
  return parts.map((part, index) => index === parts.length - 1 || /[。！？.!?；;][”’」』）)"']*$/u.test(part)
    ? part
    : `${part}。`).join(' ');
}

function synthesisOptions(input) {
  const text = typeof input?.text === 'string' ? input.text.trim() : '';
  if (!text || text.length > MAX_SYNTHESIS_TEXT_LENGTH || text.includes('\0')) {
    throw new SpeechError(400, `请输入 1 至 ${MAX_SYNTHESIS_TEXT_LENGTH} 字的朗读文本。`);
  }
  const { speed = 1, tone = 'original', pause = 'normal', model = 'melo', speaker } = input;
  if (!Number.isFinite(speed) || speed < 0.8 || speed > 1.4) {
    throw new SpeechError(400, '语速须在 0.8 至 1.4 倍之间。');
  }
  if (!toneGains.has(tone) || !pauseScales.has(pause)) {
    throw new SpeechError(400, '请选择有效的音色和停顿设置。');
  }
  const selectedModel = synthesisModels.get(model);
  if (!selectedModel) throw new SpeechError(400, '请选择有效的朗读模型。');
  const speakerId = speaker === undefined ? selectedModel.defaultSpeaker : speaker;
  if (!selectedModel.speakers.some(({ id }) => id === speakerId)) {
    throw new SpeechError(400, '请选择该模型的有效说话人。');
  }
  return { text: prepareSynthesisText(text), speed, tone, pauseScale: pauseScales.get(pause),
    modelId: model, model: selectedModel, speaker: speakerId };
}

function synthesisPaths(root, model) {
  const directory = path.join(root, SPEECH_MODELS_DIRECTORY, model.directory);
  return Object.entries(model.files).map(([option, files]) =>
    [option, files.map(file => path.join(directory, file))]);
}

function speechFilesAvailable(executable, modelFiles) {
  return Promise.all([
    access(executable, constants.X_OK),
    ...modelFiles.map(file => access(file, constants.R_OK))
  ]).then(() => true, () => false);
}

export async function speechOptions(root) {
  const executable = path.join(root, SYNTHESIS_EXECUTABLE);
  const previewDirectory = path.join(root, PREVIEW_DIRECTORY);
  const profiles = await readFile(path.join(previewDirectory, 'profiles.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const models = await Promise.all(Array.from(synthesisModels, async ([id, model]) => {
    const files = synthesisPaths(root, model).flatMap(([, paths]) => paths);
    if (!await speechFilesAvailable(executable, files)) return null;
    const { name, speakers, defaultSpeaker } = model;
    const previews = new Set(await readdir(path.join(previewDirectory, id)).catch(() => []));
    const options = speakers.map(speaker => {
      const profile = profiles?.[id]?.[speaker.id];
      const label = profile?.register && profile?.pace ? `${profile.register} · ${profile.pace} · ${speaker.name}` : speaker.name;
      const filename = `${speaker.id}.wav`;
      const previewUrl = previews.has(filename) ? `/speech/previews/${id}/${filename}` : undefined;
      return { ...speaker, name: label, previewUrl };
    });
    return { id, name, speakers: options, defaultSpeaker };
  }));
  return { models: models.filter(Boolean) };
}

function adjustTone(wave, tone) {
  if (tone === 'original') return wave;
  const [lowGain, highGain] = toneGains.get(tone);
  const sampleRate = wave.readUInt32LE(24);
  const lowPassWeight = 1 - Math.exp(-2 * Math.PI * 1600 / sampleRate);
  let low = 0;
  for (let offset = WAVE_HEADER; offset < wave.length; offset += 2) {
    const sample = wave.readInt16LE(offset);
    low += lowPassWeight * (sample - low);
    const adjusted = Math.round(low * lowGain + (sample - low) * highGain);
    wave.writeInt16LE(Math.max(-32768, Math.min(32767, adjusted)), offset);
  }
  return wave;
}

export function createSpeechProcessor(root, ensureMemory) {
  const whisper = path.join(root, SPEECH_MODELS_DIRECTORY, 'sherpa-onnx-whisper-base');
  const encoder = path.join(whisper, 'base-encoder.int8.onnx');
  const decoder = path.join(whisper, 'base-decoder.int8.onnx');
  const tokens = path.join(whisper, 'base-tokens.txt');
  const kokoroFrontend = path.join(root, KOKORO_FRONTEND_DIRECTORY);
  const kokoroScript = path.join(root, 'device/kokoro_mandarin.py');
  const env = { ...process.env, LD_LIBRARY_PATH: path.join(root, RUNTIME_DIRECTORY, 'lib') };
  let busy = false;

  return async function processSpeech(action, readInput, signal) {
    if (busy) throw new SpeechError(429, '语音工具正在处理另一项任务，请稍后重试。');
    busy = true;
    let directory;
    try {
      const transcribe = action === 'transcribe';
      const input = await readInput();
      const wave = transcribe ? prepareWave(input) : null;
      const synthesis = transcribe ? null : synthesisOptions(input);

      const executable = path.join(root, transcribe ? `${RUNTIME_DIRECTORY}/bin/sherpa-onnx-offline` : SYNTHESIS_EXECUTABLE);
      const ttsPaths = synthesis ? synthesisPaths(root, synthesis.model) : [];
      const requiredFiles = transcribe ? [encoder, decoder, tokens] : ttsPaths.flatMap(([, paths]) => paths);
      if (!await speechFilesAvailable(executable, requiredFiles)) throw new SpeechError(503, '所选语音模型尚未安装。');
      if (!await ensureMemory(1280 * 1024 ** 2)) {
        throw new SpeechError(503, '可用内存不足。已尝试暂停空闲服务，请稍后重试。');
      }

      directory = await mkdtemp(path.join(root, 'run/speech-'));
      const wav = path.join(directory, 'audio.wav');
      let args = [executable, '--num-threads=2'];
      if (transcribe) {
        await writeFile(wav, wave, { mode: 0o600 });
        args.push('--model-type=whisper', `--whisper-encoder=${encoder}`, `--whisper-decoder=${decoder}`,
          `--tokens=${tokens}`, '--whisper-tail-paddings=300', wav);
      } else {
        args.push(...ttsPaths.map(([option, files]) => `--${option}=${files.join(',')}`),
          `--sid=${synthesis.speaker}`,
          '--tts-max-num-sentences=1', `--speed=${synthesis.speed}`, `--tts-silence-scale=${synthesis.pauseScale}`,
          `--output-filename=${wav}`, '--', synthesis.text);
        if (synthesis.modelId === 'kokoro' && /\p{Script=Han}/u.test(synthesis.text) &&
            await speechFilesAvailable(path.join(kokoroFrontend, 'kokoro-phonemes'), [kokoroScript])) {
          const modelDirectory = path.join(root, SPEECH_MODELS_DIRECTORY, synthesis.model.directory);
          args = ['python', '-s', kokoroScript, kokoroFrontend, modelDirectory, wav,
            String(synthesis.speaker), String(synthesis.speed), String(synthesis.pauseScale), ...args];
        }
      }

      try {
        signal.throwIfAborted();
        const model = exec('nice', ['-n', '5', ...args], {
          env, signal, timeout: transcribe ? 90_000 : 1_800_000, killSignal: 'SIGKILL'
        });
        const closed = new Promise(resolve => model.child.once('close', resolve));
        const { stdout } = await model.finally(() => closed);
        if (!transcribe) {
          const audio = await readFile(wav);
          if (!isMonoPcmWave(audio)) throw new SpeechError(422, '没有生成可播放的音频，请检查朗读文本。');
          return adjustTone(audio, synthesis.tone);
        }
        const result = JSON.parse(stdout);
        return { text: result.text.trim(), language: result.lang };
      } catch (error) {
        if (error instanceof SpeechError) throw error;
        if (!signal.aborted) console.error('Speech model failed', action, error.signal || error.code || error.name);
        if (error.killed) throw new SpeechError(504, '语音处理超时，请试试更短的内容。');
        throw new SpeechError(502, '语音模型处理失败，请稍后重试。');
      }
    } finally {
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } finally {
        busy = false;
      }
    }
  };
}
