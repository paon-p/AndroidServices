from dataclasses import dataclass


@dataclass(frozen=True)
class Catalog:
    title: str
    links: tuple[str, ...]


@dataclass(frozen=True)
class Chapter:
    title: str
    url: str
    paragraphs: tuple[str, ...]
    next_url: str = ""


@dataclass(frozen=True)
class Novel:
    title: str
    catalog_url: str
    chapters: tuple[Chapter, ...]
