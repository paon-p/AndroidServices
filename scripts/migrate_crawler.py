"""Import an existing NewAI crawler's tasks and exports into the Termux server."""
from __future__ import annotations

import argparse
from contextlib import closing
import hashlib
import io
import json
from pathlib import Path
import secrets
import sqlite3
import subprocess
import tarfile
import shlex
from datetime import datetime, timezone

import manage

PROJECT = Path(__file__).resolve().parents[1]
DEFAULT_SOURCE = PROJECT.parent / "NewAI"


def add_database(archive: tarfile.TarFile, source: Path, destination: str, snapshot: Path) -> int:
    with closing(sqlite3.connect(source)) as origin, closing(sqlite3.connect(snapshot)) as copy:
        origin.backup(copy)
        if copy.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError(f"SQLite integrity check failed: {source.name}")
        if destination.endswith(".jobs.sqlite3"):
            count = copy.execute("SELECT count(*) FROM jobs").fetchone()[0]
        else:
            count = copy.execute("SELECT count(*) FROM chapters").fetchone()[0]
        copy.commit()
    archive.add(snapshot, arcname=destination)
    return count


def build_archive(source: Path, target: Path) -> dict[str, int]:
    source = source.resolve()
    output = source / "output/web"
    jobs_database = output / ".jobs.sqlite3"
    if not jobs_database.is_file():
        raise FileNotFoundError(f"NewAI task database not found: {jobs_database}")

    exports = sorted(path for path in output.glob("*.txt") if path.is_file() and not path.is_symlink())
    source_settings = output / ".transfer.json"
    if source_settings.exists():
        json.loads(source_settings.read_text(encoding="utf-8"))

    legacy_database = source / "output/.alicesw-30128-progress.sqlite3"
    token = secrets.token_hex(8)
    snapshots = [
        manage.LOCAL / f".crawler-jobs-{token}.sqlite3",
        manage.LOCAL / f".crawler-legacy-{token}.sqlite3",
    ]
    try:
        with tarfile.open(target, "w:gz") as archive:
            job_count = add_database(archive, jobs_database, "data/crawler/.jobs.sqlite3", snapshots[0])
            if source_settings.is_file():
                archive.add(source_settings, arcname="data/crawler/.transfer.json")
            for export in exports:
                archive.add(export, arcname=f"data/crawler/{export.name}")

            checkpoints = 0
            if legacy_database.is_file():
                checkpoints = add_database(archive, legacy_database,
                                           "data/crawler/imported/legacy-progress.sqlite3", snapshots[1])

            manifest = {
                "format": 1,
                "createdAt": datetime.now(timezone.utc).isoformat(),
                "jobs": job_count,
                "exports": len(exports),
                "legacyChapterCheckpoints": checkpoints,
            }
            payload = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
            info = tarfile.TarInfo("data/crawler/imported/migration.json")
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
    finally:
        for snapshot in snapshots:
            snapshot.unlink(missing_ok=True)

    return {"jobs": job_count, "exports": len(exports), "checkpoints": checkpoints}


def migrate(source: Path) -> dict[str, int]:
    manage.LOCAL.mkdir(exist_ok=True)
    bundle = manage.LOCAL / f"crawler-migration-{secrets.token_hex(6)}.tar.gz"
    counts = build_archive(source, bundle)
    digest = hashlib.sha256(bundle.read_bytes()).hexdigest()
    remote = f"android-services/run/{bundle.name}"
    stage = f"android-services/run/crawler-migration-{secrets.token_hex(6)}"
    preserved = f"android-services/backups/crawler-pre-migration-{secrets.token_hex(6)}"
    target = "android-services/data/crawler"
    stopped = False
    uploaded = False
    old_directory_preserved = False
    new_directory_installed = False
    try:
        manage.termux("test -d android-services/data/crawler && test -d android-services/run")
        manage.termux(f"test ! -e {stage}")
        manage.termux(f"test ! -e {preserved} && test -d android-services/backups")
        manage.transfer(remote, bundle.read_bytes())
        uploaded = True
        actual = manage.termux(f"sha256sum {remote}", capture=True).stdout.decode().split()[0]
        if actual != digest:
            raise RuntimeError("Crawler migration transfer checksum mismatch")

        manage.termux(f"mkdir -m 700 {stage} && tar -xzf {remote} -C {stage}")
        manage.termux(
            f"PYTHONPATH=android-services/crawler android-services/venv/crawler/bin/python "
            f"-m novel_crawler.migration_check {shlex.quote(stage + '/data/crawler')}"
        )
        manage.termux(f"sv -w 30 down \"$SVDIR/android-crawler\"")
        stopped = True
        manage.termux(f"mv {target} {preserved}")
        old_directory_preserved = True
        manage.termux(f"mv {stage}/data/crawler {target}")
        new_directory_installed = True
        manage.termux(
            f"PYTHONPATH=android-services/crawler android-services/venv/crawler/bin/python "
            f"-m novel_crawler.migration_check {target}"
        )
        old_directory_preserved = False
    finally:
        if stopped:
            if old_directory_preserved:
                if new_directory_installed:
                    manage.termux(f"rm -rf -- {target}", check=False)
                manage.termux(f"mv {preserved} {target}", check=False)
            manage.termux('sv -w 30 up "$SVDIR/android-crawler"', check=False)
        if uploaded:
            try:
                manage.termux(f"rm -f -- {remote} && rm -rf -- {stage}", check=False)
            except subprocess.CalledProcessError:
                pass
        bundle.unlink(missing_ok=True)

    counts["preservedDirectory"] = preserved
    return counts


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", nargs="?", type=Path, default=DEFAULT_SOURCE,
                        help="NewAI project directory; defaults to a sibling NewAI directory")
    parser.add_argument("--transport", choices=["adb", "ssh"], default="ssh",
                        help="Remote command transport (default: ssh)")
    args = parser.parse_args()
    manage.set_transport(args.transport)
    try:
        counts = migrate(args.source)
    except (OSError, RuntimeError, sqlite3.Error, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Crawler migration failed: {error}\n")
    print(f"Imported {counts['jobs']} jobs, {counts['exports']} TXT exports, "
          f"and {counts['checkpoints']} legacy chapter checkpoints.")
    print(f"Previous server data directory preserved at {counts['preservedDirectory']}.")
    print(f"Source: {args.source.resolve()}")


if __name__ == "__main__":
    main()
