/**
 * OCR 子进程入口
 *
 * 为什么单独开子进程：tesseract.js 的 WASM 在遇到超长图（如 902×59968）
 * 时会抛 RuntimeError: null function or function signature mismatch，
 * 且这个异常发生在 Worker 线程里、catch 不住，会直接把整个 Node 进程打挂。
 *
 * 把它放进独立子进程：崩了只影响子进程，主进程捕获退出码后降级处理。
 *
 * 用法：node tsx api/services/ocrWorker.ts <图片路径或 data URI>
 * 输出：stdout 打印 OCR 文本（单行 JSON：{ text })
 */
import Tesseract from 'tesseract.js';

async function main(): Promise<void> {
  const input = process.argv[2];
  if (!input) {
    process.stdout.write(JSON.stringify({ text: '' }));
    process.exit(0);
  }
  try {
    const result = await Tesseract.recognize(input, 'chi_sim+eng', { logger: () => {} });
    // 主进程会用 reconstructOcrText 按 words 坐标重建结构，所以把 words 一并带回去
    const data = result.data as { text?: string; words?: Array<{ text: string; bbox: { x0: number; y0: number; x1: number; y1: number } }> };
    process.stdout.write(JSON.stringify({ text: data.text || '', words: data.words || [] }));
  } catch (e) {
    process.stdout.write(JSON.stringify({ text: '', words: [], error: String(e) }));
  }
  process.exit(0);
}

main();
