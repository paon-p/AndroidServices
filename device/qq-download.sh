#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
gid="${1:-}"
if [[ "$gid" =~ ^[a-f0-9]{16}$ && "${2:-}" =~ ^[1-9][0-9]*$ ]]; then
    : > "$SERVICES_ROOT/run/qq-events/download-$gid"
fi
