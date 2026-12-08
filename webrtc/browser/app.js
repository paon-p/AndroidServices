const maxFileSize = 512 * 1024 * 1024;
const chunkSize = 32 * 1024;
const bufferLimit = 1024 * 1024;
const responseTimeout = 15_000;
const connectionTimeout = 30_000;
const idleTimeout = 45_000;
const routeLabels = { unknown: '链路待确认', direct: 'P2P 直连', relay: 'TURN 中转' };

const form = document.querySelector('#transfer-form');
const tokenInput = document.querySelector('#access-token');
const fileInput = document.querySelector('#file');
const sendButton = document.querySelector('#send');
const cancelButton = document.querySelector('#cancel');
const statusText = document.querySelector('#status');
const progress = document.querySelector('#progress');
const routeText = document.querySelector('#connection');
const detail = document.querySelector('#detail');

let activeController = null;

function setStatus(message, error = false) {
  statusText.textContent = message;
  statusText.dataset.error = String(error);
}

function setRoute(route) {
  routeText.dataset.route = route;
  routeText.textContent = routeLabels[route];
}

function setBusy(busy) {
  tokenInput.disabled = busy;
  fileInput.disabled = busy;
  sendButton.disabled = busy;
  cancelButton.disabled = !busy;
}

function setProgress(sent, total) {
  const percent = total === 0 ? 0 : Math.floor(sent * 100 / total);
  progress.value = Math.min(99, percent);
  const amounts = [sent, total].map(bytes => (bytes / 1024 / 1024).toFixed(2));
  detail.textContent = `${amounts[0]} / ${amounts[1]} MiB`;
}

function delay(milliseconds, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitUntil(read, timeout, message, signal) {
  const deadline = performance.now() + timeout;
  while (true) {
    signal.throwIfAborted();
    const result = read();
    if (result) return result;
    if (performance.now() >= deadline) throw new Error(message);
    await delay(40, signal);
  }
}

async function signalRequest(path, token, signal, { data, timeout } = {}) {
  let response;
  const headers = { Authorization: `Bearer ${token}` };
  if (data) headers['Content-Type'] = 'application/json';

  try {
    response = await fetch(new URL(`.${path}`, import.meta.url).pathname, {
      method: data ? 'POST' : 'GET',
      body: data ? JSON.stringify(data) : undefined,
      cache: 'no-store',
      credentials: 'omit',
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout ?? responseTimeout)]),
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error('访问令牌无效。');
    }
    if (response.status === 429) throw new Error('连接请求太多，请稍后重试。');
    if (response.status === 503 || response.status === 504) {
      throw new Error('Android 接收端暂未应答，请稍后重试。');
    }
    if (!response.ok) throw new Error('信令请求失败，请稍后重试。');
    return await response.json();
  } catch (error) {
    signal.throwIfAborted();
    if (error.name === 'TimeoutError') throw new Error('等待信令服务器超时，请稍后重试。');
    if (error instanceof TypeError || error instanceof SyntaxError) {
      throw new Error('信令服务器暂不可用，请稍后重试。');
    }
    throw error;
  }
}

async function selectedRoute(peer) {
  const reports = await peer.getStats();
  const transport = Array.from(reports.values()).find(report =>
    report.type === 'transport' && report.selectedCandidatePairId,
  );
  const pair = reports.get(transport?.selectedCandidatePairId) ??
    Array.from(reports.values()).find(report =>
      report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded',
    );
  if (!pair) return 'unknown';
  const localType = reports.get(pair.localCandidateId)?.candidateType;
  const remoteType = reports.get(pair.remoteCandidateId)?.candidateType;
  if (localType === 'relay' || remoteType === 'relay') return 'relay';
  return localType && remoteType ? 'direct' : 'unknown';
}

function watchChannel(peer, channel) {
  let ready = false;
  let complete;
  let failure;

  channel.addEventListener('message', event => {
    if (typeof event.data !== 'string' || event.data.length > 4_096) {
      failure = new Error('Android 返回了无法识别的传输状态。');
      return;
    }
    let response;
    try {
      response = JSON.parse(event.data);
    } catch {
      failure = new Error('Android 返回了无法识别的传输状态。');
      return;
    }
    if (response?.type === 'ready') ready = true;
    else if (response?.type === 'complete') complete = response;
    else if (response?.type === 'error') {
      failure = new Error(response.message || 'Android 未能保存文件。');
    }
  });
  channel.addEventListener('error', () => {
    failure ??= new Error('文件传输通道发生错误。');
  });

  function check() {
    if (failure) throw failure;
    if (complete) return;
    if (channel.readyState === 'closing' || channel.readyState === 'closed' ||
        ['closed', 'failed'].includes(peer.connectionState)) {
      throw new Error('直传连接已断开，请重新发送。');
    }
  }

  return {
    check,
    opened() {
      check();
      return channel.readyState === 'open';
    },
    ready() {
      check();
      return ready;
    },
    completed() {
      check();
      return complete;
    },
  };
}

