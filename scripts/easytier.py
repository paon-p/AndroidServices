"""Set up and manage EasyTier access to Android Services."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import secrets
import subprocess
import tomllib
from zipfile import ZipFile

import manage

SETTINGS = manage.CONFIG['easytier']
PROFILES = manage.LOCAL / 'easytier'
ASSETS = manage.PROJECT / 'artifacts' / 'easytier'
VERSION = 'v2.6.4'
DIGESTS = {
    'linux-aarch64': 'f533ec25a7ea714e09f645615012200278058525795cc3bb690ff011aec1a70f',
    'windows-x86_64': '27af91e270e554709b048bd32327fefd2dfce5062ae1e8701af7550c6f525f84',
}
REMOTE = 'android-services/data/easytier'
DEVICE_ADDRESS = SETTINGS['serverIpv4'].split('/')[0]
HTTP_PORT = manage.CONFIG['httpPort']
SSH_PORT = manage.CONFIG['sshPort']


def release_files(platform: str, names: tuple[str, ...]) -> dict[str, bytes]:
    archive = ASSETS / f'easytier-{platform}-{VERSION}.zip'
    with archive.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != DIGESTS[platform]:
            raise ValueError(f'EasyTier release SHA-256 mismatch for {archive.name}')
        with ZipFile(stream) as bundle:
            return {name: bundle.read(f'easytier-{platform}/{name}') for name in names}


def new_keypair() -> dict[str, str]:
    return json.loads(subprocess.check_output(['node', '-e', """
