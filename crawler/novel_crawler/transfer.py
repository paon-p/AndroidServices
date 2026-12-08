import json
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import requests

from .http import CrawlError, normalize_url
from .output import atomic_text


@dataclass(frozen=True)
class TransferSettings:
    enabled: bool = False
    url: str = ""

    @classmethod
    def parse(cls, data: object) -> "TransferSettings":
        if not isinstance(data, dict) or type(data.get("enabled")) is not bool:
            raise ValueError("自动传输开关的值无效。")
        url = data.get("url")
        if not isinstance(url, str) or len(url) > 2048:
            raise ValueError("设备传输网址无效。")
        url = url.strip()
        if url:
            url = _normalize_device_url(url)
        elif data["enabled"]:
            raise ValueError("请填写设备传输网址。")
        return cls(data["enabled"], url)

    @classmethod
    def load(cls, path: Path) -> "TransferSettings":
        try:
            with path.open(encoding="utf-8") as stream:
                return cls.parse(json.load(stream))
        except FileNotFoundError:
            return cls()

    def save(self, path: Path) -> None:
        with atomic_text(path) as stream:
            json.dump(asdict(self), stream, ensure_ascii=False, indent=2)
            stream.write("\n")


def _normalize_device_url(url: str) -> str:
    try:
        if any(char.isspace() or ord(char) < 32 or char in "\\?#" for char in url):
            raise ValueError
        url = normalize_url(url)
        parts = urlsplit(url)
        if parts.username is not None or parts.port == 0:
            raise ValueError
    except (CrawlError, ValueError) as exc:
        raise ValueError("请填写设备显示的 HTTP 或 HTTPS 传输网址。") from exc
    return url


class TransferError(Exception):
    pass


def send_book(device_url: str, path: Path, filename: str) -> None:
    # Duokan Wi-Fi transfer accepts a multipart 'newfile' at the 'files' endpoint.
    parts = urlsplit(device_url)
    upload_path = parts.path.rstrip("/")
    if not upload_path.endswith("/files"):
        upload_path += "/files"
    endpoint = urlunsplit((parts.scheme, parts.netloc, upload_path, "", ""))
    try:
        with path.open("rb") as book, requests.Session() as session:
            session.trust_env = False
            with session.post(
                endpoint,
                files={"newfile": (filename, book, "text/plain")},
                timeout=(5, 45),
                allow_redirects=False,
                stream=True,
            ) as response:
                if not 200 <= response.status_code < 300:
                    raise TransferError(f"设备返回 HTTP {response.status_code}，请检查传输网址和设备状态。")
    except requests.Timeout as exc:
        raise TransferError("连接或上传超时，请检查设备的传输页面和网络。") from exc
    except requests.RequestException as exc:
        raise TransferError("无法向设备上传，请检查传输网址和网络。") from exc
