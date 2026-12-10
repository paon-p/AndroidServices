"""ADB deployment and maintenance. All private state stays in .local/."""
from __future__ import annotations
import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tarfile

PROJECT = Path(__file__).resolve().parents[1]
LOCAL = PROJECT / '.local'
DEPLOYMENT_CONFIG = LOCAL / 'deployment.json'
if not DEPLOYMENT_CONFIG.is_file():
    raise SystemExit('Copy config/deployment.example.json to .local/deployment.json and fill in the deployment settings.')
CONFIG = json.loads(DEPLOYMENT_CONFIG.read_text(encoding='utf-8-sig'))
PREFIX = '/data/data/com.termux/files/usr'
HOME = '/data/data/com.termux/files/home'
SSH_EXE = r'C:\Windows\System32\OpenSSH\ssh.exe' if os.name == 'nt' else 'ssh'
TRANSPORT = 'adb'

def adb(*args, input=None, capture=False, check=True):
    if not CONFIG.get('adbSerial'):
        raise SystemExit('No ADB serial configured. Pass --serial from adb devices -l, or use --transport ssh.')
    return subprocess.run(['adb', '-s', CONFIG['adbSerial'], *args], input=input,
                          stdout=subprocess.PIPE if capture else None, check=check)

def shell(command, **kwargs):
    return adb('shell', '-T', command, **kwargs)

def set_transport(value):
    global TRANSPORT
    TRANSPORT = value

def ssh(command, **kwargs):
    args = [SSH_EXE, '-i', str(LOCAL / 'id_ed25519'), '-p', str(CONFIG['sshPort']),
            '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
            f"{CONFIG['sshUser']}@{CONFIG['deviceAddress']}", command]
    return subprocess.run(args, input=kwargs.get('input'),
                          stdout=subprocess.PIPE if kwargs.get('capture') else None,
                          stderr=subprocess.PIPE if kwargs.get('capture') else None,
                          check=kwargs.get('check', True))

def termux(command, **kwargs):
    env = f'export HOME={HOME} PREFIX={PREFIX} TMPDIR={PREFIX}/tmp PATH={PREFIX}/bin:/system/bin SVDIR={PREFIX}/var/service; cd {HOME}; '
    if TRANSPORT == 'ssh':
        return ssh(f"{env}{command}", **kwargs)
    return shell(f"run-as com.termux /system/bin/sh -c '{env}{command}'", **kwargs)

def transfer(remote_path, data):
    if TRANSPORT == 'ssh':
        termux(f"umask 077; cat > {remote_path}", input=data)
    else:
        termux(f"umask 077; /system/bin/base64 -d > {remote_path}", input=base64.b64encode(data) + b"\n")

def credentials():
    LOCAL.mkdir(exist_ok=True)
    target = LOCAL / 'credentials.json'
    if not target.exists():
        target.write_text(json.dumps({'username': 'admin', 'password': secrets.token_urlsafe(24),
                                     'rpcSecret': secrets.token_hex(32)}, indent=2) + '\n', encoding='utf-8')
    key = LOCAL / 'id_ed25519'
    if not key.exists():
        subprocess.run(['ssh-keygen', '-t', 'ed25519', '-N', '', '-C', 'android-services-admin', '-f', str(key)], check=True, stdout=subprocess.DEVNULL)
    public_key = LOCAL / 'id_ed25519.pub'
    if not public_key.exists() or public_key.stat().st_size == 0:
        result = subprocess.run(['ssh-keygen', '-y', '-f', str(key)], check=True, stdout=subprocess.PIPE)
        public_key.write_bytes(result.stdout)
    return json.loads(target.read_text(encoding='utf-8'))

def parse_qq_robots(text):
    robots = {'qqRobot': {}}
    role = 'qqRobot'
    names = {'appid': 'appId', 'appsecret': 'clientSecret'}
    for line in text.splitlines():
        if re.fullmatch(r'\s*记账专用\s*[:：]?\s*', line):
            role = 'qqBookkeepingRobot'
            if role in robots:
                raise RuntimeError('Repeated bookkeeping section in .local/qq_robot.txt')
            robots[role] = {}
            continue
        field = re.fullmatch(r'\s*(appid|appsecret)\s*[:：=]\s*(\S+)\s*', line, re.IGNORECASE)
        if field:
            name = names[field[1].lower()]
            if name in robots[role]:
                raise RuntimeError('Repeated QQ robot credential in .local/qq_robot.txt')
            robots[role][name] = field[2]
    for fields in robots.values():
        if not re.fullmatch(r'[0-9]+', fields.get('appId', '')) or 'clientSecret' not in fields:
            raise RuntimeError('Expected AppID and AppSecret for each QQ robot in .local/qq_robot.txt')
    if len({fields['appId'] for fields in robots.values()}) != len(robots):
        raise RuntimeError('The assistant and bookkeeping QQ robots must have different AppIDs')
    return robots

def deployment_secrets():
    values = credentials()
    robot = LOCAL / 'qq_robot.txt'
    if not robot.is_file():
        return values
    return {**values, **parse_qq_robots(robot.read_text(encoding='utf-8-sig'))}

