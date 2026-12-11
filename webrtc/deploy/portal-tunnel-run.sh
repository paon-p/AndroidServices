#!/data/data/com.termux/files/usr/bin/sh
set -eu
umask 077
export PATH=/data/data/com.termux/files/usr/bin:/system/bin
base=/data/data/com.termux/files/home/android-services/data/portal-tunnel
user="$(node -pe '
    const user = require(process.argv[1]).sshTunnels?.portalUser;
    if (!user) throw new Error("Missing sshTunnels.portalUser in deployment.json");
    user
' "$base/../../config/deployment.json")"
exec ssh -NT -l "$user" -i "$base/id_ed25519" \
    -o BatchMode=yes -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes \
    -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$base/known_hosts" \
    -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -o ConnectTimeout=10 \
    -R 127.0.0.1:18080:127.0.0.1:8080 "$(cat "$base/host")" 2>&1
