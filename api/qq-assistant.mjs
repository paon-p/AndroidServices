import { BookkeepingError } from './bookkeeping.mjs';
import { ImageError } from './image.mjs';
import { QqImageError } from './qq-client.mjs';
import { lotteryCommandPattern } from './qq-lottery.mjs';
import { bookkeepingHelp } from './qq-bookkeeping.mjs';
import { createQqScreenshotTranslator } from './qq-screenshot.mjs';
import { ServiceUnavailable } from './services.mjs';
import { TranslationError, translationOptions } from './translation.mjs';

const chatUrl = 'http://127.0.0.1:8091/ai-native/v1/chat/completions';
const chatTimeout = 150000;
const bookkeepingTimeout = 300000;
const inputLimit = 1300;
export const imageCommandPattern = /^生图(?:\s+|[：:]|$)([\s\S]*)$/;
export const isQqHelpCommand = text => /^(?:帮助|\/help)[?？!.！。]*$/iu.test(text);
const assistantHelp = `【通用 QQ 助手】
• 问答｜直接提问，例如「为什么白天有时能看见月亮？」
• 翻译｜发送「把『今天阳光很好』翻译成日语」。
• 截图翻译｜直接发一张截图译成简体中文。也可先发「截图翻译成日语」，再发图。
• 生图｜发「生图 一只橘猫」用默认设置，或说「用二次元模型画猫，512×512，不翻译提示词」。图片会发到私聊。
• 彩票更新｜更新开奖历史。
• 彩票分析 双色球｜查开奖和近 100 期频次。
• 彩票预测 大乐透｜查下期 5 注。省略彩种查两种。
• 开奖后自动推送上期逐注奖级和下期 5 注。
• 完成通知｜网页下载、小说抓取和生图结束后会通知。管理员的网页问答、翻译、朗读和转写满 30 秒也会通知。`;
const bookkeepingMenu = `${bookkeepingHelp}
• 自动报表｜北京时间 9 点发昨日报表，周一发上周周报，每月 1 日发上月月报。`;
const notificationHelp = `【绑定与通知】
在对应私聊发送管理端生成的整条「绑定」消息。要收通知，请开启「允许主动发送」，再发「通知测试」。发「帮助」或「/help」打开本清单。`;
const languages = translationOptions.languages.map(({ id, name }) => `${id}（${name}）`).join('、');
const planSchema = {
  oneOf: [
    {
      type: 'object', additionalProperties: false, required: ['action', 'reply'],
      properties: { action: { const: 'chat' }, reply: { type: 'string' } }
    },
    {
      type: 'object', additionalProperties: false, required: ['action', 'target', 'text'],
      properties: {
        action: { const: 'translate' },
        target: { enum: translationOptions.languages.map(({ id }) => id) },
        text: { type: 'string' }
      }
    },
    {
      type: 'object', additionalProperties: false,
      required: ['action', 'prompt', 'model', 'width', 'height', 'autoTranslate'],
      properties: {
        action: { const: 'image' }, prompt: { type: 'string' }, model: { type: ['string', 'null'] },
        width: { type: ['integer', 'null'] }, height: { type: ['integer', 'null'] },
        autoTranslate: { type: ['boolean', 'null'] }
      }
    }
  ]
};

class AssistantError extends Error {}
class UnrecognizedModelOutput extends AssistantError {}

function instructions(models) {
  const available = models.map(({ id, name, width, height }) => `${id}（${name}，默认 ${width}×${height}）`).join('、');
  return `你是 AndroidServices 的 QQ 助手。独立处理这一条消息，按意图输出一个 JSON 对象。
普通问答、使用咨询或需求不完整时：{"action":"chat","reply":"简短回答或追问"}。用用户的语言，最多回答 300 字。只能执行翻译或生成图片。用户要求执行其他操作时，用 chat 说明可用功能。
用户要把原文译成指定语言时：{"action":"translate","target":"en","text":"原文"}。完整保留原文，不要改写或自行翻译。目标语言 ID：${languages}。
用户明确要求实际生成图片时，填写 action=image、prompt、model、width、height、autoTranslate。prompt 保留画面要求，去掉命令和参数文字。用户指定的尺寸写成整数。model 填模型 ID，通用是 lightning，漫画是 comic，二次元是 anime。关闭提示词翻译时 autoTranslate 填 false。未指定的参数填 null。已安装的文生图模型：${available || '暂无'}。
例如「画一只橘猫，512×512」输出 {"action":"image","prompt":"一只橘猫","model":null,"width":512,"height":512,"autoTranslate":null}。
例如「用二次元模型画猫，不翻译提示词」输出 {"action":"image","prompt":"猫","model":"anime","width":null,"height":null,"autoTranslate":false}。
例如「把『早上好』翻译成日语」输出 {"action":"translate","target":"ja","text":"早上好"}。
「给我写一个画猫的提示词」是问答。每次最多执行一个服务。`;
}

