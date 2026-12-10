import re
from collections.abc import Callable, Mapping
from dataclasses import replace
from urllib.parse import urljoin, urlsplit

import requests

from .alicesw_api import AliceSwSession, chapter_metadata, chapter_paragraphs
from .crawl import CrawlProgress, crawl
from .http import CrawlError, HttpClient, RequestPacer
from .models import Catalog, Chapter, Novel
from .site import ParseError, StaticNovelSite, _soup

ORIGIN = "https://www.alicesw.com"
CHAPTER_PATH = re.compile(r"/book/[0-9]+/[a-zA-Z0-9]+\.html")
BOOK_PATH = re.compile(r"/novel/[0-9]+\.html")
CATALOG_PATH = re.compile(r"/other/chapters/id/[0-9]+\.html")
CURRENT_BOOK_PATH = re.compile(r"/books/[0-9]+/?")
CURRENT_CHAPTER_PATH = re.compile(r"/read/[0-9]+/?")
CURRENT_SITE = StaticNovelSite(
    book_title="main .book-detail-page h1",
    chapter_links='#chapters a[href^="/read/"]',
    chapter_title="main header h2",
    chapter_content='main article [class*="ChapterContent_content__"]',
    paragraph_blocks=":scope > div, :scope > p",
)


def normalize_book_url(value: str) -> str:
    try:
        parts = urlsplit(value.strip())
    except ValueError as exc:
        raise CrawlError("小说链接格式无效") from exc
    if (
        parts.scheme not in {"http", "https"}
        or parts.netloc.lower() not in {"www.alicesw.com", "alicesw.com"}
        or not any(pattern.fullmatch(parts.path) for pattern in (
            CHAPTER_PATH, BOOK_PATH, CATALOG_PATH, CURRENT_BOOK_PATH, CURRENT_CHAPTER_PATH,
        ))
    ):
        raise CrawlError("请输入爱丽丝书屋的章节页、目录页或书籍主页链接。")
    return ORIGIN + parts.path.rstrip("/")


class AliceSwSite(StaticNovelSite):
    def parse_catalog(self, response: requests.Response) -> Catalog:
        catalog = super().parse_catalog(response)
        links: list[str] = []
        for href in catalog.links:
            try:
                path = urlsplit(urljoin(response.url, href)).path
            except ValueError:
                continue
            if CHAPTER_PATH.fullmatch(path):
                links.append(href)
        if not links:
            raise ParseError(f"目录中未找到小说章节链接（{response.url}）")
        return Catalog(catalog.title, tuple(links))


def _find_link(
    http: HttpClient,
    response: requests.Response,
    path_pattern: re.Pattern[str],
    label: str,
) -> str:
    candidates: set[str] = set()
    preferred: set[str] = set()
    for tag in _soup(response).select("a[href]"):
        href = tag.get("href")
        if not isinstance(href, str):
            continue
        try:
            url = http.same_origin_url(response.url, href)
        except CrawlError:
            continue
        if not path_pattern.fullmatch(urlsplit(url).path):
            continue
        candidates.add(url)
        if label in tag.get_text(strip=True):
            preferred.add(url)
    matches = preferred or candidates
    if len(matches) != 1:
        raise ParseError(f"未找到唯一的{label}链接：{response.url}")
    return next(iter(matches))


def _current_book_url(http: HttpClient, chapter_url: str, *, authenticated: bool) -> str:
    with (http.get_direct(chapter_url) if authenticated else http.get(chapter_url)) as response:
        http.require_success(response)
        return normalize_book_url(_find_link(http, response, CURRENT_BOOK_PATH, "目录"))


def resolve_book_url(url: str, *, pacer: RequestPacer, authenticated: bool) -> str:
    if not CURRENT_CHAPTER_PATH.fullmatch(urlsplit(url).path):
        return url
    with requests.Session() as session:
        http = HttpClient(session, url, delay=1.0, pacer=pacer)
        return _current_book_url(http, url, authenticated=authenticated)


