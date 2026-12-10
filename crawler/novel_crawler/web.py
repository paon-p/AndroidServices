import argparse
import json
import logging
import re
import shutil
import sqlite3
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote

from .http import CrawlError
from .transfer import TransferError, TransferSettings
from .web_jobs import JobConflict, JobManager

logger = logging.getLogger(__name__)
ASSETS = Path(__file__).with_name("web_assets")
ROUTES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}
SETTINGS_ROUTE = "/api/transfer-settings"
DOWNLOAD = re.compile(r"/api/jobs/([a-f0-9]{32})/download")
JOB_ACTION = re.compile(r"/api/jobs/([a-f0-9]{32})/(resume|delete)")


class WebServer(ThreadingHTTPServer):
    def __init__(self, port: int, directory: Path, workers: int = 2, allowed_hosts: set[str] | None = None):
        self._lease = None
        self.allowed_hosts = allowed_hosts or set()
        super().__init__(("127.0.0.1", port), Handler)
        try:
            directory.mkdir(parents=True, exist_ok=True)
            # Keep a separate database locked so another server cannot reset running jobs.
            self._lease = sqlite3.connect(directory / ".server-lock.sqlite3", timeout=0)
            self._lease.execute("BEGIN EXCLUSIVE")
            self.jobs = JobManager(directory, workers)
        except BaseException:
            self.server_close()
            raise

    def server_close(self) -> None:
        if hasattr(self, "jobs"):
            self.jobs.close()
        super().server_close()
        if self._lease is not None:
            self._lease.close()
            self._lease = None


class Handler(BaseHTTPRequestHandler):
    server: WebServer

    def setup(self) -> None:
        self.request.settimeout(15)
        super().setup()

    def _headers(self, status: int, content_type: str, size: int, filename: str = "") -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
        if filename:
            self.send_header("Content-Disposition", f"attachment; filename=novel.txt; filename*=UTF-8''{quote(filename)}")
        self.end_headers()

    def _json(self, status: int, data: dict) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self._headers(status, "application/json; charset=utf-8", len(body))
        self.wfile.write(body)

    def _error(self, status: int, message: str) -> None:
        self._json(status, {"error": message})

    def _local_request(self) -> bool:
        port = self.server.server_port
        host = self.headers.get("Host")
        if host not in {f"127.0.0.1:{port}", f"localhost:{port}", *self.server.allowed_hosts}:
            self._error(403, "请从本机网页地址访问。")
            return False
        return True

    def do_GET(self) -> None:
        if not self._local_request():
            return
        if self.path in ROUTES:
            name, content_type = ROUTES[self.path]
            body = (ASSETS / name).read_bytes()
            self._headers(200, content_type, len(body))
            self.wfile.write(body)
            return
        jobs = self.server.jobs
        if self.path == "/api/idle":
            self._json(200, {"idle": jobs.idle()})
            return
        if self.path == SETTINGS_ROUTE:
            self._json(200, {"settings": asdict(jobs.transfer_settings())})
            return
        path, _, query = self.path.partition("?")
        if path == "/api/activity":
            page = parse_qs(query, keep_blank_values=True).get("completedPage", ["1"])
            if len(page) != 1 or not re.fullmatch(r"[1-9][0-9]{0,8}", page[0]):
                self._error(400, "无效的已完成任务页码。")
                return
            activity = jobs.activity(int(page[0]))
            for key in ("running", "queued", "recent", "resumable"):
                activity[key] = [asdict(job) for job in activity[key]]
            self._json(200, activity)
            return
        if self.path == "/api/jobs/current":
            job = jobs.current()
            self._json(200, {"job": asdict(job) if job else None})
            return
        download = DOWNLOAD.fullmatch(self.path)
        if download:
            job = jobs.get(download[1])
            if job and job.filename:
                path = jobs.export_path(job.filename)
                if path is not None:
                    self._download(path)
                    return
        self._error(404, "找不到请求的页面或 TXT 文件。")

    def _download(self, path: Path) -> None:
        try:
            stream = path.open("rb")
        except OSError:
            self._error(404, "找不到导出的 TXT 文件。")
            return
        with stream:
            self._headers(200, "text/plain; charset=utf-8", path.stat().st_size, path.name)
            shutil.copyfileobj(stream, self.wfile)

    def do_POST(self) -> None:
        if not self._local_request():
            return
        job_action = JOB_ACTION.fullmatch(self.path)
        if not job_action and self.path not in {"/api/jobs", SETTINGS_ROUTE, "/api/files/transfer"}:
            self._error(404, "找不到请求的页面。")
            return
        origin = self.headers.get("Origin")
        if origin is not None and origin != f'http://{self.headers["Host"]}':
            self._error(403, "请从本机网页提交操作。")
            return
        if self.headers.get_content_type() != "application/json":
            self._error(415, "请求必须使用 JSON 格式。")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4096:
                raise ValueError
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise ValueError
        except (ValueError, TimeoutError):
            self._error(400, "请求数据格式无效。")
            return

        jobs = self.server.jobs
        try:
            if self.path == SETTINGS_ROUTE:
                settings = TransferSettings.parse(data)
                jobs.set_transfer_settings(settings)
                self._json(200, {"settings": asdict(settings)})
            elif self.path == "/api/files/transfer":
                filename = data.get("filename")
                path = jobs.export_path(filename) if isinstance(filename, str) else None
                if path is None:
                    self._error(404, "找不到要传输的 TXT 文件。")
                    return
                jobs.manual_transfer(path)
                self._json(200, {"message": "已传输到设备。"})
            elif job_action and job_action[2] == "delete":
                jobs.delete_failed(job_action[1])
                self._json(200, {"message": "失败任务已删除。"})
            elif job_action:
                job = jobs.start("", resume_id=job_action[1])
                self._json(202, {"job": asdict(job)})
            else:
                url = data.get("url")
                if not isinstance(url, str) or not 0 < len(url.strip()) <= 2048:
                    raise ValueError("请输入有效的小说链接。")
                job = jobs.start(url)
                self._json(202, {"job": asdict(job)})
        except (ValueError, CrawlError) as exc:
            self._error(400, str(exc))
        except JobConflict as exc:
            self._error(409, str(exc))
        except TransferError as exc:
            self._error(502, str(exc))
        except (OSError, sqlite3.Error):
            logger.exception("无法读写本地任务数据")
            self._error(500, "无法读写本地任务数据，请查看运行终端。")

    def log_request(self, code="-", size="-") -> None:
        if self.path.partition("?")[0] not in {"/api/jobs/current", "/api/activity", "/api/idle"} or str(code) != "200":
            super().log_request(code, size)


def main() -> None:
    parser = argparse.ArgumentParser(description="启动本地小说抓取网页")
    parser.add_argument("--port", type=int, default=8765, help="本地端口，默认 8765")
    parser.add_argument("--directory", type=Path, default=Path("output/web"), help="任务和导出文件目录")
    parser.add_argument("--allowed-host", action="append", default=[], help="允许经反向代理访问的 Host，可重复指定")
    parser.add_argument("--workers", type=int, choices=range(1, 5), default=2, help="同时运行的抓取任务数，默认 2")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port 必须在 1 至 65535 之间")
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(message)s")
    try:
        server = WebServer(args.port, args.directory, args.workers, set(args.allowed_host))
    except (OSError, sqlite3.Error) as exc:
        parser.exit(1, f"无法启动本地网页：{exc}\n")
    with server:
        print(f"请在浏览器打开 http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
