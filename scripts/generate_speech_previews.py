"""Build the recorded voice previews from the verified speech models."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import secrets
import shutil
import sys
import tarfile
import wave

import numpy as np
import parselmouth
import sherpa_onnx

from install_speech import BUNDLES, KOKORO, KOKORO_DIGEST, PREVIEW_BUNDLE, verify_bundle
from manage import PROJECT

sys.path.insert(0, str(PROJECT))
from device.kokoro_mandarin import KokoroMandarin

OUTPUT = PROJECT / 'artifacts/speech'
CHINESE_TEXT = '今天的阳光真好。想去河边走一走，听听风吹过树叶的声音吗？'
ENGLISH_TEXT = 'What a sunny day. Shall we walk along the river and listen to the wind in the trees?'
MELO_DIRECTORY = 'vits-melo-tts-zh_en'
KOKORO_RULES = ('phone-zh.fst', 'date-zh.fst', 'number-zh.fst')
MELO_RULES = ('phone.fst', 'date.fst', 'number.fst')


def extract_model(archive, destination, model, filenames):
    directory = destination / model
    directory.mkdir()
    remaining = {f'{model}/{name}': name for name in filenames}
    with tarfile.open(archive, 'r|*') as source:
        for entry in source:
            filename = remaining.pop(entry.name.removeprefix('./'), None)
            if filename is not None:
                if not entry.isfile():
                    raise RuntimeError(f'Invalid model file: {entry.name}')
                with source.extractfile(entry) as asset, (directory / filename).open('wb') as output:
                    shutil.copyfileobj(asset, output)
                if not remaining:
                    break
    if remaining:
        raise RuntimeError(f'Model archive is missing {", ".join(remaining)}')
    return directory


def load_tts(directory, model):
    tokens = str(directory / 'tokens.txt')
    if model == 'kokoro':
        voice = sherpa_onnx.OfflineTtsKokoroModelConfig(
            model=str(directory / 'model.int8.onnx'), voices=str(directory / 'voices.bin'), tokens=tokens,
            lexicon=','.join(str(directory / name) for name in ('lexicon-us-en.txt', 'lexicon-zh.txt')),
        )
        rules = KOKORO_RULES
        models = sherpa_onnx.OfflineTtsModelConfig(kokoro=voice, num_threads=4)
    else:
        voice = sherpa_onnx.OfflineTtsVitsModelConfig(
            model=str(directory / 'model.onnx'), tokens=tokens, lexicon=str(directory / 'lexicon.txt'),
        )
        rules = MELO_RULES
        models = sherpa_onnx.OfflineTtsModelConfig(vits=voice, num_threads=4)
    config = sherpa_onnx.OfflineTtsConfig(
        model=models, rule_fsts=','.join(str(directory / name) for name in rules), max_num_sentences=1,
    )
    if not config.validate():
        raise RuntimeError(f'Invalid {model} configuration')
    return sherpa_onnx.OfflineTts(config)


def record_group(model_directory, directory, model, scripts, speakers):
    tts = load_tts(model_directory, model)
    if tts.num_speakers != len(scripts):
        raise RuntimeError(f'Unexpected {model} speaker count: {tts.num_speakers}')
    for index, speaker in enumerate(speakers, 1):
        config = sherpa_onnx.GenerationConfig()
        config.sid = speaker
        config.speed = 1
        config.silence_scale = 0.2
        text, phonemes = scripts[speaker]
        if phonemes:
            config.phoneme_codepoints = phonemes
        audio = tts.generate(text, config)
        samples = np.asarray(audio.samples)
        if not samples.size or not np.isfinite(samples).all():
            raise RuntimeError(f'{model}/{speaker} did not produce valid audio')
        target = directory / f'{speaker}.wav'
        partial = target.with_suffix('.tmp')
        with wave.open(str(partial), 'wb') as output:
            output.setparams((1, 2, audio.sample_rate, 0, 'NONE', 'not compressed'))
            output.writeframes(np.clip(np.rint(samples * 32768), -32768, 32767).astype('<i2').tobytes())
        partial.replace(target)
        if index % 10 == 0 or index == len(speakers):
            print(f'{model}: generated {index}/{len(speakers)} in batch starting at {speakers[0]}', flush=True)


def read_preview(target, sample_rate):
    with wave.open(str(target), 'rb') as audio:
        frames = audio.getnframes()
        pcm = audio.readframes(frames)
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, sample_rate):
            raise wave.Error(f'Unexpected WAV format: {target}')
        if frames == 0 or len(pcm) != frames * 2:
            raise wave.Error(f'Incomplete WAV: {target}')
    return np.frombuffer(pcm, dtype='<i2').astype(np.float64) / 32768


def measure_preview(target, sample_rate):
    samples = read_preview(target, sample_rate)
    frequencies = parselmouth.Sound(samples, sampling_frequency=sample_rate).to_pitch(
        pitch_floor=60, pitch_ceiling=550,
    ).selected_array['frequency']
    voiced = frequencies[frequencies > 0]
    if not voiced.size:
        raise RuntimeError(f'{target} did not contain a measurable pitch')
    return {'pitchHz': round(float(np.median(voiced)), 1), 'seconds': round(samples.size / sample_rate, 3)}


def record_previews(model_directory, directory, model, scripts, resume):
    directory.mkdir(exist_ok=True)
    sample_rate = 24000 if model == 'kokoro' else 44100
    jobs = []
    for speaker in range(len(scripts)):
        if resume:
            try:
                read_preview(directory / f'{speaker}.wav', sample_rate)
                continue
            except (FileNotFoundError, EOFError, wave.Error):
                pass
        jobs.append(speaker)
    if jobs:
        workers = min(len(jobs), 2)
        with ThreadPoolExecutor(max_workers=workers) as executor:
            batches = [
                executor.submit(record_group, model_directory, directory, model, scripts, jobs[worker::workers])
                for worker in range(workers)
            ]
            for batch in batches:
                batch.result()
    return {speaker: measure_preview(directory / f'{speaker}.wav', sample_rate) for speaker in range(len(scripts))}


def describe_group(profiles, speakers):
    for metric, key, labels in (
        ('pitchHz', 'register', ('低音区', '中音区', '高音区')),
        ('seconds', 'pace', ('稍快', '适中', '稍缓')),
    ):
        lower, upper = np.quantile([profiles[speaker][metric] for speaker in speakers], [1 / 3, 2 / 3])
        for speaker in speakers:
            value = profiles[speaker][metric]
            profiles[speaker][key] = labels[int(value > lower) + int(value > upper)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--resume', action='store_true', help='Reuse complete WAVs from a run with the same models and scripts')
    args = parser.parse_args()
    kokoro_archive = verify_bundle(f'{KOKORO}.tar.bz2', KOKORO_DIGEST)
    melo_archive = verify_bundle('speech-models.tar', BUNDLES['speech-models.tar'])
    previews = OUTPUT / 'previews'
    previews.mkdir(exist_ok=True)
    output_root = OUTPUT.resolve()
    models = output_root / f'preview-models-{secrets.token_hex(8)}'
    models.mkdir()
    try:
        kokoro = extract_model(kokoro_archive, models, KOKORO, (
            'model.int8.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt', 'lexicon-zh.txt', *KOKORO_RULES,
        ))
        melo = extract_model(melo_archive, models, MELO_DIRECTORY, ('model.onnx', 'tokens.txt', 'lexicon.txt', *MELO_RULES))
        mandarin = KokoroMandarin(kokoro).codepoints(CHINESE_TEXT)
        profiles = {
            'kokoro': record_previews(kokoro, previews / 'kokoro', 'kokoro',
                                      [(ENGLISH_TEXT, None)] * 3 + [('', mandarin)] * 100, args.resume),
            'melo': record_previews(melo, previews / 'melo', 'melo', [(CHINESE_TEXT, None)], args.resume),
        }
    finally:
        if models.resolve() == models:
            shutil.rmtree(models)
    describe_group(profiles['kokoro'], range(3, 58))
    describe_group(profiles['kokoro'], range(58, 103))
    metadata = previews / 'profiles.json'
    metadata.write_text(json.dumps(profiles, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    bundle_path = OUTPUT / PREVIEW_BUNDLE
    staged_bundle = bundle_path.with_suffix('.tmp')
    with tarfile.open(staged_bundle, 'w:gz') as bundle:
        bundle.add(metadata, arcname=metadata.name)
        for model, speakers in profiles.items():
            for speaker in speakers:
                name = f'{model}/{speaker}.wav'
                bundle.add(previews / name, arcname=name)
    staged_bundle.replace(bundle_path)
    with bundle_path.open('rb') as bundle:
        print(f'{bundle_path.name}: {hashlib.file_digest(bundle, "sha256").hexdigest()}', flush=True)


if __name__ == '__main__':
    main()
