"""Package the Firefox crawler with the configured public HTTPS endpoint."""
from ipaddress import IPv4Address
import json
from zipfile import ZIP_DEFLATED, ZipFile

from manage import CONFIG, PROJECT


def main():
    public_ip = CONFIG.get('publicIpv4')
    if not public_ip:
        raise SystemExit('Set publicIpv4 in .local/deployment.json before packaging the Firefox crawler.')
    origin = f'https://{IPv4Address(public_ip)}'

    source = PROJECT / 'firefox-crawler'
    manifest = json.loads((source / 'manifest.json').read_text(encoding='utf-8'))
    manifest['host_permissions'] = [f'{origin}/*']
    _, body = (source / 'background.js').read_text(encoding='utf-8').split('\n', 1)
    background = f'const server = {json.dumps(origin)};\n{body}'

    output = PROJECT / 'artifacts/firefox/android-services.xpi'
    output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(output, 'w', compression=ZIP_DEFLATED) as package:
        package.writestr('manifest.json', json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
        package.writestr('background.js', background)
        for name in ('book-url.js', 'button.js'):
            package.write(source / name, name)
    print(output.relative_to(PROJECT))


if __name__ == '__main__':
    main()
