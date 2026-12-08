#!/data/data/com.termux/files/usr/bin/sh
set -eu
umask 077
base=/data/data/com.termux/files/home/android-services/data/webrtc
export PATH=/data/data/com.termux/files/usr/bin:/system/bin
export SSL_CERT_FILE=/data/data/com.termux/files/usr/etc/tls/cert.pem
# Termux Node uses Android's system resolver. The pure-Go build cannot use it.
stun_ip=$(node -e 'require("node:dns").lookup("stun.l.google.com", { family: 4 }, (error, ip) => { if (error) process.exit(1); console.log(ip); })')
exec "$base/receiver" --url "$(cat "$base/url")" --token-file "$base/receiver.token" --inbox "$base/inbox" --stun "stun:$stun_ip:19302" 2>&1
