"""Install the verified speech bundles on the configured Android device."""
import argparse
import hashlib
import io
import secrets
import shlex
import tarfile

from manage import CONFIG, PREFIX, PROJECT, adb, set_transport, shell, termux

RUNTIME = 'sherpa-onnx-v2.0.3-android-aarch64-termux-shared'
BUNDLES = {
    'runtime-verified.tar.bz2': 'f3175bb258db62badcaa0d7b6a3da4bd898bc80d567944511ca30c0f08aee4fb',
    'speech-models.tar': 'ed39996071727aee43b1b6997586c11f4828f2c753a0b0160b2bf68c3e663ed6',
}
KOKORO = 'kokoro-int8-multi-lang-v1_1'
KOKORO_DIGEST = '259c9c8bc906d6078e4e0570421885dabb68b539c2f970fcbb890a58eeaf3e9c'
KOKORO_FRONTEND_BUNDLE = 'kokoro-frontend-wheels.tar.gz'
KOKORO_FRONTEND_DIGEST = '8c398e578e1522ba88b2cd1cfab047cf5e4e32b6ee9dd6a3df8bbae8249781c9'
PREVIEW_BUNDLE = 'previews.tar.gz'


def verify_bundle(name, expected):
    path = PROJECT / 'artifacts/speech' / name
    with path.open('rb') as bundle:
        if hashlib.file_digest(bundle, 'sha256').hexdigest() != expected:
            raise RuntimeError(f'Unexpected SHA-256 for {name}')
    return path


def install():
    bundles = [verify_bundle(name, expected) for name, expected in BUNDLES.items()]

    target = shlex.quote(f'{CONFIG["root"]}/data/models')
    upload = f'/data/local/tmp/android-services-speech-{secrets.token_hex(8)}'
    remote = [f'{upload}-{name}' for name in BUNDLES]
    checksums = '\n'.join(f'{digest}  {filename}' for digest, filename in zip(BUNDLES.values(), remote))
    command = f'''set -euo pipefail
export PATH={PREFIX}/bin:/system/bin
umask 077
models={target}
mkdir -p "$models"
exec 9>"$models/.speech-install.lock"
flock -w 10 9
if [[ -e "$models/speech" || -L "$models/speech" ]]; then
    echo "Speech installation already exists at $models/speech" >&2
    exit 1
fi
stage="$(mktemp -d "$models/.speech-XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
sha256sum -c - <<'SHA256'
{checksums}
SHA256
tar -xjf {remote[0]} -C "$stage"
tar -xf {remote[1]} -C "$stage"
runtime="$stage/{RUNTIME}"
ln -s {PREFIX}/lib/libc++_shared.so "$runtime/lib/libc++_shared.so"
LD_LIBRARY_PATH="$runtime/lib" "$runtime/bin/sherpa-onnx-version"
mv -T -- "$stage" "$models/speech"
'''
    try:
        for bundle, filename in zip(bundles, remote):
            adb('push', str(bundle), filename)
        shell(f'run-as com.termux {PREFIX}/bin/bash -c {shlex.quote(command)}')
    finally:
        shell(f'rm -f -- {" ".join(remote)}', check=False)


def install_kokoro():
    bundle = verify_bundle(f'{KOKORO}.tar.bz2', KOKORO_DIGEST)
    set_transport('ssh')
    models = shlex.quote(f'{CONFIG["root"]}/data/models')
    command = f'''set -euo pipefail
umask 077
models={models}
exec 9>"$models/.speech-install.lock"
flock -w 10 9
speech="$models/speech"
test -x "$speech/{RUNTIME}/bin/sherpa-onnx-offline-tts"
destination="$speech/{KOKORO}"
if [[ -e "$destination" || -L "$destination" ]]; then
    echo "Kokoro installation already exists at $destination" >&2
    exit 1
fi
stage="$(mktemp -d "$speech/.kokoro-XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
cat > "$stage/model.tar.bz2"
printf '%s  %s\\n' '{KOKORO_DIGEST}' "$stage/model.tar.bz2" | sha256sum -c -
tar -xjf "$stage/model.tar.bz2" -C "$stage" {KOKORO}
mv -T -- "$stage/{KOKORO}" "$destination"
du -sh -- "$destination"
'''
    termux(command, input=bundle.read_bytes())


