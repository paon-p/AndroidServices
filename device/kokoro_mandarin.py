"""Convert Mandarin text to the phonemes expected by Kokoro v1.1."""
import os
from pathlib import Path
import re
import sys
import unicodedata

MAX_PHONEMES = 510
SENTENCE_BREAK = re.compile(r'(?<=[.!?;])\s+|\n+')
LONG_DIGIT_SEQUENCE = re.compile(r'\d(?:[ -]?\d){6,}')


class UnsupportedText(ValueError):
    pass


class KokoroMandarin:
    def __init__(self, model_directory):
        from misaki.zh import ZHG2P

        self.symbols = {
            line.rsplit(' ', 1)[0]
            for line in (model_directory / 'tokens.txt').read_text(encoding='utf-8').splitlines()
        }
        self.english_path = model_directory / 'lexicon-us-en.txt'
        self.english = None
        self.g2p = ZHG2P(version='1.1', en_callable=self.english_phonemes)

    def english_phonemes(self, text):
        if self.english is None:
            self.english = {}
            with self.english_path.open(encoding='utf-8') as lexicon:
                for line in lexicon:
                    entry = line.split()
                    if entry:
                        word, *phonemes = entry
                        self.english.setdefault(word, ''.join(phonemes))
        try:
            return ' '.join(self.english[word.lower()] for word in text.split())
        except KeyError as error:
            raise UnsupportedText from error

    def codepoints(self, text):
        if LONG_DIGIT_SEQUENCE.search(text):
            raise UnsupportedText
        phonemes, _ = self.g2p(unicodedata.normalize('NFC', text))
        if set(phonemes) - self.symbols - {'\n'}:
            raise UnsupportedText

        sentences = []
        for segment in SENTENCE_BREAK.split(phonemes):
            sentence = segment.strip(' /')
            while len(sentence) > MAX_PHONEMES:
                limit = MAX_PHONEMES + 1
                boundary = max(sentence.rfind('/', 0, limit), sentence.rfind(' ', 0, limit))
                if boundary <= 0:
                    raise UnsupportedText
                sentences.append(sentence[:boundary])
                sentence = sentence[boundary + 1:].lstrip(' /')
            if any(symbol.isalpha() for symbol in sentence):
                sentences.append(sentence)
        if not sentences:
            raise UnsupportedText
        return [[ord(symbol) for symbol in sentence] for sentence in sentences]


def main():
    frontend, model, output, speaker, speed, pause, *legacy = sys.argv[1:]
    frontend = Path(frontend)
    sys.path.insert(0, str(frontend / 'python'))
    try:
        sentences = KokoroMandarin(Path(model)).codepoints(legacy[-1])
    except (ValueError, ImportError):
        os.execv(legacy[0], legacy)
    phonemes = Path(output).with_suffix('.phonemes')
    phonemes.write_text('\n'.join(' '.join(map(str, sentence)) for sentence in sentences), encoding='ascii')
    runner = str(frontend / 'kokoro-phonemes')
    os.execv(runner, [runner, model, str(phonemes), output, speaker, speed, pause])


if __name__ == '__main__':
    main()
