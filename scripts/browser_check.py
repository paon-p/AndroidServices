"""Local Chrome DevTools checks; uses only the private LAN service and local CDP."""
import asyncio
import base64
import json
from pathlib import Path
import secrets
import sys
import time
import urllib.request
import websockets
from verify import PORTAL_LINKS, request

ROOT = Path(__file__).resolve().parents[1]

async def main(screenshot_translation_only=False):
    credentials = json.loads((ROOT / '.local/credentials.json').read_text(encoding='utf-8'))
    cfg = json.loads((ROOT / 'config/deployment.json').read_text(encoding='utf-8'))
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    browser = json.load(opener.open('http://127.0.0.1:9223/json/version', timeout=5))
    async with websockets.connect(browser['webSocketDebuggerUrl'], max_size=16*1024*1024) as ws:
        counter = 0
        session = None
        async def send(method, params=None):
            nonlocal counter
            counter += 1
            ident = counter
            command = {'id':ident,'method':method,'params':params or {}}
            if session:
                command['sessionId'] = session
            await ws.send(json.dumps(command))
            while True:
                message = json.loads(await ws.recv())
                if message.get('id') == ident:
                    if 'error' in message: raise RuntimeError(message['error'])
                    return message.get('result', {})
        async def expression(value):
            result = await send('Runtime.evaluate', {'expression':value,'returnByValue':True,'awaitPromise':True})
            if 'exceptionDetails' in result: raise RuntimeError(result['exceptionDetails'])
            return result.get('result', {}).get('value')
        async def poll(value, timeout=25):
            until = time.monotonic() + timeout
            while time.monotonic() < until:
                try: result = await expression(f'Boolean({value})')
                except RuntimeError as error:
                    if 'navigated' not in str(error) and 'context' not in str(error): raise
                    result = None
                if result: return result
                await asyncio.sleep(.2)
            raise RuntimeError('Browser condition timed out: ' + value)

        async def viewport(width, height, mobile=False):
            await send('Emulation.setDeviceMetricsOverride', {
                'width': width, 'height': height, 'deviceScaleFactor': 1, 'mobile': mobile
            })

        async def screenshot(name):
            assert await expression('document.documentElement.scrollWidth <= innerWidth')
            shot = await send('Page.captureScreenshot', {'format': 'png', 'captureBeyondViewport': True})
            (ROOT / f'artifacts/{name}.png').write_bytes(base64.b64decode(shot['data']))

        async def sign_in(username, secret):
            await poll('location.pathname === "/login/" && document.querySelector("#sign-in")')
            await expression(f'''(() => {{
                const form = document.querySelector("#sign-in");
                form.elements.username.value = {json.dumps(username)};
                form.elements.secret.value = {json.dumps(secret)};
                form.requestSubmit();
            }})()''')
            await poll('location.pathname === "/" && document.querySelector("#session-actions:not([hidden])")')

        context = await send('Target.createBrowserContext', {'disposeOnDetach': True})
        target = await send('Target.createTarget', {'url': 'about:blank', **context})
        attached = await send('Target.attachToTarget', {'targetId': target['targetId'], 'flatten': True})
        session = attached['sessionId']
        await send('Page.enable')
        await send('Runtime.enable')
        await send('Network.enable')
        await send('Network.setCacheDisabled', {'cacheDisabled': True})
        await viewport(1365, 1100)
        base = f'http://{cfg["deviceAddress"]}:{cfg["httpPort"]}'
        block_portal_script = {'urls': [base + '/app.js*']}
        await send('Page.navigate', {'url':base + '/'})
        await poll('location.pathname === "/login/" && document.querySelector("#sign-in")')
        if screenshot_translation_only:
            login = json.dumps({'username': credentials['username'], 'secret': credentials['password']})
            assert await expression(f'''fetch('/api/login', {{
                method: 'POST', headers: {{ 'Content-Type': 'application/json' }},
                body: JSON.stringify({login})
            }}).then(response => response.ok)''')
            for mobile in (False, True):
                if mobile:
                    await viewport(390, 844, mobile=True)
                await send('Page.navigate', {'url': base + '/translate/screenshot/'})
                await poll('document.querySelector("#translation-target:enabled")?.value === "zh"')
                await expression(f'''(async () => {{
                    const canvas = document.createElement('canvas');
                    canvas.width = 840;
                    canvas.height = {4000 if mobile else 130};
                    const ctx = canvas.getContext('2d');
                    ctx.fillStyle = '#fff';
                    ctx.fillRect(0, 0, canvas.width, canvas.height);
                    ctx.fillStyle = '#000';
                    ctx.font = '48px Arial';
                    ctx.fillText('Good morning, everyone!', 35, 85);
                    if ({json.dumps(mobile)}) {{
                        ctx.fillText('Please check your email.', 35, 1760);
                        ctx.fillText('See you tomorrow.', 35, 3800);
                    }}
                    const blob = await new Promise(resolve => canvas.toBlob(resolve, {'"image/jpeg"' if mobile else '"image/png"'}));
                    const data = new DataTransfer();
                    const bytes = {json.dumps(mobile)} ? [blob, new Uint8Array(5 * 1024 ** 2)] : [blob];
                    data.items.add(new File(bytes, {'"screenshot.jpg"' if mobile else '"screenshot.png"'}, {{ type: blob.type }}));
                    if ({json.dumps(mobile)}) {{
                        const input = document.querySelector('#translation-image');
                        input.files = data.files;
                        input.dispatchEvent(new Event('change'));
                    }} else {{
                        document.dispatchEvent(new ClipboardEvent('paste', {{ clipboardData: data, cancelable: true }}));
                    }}
                }})()''')
                await poll('document.querySelector("#translation-preview").naturalWidth === 840')
                if mobile:
                    assert await expression('document.querySelector("#translation-image").files[0].size > 5 * 1024 ** 2')
                    await expression('''(() => {
                        document.querySelector('#translation-form').requestSubmit();
                        document.querySelector('#translation-cancel').click();
                    })()''')
                    await poll('document.querySelector("#translation-status").textContent === "已取消翻译。"')
                    await expression('''(() => {
                        const status = document.querySelector('#translation-status');
                        window.ocrProgress = [];
                        new MutationObserver(() => window.ocrProgress.push(status.textContent)).observe(status, { childList: true });
                    })()''')
                await expression('document.querySelector("#translation-form").requestSubmit()')
                await poll('document.querySelector("#translation-copy:enabled") || document.querySelector("#translation-status.error")', timeout=90)
                assert await expression('document.querySelector("#translation-source").value.includes("Good morning")')
                assert await expression('/早上好|早安/.test(document.querySelector("#translation-result").value)')
                if mobile:
                    assert await expression('window.ocrProgress.some(text => text.includes("正在压缩"))')
                    assert await expression('window.ocrProgress.filter(text => text.includes("正在分块")).length >= 2')
                    assert await expression(r'/Good morning[\s\S]*Please check your email[\s\S]*See you tomorrow/.test(document.querySelector("#translation-source").value)')
                    assert await expression('document.querySelector("#translation-result").value.includes("明天")')
                await screenshot('screenshot-translation-mobile' if mobile else 'screenshot-translation-desktop')
                await expression('document.querySelector("#translation-copy").click()')
                await poll('/已复制|已选中/.test(document.querySelector("#translation-status").textContent)')
                print('PASS Screenshot translation on ' + ('mobile' if mobile else 'desktop'), flush=True)
            assert await expression('''(async () => {
                const { recognizeScreenshot } = await import('/translate/screenshot/image.js');
                const { translationChunks } = await import('/translate/chunks.js');
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 1000;
                const context = canvas.getContext('2d');
                context.fillStyle = 'white';
                context.fillRect(0, 0, 1000, 1000);
                context.fillStyle = 'black';
                context.font = '44px Arial';
                context.fillText('Crop the blank margins', 180, 450);
                const file = await new Promise(resolve => canvas.toBlob(resolve));
                const sizes = [];
                const recognized = await recognizeScreenshot(file, async blob => {
                    const bitmap = await createImageBitmap(blob);
                    sizes.push([bitmap.width, bitmap.height]);
                    bitmap.close();
                    if (sizes.length === 1) throw Object.assign(new Error(), { status: 422 });
                    return 'Crop the blank margins';
                }, () => {}, new AbortController().signal);
                const text = 'a'.repeat(999) + '🟢' + 'b'.repeat(998);
                const chunks = translationChunks(text, 1000);
                return recognized === 'Crop the blank margins' && sizes.length === 2 &&
                    sizes[1][0] < 700 && sizes[1][1] < 200 &&
                    chunks.join('') === text && chunks[1].startsWith('🟢') &&
                    chunks.every(chunk => chunk.length <= 1000);
            })()''')
            print('PASS Blank margin cropping and long translation partitioning', flush=True)
            return
        await screenshot('login-desktop')
        await viewport(390, 844, mobile=True)
        await screenshot('login-mobile')
        await viewport(1365, 1100)
        await send('Network.setBlockedURLs', block_portal_script)
        await sign_in(credentials['username'], credentials['password'])
        await poll('document.readyState === "complete" && document.getElementById("status")?.textContent === "—"')
        assert await expression(f'document.getElementById("current-account").textContent === {json.dumps(credentials["username"])}')
        assert await expression(f'{json.dumps(sorted(PORTAL_LINKS))}.every(path => document.querySelector(`a[href="${{path}}"]`)?.getClientRects().length)')
        print('PASS Administrator homepage links appear with its JavaScript blocked')
        await send('Network.setBlockedURLs', {'urls': []})
        await send('Page.reload')
        await poll('document.getElementById("status")?.textContent.includes("所有服务运行正常")')
        assert await expression('document.documentElement.scrollWidth <= innerWidth')
        shot = await send('Page.captureScreenshot', {'format':'png','captureBeyondViewport':True})
        (ROOT / 'artifacts/dashboard-desktop.png').write_bytes(base64.b64decode(shot['data']))
        print('PASS Desktop dashboard renders and reports all services healthy')
        await send('Emulation.setDeviceMetricsOverride', {'width':390,'height':844,'deviceScaleFactor':1,'mobile':True})
        assert await expression('document.documentElement.scrollWidth <= innerWidth')
        shot = await send('Page.captureScreenshot', {'format':'png','captureBeyondViewport':True})
        (ROOT / 'artifacts/dashboard-mobile.png').write_bytes(base64.b64decode(shot['data']))
        print('PASS Mobile dashboard fits a 390px viewport')

        await send('Emulation.setDeviceMetricsOverride', {'width':1365,'height':1100,'deviceScaleFactor':1,'mobile':False})
        await send('Page.navigate', {'url':base + '/services/'})
        await poll('document.querySelectorAll("#service-list [data-state=running]:not([data-service=ai]):not([data-service=image])").length === 7')
        ai_state = await expression('document.querySelector("[data-service=ai]")?.dataset.state')
        image_state = await expression('document.querySelector("[data-service=image]")?.dataset.state')
        assert ai_state in ('running', 'stopped', 'paused')
        assert image_state in ('running', 'stopped', 'uninstalled')
        assert await expression(
            'document.querySelectorAll("#service-list [data-service]:not([data-service=ai]):not([data-service=image]) '
            '.service-action:not([hidden]):not(:disabled)").length === 5'
        )
        assert await expression('document.documentElement.scrollWidth <= innerWidth')
        shot = await send('Page.captureScreenshot', {'format':'png','captureBeyondViewport':True})
        (ROOT / 'artifacts/services-desktop.png').write_bytes(base64.b64decode(shot['data']))
        await send('Emulation.setDeviceMetricsOverride', {'width':390,'height':844,'deviceScaleFactor':1,'mobile':True})
        assert await expression('document.documentElement.scrollWidth <= innerWidth')
        shot = await send('Page.captureScreenshot', {'format':'png','captureBeyondViewport':True})
        (ROOT / 'artifacts/services-mobile.png').write_bytes(base64.b64decode(shot['data']))
        print('PASS Service manager shows runit states and controls on desktop and mobile')

        def change_image(action):
            return request('/api/services', 'POST', json.dumps({'service': 'image', 'action': action}).encode(),
                           {'Origin': base, 'Content-Type': 'application/json'})[0]

        if image_state == 'running':
            await viewport(1365, 950)
            await send('Page.navigate', {'url': base + '/image/'})
            await poll('document.querySelector("#generate-image:enabled") && document.querySelector("#image-auto-translate").checked')
            assert await expression('''(async () => {
                const { dimensionStep, models } = await fetch('/api/image/models').then(response => response.json());
                const select = document.querySelector('#image-model');
                const width = document.querySelector('#image-width');
                const height = document.querySelector('#image-height');
                return select.options.length === models.length && models.every(model => {
                    select.value = model.id;
                    select.dispatchEvent(new Event('change'));
                    return width.valueAsNumber === model.width && height.valueAsNumber === model.height &&
                        Number(width.step) === dimensionStep && Number(height.step) === dimensionStep;
                });
            })()''')
            await screenshot('image-desktop')
            await viewport(390, 844, True)
            await expression('document.querySelector("#image-auto-translate").click()')
            assert await expression('document.querySelector("#image-auto-translate").checked === false')
            await send('Page.reload')
            await poll('document.querySelector("#generate-image:enabled") && !document.querySelector("#image-auto-translate").checked')
            await expression('document.querySelector("#image-auto-translate").click()')
            assert await expression('document.querySelector("#image-auto-translate").checked')
            await screenshot('image-mobile')
            assert change_image('stop') == 200
            try:
                await expression('(() => { document.querySelector("#image-prompt").value = "A watercolor mountain"; document.querySelector("#image-form").requestSubmit(); })()')
                await poll('document.querySelector(".service-prompt[open] .service-prompt-start")')
                await screenshot('image-start-prompt-mobile')
                await expression('document.querySelector(".service-prompt-start").click()')
                await poll('document.querySelector(".service-prompt [role=status]")?.textContent.includes("服务已开启")')
            finally:
                assert change_image('start') == 200
            print('PASS Image workspace fits desktop and mobile and an administrator can start it from the prompt')

        if ai_state == 'running':
            await send('Emulation.setDeviceMetricsOverride', {'width':1365,'height':950,'deviceScaleFactor':1,'mobile':False})
            await send('Page.navigate', {'url':base + '/ai/'})
            await poll('document.documentElement?.lang === "zh-CN" && document.querySelector("#network-switch")?.disabled === false')
            assert await expression('document.title === "本地问答" && document.querySelector("#network-label").textContent === "联网已关闭"')
            await expression('document.querySelector("#settings-button").click()')
            assert await expression('document.querySelector("#settings").open && document.querySelector("#settings-heading").textContent === "聊天设置"')
            await expression('document.querySelector("#settings").close()')
            await expression('document.querySelector("#network-switch").click()')
            assert await expression('document.querySelector("#network-switch").getAttribute("aria-checked") === "true" && !document.querySelector("#network-note").hidden')
            await expression('document.querySelector("#network-switch").click()')
            assert await expression('document.documentElement.scrollWidth <= innerWidth')
            shot = await send('Page.captureScreenshot', {'format':'png'})
            (ROOT / 'artifacts/ai-desktop.png').write_bytes(base64.b64decode(shot['data']))
            await send('Emulation.setDeviceMetricsOverride', {'width':390,'height':844,'deviceScaleFactor':1,'mobile':True})
            await poll('matchMedia("(max-width: 700px)").matches')
            await expression('document.querySelector("#show-history").click()')
            assert await expression('document.querySelector("#history").hasAttribute("data-open")')
            await expression('document.querySelector("#history-backdrop").click()')
            await expression('document.querySelector("#network-switch").click()')
            assert await expression('document.documentElement.scrollWidth <= innerWidth')
            shot = await send('Page.captureScreenshot', {'format':'png'})
            (ROOT / 'artifacts/ai-mobile.png').write_bytes(base64.b64decode(shot['data']))
            print('PASS Chinese AI chat, settings, web switch and mobile history drawer')

        await send('Emulation.setDeviceMetricsOverride', {'width':1365,'height':1100,'deviceScaleFactor':1,'mobile':False})
        await send('Page.navigate', {'url':base + '/crawler/'})
        await poll('document.querySelector("#new-task-heading")?.textContent.includes("添加小说")')
        await poll('document.querySelector("#connection-state")?.dataset.state === "online"')
        assert await expression('document.documentElement.scrollWidth <= innerWidth')
        shot = await send('Page.captureScreenshot', {'format':'png','captureBeyondViewport':True})
        (ROOT / 'artifacts/crawler-desktop.png').write_bytes(base64.b64decode(shot['data']))
        await send('Emulation.setDeviceMetricsOverride', {'width':390,'height':844,'deviceScaleFactor':1,'mobile':True})
        assert await expression('document.documentElement.scrollWidth <= innerWidth')
        shot = await send('Page.captureScreenshot', {'format':'png','captureBeyondViewport':True})
        (ROOT / 'artifacts/crawler-mobile.png').write_bytes(base64.b64decode(shot['data']))
        print('PASS Crawler UI connects behind authentication on desktop and mobile')

        await send('Emulation.setDeviceMetricsOverride', {'width':1365,'height':1100,'deviceScaleFactor':1,'mobile':False})
        await send('Page.navigate', {'url':base + '/downloads/connect.html'})
        await poll('document.body?.innerText.includes("AriaNg")')
        await poll('document.body?.innerText.includes("Connected") || document.body?.innerText.includes("已连接")')
        shot = await send('Page.captureScreenshot', {'format':'png','captureBeyondViewport':True})
        (ROOT / 'artifacts/download-manager.png').write_bytes(base64.b64decode(shot['data']))
        print('PASS AriaNg automatically connects to the authenticated RPC bridge')
        await send('Page.navigate', {'url':base + '/files/'})
        await poll('document.body?.innerText.includes("downloads")')
        shot = await send('Page.captureScreenshot', {'format':'png','captureBeyondViewport':True})
        (ROOT / 'artifacts/file-manager.png').write_bytes(base64.b64decode(shot['data']))
        print('PASS File manager displays the download directory')

        name = f'browser-{secrets.token_hex(5)}'
        secret = secrets.token_urlsafe(18)
        try:
            await viewport(1365, 1100)
            await send('Page.navigate', {'url': base + '/accounts/'})
            await poll('document.querySelector("#account-fields:enabled")')
            await expression(f'''(() => {{
                const form = document.querySelector("#account-form");
                form.elements.username.value = {json.dumps(name)};
                form.elements.secret.value = {json.dumps(secret)};
                form.querySelector('input[value="ai"]').checked = true;
                form.requestSubmit();
            }})()''')
            await poll('document.querySelector("#account-message")?.textContent === "账号已保存。"')
            await screenshot('accounts-desktop')
            await viewport(390, 844, mobile=True)
            await screenshot('accounts-mobile')
            await send('Network.setBlockedURLs', block_portal_script)
            await send('Page.navigate', {'url': base + '/'})
            await poll('!document.querySelector("#session-actions")?.hidden && document.querySelector("#logout")')
            await expression('document.querySelector("#logout").click()')
            await sign_in(name, secret)
            await poll('document.querySelector("#current-account")?.textContent.startsWith("browser-")')
            assert await expression('Array.from(document.querySelectorAll(".card"), link => link.pathname).join(",") === "/ai/,/ai-native/,/image/,/translate/,/translate/screenshot/"')
            assert await expression('fetch("/accounts/").then(response => response.status === 403)')
            assert await expression('fetch("/files/").then(response => response.status === 403)')
            await screenshot('dashboard-ai-account')
            if ai_state == 'running':
                await expression('document.querySelector("a[href=\'/ai/\']").click()')
                await poll('location.pathname === "/ai/" && document.querySelector("#network-switch")?.disabled === false')
                await viewport(1365, 950)
                await send('Page.navigate', {'url': base + '/'})
                await poll('document.querySelector(".card[href=\'/ai-native/\']:not([hidden])")')
                await expression('document.querySelector("a[href=\'/ai-native/\']").click()')
                await poll('location.pathname.startsWith("/ai-native/") && document.querySelector(\'[role="textbox"][contenteditable="true"]\') && document.body.innerText.includes("Qwen3.5")')
                await screenshot('ai-native-desktop')
                await viewport(390, 844, mobile=True)
                await screenshot('ai-native-mobile')
            if image_state == 'running':
                assert change_image('stop') == 200
                try:
                    await send('Page.navigate', {'url': base + '/image/'})
                    await poll('document.querySelector("#unavailable-message")?.textContent.includes("联系管理员")')
                    assert await expression('document.querySelector("#unavailable-start") === null')
                    await screenshot('image-stopped-member-mobile')
                finally:
                    assert change_image('start') == 200
                print('PASS An AI-only member sees the stopped image service message without a start control')
            await send('Page.navigate', {'url': base + '/'})
            await poll('!document.querySelector("#session-actions")?.hidden && document.querySelector("#logout")')
            await expression('document.querySelector("#logout").click()')
            await poll('location.pathname === "/login/"')
            print('PASS AI-only homepage and sign-out work with portal JavaScript blocked in Chrome')
        finally:
            assert request(f'/api/accounts/{name}', 'DELETE', headers={'Origin': base})[0] in (200, 404)

if __name__ == '__main__': asyncio.run(main('--screenshot-translation' in sys.argv[1:]))
