export const languages = [
  ['en', '英语'], ['zh', '简体中文'], ['zh-Hant', '繁体中文'],
  ['ja', '日语'], ['ko', '韩语'], ['fr', '法语'], ['de', '德语'],
  ['es', '西班牙语'], ['ru', '俄语'], ['pt', '葡萄牙语'], ['it', '意大利语'],
  ['vi', '越南语'], ['th', '泰语'], ['ar', '阿拉伯语'],
  ['id', '印尼语'], ['pt-BR', '巴西葡萄牙语']
].map(([id, name]) => ({ id, name }));

export class TranslationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function translationChunks(text, limit = 1000) {
  const chunks = [];
  while (text.length > limit) {
    let end = limit;
    for (const separator of ['\n', '。', '！', '？', '. ', '! ', '? ', ' ']) {
      const boundary = text.lastIndexOf(separator, limit - separator.length) + separator.length;
      if (boundary > limit / 2) {
        end = boundary;
        break;
      }
    }
    const tail = text.charCodeAt(end - 1);
    if (tail >= 0xd800 && tail <= 0xdbff) end--;
    chunks.push(text.slice(0, end).trim());
    text = text.slice(end).trimStart();
  }
  if (text) chunks.push(text);
  return chunks;
}
