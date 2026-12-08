from dataclasses import dataclass
from email.message import Message

import requests
from bs4 import BeautifulSoup, NavigableString, Tag

from .models import Catalog, Chapter


class ParseError(Exception):
    pass


def _soup(response: requests.Response) -> BeautifulSoup:
    message = Message()
    message["Content-Type"] = response.headers.get("Content-Type", "text/html")
    return BeautifulSoup(response.content, "html.parser", from_encoding=message.get_content_charset())


def _title(page: BeautifulSoup, selector: str, label: str) -> str:
    element = page.select_one(selector)
    title = " ".join(element.get_text().split()) if element is not None else ""
    if not title:
        raise ParseError(f"未找到{label}，请检查选择器 {selector!r}")
    return title


def _lines(tag: Tag) -> list[str]:
    lines: list[str] = []
    fragments: list[str] = []
    for node in tag.descendants:
        if type(node) is NavigableString:
            # Join before normalizing so inline markup adds no spaces of its own.
            fragments.append(str(node))
        elif isinstance(node, Tag) and node.name == "br":
            lines.append(" ".join("".join(fragments).split()))
            fragments.clear()
    lines.append(" ".join("".join(fragments).split()))
    return [line for line in lines if line]


@dataclass(frozen=True)
class StaticNovelSite:
    book_title: str = "h1"
    chapter_links: str = "#chapters a[href]"
    chapter_title: str = "h1"
    chapter_content: str = "#content"
    paragraph_blocks: str = "p"

    def parse_catalog(self, response: requests.Response) -> Catalog:
        page = _soup(response)
        title = _title(page, self.book_title, "书名")
        links = []
        for element in page.select(self.chapter_links):
            href = element.get("href")
            if isinstance(href, str) and href.strip():
                links.append(href.strip())
        if not links:
            raise ParseError(f"未找到章节链接，请检查选择器 {self.chapter_links!r}")
        return Catalog(title, tuple(links))

    def parse_chapter(self, response: requests.Response) -> Chapter:
        page = _soup(response)
        title = _title(page, self.chapter_title, "章节标题")
        content = page.select_one(self.chapter_content)
        if content is None:
            raise ParseError(f"未找到正文区域，请检查选择器 {self.chapter_content!r}")
        for element in content.select("script, style, noscript"):
            element.decompose()
        paragraphs = tuple(line for block in content.select(self.paragraph_blocks) or [content] for line in _lines(block))
        if not paragraphs:
            raise ParseError(f"章节正文为空，请检查选择器 {self.chapter_content!r}")
        return Chapter(title, response.url, paragraphs)
