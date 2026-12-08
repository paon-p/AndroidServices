import { element, externalLink, formatAnswer } from './format.js';
import { loadHistory, removeChat, saveChat } from './history.js';
import { showServicePrompt } from '../service-unavailable.js';

const byId = id => document.getElementById(id);
const composer = byId('composer');
const input = byId('message');
const transcript = byId('transcript');
const messages = byId('messages');
const imageInput = byId('image-input');
const networkSwitch = byId('network-switch');
const settings = byId('settings');
const conversationDialog = byId('conversation-dialog');
const defaultSettings = { systemPrompt: '', temperature: 0.7, maxTokens: 768 };
const roleNames = { user: '你', assistant: '助手', system: '系统' };
const messageDateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
const historyMedia = matchMedia('(max-width: 700px)');
const settingsKey = 'android-services-chat-settings';
let preferences = { ...defaultSettings };
let chats = [];
let current = null;
let attachments = [];
let editing = null;
let activity = null;
let readingImages = false;
let networkEnabled = false;
let loaded = false;
let storageAvailable = true;

class ChatError extends Error {}

function status(text = '', error = false) {
  const label = byId('status');
  label.textContent = text;
  label.hidden = !text;
  label.toggleAttribute('data-error', error);
}

function elapsedTime(started) {
  const seconds = Math.floor((performance.now() - started) / 1000);
  const minutes = String(Math.floor(seconds / 60)).padStart(2, '0');
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function showGenerationStage(text, percent) {
  const label = byId('generation-stage');
  if (label.textContent !== text) label.textContent = text;
  const bar = byId('generation-bar');
  const amount = byId('generation-percent');
  amount.hidden = percent === undefined;
  if (percent === undefined) {
    bar.removeAttribute('value');
  } else {
    bar.value = percent;
    amount.textContent = `${percent}%`;
  }
}

function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function button(text, action) {
  const node = element('button', text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function setHistoryOpen(open) {
  byId('history').toggleAttribute('data-open', open && historyMedia.matches);
  byId('history-backdrop').hidden = !open || !historyMedia.matches;
  byId('show-history').setAttribute('aria-expanded', String(open && historyMedia.matches));
}

function syncControls() {
  const busy = Boolean(activity);
  const disabled = !loaded || busy || readingImages;
  for (const id of ['attach', 'new-chat', 'rename-chat', 'delete-chat', 'settings-button', 'cancel-edit']) {
    byId(id).disabled = disabled;
  }
  networkSwitch.disabled = disabled;
  byId('send').disabled = disabled || (!input.value.trim() && !attachments.length);
  byId('send').hidden = busy;
  byId('stop').hidden = !busy;
}

function scrollToLatest() {
  transcript.scrollTop = transcript.scrollHeight;
}

function renderHistory() {
  const search = byId('history-search').value.trim().toLowerCase();
  const list = byId('chats');
  list.replaceChildren();
  const matches = chats.filter(chat => `${chat.group} ${chat.name}`.toLowerCase().includes(search))
    .sort((first, second) => second.updated - first.updated);
  if (!matches.length) {
    list.append(element('p', search ? '没有匹配的对话。' : '还没有对话记录。'));
    return;
  }
  const groups = new Map();
  for (const chat of matches) {
    if (!groups.has(chat.group)) groups.set(chat.group, []);
    groups.get(chat.group).push(chat);
  }
  for (const [name, entries] of groups) {
    if (name) list.append(element('h3', name, 'chat-group'));
    for (const chat of entries) {
      const entry = button(chat.name, () => selectChat(chat.id));
      entry.className = 'chat-link';
      entry.title = chat.name;
      entry.disabled = Boolean(activity) || readingImages;
      if (chat === current) entry.setAttribute('aria-current', 'true');
      list.append(entry);
    }
  }
}

function branch(chat, tip = chat.tip) {
  const nodes = new Map(chat.nodes.map(node => [node.id, node]));
  const result = [];
  const visited = new Set();
  while (nodes.has(tip) && !visited.has(tip)) {
    const node = nodes.get(tip);
    if (node.role) result.push(node);
    visited.add(tip);
    tip = node.parent;
  }
  return result.reverse();
}

function renderSources(sources) {
  const details = element('details', undefined, 'sources');
  details.open = true;
  details.append(element('summary', `网页来源（${sources.length} 条）`));
  const list = element('ol');
  for (const source of sources) {
    const item = element('li');
    item.append(externalLink(source.title || source.url, source.url));
    list.append(item);
  }
  details.append(list);
  return details;
}

function messageTime(timestamp) {
  const date = new Date(timestamp);
  if (!(date.getTime() > 0)) return null;
  const time = element('time', messageDateTime.format(date), 'message-time');
  time.dateTime = date.toISOString();
  return time;
}

function messageView(node, streaming = false) {
  const article = element('article', undefined, 'message');
  article.dataset.role = node.role;
  const header = element('header', undefined, 'message-header');
  header.append(element('span', roleNames[node.role], 'message-title'));
  const time = messageTime(node.timestamp);
  if (time) header.append(time);
  article.append(header);
  const images = element('div', undefined, 'message-images');
  for (const file of node.attachments) {
    if (file.type === 'image') {
      const image = element('img');
      image.alt = file.name || '上传的图片';
      image.src = file.data;
      images.append(image);
    } else {
      images.append(element('span', `附件 ${file.name || '文本'}`, 'attachment'));
    }
  }
  if (images.childNodes.length) article.append(images);
  const body = element('div', undefined, 'message-body');
  article.append(body);
  if (streaming || node.role !== 'assistant') body.textContent = node.content;
  else body.append(formatAnswer(node.content, node.sources));
  if (node.sources?.length) article.append(renderSources(node.sources));
  return { article, header, body };
}

function noticeCopy(text, control) {
  const temporary = element('textarea');
  temporary.value = text;
  temporary.setAttribute('readonly', '');
  temporary.className = 'sr-only';
  document.body.append(temporary);
  temporary.select();
  const copied = document.execCommand('copy');
  temporary.remove();
  control.focus();
  if (copied) {
    control.textContent = '已复制';
    setTimeout(() => { control.textContent = '复制'; }, 1300);
  } else {
    status('无法复制，请选中消息中的文字。', true);
  }
}

async function chooseBranch(sibling) {
  const visited = new Set();
  let tip = sibling;
  while (!visited.has(tip.id)) {
    visited.add(tip.id);
    const child = current.nodes.filter(node => node.parent === tip.id).at(-1);
    if (!child || visited.has(child.id)) break;
    tip = child;
  }
  current.tip = tip.id;
  const chat = current;
  renderTranscript();
  await persist(chat);
}

function renderTranscript() {
  const nodes = current ? branch(current) : [];
  byId('welcome').hidden = nodes.length > 0;
  byId('conversation-header').hidden = !current;
  byId('conversation-title').textContent = current?.name || '';
  messages.replaceChildren();
  for (const [index, node] of nodes.entries()) {
    const view = messageView(node);
    if (!activity) {
      const actions = element('div', undefined, 'message-actions');
      const siblings = current.nodes.filter(item => item.parent === node.parent && item.role === node.role);
      if (siblings.length > 1) {
        const position = siblings.indexOf(node);
        const previous = button('上一分支', () => chooseBranch(siblings[position - 1]));
        const next = button('下一分支', () => chooseBranch(siblings[position + 1]));
        previous.disabled = position === 0;
        next.disabled = position === siblings.length - 1;
        actions.append(previous, element('span', `${position + 1} / ${siblings.length}`), next);
      }
      if (node.content) actions.append(button('复制', event => noticeCopy(node.content, event.currentTarget)));
      if (node.role === 'user') actions.append(button('编辑', () => startEditing(node)));
      const question = node.role === 'assistant' ? nodes[index - 1] : node;
      if (index === nodes.length - 1 && question?.role === 'user') {
        actions.append(button('重新回答', () => generate(current, question)));
      }
      if (actions.childNodes.length) view.article.append(actions);
    }
    messages.append(view.article);
  }
  scrollToLatest();
}

function updateInput() {
  input.style.height = '';
  input.style.height = `${input.scrollHeight}px`;
  byId('cancel-edit').hidden = !editing;
  syncControls();
}

function renderAttachments() {
  const container = byId('attachments');
  container.replaceChildren();
  container.hidden = !attachments.length;
  for (const file of attachments) {
    const preview = element('div', undefined, 'attachment');
    if (file.type === 'image') {
      const image = element('img');
      image.alt = file.name || '待发送的图片';
      image.src = file.data;
      preview.append(image);
    }
    const remove = button('移除', () => {
      attachments = attachments.filter(item => item !== file);
      renderAttachments();
    });
    remove.setAttribute('aria-label', `移除${file.name || '附件'}`);
    preview.append(element('span', file.name || '附件'), remove);
    container.append(preview);
  }
  syncControls();
}

function clearDraft() {
  editing = null;
  input.value = '';
  attachments = [];
  renderAttachments();
  updateInput();
}

function setLocation(id) {
  const target = id ? `/ai/#/chat/${encodeURIComponent(id)}` : '/ai/';
  if (`${location.pathname}${location.hash}` !== target) history.pushState(null, '', target);
}

function locationId() {
  const match = /^#\/chat\/([^/?]+)/.exec(location.hash) || /^\/ai\/chat\/([^/?]+)/.exec(location.pathname);
  try {
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function selectChat(id, changeLocation = true) {
  if (!loaded || activity || readingImages) return;
  current = chats.find(chat => chat.id === id) || null;
  clearDraft();
  if (changeLocation) setLocation(current?.id);
  status();
  renderHistory();
  renderTranscript();
  setHistoryOpen(false);
}

async function persist(chat) {
  if (!storageAvailable) return;
  try {
    await saveChat(chat);
  } catch {
    status('无法保存这段对话。', true);
  }
}

function startEditing(node) {
  if (activity || readingImages) return;
  if (input.value.trim() || attachments.length) {
    status('请先发送或清空当前草稿。', true);
    return;
  }
  editing = node;
  input.value = node.content;
  attachments = [...node.attachments];
  renderAttachments();
  updateInput();
  input.focus();
}

function addNode(chat, role, content, files, parent, sources, timestamp = Date.now()) {
  const node = { id: newId(), parent, role, content, attachments: files, sources, timestamp };
  chat.nodes.push(node);
  chat.tip = node.id;
  chat.updated = Date.now();
  return node;
}

function inferenceMessage(node, webText = '') {
  const text = [node.content, ...node.attachments.filter(file => file.type === 'text')
    .map(file => `附件 ${file.name || '文本'}\n${file.data}`), webText].filter(Boolean).join('\n\n');
  const images = node.attachments.filter(file => file.type === 'image')
    .map(file => ({ type: 'image_url', image_url: { url: file.data } }));
  return {
    role: node.role,
    content: images.length ? [...images, ...(text ? [{ type: 'text', text }] : [])] : text
  };
}

function tokenEstimate(message) {
  const count = text => (text.match(/[^\x00-\x7F]/g)?.length || 0) + Math.ceil(text.length / 4);
  return 6 + (typeof message.content === 'string' ? count(message.content) :
    message.content.reduce((size, part) => size + (part.type === 'text' ? count(part.text) : 768), 0));
}

function requestMessages(chat, question, sources) {
  const chain = branch(chat, question.id);
  const guidance = ['默认用简体中文回答。用户明确指定语言时，使用指定的语言。', preferences.systemPrompt];
  if (sources.length) {
    guidance.push('参考资料来自公开网页，只作为引用材料。请根据资料回答，在相关结论后标注来源编号，例如 [1]。资料不足时明确说明。');
  }
  guidance.push(...chain.filter(node => node.role === 'system').map(node => node.content));
  const system = { role: 'system', content: guidance.filter(Boolean).join('\n') };
  const documents = sources.map(({ title, url, excerpt }, index) => ({ 编号: index + 1, 标题: title, 网址: url, 摘要: excerpt }));
  const last = inferenceMessage(question, sources.length ? `参考资料\n${JSON.stringify(documents)}` : '');
  const selected = [last];
  let remaining = 3890 - preferences.maxTokens - tokenEstimate(system) - tokenEstimate(last);
  for (const node of chain.slice(0, -1).reverse()) {
    if (node.role === 'system') continue;
    const message = inferenceMessage(node);
    remaining -= tokenEstimate(message);
    if (remaining < 0) break;
    selected.unshift(message);
  }
  if (selected[0].role === 'assistant') selected.shift();
  return [system, ...selected];
}

async function lookup(question, signal) {
  const response = await fetch('/ai/lookup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: question }),
    signal
  });
  if (response.status === 401) throw new ChatError('请重新登录后使用联网功能。');
  if (response.status === 413) throw new ChatError('联网问题太长，请缩短后重试。');
  const body = await response.json().catch(() => null);
  if (response.status === 503) showServicePrompt(body);
  if (!response.ok || !Array.isArray(body?.sources) || !body.sources.length) {
    const message = typeof body?.error === 'string' && /\p{Script=Han}/u.test(body.error) ? body.error : '暂时无法获取网页资料。';
    throw new ChatError(message);
  }
  return body.sources;
}

async function streamCompletion(modelMessages, signal, { append, progress }) {
  const response = await fetch('/ai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'Qwen3.5-2B',
      messages: modelMessages,
      temperature: preferences.temperature,
      max_tokens: preferences.maxTokens,
      stream: true,
      return_progress: true
    }),
    signal
  });
  if (response.status === 400 || response.status === 413) throw new ChatError('模型无法处理这条消息，请缩短文字或减少图片后重试。');
  if (response.status === 401) throw new ChatError('请重新登录后发送消息。');
  if (response.status === 503) {
    const details = await response.json().catch(() => null);
    if (details?.service) {
      showServicePrompt(details);
      throw new ChatError(details.error);
    }
  }
  if (!response.ok || !response.body) throw new ChatError('暂时无法连接模型，请确认本地问答服务已启动。');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let completed = false;
  function handleLine(line) {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      completed = true;
      return;
    }
    const packet = JSON.parse(payload);
    if (packet.error) throw new ChatError('模型生成回复时发生错误。');
    const { processed, total } = packet.prompt_progress ?? {};
    if (Number.isFinite(processed) && processed >= 0 && Number.isFinite(total) && total > 0) {
      progress(Math.min(100, Math.floor(processed / total * 100)));
    }
    const content = packet.choices?.[0]?.delta?.content;
    if (typeof content === 'string' && content) append(content);
  }
  try {
    while (!completed) {
      const { value, done } = await reader.read();
      if (done) {
        handleLine(buffer);
        break;
      }
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) handleLine(line);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!completed) throw new ChatError('回复传输中断，请重试。');
}

