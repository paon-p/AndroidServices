import argparse
import logging
import math
from pathlib import Path

import requests
from soupsieve import SelectorSyntaxError

from .crawl import crawl
from .http import CrawlError, HttpClient
from .output import save
from .site import ParseError, StaticNovelSite

logger = logging.getLogger(__name__)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="从静态小说目录页抓取章节并导出")
    parser.add_argument("url", help="小说目录页的 HTTP(S) URL")
    parser.add_argument("--output", type=Path, default=Path("output/novel.json"), help=".json 或 .txt 输出路径")
    parser.add_argument("--max-chapters", type=int, help="最多导出的章节数，默认读取整个目录")
    parser.add_argument("--delay", type=float, default=1.0, help="请求起始时间的最小间隔，单位秒，默认 1")
    parser.add_argument("--book-title", default=StaticNovelSite.book_title, help="书名的 CSS 选择器")
    parser.add_argument("--chapter-links", default=StaticNovelSite.chapter_links, help="章节链接的 CSS 选择器")
    parser.add_argument("--chapter-title", default=StaticNovelSite.chapter_title, help="章节标题的 CSS 选择器")
    parser.add_argument("--chapter-content", default=StaticNovelSite.chapter_content, help="章节正文的 CSS 选择器")
    args = parser.parse_args(argv)
    if args.output.suffix.lower() not in {".json", ".txt"}:
        parser.error("--output 必须以 .json 或 .txt 结尾")
    if args.max_chapters is not None and args.max_chapters < 1:
        parser.error("--max-chapters 必须是正整数")
    if not math.isfinite(args.delay) or args.delay <= 0:
        parser.error("--delay 必须是有限的正数")

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        site = StaticNovelSite(args.book_title, args.chapter_links, args.chapter_title, args.chapter_content)
        with requests.Session() as session:
            novel = crawl(HttpClient(session, args.url, args.delay), site, args.max_chapters)
        save(novel, args.output)
    except (CrawlError, ParseError, SelectorSyntaxError, requests.RequestException, OSError) as exc:
        logger.error("%s", exc)
        return 1
    except KeyboardInterrupt:
        logger.warning("抓取已中断")
        return 130
    logger.info("已导出 %d 章到 %s", len(novel.chapters), args.output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
