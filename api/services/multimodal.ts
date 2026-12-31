import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { createOpenAI } from './llmClient.js';
import { getModel } from './analysis/llm.js';
import { errorMessage } from './errors.js';
import { normalizeText } from './chunking.js';

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

interface OcrSubprocessResult {
  text: string;
  words: Array<{ text: string; bbox: { x0: number; y0: number; x1: number; y1: number } }>;
}

/** OCR 子进程脚本路径（同目录 ocrWorker.ts） */
function findOcrWorkerPath(): string {
  // 开发态（tsx 直接跑 .ts）：直接指向同目录的 .ts 文件
  const sameDir = path.dirname(fileURLToPath(import.meta.url));
  const tsPath = path.join(sameDir, 'ocrWorker.ts');
  if (fs.existsSync(tsPath)) return tsPath;
  // 打包产物 .js 同目录
  return path.join(sameDir, 'ocrWorker.js');
}

/**
 * 在独立子进程里跑 Tesseract OCR。
 *
 * 为什么要隔离子进程：超长图（约 6 万像素高）会让 tesseract 的 WASM
 * 抛 `RuntimeError: null function or function signature mismatch`，
 * 且该异常发生在 Worker 线程里 catch 不住，会直接打挂整个 Node 进程。
 * 子进程崩了只会返回非零退出码，这里捕获后降级，不影响服务。
 */