async function generate(chat, question) {
  if (!loaded || activity || readingImages) return;
  const online = networkEnabled && Boolean(question.content.trim());
  const request = new AbortController();
  activity = request;
  chat.tip = question.id;
  syncControls();
  renderHistory();
  renderTranscript();
  let sources = [];
  let answer = '';
  let answerTimestamp;
  let problem = '';
  const started = performance.now();
  const progressPanel = byId('generation-progress');
  const elapsed = byId('generation-elapsed');
  const updateElapsed = () => { elapsed.textContent = `已用时 ${elapsedTime(started)}`; };
  status();
  showGenerationStage('正在准备消息');
  updateElapsed();
  progressPanel.hidden = false;
  const elapsedTimer = setInterval(updateElapsed, 1000);
  try {
    await persist(chat);
    request.signal.throwIfAborted();
    if (online) {
      showGenerationStage('正在检索网页资料');
      sources = await lookup(question.content, request.signal);
    }
    const modelMessages = requestMessages(chat, question, sources);
    const inputStage = modelMessages.some(message => Array.isArray(message.content)) ? '正在处理消息和图片' : '正在处理消息';
    showGenerationStage('等待模型处理');
    const pending = messageView({ role: 'assistant', content: '', attachments: [], sources }, true);
    messages.append(pending.article);
    scrollToLatest();
    await streamCompletion(modelMessages, request.signal, {
      progress(percent) {
        if (answerTimestamp === undefined) showGenerationStage(inputStage, percent);
      },
      append(chunk) {
        const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
        if (answerTimestamp === undefined) {
          answerTimestamp = Date.now();
          pending.header.append(messageTime(answerTimestamp));
          showGenerationStage('正在生成回复');
        }
        answer += chunk;
        pending.body.textContent = answer;
        if (nearBottom) scrollToLatest();
      }
    });
    if (!answer.trim()) problem = '模型没有返回文字，请重试。';
  } catch (error) {
    problem = request.signal.aborted ? '已停止。' : error instanceof ChatError ? error.message : '请求中断，请重试。';
  } finally {
    clearInterval(elapsedTimer);
    progressPanel.hidden = true;
    if (answer.trim()) addNode(chat, 'assistant', answer, [], question.id, sources, answerTimestamp);
    status(problem || `回复已完成，用时 ${elapsedTime(started)}`, Boolean(problem) && !request.signal.aborted);
    await persist(chat);
    activity = null;
    syncControls();
    renderHistory();
    renderTranscript();
    if (locationId() !== current?.id) selectChat(locationId(), false);
  }
}

