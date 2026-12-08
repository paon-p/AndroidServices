#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export HOME=/data/data/com.termux/files/home PREFIX=/data/data/com.termux/files/usr
export PATH="$PREFIX/bin:/system/bin"
ROOT="$HOME/android-services"
APP="$ROOT/data/bookkeeping/ezbookkeeping-2.2.0"
CONFIG="$ROOT/config/ezbookkeeping.ini"

case "${1:-}" in
    ready) [[ -x "$APP/ezbookkeeping" && -s "$CONFIG" ]] ;;
    run)
        cd "$APP"
        exec ./ezbookkeeping --conf-path "$CONFIG" server run
        ;;
    *) echo 'Usage: bookkeeping.sh {ready|run}' >&2; exit 2 ;;
esac
