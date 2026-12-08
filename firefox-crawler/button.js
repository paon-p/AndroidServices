const widget = document.createElement('div');
const shadow = widget.attachShadow({ mode: 'closed' });
const style = document.createElement('style');
style.textContent = `
  :host {
    all: initial;
    position: fixed;
    right: max(16px, env(safe-area-inset-right));
    bottom: max(16px, env(safe-area-inset-bottom));
    z-index: 2147483647;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 8px;
    font: 15px system-ui, sans-serif;
  }
  button, [role="status"] {
    border: 0;
    border-radius: 12px;
    box-shadow: 0 2px 10px #0004;
    padding: 12px 16px;
  }
  button {
    min-height: 48px;
    background: #14554a;
    color: white;
    font: inherit;
    cursor: pointer;
  }
  button:disabled { cursor: default; }
  [role="status"] {
    max-width: min(250px, calc(100vw - 64px));
    background: #fff;
    color: #192524;
  }
`;
const status = document.createElement('div');
status.setAttribute('role', 'status');
status.hidden = true;
const button = document.createElement('button');
button.type = 'button';
shadow.append(style, status, button);

let currentUrl;
let pending = false;
let accepted = false;

function refresh() {
  const bookUrl = crawlerBookUrl(location.href);
  if (bookUrl !== currentUrl) {
    currentUrl = bookUrl;
    accepted = false;
    status.hidden = true;
    status.textContent = '';
  }
  if (bookUrl && !widget.isConnected) document.documentElement.append(widget);
  else if (!bookUrl && widget.isConnected) widget.remove();
  button.disabled = pending || accepted;
  const label = pending ? '提交中…' : accepted ? '已加入队列' : '爬取';
  if (button.textContent !== label) button.textContent = label;
}

button.addEventListener('click', async event => {
  if (!event.isTrusted || pending || accepted) return;
  const bookUrl = crawlerBookUrl(location.href);
  if (!bookUrl) return;
  pending = true;
  status.hidden = true;
  refresh();
  try {
    const result = await browser.runtime.sendMessage({ type: 'crawl', url: bookUrl });
    if (crawlerBookUrl(location.href) === bookUrl) {
      accepted = Boolean(result?.accepted);
      if (!accepted) {
        status.hidden = false;
        status.textContent = result?.message || '提交结果未知，请先到服务器查看任务。';
      }
    }
  } catch {
    status.hidden = false;
    status.textContent = '提交结果未知，请先到服务器查看任务。';
  } finally {
    pending = false;
    refresh();
  }
});

refresh();
setInterval(refresh, 500);
