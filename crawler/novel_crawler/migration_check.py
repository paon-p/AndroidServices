import argparse
from contextlib import closing
import json
import sqlite3
from pathlib import Path

from .transfer import TransferSettings


def verify(directory: Path) -> dict[str, int]:
    jobs_path = directory / ".jobs.sqlite3"
    with closing(sqlite3.connect(jobs_path)) as database:
        if database.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise ValueError("任务数据库未通过完整性检查。")
        rows = database.execute("SELECT snapshot FROM jobs").fetchall()
    jobs = [json.loads(row[0]) for row in rows]
    for job in jobs:
        filename = job.get("filename")
        if filename and (
            Path(filename).name != filename
            or "\\" in filename
            or not filename.endswith(".txt")
            or not (directory / filename).is_file()
            or (directory / filename).is_symlink()
        ):
            raise ValueError("任务数据库引用了不存在或无效的 TXT 文件。")

    TransferSettings.load(directory / ".transfer.json")
    exports = list(directory.glob("*.txt"))
    imported = directory / "imported/legacy-progress.sqlite3"
    checkpoints = 0
    if imported.is_file():
        with closing(sqlite3.connect(imported)) as database:
            if database.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("旧版章节缓存未通过完整性检查。")
            checkpoints = database.execute("SELECT count(*) FROM chapters").fetchone()[0]

    manifest_path = directory / "imported/migration.json"
    if manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        expected = {"jobs": len(jobs), "exports": len(exports), "legacyChapterCheckpoints": checkpoints}
        if any(manifest.get(key) != value for key, value in expected.items()):
            raise ValueError("迁移清单与实际导入的数据数量不符。")

    return {"jobs": len(jobs), "exports": len(exports), "checkpoints": checkpoints}


def main() -> None:
    parser = argparse.ArgumentParser(description="验证已导入的小说爬虫数据。")
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    counts = verify(args.directory)
    print(f"PASS {counts['jobs']} jobs, {counts['exports']} TXT exports, "
          f"and {counts['checkpoints']} legacy checkpoints")


if __name__ == "__main__":
    main()
