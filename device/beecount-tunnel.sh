#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export PATH=/data/data/com.termux/files/usr/bin:/system/bin
base="$HOME/android-services/data/beecount-tunnel"
exec ssh -NT -i "$base/id_ed25519" \
    -o BatchMode=yes -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes \
    -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$base/known_hosts" \
    -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o ConnectTimeout=10 \
    -R 127.0.0.1:18869:127.0.0.1:8869 "example-beecount-ssh@$(cat "$base/host")"
