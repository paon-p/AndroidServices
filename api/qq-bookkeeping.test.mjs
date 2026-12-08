import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { BookkeepingError } from './bookkeeping.mjs';
import { createQqBookkeepingAssistant } from './qq-assistant.mjs';
import { createQqBookkeeping } from './qq-bookkeeping.mjs';

test('QQ receipts require the current owner to confirm and reconcile uncertain writes without repeating them', async context => {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  const config = { token: 'test-key', accountId: '101', incomeCategoryId: '202', expenseCategoryId: '303' };
  const attachment = { content_type: 'image/png', url: 'multimedia.nt.qq.com.cn/download' };
  const receipt = Buffer.from('89504e470d0a1a0a', 'hex');
  const editText = '把金额改成四十二块五，分类改成餐饮，备注写午餐';
  let receiptText = '消费小票\n实付 38.50 元\n2026-11-24 18:45:27\n示例商店\n商品 咖啡 ×2';
  let modelOutput = {
    title: '消费小票', kind: 'expense', amount: '38.50', currency: 'CNY', date: '2026-11-24', time: '18:45:27',
    merchant: '示例商店', purchase: '咖啡 ×2', category: '餐饮食品'
  };
  let result;
  let uploadInterrupted = false;
  let connectionRefused = false;
  let addInterrupted = false;
  let simulateTimeout = false;
  let acquired = false;
  let ocrFailure = false;
  let expectCompletedOrderInstruction = false;
  let expectVerifiedPayment = false;
  let images = 0;
  let transcriptions = 0;
  let recognitions = 0;
  let uploadAttempts = 0;
  let addAttempts = 0;
  let writes = 0;
  const uploadedPictures = new Map();
  const request = async (target, options) => {
    const url = new URL(target);
    const respond = result => Response.json({ success: true, result });
    if (url.hostname === 'multimedia.nt.qq.com.cn') {
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers, undefined);
      images++;
      return new Response(receipt);
    }
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    assert.equal(options.headers['X-Timezone-Offset'], '480');
    if (url.pathname.endsWith('/accounts/list.json')) {
      return respond([{ id: '101', currency: 'CNY', name: 'QQ 记账' }]);
    }
    if (url.pathname.endsWith('/transaction/categories/list.json')) {
      return respond({
        1: [{ name: 'QQ 记账', subCategories: [
          { id: '202', name: 'QQ 收入' }, { id: '203', name: '工资奖金' }, { id: '204', name: '其他收入' }
        ] }],
        2: [{ name: 'QQ 记账', subCategories: [
          { id: '303', name: 'QQ 支出' }, { id: '304', name: '餐饮食品' },
          { id: '305', name: '隐藏分类', hidden: true }, { id: '306', name: '其他支出' }
        ] }]
      });
    }
    if (url.pathname.endsWith('/transactions/list.json')) return respond({ items: result ? [result] : [] });
    if (url.pathname.endsWith('/transaction/pictures/upload.json')) {
      uploadAttempts++;
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['Content-Type'], undefined);
      const file = options.body.get('picture');
      assert.equal(file.type, 'image/png');
      assert.equal(file.name, 'receipt.png');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), receipt);
      const session = options.body.get('clientSessionId');
      if (!uploadedPictures.has(session)) uploadedPictures.set(session, { pictureId: '504' });
      if (uploadInterrupted) throw new TypeError('network disconnected after upload');
      return respond(uploadedPictures.get(session));
    }
    assert.equal(url.pathname, '/api/v1/transactions/add.json');
    addAttempts++;
    if (connectionRefused) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    if (addInterrupted) throw new TypeError('network disconnected before write');
    writes++;
    const payload = JSON.parse(options.body);
    assert.equal(payload.sourceAmount, 4250);
    assert.equal(payload.type, 3);
    assert.equal(payload.sourceAccountId, '101');
    assert.equal(payload.categoryId, '304');
    assert.equal(payload.time, Date.parse('2026-11-24T18:45:27+08:00') / 1000);
    assert.deepEqual(payload.pictureIds, ['504']);
    assert.equal(payload.comment, `午餐\n示例商店\nQQ-${payload.clientSessionId}`);
    result = { id: '405', comment: payload.comment };
    if (simulateTimeout) throw new TypeError('network disconnected after write');
    return respond(result);
  };
  const transcribe = async (image, signal) => {
    assert.deepEqual(image, receipt);
    assert.equal(signal.aborted, false);
    assert.equal(acquired, false);
    transcriptions++;
    if (ocrFailure) throw new BookkeepingError('图片里没有读到文字。');
    return receiptText;
  };
  const makeBookkeeping = () => createQqBookkeeping(db, config, transcribe, request);
  const makeAssistant = (bookkeeping = makeBookkeeping()) => createQqBookkeepingAssistant({
    bookkeeping,
    services: {
      async acquire(id) {
        assert.equal(id, 'ai');
        acquired = true;
        return () => { acquired = false; };
      }
    }
  }, async (url, { body }) => {
    assert.equal(url, 'http://127.0.0.1:8091/ai-native/v1/chat/completions');
    assert.equal(acquired, true);
    const payload = JSON.parse(body);
    if (payload.messages[1].content === editText) {
      const fields = payload.response_format.schema.properties;
      for (const key of ['kind', 'date', 'time', 'merchant']) assert.deepEqual(fields[key], { const: null });
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        action: 'edit', amount: '42.50', currency: 'CNY', kind: null, date: null, time: null,
        category: '餐饮', merchant: null, purchase: '午餐'
      }) } }] });
    }
    assert.deepEqual(payload.messages[1], { role: 'user', content: receiptText });
    assert.equal(payload.messages[0].content.includes('amount 取实付款'), expectCompletedOrderInstruction);
    assert.match(payload.messages[0].content, /支出分类 \["餐饮食品","其他支出"\]/);
    const schema = payload.response_format.schema;
    if (expectVerifiedPayment) {
      assert.deepEqual(Object.keys(schema.properties), ['merchant', 'purchase', 'category']);
      assert.deepEqual(schema.properties.category.enum, ['餐饮食品', '其他支出']);
      assert.doesNotMatch(payload.messages[0].content, /收入分类|unsupported/);
    } else {
      const [income, expense, unsupported] = schema.oneOf.map(option => option.properties);
      assert.deepEqual(income.kind, { const: 'income' });
      assert.deepEqual(income.category.enum, ['工资奖金', '其他收入']);
      assert.deepEqual(expense.kind, { const: 'expense' });
      assert.deepEqual(expense.category.enum, ['餐饮食品', '其他支出']);
      assert.deepEqual(unsupported.kind, { const: 'unsupported' });
      assert.deepEqual(unsupported.category.enum, [null]);
    }
    assert.doesNotMatch(payload.messages[0].content, /隐藏分类|QQ 支出|QQ 收入/);
    recognitions++;
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(modelOutput) } }] });
  });
  const delivery = {
    signal: new AbortController().signal, isCurrent: () => true,
    binding: { appId: 'app', openid: 'owner', boundAt: 100 }
  };
  let answer = makeAssistant();
  assert.match(await answer('', {
    ...delivery, attachments: [{ ...attachment, url: 'https://not-qq.example/receipt.png' }]
  }), /无法读取/);
  assert.equal(images, 0);
  assert.equal(transcriptions, 0);
  const imageMessage = { ...delivery, attachments: [attachment] };
  ocrFailure = true;
  assert.match(await answer('', imageMessage), /没有读到文字/);
  assert.equal(recognitions, 0);
  assert.equal(writes, 0);
  ocrFailure = false;
  const draft = await answer('', imageMessage);
  const code = /记账草稿 ([a-f0-9]{10})/.exec(draft)[1];
  assert.match(draft, /支出 ¥38\.50/);
  assert.match(draft, /日期 2026-11-24 18:45:27/);
  assert.match(draft, /分类 餐饮食品/);
  assert.match(draft, /备注 咖啡 ×2/);
  assert.match(draft, /附件 确认后随账单保存这张图片/);
  assert.equal(writes, 0);
  assert.equal(uploadAttempts, 0);
  assert.equal(acquired, false);
  assert.equal(await answer('', imageMessage), draft);
  assert.equal(transcriptions, 2);
  assert.equal(recognitions, 1);
  const edited = await answer(editText, delivery);
  assert.match(edited, new RegExp(`记账草稿 ${code}`));
  assert.match(edited, /支出 ¥42\.50/);
  assert.match(edited, /日期 2026-11-24 18:45:27/);
  assert.match(edited, /分类 餐饮食品/);
  assert.match(edited, /备注 午餐/);
  assert.match(edited, /附件 确认后随账单保存这张图片/);
  assert.equal(await answer('', imageMessage), edited);
  assert.equal(transcriptions, 2);
  assert.equal(writes, 0);
  assert.equal(uploadAttempts, 0);
  const anotherBinding = { ...delivery.binding, boundAt: 101 };
  for (const binding of [anotherBinding, { ...delivery.binding, appId: 'other-app' }]) {
    assert.match(await answer(`确认记账 ${code}`, { ...delivery, binding }), /找不到/);
  }
  assert.equal(writes, 0);
  assert.equal(uploadAttempts, 0);
  const imageSize = db.prepare('SELECT length(image) AS size FROM qq_bookkeeping_drafts WHERE code = ?');
  assert.equal(imageSize.get(code).size, receipt.length);
  uploadInterrupted = true;
  assert.match(await answer(`确认记账 ${code}`, delivery), /暂时无法连接/);
  assert.equal(writes, 0);
  assert.equal(imageSize.get(code).size, receipt.length);
  uploadInterrupted = false;
  answer = makeAssistant();
  connectionRefused = true;
  assert.match(await answer(`确认记账 ${code}`, delivery), /暂时无法连接/);
  connectionRefused = false;
  assert.equal(imageSize.get(code).size, null);
  addInterrupted = true;
  assert.match(await answer(`确认记账 ${code}`, delivery), /正在核对/);
  addInterrupted = false;
  assert.match(await answer('', imageMessage), /正在核对/);
  assert.match(await answer(`取消记账 ${code}`, delivery), /正在核对/);
  assert.equal(addAttempts, 2);
  simulateTimeout = true;
  answer = makeAssistant();
  const [confirmed, concurrent] = await Promise.all([
    answer(`确认记账 ${code}`, delivery), answer(`确认记账 ${code}`, delivery)
  ]);
  assert.match(confirmed, /已入账.*405.*查看小票图片/);
  assert.match(concurrent, /正在核对/);
  assert.match(await answer(`确认记账 ${code}`, delivery), /已入账.*405/);
  assert.match(await answer('', imageMessage), /已入账.*405/);
  assert.equal(writes, 1);
  assert.equal(uploadAttempts, 2);
  assert.equal(uploadedPictures.size, 1);

  modelOutput = { ...modelOutput, title: '转账待支付' };
  assert.match(await answer('', { ...imageMessage, binding: anotherBinding }), /未能看清/);
  modelOutput = { ...modelOutput, title: '收款成功', amount: '−0.01' };
  assert.match(await answer('', { ...imageMessage, binding: anotherBinding }), /符号与交易方向不一致/);
  modelOutput = { ...modelOutput, amount: '＋38.50' };
  const income = await answer('', { ...imageMessage, binding: anotherBinding });
  assert.match(income, /收入 ¥38\.50/);
  assert.match(income, /分类 其他收入/);
  const incomeCode = /记账草稿 ([a-f0-9]{10})/.exec(income)[1];
  assert.match(await answer(`取消记账 ${incomeCode}`, { ...delivery, binding: anotherBinding }), /已取消/);
  assert.equal(imageSize.get(incomeCode), undefined);
  assert.match(await answer(`确认记账 ${incomeCode}`, { ...delivery, binding: anotherBinding }), /找不到/);

  modelOutput = { ...modelOutput, title: '支付成功', kind: 'income', amount: '-0.01', date: '2026-11-25', time: null };
  const payment = await answer('', { ...imageMessage, binding: anotherBinding });
  assert.match(payment, /支出 ¥0\.01/);
  assert.match(payment, /日期 2026-11-25\n/);
  const expiredCode = /记账草稿 ([a-f0-9]{10})/.exec(payment)[1];
  db.prepare('UPDATE qq_bookkeeping_drafts SET expires_at = 0 WHERE code = ?').run(expiredCode);
  makeBookkeeping().pruneExpired();
  assert.equal(imageSize.get(expiredCode), undefined);
  modelOutput = { ...modelOutput, date: null, time: '08:15' };
  const timeOnly = await answer('', {
    ...imageMessage, binding: anotherBinding, timestamp: '2026-11-24T20:00:00Z'
  });
  assert.match(timeOnly, /日期 2026-11-25 08:15（按发图日期）/);
  modelOutput = { ...modelOutput, kind: 'expense', merchant: '付款方', purchase: '支付成功' };
  const amountOnly = await answer('', { ...imageMessage, binding: { ...anotherBinding, boundAt: 102 } });
  assert.match(amountOnly, /分类 其他支出/);
  assert.equal(writes, 1);

  const completedOrder = { ...imageMessage, binding: { ...anotherBinding, boundAt: 103 } };
  const completedOrderText = '订单详情\n订单已完成\n实付款 38.50 元';
  const recognitionsBeforeRefund = recognitions;
  receiptText = `${completedOrderText}\n退款状态：退款成功`;
  assert.match(await answer('', completedOrder), /账单显示已退款/);
  assert.equal(recognitions, recognitionsBeforeRefund);

  receiptText = completedOrderText.replace('38.50 元', 'USD 38.50');
  modelOutput = { ...modelOutput, title: '订单已完成', kind: 'unsupported', currency: 'other', amount: '38.50', category: null };
  assert.match(await answer('', completedOrder), /未能看清/);

  const recognitionsBeforeBatch = recognitions;
  receiptText = `${completedOrderText}\n订单已完成\n实付款 42.50 元`;
  assert.match(await answer('', completedOrder), /多笔已完成的订单/);
  assert.equal(recognitions, recognitionsBeforeBatch);

  receiptText = `${completedOrderText}\n申请退款`;
  expectCompletedOrderInstruction = true;
  modelOutput = { ...modelOutput, kind: 'expense', currency: 'CNY', category: '其他支出' };
  assert.match(await answer('', completedOrder), /支出 ¥38\.50/);

  const paidOrder = { ...imageMessage, binding: { ...anotherBinding, boundAt: 104 } };
  const paidOrderText = [
    '订单详情', '¥406.8', '实付款', '共减￥22.8 合计￥384>', '订单编号', '123456789012 复制',
    '支付方式', '人民币支付', '支付时间', '2026-11-25 21:15:37', '下单时间', '2026-11-25 21:12:30'
  ].join('\n');
  expectCompletedOrderInstruction = false;
  modelOutput = {
    ...modelOutput, title: '订单详情', kind: 'unsupported', currency: 'CNY', amount: '22.8',
    date: '2026-11-24', time: '21:12:30', category: null
  };
  receiptText = paidOrderText.replace('支付时间', '创建时间');
  assert.match(await answer('', paidOrder), /未能看清/);
  receiptText = paidOrderText.replace('人民币支付', '日元支付');
  modelOutput = { ...modelOutput, currency: 'other' };
  assert.match(await answer('', paidOrder), /未能看清/);
  modelOutput = { ...modelOutput, currency: 'CNY' };
  const recognitionsBeforeInvalidOrders = recognitions;
  receiptText = `${paidOrderText}\n订单状态\n待支付`;
  assert.match(await answer('', paidOrder), /订单状态不支持记账/);
  receiptText = `${paidOrderText}\n退款状态：退款成功`;
  assert.match(await answer('', paidOrder), /账单显示已退款/);
  receiptText = `${paidOrderText}\n${paidOrderText.replace('123456789012', '123456789013')}`;
  assert.match(await answer('', paidOrder), /多笔已完成的订单/);
  assert.equal(recognitions, recognitionsBeforeInvalidOrders);

  expectVerifiedPayment = true;
  for (const paymentTime of ['2026-11-25 21:15:37', '2026-11-2521:15:37']) {
    receiptText = paidOrderText.replace('2026-11-25 21:15:37', paymentTime);
    const paidDraft = await answer('', paidOrder);
    assert.match(paidDraft, /支出 ¥384\.00/);
    assert.match(paidDraft, /日期 2026-11-25 21:15:37/);
    assert.match(paidDraft, /分类 其他支出/);
    const draftCode = /记账草稿 ([a-f0-9]{10})/.exec(paidDraft)[1];
    assert.match(await answer(`取消记账 ${draftCode}`, { ...delivery, binding: paidOrder.binding }), /已取消/);
  }

  const walletOrderText = [
    '商品明细', '椰子水350ml', '¥6.5', '数量：1', '总价：', '¥6.5', '优惠券：', '-¥0',
    '实付款：6.5元', '支付方式：', '微信支付', '订单编号：', '开门时间：', '2026-11-2615:24:40',
    '订单时间：', '2026-11-2615:25:12', '支付时间：', '2026-11-26 15:25:16'
  ].join('\n');
  const takeawayOrder = [
    '订单编号 123456789012 复制', '下单时间 2026-11-2722:34:57',
    '支付时间 2026-11-2722:35:09', '支付方式数字人民币>', '外卖 汉堡店',
    '到手￥8.38', '到手￥8.37', '商品总价 ￥17.55', '运费 ￥2', '支付有礼 -￥0.8',
    '合计', '共减￥3.8 ￥18.75'
  ].join('\n');
  modelOutput = { ...modelOutput, currency: null, purchase: '汉堡 ×2' };
  expectVerifiedPayment = false;
  for (const text of [
    takeawayOrder.replace('支付时间', '送达时间'),
    takeawayOrder.replace('数字人民币', 'USD'),
    takeawayOrder.replace('订单编号', '订单备注'),
    takeawayOrder.replace('共减￥3.8 ￥18.75', '共减￥3.8'),
    `${takeawayOrder}\n合计 ￥23.50`
  ]) {
    receiptText = text;
    assert.match(await answer('', paidOrder), /未能看清/);
  }
  receiptText = `${takeawayOrder}\n${takeawayOrder.replace('123456789012', '123456789013')}`;
  assert.match(await answer('', paidOrder), /多笔已完成的订单/);
  receiptText = `${takeawayOrder}\n支付状态：待支付`;
  assert.match(await answer('', paidOrder), /订单状态不支持记账/);
  expectVerifiedPayment = true;
  for (const text of [takeawayOrder, takeawayOrder.replace('合计\n共减￥3.8 ', '合计 ')]) {
    receiptText = text;
    const draft = await answer('', paidOrder);
    assert.match(draft, /支出 ¥18\.75/);
    assert.match(draft, /日期 2026-11-27 22:35:09/);
    const draftCode = /记账草稿 ([a-f0-9]{10})/.exec(draft)[1];
    assert.match(await answer(`取消记账 ${draftCode}`, { ...delivery, binding: paidOrder.binding }), /已取消/);
  }

  const flashOrderText = [
    '淘宝闪购', '-16.72', '交易成功', '花呗立减', '-0.58', '红包', '-6.00',
    '支付时间', '2026-12-0517:42:52', '付款方式', '花呗>',
    '商品说明', '示例餐厅(示例店)外卖订单', '支付奖励', '立即领取3积分'
  ].join('\n');
  const recognitionsBeforeFlashOrder = recognitions;
  for (const invalid of [
    flashOrderText.replace('交易成功', '待支付'),
    `${flashOrderText}\n退款状态：退款成功`,
    `${flashOrderText}\n支付时间 2026-12-05 17:43:00`,
    flashOrderText.replace('2026-12-05', '2026-12-32'),
    flashOrderText.replace('-16.72', '-0.00'),
    flashOrderText.replace('-16.72', '-USD16.72')
  ]) {
    receiptText = invalid;
    assert.match(await answer('', paidOrder), /未能核实一笔已完成的淘宝闪购付款|账单显示已退款/);
  }
  receiptText = flashOrderText;
  const flashDraft = await answer('', paidOrder);
  assert.match(flashDraft, /支出 ¥16\.72\n日期 2026-12-05 17:42:52\n商户或对方 示例餐厅\(示例店\)/);
  assert.match(flashDraft, /分类 餐饮食品\n备注 外卖订单/);
  assert.equal(recognitions, recognitionsBeforeFlashOrder);
  const flashCode = /记账草稿 ([a-f0-9]{10})/.exec(flashDraft)[1];
  assert.match(await answer(`取消记账 ${flashCode}`, { ...delivery, binding: paidOrder.binding }), /已取消/);

  modelOutput = {
    ...modelOutput, kind: 'unsupported', title: '商品明细', amount: null, currency: null,
    purchase: '椰子水350ml ×1', date: '2026-11-25', time: '15:25:12'
  };
  expectVerifiedPayment = false;
  for (const text of [
    walletOrderText.replace('实付款：6.5元', '应付款：6.5元'),
    walletOrderText.replace('支付时间：', '创建时间：'),
    walletOrderText.replace('微信支付', '微信支付（港币）'),
    walletOrderText.replace('实付款：6.5元', '实付款：6.5')
  ]) {
    receiptText = text;
    assert.match(await answer('', paidOrder), /未能看清/);
  }
  receiptText = `${walletOrderText}\n订单状态：待支付`;
  assert.match(await answer('', paidOrder), /订单状态不支持记账/);
  receiptText = `${walletOrderText}\n退款状态：退款成功`;
  assert.match(await answer('', paidOrder), /账单显示已退款/);
  receiptText = `${walletOrderText}\n${walletOrderText}`;
  assert.match(await answer('', paidOrder), /多笔已完成的订单/);

  expectVerifiedPayment = true;
  receiptText = walletOrderText;
  const walletDraft = await answer('', paidOrder);
  assert.match(walletDraft, /支出 ¥6\.50/);
  assert.match(walletDraft, /日期 2026-11-26 15:25:16/);
  assert.match(walletDraft, /备注 椰子水350ml ×1/);
  assert.match(walletDraft, /附件 确认后随账单保存这张图片/);
  const walletCode = /记账草稿 ([a-f0-9]{10})/.exec(walletDraft)[1];
  assert.match(await answer(`取消记账 ${walletCode}`, { ...delivery, binding: paidOrder.binding }), /已取消/);

  const groupOrderText = [
    '示例水果店', '脐橙 5kg', '￥35.9', '商品金额', '￥35.9', '共1件 实际支付:¥28.9',
    '订单信息', '订单编号：123456-1234567890123456', '支付时间：2026/12/121:04'
  ].join('\n');
  modelOutput = { ...modelOutput, title: '订单信息', purchase: '脐橙 5kg', amount: '35.9' };
  expectVerifiedPayment = false;
  for (const text of [
    groupOrderText.replace('实际支付', '应付'),
    groupOrderText.replace('支付时间', '下单时间'),
    groupOrderText.replace('12/121:04', '11/3121:04'),
    groupOrderText.replace('¥28.9', 'JPY 28.9')
  ]) {
    receiptText = text;
    assert.match(await answer('', paidOrder), /未能看清/);
  }
  receiptText = `${groupOrderText}\n订单状态：待付款`;
  assert.match(await answer('', paidOrder), /订单状态不支持记账/);
  receiptText = `${groupOrderText}\n${groupOrderText}`;
  assert.match(await answer('', paidOrder), /多笔已完成的订单/);
  receiptText = groupOrderText;
  expectVerifiedPayment = true;
  modelOutput = { ...modelOutput, kind: 'unsupported', currency: 'other', title: '退款成功' };
  const groupDraft = await answer('', paidOrder);
  assert.match(groupDraft, /支出 ¥28\.90/);
  assert.match(groupDraft, /日期 2026-12-01 21:04/);
  assert.match(groupDraft, /备注 脐橙 5kg/);

  const groceryOrder = [
    '松花菜 500g', '￥2.68', '申请退款', '娃娃菜', '￥12.09', '申请退款', '五花肉', '￥25.9',
    '商品小计', '￥49.09', '环保包装费', '￥1', '共优惠', '-￥6',
    '实付合计', '￥44.09', '微信支付', '￥44.09'
  ].join('\n');
  const groceryMessage = { ...paidOrder, binding: { ...paidOrder.binding, boundAt: 105 } };
  receiptText = groceryOrder.replace('微信支付\n￥44.09', '微信支付 ￥44.08');
  assert.match(await answer('', groceryMessage), /未能核实实付合计/);
  receiptText = groceryOrder.replace('微信支付\n￥44.09', '微信支付\nHKD 44.09');
  assert.match(await answer('', groceryMessage), /未能核实实付合计/);
  receiptText = `${groceryOrder}\n订单状态：待支付`;
  assert.match(await answer('', groceryMessage), /订单状态不支持记账/);
  receiptText = `${groceryOrder}\n退款状态：退款成功`;
  assert.match(await answer('', groceryMessage), /账单显示已退款/);
  receiptText = `${groceryOrder}\n${groceryOrder}`;
  assert.match(await answer('', groceryMessage), /多笔已完成的订单/);

  receiptText = groceryOrder;
  modelOutput = { ...modelOutput, merchant: null, purchase: '蔬菜、五花肉', category: '餐饮食品' };
  const groceryDraft = await answer('', groceryMessage);
  assert.match(groceryDraft, /支出 ¥44\.09/);
  assert.match(groceryDraft, /（按发图日期）/);
  assert.match(groceryDraft, /分类 餐饮食品/);
  assert.match(groceryDraft, /备注 蔬菜、五花肉/);
  assert.equal(writes, 1);
});

