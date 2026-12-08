#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export HOME=/data/data/com.termux/files/home PREFIX=/data/data/com.termux/files/usr
export PATH="$PREFIX/bin:/system/bin" TMPDIR="$PREFIX/tmp"
DATA="$HOME/android-services/data/easytier"
RPC="127.0.0.2:15888"
cd "$DATA"
case "${1:-run}" in
    run)
        set -m
        env -u LD_PRELOAD proot --kill-on-exit ./easytier-core -c server.toml -r "$RPC" \
            --rpc-portal-whitelist 127.0.0.0/8 --disable-env-parsing --console-log-level error &
        worker=$!
        stop_worker() {
            kill -TERM -- "-$worker" 2>/dev/null || true
            wait "$worker" 2>/dev/null || true
            exit 0
        }
        trap stop_worker TERM INT HUP
        wait "$worker"
        ;;
    peers)
        exec env -u LD_PRELOAD proot ./easytier-cli -p "$RPC" peer
        ;;
    *) exit 2 ;;
esac
