#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export HOME=/data/data/com.termux/files/home PREFIX=/data/data/com.termux/files/usr
export PATH="$PREFIX/bin:/system/bin"
ROOT="$HOME/android-services"
MODELS="$ROOT/data/models/qwen3.5-2b"
MODEL="Qwen3.5-2B-Q4_K_M.gguf"
PROJECTOR="mmproj-BF16.gguf"

ready() {
    command -v llama-server >/dev/null 2>&1 &&
        [[ -s "$MODELS/$MODEL" && -s "$MODELS/$PROJECTOR" ]]
}

fetch_model() {
    local filename="$1" digest="$2" target="$MODELS/$1"
    if [[ -f "$target" ]] && printf '%s  %s\n' "$digest" "$target" | sha256sum --check --status; then
        return
    fi
    aria2c --no-conf --continue=true --allow-overwrite=true --auto-file-renaming=false \
        --file-allocation=none --max-connection-per-server=4 --split=4 \
        --max-tries=4 --retry-wait=5 --connect-timeout=15 --timeout=40 \
        --check-integrity=true --checksum="sha-256=$digest" --show-console-readout=false \
        --console-log-level=warn \
        --dir="$MODELS" --out="$filename.partial" "$source/$filename"
    printf '%s  %s\n' "$digest" "$target.partial" | sha256sum --check
    mv -f "$target.partial" "$target"
}

case "${1:-}" in
    fetch)
        source="${QWEN_MODEL_SOURCE:-https://modelscope.cn/models/unsloth/Qwen3.5-2B-GGUF/resolve/master}"
        mkdir -p "$MODELS"
        exec 9>"$MODELS/fetch.lock"
        flock -n 9
        fetch_model "$MODEL" aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223
        fetch_model "$PROJECTOR" f17196c0d8fc756bc65be60075bd4a359917eee8a438505639511727c585d3c2
        ;;
    ready) ready ;;
    run)
        if ! ready; then
            echo 'Install llama-cpp and fetch the model before starting the AI service.' >&2
            exit 1
        fi
        origins="$(node -p '
          const { deviceAddress, httpPort, easytier, publicIpv4 } = require(process.argv[1]);
          const origins = [`http://${deviceAddress}:${httpPort}`];
          if (easytier) origins.push(`http://${easytier.serverIpv4.split("/")[0]}:${httpPort}`);
          // Caddy translates the public HTTPS Origin before proxying to Android.
          if (publicIpv4) origins.push(`http://${publicIpv4}`);
          origins.join(",");
        ' "$ROOT/config/deployment.json")"
        exec nice -n 5 llama-server --model "$MODELS/$MODEL" --mmproj "$MODELS/$PROJECTOR" \
            --alias Qwen3.5-2B --host 127.0.0.1 --port 8091 --api-prefix /ai-native \
            --device none --no-mmproj-offload --threads 4 --threads-batch 4 \
            --ctx-size 4096 --parallel 1 --image-max-tokens 1024 --reasoning off \
            --chat-template-kwargs '{"tools":[]}' \
            --cors-origins "$origins" --no-cors-credentials --ui --no-ui-mcp-proxy --slots
        ;;
    *) echo 'Usage: ai.sh {fetch|ready|run}' >&2; exit 2 ;;
esac
