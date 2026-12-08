import json
import re
from pathlib import Path
from threading import Lock

import requests
from bs4 import BeautifulSoup

from .http import CrawlError, HttpClient
from .output import atomic_text
from .site import ParseError, _lines

API_PATH = "/api/v1"
HTML_BLOCK = re.compile(r"<(?:p|div|br)(?=[\s/>])", re.IGNORECASE)


def _token_pair(data: object) -> tuple[str, str]:
    if isinstance(data, dict):
        access = data.get("access_token")
        refresh = data.get("refresh_token")
        if all(isinstance(token, str) and token and token.isascii() and not any(
            char.isspace() for char in token
        ) for token in (access, refresh)):
            return access, refresh
    raise CrawlError("爱丽丝书屋登录会话格式无效，请重新登录。")


def _api_data(response: requests.Response) -> object:
    try:
        result = response.json()
    except ValueError as exc:
        raise CrawlError(f"爱丽丝书屋接口返回了无效数据（HTTP {response.status_code}）。") from exc
    if 200 <= response.status_code < 300 and isinstance(result, dict) and result.get("code") == 200:
        return result.get("data")
    raise CrawlError(f"爱丽丝书屋接口请求失败（HTTP {response.status_code}）。")


class AliceSwSession:
    def __init__(self, path: Path):
        self.path = path
        self._lock = Lock()

    def _read(self) -> tuple[str, str]:
        try:
            return _token_pair(json.loads(self.path.read_text(encoding="utf-8")))
        except (ValueError, OSError) as exc:
            raise CrawlError("无法读取爱丽丝书屋登录会话，请重新登录。") from exc

    def _renew(self, http: HttpClient, rejected: str) -> str:
        with self._lock:
            access, refresh = self._read()
            if access != rejected:
                return access
            url = http.same_origin_url(http.start_url, f"{API_PATH}/auth/refresh")
            with requests.post(url, json={"refresh_token": refresh}, timeout=15, allow_redirects=False) as response:
                if response.status_code in {400, 401, 403}:
                    raise CrawlError("爱丽丝书屋登录会话已失效，请重新登录后恢复任务。")
                access, refresh = _token_pair(_api_data(response))
            with atomic_text(self.path, prefix=f"{self.path.name}-") as stream:
                json.dump({"access_token": access, "refresh_token": refresh}, stream)
            return access

    def get(self, http: HttpClient, path: str) -> object:
        access, _ = self._read()
        with http.get_direct(f"{API_PATH}{path}", headers={"Authorization": f"Bearer {access}"}) as response:
            if response.status_code != 401:
                return _api_data(response)
        access = self._renew(http, access)
        with http.get_direct(f"{API_PATH}{path}", headers={"Authorization": f"Bearer {access}"}) as response:
            if response.status_code == 401:
                raise CrawlError("爱丽丝书屋登录会话已失效，请重新登录后恢复任务。")
            return _api_data(response)


def chapter_metadata(data: object, number: int) -> dict:
    chapter = data.get("chapter") if isinstance(data, dict) else None
    if not isinstance(chapter, dict) or chapter.get("chapter_no") != number:
        raise ParseError(f"爱丽丝书屋返回的章节编号与请求不一致：{number}")
    return chapter


def chapter_paragraphs(data: dict, number: int) -> tuple[str, ...]:
    if data.get("can_read") is not True:
        raise CrawlError(f"当前爱丽丝书屋账号无法阅读章节 {number}。")
    content = data.get("content")
    if not isinstance(content, str) or not content.strip():
        raise ParseError(f"章节正文为空：{number}")
    if not HTML_BLOCK.search(content):
        return tuple(line for raw in content.splitlines() if (line := raw.strip()))
    page = BeautifulSoup(content, "html.parser")
    for element in page.select("script, style, noscript"):
        element.decompose()
    blocks = page.select("p, div:not(:has(p, div))")
    paragraphs = tuple(line for block in blocks or [page] for line in _lines(block))
    if not paragraphs:
        raise ParseError(f"章节正文为空：{number}")
    return paragraphs