def tar_member(archive, name, data, mode, mtime=0):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mtime = mtime
    info.mode = mode
    archive.addfile(info, io.BytesIO(data))

def tar_add(archive, source, name):
    if source.is_dir():
        for child in sorted(source.iterdir()):
            if child.name not in {'node_modules', '__pycache__', '.venv', 'venv', 'README.source.md'}:
                tar_add(archive, child, f'{name}/{child.name}')
    else:
        data = source.read_bytes()
        if source.suffix in {'.sh', '.mjs', '.js', '.json', '.html', '.css', '.py', '.txt', '.md', '.template'}:
            data = data.replace(b'\r\n', b'\n')
        mode = 0o700 if source.suffix == '.sh' else 0o600
        tar_member(archive, name, data, mode, int(source.stat().st_mtime))

def deploy():
    private_config = json.dumps(deployment_secrets()).encode('utf-8')
    with tarfile.open(LOCAL / 'deploy.tar.gz', 'w:gz') as archive:
        for name in ('api', 'crawler', 'web', 'device', 'lottery'):
            tar_add(archive, PROJECT / name, name)
        tar_add(archive, PROJECT / 'config/nginx.conf.template', 'config/nginx.conf.template')
        deployment_config = DEPLOYMENT_CONFIG.read_text(encoding='utf-8-sig').encode('utf-8')
        tar_member(archive, 'config/deployment.json', deployment_config, 0o600)
        tar_member(archive, 'config/secrets.json', private_config, 0o600)
        tar_add(archive, LOCAL / 'id_ed25519.pub', 'config/admin.pub')
    bundle = (LOCAL / 'deploy.tar.gz').read_bytes()
    termux('umask 077; mkdir -p android-services')
    transfer('android-services/deploy.tar.gz', bundle)
    actual = termux('sha256sum android-services/deploy.tar.gz', capture=True).stdout.decode().split()[0]
    if actual != hashlib.sha256(bundle).hexdigest():
        raise RuntimeError('Deployment transfer checksum mismatch')
    termux(f'{PREFIX}/bin/tar -xzf android-services/deploy.tar.gz -C android-services && {PREFIX}/bin/bash android-services/device/install.sh')
    if TRANSPORT == 'adb':
        shell('am start -n com.termux/.app.TermuxActivity', capture=True)
    termux(f'{PREFIX}/bin/bash android-services/device/start.sh')
    termux(f'{PREFIX}/bin/bash android-services/device/control.sh restart')
    print('Deployment installed and services started.')

def backup(include_files=False):
    command = f'{PREFIX}/bin/bash android-services/device/backup.sh' + (' --include-files' if include_files else '')
    result = termux(command, capture=True)
    remote = result.stdout.decode().strip().splitlines()[-1]
    if not remote.startswith(CONFIG['root'] + '/backups/') or not remote.endswith('.tar.gz'):
        raise RuntimeError('Unexpected backup path')
    dest = PROJECT / 'backups' / Path(remote).name
    dest.parent.mkdir(exist_ok=True)
    if TRANSPORT == 'ssh':
        data = termux(f'cat {remote}', capture=True).stdout
        dest.write_bytes(data)
    else:
        with dest.open('wb') as stream:
            subprocess.run(['adb', '-s', CONFIG['adbSerial'], 'exec-out', 'run-as', 'com.termux', 'cat', remote], stdout=stream, check=True)
    with tarfile.open(dest) as archive:
        if not any(name.endswith('services.sqlite') for name in archive.getnames()):
            raise RuntimeError('Backup is missing the database')
    digest = hashlib.sha256(dest.read_bytes()).hexdigest()
    dest.with_suffix(dest.suffix + '.sha256').write_text(digest + '  ' + dest.name + '\n', encoding='ascii')
    print(f'Backup verified: {dest} ({dest.stat().st_size} bytes)')

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['deploy', 'status', 'start', 'stop', 'restart', 'backup', 'credentials',
                                           'qq-pair', 'qq-status', 'qq-unbind'])
    parser.add_argument('--serial', help='Override the current wireless ADB serial')
    parser.add_argument('--transport', choices=['adb', 'ssh'], default='adb', help='Remote command transport')
    parser.add_argument('--include-files', action='store_true', help='Include shared files in backup')
    parser.add_argument('--robot', choices=['assistant', 'bookkeeping'], default='assistant',
                        help='QQ robot for pair, status or unbind')
    args = parser.parse_args()
    set_transport(args.transport)
    if args.serial: CONFIG['adbSerial'] = args.serial
    if args.action == 'deploy': deploy()
    elif args.action == 'credentials':
        credentials()
        print(f'Login details: {LOCAL / "credentials.json"}\nSSH private key: {LOCAL / "id_ed25519"}')
    elif args.action == 'backup': backup(args.include_files)
    elif args.action.startswith('qq-'):
        root = CONFIG['root']
        termux(f'SERVICES_ROOT={root} node {root}/api/qq-notifications.mjs '
               f'{args.action.removeprefix("qq-")} {args.robot}')
    else: termux(f'{PREFIX}/bin/bash android-services/device/control.sh {args.action}')

if __name__ == '__main__': main()
