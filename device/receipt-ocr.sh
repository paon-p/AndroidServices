#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export PATH="/data/data/com.termux/files/usr/bin:/system/bin"
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
MODELS="$ROOT/data/models/receipt-ocr"

ready() {
    [[ -x "$MODELS/receipt-ocr" && -s "$MODELS/det.onnx" && -s "$MODELS/rec.onnx" && -s "$MODELS/dict.txt" ]]
}

verify() {
    printf '%s  %s\n' "$1" "$2" | sha256sum --check
}

download() {
    local url="$1" target="$2" digest="$3"
    if [[ -n "$cache" && -f "$cache/${target##*/}" ]]; then
        cp -- "$cache/${target##*/}" "$target"
    else
        curl -fLsS --connect-timeout 15 --retry 2 --speed-limit 4096 --speed-time 30 "$url" -o "$target"
    fi
    verify "$digest" "$target"
}

case "${1:-}" in
    fetch)
        cache="${2:-}"
        mkdir -p "$MODELS"
        exec 9>"$MODELS/fetch.lock"
        flock -n 9
        revision="$(cd "$ROOT" && sha256sum device/receipt_ocr.cc device/receipt-ocr.sh | sha256sum)"
        if ready && [[ -s "$MODELS/runtime-revision" && "$(<"$MODELS/runtime-revision")" == "$revision" ]]; then exit 0; fi
        stage="$(mktemp -d "$MODELS/.build-XXXXXX")"
        trap 'rm -rf -- "$stage"' EXIT
        download 'https://codeload.github.com/RapidAI/RapidOCRLite/tar.gz/d26a04c2ea2479509359391c053771b31ba8048e' \
            "$stage/rapidocr.tar.gz" f6a0ac159914ff2f7bd36897f020a19577ac8bce47ce8a5d26b4c3a8bf22b36b
        download 'https://codeload.github.com/nothings/stb/tar.gz/6b5799bae8a1fe3792691ef4b72ae26434c3e799' \
            "$stage/stb.tar.gz" 87e9ecd2d2e0cb8fa35bf5a93ea6ca3999595ea4f0a4738ed1aac0a34cbd4da9
        download 'https://files.pythonhosted.org/packages/59/07/203065283bba0c5e9c10af3602dc25ab3e59ee54dc2d1d22c8faeabf5ed8/rapidocr-3.10.0-py3-none-any.whl' \
            "$stage/rapidocr.whl" 2fc34e26cd0f48514804a94f8832283039c7334076bff60768b1fed9ad068050
        download 'https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/dab3fe35379033fdcb2d0e9572fac0b36c9a9ebf/ppocr/utils/dict/ppocrv6_dict.txt' \
            "$stage/dict.txt" b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d
        mkdir "$stage/source" "$stage/stb"
        tar -xzf "$stage/rapidocr.tar.gz" -C "$stage/source" --strip-components=1
        tar -xzf "$stage/stb.tar.gz" -C "$stage/stb" --strip-components=1
        (
            cd "$stage"
            python - <<'PY'
from shutil import copyfileobj
from zipfile import ZipFile

with ZipFile('rapidocr.whl') as archive:
    for part in ('det', 'rec'):
        with archive.open(f'rapidocr/models/PP-OCRv6_{part}_small.onnx') as model, open(f'{part}.onnx', 'wb') as target:
            copyfileobj(model, target)
PY
        )
        verify 090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f "$stage/det.onnx"
        verify 6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884 "$stage/rec.onnx"
        cmake -S "$stage/source" -B "$stage/build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
            -DPPOCR_BUILD_STATIC=ON -DPPOCR_BUILD_SHARED=OFF -DPPOCR_BUILD_EXAMPLES=OFF \
            -DPPOCR_BUILD_TESTS=OFF -DPPOCR_ENABLE_VULKAN=OFF
        nice -n 10 cmake --build "$stage/build" --target ppocr --parallel 2
        nice -n 10 clang++ -O2 -std=c++20 -I"$stage/source/include" -I"$stage/stb" \
            "$ROOT/device/receipt_ocr.cc" "$stage/build/librapidocrlite.a" -ldl -pthread -o "$stage/receipt-ocr"
        cp "$stage/source/LICENSE" "$MODELS/RapidOCRLite-LICENSE"
        cp "$stage/stb/LICENSE" "$MODELS/stb-LICENSE"
        printf '%s\n' "$revision" >"$stage/runtime-revision"
        mv -f -- "$stage"/{det.onnx,rec.onnx,dict.txt,receipt-ocr} "$MODELS/"
        mv -f -- "$stage/runtime-revision" "$MODELS/"
        ;;
    ready) ready ;;
    run)
        ready || exit 127
        PPOCR_BENCH_THREADS=2 exec nice -n 10 "$MODELS/receipt-ocr" \
            "$MODELS/det.onnx" "$MODELS/rec.onnx" "$MODELS/dict.txt"
        ;;
    *) echo 'Usage: receipt-ocr.sh {fetch [cache-directory]|ready|run}' >&2; exit 2 ;;
esac
