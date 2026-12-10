#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail
umask 077
export PREFIX=/data/data/com.termux/files/usr HOME=/data/data/com.termux/files/home
export PATH="$PREFIX/bin:/system/bin" SVDIR="$PREFIX/var/service"
ROOT="$HOME/android-services"
mkdir -p "$ROOT"/{data/db,data/shared/downloads,data/aria2,data/crawler,data/service-state,logs,backups,run/client_temp,run/proxy_temp} "$HOME/.ssh" "$HOME/.termux/boot"
chmod 700 "$ROOT" "$HOME/.ssh"
touch "$ROOT/data/aria2/session.txt"
if ! command -v python >/dev/null 2>&1; then
    apt-get install -y --no-install-recommends python python-pip python-ensurepip-wheels
fi
if [[ ! -x "$ROOT/venv/crawler/bin/python" ]]; then
    mkdir -p "$ROOT/venv"
    python -m venv "$ROOT/venv/crawler"
fi
if ! "$ROOT/venv/crawler/bin/python" -c 'import bs4, requests' >/dev/null 2>&1; then
    "$ROOT/venv/crawler/bin/python" -m pip install --disable-pip-version-check \
        --index-url https://pypi.tuna.tsinghua.edu.cn/simple -r "$ROOT/crawler/requirements.txt"
fi
export SERVICES_ROOT="$ROOT"
node "$ROOT/device/render.mjs"
chmod 600 "$ROOT/config/"* "$HOME/.ssh/authorized_keys"
chmod 700 "$ROOT/device/"*.sh
nginx -t -c "$ROOT/config/nginx.conf" -p "$ROOT/"
sshd -t -f "$ROOT/config/sshd_config"
exec 9>"$ROOT/run/service-control.lock"
flock -w 15 9
make_service() {
    local name="$1" command="$2" dir="$SVDIR/android-$1"
    mkdir -p "$dir/log" "$ROOT/logs/$name"
    if [[ -f "$ROOT/data/service-state/$name.disabled" || -f "$ROOT/data/service-state/$name.paused" ]] ||
        { [[ "$name" == ai ]] && ! bash "$ROOT/device/ai.sh" ready; }; then
        touch "$dir/down"
    else
        rm -f "$dir/down"
    fi
    printf '#!%s/bin/sh\nexport HOME=%s PREFIX=%s PATH=%s/bin:/system/bin SERVICES_ROOT=%s\ncd %s\nexec 2>&1\nexec %s\n' \
        "$PREFIX" "$HOME" "$PREFIX" "$PREFIX" "$ROOT" "$ROOT" "$command" > "$dir/run"
    printf '#!%s/bin/sh\nexec %s/bin/svlogd -tt %s/logs/%s\n' "$PREFIX" "$PREFIX" "$ROOT" "$name" > "$dir/log/run"
    printf 's1048576\nn5\n' > "$ROOT/logs/$name/config"
    chmod 700 "$dir/run" "$dir/log/run"
}
make_service api "$PREFIX/bin/node $ROOT/api/server.mjs"
QQ_EVENTS_ENV=""
if node -e 'process.exit(require(process.argv[1]).qqRobot ? 0 : 1)' "$ROOT/config/secrets.json"; then
    mkdir -p "$ROOT/run/qq-events"
    QQ_EVENTS_ENV="QQ_EVENTS_DIR=$ROOT/run/qq-events "
fi
CRAWLER_HOSTS="$(node -e '
  const config = JSON.parse(require("fs").readFileSync(process.argv[1]));
  const hosts = [`${config.deviceAddress}:${config.httpPort}`];
  if (config.publicIpv4) {
    if (!require("node:net").isIPv4(config.publicIpv4)) throw new Error("Invalid publicIpv4");
    hosts.push(config.publicIpv4);
  }
  if (config.easytier) {
    hosts.push(`${config.easytier.serverIpv4.split("/")[0]}:${config.httpPort}`,
               `127.0.0.1:${config.easytier.windowsHttpPort}`);
  }
  process.stdout.write(hosts.map(host => `--allowed-host ${host}`).join(" "));
' "$ROOT/config/deployment.json")"
make_service crawler "env ${QQ_EVENTS_ENV}PYTHONPATH=$ROOT/crawler PYTHONUNBUFFERED=1 $ROOT/venv/crawler/bin/python -m novel_crawler.web --port 8765 --workers 2 --directory $ROOT/data/crawler $CRAWLER_HOSTS"
make_service files "$PREFIX/bin/dufs --config $ROOT/config/dufs.yaml"
make_service downloads "$PREFIX/bin/aria2c --conf-path=$ROOT/config/aria2.conf"
make_service ssh "$PREFIX/bin/sshd -D -e -f $ROOT/config/sshd_config"
make_service nginx "$PREFIX/bin/nginx -c $ROOT/config/nginx.conf -p $ROOT/ -g 'daemon off;'"
make_service backup "$PREFIX/bin/bash $ROOT/device/backup-loop.sh"
make_service ai "$PREFIX/bin/bash $ROOT/device/ai.sh run"
if bash "$ROOT/device/bookkeeping.sh" ready; then
    make_service bookkeeping "$PREFIX/bin/bash $ROOT/device/bookkeeping.sh run"
fi
if [[ -x "$ROOT/data/easytier/easytier-core" && -s "$ROOT/data/easytier/server.toml" ]]; then
    make_service easytier "$PREFIX/bin/bash $ROOT/device/easytier.sh run"
fi
if [[ -s "$ROOT/data/beecount/instance.env" ]] && command -v proot-distro >/dev/null; then
    make_service beecount "$PREFIX/bin/bash $ROOT/device/beecount.sh"
fi
if [[ -s "$ROOT/data/beecount-tunnel/id_ed25519" && -s "$ROOT/data/beecount-tunnel/known_hosts" && -s "$ROOT/data/beecount-tunnel/host" ]]; then
    make_service beecount-tunnel "$PREFIX/bin/bash $ROOT/device/beecount-tunnel.sh"
fi
printf '#!%s/bin/bash\nexec %s/bin/bash %s/device/start.sh\n' "$PREFIX" "$PREFIX" "$ROOT" > "$HOME/.termux/boot/20-android-services"
chmod 700 "$HOME/.termux/boot/20-android-services"
if ! grep -q '# android-services startup' "$HOME/.bashrc" 2>/dev/null; then
    printf '\n# android-services startup\nbash "$HOME/android-services/device/start.sh" >/dev/null 2>&1\n' >> "$HOME/.bashrc"
fi
rm -f "$ROOT/deploy.tar.gz" "$ROOT/config/admin.pub"
echo 'Configuration validated and service definitions installed.'
