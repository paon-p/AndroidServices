import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createQqAssistant, createQqBookkeepingAssistant } from './qq-assistant.mjs';

test('QQ uses the local model to dispatch validated service inputs and releases the inference slot', async () => {
  const notifications = [];
  const translations = [];
  const jobs = [];
  let acquired = false;
  let current = true;
  let plan;
  let onComplete;
  const signal = new AbortController().signal;
  const availableModel = { id: 'lightning', name: 'SDXL-Lightning', width: 1024, height: 1024 };
  const dependencies = {
    services: {
      async acquire(id) {
        assert.equal(id, 'ai');
        assert.equal(acquired, false);
        acquired = true;
        return () => { acquired = false; };
      }
    },
    listImageModels: async () => ({ models: [availableModel, { id: 'turbo', reference: {} }] }),
    async translate(input, cancellation) {
      assert.equal(acquired, false);
      assert.equal(cancellation, signal);
      translations.push(input);
      return 'おはようございます。';
    },
    async startImageJob(input, options) {
      assert.equal(acquired, false);
      jobs.push(input);
      onComplete = options.onComplete;
      return { id: 7 };
    }
  };
  const answer = createQqAssistant(dependencies, async (url, { body }) => {
    assert.equal(url, 'http://127.0.0.1:8091/ai-native/v1/chat/completions');
    const request = JSON.parse(body);
    assert.equal(request.model, 'Qwen3.5-2B');
    assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
    assert.equal(acquired, true);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(plan) } }] });
  });
  const delivery = { signal, isCurrent: () => current, notify: (...args) => notifications.push(args) };

  plan = { action: 'chat', reply: '你好！' };
  assert.equal(await answer('你好', delivery), '你好！');
  plan = { action: 'translate', target: 'ja', text: '早上好', url: 'ignored' };
  assert.equal(await answer('把「早上好」翻译成日语', delivery), 'おはようございます。');
  assert.deepEqual(translations, [{ target: 'ja', text: '早上好' }]);
  plan = { action: 'image', prompt: '橘猫', width: 512, height: 512, autoTranslate: false, url: 'ignored' };
  assert.match(await answer('画一只橘猫，512×512', delivery), /#7 已提交/);
  assert.deepEqual(jobs, [{ prompt: '橘猫', model: 'lightning', width: 512, height: 512, autoTranslate: false }]);
  const png = Buffer.from([137, 80, 78, 71]);
  onComplete({ id: 7, state: 'succeeded', elapsedMs: 17000 }, png);
  assert.deepEqual(notifications, [['生图任务 #7 已完成，用时 17 秒。', png]]);

  plan = { action: 'image', model: 'turbo', prompt: '橘猫' };
  assert.match(await answer('用图生图模型画一只橘猫', delivery), /请选择已安装的文生图模型/);
  plan = { action: 'unknown', text: 'ignored' };
  assert.match(await answer('任何未知操作', delivery), /未能识别/);
  current = false;
  plan = { action: 'translate', target: 'ja', text: '早上好' };
  assert.equal(await answer('绑定已撤销的请求', delivery), undefined);
  assert.equal(translations.length, 1);
  assert.equal(jobs.length, 1);
  assert.equal(acquired, false);
});

