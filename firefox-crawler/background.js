const server = 'https://198.51.100.10';
const login = `${server}/login/`;
const connectionError = '无法提交，请检查是否能打开 AndroidServices 公网登录页。';
let submitting = false;

function waitForLoginPage(tabId) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error('连接服务器超时。')), 12000);

    function finish(error) {
      clearTimeout(timeout);
      browser.tabs.onUpdated.removeListener(onUpdated);
      browser.tabs.onRemoved.removeListener(onRemoved);
      if (error) reject(error);
      else resolve();
    }

    function onUpdated(id, change, tab) {
      if (id === tabId && change.status === 'complete' && tab.url === login) finish();
    }

    function onRemoved(id) {
      if (id === tabId) finish(new Error('服务器标签页已关闭。'));
    }

    browser.tabs.onUpdated.addListener(onUpdated);
    browser.tabs.onRemoved.addListener(onRemoved);
    browser.tabs.update(tabId, { url: login }).catch(finish);
  });
}

async function submitFromServerPage(expectedOrigin, bookUrl) {
  if (location.origin !== expectedOrigin || location.pathname !== '/login/') {
    return { message: '无法打开服务器登录页。' };
  }
  const session = await fetch('/api/session', { signal: AbortSignal.timeout(8000) });
  if (session.status === 401) return { signIn: true };
  if (!session.ok) return { message: `服务器暂时不可用（HTTP ${session.status}）。` };

  try {
    const response = await fetch('/crawler/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: bookUrl }),
      signal: AbortSignal.timeout(12000)
    });
    if (response.status === 401) return { signIn: true };
    if (response.status === 202) return { accepted: true };
    const result = await response.json().catch(() => null);
    return { message: result?.error || `提交失败（HTTP ${response.status}）。` };
  } catch {
    return { message: '提交结果未知，请先到服务器查看任务。' };
  }
}

async function submit(bookUrl) {
  let tabId;
  let keepTab = false;
  try {
    const tab = await browser.tabs.create({ active: false });
    tabId = tab.id;
    await waitForLoginPage(tabId);
    const [execution] = await browser.scripting.executeScript({
      target: { tabId },
      func: submitFromServerPage,
      args: [server, bookUrl]
    });
    const result = execution?.result;
    if (result?.signIn) {
      await browser.tabs.update(tabId, { active: true });
      keepTab = true;
      return { message: '请登录服务器，返回此页后再点「爬取」。' };
    }
    return result || { message: connectionError };
  } catch {
    return { message: connectionError };
  } finally {
    if (!keepTab && tabId !== undefined) await browser.tabs.remove(tabId).catch(() => {});
    submitting = false;
  }
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== 'crawl' || sender.frameId !== 0 || !sender.tab ||
      typeof message.url !== 'string' || !/^https?:\/\/(?:www\.)?alicesw\.com\//i.test(sender.url)) return;
  const bookUrl = crawlerBookUrl(message.url);
  if (!bookUrl) return Promise.resolve({ message: '当前链接不符合爬取规则。' });
  if (submitting) return Promise.resolve({ message: '已有请求正在提交。' });
  submitting = true;
  return submit(bookUrl);
});