test('QQ refund arrival screenshots create a dedicated income draft and write once on confirmation', async context => {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  const receipt = Buffer.from('89504e470d0a1a0a', 'hex');
  const notice = [
    '退款到账通知', '退款金额', '￥25.31', '商品详情', '123456', '商户名称', '示例超市',
    '退款方式', '退回支付卡', '到账时间', '2026年12月6日 11:42:18',
    '金额说明', '退款金额仅包含实际支付金额'
  ].join('\n');
  let receiptText = notice;
  let hasRefundCategory = false;
  const writes = [];
  const handle = createQqBookkeeping(db, { token: 'test-key', accountId: '101' }, async () => receiptText,
    async (target, options) => {
      const url = new URL(target);
      if (url.hostname === 'multimedia.nt.qq.com.cn') return new Response(receipt);
      const respond = result => Response.json({ success: true, result });
      if (url.pathname.endsWith('/accounts/list.json')) {
        return respond([{ id: '101', currency: 'CNY', name: 'QQ 记账' }]);
      }
      if (url.pathname.endsWith('/transaction/categories/list.json')) {
        return respond({ 1: [{ name: '收入', subCategories: [
          { id: '201', name: '其他收入' }, { id: '202', name: '退款收入', hidden: !hasRefundCategory }
        ] }] });
      }
      if (url.pathname.endsWith('/transaction/pictures/upload.json')) {
        const file = options.body.get('picture');
        assert.deepEqual(Buffer.from(await file.arrayBuffer()), receipt);
        return respond({ pictureId: '504' });
      }
      assert.equal(url.pathname, '/api/v1/transactions/add.json');
      writes.push(JSON.parse(options.body));
      return respond({ id: '405' });
    });
  const delivery = {
    signal: new AbortController().signal, isCurrent: () => true,
    binding: { appId: 'app', openid: 'owner', boundAt: 100 },
    timestamp: '2026-12-07T12:00:00+08:00'
  };
  const screenshot = {
    ...delivery, attachments: [{ content_type: 'image/png', url: 'multimedia.nt.qq.com.cn/download' }]
  };
  const recognize = () => assert.fail('verified refunds should skip Qwen');
  assert.match(await handle('', screenshot, recognize), /没有可用的「退款收入」分类/);

  hasRefundCategory = true;
  for (const invalid of [
    `${notice}\n${notice}`, notice.replace('￥25.31', 'USD 25.31'),
    notice.replace('2026年12月6日 11:42:18', '2026年12月6日'),
    notice.replace('12月6日', '11月31日'), `${notice}\n退款状态：退款处理中`
  ]) {
    receiptText = invalid;
    await assert.rejects(handle('', screenshot, recognize), /未能核实/);
  }
  receiptText = '订单已完成\n订单状态：已退款\n实付款 ￥25.31';
  assert.match(await handle('', screenshot, recognize), /账单显示已退款/);
  receiptText = notice;
  const draft = await handle('', screenshot, recognize);
  assert.match(draft, /收入 ¥25\.31\n日期 2026-12-06 11:42:18\n商户或对方 示例超市\n账户 QQ 记账，分类 退款收入/);
  assert.equal(await handle('', screenshot, recognize), draft);
  assert.equal(writes.length, 0);
  const code = /记账草稿 ([a-f0-9]{10})/.exec(draft)[1];
  assert.match(await handle(`确认记账 ${code}`, delivery, recognize), /已入账/);
  assert.match(await handle(`确认记账 ${code}`, delivery, recognize), /已入账/);
  assert.deepEqual(writes, [{
    type: 2, sourceAmount: 2531, time: Date.parse('2026-12-06T11:42:18+08:00') / 1000, utcOffset: 480,
    sourceAccountId: '101', categoryId: '202', comment: `退款到账\n示例超市\nQQ-${code}`,
    clientSessionId: code, pictureIds: ['504']
  }]);
});

