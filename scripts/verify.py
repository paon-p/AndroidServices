"""Exercise authentication, API/RPC, WebDAV, ranged file transfer and downloads."""
import base64
import gzip
import hashlib
from html import escape
import json
from pathlib import Path
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
PORTAL_PATHS = ('/', '/index.html')
PORTAL_LINKS = {'/files/', '/downloads/connect.html', '/crawler/', '/ai/', '/ai-native/',
                '/image/', '/translate/', '/translate/screenshot/', '/speech/', '/api/status', '/services/', '/accounts/'}
SPEECH_PREVIEW = '/speech/previews/kokoro/3.wav'
cfg = json.loads((ROOT / 'config/deployment.json').read_text(encoding='utf-8'))
creds = json.loads((ROOT / '.local/credentials.json').read_text(encoding='utf-8'))
base = f'http://{cfg["deviceAddress"]}:{cfg["httpPort"]}'
auth = 'Basic ' + base64.b64encode(f'{creds["username"]}:{creds["password"]}'.encode()).decode()

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        return None

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

def request(url, method='GET', data=None, headers=None, authenticated=True):
    h = {'Authorization': auth} if authenticated else {}
    h.update(headers or {})
    try:
        with opener.open(urllib.request.Request(base + url, method=method, data=data, headers=h), timeout=30) as r:
            return r.status, r.read(), dict(r.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read(), dict(e.headers)

def rpc(method, params=None):
    status, data, _ = request('/api/downloads/rpc', 'POST', json.dumps({'jsonrpc':'2.0','id':'verify','method':method,'params':params or []}).encode(), {'Content-Type':'application/json'})
    assert status == 200, (method, status)
    result = json.loads(data)
    assert 'error' not in result, result
    return result['result']

def verify_portal(fetch_page, username, links):
    for path in PORTAL_PATHS:
        code, markup, headers = fetch_page(path)
        assert code == 200 and headers['Cache-Control'] == 'no-store', path
        assert f'<span id="current-account">{escape(username)}</span>'.encode() in markup, path
        assert {link for link in PORTAL_LINKS if f'href="{link}"'.encode() in markup} == links, path
        assert '正在读取账号权限'.encode() not in markup and b'<template data-permission=' not in markup, path
        assert ('当前账号暂无服务权限。'.encode() in markup) == (not links), path

def verify_accounts(ai_running, image_running):
    name = f'verify-{secrets.token_hex(5)}'
    secret = secrets.token_urlsafe(18)
    headers = {'Content-Type': 'application/json', 'Origin': base}
    target = f'/api/accounts/{name}'

    def submit(path, method, value, *, signed_in=True, cookie=None):
        credentials = {'Cookie': cookie} if cookie else {}
        return request(path, method, json.dumps(value).encode(), {**headers, **credentials}, authenticated=signed_in)

    assert submit('/api/accounts', 'POST', {'username': name, 'secret': secret, 'permissions': ['ai']})[0] == 201
    try:
        credentials = {'username': name, 'secret': secret}
        assert submit('/api/login', 'POST', {**credentials, 'secret': 'invalid'}, signed_in=False)[0] == 401
        code, _, response_headers = submit('/api/login', 'POST', credentials, signed_in=False)
        assert code == 200
        cookie = response_headers['Set-Cookie'].split(';')[0]
        assert 'HttpOnly' in response_headers['Set-Cookie'] and 'SameSite=Strict' in response_headers['Set-Cookie']

        def member(path, method='GET', **extra):
            return request(path, method, headers={'Cookie': cookie, **extra}, authenticated=False)

        verify_portal(member, name, {'/ai/', '/ai-native/', '/image/', '/translate/', '/translate/screenshot/'})
        assert b'href="/bookkeeping/"' not in member('/')[1]
        assert member('/bookkeeping/')[0] == member('/bookkeeping/api/v1/accounts/list.json')[0] == 403
        account = json.loads(member('/api/session')[1])['account']
        assert account['username'] == name and account['permissions'] == ['ai'] and not account['admin']
        assert member('/ai/')[0] == (200 if ai_running else 503)
        assert member('/image/')[0] == (200 if image_running else 503)
        assert member('/api/image/models')[0] == 200
        assert submit('/api/image/generate', 'POST', {}, signed_in=False, cookie=cookie)[0] == 400
        code, jobs, _ = member('/api/image/jobs')
        assert code == 200 and json.loads(jobs) == {'active': None, 'history': [], 'nextBefore': None}
        assert submit('/api/image/jobs', 'POST', {}, signed_in=False, cookie=cookie)[0] == 400
        assert member('/translate/')[0] == member('/translate/app.js')[0] == 200
        assert member('/api/translate')[0] == 200
        assert submit('/api/translate', 'POST', {}, signed_in=False, cookie=cookie)[0] == 400
        assert member('/translate/screenshot/')[0] == 200
        assert member('/api/translate/ocr', 'POST')[0] == 415
        assert request('/api/translate/ocr', 'POST', b'invalid', {'Cookie': cookie, 'Content-Type': 'image/png'},
                       authenticated=False)[0] == 400
        assert submit('/api/services', 'POST', {'service': 'image', 'action': 'start'},
                      signed_in=False, cookie=cookie)[0] == 403
        if ai_running:
            assert submit('/ai/lookup', 'POST', {'query': 'http://127.0.0.1/'},
                          signed_in=False, cookie=cookie)[0] == 400
            code, native, native_headers = member('/ai-native/', **{'Accept-Encoding': 'gzip'})
            assert code == 200 and b'/_app/immutable/' in gzip.decompress(native)
            assert native_headers['Cache-Control'] == 'no-store'
            ai_hosts = [urllib.parse.urlsplit(base).netloc]
            if easytier := cfg.get('easytier'):
                address = easytier['serverIpv4'].split('/')[0]
                ai_hosts.append(f'{address}:{cfg["httpPort"]}')
            if public_address := cfg.get('publicIpv4'):
                ai_hosts.append(public_address)
            for host in ai_hosts:
                code, _, _ = member('/ai-native/', Host=host, **{
                    'Sec-Fetch-Site': 'same-origin', 'Accept-Encoding': 'gzip'
                })
                assert code == 200, ('/ai-native/', host, code)
            for path in ('/ai', '/ai-native'):
                for host in ai_hosts:
                    code, _, _ = member(f'{path}/v1/models', Host=host, Origin=f'http://{host}')
                    assert code == 200, (path, host, code)
                code, result, _ = submit(f'{path}/v1/chat/completions', 'POST', {
                    'model': 'Qwen3.5-2B',
                    'messages': [{'role': 'user', 'content': '只回答：你好'}],
                    'max_tokens': 8
                }, signed_in=False, cookie=cookie)
                assert code == 200 and json.loads(result)['choices'][0]['message']['content'].strip(), path
        for path in ['/files', '/files/', '/downloads', '/downloads/app.js', '/crawler/',
                     '/crawler/api/activity', '/speech/', SPEECH_PREVIEW, '/api/speech/transcribe', '/api/speech/models',
                     '/services/', '/api/services', '/api/status', '/accounts/', '/api/accounts']:
            assert member(path)[0] == 403, path
        assert member('/files/', 'PROPFIND', Depth='0')[0] == 403
        assert member('/api/downloads/rpc', 'POST')[0] == 403
        assert submit('/api/accounts', 'POST', {}, signed_in=False, cookie=cookie)[0] == 403

        grants = {'permissions': ['downloads', 'crawler', 'speech', 'files'], 'enabled': True}
        assert submit(target, 'PUT', grants)[0] == 200
        verify_portal(member, name, {'/downloads/connect.html', '/crawler/', '/speech/', '/files/'})
        assert member('/ai/')[0] == member('/ai-native/props')[0] == member('/image/')[0] == 403
        assert member('/api/image/models')[0] == 403
        assert member('/api/image/jobs')[0] == member('/api/image/jobs/1/image.png')[0] == 403
        assert submit('/api/image/generate', 'POST', {}, signed_in=False, cookie=cookie)[0] == 403
        for path in ['/translate', '/translate/', '/translate/app.js', '/translate/screenshot/', '/api/translate']:
            assert member(path)[0] == 403, path
        assert submit('/api/translate', 'POST', {}, signed_in=False, cookie=cookie)[0] == 403
        assert member('/api/translate/ocr', 'POST', **{'Content-Type': 'image/png'})[0] == 403
        assert member('/downloads/connect.html')[0] == member('/crawler/api/activity')[0] == 200
        assert member('/speech/')[0] == 200 and member('/api/speech/transcribe')[0] == 405
        code, catalog, _ = member('/api/speech/models')
        assert code == 200
        for model in json.loads(catalog)['models']:
            preview = next((speaker['previewUrl'] for speaker in model['speakers'] if speaker.get('previewUrl')), None)
            if preview:
                code, audio, _ = member(preview, Range='bytes=0-11')
                assert code == 206 and audio[:4] == b'RIFF' and audio[8:12] == b'WAVE', preview
        assert member('/files/', 'PROPFIND', Depth='0')[0] == 207
        assert member('/crawler/api/transfer-settings')[0] == 403
        assert member('/crawler/api/files/transfer', 'POST')[0] == 403
        def member_rpc(method, params):
            return submit('/api/downloads/rpc', 'POST', {
                'jsonrpc': '2.0', 'id': 'verify-account', 'method': method, 'params': params
            }, signed_in=False, cookie=cookie)

        assert member_rpc('aria2.addUri', [['http://127.0.0.1:5000/files/']])[0] == 403
        assert member_rpc('aria2.changeGlobalOption', [{}])[0] == 403
        code, data, _ = member_rpc('aria2.addUri', [['https://example.com/'], {'pause': 'true', 'out': name + '.txt'}])
        assert code == 200 and 'result' in json.loads(data), data
        gid = json.loads(data)['result']
        try:
            options = rpc('aria2.getOption', [gid])
            assert options['all-proxy'].startswith('http://127.0.0.1:')
            assert options['dir'].endswith('/data/shared/downloads')
        finally:
            rpc('aria2.forceRemove', [gid])
            if any(task['gid'] == gid for task in rpc('aria2.tellStopped', [0, 100, ['gid']])):
                rpc('aria2.removeDownloadResult', [gid])

        assert submit(target, 'PUT', {**grants, 'permissions': []})[0] == 200
        verify_portal(member, name, set())
        assert submit(target, 'PUT', {**grants, 'enabled': False})[0] == 200
        assert member('/api/session')[0] == member('/ai-native/')[0] == 401
        for path in PORTAL_PATHS:
            code, _, redirect_headers = member(path)
            assert code == 302 and redirect_headers['Location'] == '/login/', path
        assert submit('/api/login', 'POST', credentials, signed_in=False)[0] == 401
    finally:
        assert request(target, 'DELETE', headers=headers)[0] == 200


def main():
    checks = []
    for path in PORTAL_PATHS:
        code, _, headers = request(path, authenticated=False)
        assert code == 302 and headers['Location'] == '/login/', path
    for path in ('/bookkeeping', '/bookkeeping/', '/bookkeeping/desktop', '/bookkeeping/mobile',
                 '/bookkeeping/api/v1/accounts/list.json'):
        for use_basic_auth in (False, True):
            code, _, headers = request(path, authenticated=use_basic_auth)
            assert code == 302 and headers['Location'] == '/login/', (path, use_basic_auth)
    assert request('/login/', authenticated=False)[0] == 200
    for url in ['/api/health', '/api/status', '/services/', '/api/services', '/accounts/', '/api/accounts',
                '/crawler/', '/ai/', '/ai/lookup', '/ai/v1/chat/completions', '/ai-native/', '/ai-native/props',
                '/files/', '/downloads/', '/api/downloads/rpc', '/speech/', SPEECH_PREVIEW,
                '/api/speech/transcribe', '/api/speech/models',
                '/image/', '/api/image/models', '/api/image/generate', '/api/image/jobs', '/api/service-availability/image',
                '/translate/', '/translate/screenshot/', '/api/translate', '/api/translate/ocr']:
        assert request(url, authenticated=False)[0] == 401, url
    checks.append('All entry points require authentication')
    for url in ['/', '/style.css', '/app.js', '/services/', '/services/app.js', '/crawler/', '/crawler/style.css', '/crawler/app.js', '/downloads/index.html', '/downloads/connect.html', '/files/']:
        assert request(url)[0] == 200, url
    health = json.loads(request('/api/health')[1])
    assert health['ok'] and health['database'] == 'ok'
    status = json.loads(request('/api/status')[1])
    assert status['ok'] and all(status['services'].values()), status
    assert request('/api/not-found')[0] == 404
    checks.append('Homepage, assets, SQLite health and all service checks pass')

    verify_portal(request, creds['username'], PORTAL_LINKS)
    for path in PORTAL_PATHS:
        code, data, headers = request(path, 'HEAD')
        assert code == 200 and not data and headers['Content-Type'] == 'text/html; charset=utf-8', path
    checks.append('Both homepage URLs send the signed-in account and authorized links in uncached HTML')
    service_status, data, _ = request('/api/services')
    assert service_status == 200
    services = {service['id']: service for service in json.loads(data)['services']}
    assert set(services) == {'api', 'crawler', 'files', 'downloads', 'ssh', 'nginx', 'backup', 'ai', 'image'}
    assert all(service['state'] == 'running' for name, service in services.items() if name not in {'ai', 'image'})
    assert services['ai']['state'] in {'running', 'stopped', 'paused'}
    assert services['image']['state'] in {'running', 'stopped', 'uninstalled'}
    assert {name for name, service in services.items() if service['controllable']} == {'crawler', 'files', 'downloads', 'ssh', 'backup', 'ai', 'image'}
    verify_accounts(services['ai']['state'] == 'running', services['image']['state'] == 'running')
    checks.append('Account grants cover pages, assets and APIs, apply immediately, and revoke disabled sessions')
    if services['ai']['state'] == 'running':
        assert request('/ai/')[0] == request('/ai/app.js')[0] == 200
        code, health, _ = request('/ai/health')
        assert code == 200 and json.loads(health)['status'] == 'ok'
        code, models, _ = request('/ai/v1/models')
        assert code == 200 and any(model['id'] == 'Qwen3.5-2B' for model in json.loads(models)['data'])
        assert request('/ai/v1/models', headers={'Origin': 'http://unrelated.example'})[0] == 403
        checks.append('Local AI responds on the authenticated LAN route and rejects other origins')
    headers = {'Content-Type': 'application/json', 'Origin': base}
    assert request('/ai/lookup', 'POST', b'{"query":"test"}', {'Content-Type': 'application/json'})[0] == 403
    assert request('/ai/lookup', 'POST', b'{"query":"test"}', {**headers, 'Origin': 'http://unrelated.example'})[0] == 403
    if services['ai']['state'] == 'running':
        assert request('/ai/lookup', 'POST', b'{"query":"http://127.0.0.1/"}', headers)[0] == 400
    assert request('/api/image/generate', 'POST', b'{}', {**headers, 'Origin': 'http://unrelated.example'})[0] == 403
    assert request('/api/image/jobs', 'POST', b'{}', {**headers, 'Origin': 'http://unrelated.example'})[0] == 403
    assert request('/api/translate', 'POST', b'{}', {**headers, 'Origin': 'http://unrelated.example'})[0] == 403
    if services['image']['state'] == 'running':
        assert request('/image/app.js')[0] == 200
    checks.append('AI web lookups require the authenticated chat origin and reject local URLs')
    update = b'{"service":"crawler","action":"start"}'
    assert request('/api/services', 'POST', update, headers, authenticated=False)[0] == 401
    assert request('/api/services', 'POST', update, {**headers, 'Origin': 'http://unrelated.example'})[0] == 403
    assert request('/api/services', 'POST', update, {'Content-Type': 'application/json'})[0] == 403
    assert request('/api/services', 'POST', update, {**headers, 'Content-Type': 'text/plain'})[0] == 415
    for service, action in [('api', 'stop'), ('nginx', 'stop'), ('other', 'start'), ('crawler', 'restart')]:
        data = json.dumps({'service': service, 'action': action}).encode()
        assert request('/api/services', 'POST', data, headers)[0] == 400
    checks.append('Service manager reports all runit services and rejects unauthorized changes')

    assert rpc('aria2.getVersion')['version']
    assert len(rpc('system.multicall', [[{'methodName':'aria2.getGlobalStat','params':[]}]])) == 1
    assert request('/api/downloads/rpc', 'POST', b'{', {'Content-Type':'application/json'})[0] == 400
    assert request('/api/downloads/rpc', 'POST', b'{"method":"aria2.shutdown"}', {'Content-Type':'application/json'})[0] == 400
    assert request('/api/downloads/rpc', 'POST', b'{}', {'Origin':'http://unrelated.example'})[0] == 403
    checks.append('RPC bridge supports AriaNg batches and rejects invalid/cross-origin requests')

    name = f'verification-{secrets.token_hex(4)}-中文.bin'
    target = '/files/' + urllib.parse.quote(name)
    downloaded = '/files/downloads/' + urllib.parse.quote(name)
    content = secrets.token_bytes(8 * 1024 * 1024)
    gid = None
    try:
        assert request(target, 'PUT', content)[0] in (200,201,204)
        code, actual, _ = request(target)
        assert code == 200 and hashlib.sha256(actual).digest() == hashlib.sha256(content).digest()
        code, actual, _ = request(target, headers={'Range':'bytes=100-299'})
        assert code == 206 and actual == content[100:300]
        assert request('/files/', 'PROPFIND', headers={'Depth':'1'})[0] == 207
        checks.append('8 MiB upload/download, Chinese filename, byte ranges and WebDAV pass')

        uri = f'http://127.0.0.1:5000/files/{urllib.parse.quote(name)}'
        gid = rpc('aria2.addUri', [[uri], {'pause':'true','max-download-limit':'1M','split':'1','out':name}])
        assert rpc('aria2.tellStatus', [gid])['status'] == 'paused'
        rpc('aria2.unpause', [gid])
        time.sleep(2)
        rpc('aria2.pause', [gid])
        for _ in range(30):
            task = rpc('aria2.tellStatus', [gid])
            if task['status'] == 'paused': break
            time.sleep(.2)
        assert task['status'] == 'paused'
        rpc('aria2.changeOption', [gid, {'max-download-limit':'0'}])
        rpc('aria2.unpause', [gid])
        for _ in range(80):
            task = rpc('aria2.tellStatus', [gid])
            if task['status'] in ('complete','error'): break
            time.sleep(.25)
        assert task['status'] == 'complete', task
        code, actual, _ = request(downloaded)
        assert code == 200 and hashlib.sha256(actual).digest() == hashlib.sha256(content).digest()
        checks.append('aria2 queued download, pause/resume and completed file hash pass')
    finally:
        if gid:
            try:
                task = rpc('aria2.tellStatus', [gid])
                if task['status'] not in ('complete','removed','error'): rpc('aria2.forceRemove', [gid])
                rpc('aria2.removeDownloadResult', [gid])
            except Exception: pass
        for url in [target, downloaded, downloaded + '.aria2']:
            request(url, 'DELETE')
    result = {'checkedAt':time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'baseUrl':base, 'checks':checks, 'status':status}
    (ROOT / '.local/verification.json').write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding='utf-8')
    for check in checks: print('PASS ' + check)

if __name__ == '__main__': main()
