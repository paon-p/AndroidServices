import logging
import os
import re
from dataclasses import replace
from pathlib import Path
from threading import Lock, Thread
from uuid import uuid4

import requests

from .alicesw import crawl_book
from .alicesw_api import AliceSwSession
from .crawl import CrawlProgress
from .http import CrawlError, RequestPacer
from .job_store import ACTIVE, QUEUED, RESUMABLE, Job, JobStore
from .models import Chapter
from .output import save
from .site import ParseError
from .transfer import TransferError, TransferSettings, send_book

logger = logging.getLogger(__name__)
EXPORT_SUFFIX = re.compile(r"-[a-f0-9]{32}(?=\.txt$)")


class JobConflict(Exception):
    pass


class JobStopped(Exception):
    pass


class JobManager:
    def __init__(self, directory: Path, workers: int = 2):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)
        self._lock = Lock()
        self._upload_lock = Lock()
        self._closed = False
        self._workers = workers
        self._running: dict[str, Job] = {}
        self._pacer = RequestPacer(1.0)
        self._alicesw_session = AliceSwSession(directory / ".alicesw-session.json")
        self._store = JobStore(directory)
        events = os.environ.get("QQ_EVENTS_DIR")
        self._notification_dir = Path(events) if events else None
        self._settings_path = directory / ".transfer.json"
        try:
            self._transfer = TransferSettings.load(self._settings_path)
        except (OSError, ValueError):
            logger.exception("无法读取自动传输设置，已关闭自动传输")
            self._transfer = TransferSettings()
        for job in self._store.by_status(ACTIVE):
            name = job.title or job.url
            if job.status == "transferring" and self.export_path(job.filename):
                self._store.save(replace(job, status="complete", transfer_result="unknown"),
                                 f"《{name}》传输结果未确认，请检查设备。", finished=True)
            else:
                self._store.save(replace(job, status="interrupted"),
                                 f"《{name}》任务中断，已保存 {job.completed} 章。")
        with self._lock:
            self._dispatch()

    def close(self) -> None:
        with self._lock:
            self._closed = True

    def transfer_settings(self) -> TransferSettings:
        with self._lock:
            return self._transfer

    def set_transfer_settings(self, settings: TransferSettings) -> None:
        with self._lock:
            settings.save(self._settings_path)
            self._transfer = settings
            state = "开启" if settings.enabled else "关闭"
            self._store.log(f"已保存设备传输设置，自动传输{state}。")

    def current(self) -> Job | None:
        with self._lock:
            return self._store.latest()

    def idle(self) -> bool:
        with self._lock:
            return (not self._running and not self._upload_lock.locked()
                    and not self._store.by_status({QUEUED}))

    def get(self, job_id: str) -> Job | None:
        return self._store.get(job_id)

    def activity(self) -> dict:
        with self._lock:
            running = [job for job in self._running.values() if job.status in ACTIVE]
            queued = self._store.by_status({QUEUED})
            recent = self._store.by_status({"complete"}, newest_first=True, limit=20)
            resumable = self._store.by_status(RESUMABLE, newest_first=True)
            events = self._store.events()
        files = [path.name for path in self.directory.glob("*.txt") if self.export_path(path.name)]
        return {
            "running": running, "queued": queued, "recent": recent, "resumable": resumable,
            "workers": self._workers, "events": events, "files": sorted(files),
        }

    def export_path(self, name: str) -> Path | None:
        if not name.endswith(".txt") or any(char in name for char in "/\\:\x00"):
            return None
        path = self.directory / name
        return path if not path.is_symlink() and path.is_file() else None

    def start(self, url: str, *, resume_id: str = "") -> Job:
        with self._lock:
            if self._closed:
                raise JobConflict("服务正在关闭。")
            if resume_id:
                previous = self._store.get(resume_id)
                if previous is None or previous.status not in RESUMABLE:
                    raise JobConflict("找不到可恢复的任务。")
                job = replace(previous, status=QUEUED, error="")
                message = f"恢复任务已入队：{job.title or job.url}，已保存 {job.completed} 章。"
            else:
                job = Job(uuid4().hex, url, status=QUEUED)
                message = f"新任务已入队：{url}"
            self._store.save(job, message)
            self._dispatch()
            return self._running.get(job.id, job)

    def delete_failed(self, job_id: str) -> None:
        with self._lock:
            if not self._store.delete_failed(job_id):
                raise JobConflict("找不到可删除的失败任务。")

    def _dispatch(self) -> None:
        free = self._workers - len(self._running)
        if self._closed or free <= 0:
            return
        for job in self._store.by_status({QUEUED}, limit=free):
            job = replace(job, status="discovering")
            self._store.save(job, f"开始抓取：{job.title or job.url}")
            self._running[job.id] = job
            try:
                Thread(target=self._run, args=(job,), daemon=True).start()
            except RuntimeError:
                self._running.pop(job.id)
                self._store.save(replace(job, status="failed", error="无法启动抓取线程。"),
                                 f"无法启动抓取线程：{job.title or job.url}")
                logger.exception("无法启动抓取线程")

    def _update(self, job_id: str, message: str = "", *, checkpoint: tuple[str, Chapter] | None = None,
                finished: bool = False, **changes) -> None:
        with self._lock:
            if self._closed:
                raise JobStopped
            job = replace(self._running[job_id], **changes)
            self._store.save(job, message, checkpoint=checkpoint, finished=finished)
            self._running[job_id] = job
            if finished and self._notification_dir:
                try:
                    (self._notification_dir / f"crawler-{job.id}").touch(mode=0o600)
                except OSError:
                    logger.warning("无法登记抓取完成通知，任务 %s", job.id)

    def _run(self, job: Job) -> None:
        def report(progress: CrawlProgress) -> None:
            if progress.completed == 0:
                self._update(job.id, f"已读取《{progress.title}》目录，共 {progress.total} 章。",
                             status="crawling", title=progress.title, total=progress.total)

        def checkpoint(url: str, chapter: Chapter, progress: CrawlProgress) -> None:
            completed = progress.completed
            message = f"《{progress.title}》已保存 {completed}/{progress.total} 章。" if completed % 25 == 0 else ""
            self._update(job.id, message, checkpoint=(url, chapter), completed=completed, chapter_title=chapter.title)

        try:
            novel = crawl_book(job.url, report, saved_chapters=self._store.chapters(job.id),
                               on_chapter=checkpoint, pacer=self._pacer, account=self._alicesw_session)
            count = len(novel.chapters)
            self._update(job.id, status="saving", completed=count, total=count)
            title = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]', "_", novel.title)
            title = title.strip(" .")[:72].rstrip(" .") or "小说"
            filename = f"{title}-{job.id}.txt"
            save(novel, self.directory / filename)
            self._finish(job.id, filename, novel.title, count)
        except JobStopped:
            return
        except (CrawlError, ParseError, requests.RequestException) as exc:
            self._fail(job.id, job.title or job.url, str(exc))
        except Exception:
            logger.exception("抓取任务失败")
            self._fail(job.id, job.title or job.url, "抓取或保存时发生错误，请查看运行终端。")
        finally:
            with self._lock:
                self._running.pop(job.id)
                self._dispatch()

    def _fail(self, job_id: str, name: str, reason: str) -> None:
        try:
            self._update(job_id, f"抓取失败（{name}）：{reason}", status="failed", error=reason)
        except JobStopped:
            pass

    def _finish(self, job_id: str, filename: str, title: str, count: int) -> None:
        settings = self.transfer_settings()
        message = f"已导出《{title}》，共 {count} 章。"
        if not settings.enabled:
            self._update(job_id, message, status="complete", filename=filename, finished=True)
            return
        with self._upload_lock:
            self._update(job_id, f"{message} 开始自动传输。", status="transferring", filename=filename)
            try:
                self._send(settings, self.directory / filename)
            except TransferError as exc:
                self._update(job_id, f"《{title}》自动传输失败：{exc}", status="complete", transfer_result="failed",
                             transfer_error=str(exc), finished=True)
            else:
                self._update(job_id, f"已自动传输《{title}》。", status="complete", transfer_result="sent", finished=True)

    @staticmethod
    def _send(settings: TransferSettings, path: Path) -> None:
        try:
            send_book(settings.url, path, EXPORT_SUFFIX.sub("", path.name))
        except OSError as exc:
            raise TransferError("无法读取本地 TXT 文件。") from exc

    def manual_transfer(self, path: Path) -> None:
        filename = EXPORT_SUFFIX.sub("", path.name)
        settings = self.transfer_settings()
        if not settings.url:
            raise JobConflict("请先保存设备传输网址。")
        if not self._upload_lock.acquire(blocking=False):
            raise JobConflict("已有传输任务正在进行。")
        try:
            self._store.log(f"开始手动传输：{filename}")
            self._send(settings, path)
        except TransferError as exc:
            self._store.log(f"手动传输失败：{filename}。{exc}")
            raise
        else:
            self._store.log(f"手动传输成功：{filename}")
        finally:
            self._upload_lock.release()