test('a QQ image command joins the queue without contacting the chat model', async () => {
  const answer = createQqAssistant({
    listImageModels: async () => ({ models: [{ id: 'comic' }] }),
    async startImageJob({ prompt, model }) {
      assert.equal(prompt, '窗边的橘猫');
      assert.equal(model, 'comic');
      return { id: 12, state: 'queued', queuePosition: 2 };
    }
  }, () => assert.fail('Unexpected chat request'));
  const delivery = { signal: new AbortController().signal, isCurrent: () => true };
  assert.match(await answer('生图：窗边的橘猫', delivery), /#12 已排队，当前第 2 位/);
});

test('both QQ assistants list the connected services with instructions for the correct robot', async () => {
  const general = createQqAssistant({});
  const bookkeeping = createQqBookkeepingAssistant({});
  const delivery = { signal: new AbortController().signal, isCurrent: () => true };
  assert.equal(await general('', { ...delivery, attachments: [{ content_type: 'image/png' }] }), 'QQ 截图翻译尚未配置。');
  const generalHelp = await general('帮助', delivery);
  assert.match(generalHelp, /^【通用 QQ 助手】/);
  const bookkeepingHelp = await bookkeeping('/HELP', delivery);
  assert.match(bookkeepingHelp, /^【记账专用 QQ 机器人】/);
  for (const help of [generalHelp, bookkeepingHelp]) {
    assert.ok(Buffer.byteLength(help) < 2000);
    for (const command of [
      '问答', '翻译', '截图翻译', '生图', '彩票更新', '彩票分析', '彩票预测', '完成通知',
      '小票', '查询草稿', '修改草稿', '确认记账', '删除草稿', '自动报表', '绑定', '通知测试'
    ]) {
      assert.ok(help.includes(command), command);
    }
  }
});

test('QQ screenshot translation downloads allowed attachments and uses OCR and translation without chat', async () => {
  const image = Buffer.from('89504e470d0a1a0a', 'hex');
  const attachment = { content_type: 'image/png', url: 'multimedia.nt.qq.com.cn/download' };
  const signal = new AbortController().signal;
  const binding = { appId: 'general', openid: 'owner', boundAt: 1 };
  const context = { signal, binding, isCurrent: () => true };
  const imageMessage = { ...context, attachments: [attachment] };
  const calls = [];
  let recognized = 'Good morning!';
  const answer = createQqAssistant({
    async transcribe(data, cancellation) {
      assert.deepEqual(data, image);
      assert.equal(cancellation, signal);
      return recognized;
    },
    async translate(input, cancellation) {
      assert.equal(cancellation, signal);
      calls.push(input);
      return input.text === recognized ? input.target : '译'.repeat(700);
    }
  }, async (url, options) => {
    assert.equal(url.href, 'https://multimedia.nt.qq.com.cn/download');
    assert.equal(options.redirect, 'error');
    return new Response(image);
  });

  assert.equal(await answer('', imageMessage), 'zh');
  assert.match(await answer('截图翻译成日语', context), /下一张截图将译成日语/);
  assert.match(await answer('', { ...context, attachments: [{ ...attachment, size: 6 * 1024 ** 2 }] }), /超过 5 MiB/);
  assert.equal(await answer('', { ...imageMessage, binding: { ...binding, boundAt: 2 } }), 'zh');
  assert.equal(await answer('', imageMessage), 'ja');
  assert.equal(await answer('', imageMessage), 'zh');
  assert.equal(await answer('截图翻译：en', imageMessage), 'en');
  assert.equal(await answer('翻译成繁体中文。', imageMessage), 'zh-Hant');
  assert.match(await answer('截图翻译成火星语', imageMessage), /不支持该目标语言/);
  assert.match(await answer('', { ...context, attachments: [attachment, attachment] }), /只发一张/);
  assert.match(await answer('', { ...context, attachments: [{ ...attachment, url: 'https://example.org/image' }] }), /无法读取/);

  calls.length = 0;
  recognized = 'A'.repeat(950) + '\n' + 'B'.repeat(100);
  const parts = await answer('', imageMessage);
  assert.deepEqual(calls.map(call => call.text), ['A'.repeat(950), 'B'.repeat(100)]);
  assert.ok(Array.isArray(parts) && parts.length === 3);
  assert.ok(parts.every((part, index) => part.startsWith(`截图译文 ${index + 1}/3\n`) && Buffer.byteLength(part) < 2000));
  assert.equal(parts.map(part => part.slice(part.indexOf('\n') + 1)).join(''), '译'.repeat(700) + '\n' + '译'.repeat(700));
});

test('QQ lottery commands bypass the chat model and appear in help', async () => {
  const signal = new AbortController().signal;
  const answer = createQqAssistant({
    lottery(command, cancellation) {
      assert.deepEqual(command.slice(1), ['预测', '双色球']);
      assert.equal(cancellation, signal);
      return '双色球下一期候选';
    }
  }, () => assert.fail('Unexpected chat request'));
  const delivery = { signal, isCurrent: () => true };
  assert.match(await answer('帮助', delivery), /彩票更新/);
  assert.equal(await answer('彩票预测 双色球', delivery), '双色球下一期候选');
});
