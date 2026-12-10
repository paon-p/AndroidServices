"""Extract a backup into an isolated workspace folder and check the SQLite snapshot."""
import hashlib
from pathlib import Path
import sqlite3
import subprocess
import sys
import tarfile
import secrets

ROOT = Path(__file__).resolve().parents[1]

def main():
    backup = max((ROOT / 'backups').glob('*.tar.gz'), key=lambda p: p.stat().st_mtime)
    recorded = backup.with_suffix(backup.suffix + '.sha256').read_text(encoding='ascii').split()[0]
    assert hashlib.sha256(backup.read_bytes()).hexdigest() == recorded
    destination = ROOT / '.local' / ('restore-check-' + secrets.token_hex(4))
    destination.mkdir()
    with tarfile.open(backup) as archive:
        archive.extractall(destination, filter='data')
    with sqlite3.connect(destination / 'data/db/services.sqlite') as db:
        assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert db.execute('SELECT count(*) FROM events').fetchone()[0] > 0
    with sqlite3.connect(destination / 'data/crawler/.jobs.sqlite3') as db:
        assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert db.execute('SELECT count(*) FROM jobs').fetchone()[0] > 0
    bookkeeping_db = destination / 'data/bookkeeping/ezbookkeeping.db'
    if (destination / 'config/bookkeeping.json').is_file():
        assert bookkeeping_db.is_file(), bookkeeping_db
    if bookkeeping_db.is_file():
        with sqlite3.connect(bookkeeping_db) as db:
            assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
    beecount = destination / 'data/beecount'
    if beecount.is_dir():
        subprocess.run([sys.executable, str(ROOT / 'device/beecount-backup.py'), str(beecount)], check=True)
    lottery_db = destination / 'data/lottery/lottery.sqlite3'
    if lottery_db.is_file():
        with sqlite3.connect(lottery_db) as db:
            assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
            assert all(db.execute(f'SELECT count(*) FROM {game}').fetchone()[0] > 0 for game in ('dlt', 'ssq'))
    for name in ['config/secrets.json','config/nginx.conf','api/server.mjs','crawler/novel_crawler/web.py','device/install.sh','web/index.html','data/aria2/session.txt','data/crawler/.jobs.sqlite3','ssh/authorized_keys','ssh/ssh_host_ed25519_key']:
        assert (destination / name).is_file(), name
    assert list((destination / 'data/crawler').glob('*.txt'))
    if (destination / 'data/crawler/imported/migration.json').is_file():
        with sqlite3.connect(destination / 'data/crawler/imported/legacy-progress.sqlite3') as db:
            assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
            assert db.execute('SELECT count(*) FROM chapters').fetchone()[0] > 0
    print('PASS Backup SHA256, isolated extraction, required files and SQLite integrity')
    print('Restore verification directory:', destination)

if __name__ == '__main__': main()
