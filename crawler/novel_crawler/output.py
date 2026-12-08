import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import TextIO

from .models import Novel


@contextmanager
def atomic_text(path: Path, *, prefix: str = ".novel-") -> Iterator[TextIO]:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", dir=path.parent,
            prefix=prefix, suffix=".tmp", delete=False,
        ) as stream:
            temporary = Path(stream.name)
            yield stream
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def save(novel: Novel, path: Path) -> None:
    with atomic_text(path) as stream:
        if path.suffix.lower() == ".json":
            json.dump(asdict(novel), stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        else:
            stream.write(novel.title + "\n")
            for chapter in novel.chapters:
                stream.write(chapter.title + "\n")
                stream.writelines(paragraph + "\n" for paragraph in chapter.paragraphs)