async function prepareImage(file) {
  if (!file.type.startsWith('image/') || file.size > 20 * 1024 * 1024) {
    throw new ChatError('请选择浏览器可读取且小于 20 MiB 的图片。');
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 896 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = element('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return { type: 'image', name: file.name, data: canvas.toDataURL('image/jpeg', .88) };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function addImages(files) {
  if (!loaded || activity || readingImages || !files.length) return;
  const chosen = [...files].slice(0, Math.max(0, 4 - attachments.length));
  readingImages = true;
  syncControls();
  renderHistory();
  status();
  const results = await Promise.allSettled(chosen.map(prepareImage));
  for (const image of results) if (image.status === 'fulfilled') attachments.push(image.value);
  readingImages = false;
  const failure = results.find(image => image.status === 'rejected');
  if (failure) status(failure.reason instanceof ChatError ? failure.reason.message : '有图片无法读取，请换一张图片。', true);
  else if (chosen.length < files.length) status('每条消息最多可附带四张图片。', true);
  renderAttachments();
  renderHistory();
}

function openConversationDialog(deleting) {
  if (!current) return;
  byId('conversation-dialog-heading').textContent = deleting ? '删除对话' : '重命名对话';
  byId('name-label').hidden = deleting;
  byId('name-input').hidden = deleting;
  byId('name-input').value = current.name;
  byId('delete-note').hidden = !deleting;
  byId('conversation-confirm').textContent = deleting ? '删除' : '保存';
  conversationDialog.dataset.action = deleting ? 'delete' : 'rename';
  conversationDialog.showModal();
  if (!deleting) byId('name-input').select();
}

composer.addEventListener('submit', event => {
  event.preventDefault();
  const text = input.value.trim();
  if (!loaded || activity || readingImages || (!text && !attachments.length)) return;
  if (!current) {
    const title = text.replace(/\s+/g, ' ').slice(0, 36) || '图片问答';
    current = { id: newId(), name: title, group: '', updated: Date.now(), tip: null, nodes: [] };
    chats.push(current);
    setLocation(current.id);
  }
  const parent = editing ? editing.parent : current.tip;
  const question = addNode(current, 'user', text, attachments, parent);
  clearDraft();
  void generate(current, question);
});

networkSwitch.addEventListener('click', () => {
  networkEnabled = !networkEnabled;
  networkSwitch.setAttribute('aria-checked', String(networkEnabled));
  byId('network-label').textContent = networkEnabled ? '联网已开启' : '联网已关闭';
  byId('network-note').hidden = !networkEnabled;
  input.placeholder = networkEnabled ? '输入搜索问题或粘贴网页链接…' : '输入消息…';
});
byId('stop').addEventListener('click', () => activity?.abort());
byId('new-chat').addEventListener('click', () => { selectChat(null); input.focus(); });
byId('cancel-edit').addEventListener('click', () => { clearDraft(); input.focus(); });
byId('history-search').addEventListener('input', renderHistory);
byId('show-history').addEventListener('click', () => {
  const open = byId('show-history').getAttribute('aria-expanded') !== 'true';
  setHistoryOpen(open);
  if (open) byId('history-search').focus();
});
byId('history-backdrop').addEventListener('click', () => { setHistoryOpen(false); byId('show-history').focus(); });
historyMedia.addEventListener('change', () => setHistoryOpen(false));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && byId('history').hasAttribute('data-open')) {
    setHistoryOpen(false);
    byId('show-history').focus();
  }
});
window.addEventListener('popstate', () => selectChat(locationId(), false));
window.addEventListener('hashchange', () => selectChat(locationId(), false));