test('QQ text bills skip OCR and require confirmation to write one transaction without a picture', async context => {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  const config = { token: 'test-key', accountId: '101', expenseCategoryId: '303' };
  const delivery = {
    signal: new AbortController().signal, isCurrent: () => true,
    binding: { appId: 'app', openid: 'owner', boundAt: 100 },
    messageId: 'text-1', timestamp: '2026-12-31T16:30:00Z'
  };
  const text = '昨晚 18:45:27 在示例商店买咖啡，花了 38.50 元。';
  const fields = {
    title: null, kind: 'expense', amount: '38.50', currency: 'CNY', date: '昨天', time: '18:45:27',
    merchant: '示例商店', purchase: '咖啡', category: '餐饮食品'
  };
  let input = text;
  let modelOutput = fields;
  let invalidModelResponse = false;
  let recognitions = 0;
  let failedBeforeWrite = false;
  const writes = [];
  const reply = result => Response.json({ success: true, result });
  const bookkeeping = createQqBookkeeping(db, config, () => assert.fail('text bill called OCR'), async (target, options) => {
    const { pathname } = new URL(target);
    if (pathname.endsWith('/accounts/list.json')) {
      return reply([{ id: '101', currency: 'CNY', name: 'QQ 记账' }]);
    }
    if (pathname.endsWith('/transaction/categories/list.json')) {
      return reply({ 2: [{ name: '餐饮', subCategories: [{ id: '304', name: '餐饮食品' }] }] });
    }
    if (pathname.endsWith('/transactions/list.json')) return reply({ items: [] });
    assert.equal(pathname, '/api/v1/transactions/add.json');
    if (!failedBeforeWrite) {
      failedBeforeWrite = true;
      throw new TypeError('connection lost before write');
    }
    writes.push(JSON.parse(options.body));
    return reply({ id: '405' });
  });
  const answer = createQqBookkeepingAssistant({
    bookkeeping,
    services: { async acquire() { return () => {}; } }
  }, async (url, { body }) => {
    assert.equal(url, 'http://127.0.0.1:8091/ai-native/v1/chat/completions');
    const { messages } = JSON.parse(body);
    assert.deepEqual(messages[1], { role: 'user', content: input });
    recognitions++;
    const content = invalidModelResponse ? 'invalid JSON' : JSON.stringify(modelOutput);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });

  const menu = await answer('指令', delivery);
  for (const item of ['新建草稿', '查询草稿 编号', '查询草稿 第2页', '修改草稿', '确认记账 编号', '删除草稿 编号', '通知测试']) {
    assert.ok(menu.includes(item));
  }
  for (const query of ['查询指令', '有哪些指令？', '确认记账 无效编号']) {
    assert.equal(await answer(query, delivery), menu);
  }
  for (const query of ['帮助', '/help']) {
    const fullHelp = await answer(query, delivery);
    assert.ok(fullHelp.startsWith(menu));
    assert.match(fullHelp, /通用 QQ 助手/);
  }
  assert.equal(recognitions, 0);
  const draft = await answer(text, delivery);
  const code = /记账草稿 ([a-f0-9]{10})/.exec(draft)[1];
  assert.match(draft, /支出 ¥38\.50/);
  assert.match(draft, /日期 2026-12-31 18:45:27/);
  assert.match(draft, /餐饮食品/);
  assert.match(draft, /备注 咖啡/);
  assert.doesNotMatch(draft, /附件/);
  assert.deepEqual(writes, []);
  assert.equal(await answer(text, delivery), draft);
  assert.equal(recognitions, 1);

  const nextDraft = await answer(text, { ...delivery, messageId: 'text-2' });
  const nextCode = /记账草稿 ([a-f0-9]{10})/.exec(nextDraft)[1];
  assert.notEqual(nextCode, code);
  assert.match(await answer(`取消记账 ${nextCode}`, delivery), /已取消/);
  assert.match(await answer(`确认记账 ${nextCode}`, delivery), /找不到/);

  input = '在示例商店买咖啡，花了 38.50 元。';
  modelOutput = { ...fields, date: '2027-01-01', time: '12:30' };
  const undated = await answer(input, { ...delivery, messageId: 'undated' });
  assert.match(undated, /日期 2027-01-01（按消息日期）/);

  input = '1月3日在示例商店买咖啡，花了 38.50 元。';
  modelOutput = { ...fields, date: '01-03', time: null };
  const monthDay = await answer(input, { ...delivery, messageId: 'month-day' });
  assert.match(monthDay, /日期 2027-01-03\n/);

  input = text;
  modelOutput = { ...fields, currency: 'other' };
  assert.match(await answer(text, { ...delivery, messageId: 'text-3' }), /一笔已完成的人民币收支/);
  input = '你好，今天怎么样？';
  modelOutput = { ...fields, kind: 'unsupported', amount: null };
  const unsupported = await answer(input, { ...delivery, messageId: 'text-4' });
  assert.match(unsupported, /一笔已完成的人民币收支/);
  assert.ok(unsupported.endsWith(menu));
  invalidModelResponse = true;
  const malformed = await answer(input, { ...delivery, messageId: 'malformed-model-reply' });
  assert.match(malformed, /本地模型未能识别请求/);
  assert.ok(malformed.endsWith(menu));
  invalidModelResponse = false;
  modelOutput = { ...fields, amount: '25.00' };
  const draftCount = db.prepare('SELECT COUNT(*) AS count FROM qq_bookkeeping_drafts').get().count;
  for (const line of ['五花肉1.5kg，番茄1kg，面条400g', '咖啡25g', '25个番茄', '昨天 18:25:00 在超市买菜', text]) {
    input = line;
    assert.match(await answer(input, { ...delivery, messageId: `unsupported-amount:${line}` }), /一笔已完成的人民币收支/);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM qq_bookkeeping_drafts').get().count, draftCount);
  input = text;
  modelOutput = { ...fields, category: '模型自创分类' };
  assert.match(await answer(text, { ...delivery, messageId: 'text-5' }), /未能匹配已有分类/);
  assert.deepEqual(writes, []);

  assert.match(await answer(`确认记账 ${code}`, delivery), /正在核对/);
  assert.match(await answer(`确认记账 ${code}`, delivery), /已入账.*405/);
  assert.match(await answer(`确认记账 ${code}`, delivery), /已入账.*405/);
  assert.deepEqual(writes, [{
    type: 3, sourceAmount: 3850, time: Date.parse('2026-12-31T18:45:27+08:00') / 1000, utcOffset: 480,
    sourceAccountId: '101', categoryId: '304', comment: `咖啡\n示例商店\nQQ-${code}`, clientSessionId: code
  }]);
});

test('QQ draft commands list, inspect, delete and confirm within the current binding', async context => {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  const binding = { appId: 'app', openid: 'owner', boundAt: 100 };
  const delivery = { binding, signal: AbortSignal.timeout(10000), isCurrent: () => true };
  const draft = {
    type: 3, sourceAmount: 3850, time: Date.parse('2026-11-24T18:45:27+08:00') / 1000,
    clock: '18:45:27', hasDate: true, sourceAccountId: '101', accountName: 'QQ 记账',
    categoryId: '304', categoryName: '餐饮食品', purchase: '咖啡'
  };
  const requests = [];
  const unexpectedInference = () => assert.fail('draft commands should not call OCR or the model');
  const answer = createQqBookkeeping(db, { token: 'test-key' }, unexpectedInference, async (url, options) => {
    requests.push([new URL(url).pathname, JSON.parse(options.body)]);
    return Response.json({ success: true, result: { id: '405' } });
  });
  const insert = db.prepare(`INSERT INTO qq_bookkeeping_drafts
    (code, app_id, openid, bound_at, image_hash, draft, expires_at, submitted, transaction_id, picture_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const expiresAt = Date.now() + 60000;
  const add = (code, owner = binding, expiry = expiresAt, transaction = null, picture = null, submitted = transaction ? 1 : 0) =>
    insert.run(code, owner.appId, owner.openid, owner.boundAt, code, JSON.stringify(draft), expiry, submitted, transaction, picture);
  const send = text => answer(text, delivery, unexpectedInference);
  const codes = ['000000000a', '000000000b', '000000000c', '000000000d', '000000000e', '000000000f'];
  for (const code of codes) add(code, binding, expiresAt, null, code === codes[1] ? '504' : null);
  const foreign = 'aaaaaaaaaa';
  const expired = 'bbbbbbbbbb';
  const entered = 'cccccccccc';
  const uncertain = 'dddddddddd';
  add(foreign, { ...binding, openid: 'other' });
  add(expired, binding, 0);
  add(entered, binding, expiresAt, '406');
  add(uncertain, binding, expiresAt, null, null, 1);

  const firstPage = await send('查询草稿');
  assert.match(firstPage, /支出 ¥38\.50.*咖啡/);
  assert.match(firstPage, /查询草稿 第2页/);
  for (const code of codes.slice(1)) assert.ok(firstPage.includes(code));
  for (const code of [codes[0], foreign, expired, entered, uncertain]) assert.ok(!firstPage.includes(code));
  assert.match(await send('查看草稿 第2页'), new RegExp(codes[0]));
  assert.match(await send('查询草稿 第3页'), /这一页没有草稿/);
  assert.match(await send(`查询草稿 ${codes[0].toUpperCase()}`), /日期 2026-11-24 18:45:27/);
  assert.match(await send('确认记账'), /多份.*确认记账 编号/);
  assert.match(await send('删除草稿'), /多份.*删除草稿 编号/);
  for (const code of [foreign, expired]) {
    for (const verb of ['查询草稿', '确认记账', '删除草稿']) assert.match(await send(`${verb} ${code}`), /找不到/);
  }
  assert.match(await send(`删除草稿 ${entered}`), /已入账.*406/);
  assert.deepEqual(requests, []);

  for (const code of codes.slice(1)) assert.match(await send(`删除草稿 ${code}`), new RegExp(`已删除.*${code}`));
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], '/api/v1/transaction/pictures/remove_unused.json');
  assert.deepEqual(requests[0][1], { id: '504' });
  assert.match(await send(`查询草稿 ${codes[1]}`), /找不到/);
  assert.match(await send('确认记账'), /已入账.*405/);
  assert.equal(requests.length, 2);
  assert.equal(requests[1][0], '/api/v1/transactions/add.json');
  assert.equal(requests[1][1].clientSessionId, codes[0]);
  assert.match(await send(`确认记账 ${codes[0]}`), /已入账.*405/);
  assert.match(await send('确认记账'), /没有待确认/);
  add('eeeeeeeeee');
  assert.match(await send('删除草稿'), /已删除.*eeeeeeeeee/);
  assert.match(await send('查询草稿'), /没有待确认/);
  assert.equal(requests.length, 2);
});

test('QQ draft edits select a pending draft in the current binding and validate requested fields', async context => {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  const binding = { appId: 'app', openid: 'owner', boundAt: 100 };
  const delivery = { binding, signal: AbortSignal.timeout(10000), isCurrent: () => true, timestamp: '2026-11-25T16:30:00Z' };
  const code = '012345abcd';
  const otherCode = 'abcd012345';
  const expiresAt = Date.now() + 60000;
  const draft = {
    type: 3, sourceAmount: 3850, time: Date.parse('2026-11-24T18:45:27+08:00') / 1000,
    clock: '18:45:27', hasDate: true, sourceAccountId: '101', accountName: 'QQ 记账',
    categoryId: '304', categoryName: '餐饮食品', merchant: '示例商店', purchase: '咖啡'
  };
  const answer = createQqBookkeeping(db, { token: 'synthetic-ledger-token' }, () => assert.fail('draft edits called OCR'), async url => {
    assert.match(url, /\/transaction\/categories\/list\.json$/);
    return Response.json({ success: true, result: {
      1: [{ name: '收入', subCategories: [{ id: '203', name: '工资奖金' }] }],
      2: [{ name: '支出', subCategories: [{ id: '304', name: '餐饮食品' }, { id: '305', name: '日用购物' }] }]
    } });
  });
  const insert = db.prepare(`INSERT INTO qq_bookkeeping_drafts (code, app_id, openid, bound_at, image_hash, draft, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const draftCode of [code, otherCode]) {
    insert.run(draftCode, binding.appId, binding.openid, binding.boundAt, draftCode, JSON.stringify(draft), expiresAt);
  }
  const read = db.prepare('SELECT draft, expires_at FROM qq_bookkeeping_drafts WHERE code = ?');
  const expire = db.prepare('UPDATE qq_bookkeeping_drafts SET expires_at = 0 WHERE code = ?');
  const editNote = '备注应该是昨天的午餐';
  const unexpectedInference = () => assert.fail('should answer before model inference');
  const update = (text, fields) => answer(text, delivery, async () => ({ action: 'edit', ...fields }));

  const ambiguous = await answer(editNote, delivery, unexpectedInference);
  assert.match(ambiguous, /有多份待确认草稿/);
  for (const draftCode of [code, otherCode]) assert.ok(ambiguous.includes(draftCode));
  assert.match(await answer('分类重新判断', delivery, unexpectedInference), /有多份待确认草稿.*分类重新判断/);
  assert.match(await answer('分类重新判断', {
    ...delivery, binding: { ...binding, openid: 'no-drafts' }
  }, unexpectedInference), /没有可修改的待确认草稿/);
  assert.match(await answer(`把草稿 ${code} 和草稿 ${otherCode} 的备注改成午餐`, delivery, unexpectedInference), /每次只能修改一份/);
  for (const otherBinding of [
    { ...binding, openid: 'wrong-owner' }, { ...binding, appId: 'wrong-app' }, { ...binding, boundAt: 101 }
  ]) {
    assert.match(await answer(`草稿 ${code} 的备注改成午餐`, { ...delivery, binding: otherBinding }, unexpectedInference), /找不到/);
  }
  await assert.rejects(update(`草稿 ${code.toUpperCase()} 的分类改成工资奖金`, { category: '工资奖金' }), /找不到指定的支出分类/);
  assert.deepEqual(JSON.parse(read.get(code).draft), draft);

  const changedDate = await update(`草稿 ${code.toUpperCase()} 的日期改成昨天`, { date: '昨天' });
  assert.match(changedDate, new RegExp(`记账草稿 ${code}`));
  assert.match(changedDate, /日期 2026-11-25 18:45:27/);
  assert.deepEqual(JSON.parse(read.get(otherCode).draft), draft);
  expire.run(otherCode);
  assert.match(await answer(`草稿 ${otherCode} 的备注改成午餐`, delivery, unexpectedInference), /找不到|过期/);

  assert.match(await update(editNote, { purchase: '昨天的午餐', date: '昨天' }), /请说明要改的/);
  assert.match(await update(editNote, { purchase: '昨天的午餐' }), /备注 昨天的午餐/);
  const groceryNote = '五花肉1.5kg，番茄1kg，面条400g';
  const groceryEdit = await answer(`备注改为 ${groceryNote}`, delivery, unexpectedInference);
  assert.ok(groceryEdit.includes(`备注 ${groceryNote}\n`));
  assert.deepEqual(JSON.parse(read.get(code).draft), {
    ...draft, time: Date.parse('2026-11-25T18:45:27+08:00') / 1000, purchase: groceryNote
  });
  const wrappedEdit = await answer(`「备\u200b注改为 ${groceryNote}」`, {
    ...delivery, attachments: [{ content_type: 'image/png' }]
  }, unexpectedInference);
  assert.ok(wrappedEdit.includes(`备注 ${groceryNote}\n`));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM qq_bookkeeping_drafts').get().count, 1);
  assert.match(await answer('清空备注', delivery, unexpectedInference), /备注 未填写/);
  assert.equal(JSON.parse(read.get(code).draft).purchase, '');
  assert.match(await answer('商户改为 盒马NB', delivery, unexpectedInference), /商户或对方 盒马NB/);
  assert.match(await answer('清空商户', delivery, unexpectedInference), /商户或对方 未填写/);
  for (const separator of ['\\\n', '\n', '，']) {
    const text = ['商户改为 盒马NB', '备注改为 蔬菜和猪肉'].join(separator);
    const revised = await answer(text, delivery, unexpectedInference);
    assert.match(revised, new RegExp(`记账草稿 ${code}`));
    assert.match(revised, /商户或对方 盒马NB\n/);
    assert.match(revised, /备注 蔬菜和猪肉/);
    assert.match(revised, /支出 ¥38\.50/);
  }
  assert.deepEqual(JSON.parse(read.get(code).draft), {
    ...draft, time: Date.parse('2026-11-25T18:45:27+08:00') / 1000,
    merchant: '盒马NB', purchase: '蔬菜和猪肉'
  });
  assert.equal(read.get(code).expires_at, expiresAt);
  const beforeReclassify = JSON.parse(read.get(code).draft);
  const image = Buffer.from('89504e470d0a1a0a', 'hex');
  db.prepare('UPDATE qq_bookkeeping_drafts SET image = ? WHERE code = ?').run(image, code);
  const reclassified = await answer('分类重新判断', delivery, async (messages, schema) => {
    assert.deepEqual(JSON.parse(messages[1].content), {
      kind: 'expense', merchant: '盒马NB', purchase: '蔬菜和猪肉'
    });
    assert.deepEqual(schema.properties, { category: { enum: ['餐饮食品', '日用购物', null] } });
    return { category: '日用购物', amount: '25.00', merchant: '餐厅', purchase: '午餐' };
  });
  assert.match(reclassified, new RegExp(`记账草稿 ${code}`));
  assert.match(reclassified, /分类 日用购物/);
  assert.deepEqual(JSON.parse(read.get(code).draft), { ...beforeReclassify, categoryId: '305', categoryName: '日用购物' });
  assert.equal(read.get(code).expires_at, expiresAt);
  assert.deepEqual(Buffer.from(db.prepare('SELECT image FROM qq_bookkeeping_drafts WHERE code = ?').get(code).image), image);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM qq_bookkeeping_drafts').get().count, 1);
  assert.match(await answer(`草稿 ${code} 重新判断分类`, delivery, async () => ({ category: '工资奖金' })), /未能重新判断分类/);
  assert.match(await answer(`草稿 ${code} 分类重新判断`, delivery, async () => ({ category: '餐饮食品' })), /分类 餐饮食品/);
  const literal = await answer(`把草稿 ${code} 的商户改为「Ａ店\\」\r\n备注改为「蔬菜，猪肉」`, delivery, unexpectedInference);
  assert.ok(literal.includes('商户或对方 Ａ店\\\n'));
  assert.match(literal, /备注 蔬菜，猪肉/);
  const quotedNote = '昨天的午饭，时间改成12:00';
  assert.match(await answer(`备注改成「${quotedNote}」`, delivery, unexpectedInference), /备注 昨天的午饭，时间改成12:00/);
  const combined = await update('备注写午餐 再把金额改成四十块', { purchase: '午餐', amount: '40', currency: 'CNY' });
  assert.match(combined, /支出 ¥40\.00/);
  assert.match(combined, /备注 午餐/);
  assert.match(await update('把时间改到早上八点半', { time: '08:30' }), /日期 2026-11-25 08:30/);
  await assert.rejects(answer('金额改成 30 美元', delivery, unexpectedInference), /人民币金额/);
  assert.match(await update('把这笔改成收入，分类改成工资奖金', {
    kind: 'income', category: '工资奖金'
  }), /收入 ¥40\.00/);
  const cleared = await update('清空商户和备注', { merchant: '', purchase: '' });
  assert.match(cleared, /备注 未填写/);
  assert.doesNotMatch(cleared, /Ａ店/);
  const row = read.get(code);
  assert.deepEqual(JSON.parse(row.draft), {
    ...draft, type: 2, sourceAmount: 4000, categoryId: '203', categoryName: '工资奖金', merchant: '', purchase: '',
    clock: '08:30', time: Date.parse('2026-11-25T08:30:00+08:00') / 1000
  });
  assert.equal(row.expires_at, expiresAt);

  assert.match(await answer('金额改成 42', delivery, async () => {
    expire.run(code);
    return { action: 'edit', amount: '42', currency: 'CNY' };
  }), /过期/);
  assert.deepEqual(JSON.parse(read.get(code).draft), JSON.parse(row.draft));
});

test('an edit racing with confirmation cannot change the submitted transaction', async context => {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  const delivery = { binding: { appId: 'app', openid: 'owner', boundAt: 100 },
    signal: AbortSignal.timeout(10000), isCurrent: () => true, messageId: 'race-bill' };
  const addStarted = Promise.withResolvers();
  const addResult = Promise.withResolvers();
  const editStarted = Promise.withResolvers();
  const editResult = Promise.withResolvers();
  const reply = result => Response.json({ success: true, result });
  const answer = createQqBookkeeping(db, { token: 'synthetic-ledger-token', accountId: '101' }, undefined, async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/accounts/list.json')) return reply([{ id: '101', currency: 'CNY', name: 'QQ 记账' }]);
    if (pathname.endsWith('/transaction/categories/list.json')) {
      return reply({ 2: [{ name: '支出', subCategories: [{ id: '304', name: '餐饮食品' }] }] });
    }
    assert.equal(pathname, '/api/v1/transactions/add.json');
    addStarted.resolve(JSON.parse(options.body));
    return addResult.promise;
  });
  const initial = await answer('午餐 38.50 元', delivery, async () => ({
    kind: 'expense', currency: 'CNY', amount: '38.50', purchase: '午餐', category: '餐饮食品'
  }));
  const code = /记账草稿 ([a-f0-9]{10})/.exec(initial)[1];
  const delayed = answer('金额改成 42', delivery, () => {
    editStarted.resolve();
    return editResult.promise;
  });
  await editStarted.promise;
  const confirmation = answer(`确认记账 ${code}`, delivery);
  const payload = await addStarted.promise;
  assert.equal(payload.sourceAmount, 3850);
  assert.equal(payload.clientSessionId, code);
  editResult.resolve({ action: 'edit', amount: '42', currency: 'CNY' });
  assert.match(await delayed, /正在核对/);
  addResult.resolve(reply({ id: '405' }));
  assert.match(await confirmation, /已入账.*405/);
  assert.match(await answer(`草稿 ${code} 的金额改成 42`, delivery, () => assert.fail('already entered')), /已入账.*405/);
});

test('existing drafts created before image retention still confirm without an attachment', async context => {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  db.exec(`CREATE TABLE qq_bookkeeping_drafts (
    code TEXT PRIMARY KEY, app_id TEXT NOT NULL, openid TEXT NOT NULL, bound_at INTEGER NOT NULL,
    image_hash TEXT NOT NULL, draft TEXT, expires_at INTEGER NOT NULL,
    submitted INTEGER NOT NULL DEFAULT 0, transaction_id TEXT,
    UNIQUE (app_id, openid, bound_at, image_hash)
  ) STRICT`);
  const binding = { appId: 'app', openid: 'owner', boundAt: 100 };
  const code = '0123456789';
  const time = Date.parse('2026-11-24T12:00:00+08:00') / 1000;
  const draft = { type: 3, sourceAmount: 850, merchant: '示例商店', time, sourceAccountId: '101', categoryId: '303' };
  db.prepare('INSERT INTO qq_bookkeeping_drafts VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)')
    .run(code, binding.appId, binding.openid, binding.boundAt, 'previous-image', JSON.stringify(draft), Date.now() + 60000);
  const answer = createQqBookkeeping(db, { token: 'test-key' }, undefined, async (target, options) => {
    assert.equal(new URL(target).pathname, '/api/v1/transactions/add.json');
    const payload = JSON.parse(options.body);
    assert.equal(payload.pictureIds, undefined);
    assert.equal(payload.time, time);
    assert.equal(payload.comment, `示例商店\nQQ-${code}`);
    return Response.json({ success: true, result: { id: '405' } });
  });
  assert.match(await answer(`确认记账 ${code}`, {
    binding, signal: AbortSignal.timeout(1000), isCurrent: () => true
  }), /已入账.*405/);
});
