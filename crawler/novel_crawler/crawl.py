import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Protocol

import requests

from .http import CrawlError, HttpClient
from .models import Catalog, Chapter, Novel
from .site import ParseError

logger = logging.getLogger(__name__)


class Site(Protocol):
    def parse_catalog(self, response: requests.Response) -> Catalog: ...

    def parse_chapter(self, response: requests.Response) -> Chapter: ...


@dataclass(frozen=True)
class CrawlProgress:
    title: str
    total: int
    completed: int = 0
    chapter_title: str = ""


def crawl(
    http: HttpClient,
    site: Site,
    max_chapters: int | None = None,
    *,
    catalog_url: str | None = None,
    on_progress: Callable[[CrawlProgress], None] | None = None,
    saved_chapters: Mapping[str, Chapter] | None = None,
    on_chapter: Callable[[str, Chapter, CrawlProgress], None] | None = None,
) -> Novel:
    requested_catalog = catalog_url or http.start_url
    with http.get(requested_catalog) as response:
        catalog_url = response.url
        catalog = site.parse_catalog(response)

    seen = {catalog_url, requested_catalog}
    urls: dict[str, None] = {}
    for link in catalog.links:
        try:
            url = http.same_origin_url(catalog_url, link)
        except CrawlError as exc:
            logger.warning("跳过章节链接：%s", exc)
            continue
        if url not in seen:
            urls[url] = None

    total = len(urls) if max_chapters is None else min(len(urls), max_chapters)
    logger.info("读取目录 %s（%d 个章节链接）", catalog.title, len(urls))
    if on_progress:
        on_progress(CrawlProgress(catalog.title, total))
    chapters: list[Chapter] = []
    for url in urls:
        if url in seen:
            continue
        seen.add(url)
        cached = saved_chapters.get(url) if saved_chapters is not None else None
        if cached is not None:
            if cached.url != url and cached.url in seen:
                continue
            seen.add(cached.url)
            chapter = cached
        else:
            with http.get(url) as response:
                if response.url != url and response.url in seen:
                    continue
                seen.add(response.url)
                try:
                    chapter = site.parse_chapter(response)
                except ParseError as exc:
                    raise ParseError(f"{response.url}：{exc}") from exc
        chapters.append(chapter)
        progress = CrawlProgress(catalog.title, total, len(chapters), chapter.title)
        if cached is None and on_chapter:
            on_chapter(url, chapter, progress)
        if on_progress:
            on_progress(progress)
        if max_chapters is not None and len(chapters) >= max_chapters:
            break
    if not chapters:
        raise CrawlError("没有找到可用的章节")
    return Novel(catalog.title, catalog_url, tuple(chapters))
