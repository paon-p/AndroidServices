"""Verify supervised recovery and persistence of a paused download task."""
import json
import time
import urllib.parse
from pathlib import Path
import secrets
import manage
from verify import request, rpc, ROOT

def main():
    sv = manage.PREFIX + '/var/service'
    pidfile = sv + '/android-api/supervise/pid'
    old_pid = manage.termux('cat ' + pidfile, capture=True).stdout.decode().strip()
    assert old_pid.isdecimal()
    manage.termux('kill -TERM ' + old_pid)
    for _ in range(30):
        time.sleep(.3)
        new_pid = manage.termux('cat ' + pidfile, capture=True).stdout.decode().strip()
        code, payload, _ = request('/api/health')
        if new_pid.isdecimal() and new_pid != old_pid and code == 200 and json.loads(payload)['ok']: break
    else: raise AssertionError('API did not recover')
    print('PASS API process exited; supervisor recovered a new healthy process')

    name = 'persistence-check-' + secrets.token_hex(4) + '.txt'
    target = '/files/' + urllib.parse.quote(name)
    assert request(target, 'PUT', b'persistent aria2 task\n')[0] in (200,201,204)
    gid = None
    try:
        gid = rpc('aria2.addUri', [[f'http://127.0.0.1:5000/files/{name}'], {'pause':'true','out':name}])
        rpc('aria2.saveSession')
        manage.termux('sv -w 30 restart ' + sv + '/android-downloads')
        for _ in range(30):
            try:
                if rpc('aria2.tellStatus', [gid])['status'] == 'paused': break
            except Exception: pass
            time.sleep(.3)
        else: raise AssertionError('Paused task did not persist')
        print('PASS Paused download task survived download-service restart')
    finally:
        if gid:
            try:
                rpc('aria2.forceRemove', [gid])
                rpc('aria2.removeDownloadResult', [gid])
                rpc('aria2.saveSession')
            except Exception: pass
        request(target, 'DELETE')
        request('/files/downloads/' + name, 'DELETE')

if __name__ == '__main__': main()
