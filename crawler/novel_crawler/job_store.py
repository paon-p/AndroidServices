import json
import sqlite3
from contextlib import closing, contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path

from .models import Chapter

ACTIVE = {"discovering", "crawling", "saving", "transferring"}
RESUMABLE = {"interrupted", "failed"}
QUEUED = "queued"


@dataclass(frozen=True)
class Job:
    id: str
    url: str
    status: str = "discovering"
    title: str = ""
    total: int = 0
    completed: int = 0
    chapter_title: str = ""
    error: str = ""
    filename: str = ""
    transfer_result: str = ""
    transfer_error: str = ""


class JobStore:
    def __init__(self, directory: Path):
        self.path = directory / ".jobs.sqlite3"
        with self._connection() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, status TEXT NOT NULL, snapshot TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS chapters (
                    job_id TEXT NOT NULL, url TEXT NOT NULL, chapter TEXT NOT NULL,
                    PRIMARY KEY (job_id, url)
                );
                CREATE TABLE IF NOT EXISTS events (
                    id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    message TEXT NOT NULL
                );
            """)

    @contextmanager
    def _connection(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            yield db

    def latest(self) -> Job | None:
        with self._connection() as db:
            row = db.execute("SELECT snapshot FROM jobs ORDER BY rowid DESC LIMIT 1").fetchone()
        return Job(**json.loads(row[0])) if row else None

    def get(self, job_id: str) -> Job | None:
        with self._connection() as db:
            row = db.execute("SELECT snapshot FROM jobs WHERE id = ?", (job_id,)).fetchone()
        return Job(**json.loads(row[0])) if row else None

    def by_status(self, statuses: set[str], *, newest_first: bool = False, limit: int = -1,
                  offset: int = 0) -> list[Job]:
        placeholders = ", ".join("?" for _ in statuses)
        order = "DESC" if newest_first else "ASC"
        with self._connection() as db:
            rows = db.execute(
                f"SELECT snapshot FROM jobs WHERE status IN ({placeholders}) ORDER BY rowid {order} LIMIT ? OFFSET ?",
                (*statuses, limit, offset),
            )
            return [Job(**json.loads(row[0])) for row in rows]

    def count(self, status: str) -> int:
        with self._connection() as db:
            return db.execute("SELECT count(*) FROM jobs WHERE status = ?", (status,)).fetchone()[0]

    def record_transfer(self, filename: str, result: str, message: str, error: str = "") -> None:
        with self._connection() as db:
            db.execute(
                """UPDATE jobs SET snapshot = json_set(snapshot, '$.transfer_result', ?, '$.transfer_error', ?)
                   WHERE status = 'complete' AND json_extract(snapshot, '$.filename') = ?
                     AND (? = 'sent' OR json_extract(snapshot, '$.transfer_result') IS NOT 'sent')""",
                (result, error, filename, result),
            )
            db.execute("INSERT INTO events (message) VALUES (?)", (message,))

    def save(self, job: Job, message: str = "", *, checkpoint: tuple[str, Chapter] | None = None, finished: bool = False) -> None:
        with self._connection() as db:
            db.execute("INSERT OR REPLACE INTO jobs VALUES (?, ?, ?)", (job.id, job.status, json.dumps(asdict(job), ensure_ascii=False)))
            if checkpoint:
                url, chapter = checkpoint
                db.execute("INSERT OR REPLACE INTO chapters VALUES (?, ?, ?)",
                           (job.id, url, json.dumps(asdict(chapter), ensure_ascii=False)))
            if message:
                db.execute("INSERT INTO events (message) VALUES (?)", (message,))
            if finished:
                db.execute("DELETE FROM chapters WHERE job_id = ?", (job.id,))

    def chapters(self, job_id: str) -> dict[str, Chapter]:
        with self._connection() as db:
            return {
                url: Chapter(data["title"], data["url"], tuple(data["paragraphs"]), data.get("next_url", ""))
                for url, payload in db.execute("SELECT url, chapter FROM chapters WHERE job_id = ?", (job_id,))
                if (data := json.loads(payload))
            }

    def delete_failed(self, job_id: str) -> bool:
        with self._connection() as db:
            deleted = db.execute("DELETE FROM jobs WHERE id = ? AND status = 'failed'", (job_id,))
            if not deleted.rowcount:
                return False
            db.execute("DELETE FROM chapters WHERE job_id = ?", (job_id,))
            return True

    def log(self, message: str) -> None:
        with self._connection() as db:
            db.execute("INSERT INTO events (message) VALUES (?)", (message,))

    def events(self) -> list[dict[str, str]]:
        with self._connection() as db:
            return [{"at": at.replace(" ", "T") + "Z", "message": message}
                    for at, message in db.execute("SELECT at, message FROM events ORDER BY id DESC LIMIT 80")]
