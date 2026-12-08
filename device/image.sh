#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export HOME=/data/data/com.termux/files/home PREFIX=/data/data/com.termux/files/usr
export PATH="$PREFIX/bin:/system/bin"
MODEL_ROOT="$HOME/android-services/data/models"
MODELS="$MODEL_ROOT/sdxl-lightning"
MODEL=sdxl_lightning_4step.q4_0.gguf
DIGEST=33cc25b6f5dd121ecf3ad28e35eb38cb21427b7794c53527ceafe2dc3b109f4f
DECODER=taesdxl.safetensors
DECODER_DIGEST=ff4824aca94dd6111e0340fa749347fb74101060d9712cb5ef1ca8f1cf17502f
REVISION=0d71f963af9c94941f4a67e8ea145935651dd756
GGML_REVISION=eeda9ec48fc84a3df0bb9dcc19ae9053075a2539

verify() {
    printf '%s  %s\n' "$1" "$2" | sha256sum --check --status
}

fetch_source() {
    local repository="$1" revision="$2" digest="$3" target="$4"
    if [[ -f "$target" ]] && verify "$digest" "$target"; then return; fi
    local url="https://github.com/$repository/archive/$revision.tar.gz"
    curl -fLsS --connect-timeout 15 --retry 2 --speed-limit 4096 --speed-time 30 \
        "${SDXL_SOURCE_PROXY:+${SDXL_SOURCE_PROXY%/}/}$url" -o "$target.partial"
    verify "$digest" "$target.partial"
    mv -f "$target.partial" "$target"
}

fetch_weights() {
    local url="$1" target="$2" digest="$3"
    if [[ -f "$target" ]] && verify "$digest" "$target"; then return; fi
    mkdir -p "${target%/*}"
    aria2c --no-conf --continue=true --allow-overwrite=true --auto-file-renaming=false \
        --file-allocation=none --max-connection-per-server=4 --split=4 \
        --max-tries=5 --retry-wait=5 --connect-timeout=15 --timeout=45 \
        --check-integrity=true --checksum="sha-256=$digest" --show-console-readout=false \
        --console-log-level=warn --dir="${target%/*}" --out="${target##*/}.partial" "$url?download=true"
    verify "$digest" "$target.partial"
    mv -f "$target.partial" "$target"
}