const { privateKey } = require('node:crypto').generateKeyPairSync('x25519');
const { d, x } = privateKey.export({ format: 'jwk' });
process.stdout.write(JSON.stringify({
  local_private_key: Buffer.from(d, 'base64url').toString('base64'),
  local_public_key: Buffer.from(x, 'base64url').toString('base64'),
}));
"""]))


def profile(name: str, ipv4: str, network: dict[str, str], old: dict) -> bytes:
    keys = old.get('secure_mode') or new_keypair()
    text = f'''hostname = "android-services-{name}"
ipv4 = {json.dumps(ipv4)}
listeners = []
stun_servers = []
stun_servers_v6 = []

[network_identity]
network_name = {json.dumps(network['network_name'])}
network_secret = {json.dumps(network['network_secret'])}

[[peer]]
uri = {json.dumps(SETTINGS['relay'])}

[flags]
no_tun = {str(name != 'client').lower()}
enable_ipv6 = false
enable_encryption = true
bind_device = false
disable_p2p = true
disable_upnp = true
relay_network_whitelist = ""

[secure_mode]
enabled = true
local_private_key = {json.dumps(keys['local_private_key'])}
local_public_key = {json.dumps(keys['local_public_key'])}

[[acl.acl_v1.chains]]
name = "local-services"
chain_type = 1
enabled = true
default_action = 2
'''
    if name == 'server':
        text += f'''
[[acl.acl_v1.chains.rules]]
name = "web-and-ssh"
priority = 1000
enabled = true
protocol = 1
ports = ["{HTTP_PORT}", "{SSH_PORT}"]
action = 1
'''
    text += '''
[[acl.acl_v1.chains]]
name = "subnet-forwarding"
chain_type = 3
enabled = true
default_action = 2
'''
    if name in ('windows', 'windows-remote'):
        for local_port, device_port in ((SETTINGS['windowsHttpPort'], HTTP_PORT),
                                       (SETTINGS['windowsSshPort'], SSH_PORT)):
            text += f'''
[[port_forward]]
bind_addr = "127.0.0.1:{local_port}"
dst_addr = "{DEVICE_ADDRESS}:{device_port}"
proto = "tcp"
'''
    return text.encode('utf-8')


def write_profile(path: Path, data: bytes) -> None:
    temporary = path.with_name(f'.{path.name}.{secrets.token_hex(8)}.tmp')
    try:
        with temporary.open('xb') as stream:
            stream.write(data)
        temporary.chmod(0o600)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def create_profiles() -> dict[str, bytes]:
    PROFILES.mkdir(mode=0o700, parents=True, exist_ok=True)
    server = manage.termux(f'if test -s {REMOTE}/server.toml; then cat {REMOTE}/server.toml; fi',
                           capture=True).stdout
    server_path = PROFILES / 'server.toml'
    if not server and server_path.is_file():
        server = server_path.read_bytes()
    old_server = tomllib.loads(server.decode('utf-8'))
    network = old_server.get('network_identity') or {
        'network_name': f'android-services-{secrets.token_hex(8)}',
        'network_secret': secrets.token_hex(32),
    }
    profiles = {'server.toml': profile('server', SETTINGS['serverIpv4'], network, old_server)}
    for name, address in (('windows', 'windowsIpv4'), ('client', 'clientIpv4'),
                          ('windows-remote', 'windowsRemoteIpv4')):
        filename = f'{name}.toml'
        path = PROFILES / filename
        old = tomllib.loads(path.read_text(encoding='utf-8')) if path.is_file() else {}
        profiles[filename] = profile(name, SETTINGS[address], network, old)
    return profiles


def install() -> None:
    files = release_files('linux-aarch64', ('easytier-core', 'easytier-cli'))
    manage.backup()
    manage.termux('command -v proot >/dev/null || apt-get install -y --no-install-recommends proot')
    profiles = create_profiles()
    files['server.toml'] = profiles['server.toml']
    staged = manage.termux(f'umask 077; mkdir -p {REMOTE} && mktemp -d {REMOTE}/.install-XXXXXX',
                           capture=True).stdout.decode().strip()
    try:
        for name, data in files.items():
            manage.transfer(f'{staged}/{name}', data)
        paths = ' '.join(f'{staged}/{name}' for name in files)
        hashes = manage.termux(f'sha256sum {paths}', capture=True).stdout.decode().splitlines()
        if [line.split()[0] for line in hashes] != [hashlib.sha256(data).hexdigest() for data in files.values()]:
            raise ValueError('EasyTier transfer checksum mismatch')
        manage.termux(f'chmod 700 {staged}/easytier-core {staged}/easytier-cli && '
                      f'env -u LD_PRELOAD proot {staged}/easytier-core --check-config -c {staged}/server.toml')
        manage.termux(f'flock -w 15 android-services/run/service-control.lock '
                      f'mv -f {paths} {REMOTE}/')
    finally:
        manage.termux(f'rm -f {staged}/easytier-core {staged}/easytier-cli {staged}/server.toml; rmdir {staged}',
                      check=False)
    manage.deploy()
    for name, data in profiles.items():
        write_profile(PROFILES / name, data)
    print(f'EasyTier client configurations: {PROFILES}')


def windows_client() -> int:
    config = PROFILES / 'windows.toml'
    if not config.is_file():
        raise ValueError(f'EasyTier client configuration is missing at {config}')
    files = release_files('windows-x86_64', ('easytier-core.exe', 'Packet.dll', 'wintun.dll', 'WinDivert64.sys'))
    for name, data in files.items():
        path = ASSETS / name
        if not path.exists() or path.read_bytes() != data:
            path.write_bytes(data)
    print(f"Web http://127.0.0.1:{SETTINGS['windowsHttpPort']}/  SSH 127.0.0.1:{SETTINGS['windowsSshPort']}",
          flush=True)
    return subprocess.call([str(ASSETS / 'easytier-core.exe'), '-c', str(config),
                            '-r', '127.0.0.1:15888', '--disable-env-parsing',
                            '--console-log-level', 'error'])


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['install', 'status', 'enable', 'disable', 'client'])
    args = parser.parse_args()
    manage.set_transport('ssh')
    if args.action == 'install':
        install()
    elif args.action == 'client':
        return windows_client()
    elif args.action == 'status':
        status = manage.termux('sv status "$SVDIR/android-easytier"', capture=True).stdout.decode().strip()
        print(status, flush=True)
        if status.startswith('run:'):
            manage.termux('bash android-services/device/easytier.sh peers')
    else:
        manage.termux(f'bash android-services/device/control.sh {args.action} easytier')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
