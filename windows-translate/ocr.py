import json
from math import ceil
from pathlib import Path
import sys

import numpy as np
from PIL import Image, ImageChops, ImageOps, UnidentifiedImageError
import rapidocr


def starts(length, size):
    if length <= size:
        return [0]
    steps = ceil((length - size) / (size - 160))
    return [round(index * (length - size) / steps) for index in range(steps + 1)]


def read_tiles(engine, image):
    width, height = image.size
    size = 1600
    lines = []
    for top in starts(height, size):
        for left in starts(width, size):
            tile = image.crop((left, top, min(left + size, width), min(top + size, height)))
            result = engine(np.ascontiguousarray(np.asarray(tile)[:, :, ::-1]), use_cls=False)
            if not len(result):
                continue
            for box, text in zip(result.boxes, result.txts):
                x, y = box.mean(axis=0)
                x, y = left + x, top + y
                if any(text == other and abs(x - ox) < 32 and abs(y - oy) < 16 for oy, ox, other in lines):
                    continue
                lines.append((y, x, text))
    lines.sort(key=lambda line: (round(line[0] / 12), line[1], line[0]))
    return "\n".join(text for _, _, text in lines)


def rgb_on_white(image):
    if not image.has_transparency_data:
        return image if image.mode == "RGB" else image.convert("RGB")
    rgba = image.convert("RGBA")
    background = Image.new("RGB", rgba.size, "white")
    background.paste(rgba, mask=rgba.getchannel("A"))
    return background


def recognize(engine, filename):
    with Image.open(filename, formats=("PNG", "JPEG")) as decoded:
        if decoded.width * decoded.height > 40_000_000 or max(decoded.size) > 24_000:
            return {"error": "图片尺寸过大，请先缩小后重试。", "status": 400}
        ImageOps.exif_transpose(decoded, in_place=True)
        background = rgb_on_white(decoded)
        if background is not decoded:
            decoded.close()
    text = read_tiles(engine, background)
    if not text:
        gray = background.convert("L")
        delta = ImageChops.difference(gray, Image.new("L", gray.size, gray.getpixel((0, 0))))
        box = delta.point([0] * 24 + [255] * 232).getbbox()
        if box and box != (0, 0, *gray.size):
            text = read_tiles(engine, ImageOps.expand(background.crop(box), 24, fill="white"))
    if not text:
        return {"error": "未识别到文字，请尝试裁剪图片或提高文字清晰度。", "status": 422}
    return {"text": text}


if __name__ == "__main__":
    models = Path(rapidocr.__file__).parent / "models"
    engine = rapidocr.RapidOCR(params={
        "Global.use_cls": False,
        "Global.log_level": "warning",
        "EngineConfig.onnxruntime.intra_op_num_threads": 2,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        "Det.model_path": str(models / "PP-OCRv6_det_small.onnx"),
        "Rec.model_path": str(models / "PP-OCRv6_rec_small.onnx"),
        "Rec.rec_keys_path": str(Path(sys.argv[1]) / "ppocrv6_dict.txt"),
    })
    for line in sys.stdin:
        try:
            result = recognize(engine, json.loads(line))
        except (UnidentifiedImageError, Image.DecompressionBombError, OSError):
            result = {"error": "无法读取图片，请使用有效的 PNG 或 JPEG 文件。", "status": 400}
        except Exception as error:
            print(type(error).__name__, file=sys.stderr)
            result = {"error": "OCR 识别失败，请检查运行环境。"}
        print(json.dumps(result, ensure_ascii=False), flush=True)
