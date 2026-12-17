import path from 'path';
import fs from 'fs';
import os from 'os';
import ffmpeg from 'fluent-ffmpeg';
import { default as Tesseract } from 'tesseract.js';
import { default as OpenAI } from 'openai';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { getLlmOverride } from './llmContext.js';
import { errorMessage } from './errors.js';
import { normalizeText } from './chunking.js';

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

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

function getOpenAI() {
  const override = getLlmOverride();
  return new OpenAI({
    apiKey: override.apiKey || process.env.OPENAI_API_KEY,
    baseURL: override.baseURL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    // 识图是单次调用，超时可稍短，避免卡住整条分析链
    timeout: Number(process.env.LLM_TIMEOUT_MS) || 90_000,
    maxRetries: 1,
  });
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
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: uri, detail: 'low' } },
          ],
        },
      ],
      max_tokens: 500,
    });
    const text = response.choices[0]?.message?.content?.trim();
    if (text) return text;
  } catch (error) {
    console.warn('Vision 分析失败，降级为本地 OCR:', errorMessage(error, String(error)));
  }

  // 2) 兜底：Tesseract OCR（Vision 失败/无 Key/403 授权不足时都能拿到文字内容）
  try {
    const result = await Tesseract.recognize(uri, 'chi_sim+eng', { logger: () => {} });
    const ocrText = result.data.text.trim();
    if (ocrText) return `图片文字内容：\n${ocrText}`;
  } catch (error) {
    console.error('OCR 兜底也失败:', errorMessage(error, String(error)));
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
  const cleanContent = normalizeText(data.text);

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
    metadata: { type: 'pdf', pageCount: data.numpages },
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
    model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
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
async function summarizeContent(content: string, prompt: string): Promise<string> {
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
