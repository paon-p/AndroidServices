#!/data/data/com.termux/files/usr/bin/sh
set -eu
umask 077
export PATH=/data/data/com.termux/files/usr/bin:/system/bin
base=/data/data/com.termux/files/home/android-services/data/portal-tunnel
exec ssh -NT -i "$base/id_ed25519" \
    -o BatchMode=yes -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes \
    -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$base/known_hosts" \
    -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o ConnectTimeout=10 \
    -R 127.0.0.1:18080:127.0.0.1:8080 "example-portal-ssh@$(cat "$base/host")" 2>&1
