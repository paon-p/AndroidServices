#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export HOME=/data/data/com.termux/files/home PREFIX=/data/data/com.termux/files/usr
export PATH="$PREFIX/bin:/system/bin"
ROOT="$HOME/android-services"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)-$$"
STAGE="$ROOT/backups/stage-$STAMP"
mkdir -p "$STAGE/data/db" "$STAGE/data/aria2" "$STAGE/data/crawler" "$STAGE/ssh"
trap 'rm -rf -- "$STAGE"' EXIT
cp -a "$ROOT/config" "$ROOT/api" "$ROOT/crawler" "$ROOT/web" "$ROOT/device" "$STAGE/"
cp -a "$ROOT/data/crawler/." "$STAGE/data/crawler/"
rm -f "$STAGE/data/crawler/.jobs.sqlite3" "$STAGE/data/crawler/.jobs.sqlite3-journal" \
    "$STAGE/data/crawler/.jobs.sqlite3-wal" "$STAGE/data/crawler/.jobs.sqlite3-shm" \
    "$STAGE/data/crawler/.alicesw-session.json" "$STAGE/data/crawler/.alicesw-session.json.new" \
    "$STAGE/data/crawler/.alicesw-session.json-"*.tmp "$STAGE/data/crawler/.novel-"*.tmp \
    "$STAGE/data/crawler/.server-lock.sqlite3" "$STAGE/data/crawler/.server-lock.sqlite3-journal" \
    "$STAGE/data/crawler/.server-lock.sqlite3-wal" "$STAGE/data/crawler/.server-lock.sqlite3-shm"
sqlite3 "$ROOT/data/crawler/.jobs.sqlite3" ".backup '$STAGE/data/crawler/.jobs.sqlite3'"
sqlite3 "$ROOT/data/db/services.sqlite" ".backup '$STAGE/data/db/services.sqlite'"
if [[ -d "$ROOT/lottery" ]]; then
    cp -a "$ROOT/lottery" "$STAGE/"
fi
if [[ -f "$ROOT/data/lottery/lottery.sqlite3" ]]; then
    mkdir -p "$STAGE/data/lottery"
    sqlite3 "$ROOT/data/lottery/lottery.sqlite3" ".timeout 5000" \
        ".backup '$STAGE/data/lottery/lottery.sqlite3'"
fi
if [[ -f "$ROOT/data/bookkeeping/ezbookkeeping.db" ]]; then
    mkdir -p "$STAGE/data/bookkeeping"
    sqlite3 "$ROOT/data/bookkeeping/ezbookkeeping.db" ".timeout 5000" \
        ".backup '$STAGE/data/bookkeeping/ezbookkeeping.db'"
    if [[ -d "$ROOT/data/bookkeeping/storage" ]]; then
        cp -a "$ROOT/data/bookkeeping/storage" "$STAGE/data/bookkeeping/"
    fi
fi
if [[ -f "$ROOT/data/beecount/beecount.db" ]]; then
    python "$ROOT/device/beecount-backup.py" "$ROOT/data/beecount" "$STAGE/data/beecount"
fi
if [[ -d "$ROOT/data/beecount-tunnel" ]]; then
    cp -a "$ROOT/data/beecount-tunnel" "$STAGE/data/"
fi
cp "$ROOT/data/aria2/session.txt" "$STAGE/data/aria2/"
cp "$HOME/.ssh/authorized_keys" "$STAGE/ssh/"
cp "$PREFIX/etc/ssh/ssh_host_ed25519_key" "$PREFIX/etc/ssh/ssh_host_ed25519_key.pub" "$STAGE/ssh/"
if [[ -d "$ROOT/data/service-state" ]]; then
    cp -a "$ROOT/data/service-state" "$STAGE/data/"
fi
if [[ "${1:-}" == '--include-files' ]]; then
    cp -a "$ROOT/data/shared" "$STAGE/data/"
fi
ARCHIVE="$ROOT/backups/android-services-$STAMP.tar.gz"
tar -czf "$ARCHIVE" -C "$STAGE" .
find "$ROOT/backups" -maxdepth 1 -name 'android-services-*.tar.gz' -type f -printf '%T@ %p\n' | sort -rn | tail -n +8 | cut -d' ' -f2- | while IFS= read -r old; do rm -f -- "$old"; done
printf '%s\n' "$ARCHIVE"
