import { readFileSync, writeFileSync, existsSync, appendFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const root = process.env.SERVICES_ROOT;
const prefix = process.env.PREFIX;
const config = JSON.parse(readFileSync(path.join(root, 'config/deployment.json'), 'utf8'));
const secrets = JSON.parse(readFileSync(path.join(root, 'config/secrets.json'), 'utf8'));
function write(name, text) { writeFileSync(path.join(root, 'config', name), text, { mode: 0o600 }); }
const template = readFileSync(path.join(root, 'config/nginx.conf.template'), 'utf8');
const networks = [config.lanCidr, ...(config.additionalClients || [])];
write('nginx.conf', template.replaceAll('__ROOT__', root).replaceAll('__PREFIX__', prefix).replaceAll('__ALLOW_RULES__', networks.map(n => `allow ${n};`).join('\n        ')));
write('aria2.conf', `dir=${root}/data/shared/downloads
input-file=${root}/data/aria2/session.txt
save-session=${root}/data/aria2/session.txt
save-session-interval=30
continue=true
max-concurrent-downloads=2
max-connection-per-server=4
split=4
file-allocation=none
disk-cache=16M
enable-rpc=true
rpc-listen-all=false
rpc-listen-port=6800
rpc-secret=${secrets.rpcSecret}
rpc-allow-origin-all=false
rpc-max-request-size=8M
enable-dht=false
enable-dht6=false
enable-peer-exchange=false
bt-enable-lpd=false
listen-port=16881
seed-time=0
seed-ratio=0
bt-save-metadata=true
auto-file-renaming=true
allow-overwrite=false
check-certificate=true
console-log-level=warn
summary-interval=0
log-level=warn
${secrets.qqRobot ? `on-download-complete=${root}/device/qq-download.sh\n` : ''}`);
write('dufs.yaml', `serve-path: '${root}/data/shared'
bind: 127.0.0.1
port: 5000
path-prefix: /files
allow-upload: true
allow-delete: true
allow-search: true
allow-archive: true
allow-hash: true
allow-symlink: false
hidden:
  - '.*'
`);
const username = execFileSync('whoami', {encoding:'utf8'}).trim();
write('sshd_config', `Port 8022
ListenAddress 0.0.0.0
HostKey ${prefix}/etc/ssh/ssh_host_ed25519_key
PidFile ${root}/run/sshd.pid
AuthorizedKeysFile ${process.env.HOME}/.ssh/authorized_keys
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
PermitRootLogin no
AllowUsers ${networks.map(n => `${username}@${n}`).join(' ')} ${username}@127.0.0.1
AllowTcpForwarding no
AllowAgentForwarding no
X11Forwarding no
PermitTunnel no
PrintMotd no
LogLevel VERBOSE
Subsystem sftp internal-sftp
`);
const key = readFileSync(path.join(root, 'config/admin.pub'), 'utf8').trim();
const authorized = path.join(process.env.HOME, '.ssh/authorized_keys');
if (!existsSync(authorized) || !readFileSync(authorized, 'utf8').includes(key.split(' ')[1])) {
  appendFileSync(authorized, `from="127.0.0.1,${networks.join(',')}",no-agent-forwarding,no-port-forwarding,no-X11-forwarding ${key}\n`, { mode: 0o600 });
}
// Refresh restrictions on this project's key while retaining other authorized keys.
const lines = readFileSync(authorized, 'utf8').split('\n').filter(line => line && !line.includes(key.split(' ')[1]));
writeFileSync(authorized, lines.concat(`from="127.0.0.1,${networks.join(',')}",no-agent-forwarding,no-port-forwarding,no-X11-forwarding ${key}`).join('\n') + '\n', {mode: 0o600});
chmodSync(authorized, 0o600);
