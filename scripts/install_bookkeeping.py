"""Install the pinned ezBookkeeping ARM64 release in Termux over LAN SSH."""
from configparser import ConfigParser
import hashlib
from io import BytesIO, StringIO
import json
import secrets
import shlex
import tarfile
import time

import manage

VERSION = '2.2.0'
DIGEST = '85494358ffba5574844d01e15e16420a4e0bdf08eb1c8e9501a52c3f832e563b'
ARCHIVE = manage.PROJECT / 'artifacts/ezbookkeeping' / f'ezbookkeeping-v{VERSION}-linux-arm64.tar.gz'
LOGIN = manage.LOCAL / 'bookkeeping-login.json'
ROOT = manage.CONFIG['root']
DATA = f'{ROOT}/data/bookkeeping'
APP = f'{DATA}/ezbookkeeping-{VERSION}'
CONFIG = f'{ROOT}/config/ezbookkeeping.ini'
CLI = f'cd {APP} && ./ezbookkeeping --conf-path {CONFIG} --no-boot-log'


def exists(target):
    return manage.termux(f'test -s {shlex.quote(target)}', capture=True, check=False).returncode == 0


def install_release(data):
    if exists(f'{APP}/ezbookkeeping'):
        return
    stage = manage.termux(f'umask 077; mkdir -p {DATA}; mktemp -d {DATA}/install.XXXXXXXX', capture=True).stdout.decode().strip()
    if not stage.startswith(f'{DATA}/install.'):
        raise RuntimeError('Unexpected bookkeeping staging path')
    stage = shlex.quote(stage)
    manage.transfer(f'{stage}/release.tar.gz', data)
    manage.termux(
        f"set -e; cd {stage}; printf '%s  release.tar.gz\\n' {DIGEST} | sha256sum -c; "
        f'mkdir app; tar -xzf release.tar.gz -C app; app/ezbookkeeping --version; '
        f'mv -T app {APP}; rm -f release.tar.gz; cd {DATA}; rmdir {stage}'
    )


def configure(release):
    present = exists(CONFIG)
    complete = present and manage.termux(f"grep -q '^\\[global\\]' {CONFIG}", capture=True, check=False).returncode == 0
    if not complete:
        manage.termux(f'umask 077; mkdir -p {DATA}/storage')
        settings = ConfigParser(interpolation=None)
        with tarfile.open(fileobj=BytesIO(release), mode='r:gz') as archive:
            with archive.extractfile('conf/ezbookkeeping.ini') as stream:
                settings.read_string(stream.read().decode('utf-8'))
        settings.read_string(f"""[server]
http_addr = 127.0.0.1
http_port = 8092
domain = {manage.CONFIG['deviceAddress']}
root_url = http://%(domain)s:{manage.CONFIG['httpPort']}/bookkeeping/
log_request = false

[database]
type = sqlite3
db_path = {DATA}/ezbookkeeping.db

[storage]
local_filesystem_path = {DATA}/storage

[log]
mode = console
level = warn

[security]
secret_key = {secrets.token_hex(48)}
trusted_proxy_ips = 127.0.0.1/32
enable_api_token = true

[user]
enable_register = false

[exchange_rates]
data_source = user_custom
""")
        if present:
            settings.read_string(manage.termux(f'cat {CONFIG}', capture=True).stdout.decode())
        stream = StringIO()
        settings.write(stream)
        manage.transfer(f'{CONFIG}.new', stream.getvalue().encode())
        manage.termux(f'mv -f {CONFIG}.new {CONFIG}')
    manage.termux(f'{CLI} database update')
    if manage.termux(f'{CLI} userdata user-get -n bookkeeper', capture=True, check=False).returncode == 0:
        return
    if not LOGIN.exists():
        with LOGIN.open('x', encoding='utf-8') as stream:
            json.dump({'username': 'bookkeeper', 'password': secrets.token_urlsafe(24)}, stream)
            stream.write('\n')
    password = json.loads(LOGIN.read_text(encoding='utf-8'))['password']
    result = manage.termux(
        f'IFS= read -r password; {CLI} userdata user-add -n bookkeeper -m bookkeeping@localhost.invalid '
        '-i Bookkeeping -c CNY -p "$password"',
        input=f'{password}\n'.encode(), capture=True, check=False
    )
    if result.returncode:
        raise RuntimeError('Could not create the bookkeeping login')


def main():
    data = ARCHIVE.read_bytes()
    if hashlib.sha256(data).hexdigest() != DIGEST:
        raise RuntimeError('Unexpected ezBookkeeping release checksum')
    manage.set_transport('ssh')
    manage.backup()
    install_release(data)
    configure(data)
    manage.deploy()
    for _attempt in range(20):
        result = manage.termux('curl -fsS --max-time 2 http://127.0.0.1:8092/ -o /dev/null', capture=True, check=False)
        if not result.returncode:
            break
        time.sleep(1)
    else:
        raise RuntimeError('ezBookkeeping did not start on Termux loopback port 8092')
    manage.termux(f'SERVICES_ROOT={ROOT} node {ROOT}/device/bookkeeping-setup.mjs')
    manage.termux('sv -w 30 restart "$SVDIR/android-api"')
    if LOGIN.exists():
        print(f'Bookkeeping web login: {LOGIN}')


if __name__ == '__main__':
    main()
