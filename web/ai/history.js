const DATABASE = 'AndroidServicesChat';
const LEGACY_DATABASES = ['LlamaUi', 'LlamaCppWebui', 'LlamacppWebui'];
const LEGACY_MIGRATION = 'llama-ui-conversations';
let database;

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

export function isImageData(value) {
  return typeof value === 'string' && /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,/i.test(value);
}

function readLegacyDatabase(name) {
  return new Promise((resolve, reject) => {
    let missing = false;
    const request = indexedDB.open(name);
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction.abort();
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => missing ? resolve(null) : reject(request.error);
  });
}

function legacyNode(record) {
  const attachments = (Array.isArray(record.extra) ? record.extra : []).flatMap(attachment => {
    const name = typeof attachment?.name === 'string' ? attachment.name : '';
    if (isImageData(attachment?.base64Url)) return [{ type: 'image', name, data: attachment.base64Url }];
    if (attachment?.processedAsImages && Array.isArray(attachment.images)) {
      return attachment.images.filter(isImageData).map(data => ({ type: 'image', name, data }));
    }
    if (typeof attachment?.content === 'string') return [{ type: 'text', name, data: attachment.content }];
    return [];
  });
  return {
    id: String(record.id),
    parent: record.parent == null ? null : String(record.parent),
    role: ['system', 'user', 'assistant'].includes(record.role) && record.type !== 'root' ? record.role : '',
    content: typeof record.content === 'string' ? record.content : '',
    timestamp: Number(record.timestamp) || 0,
    attachments
  };
}

async function legacyChats(name) {
  const legacy = await readLegacyDatabase(name);
  if (!legacy) return [];
  try {
    const stores = ['conversations', 'messages'].filter(store => legacy.objectStoreNames.contains(store));
    if (stores.length !== 2) return [];
    const hasGroups = legacy.objectStoreNames.contains('groups');
    const transaction = legacy.transaction(hasGroups ? [...stores, 'groups'] : stores, 'readonly');
    const [conversations, messages, groups] = await Promise.all([
      result(transaction.objectStore('conversations').getAll()),
      result(transaction.objectStore('messages').getAll()),
      hasGroups ? result(transaction.objectStore('groups').getAll()) : []
    ]);
    const groupNames = new Map(groups.map(group => [group.id, group.name]));
    const byConversation = new Map();
    for (const message of messages) {
      if (!byConversation.has(message.convId)) byConversation.set(message.convId, []);
      byConversation.get(message.convId).push(legacyNode(message));
    }
    return conversations.map(record => {
      const nodes = (byConversation.get(record.id) || []).sort((first, second) => first.timestamp - second.timestamp);
      const name = String(record.name ?? '').trim();
      return {
        id: String(record.id),
        name: !name || /^new (chat|conversation)$/i.test(name) ? '新对话' : name,
        group: groupNames.get(record.groupId) || '',
        updated: Number(record.lastModified) || 0,
        tip: record.currNode ? String(record.currNode) : nodes.at(-1)?.id ?? null,
        nodes
      };
    });
  } finally {
    legacy.close();
  }
}

export async function loadHistory() {
  const open = indexedDB.open(DATABASE, 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore('chats', { keyPath: 'id' });
    open.result.createObjectStore('meta');
  };
  database = await result(open);
  const migrated = await result(database.transaction('meta').objectStore('meta').get(LEGACY_MIGRATION));
  if (!migrated) {
    const previous = await Promise.all(LEGACY_DATABASES.map(legacyChats));
    const transaction = database.transaction(['chats', 'meta'], 'readwrite');
    const finished = committed(transaction);
    const store = transaction.objectStore('chats');
    const meta = transaction.objectStore('meta');
    const [keys, alreadyMigrated] = await Promise.all([result(store.getAllKeys()), result(meta.get(LEGACY_MIGRATION))]);
    if (!alreadyMigrated) {
      const existing = new Set(keys);
      for (const chat of previous.flat()) {
        if (existing.has(chat.id)) continue;
        store.add(chat);
        existing.add(chat.id);
      }
      meta.put(true, LEGACY_MIGRATION);
    }
    await finished;
  }
  return result(database.transaction('chats').objectStore('chats').getAll());
}

export async function saveChat(chat) {
  const transaction = database.transaction('chats', 'readwrite');
  const finished = committed(transaction);
  const store = transaction.objectStore('chats');
  const previous = await result(store.get(chat.id));
  const nodes = new Map(previous?.nodes.map(node => [node.id, node]));
  for (const node of chat.nodes) nodes.set(node.id, node);
  store.put({ ...chat, nodes: [...nodes.values()] });
  await finished;
}

export async function removeChat(id) {
  const transaction = database.transaction('chats', 'readwrite');
  const finished = committed(transaction);
  transaction.objectStore('chats').delete(id);
  await finished;
}
