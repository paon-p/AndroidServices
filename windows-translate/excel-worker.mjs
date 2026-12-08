import { createInterface } from 'node:readline';
import { createEngine, detectVulkanGpu } from './engine.mjs';
import { languages } from './translation-input.mjs';

const probeOnly = process.argv.includes('--gpu-info');
const useGpu = process.argv.includes('--gpu');
const gpu = probeOnly || useGpu ? await detectVulkanGpu() : null;
if (probeOnly) {
  console.log(JSON.stringify(gpu && { name: gpu.name }));
} else if (useGpu && !gpu) {
  console.log(JSON.stringify({ error: '未检测到可用的 Vulkan GPU。请检查驱动和 GPU 运行包，或关闭 GPU 加速。' }));
  process.exitCode = 1;
} else {
  await serve(gpu);
}

async function serve(gpu) {
  const engine = createEngine({ gpu });
  const controller = new AbortController();
  const input = createInterface({ input: process.stdin });
  input.once('close', () => controller.abort());

  try {
    console.log(JSON.stringify({ languages: languages.map(({ id }) => id), gpu: gpu?.name }));
    for await (const line of input) {
      try {
        const { text, target } = JSON.parse(line);
        const translated = await engine.translate(text, target, false, controller.signal);
        console.log(JSON.stringify({ text: translated }));
      } catch (error) {
        if (controller.signal.aborted) break;
        console.log(JSON.stringify({ error: error.message }));
      }
    }
  } finally {
    await engine.close();
  }
}
