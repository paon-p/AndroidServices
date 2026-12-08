import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lookupWeb } from './ai-web.mjs';

const signal = () => new AbortController().signal;

test('searches the current question and returns bounded, deduplicated sources', async () => {
  const result = await lookupWeb({ query: '  Qwen3.5-2B 是什么？  ' }, signal(), async (url, request) => {
    assert.equal(url, 'https://mcp.exa.ai/mcp');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, undefined);
    const { params } = JSON.parse(request.body);
    assert.equal(params.name, 'web_search_exa');
    assert.equal(params.arguments.query, 'Qwen3.5-2B 是什么？');
    assert.equal(params.arguments.numResults, 3);
    const text = [
      `Title: 模型说明\nURL: https://example.com/docs\nPublished: N/A\nHighlights:\n${'文'.repeat(900)}`,
      'Title: 重复来源\nURL: https://example.com/docs#model\nHighlights:\n应跳过',
      'Title: 另一个来源\nURL: https://example.org/docs\nHighlights:\n这是第二条。',
      'Title: 无效来源\nURL: http://127.0.0.1/\nHighlights:\n应跳过'
    ].join('\n\n---\n\n');
    const packet = JSON.stringify({ id: 1, result: { content: [{ type: 'text', text }] } });
    return new Response(`: comment\r\n\r\nevent: message\r\ndata: ${packet}\r\n\r\n`, {
      headers: { 'Content-Type': 'text/event-stream' }
    });
  });
  assert.deepEqual(result.sources.map(({ title, url }) => [title, url]), [
    ['模型说明', 'https://example.com/docs'],
    ['另一个来源', 'https://example.org/docs']
  ]);
  assert.equal(result.sources[0].excerpt.length, 480);
  assert.equal(result.sources[1].excerpt, '这是第二条。');
});

test('reads up to two named public pages and sends only the URLs', async () => {
  const result = await lookupWeb({
    query: '请阅读（https://example.com/path_(page)），也看看 www.example.net/help 和 https://example.org/'
  }, signal(), async (url, request) => {
    const { params } = JSON.parse(request.body);
    assert.equal(params.name, 'web_fetch_exa');
    assert.deepEqual(params.arguments.urls, ['https://example.com/path_(page)', 'https://www.example.net/help']);
    return Response.json({
      id: 1, result: { content: [{ type: 'text', text: '# 页面标题\nURL: https://example.com/path_(page)\n\n示例网页正文。' }] }
    });
  });
  assert.deepEqual(result.sources, [{ title: '页面标题', url: 'https://example.com/path_(page)', excerpt: '示例网页正文。' }]);
});

test('refuses local addresses and credential-bearing URLs before sending a request', async () => {
  for (const query of [
    'http://127.1/', 'http://[::1]/', 'http://0x7f000001/', 'https://router.local/',
    'http://device.internal/', 'https://user@example.com/', 'https://example.com:8080/', ''
  ]) {
    await assert.rejects(lookupWeb({ query }, signal(), () => assert.fail('unexpected external request')), { status: 400 });
  }
});

test('reports empty search results and rate limits in Chinese', async () => {
  await assert.rejects(lookupWeb({ query: '测试' }, signal(), async () =>
    Response.json({ result: { content: [] } })), { status: 404, message: '没有找到可用的搜索结果。' });
  await assert.rejects(lookupWeb({ query: '测试' }, signal(), async () =>
    new Response(null, { status: 429 })), { status: 429, message: '联网服务请求过多，请稍后重试。' });
});
