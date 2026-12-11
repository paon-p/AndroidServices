#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export HOME=/data/data/com.termux/files/home PREFIX=/data/data/com.termux/files/usr
export PATH="$PREFIX/bin:/system/bin" SVDIR="$PREFIX/var/service"
ROOT="$HOME/android-services"
STATE="$ROOT/data/service-state"
optional_services=()
if [[ -x "$SVDIR/android-bookkeeping/run" ]]; then optional_services+=(bookkeeping); fi
if [[ -x "$SVDIR/android-easytier/run" ]]; then optional_services+=(easytier); fi
if [[ -x "$SVDIR/android-beecount/run" ]]; then optional_services+=(beecount); fi
beecount_tunnel=beecount-tunnel
if [[ -x "$SVDIR/android-$beecount_tunnel/run" ]]; then optional_services+=("$beecount_tunnel"); fi
lock_services() {
    exec 9>"$ROOT/run/service-control.lock"
    flock -w 4 9
}
case "${1:-status}" in
    start) exec bash "$ROOT/device/start.sh" ;;
    status)
        for name in api crawler files downloads ssh nginx backup ai "${optional_services[@]}"; do sv status "$SVDIR/android-$name"; done
        if [[ -f "$STATE/image.disabled" ]]; then
            echo 'image: disabled'
        elif bash "$ROOT/device/image.sh" ready; then
            echo 'image: enabled (on demand)'
        else
            echo 'image: not installed'
        fi
        ;;
    stop)
        lock_services
        for name in "${optional_services[@]}" ai nginx api crawler files downloads ssh backup; do
            touch "$SVDIR/android-$name/down"
            sv -w 30 down "$SVDIR/android-$name"
        done
        termux-wake-unlock || true
        ;;
    restart)
        lock_services
        nginx -t -c "$ROOT/config/nginx.conf" -p "$ROOT/"
        for name in api crawler files downloads ssh nginx backup ai "${optional_services[@]}"; do
            [[ ! -f "$STATE/$name.disabled" && ! -f "$STATE/$name.paused" ]] || continue
            if [[ "$name" == ai ]] && ! bash "$ROOT/device/ai.sh" ready; then continue; fi
            sv -w 30 restart "$SVDIR/android-$name"
        done
        ;;
    enable|disable|pause)
        name="${2:-}"
        case "$name" in
            ai|crawler|files|downloads|ssh|backup|easytier|image|bookkeeping|beecount|beecount-tunnel) ;;
            *) echo 'Invalid service name' >&2; exit 2 ;;
        esac
        if [[ "$1" == pause && "$name" != ai && "$name" != crawler ]]; then
            echo 'Service cannot be paused to reclaim memory' >&2
            exit 2
        fi
        lock_services
        mkdir -p "$STATE"
        if [[ "$name" == image ]]; then
            if [[ "$1" == enable ]]; then
                bash "$ROOT/device/image.sh" ready
                rm -f "$STATE/image.disabled"
            else
                touch "$STATE/image.disabled"
            fi
            exit 0
        fi
        service="$SVDIR/android-$name"
        test -x "$service/run"
        case "$1" in
            enable)
                if [[ "$name" == ai ]]; then bash "$ROOT/device/ai.sh" ready; fi
                rm -f "$STATE/$name.disabled" "$STATE/$name.paused" "$service/down"
                sv -w 20 up "$service"
                ;;
            disable)
                touch "$STATE/$name.disabled" "$service/down"
                rm -f "$STATE/$name.paused"
                sv -w 20 down "$service"
                ;;
            pause)
                [[ ! -f "$STATE/$name.disabled" && ! -f "$STATE/$name.paused" ]] || exit 0
                if [[ "$(sv status "$service")" != 'run: '* ]]; then exit 0; fi
                touch "$STATE/$name.paused" "$service/down"
                sv -w 20 down "$service"
                ;;
        esac
        ;;
    *) echo 'Usage: control.sh {start|stop|restart|status|enable SERVICE|disable SERVICE|pause SERVICE}' >&2; exit 2 ;;
esac
