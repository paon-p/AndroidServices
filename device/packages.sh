#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
pkg update -y
apt-get upgrade -y -o Dpkg::Options::=--force-confold
apt-get install -y --no-install-recommends -o Dpkg::Options::=--force-confold \
    nginx nodejs-lts python python-pip python-ensurepip-wheels dufs aria2 openssh termux-services sqlite openssl-tool curl tar util-linux
node --version
python --version
nginx -v
dufs --version