def install_kokoro_frontend():
    bundle = verify_bundle(KOKORO_FRONTEND_BUNDLE, KOKORO_FRONTEND_DIGEST)
    set_transport('ssh')
    root = shlex.quote(CONFIG['root'])
    command = f'''set -euo pipefail
umask 077
root={root}
models="$root/data/models"
exec 9>"$models/.speech-install.lock"
flock -w 10 9
speech="$models/speech"
runtime="$speech/{RUNTIME}"
destination="$speech/kokoro-frontend"
test -r "$speech/{KOKORO}/model.int8.onnx"
stage="$(mktemp -d "$speech/.kokoro-frontend-XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
cat > "$stage/wheels.tar.gz"
printf '%s  %s\\n' '{KOKORO_FRONTEND_DIGEST}' "$stage/wheels.tar.gz" | sha256sum -c -
mkdir "$stage/wheels" "$stage/frontend"
tar -xzf "$stage/wheels.tar.gz" -C "$stage/wheels"
python -m pip --disable-pip-version-check install --no-index --no-deps --no-cache-dir \\
    --ignore-requires-python --target "$stage/frontend/python" "$stage"/wheels/*.whl
clang++ -std=c++17 -O2 -Wall -Wextra -I"$runtime/include" "$root/device/kokoro_phonemes.cc" \\
    -L"$runtime/lib" -lsherpa-onnx-cxx-api -o "$stage/frontend/kokoro-phonemes"
LD_LIBRARY_PATH="$runtime/lib" python -s "$root/device/kokoro_mandarin.py" \\
    "$stage/frontend" "$speech/{KOKORO}" "$stage/test.wav" 3 1 0.2 \\
    "{PREFIX}/bin/false" '你好，今天的阳光真好。'
test -s "$stage/test.wav"
if [[ -e "$destination" || -L "$destination" ]]; then
    mv -T --exchange --no-copy -- "$stage/frontend" "$destination"
else
    mv -T -- "$stage/frontend" "$destination"
fi
printf '%s\\n' 'Kokoro Mandarin frontend installed and tested.'
'''
    termux(command, input=bundle.read_bytes())


def install_previews(replace=False):
    bundle = (PROJECT / 'artifacts/speech' / PREVIEW_BUNDLE).read_bytes()
    expected = {'profiles.json', 'melo/0.wav', *(f'kokoro/{speaker}.wav' for speaker in range(103))}
    with tarfile.open(fileobj=io.BytesIO(bundle), mode='r:gz') as archive:
        members = archive.getmembers()
        if (
            len(members) != len(expected) or {member.name for member in members} != expected
            or not all(member.isfile() for member in members)
        ):
            raise RuntimeError('Speech preview bundle does not contain the expected WAV files and profiles')
    digest = hashlib.sha256(bundle).hexdigest()
    set_transport('ssh')
    models = shlex.quote(f'{CONFIG["root"]}/data/models')
    command = f'''set -euo pipefail
umask 077
models={models}
exec 9>"$models/.speech-install.lock"
flock -w 10 9
speech="$models/speech"
test -d "$speech"
destination="$speech/previews"
stage="$(mktemp -d "$speech/.previews-XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
cat > "$stage/previews.tar.gz"
printf '%s  %s\\n' '{digest}' "$stage/previews.tar.gz" | sha256sum -c -
if [[ -e "$destination" || -L "$destination" ]]; then
    if [[ -f "$destination/.sha256" && "$(cat "$destination/.sha256")" == '{digest}' ]]; then
        echo 'Speech previews already installed.'
        exit 0
    fi
    if [[ '{int(replace)}' == 0 ]]; then
        echo "A different speech preview bundle already exists at $destination" >&2
        exit 1
    fi
fi
mkdir "$stage/clips"
tar -xzf "$stage/previews.tar.gz" -C "$stage/clips"
printf '%s\\n' '{digest}' > "$stage/clips/.sha256"
if [[ -e "$destination" || -L "$destination" ]]; then
    mv -T --exchange --no-copy -- "$stage/clips" "$destination"
else
    mv -T -- "$stage/clips" "$destination"
fi
du -sh -- "$destination"
'''
    termux(command, input=bundle)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--serial', help='Override the wireless ADB serial for the base installation')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--kokoro', action='store_true', help='Add Kokoro to an existing speech installation over SSH')
    mode.add_argument('--kokoro-frontend', action='store_true', help='Install the Kokoro Mandarin frontend over SSH')
    mode.add_argument('--previews', action='store_true', help='Install generated speech previews over SSH')
    parser.add_argument('--replace', action='store_true', help='Replace an existing preview bundle with --previews')
    args = parser.parse_args()
    if args.replace and not args.previews:
        parser.error('--replace requires --previews')
    if args.serial:
        CONFIG['adbSerial'] = args.serial
    if args.kokoro:
        install_kokoro()
    elif args.kokoro_frontend:
        install_kokoro_frontend()
    elif args.previews:
        install_previews(args.replace)
    else:
        install()
