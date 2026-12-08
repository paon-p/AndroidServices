import logging
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from threading import Condition
from urllib.parse import urldefrag, urljoin, urlsplit

import requests

from .robots import RobotsPolicy

PRODUCT = "NovelCrawler"
USER_AGENT = f"{PRODUCT}/0.1"
RETRY_STATUSES = {408, 429, 500, 502, 503, 504}
REDIRECT_STATUSES = {301, 302, 303, 307, 308}
MAX_REDIRECTS = 5
RETRIES = 2
MAX_RETRY_WAIT = 30
logger = logging.getLogger(__name__)


class CrawlError(Exception):
    pass


def normalize_url(url: str) -> str:
    try:
        prepared = requests.Request("GET", urldefrag(url).url).prepare().url
        parts = urlsplit(prepared or "")
        valid = (
            parts.scheme in {"http", "https"}
            and parts.hostname is not None
            and parts.username is None
            and parts.password is None
        )
    except (ValueError, requests.RequestException) as exc:
        raise CrawlError(f"无效的 HTTP(S) URL：{url}") from exc
    if not valid or prepared is None:
        raise CrawlError(f"无效的 HTTP(S) URL：{url}")
    return prepared


def _origin(url: str) -> tuple[str, str | None, int]:
    parts = urlsplit(url)
    default_port = 443 if parts.scheme == "https" else 80
    return parts.scheme, parts.hostname, parts.port if parts.port is not None else default_port


def _retry_wait(value: str | None, fallback: int) -> float:
    if not value:
        return fallback
    try:
        return max(fallback, int(value))
    except ValueError:
        try:
            date = parsedate_to_datetime(value)
            if date.tzinfo is None:
                date = date.replace(tzinfo=timezone.utc)
            return max(fallback, (date - datetime.now(timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            return fallback


class RequestPacer:
    def __init__(self, delay: float):
        self._delay = delay
        self._ready_at = 0.0
        self._condition = Condition()
        self._next_ticket = 0
        self._turn = 0

    def wait(self) -> None:
        with self._condition:
            ticket = self._next_ticket
            self._next_ticket += 1
            self._condition.wait_for(lambda: ticket == self._turn)
            while (wait := self._ready_at - time.monotonic()) > 0:
                self._condition.wait(timeout=wait)
            self._ready_at = time.monotonic() + self._delay
            self._turn += 1
            self._condition.notify_all()

    def defer(self, delay: float) -> None:
        with self._condition:
            self._ready_at = max(self._ready_at, time.monotonic() + delay)


class HttpClient:
    def __init__(self, session: requests.Session, start_url: str, delay: float, *, pacer: RequestPacer | None = None):
        self.start_url = normalize_url(start_url)
        self._origin = _origin(self.start_url)
        self._session = session
        self._pacer = pacer if pacer is not None else RequestPacer(delay)
        self._robots: RobotsPolicy | None = None

    def same_origin_url(self, base: str, link: str) -> str:
        try:
            url = normalize_url(urljoin(base, link))
        except ValueError as exc:
            raise CrawlError(f"无效的链接：{link}") from exc
        if _origin(url) != self._origin:
            raise CrawlError(f"链接超出目录页的来源范围：{url}")
        return url

    def _request(self, url: str, *, headers: dict[str, str] | None = None) -> requests.Response:
        for attempt in range(RETRIES + 1):
            self._pacer.wait()
            try:
                response = self._session.get(
                    url,
                    headers={"User-Agent": USER_AGENT, **(headers or {})},
                    timeout=15,
                    allow_redirects=False,
                )
            except (requests.Timeout, requests.ConnectionError):
                if attempt == RETRIES:
                    raise
                retry_wait = 2 ** attempt
            else:
                if response.status_code not in RETRY_STATUSES or attempt == RETRIES:
                    return response
                retry_wait = _retry_wait(response.headers.get("Retry-After"), 2 ** attempt)
                if retry_wait > MAX_RETRY_WAIT:
                    return response
                response.close()
            logger.warning("%.1f 秒后重试 %s", retry_wait, url)
            self._pacer.defer(retry_wait)
        raise AssertionError("重试循环应当返回响应或抛出异常")

    def _follow(
        self, url: str, robots: RobotsPolicy | None = None
    ) -> requests.Response:
        for hop in range(MAX_REDIRECTS + 1):
            if robots is not None and not robots.allows(url):
                raise CrawlError(f"robots.txt 禁止抓取：{url}")
            response = self._request(url)
            if response.status_code not in REDIRECT_STATUSES:
                return response
            with response:
                location = response.headers.get("Location")
                if not location or hop == MAX_REDIRECTS:
                    raise CrawlError(f"无法继续跟随重定向：{url}")
                url = self.same_origin_url(url, location)
        raise AssertionError("重定向循环应当返回响应或抛出异常")

    @staticmethod
    def require_success(response: requests.Response) -> None:
        if not 200 <= response.status_code < 300:
            raise CrawlError(f"HTTP {response.status_code}：{response.url}")

    def get(self, url: str) -> requests.Response:
        url = self.same_origin_url(self.start_url, url)
        if self._robots is None:
            with self._follow(urljoin(self.start_url, "/robots.txt")) as response:
                if response.status_code in {404, 410}:
                    robots_text = ""
                else:
                    self.require_success(response)
                    robots_text = response.content.decode("utf-8-sig", errors="replace")
            self._robots = RobotsPolicy(robots_text, PRODUCT)

        response = self._follow(url, self._robots)
        try:
            self.require_success(response)
        except CrawlError:
            response.close()
            raise
        return response

    def get_direct(self, url: str, *, headers: dict[str, str] | None = None) -> requests.Response:
        url = self.same_origin_url(self.start_url, url)
        return self._request(url, headers=headers)
