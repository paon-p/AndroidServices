export function translationChunks(text, limit) {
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
