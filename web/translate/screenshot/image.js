const uploadLimit = 5 * 1024 ** 2;
const previewSide = 1800;
const tileSide = 1200;

function render(image, region, scale, readPixels = false) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(region.width * scale));
  canvas.height = Math.max(1, Math.round(region.height * scale));
  const context = canvas.getContext('2d', { alpha: false, willReadFrequently: readPixels });
  context.fillStyle = 'white';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, region.x, region.y, region.width, region.height, 0, 0, canvas.width, canvas.height);
  return { canvas, context };
}

async function compress(image, region, scale, signal) {
  const { canvas } = render(image, region, scale);
  try {
    for (const quality of [0.9, 0.75, 0.55]) {
      signal.throwIfAborted();
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= uploadLimit) return blob;
    }
    throw new Error('无法压缩这张截图。');
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function contentEdges(image, bounds) {
  const scale = Math.min(1, 2200 / Math.max(bounds.width, bounds.height));
  const { canvas, context } = render(image, bounds, scale, true);
  const { width, height } = canvas;
  const pixels = context.getImageData(0, 0, width, height).data;
  canvas.width = canvas.height = 0;
  const rows = new Uint32Array(height);
  const columns = new Uint32Array(width);

  function contrast(first, second) {
    return Math.max(
      Math.abs(pixels[first] - pixels[second]),
      Math.abs(pixels[first + 1] - pixels[second + 1]),
      Math.abs(pixels[first + 2] - pixels[second + 2])
    ) >= 20;
  }

  for (let y = 1; y < height; y++) {
    for (let x = 1; x < width; x++) {
      const offset = (y * width + x) * 4;
      if (contrast(offset, offset - 4) || contrast(offset, offset - width * 4)) {
        rows[y]++;
        columns[x]++;
      }
    }
  }
  return { rows, columns, scaleX: width / bounds.width, scaleY: height / bounds.height };
}

function trimRange(profile, scale, extent) {
  const start = profile.findIndex(value => value > 0);
  if (start < 0) return null;
  const end = profile.findLastIndex(value => value > 0);
  return [Math.max(0, Math.floor(start / scale) - 32), Math.min(extent, Math.ceil((end + 1) / scale) + 32)];
}

function splitRange(start, end, span, profile, scale) {
  const ranges = [];
  while (end - start > span + 150) {
    const boundary = start + span;
    let cut = boundary;
    for (let candidate = boundary; candidate >= boundary - 160; candidate -= 4) {
      const pixel = Math.round(candidate * scale);
      if (profile[pixel - 1] === 0 && profile[pixel] === 0 && profile[pixel + 1] === 0) {
        cut = candidate;
        break;
      }
    }
    const pixel = Math.round(cut * scale);
    const overlap = profile[pixel - 1] || profile[pixel] || profile[pixel + 1] ? 80 : 0;
    ranges.push([start, cut + overlap]);
    start = cut;
  }
  ranges.push([start, end]);
  return ranges;
}

function mergeLines(lines, text, overlaps) {
  const incoming = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let shared = overlaps ? Math.min(10, lines.length, incoming.length) : 0;
  const comparable = line => line.normalize('NFKC').replace(/\s+/g, '');
  while (shared && !incoming.slice(0, shared).every((line, index) =>
    comparable(line) === comparable(lines[lines.length - shared + index]))) shared--;
  lines.push(...incoming.slice(shared));
}

export async function recognizeScreenshot(file, recognize, progress, signal) {
  progress('正在读取截图…');
  const image = await createImageBitmap(file).catch(() => {
    throw new Error('无法读取这张截图，请重新选择 PNG 或 JPEG 图片。');
  });
  try {
    signal.throwIfAborted();
    const bounds = { x: 0, y: 0, width: image.width, height: image.height };
    const longest = Math.max(bounds.width, bounds.height);
    const scale = Math.min(1, previewSide / longest);
    const needsCompression = scale < 1 || file.size > uploadLimit;
    if (needsCompression) progress('正在压缩截图…');
    const first = needsCompression ? await compress(image, bounds, scale, signal) : file;
    progress('正在识别截图…');
    let failure;
    async function tryRegion(blob, fallbackStatuses) {
      signal.throwIfAborted();
      try {
        return await recognize(blob);
      } catch (error) {
        if (!fallbackStatuses.includes(error.status)) throw error;
        failure = error;
        return '';
      }
    }

    const initial = await tryRegion(first, [400, 413, 422, 504]);
    if (initial && scale >= 0.58) return initial;

    progress('正在查找有文字的区域…');
    const { rows, columns, scaleX, scaleY } = contentEdges(image, bounds);
    const horizontal = trimRange(columns, scaleX, bounds.width);
    const vertical = trimRange(rows, scaleY, bounds.height);
    if (!horizontal || !vertical) {
      if (initial) return initial;
      throw failure;
    }
    const [left, right] = horizontal;
    const [top, bottom] = vertical;
    const cropped = { x: left, y: top, width: right - left, height: bottom - top };
    const cropScale = Math.min(1, previewSide / Math.max(cropped.width, cropped.height));
    if (cropped.width * cropped.height < bounds.width * bounds.height * 0.9 && cropScale >= 0.58) {
      progress('正在识别裁边后的截图…');
      const text = await tryRegion(await compress(image, cropped, cropScale, signal), [400, 422, 504]);
      if (text) return text;
    }

    const span = Math.max(tileSide, Math.ceil(Math.max(cropped.width, cropped.height) / 9),
      Math.ceil(Math.sqrt(cropped.width * cropped.height / 24)));
    const wide = cropped.width > cropped.height;
    const shortSpan = Math.max(220, Math.floor(Math.max(cropped.width, cropped.height) / 2) - 150);
    const across = splitRange(left, right, wide ? Math.min(span, shortSpan) : span, columns, scaleX);
    const down = splitRange(top, bottom, wide ? span : Math.min(span, shortSpan), rows, scaleY);
    const lines = [];
    const total = across.length * down.length;
    let index = 0;
    let previous;
    for (const [startY, endY] of down) {
      for (const [startX, endX] of across) {
        progress(`正在分块识别（${++index}/${total}）…`);
        const region = { x: startX, y: startY, width: endX - startX, height: endY - startY };
        const tileScale = Math.min(1, 1400 / Math.max(region.width, region.height));
        const text = await tryRegion(await compress(image, region, tileScale, signal), [422]);
        if (!text) continue;
        const overlaps = previous && startX < previous.endX && endX > previous.startX &&
          startY < previous.endY && endY > previous.startY;
        mergeLines(lines, text, overlaps);
        previous = { startX, endX, startY, endY };
      }
    }
    if (lines.length) return lines.join('\n');
    if (initial) return initial;
    throw failure;
  } finally {
    image.close();
  }
}
