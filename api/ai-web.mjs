import { isIP } from 'node:net';

const EXA = 'https://mcp.exa.ai/mcp';
const MAX_RESPONSE_BYTES = 256 * 1024;
const RESULT_LIMIT = 3;
const WEB_LINK = /(?:https?:\/\/|(?<![\w@])www\.)[^\s<>"`，。！；、？）】》」』]+/gi;

export class AiWebError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function publicUrl(value) {
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, '');
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port ||
        isIP(hostname.replace(/^\[|\]$/g, '')) || !hostname.includes('.') ||
        /\.(?:localhost|local|internal|lan|home|test|invalid|example|onion|arpa)$/i.test(hostname)) return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function lookupRequest(input) {
  const query = typeof input?.query === 'string' ? input.query.trim() : '';
  if (!query || query.length > 4096) {
    throw new AiWebError(400, '请输入 1 至 4,096 字以内的联网问题。');
  }
  const links = [...query.matchAll(WEB_LINK)].map(([match]) => {
    let link = match.replace(/[.,;:!?]+$/, '');
    while (link.endsWith(')') && link.split(')').length > link.split('(').length) link = link.slice(0, -1);
    const url = publicUrl(/^www\./i.test(link) ? `https://${link}` : link);
    if (!url) throw new AiWebError(400, '仅支持公开网站的 HTTP 或 HTTPS 链接。');
    return url;
  });
  if (links.length) {
    return {
      name: 'web_fetch_exa',
      arguments: { urls: [...new Set(links)].slice(0, 2), maxCharacters: 1800 }
    };
  }
  return {
    name: 'web_search_exa',
    arguments: {
      query: query.slice(0, 500),
      objective: 'Find relevant public sources with concise excerpts that answer the question.',
      numResults: RESULT_LIMIT
    }
  };
}

async function responseText(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw new AiWebError(502, '联网服务返回的内容过大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

async function toolResult(response) {
  const text = await responseText(response);
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return JSON.parse(text).result;
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') continue;
    const message = JSON.parse(data);
    if (message.id === 1) return message.result;
  }
  return null;
}

function collectSources(content, limit) {
  const sources = new Map();
  for (const block of content) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    const entries = [...block.text.matchAll(/^(?:Title: |# )([^\r\n]+)\r?\nURL: (\S+)[ \t]*$/gm)];
    for (const [index, entry] of entries.entries()) {
      const url = publicUrl(entry[2]);
      if (!url || sources.has(url)) continue;
      const section = block.text.slice(entry.index + entry[0].length, entries[index + 1]?.index);
      const highlights = /^(?:Highlights|Text):[ \t]*/m.exec(section);
      const excerpt = (highlights ? section.slice(highlights.index + highlights[0].length) : section)
        .replace(/(?:\r?\n)?\s*---\s*$/, '').replace(/\s+/g, ' ').trim().slice(0, limit);
      if (!excerpt) continue;
      sources.set(url, { title: entry[1].trim().slice(0, 160), url, excerpt });
      if (sources.size === RESULT_LIMIT) return [...sources.values()];
    }
  }
  return [...sources.values()];
}

export async function lookupWeb(input, signal, send = fetch) {
  const params = lookupRequest(input);
  const timeout = AbortSignal.timeout(16000);
  try {
    const response = await send(EXA, {
      method: 'POST',
      redirect: 'error',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
      signal: AbortSignal.any([signal, timeout])
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw new AiWebError(429, '联网服务请求过多，请稍后重试。');
      throw new AiWebError(502, '联网服务暂时无法访问。');
    }
    const result = await toolResult(response);
    if (result?.isError || !Array.isArray(result?.content)) {
      throw new AiWebError(502, '联网服务暂时无法返回结果。');
    }
    const reading = params.name === 'web_fetch_exa';
    const sources = collectSources(result.content, reading ? 850 : 480);
    if (!sources.length) throw new AiWebError(404, reading ? '未能读取链接中的公开内容。' : '没有找到可用的搜索结果。');
    return { sources };
  } catch (error) {
    if (error instanceof AiWebError || signal.aborted) throw error;
    if (timeout.aborted) throw new AiWebError(504, '联网请求超时，请稍后重试。');
    throw new AiWebError(502, '联网服务暂时无法访问。');
  }
}
