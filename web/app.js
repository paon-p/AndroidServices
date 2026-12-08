const $ = id => document.getElementById(id);
const gib = bytes => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const refreshButton = $('refresh');

async function refresh() {
  refreshButton.disabled = true;
  try {
    const response = await fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (response.status === 401) return location.replace('/login/');
    if (!response.ok) throw new Error('status failed');
    const s = await response.json();
    const names = { api: 'API', crawler: '爱丽丝书屋爬虫', files: '文件服务', downloads: '下载服务', ssh: '远程管理' };
    const unavailable = Object.entries(s.services).filter(([, up]) => !up).map(([key]) => names[key]);
    $('status').textContent = unavailable.length ? `${unavailable.join('、')}暂时不可用` : '所有服务运行正常';
    $('uptime').textContent = s.uptimeSeconds < 3600 ? `${Math.floor(s.uptimeSeconds / 60)} 分钟` : `${(s.uptimeSeconds / 3600).toFixed(1)} 小时`;
    $('storage').textContent = gib(s.disk.availableBytes);
    $('memory').textContent = gib(s.memory.availableBytes ?? s.memory.freeBytes);
    $('updated').textContent = `更新于 ${new Date(s.timestamp).toLocaleTimeString('zh-CN')}`;
  } catch {
    $('status').textContent = '暂时无法获取状态，请稍后刷新。';
    $('updated').textContent = '上次显示的数据可能已过期';
  } finally { refreshButton.disabled = false; }
}

if (refreshButton) {
  refreshButton.addEventListener('click', refresh);
  refresh();
  setInterval(() => {
    if (!document.hidden && !refreshButton.disabled) refresh();
  }, 30000);
}
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