case "${1:-}" in
    build)
        mkdir -p "$MODELS"
        exec 9>"$MODELS/build.lock"
        flock -n 9
        if [[ -x "$MODELS/sd-cli" && -f "$MODELS/runtime-revision" &&
              "$(cat "$MODELS/runtime-revision")" == "$REVISION" ]]; then exit 0; fi
        apt-get install -y --no-install-recommends clang cmake ninja
        cache="$MODELS/.source-cache"
        mkdir -p "$cache"
        fetch_source leejet/stable-diffusion.cpp "$REVISION" \
            5b2e84b53286351b918cfd7c0dd35d29c3ae5bdee4ff31b7a037b508204fe4ac "$cache/sd-$REVISION.tar.gz"
        fetch_source leejet/ggml "$GGML_REVISION" \
            8bd7adc7eb1366d31670467951d21eb1a5f55e8f6d89b9b91909ffb0246ac5d2 "$cache/ggml-$GGML_REVISION.tar.gz"
        stage="$(mktemp -d "$MODELS/.build-XXXXXX")"
        trap 'rm -rf -- "$stage"' EXIT
        mkdir -p "$stage/source"
        tar -xzf "$cache/sd-$REVISION.tar.gz" -C "$stage/source" --strip-components=1
        mkdir -p "$stage/source/ggml"
        tar -xzf "$cache/ggml-$GGML_REVISION.tar.gz" -C "$stage/source/ggml" --strip-components=1
        cmake -S "$stage/source" -B "$stage/build" -G Ninja \
            -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
            -DSD_BUILD_SHARED_LIBS=OFF -DSD_SERVER_BUILD_FRONTEND=OFF -DGGML_NATIVE=OFF \
            -DGGML_CPU_ARM_ARCH=armv8.2-a+dotprod -DGGML_OPENMP=OFF
        nice -n 15 cmake --build "$stage/build" --target sd-cli --parallel 2
        "$stage/build/bin/sd-cli" --version
        printf '%s\n' "$REVISION" > "$stage/runtime-revision"
        mv -f "$stage/build/bin/sd-cli" "$MODELS/sd-cli"
        mv -f "$stage/runtime-revision" "$MODELS/runtime-revision"
        ;;
    fetch)
        mkdir -p "$MODELS"
        exec 9>"$MODELS/fetch.lock"
        flock -n 9
        case "${2:-lightning}" in
            lightning)
                source="${SDXL_MODEL_SOURCE:-https://hf-mirror.com/mzwing/SDXL-Lightning-GGUF/resolve/4fe21f71b298e088be341bb6545f6a2df950b5ff}"
                decoder_source="${SDXL_DECODER_SOURCE:-https://hf-mirror.com/madebyollin/taesdxl/resolve/6b32ebdebb796ec47c038529cdf16235d8ea6c7f/diffusion_pytorch_model.safetensors}"
                fetch_weights "$source/$MODEL" "$MODELS/$MODEL" "$DIGEST"
                fetch_weights "$decoder_source" "$MODELS/$DECODER" "$DECODER_DIGEST"
                printf 'SDXL-Lightning and TAESDXL weights verified.\n'
                ;;
            comic)
                source="${COMIC_MODEL_SOURCE:-https://hf-mirror.com/ogkalu/Comic-Diffusion/resolve/cb5e3cbb554830b859431474968896177b5a1488}"
                fetch_weights "$source/comic-diffusion-V2.safetensors" \
                    "$MODEL_ROOT/comic-diffusion/comic-diffusion-V2.safetensors" \
                    4db5559500d178339b7e216ba0634431db8afcddd50f60863d32976b50bd8728
                printf 'Comic Diffusion V2 weights verified.\n'
                ;;
            anime)
                source="${ANIMA_MODEL_SOURCE:-https://hf-mirror.com/vanes430/Anima-Turbo-V1.1-GGUF/resolve/efdf070de980a52fc03027d2f6ed543cc1d87a8f}"
                components="${ANIMA_COMPONENT_SOURCE:-https://hf-mirror.com/JoyFusionAI/gguf-components/resolve/66908fc39c264e6b15a1738c525288a42b8be8de}"
                fetch_weights "$source/anima-turbo-v1.1-Q4_0.gguf" \
                    "$MODEL_ROOT/anima-turbo/anima-turbo-v1.1-Q4_0.gguf" \
                    8e57a293c36788ea646460108e6f9c43d80e608f82f24fe1adf110dd2114c712
                fetch_weights "$components/Qwen3-0.6B-Base.Q8_0.gguf" \
                    "$MODEL_ROOT/anima-turbo/Qwen3-0.6B-Base.Q8_0.gguf" \
                    4b088f1793f6cba9f0c2f77ab835ef6734f205c2159168698c6e1a51b7df168a
                fetch_weights "$components/qwen_image_vae.safetensors" \
                    "$MODEL_ROOT/anima-turbo/qwen_image_vae.safetensors" \
                    a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f
                printf 'Anima Turbo v1.1 weights, text encoder and VAE verified.\n'
                ;;
            turbo)
                source="${SD_TURBO_SOURCE:-https://hf-mirror.com/samoudi/sd-turbo-gguf/resolve/0b5ee51e9a43b33b2d32865781719a85a2248c12}"
                fetch_weights "$source/sd_turbo_q4_0.gguf" \
                    "$MODEL_ROOT/sd-turbo/sd_turbo_q4_0.gguf" \
                    d069ef2b2d3d5c2465662d706c242a1016db56163c109bd7e3008a94cdd00359
                printf 'SD-Turbo Q4_0 weights verified.\n'
                ;;
            translation)
                source="${IMAGE_TRANSLATION_SOURCE:-https://hf-mirror.com/tencent/Hy-MT2-1.8B-GGUF/resolve/ac0f7aa46f57cd9b5ce5a5dc1290ea4effd4c2e0}"
                fetch_weights "$source/Hy-MT2-1.8B-Q4_K_M.gguf" \
                    "$MODEL_ROOT/hy-mt2/Hy-MT2-1.8B-Q4_K_M.gguf" \
                    dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699
                printf 'Hy-MT2-1.8B translation weights verified.\n'
                ;;
            *) echo 'Usage: image.sh fetch [lightning|comic|anime|turbo|translation]' >&2; exit 2 ;;
        esac
        ;;
    ready)
        [[ -x "$MODELS/sd-cli" ]] && {
            [[ -s "$MODELS/$MODEL" && -s "$MODELS/$DECODER" ]] ||
            [[ -s "$MODEL_ROOT/comic-diffusion/comic-diffusion-V2.safetensors" ]] ||
            [[ -s "$MODEL_ROOT/sd-turbo/sd_turbo_q4_0.gguf" ]] ||
            [[ -s "$MODEL_ROOT/anima-turbo/anima-turbo-v1.1-Q4_0.gguf" &&
               -s "$MODEL_ROOT/anima-turbo/Qwen3-0.6B-Base.Q8_0.gguf" &&
               -s "$MODEL_ROOT/anima-turbo/qwen_image_vae.safetensors" ]]
        }
        ;;
    *) echo 'Usage: image.sh {build|fetch [lightning|comic|anime|turbo|translation]|ready}' >&2; exit 2 ;;
esac