async function askModel(services, request, messages, schema, signal, bookkeeping = false) {
  const release = await services.acquire('ai');
  const deadline = AbortSignal.timeout(bookkeeping ? bookkeepingTimeout : chatTimeout);
  try {
    const response = await request(chatUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'Qwen3.5-2B', stream: false, temperature: 0, max_tokens: bookkeeping ? 384 : 1536,
        chat_template_kwargs: { enable_thinking: false },
        response_format: { type: 'json_object', schema },
        messages
      }),
      redirect: 'error',
      signal: AbortSignal.any([signal, deadline])
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw new AssistantError('本地问答正在处理其他请求，请稍后重试。');
      throw await services.unavailableState('ai');
    }
    const { choices } = await response.json();
    if (choices?.[0]?.finish_reason !== 'stop') {
      throw new UnrecognizedModelOutput('本地模型未返回完整结果，请缩短消息后重试。');
    }
    try {
      return JSON.parse(choices[0].message.content);
    } catch {
      throw new UnrecognizedModelOutput('本地模型未能识别请求，请明确写出要做的事。');
    }
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) {
      throw new AssistantError(bookkeeping ? '账单字段提取超时，请稍后重试。'
        : '本地问答超时，请缩短消息后重试。');
    }
    if (error instanceof AssistantError || error instanceof ServiceUnavailable) throw error;
    throw await services.unavailableState('ai');
  } finally {
    release();
  }
}

function respond(handler) {
  return async function answer(text, context) {
    const { signal, isCurrent } = context;
    if (text.length > inputLimit || text.includes('\0')) {
      return `请发送不超过 ${inputLimit} 个字符的文字消息。`;
    }
    try {
      if (signal.aborted || !isCurrent()) return;
      return await handler(text, context);
    } catch (error) {
      if (signal.aborted || !isCurrent()) return;
      if (error instanceof ServiceUnavailable) {
        const details = error.details(true);
        if (details.service.canStart) return `请在网页「服务管理」开启${details.service.name}后重试。`;
        return details.error;
      }
      if (error instanceof AssistantError || error instanceof ImageError || error instanceof TranslationError ||
          error instanceof BookkeepingError || error instanceof QqImageError) {
        return error.message;
      }
      console.warn('QQ assistant failed:', error.code || error.name);
      return '本地服务处理失败，请稍后重试。';
    }
  };
}

export function createQqAssistant({ services, translate, transcribe, listImageModels, startImageJob, lottery }, request = fetch) {
  const translateScreenshot = createQqScreenshotTranslator(transcribe, translate, request);
  return respond(async (text, context) => {
    const { signal, isCurrent, notify } = context;
    if (isQqHelpCommand(text)) return [assistantHelp, bookkeepingMenu, notificationHelp].join('\n\n');
    const screenshotReply = await translateScreenshot(text, context);
    if (screenshotReply || !isCurrent()) return screenshotReply;
    if (!text) return '请发送文字消息。';
    const lotteryCommand = lotteryCommandPattern.exec(text);
    if (lotteryCommand && lottery) return lottery(lotteryCommand, signal);
    const imageCommand = imageCommandPattern.exec(text);
    if (imageCommand && !imageCommand[1].trim()) return '请输入图片描述，例如「生图 一只坐在窗边的橘猫」。';
    const { models } = await listImageModels();
    signal.throwIfAborted();
    if (!isCurrent()) return;
    const textModels = models.filter(model => !model.reference);
    const plan = imageCommand ? { action: 'image', prompt: imageCommand[1].trim() } : await askModel(services, request, [
      { role: 'system', content: instructions(textModels) }, { role: 'user', content: text }
    ], planSchema, signal);
    signal.throwIfAborted();
    if (!isCurrent()) return;
    if (plan?.action === 'chat' && typeof plan.reply === 'string' && plan.reply.trim()) {
      return plan.reply.trim();
    }
    if (plan?.action === 'translate') {
      if (typeof plan.text !== 'string' || !plan.text.trim() || !text.includes(plan.text)) {
        throw new AssistantError('请用引号标出要翻译的原文，再发送一次。');
      }
      return await translate({ text: plan.text, target: plan.target }, signal);
    }
    if (plan?.action === 'image') {
      const model = plan.model ?? textModels[0]?.id;
      if (!textModels.some(option => option.id === model)) {
        const available = textModels.map(option => option.name).join('、');
        throw new AssistantError(available ? `请选择已安装的文生图模型（${available}）。` : '当前没有已安装的文生图模型。');
      }
      const job = await startImageJob({
        prompt: plan.prompt, model, width: plan.width ?? undefined, height: plan.height ?? undefined,
        autoTranslate: plan.autoTranslate ?? undefined
      }, {
        onComplete({ id, state, elapsedMs, error }, png) {
          if (state === 'succeeded') notify(`生图任务 #${id} 已完成，用时 ${Math.round(elapsedMs / 1000)} 秒。`, png);
          else if (state === 'canceled') notify(`生图任务 #${id} 已取消。`);
          else notify(`生图任务 #${id} 失败。${error}`);
        }
      });
      const status = job.state === 'queued' ? `已排队，当前第 ${job.queuePosition} 位` : '已提交';
      return `生图任务 #${job.id} ${status}，完成后会把图片发到这里。`;
    }
    throw new AssistantError('本地模型未能识别请求，请明确写出要做的事。');
  });
}

export function createQqBookkeepingAssistant({ services, bookkeeping }, request = fetch) {
  return respond(async (text, context) => {
    if (isQqHelpCommand(text)) return [bookkeepingMenu, assistantHelp, notificationHelp].join('\n\n');
    if (!bookkeeping) return 'QQ 记账服务尚未配置。';
    try {
      return await bookkeeping(text, context, (messages, schema) => askModel(services, request, messages, schema, context.signal, true));
    } catch (error) {
      if (context.attachments?.length || !(error instanceof UnrecognizedModelOutput)) throw error;
      return `${error.message}\n\n${bookkeepingHelp}`;
    }
  });
}
