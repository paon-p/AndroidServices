"""Snapshot BeeCount Cloud, or validate an already extracted snapshot."""
import argparse
from contextlib import closing
import hashlib
from pathlib import Path, PurePosixPath
import shutil
import sqlite3


def verify(root, source=None):
    if not (root / 'instance.env').is_file():
        raise ValueError('Missing BeeCount instance configuration')
    with closing(sqlite3.connect(f"{(root / 'beecount.db').resolve().as_uri()}?mode=ro", uri=True)) as db:
        if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise ValueError('BeeCount SQLite integrity check failed')
        attachments = db.execute('SELECT storage_path, sha256, size_bytes FROM attachment_files').fetchall()
    for path, expected, size in attachments:
        relative = PurePosixPath(path).relative_to('/data/attachments')
        if '..' in relative.parts or not relative.parts:
            raise ValueError('Invalid BeeCount attachment location')
        relative = Path('attachments', *relative.parts)
        target = root / relative
        if source:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source / relative, target)
        with target.open('rb') as image:
            if target.stat().st_size != size or hashlib.file_digest(image, 'sha256').hexdigest() != expected:
                raise ValueError('BeeCount attachment integrity check failed')
    print(f'PASS BeeCount SQLite and {len(attachments)} original files')


def snapshot(source, target):
    target.mkdir(mode=0o700, parents=True)
    with closing(sqlite3.connect(f"{(source / 'beecount.db').resolve().as_uri()}?mode=ro", uri=True, timeout=15)) as db:
        with closing(sqlite3.connect(target / 'beecount.db')) as copy:
            db.backup(copy)
    shutil.copy2(source / 'instance.env', target / 'instance.env')
    if (source / 'rclone.conf').is_file():
        shutil.copy2(source / 'rclone.conf', target / 'rclone.conf')
    if (source / 'avatars').is_dir():
        shutil.copytree(source / 'avatars', target / 'avatars')
    verify(target, source)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('target', type=Path, nargs='?')
    args = parser.parse_args()
    if args.target is None:
        verify(args.source)
    else:
        snapshot(args.source, args.target)