def book_key(url: str) -> str:
    path = urlsplit(normalize_book_url(url)).path
    if CURRENT_BOOK_PATH.fullmatch(path) or CURRENT_CHAPTER_PATH.fullmatch(path):
        return path
    # The legacy book page, catalog and chapter URLs all include the legacy book ID.
    return f"legacy:{re.search(r'[0-9]+', path)[0]}"


def _current_catalog(response: requests.Response) -> tuple[Catalog, int]:
    catalog = CURRENT_SITE.parse_catalog(response)
    heading = _soup(response).select_one("#chapters h2")
    total = re.search(r"全\s*([0-9]+)\s*章", heading.get_text(" ", strip=True)) if heading else None
    if total is None or int(total[1]) < 1:
        raise ParseError(f"未找到目录的总章节数：{response.url}")
    return catalog, int(total[1])


def _crawl_current_book(
    http: HttpClient,
    seed: str,
    on_progress: Callable[[CrawlProgress], None],
    saved_chapters: Mapping[str, Chapter] | None,
    on_chapter: Callable[[str, Chapter, CrawlProgress], None] | None,
) -> Novel:
    catalog_url = seed
    if CURRENT_CHAPTER_PATH.fullmatch(urlsplit(seed).path):
        catalog_url = _current_book_url(http, seed, authenticated=False)

    with http.get(catalog_url) as response:
        catalog, total = _current_catalog(response)
        url = http.same_origin_url(response.url, catalog.links[0])

    on_progress(CrawlProgress(catalog.title, total))
    chapters: list[Chapter] = []
    seen: set[str] = set()
    while url:
        seen.add(url)
        cached = saved_chapters.get(url) if saved_chapters is not None else None
        if cached is not None:
            chapter = cached
        else:
            with http.get(url) as response:
                book_url = _find_link(http, response, CURRENT_BOOK_PATH, "目录")
                if book_url.rstrip("/") != catalog_url.rstrip("/"):
                    raise ParseError(f"章节导航跳到了其他书籍：{response.url}")
                page = _soup(response)
                next_link = next(
                    (link["href"] for link in page.select('main nav a[href]')
                     if link.get_text(strip=True) == "下一章"),
                    "",
                )
                next_url = http.same_origin_url(response.url, next_link) if next_link else ""
                if next_url and not CURRENT_CHAPTER_PATH.fullmatch(urlsplit(next_url).path):
                    raise ParseError(f"下一章链接无效：{next_url}")
                chapter = replace(CURRENT_SITE.parse_chapter(response), next_url=next_url)
        completed = len(chapters) + 1
        if not chapter.next_url and completed != total:
            raise ParseError(f"章节导航提前结束：已找到 {completed} / {total} 章")
        if chapter.next_url and (chapter.next_url in seen or completed == total):
            raise ParseError(f"章节导航重复或超过目录章数：{chapter.next_url}")
        chapters.append(chapter)
        progress = CrawlProgress(catalog.title, total, completed, chapter.title)
        if cached is None and on_chapter:
            on_chapter(url, chapter, progress)
        on_progress(progress)
        url = chapter.next_url
    return Novel(catalog.title, catalog_url, tuple(chapters))


def _current_chapter_number(url: str) -> int:
    path = urlsplit(url).path.rstrip("/")
    if not CURRENT_CHAPTER_PATH.fullmatch(path):
        raise ParseError(f"章节链接无效：{url}")
    return int(path.rsplit("/", 1)[1])


