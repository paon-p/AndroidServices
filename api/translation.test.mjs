import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createTranslator, translationOptions } from './translation.mjs';

let root;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'android-translation-'));
  const directory = path.join(root, 'data/models/hy-mt2');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'Hy-MT2-1.8B-Q4_K_M.gguf'), 'fixture');
});

after(() => rm(root, { recursive: true, force: true }));

test('the chosen target language is passed to the model and the translation is returned', async () => {
  const text = 'Good morning.\nSee you tomorrow.';
  const translated = 'おはようございます。\nまた明日。';
  const translator = createTranslator(root, async bytes => bytes === 2 * 1024 ** 3, {
    async execute(command, args) {
      assert.equal(command, 'nice');
      assert.equal(args[args.indexOf('--prompt') + 1], `将以下文本翻译成日语，只输出译文：\n\n${text}`);
      return { stdout: `${translated} [end of text]\n\n` };
    }
  });
  assert.equal(await translator.translate({ text, target: 'ja' }, new AbortController().signal), translated);
});

test('invalid text and target languages fail before memory reclamation', async () => {
  const translator = createTranslator(root, async () => assert.fail('Unexpected memory check'));
  for (const input of [
    null,
    { text: '   ', target: 'en' },
    { text: 'A'.repeat(translationOptions.maxLength + 1), target: 'en' },
    { text: 'hello\0', target: 'en' },
    { text: 'hello', target: 'constructor' }
  ]) {
    await assert.rejects(translator.translate(input, new AbortController().signal), { status: 400 });
    assert.equal(translator.isBusy(), false);
  }
});

test('concurrent requests share a single slot and a cancelled request can be retried', async () => {
  const started = Promise.withResolvers();
  let launches = 0;
  const translator = createTranslator(root, async () => true, {
    async execute(_command, _args, { signal }) {
      if (++launches === 1) {
        const interrupted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        started.resolve();
        await interrupted;
        signal.throwIfAborted();
      }
      return { stdout: '早上好。 [end of text]\n' };
    }
  });
  const input = { text: 'Good morning.', target: 'zh' };
  const controller = new AbortController();
  const pending = translator.translate(input, controller.signal);
  await started.promise;
  assert.equal(translator.isBusy(), true);
  await assert.rejects(translator.translate(input, new AbortController().signal), { status: 429 });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(translator.isBusy(), false);
  assert.equal(await translator.translate(input, new AbortController().signal), '早上好。');
});