function runOcrInSubprocess(imageInput: string): Promise<OcrSubprocessResult> {
  return new Promise((resolve, reject) => {
    const worker = findOcrWorkerPath();
    // 图片输入可能很长（data URI 几十 KB），从 stdin 传；但简单起见走参数会超命令行长度，
    // 实际图片已通过 data URI 或文件路径传进来，我们直接用文件路径写临时文件传给子进程
    let arg = imageInput;
    let tmpFile = '';
    if (imageInput.startsWith('data:')) {
      // 把 data URI 写到临时文件，避免命令行参数过长
      try {
        const m = /^data:([^;]+);base64,(.+)$/.exec(imageInput);
        const ext = m?.[1]?.includes('png') ? '.png' : m?.[1]?.includes('webp') ? '.webp' : '.jpg';
        tmpFile = path.join(os.tmpdir(), `ocr-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
        fs.writeFileSync(tmpFile, Buffer.from(m ? m[2] : '', 'base64'));
        arg = tmpFile;
      } catch {
        /* 写临时文件失败，仍用原输入 */
      }
    }

    const child = spawn(process.execPath, ['--import', 'tsx', worker, arg], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout?.on('data', d => { out += String(d); });
    child.stderr?.on('data', d => { err += String(d); });
    child.on('error', e => {
      if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* 忽略 */ } }
      reject(new Error(`OCR 子进程启动失败: ${e.message}`));
    });
    child.on('close', code => {
      if (tmpFile) { try { fs.unlinkSync(tmpFile); } catch { /* 忽略 */ } }
      // 崩了：非零退出码
      if (code !== 0) {
        reject(new Error(`OCR 子进程异常退出（code=${code}）: ${err.slice(0, 200)}`));
        return;
      }
      try {
        const parsed = JSON.parse(out) as OcrSubprocessResult & { error?: string };
        if (parsed.error) {
          reject(new Error(parsed.error));
          return;
        }
        resolve({ text: parsed.text || '', words: parsed.words || [] });
      } catch {
        reject(new Error(`OCR 子进程输出解析失败: ${out.slice(0, 120)}`));
      }
    });
  });
}

interface ImageDimensions { width: number; height: number }

function probeImageDimensions(filePath: string): Promise<ImageDimensions | null> {
  return new Promise(resolve => {
    const child = spawn(ffmpegInstaller.path, ['-hide_banner', '-i', filePath, '-frames:v', '1', '-f', 'null', os.devNull], { windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); resolve(null); }, 10_000);
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      const match = stderr.match(/[\s,](\d{2,6})x(\d{2,7})(?:\s|\[|,)/);
      resolve(match ? { width: Number(match[1]), height: Number(match[2]) } : null);
    });
  });
}

/** 超长聊天截图分段 OCR；重叠 300px，降低聊天文字被切断的概率。 */
async function ocrTallImageInSlices(filePath: string): Promise<string> {
  const dimensions = await probeImageDimensions(filePath);
  if (!dimensions || dimensions.height <= 8000) return '';
  const sliceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guanlan-ocr-slices-'));
  try {
    const step = 3200;
    const sliceHeight = 3500;
    const count = Math.ceil(dimensions.height / step);
    if (count > 30) throw new Error(`超长图片超过分段上限（${dimensions.height}px）`);

    // 分段 OCR 相互独立，可以并行跑：串行 19 段约 5 分钟，并行（4 并发）约 1 分钟。
    // 每个子进程里 tesseract 都要占内存，限制并发数别把 2G 的服务器打满。
    const results = new Array<string>(count).fill('');
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const index = cursor++;
        if (index >= count) return;
        const y = Math.min(index * step, Math.max(0, dimensions.height - sliceHeight));
        const height = Math.min(sliceHeight, dimensions.height - y);
        const slicePath = path.join(sliceDir, `slice-${String(index).padStart(3, '0')}.jpg`);
        await new Promise<void>((resolve, reject) => {
          const child = spawn(ffmpegInstaller.path, ['-y', '-loglevel', 'error', '-i', filePath,
            '-vf', `crop=iw:${height}:0:${y}`, '-frames:v', '1', '-update', '1', slicePath], { windowsHide: true });
          let stderr = '';
          child.stderr.on('data', chunk => { stderr += String(chunk); });
          child.on('error', reject);
          child.on('close', code => code === 0 ? resolve() : reject(new Error(`图片分段失败: ${stderr.slice(0, 300)}`)));
        });
        const data = await runOcrInSubprocess(slicePath);
        const text = reconstructOcrText(data);
        // 按原顺序写回结果，保证拼接出来的段落顺序正确
        if (text) results[index] = `[图片第 ${index + 1} 段]\n${text}`;
      }
    };
    const concurrency = Math.min(4, count);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return results.filter(Boolean).join('\n');
  } finally {
    fs.rmSync(sliceDir, { recursive: true, force: true });
  }
}

/**
 * 抽取 PDF 内嵌的 JPEG 图片（2026-12-31，对照实验结论：这批资料的关键信息在聊天截图里，
 * pdf-parse 纯文字读不到——「小黑板四个字」在图片中）。
 *
 * 实现：在字节流里找 JPEG 起止标记（FFD8 ... FFD9）。PDF 里图片以 DCTDecode 流存储，
 * 字节仍是合法 JPEG。只取完整的（有起止标记的），解码失败的由调用方兜底。
 * @returns 图片 Buffer 列表
 */
function extractPdfImages(filePath: string): Buffer[] {
  try {
    const buf = fs.readFileSync(filePath);
    const images: Buffer[] = [];
    const starts: number[] = [];
    for (let i = 0; i < buf.length - 2; i++) {
      if (buf[i] === 0xFF && buf[i + 1] === 0xD8 && buf[i + 2] === 0xFF) starts.push(i);
    }
    for (const st of starts) {
      let end = -1;
      for (let i = st + 2; i < buf.length - 1; i++) {
        if (buf[i] === 0xFF && buf[i + 1] === 0xD9) { end = i + 2; break; }
      }
      if (end > st + 100) images.push(buf.subarray(st, end));
    }
    return images;
  } catch (err) {
    console.warn('[pdf] 内嵌图片抽取失败（不影响文字解析）:', errorMessage(err));
    return [];
  }
}

/** 把每张图交给视觉模型转录（附带轻量说明，控制 token） */
async function transcribePdfImages(images: Buffer[]): Promise<string[]> {
  const out: string[] = [];
  let i = 0;
  for (const img of images) {
    i++;
    try {
      const uri = `data:image/jpeg;base64,${img.toString('base64')}`;
      const openai = getOpenAI();
      const response = await openai.chat.completions.create({
        model: getModel(),
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '完整转录这张图里的所有文字（含聊天截图逐条对话、标注、标题）。只输出转录内容，不要评论。' },
            { type: 'image_url', image_url: { url: uri, detail: 'high' } },
          ],
        }],
        max_tokens: 1200,
      });
      const text = response.choices[0]?.message?.content?.trim();
      if (text) out.push(`[PDF 内嵌图 ${i} 转录]\n${text}`);
    } catch (err) {
      console.warn(`[pdf] 内嵌图 ${i} 视觉转录失败（继续下一张）:`, errorMessage(err));
    }
  }
  return out;
}

async function parsePdf(filePath: string): Promise<{ text: string; numpages: number }> {
  const { PDFParse } = await import('pdf-parse');
  const dataBuffer = fs.readFileSync(filePath);
  const parser = new PDFParse({ data: dataBuffer });
  try {
    const result = await parser.getText();
    return { text: result.text, numpages: result.total };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

// 统一走 llmClient（key 池 + 超时默认值集中管理，不再各自复制）
function getOpenAI() {
  return createOpenAI();
}

export type MaterialType = 'video' | 'audio' | 'image' | 'text' | 'pdf';

export interface ProcessedMaterial {
  id: string;
  content: string;
  summary?: string;
  metadata: Record<string, unknown>;
}

/** 把文件路径或 data URI / base64 统一转成可直接交给视觉模型的 data URI */
function toDataUri(input: string): string {
  if (input.startsWith('data:')) return input;
  // 传入的是文件路径：读取文件并推断 MIME
  if (fs.existsSync(input)) {
    const ext = path.extname(input).toLowerCase().replace('.', '') || 'jpeg';
    const mime = ext === 'jpg' ? 'jpeg' : ext;
    const base64 = fs.readFileSync(input).toString('base64');
    return `data:image/${mime};base64,${base64}`;
  }
  // 裸 base64（聊天路由可能直接传）
  return `data:image/jpeg;base64,${input}`;
}

/* ------------------------------------------------------------------ */
/* OCR 文本重建：坐标聚类 → 行合并 → 噪声过滤 → 缩进还原层级            */
/* 对思维导图/脑图类图片尤其关键：默认 text 输出会打散结构、混入状态栏噪声 */
/* ------------------------------------------------------------------ */

interface OcrWord {
  text: string;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

/** 词拼接：中英文之间留空格，CJK 字符之间去空格 */
function joinWords(words: string[]): string {
  return words
    .join(' ')
    .replace(/([\u4e00-\u9fff\u3400-\u4dbf])\s+(?=[\u4e00-\u9fff\u3400-\u4dbf])/g, '$1')
    .replace(/([\u4e00-\u9fff\u3400-\u4dbf])\s+(?=[，。：；！？、）】」])/g, '$1')
    .replace(/([（【「])\s+(?=[\u4e00-\u9fff\u3400-\u4dbf])/g, '$1')
    .trim();
}

/** 行是否有意义：至少含一个 CJK 字符，或 3 个以上的字母数字 */
function isMeaningfulLine(text: string): boolean {
  if (CJK_RE.test(text)) return true;
  return (text.match(/[a-zA-Z0-9]/g) || []).length >= 3;
}

/**
 * 从 tesseract 结构化结果重建文本。
 * 行内按 x 排序、行间按 y 排序；按行首 x 坐标聚类出缩进层级，
 * 还原思维导图/大纲的树状结构，并过滤状态栏等纯符号噪声行。
 */
export function reconstructOcrText(data: { words?: OcrWord[]; text?: string }): string {
  const words = (data.words || []).filter(w => w.text && w.text.trim());
  if (words.length === 0) {
    return (data.text || '').trim();
  }

  const avgH = words.reduce((s, w) => s + (w.bbox.y1 - w.bbox.y0), 0) / words.length || 10;

  // 1. 按 y 中心聚类成行
  const sorted = words
    .map(w => ({ ...w, cy: (w.bbox.y0 + w.bbox.y1) / 2 }))
    .sort((a, b) => a.cy - b.cy);
  const lineWords: Array<Array<OcrWord & { cy: number }>> = [];
  for (const w of sorted) {
    const last = lineWords[lineWords.length - 1];
    const lastCy = last ? last.reduce((s, x) => s + x.cy, 0) / last.length : -1e9;
    if (last && Math.abs(w.cy - lastCy) < avgH * 0.7) {
      last.push(w);
    } else {
      lineWords.push([w]);
    }
  }

  // 2. 行内 x 排序拼接 + 噪声过滤
  const lines = lineWords
    .map(ws => {
      ws.sort((a, b) => a.bbox.x0 - b.bbox.x0);
      return {
        x0: Math.min(...ws.map(w => w.bbox.x0)),
        y0: Math.min(...ws.map(w => w.bbox.y0)),
        text: joinWords(ws.map(w => w.text)),
      };
    })
    .filter(l => isMeaningfulLine(l.text))
    .sort((a, b) => a.y0 - b.y0);

  if (lines.length === 0) return '';

  // 3. 行首 x 聚类为缩进层级（树形还原）
  //    阈值取 max(60px, 3 倍平均字高)：兼容脑图节点内边距抖动，
  //    超宽间距才视为新一級；层级超 6 级时并归到末级，避免碎片化
  const uniqX = Array.from(new Set(lines.map(l => l.x0))).sort((a, b) => a - b);
  const mergeGap = Math.max(60, avgH * 3);
  const xGroups: number[][] = [];
  for (const x of uniqX) {
    const group = xGroups[xGroups.length - 1];
    if (group && x - group[group.length - 1] <= mergeGap) {
      group.push(x);
    } else {
      xGroups.push([x]);
    }
  }
  const depthOf = (x: number): number => {
    const idx = xGroups.findIndex(g => x >= g[0] - 1 && x <= g[g.length - 1] + 1);
    return Math.min(Math.max(0, idx), 5);
  };
  const useIndent = xGroups.length > 1;

  // 4. 树形输出：按 y 顺序，深度缩进 + 分支符
  return lines
    .map(l => {
      if (!useIndent) return l.text;
      const d = depthOf(l.x0);
      return '  '.repeat(d) + (d > 0 ? '├─ ' : '') + l.text;
    })
    .join('\n');
}

/**
 * 图片理解：Vision 优先、本地 OCR 兜底。
 *
 * 统一接受「文件路径 / data URI / 裸 base64」三种输入，
 * 图片上传与视频抽帧走同一条链路。
 */
export async function analyzeImage(imageData: string, prompt: string): Promise<string> {
  const uri = toDataUri(imageData);

  // 1) 视觉模型优先（能理解画面，不只是文字）
  try {
    const openai = getOpenAI();
    const response = await openai.chat.completions.create({
      model: getModel(),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: uri, detail: 'high' } },
          ],
        },
      ],
      max_tokens: 1500,
    });
    const text = response.choices[0]?.message?.content?.trim();
    if (text) return text;
  } catch (error) {
    console.warn('Vision 分析失败，降级为本地 OCR:', errorMessage(error, String(error)));
  }

  // 2) 兜底：Tesseract OCR（Vision 失败/无 Key/403 授权不足时都能拿到文字内容）
  //    放在独立子进程里跑：超长图会让 tesseract 的 WASM 崩掉（RuntimeError），
  //    那个异常 catch 不住，会直接打挂整个 Node 进程。
  let ocrText = '';
  try {
    const ocrData = await runOcrInSubprocess(uri);
    ocrText = reconstructOcrText(ocrData);
    if (ocrText) return `图片文字内容：\n${ocrText}`;
  } catch (error) {
    console.warn('整图 OCR 失败，尝试超长图分段识别:', errorMessage(error, String(error)));
  }
  if (!ocrText && fs.existsSync(imageData)) {
    try {
      ocrText = await ocrTallImageInSlices(imageData);
      if (ocrText) return `图片文字内容：\n${ocrText}`;
    } catch (error) {
      console.error('分段 OCR 也失败:', errorMessage(error, String(error)));
    }
  }

  // 3) 两路都失败：抛出可读的中文原因，而不是返回「[图片分析失败]」让上游误以为成功
  throw new Error('图片识别失败：视觉模型调用失败且本地 OCR 未提取到文字（图片可能不含可识别文字）');
}

/** 用 ffmpeg 提取音轨为临时 mp3（失败返回 null，不影响视频处理主流程） */
function extractAudioTrack(videoPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const out = path.join(os.tmpdir(), `watchlan-audio-${Date.now()}.mp3`);
    ffmpeg(videoPath)
      .noVideo()
      .audioCodec('libmp3lame')
      .audioBitrate('64k')
      .on('end', () => resolve(out))
      .on('error', () => resolve(null))
      .save(out);
  });
}

/** 视频抽帧（带时间点），返回 [{file, timeSec}] */
function extractFrames(videoPath: string, framesDir: string, count: number): Promise<Array<{ file: string; timeSec: number }>> {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(videoPath, (_, probe) => {
      const duration = Number(probe?.format?.duration) || 0;
      ffmpeg(videoPath)
        .on('end', () => {
          const files = fs
            .readdirSync(framesDir)
            .filter(f => f.endsWith('.jpg'))
            .sort();
          // ffmpeg screenshots 按均匀间隔抽帧；用视频时长均匀估算每个帧的时间点
          const frames = files.slice(0, count).map((f, i) => ({
            file: path.join(framesDir, f),
            timeSec: duration > 0 ? (duration * i) / Math.max(files.length, 1) : i,
          }));
          resolve(frames);
        })
        .on('error', reject)
        .screenshots({
          count,
          folder: framesDir,
          size: '640x480',
          filename: 'frame-%i.jpg',
        });
    });
  });
}

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export async function processVideo(
  filePath: string,
  options?: { maxFrames?: number }
): Promise<ProcessedMaterial> {
  const maxFrames = options?.maxFrames || 10;
  const framesDir = path.join(process.cwd(), 'uploads', 'frames', path.basename(filePath, path.extname(filePath)));

  if (!fs.existsSync(framesDir)) {
    fs.mkdirSync(framesDir, { recursive: true });
  }

  const frames = await extractFrames(filePath, framesDir, maxFrames);

  // 音轨转写（口播类资料的核心信息；无音轨/失败时降级）
  let transcript = '';
  const audioPath = await extractAudioTrack(filePath);
  if (audioPath) {
    try {
      const openai = getOpenAI();
      const transcription = await openai.audio.transcriptions.create({
        file: fs.createReadStream(audioPath),
        model: 'whisper-1',
      });
      transcript = transcription.text?.trim() || '';
    } catch (error) {
      console.warn('视频音轨转写失败，仅使用画面帧:', errorMessage(error, String(error)));
    } finally {
      fs.rmSync(audioPath, { force: true });
    }
  }

  // 抽帧理解（带时间戳）；单帧识别失败不阻断整个视频，降级为跳过该帧
  const frameLines: string[] = [];
  for (const frame of frames) {
    try {
      const analysis = await analyzeImage(
        frame.file,
        '这是视频的一帧，请用一两句话描述画面中的关键内容（人物/动作/文字/场景）'
      );
      frameLines.push(`[${formatTime(frame.timeSec)}] 画面：${analysis}`);
    } catch (error) {
      console.warn(`第 ${frame.timeSec}s 帧识别失败，跳过:`, errorMessage(error, String(error)));
    }
  }

  const sections: string[] = [];
  if (transcript) sections.push(`## 口播转写\n${transcript}`);
  if (frameLines.length > 0) sections.push(`## 画面时间轴\n${frameLines.join('\n')}`);
  const content = sections.join('\n\n');

  const summary = await summarizeContent(
    content,
    '这是一段视频的多个关键帧与口播转写，请提取主要信息和主题'
  );

  return {
    id: path.basename(filePath),
    content,
    summary,
    metadata: { type: 'video', frameCount: frames.length, hasAudio: Boolean(transcript) },
  };
}

export async function processAudio(filePath: string): Promise<ProcessedMaterial> {
  const openai = getOpenAI();

  const transcription = await openai.audio.transcriptions.create({
    file: fs.createReadStream(filePath),
    model: 'whisper-1',
  });

  const summary = await summarizeContent(
    transcription.text,
    '请总结这段语音的主要内容'
  );

  return {
    id: path.basename(filePath),
    content: transcription.text,
    summary,
    metadata: { type: 'audio', duration: 'unknown' },
  };
}

export async function processImage(filePath: string): Promise<ProcessedMaterial> {
  // analyzeImage 已在内部做 Vision 优先、OCR 兜底；这里的 summary 只是锦上添花，
  // 它失败（如模型 403/无 Key）不该让已经拿到的 OCR 文本作废。
  const description = await analyzeImage(
    filePath,
    '请描述这张图片的内容，并完整转录其中出现的文字（若有）'
  );

  let summary: string | undefined;
  try {
    summary = await summarizeContent(description, '请总结这张图片的内容');
  } catch (error) {
    console.warn('图片摘要生成失败，保留识别原文:', errorMessage(error, String(error)));
    summary = description.slice(0, 200);
  }

  return {
    id: path.basename(filePath),
    content: description,
    summary,
    metadata: { type: 'image' },
  };
}

export async function processPdf(filePath: string): Promise<ProcessedMaterial> {
  const data = await parsePdf(filePath);

  // 只归一化多余空白，保留段落换行，避免把全文压成一行丢失结构
  let cleanContent = normalizeText(data.text);

  // ★ 2026-12-31 对照实验结论：这批资料的关键信息在聊天截图/黑板图里，
  // pdf-parse 纯文字读不到（「小黑板四个字」在图片中）。
  // 所以：抽取 PDF 内嵌图片 → 视觉模型逐张转录 → 拼进 content。
  // 失败不影响文字部分（尽力而为）。
  let imageNotes: string[] = [];
  try {
    const images = extractPdfImages(filePath);
    if (images.length > 0) {
      imageNotes = await transcribePdfImages(images);
      if (imageNotes.length > 0) {
        cleanContent += '\n\n【图片资料（视觉转录，正文中的图/聊天截图）】\n' + imageNotes.join('\n\n');
      }
    }
  } catch (err) {
    console.warn('[pdf] 内嵌图处理失败，仅保留文字:', errorMessage(err));
  }

  if (!cleanContent) {
    return {
      id: path.basename(filePath),
      content: '',
      summary: '该 PDF 未提取到文本（可能是扫描件/图片型 PDF）',
      metadata: { type: 'pdf', pageCount: data.numpages, empty: true },
    };
  }

  let summary: string | undefined;
  try {
    summary = await summarizeContent(
      cleanContent,
      '请用简洁的语言总结这份PDF文档的主要内容'
    );
  } catch (error) {
    console.warn('PDF 摘要生成失败，保留提取原文:', errorMessage(error, String(error)));
    summary = cleanContent.slice(0, 200);
  }

  return {
    id: path.basename(filePath),
    content: cleanContent,
    summary,
    metadata: { type: 'pdf', pageCount: data.numpages, imageCount: imageNotes.length },
  };
}

export async function processText(filePath: string): Promise<ProcessedMaterial> {
  const content = fs.readFileSync(filePath, 'utf-8');
  const cleanContent = normalizeText(
    content.replace(/<[^>]*>/g, ' ')
  );

  // 摘要失败（模型 403/无 Key/超时）不阻断：保留正文就能后续检索，摘要降级为正文开头
  let summary: string | undefined;
  try {
    summary = await summarizeContent(
      cleanContent,
      '请用简洁的语言总结这段文本的主要内容'
    );
  } catch (error) {
    console.warn('文本摘要生成失败，保留原文:', errorMessage(error, String(error)));
    summary = cleanContent.slice(0, 200);
  }

  return {
    id: path.basename(filePath),
    content: cleanContent,
    summary,
    metadata: { type: 'text', length: cleanContent.length },
  };
}

/** 单次总结的输入上限（约 4000 字） */
const SUMMARY_CHUNK_CHARS = 4000;

/** 对一段文本做一次 LLM 总结 */
async function summarizeOnce(content: string, prompt: string): Promise<string> {
  const openai = getOpenAI();

  const response = await openai.chat.completions.create({
    model: getModel(),
    messages: [
      {
        role: 'system',
        content: '你是一个内容总结专家，请用简洁清晰的语言总结用户提供的文本。',
      },
      {
        role: 'user',
        content: `${prompt}\n\n内容：${content}`,
      },
    ],
    max_tokens: 1000,
  });

  return response.choices[0].message.content || '';
}

/**
 * 长内容总结：超过单次上限时先分段摘要再多段合并（map-reduce），
 * 避免只总结到开头 4000 字。
 */
export async function summarizeContent(content: string, prompt: string): Promise<string> {
  const text = content.trim();
  if (!text) return '';

  if (text.length <= SUMMARY_CHUNK_CHARS) {
    return summarizeOnce(text, prompt);
  }

  // map：分段摘要
  const partials: string[] = [];
  for (let i = 0; i < text.length; i += SUMMARY_CHUNK_CHARS) {
    const piece = text.slice(i, i + SUMMARY_CHUNK_CHARS);
    partials.push(await summarizeOnce(piece, '请用简洁的语言总结以下片段的主要内容'));
  }

  // reduce：合并分段摘要
  const merged = partials.join('\n\n');
  return summarizeOnce(
    merged.length > SUMMARY_CHUNK_CHARS ? merged.slice(0, SUMMARY_CHUNK_CHARS) : merged,
    prompt
  );
}
