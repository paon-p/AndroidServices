"""Render the private Ubuntu SSH restrictions for the two reverse tunnels."""
import re

from manage import CONFIG, LOCAL, PROJECT


def main():
    tunnels = CONFIG.get('sshTunnels', {})
    templates = {
        'portalUser': ('portal-sshd.conf.template', '90-android-web.conf'),
        'beecountUser': ('beecount-sshd.conf.template', '91-android-beecount.conf'),
    }
    users = {field: tunnels.get(field, '') for field in templates}
    for field, user in users.items():
        if not isinstance(user, str) or not re.fullmatch(r'[a-z_][a-z0-9_-]{0,31}', user):
            raise SystemExit(f'Set a valid sshTunnels.{field} in .local/deployment.json.')
    if len(set(users.values())) != len(users):
        raise SystemExit('Configure a different SSH account for each tunnel.')

    deploy = PROJECT / 'webrtc/deploy'
    output = LOCAL / 'ssh-tunnels'
    output.mkdir(parents=True, exist_ok=True)
    for field, (template, target) in templates.items():
        text = (deploy / template).read_text(encoding='utf-8')
        (output / target).write_text(text.replace('__SSH_USER__', users[field]), encoding='utf-8', newline='\n')
    print(output.relative_to(PROJECT))


if __name__ == '__main__':
    main()