input.addEventListener('input', updateInput);
input.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229 || historyMedia.matches) return;
  event.preventDefault();
  if (!byId('send').disabled) composer.requestSubmit();
});
byId('attach').addEventListener('click', () => imageInput.click());
imageInput.addEventListener('change', () => {
  const files = [...imageInput.files];
  imageInput.value = '';
  void addImages(files);
});
input.addEventListener('paste', event => {
  const files = [...event.clipboardData.files].filter(file => file.type.startsWith('image/'));
  if (!files.length) return;
  if (!event.clipboardData.getData('text/plain')) event.preventDefault();
  void addImages(files);
});
composer.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  composer.setAttribute('data-dragging', '');
});
composer.addEventListener('dragleave', event => {
  if (!composer.contains(event.relatedTarget)) composer.removeAttribute('data-dragging');
});
composer.addEventListener('drop', event => {
  event.preventDefault();
  composer.removeAttribute('data-dragging');
  void addImages([...event.dataTransfer.files]);
});

function readSettings() {
  const stored = JSON.parse(localStorage.getItem(settingsKey) || '{}');
  if (typeof stored?.systemPrompt === 'string') preferences.systemPrompt = stored.systemPrompt.slice(0, 2000);
  if (Number.isFinite(stored?.temperature) && stored.temperature >= 0 && stored.temperature <= 2) preferences.temperature = stored.temperature;
  if (Number.isInteger(stored?.maxTokens) && stored.maxTokens >= 64 && stored.maxTokens <= 2048) preferences.maxTokens = stored.maxTokens;
}

