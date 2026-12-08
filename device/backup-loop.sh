#!/data/data/com.termux/files/usr/bin/bash
set -u
sleep_pid=
trap 'if [[ -n "$sleep_pid" ]]; then kill "$sleep_pid" 2>/dev/null || true; wait "$sleep_pid" 2>/dev/null || true; fi; exit 0' TERM
while true; do
    bash "$HOME/android-services/device/backup.sh" || echo 'Backup failed; retry on next interval' >&2
    sleep 21600 &
    sleep_pid=$!
    wait "$sleep_pid"
    sleep_pid=
done
