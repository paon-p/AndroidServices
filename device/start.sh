#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export HOME=/data/data/com.termux/files/home PREFIX=/data/data/com.termux/files/usr
export PATH="$PREFIX/bin:/system/bin" SVDIR="$PREFIX/var/service" LOGDIR="$PREFIX/var/log"
ROOT="$HOME/android-services"
termux-wake-lock || true
service-daemon start || true
exec 9>"$ROOT/run/service-control.lock"
flock -w 15 9
services=(api crawler files downloads ssh nginx backup ai)
if [[ -x "$SVDIR/android-bookkeeping/run" ]]; then services+=(bookkeeping); fi
if [[ -x "$SVDIR/android-easytier/run" ]]; then services+=(easytier); fi
if [[ -x "$SVDIR/android-beecount/run" ]]; then services+=(beecount); fi
beecount_tunnel=beecount-tunnel
if [[ -x "$SVDIR/android-$beecount_tunnel/run" ]]; then services+=("$beecount_tunnel"); fi
for name in "${services[@]}"; do
    service="$SVDIR/android-$name"
    for attempt in {1..15}; do
        if [[ -p "$service/supervise/ok" ]]; then break; fi
        sleep 1
    done
    if [[ -f "$ROOT/data/service-state/$name.disabled" || -f "$ROOT/data/service-state/$name.paused" ]] ||
        { [[ "$name" == ai ]] && ! bash "$ROOT/device/ai.sh" ready; }; then
        touch "$service/down"
        sv -w 10 down "$service"
    else
        rm -f "$service/down"
        sv -w 10 up "$service"
    fi
done
