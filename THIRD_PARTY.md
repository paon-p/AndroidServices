# Third-party components

The website includes AriaNg 1.3.15 AllInOne, from
https://github.com/mayswind/AriaNg/releases/tag/1.3.15
(MIT license; the distribution includes its license).

The novel crawler uses Beautiful Soup 4 (MIT) and Requests (Apache-2.0),
installed into an isolated Termux Python environment from `crawler/requirements.txt`.

Personal bookkeeping uses the official ezBookkeeping v2.2.0 Linux ARM64
distribution (MIT). The installer pins the release checksum in
`scripts/install_bookkeeping.py`. The unpacked distribution includes its license.
https://github.com/mayswind/ezbookkeeping/releases/tag/v2.2.0

QQ receipt OCR uses RapidOCRLite v5.0.0a16 (Apache-2.0), the PP-OCRv6 small
detection and recognition models from RapidOCR 3.10.0 (Apache-2.0), and stb_image
(public domain or MIT). The source and model checksums are pinned in
`device/receipt-ocr.sh`.

- https://github.com/RapidAI/RapidOCRLite/releases/tag/v5.0.0a16
- https://github.com/RapidAI/RapidOCR/blob/v3.10.0/python/MODEL_LICENSES.md
- https://github.com/nothings/stb/tree/6b5799bae8a1fe3792691ef4b72ae26434c3e799

The phone uses the official Termux GitHub ARM64 build 0.118.3 and matching
Termux:Boot 0.8.1 GitHub build, both signed by the same certificate.
Downloaded APKs and upstream SHA256 lists are retained in `artifacts/`.

Device packages come from the official signed Termux repository at
https://packages.termux.dev/apt/termux-main . Installed versions are recorded in
`.local/device-versions.txt` after deployment.

Local AI uses llama.cpp 1.0.0 (MIT) from the signed Termux repository and
Unsloth's Qwen3.5-2B `Q4_K_M` GGUF and BF16 vision projector (Apache-2.0).
Their download checksums are pinned in `device/ai.sh`.
https://huggingface.co/unsloth/Qwen3.5-2B-GGUF

Local image generation uses stable-diffusion.cpp (MIT), built for Android CPU
from commit `0d71f963af9c94941f4a67e8ea145935651dd756`, ByteDance's
SDXL-Lightning 4-step checkpoint in mzwing's Q4_0 conversion, and
madebyollin's TAESDXL decoder (MIT). The weight revisions and SHA-256
digests are pinned in `device/image.sh`.

- https://github.com/leejet/stable-diffusion.cpp/tree/0d71f963af9c94941f4a67e8ea145935651dd756
- https://huggingface.co/ByteDance/SDXL-Lightning
- https://huggingface.co/mzwing/SDXL-Lightning-GGUF/tree/4fe21f71b298e088be341bb6545f6a2df950b5ff
- https://huggingface.co/madebyollin/taesdxl/tree/6b32ebdebb796ec47c038529cdf16235d8ea6c7f

Comic Diffusion V2 by ogkalu uses the SafeTensors conversion from revision
`cb5e3cbb554830b859431474968896177b5a1488` (CreativeML Open RAIL-M).
Anima Turbo v1.1 by CircleStone Labs and Comfy Org uses vanes430's Q4_0
conversion. Copyright CircleStone Labs LLC. The weights are licensed under
the CircleStone Labs Non-Commercial License and are derived from NVIDIA
Cosmos-Predict2-2B-Text2Image. The separately loaded Qwen3-0.6B-Base encoder
and Qwen-Image VAE come from the pinned JoyFusionAI collection.

- https://huggingface.co/ogkalu/Comic-Diffusion/tree/cb5e3cbb554830b859431474968896177b5a1488
- https://huggingface.co/circlestone-labs/Anima
- https://huggingface.co/vanes430/Anima-Turbo-V1.1-GGUF/tree/efdf070de980a52fc03027d2f6ed543cc1d87a8f
- https://huggingface.co/JoyFusionAI/gguf-components/tree/66908fc39c264e6b15a1738c525288a42b8be8de

Image-to-image uses Stability AI's SD-Turbo in samoudi's Q4_0 GGUF conversion
under the Stability AI Community License. The model revision and SHA-256
digest are pinned in `device/image.sh`.

- https://huggingface.co/stabilityai/sd-turbo
- https://huggingface.co/samoudi/sd-turbo-gguf/tree/0b5ee51e9a43b33b2d32865781719a85a2248c12
- https://huggingface.co/samoudi/sd-turbo-gguf/blob/0b5ee51e9a43b33b2d32865781719a85a2248c12/LICENSE.md

Image prompt translation uses Tencent's Hy-MT2-1.8B `Q4_K_M` GGUF
(Apache-2.0) with the Termux llama.cpp package. The model revision and SHA-256
digest are pinned in `device/image.sh`.

- https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/tree/ac0f7aa46f57cd9b5ce5a5dc1290ea4effd4c2e0

The speech tools use the sherpa-onnx 2.0.3 Android ARM64 Termux build
(Apache-2.0), multilingual Whisper Base INT8 (MIT), Chinese-English
MeloTTS (MIT), and Kokoro v1.1-zh INT8 (Apache-2.0). The runtime is from
the official release. The ONNX model files are from the pinned conversions
and release asset listed here.

- https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.3
- https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base/tree/bb53ee204431c90d314c1cc08d28d23e5b7927cc
- https://huggingface.co/csukuangfj/vits-melo-tts-zh_en/tree/a0d5c6a264c0ef92d70d8661d8cc502d79627cd6
- https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh
- https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2

Kokoro Mandarin phonemization uses Misaki 0.9.4 (Apache-2.0). The offline
wheel bundle includes Addict 2.4.0, cn2an 0.5.23, Jieba 0.42.1,
ordered-set 4.1.0, proces 0.1.7, pypinyin 0.55.0, and pypinyin-dict 0.9.0.
The wheels retain their upstream license files and metadata.

- https://pypi.org/project/misaki/0.9.4/

EasyTier v2.6.4 (LGPL-3.0) provides private overlay access. The official
`easytier-linux-aarch64-v2.6.4.zip` and `easytier-windows-x86_64-v2.6.4.zip`
archives go in `artifacts/easytier/`. `scripts/easytier.py` verifies their
published SHA-256 digests. The phone runs the Linux build with PRoot (GPL-2.0)
from the signed Termux repository.

- https://github.com/EasyTier/EasyTier/releases/tag/v2.6.4
- https://github.com/EasyTier/etcat/blob/main/relays.toml
