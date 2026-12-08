import { translationChunks } from '../web/translate/chunks.js';
import { downloadQqImage } from './qq-client.mjs';
import { translationOptions } from './translation.mjs';

const command = /^(?:截图翻译|\/ocr)(?:\s*[：:])?\s*(?:成|为)?\s*(.*?)\s*[。！.!]?$/iu;
const attachedCommand = /^翻译(?:\s*(?:成|为|[：:]))?\s*(.*?)\s*[。！.!]?$/u;
const targetOptions = new Map(translationOptions.languages.flatMap(({ id, name }) =>
  [[id.toLowerCase(), id], [name, id], [name.replace(/语$/u, '文'), id]]));
targetOptions.set('中文', 'zh');
targetOptions.set('简体', 'zh');
targetOptions.set('繁体', 'zh-Hant');
const requestImage = '请发送一张 JPG 或 PNG 截图（不超过 5 MiB）。';
const oversizedReply = '译文太长，请分开裁剪后发送，或在网页使用「截图翻译」。';
const preferenceLifetime = 5 * 60_000;

function replyParts(text) {
  const parts = [];
  let start = 0;
  let end = 0;
  let bytes = 0;
  for (const character of text) {
    const length = Buffer.byteLength(character);
    if (bytes + length > 1800) {
      parts.push(text.slice(start, end));
      if (parts.length === 5) return oversizedReply;
      start = end;
      bytes = 0;
    }
    bytes += length;
    end += character.length;
  }
  parts.push(text.slice(start));
  return parts.length === 1 ? parts[0] :
    parts.map((part, index) => `截图译文 ${index + 1}/${parts.length}\n${part}`);
}

export function createQqScreenshotTranslator(transcribe, translate, request) {
  let preference;
  return async (text, { attachments, signal, isCurrent, binding }) => {
    const match = command.exec(text) || (attachments?.length && attachedCommand.exec(text));
    if (!match && (text || !attachments?.length)) return;
    const name = match?.[1].trim().toLowerCase();
    const target = name && targetOptions.get(name);
    if (name && !target) {
      return '不支持该目标语言。请试试「截图翻译成日语」或「截图翻译 en」。';
    }
    if (!attachments?.length) {
      if (!target || !binding) return requestImage;
      preference = { ...binding, target, expires: Date.now() + preferenceLifetime };
      const label = translationOptions.languages.find(language => language.id === target).name;
      return `下一张截图将译成${label}（5 分钟内）。${requestImage}`;
    }
    if (attachments.length !== 1) return `请每次只发一张截图。${requestImage}`;
    const pending = preference?.expires > Date.now() && preference.appId === binding?.appId &&
      preference.openid === binding?.openid && preference.boundAt === binding?.boundAt;
    const language = target || (pending ? preference.target : 'zh');
    if (!transcribe) return 'QQ 截图翻译尚未配置。';
    const { data } = await downloadQqImage(attachments[0], signal, request);
    if (!isCurrent()) return;
    const textFromImage = await transcribe(data, signal);
    const translated = [];
    for (const chunk of translationChunks(textFromImage, translationOptions.maxLength)) {
      signal.throwIfAborted();
      if (!isCurrent()) return;
      translated.push(await translate({ text: chunk, target: language }, signal));
    }
    if (!isCurrent()) return;
    if (pending) preference = undefined;
    return replyParts(translated.join('\n'));
  };
}