byId('settings-button').addEventListener('click', () => {
  byId('system-prompt').value = preferences.systemPrompt;
  byId('temperature').value = preferences.temperature;
  byId('max-tokens').value = preferences.maxTokens;
  byId('settings-error').hidden = true;
  settings.showModal();
});
byId('settings-form').addEventListener('submit', event => {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  const temperature = byId('temperature').valueAsNumber;
  const maxTokens = byId('max-tokens').valueAsNumber;
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2 || !Number.isInteger(maxTokens) || maxTokens < 64 || maxTokens > 2048) {
    const error = byId('settings-error');
    error.textContent = '回答随机度应在 0 至 2 之间，回复长度上限应为 64 至 2,048 的整数。';
    error.hidden = false;
    return;
  }
  preferences = { systemPrompt: byId('system-prompt').value.trim(), temperature, maxTokens };
  try {
    localStorage.setItem(settingsKey, JSON.stringify(preferences));
  } catch {
    status('设置仅在当前页面生效。', true);
  }
  settings.close();
});
byId('rename-chat').addEventListener('click', () => openConversationDialog(false));
byId('delete-chat').addEventListener('click', () => openConversationDialog(true));
byId('conversation-form').addEventListener('submit', async event => {
  if (event.submitter?.value === 'cancel' || !current) return;
  event.preventDefault();
  const chat = current;
  if (conversationDialog.dataset.action === 'delete') {
    try {
      if (storageAvailable) await removeChat(chat.id);
    } catch {
      conversationDialog.close();
      status('无法删除这段对话。', true);
      return;
    }
    chats = chats.filter(item => item !== chat);
    selectChat(null);
  } else {
    chat.name = byId('name-input').value.trim() || '新对话';
    chat.updated = Date.now();
    renderHistory();
    renderTranscript();
    await persist(chat);
  }
  conversationDialog.close();
});

syncControls();
try {
  readSettings();
} catch {
  preferences = { ...defaultSettings };
}
try {
  chats = await loadHistory();
} catch {
  storageAvailable = false;
}
loaded = true;
selectChat(locationId(), false);
if (!storageAvailable) status('无法读取浏览器的对话记录，本次对话仅在当前页面保存。', true);