async function upload(file, token, signal) {
  const config = await signalRequest('/api/config', token, signal);
  signal.throwIfAborted();
  const peer = new RTCPeerConnection({ iceServers: config.iceServers });
  let routeRefresh;
  let routeActive = true;

  try {
    const channel = peer.createDataChannel('file', { ordered: true });
    const received = watchChannel(peer, channel);
    await peer.setLocalDescription(await peer.createOffer());
    try {
      await waitUntil(() => peer.iceGatheringState === 'complete', 12_000, '网络地址收集超时。', signal);
    } catch {
      signal.throwIfAborted();
      if (!peer.localDescription?.sdp.includes('\na=candidate:')) {
        throw new Error('未能收集直传地址，请切换网络后重试。');
      }
    }

    setStatus('正在建立 WebRTC 连接');
    const answer = await signalRequest('/api/offer', token, signal, {
      data: peer.localDescription.toJSON(),
      timeout: 40_000,
    });
    signal.throwIfAborted();
    if (answer.type !== 'answer' || typeof answer.sdp !== 'string') {
      throw new Error('Android 未返回有效的直传应答。');
    }
    await peer.setRemoteDescription(answer);
    await waitUntil(received.opened, connectionTimeout, '未能建立 WebRTC 连接，请切换网络后重试。', signal);

    async function refreshRoute() {
      try {
        const route = await selectedRoute(peer);
        if (routeActive) setRoute(route);
      } catch {
        // Some browsers do not expose selected ICE candidates.
      }
    }
    await refreshRoute();
    routeRefresh = setInterval(refreshRoute, 1_000);

    signal.throwIfAborted();
    channel.send(JSON.stringify({ type: 'file', name: file.name, size: file.size }));
    await waitUntil(received.ready, responseTimeout, 'Android 未确认可以接收文件。', signal);

    setStatus('正在发送文件');
    let sent = 0;
    let nextProgressUpdate = 0;
    setProgress(0, file.size);
    while (sent < file.size) {
      signal.throwIfAborted();
      received.check();
      if (channel.bufferedAmount > bufferLimit || peer.connectionState === 'disconnected') {
        await waitUntil(() => {
          received.check();
          setProgress(Math.max(0, sent - channel.bufferedAmount), file.size);
          return channel.bufferedAmount <= bufferLimit && peer.connectionState !== 'disconnected';
        }, idleTimeout, '连接长时间无传输进展，请重新发送。', signal);
      }
      const bytes = await file.slice(sent, sent + chunkSize).arrayBuffer();
      signal.throwIfAborted();
      received.check();
      channel.send(bytes);
      sent += bytes.byteLength;
      if (performance.now() >= nextProgressUpdate) {
        setProgress(Math.max(0, sent - channel.bufferedAmount), file.size);
        nextProgressUpdate = performance.now() + 100;
      }
    }

    channel.send(JSON.stringify({ type: 'end' }));
    setStatus('等待 Android 确认保存');
    const confirmation = await waitUntil(() => {
      setProgress(Math.max(0, sent - channel.bufferedAmount), file.size);
      return received.completed();
    }, idleTimeout, '未收到保存确认，请检查 Android 收件箱后再重试。', signal);
    if (confirmation.size !== file.size || confirmation.name !== file.name) {
      throw new Error('Android 返回的文件信息与选择的文件不一致。');
    }
    await refreshRoute();
    return confirmation.name;
  } finally {
    routeActive = false;
    clearInterval(routeRefresh);
    peer.close();
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (activeController) return;

  const file = fileInput.files[0];
  const token = tokenInput.value.trim();
  if (!file || !token) {
    setStatus('请输入访问令牌并选择文件。', true);
    return;
  }
  if (file.size > maxFileSize) {
    setStatus('文件超过 512 MiB，请选择较小的文件。', true);
    return;
  }
  if (!window.isSecureContext || typeof RTCPeerConnection === 'undefined') {
    setStatus('请使用支持 WebRTC 的浏览器，并通过 HTTPS 打开此页面。', true);
    return;
  }

  const controller = new AbortController();
  activeController = controller;
  setBusy(true);
  setRoute('unknown');
  progress.value = 0;
  setStatus('正在收集直传地址');
  detail.textContent = '文件将在连接建立后发送。';

  try {
    const name = await upload(file, token, controller.signal);
    progress.value = 100;
    setStatus('已保存到 Android');
    detail.textContent = name;
    fileInput.value = '';
  } catch (error) {
    setStatus(controller.signal.aborted ? '传输已取消' : error.message, !controller.signal.aborted);
    detail.textContent = '本次传输未收到保存确认。';
  } finally {
    activeController = null;
    setBusy(false);
  }
});

cancelButton.addEventListener('click', () => activeController?.abort());
window.addEventListener('pagehide', () => activeController?.abort());