def _crawl_authenticated_book(
    http: HttpClient,
    account: AliceSwSession,
    seed: str,
    on_progress: Callable[[CrawlProgress], None],
    saved_chapters: Mapping[str, Chapter] | None,
    on_chapter: Callable[[str, Chapter, CrawlProgress], None] | None,
) -> Novel:
    catalog_url = seed
    if CURRENT_CHAPTER_PATH.fullmatch(urlsplit(seed).path):
        catalog_url = _current_book_url(http, seed, authenticated=True)
    with http.get_direct(catalog_url) as response:
        http.require_success(response)
        catalog, total = _current_catalog(response)
        visible = [
            _current_chapter_number(http.same_origin_url(catalog_url, link))
            for link in catalog.links
        ]
    first = account.get(http, f"/chapters/{visible[0]}")
    book_id = chapter_metadata(first, visible[0]).get("book_id")
    if type(book_id) is not int or book_id < 1:
        raise ParseError("爱丽丝书屋接口未返回有效的书籍编号。")
    rows = account.get(http, f"/books/{book_id}/chapters")
    if not isinstance(rows, list):
        raise ParseError("爱丽丝书屋接口未返回章节目录。")
    if len(rows) != total:
        raise ParseError(f"登录后的目录章节数与书籍页面不匹配：{len(rows)} / {total} 章")
    numbers = [row.get("chapter_no") if isinstance(row, dict) else None for row in rows]
    if any(type(number) is not int or number < 1 for number in numbers):
        raise ParseError("爱丽丝书屋目录含有无效章节编号。")
    if numbers[:len(visible)] != visible or len(set(numbers)) != len(numbers):
        raise ParseError("登录后的目录与书籍页面不匹配，或含有重复章节。")

    urls = [f"{ORIGIN}/read/{number}" for number in numbers]
    on_progress(CrawlProgress(catalog.title, total))
    chapters: list[Chapter] = []
    for index, (number, url) in enumerate(zip(numbers, urls)):
        next_url = urls[index + 1] if index + 1 < total else ""
        chapter = saved_chapters.get(url) if saved_chapters is not None else None
        fetch = chapter is None or chapter.next_url != next_url
        if fetch:
            data = first if index == 0 else account.get(http, f"/chapters/{number}")
            metadata = chapter_metadata(data, number)
            if metadata.get("book_id") != book_id:
                raise ParseError(f"章节 {number} 不属于当前书籍。")
            title = metadata.get("display_title") or metadata.get("title")
            if not isinstance(title, str) or not title.strip():
                raise ParseError(f"章节标题为空：{number}")
            chapter = Chapter(title.strip(), url, chapter_paragraphs(data, number), next_url)
        chapters.append(chapter)
        progress = CrawlProgress(catalog.title, total, index + 1, chapter.title)
        if fetch and on_chapter:
            on_chapter(url, chapter, progress)
        on_progress(progress)
    return Novel(catalog.title, catalog_url, tuple(chapters))


def crawl_book(
    url: str,
    on_progress: Callable[[CrawlProgress], None],
    *,
    saved_chapters: Mapping[str, Chapter] | None = None,
    on_chapter: Callable[[str, Chapter, CrawlProgress], None] | None = None,
    pacer: RequestPacer | None = None,
    account: AliceSwSession | None = None,
) -> Novel:
    seed = normalize_book_url(url)
    path = urlsplit(seed).path
    site = AliceSwSite(
        book_title="h1",
        chapter_links=".mulu_list a[href]",
        chapter_title=".j_chapterName",
        chapter_content=".j_readContent",
    )
    with requests.Session() as session:
        http = HttpClient(session, seed, delay=1.0, pacer=pacer)
        if CURRENT_BOOK_PATH.fullmatch(path) or CURRENT_CHAPTER_PATH.fullmatch(path):
            if account is not None and account.path.is_file():
                return _crawl_authenticated_book(http, account, seed, on_progress, saved_chapters, on_chapter)
            return _crawl_current_book(http, seed, on_progress, saved_chapters, on_chapter)
        if CATALOG_PATH.fullmatch(path):
            catalog = seed
        else:
            book = seed
            if CHAPTER_PATH.fullmatch(path):
                with http.get(seed) as response:
                    book = _find_link(http, response, BOOK_PATH, "书页")
            with http.get(book) as response:
                catalog = _find_link(http, response, CATALOG_PATH, "查看所有章节")
        return crawl(http, site, catalog_url=catalog, on_progress=on_progress,
                     saved_chapters=saved_chapters, on_chapter=on_chapter)
