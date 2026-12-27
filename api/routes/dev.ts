/**
 * 开发者专用接口
 *
 * 仅当请求头 x-dev-key 与环境变量 DEV_KEY 一致时可用。
 * DEV_KEY 未配置时整个路由禁用（不会因为忘配就裸奔）。
 *
 * 目前提供：
 *   POST /api/dev/crawl   带 Cookie 抓网页 → 提取正文 → 入学习库
 */
import express, { type Request, type Response, type NextFunction } from 'express';
import { spawn } from 'node:child_process';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { crawlPage, looksLikeLoginPage, normalizeCookie } from '../services/crawler.js';
import { processPdf, processImage, processAudio, processVideo } from '../services/multimodal.js';
import { addVectors } from '../services/vectorStore.js';
import { chunkText } from '../services/chunking.js';
import { getMaterials, addMaterial, saveMaterials, type Material } from '../data/store.js';
import { errorMessage } from '../services/errors.js';
import { currentOwner, requireOwner } from '../services/ownership.js';
import { saveLlmSecrets, describeSecrets, getLlmSecrets } from '../services/secretStore.js';

const router = express.Router();

/**
 * 开发者鉴权：DEV_KEY 未配置则拒绝一切请求。
 * 另加一层限制：请求必须来自本机 / 内网（127.0.0.1、::1、局域网段），
 * 即使 DEV_KEY 意外泄漏到公网，外网也拿不到开发者接口。
 */
function isPrivateAddress(ip: string): boolean {
  if (!ip) return false;
  const clean = ip.replace(/^::ffff:/, '');
  return (
    clean === '127.0.0.1' || clean === '::1' || clean === 'localhost' ||
    /^10\./.test(clean) || /^192\.168\./.test(clean) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(clean)
  );
}

function requireDevKey(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.DEV_KEY;
  if (!expected) {
    res.status(403).json({ success: false, error: '开发者接口未开启（未配置 DEV_KEY）' });
    return;
  }
  // 本机/内网限制：公网请求一律拒绝（开发者接口只在本机或内网调试用）
  // 优先用 socket 直连地址（最可信）；只有当直连方本身就是内网反代时，
  // 才看 X-Forwarded-For，且取最右侧（由最近一跳反代写入的）那个地址。
  const remote = (req.socket.remoteAddress || req.ip || '').replace(/^::ffff:/, '');
  let client = remote;
  if (isPrivateAddress(remote)) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    if (xff.length > 0) client = xff[xff.length - 1].replace(/^::ffff:/, '');
  }
  const fromPrivate = isPrivateAddress(client);
  if (!fromPrivate) {
    res.status(403).json({ success: false, error: '开发者接口仅限本机/内网访问' });
    return;
  }
  const given = req.headers['x-dev-key'];
  if (typeof given !== 'string') {
    res.status(403).json({ success: false, error: '缺少开发者凭证' });
    return;
  }
  // 定长比较，避免时序侧信道
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(403).json({ success: false, error: '开发者凭证不正确' });
    return;
  }
  next();
}

/** 内容哈希（用于去重） */
function contentHash(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

// 鉴权分两段：全局只校验开发者凭证；
// 归属用户（requireOwner）只挂在「必须落数据到某个用户名下」的业务接口上。
// 配置类接口（/llm-config）只需要开发者凭证即可，方便本机/脚本调用。
router.use(requireDevKey);

/**
 * 抓取网页并入库。
 *
 * body: { url: string, cookie?: string, title?: string }
 * 返回: { material, deduped?, textLength }
 */
/** 资源类型判断：按扩展名 / content-type 归到 pdf | image | audio | video | other */
function classifyResource(name: string, contentType: string): 'pdf' | 'image' | 'audio' | 'video' | 'other' {
  const ext = path.extname(name).toLowerCase();
  const ct = contentType.toLowerCase();
  if (ext === '.pdf' || ct.includes('pdf')) return 'pdf';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic'].includes(ext) || ct.startsWith('image/')) return 'image';
  if (['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.wma'].includes(ext) || ct.startsWith('audio/')) return 'audio';
  if (['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m3u8', '.flv'].includes(ext) || ct.startsWith('video/')) return 'video';
  // 有些直链返回 octet-stream，只能靠扩展名
  return 'other';
}

/** 资源扩展名补全（当 URL 没扩展名时） */
function extensionFor(type: string, ct: string): string {
  const c = ct.toLowerCase();
  if (type === 'pdf') return '.pdf';
  if (type === 'image') {
    if (c.includes('png')) return '.png';
    if (c.includes('gif')) return '.gif';
    if (c.includes('webp')) return '.webp';
    return '.jpg';
  }
  if (type === 'audio') {
    if (c.includes('wav')) return '.wav';
    if (c.includes('mpeg') || c.includes('mp3')) return '.mp3';
    if (c.includes('mp4') || c.includes('m4a')) return '.m4a';
    return '.mp3';
  }
  if (type === 'video') {
    if (c.includes('webm')) return '.webm';
    if (c.includes('quicktime')) return '.mov';
    return '.mp4';
  }
  return '.bin';
}

/**
 * 下载页面里发现的资源（图片 / 音频 / 视频 / PDF）到本地并按类型处理入库。
 *
 * 这些才是真正的正文或课程材料——页面本身往往只有导航/目录文字。
 *   - PDF    → processPdf   提取文本
 *   - 图片   → processImage 视觉识别 + OCR
 *   - 音频   → processAudio 语音转写（Whisper）
 *   - 视频   → processVideo 抽帧 + 音轨转写
 * @param prefixId 用于给本地文件加前缀（传资料 id 前 8 位）
 */
async function downloadHls(resUrl: string, outputFile: string, cookie: string): Promise<void> {
  const headers = [`Referer: ${new URL(resUrl).origin}/`];
  if (cookie) headers.push(`Cookie: ${cookie}`);
  const args = [
    '-y', '-loglevel', 'error',
    '-headers', `${headers.join('\r\n')}\r\n`,
    '-i', resUrl,
    '-c', 'copy', '-bsf:a', 'aac_adtstoasc', outputFile,
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegInstaller.path, args, { windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('HLS 视频下载超时'));
    }, 180_000);
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-4000); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(outputFile) && fs.statSync(outputFile).size > 0) resolve();
      else reject(new Error(`HLS 视频下载超时${stderr ? `?${stderr.trim()}` : ''}`));
    });
  });
}

async function downloadResources(
  resources: string[],
  cookie: string | undefined,
  prefixId: string,
  userId: string,
): Promise<Array<{ url: string; file: string; type: string; size: number; materialId?: string; error?: string }>> {
  const downloaded: Array<{ url: string; file: string; type: string; size: number; materialId?: string; error?: string }> = [];
  const crawlDir = path.join(process.cwd(), 'uploads', 'crawled');
  if (!fs.existsSync(crawlDir)) fs.mkdirSync(crawlDir, { recursive: true });
  const normalizedCookie = normalizeCookie(cookie);

  const MAX_RESOURCES = 30;
  const limited = [...new Set(resources)].slice(0, MAX_RESOURCES);
  if (resources.length > MAX_RESOURCES) {
    console.warn(`[dev/crawl] 发现 ${resources.length} 个资源，仅处理前 ${MAX_RESOURCES} 个`);
  }

  for (const resUrl of limited) {
    try {
      const parsedResource = new URL(resUrl);
      if (parsedResource.protocol !== 'http:' && parsedResource.protocol !== 'https:') continue;
      const r = await fetch(resUrl, {
        headers: {
          Cookie: normalizedCookie,
          'User-Agent': 'Mozilla/5.0',
          Referer: `${parsedResource.origin}/`,
        },
        redirect: 'follow',
      });
      if (!r.ok) throw new Error(`资源下载失败 HTTP ${r.status}`);
      let ct = r.headers.get('content-type') || '';
      let name = 'resource';
      try {
        const u = new URL(resUrl);
        const fu = u.searchParams.get('file_url');
        name = fu ? path.basename(decodeURIComponent(fu)) : path.basename(decodeURIComponent(u.pathname));
      } catch { /* 忽略 */ }
      if (!name || name === '/') name = 'resource';

      let kind = classifyResource(name, ct);
      const isHls = /\.m3u8$/i.test(name) || /mpegurl/i.test(ct);
      if (/text\/html/i.test(ct)) {
        const body = await r.text();
        if (looksLikeLoginPage(r.url || resUrl, body)) throw new Error('资源地址跳转到了登录页，请更新 Cookie');
        throw new Error('资源地址返回 HTML，而不是可下载的媒体文件');
      }

      let buf: Buffer;
      if (!path.extname(name)) name += extensionFor(kind, ct);
      if (isHls) {
        name = name.replace(/\.m3u8$/i, '') || 'video';
        if (!/\.mp4$/i.test(name)) name += '.mp4';
        kind = 'video';
        ct = 'video/mp4';
      }
      const safeName = name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'resource';
      const localFile = path.join(crawlDir, `${prefixId}-${safeName}`);
      if (isHls) {
        await downloadHls(resUrl, localFile, normalizedCookie);
        buf = fs.readFileSync(localFile);
      } else {
        buf = Buffer.from(await r.arrayBuffer());
        fs.writeFileSync(localFile, buf);
      }

      const entry: { url: string; file: string; type: string; size: number; materialId?: string; error?: string } = {
        url: resUrl, file: localFile, type: ct || kind, size: buf.length,
      };
      downloaded.push(entry);
      console.log(`[dev/crawl] 资源已下载: ${localFile} (${(buf.length / 1024).toFixed(0)}KB, 类型 ${kind})`);

      if (kind === 'pdf' || kind === 'image' || kind === 'audio' || kind === 'video') {
        try {
          let processed;
          if (kind === 'pdf') processed = await processPdf(localFile);
          else if (kind === 'image') processed = await processImage(localFile);
          else if (kind === 'audio') processed = await processAudio(localFile);
          else processed = await processVideo(localFile);

          const content = processed.content || processed.summary || '';
          const resChunks = chunkText(content);
          const resMaterial: Material = {
            id: uuidv4(), userId,
            title: name.replace(/\.[a-z0-9]+$/i, ''),
            description: `抓取自 ${resUrl}`,
            type: kind, filePath: localFile,
            status: content ? 'completed' : 'failed',
            hash: contentHash(content || resUrl), content,
            summary: processed.summary,
            chunks: resChunks.map(c => c.text), createdAt: new Date(),
          };
          addMaterial(resMaterial);
          saveMaterials(getMaterials());
          if (resChunks.length > 0) {
            try {
              await addVectors(resChunks.map(c => ({
                materialId: resMaterial.id, userId, chunkIndex: c.index,
                content: c.text, metadata: { title: resMaterial.title, type: kind },
              })));
            } catch { /* 向量失败不阻断 */ }
          }
          entry.materialId = resMaterial.id;
        } catch (processErr) {
          const msg = errorMessage(processErr, String(processErr));
          console.warn(`[dev/crawl] ${kind} 处理失败:`, msg);
          entry.error = msg;
          // 下载和 AI 解析是两件事：识别失败也保留文件和失败记录，便于查看及重试。
          const failedMaterial: Material = {
            id: uuidv4(), userId,
            title: name.replace(/\.[a-z0-9]+$/i, ''),
            description: `抓取自 ${resUrl}`,
            type: kind, filePath: localFile, status: 'failed', error: msg,
            hash: contentHash(resUrl), content: '', summary: '资源已下载，内容解析失败', chunks: [],
            createdAt: new Date(),
          };
          addMaterial(failedMaterial);
          saveMaterials(getMaterials());
          entry.materialId = failedMaterial.id;
        }
      }
    } catch (e) {
      const msg = errorMessage(e, String(e));
      console.warn('[dev/crawl] 资源下载异常:', msg);
      downloaded.push({ url: resUrl, file: '', type: 'other', size: 0, error: msg });
    }
  }
  return downloaded;
}

router.post('/crawl', requireOwner, async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = currentOwner(req);
    const { url, cookie, title } = req.body || {};
    if (typeof url !== 'string' || !url.trim()) {
      res.status(400).json({ success: false, error: '请提供网址 url' });
      return;
    }

    let crawled;
    try {
      crawled = await crawlPage({ url: url.trim(), cookie: typeof cookie === 'string' ? cookie : undefined });
    } catch (e) {
      res.status(400).json({ success: false, error: errorMessage(e, '抓取失败') });
      return;
    }

    if (!crawled.text || crawled.text.length < 20) {
      res.status(400).json({
        success: false,
        error: '提取到的正文过短（可能 Cookie 失效、需要登录，或页面正文没被渲染出来）。',
      });
      return;
    }

    // 去重：相同正文已存在则复用
    const hash = contentHash(crawled.text);
    const existing = getMaterials().find((m) => m.userId === userId && m.hash === hash && m.status === 'completed');
    if (existing) {
      // 即使正文命中去重，页面里的资源（如 PDF 电子书）也要下载并入库
      const fallbackResources = await downloadResources(
        crawled.resources || [],
        typeof cookie === 'string' ? cookie : undefined,
        existing.id.slice(0, 8),
        userId,
      );
      res.json({
        success: true,
        data: {
          material: existing,
          deduped: true,
          textLength: crawled.text.length,
          rendered: crawled.rendered,
          resources: fallbackResources,
        },
      });
      return;
    }

    const chunks = chunkText(crawled.text);
    const material: Material = {
      id: uuidv4(),
      userId,
      title: (typeof title === 'string' && title.trim()) || crawled.title || '网页内容',
      description: `抓取自 ${crawled.url}`,
      type: 'text',
      // 网页抓取没有本地文件；空串在按文件重处理的路径里会被跳过
      filePath: '',
      status: 'completed',
      hash,
      content: crawled.text,
      summary: crawled.text.slice(0, 200),
      chunks: chunks.map((c) => c.text),
      createdAt: new Date(),
    };

    addMaterial(material);
    saveMaterials(getMaterials());

    // 把正文另存一份 txt 到本地，方便直接查看/归档
    let savedFile = '';
    try {
      const crawlDir = path.join(process.cwd(), 'uploads', 'crawled');
      if (!fs.existsSync(crawlDir)) fs.mkdirSync(crawlDir, { recursive: true });
      const safeTitle = material.title.replace(/[^\u4e00-\u9fa5a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'crawl';
      savedFile = path.join(crawlDir, `${safeTitle}-${material.id.slice(0, 8)}.txt`);
      fs.writeFileSync(savedFile, crawled.text, 'utf-8');
      console.log('[dev/crawl] 正文已保存到本地:', savedFile);
    } catch (e) {
      console.warn('[dev/crawl] 保存 txt 失败:', errorMessage(e, String(e)));
    }

    // 向量化（失败不阻断入库）
    try {
      await addVectors(
        chunks.map((c) => ({
          materialId: material.id,
          userId,
          chunkIndex: c.index,
          content: c.text,
          metadata: { title: material.title, type: 'text' },
        })),
      );
    } catch (vectorError) {
      console.warn('[dev/crawl] 向量写入失败（仍已入库）:', errorMessage(vectorError, String(vectorError)));
    }

    // 下载页面里发现的资源（iframe 的 src，典型是 PDF 电子书）
    // 这些才是真正的正文——页面本身只有导航/目录文字。
    const downloaded = await downloadResources(crawled.resources || [], typeof cookie === "string" ? cookie : undefined, material.id.slice(0, 8), userId);

    res.json({
      success: true,
      data: {
        material,
        textLength: crawled.text.length,
        chunkCount: chunks.length,
        rendered: crawled.rendered,
        savedFile,
        resources: downloaded,
      },
    });
  } catch (error) {
    console.error('[dev/crawl] 失败:', errorMessage(error, String(error)));
    res.status(500).json({ success: false, error: errorMessage(error, '抓取失败') });
  }
});


/* ------------------------------------------------------------------ */
/* 默认大模型配置（加密存储）—— 仅开发者可写入，读取时永不返回 Key 原文               */
/* ------------------------------------------------------------------ */

/**
 * GET /api/dev/llm-config —— 查看默认大模型配置（脱敏）
 * 返回：hasKey / keyMask（如 sk-…Ab12）/ baseUrl / model / keySource / keyEncrypted
 * ⚠️ 永不返回完整 Key：即使调用者持有 DEV_KEY，也只看得到掩码。
 */
router.get('/llm-config', (_req: Request, res: Response): void => {
  res.json({ success: true, data: describeSecrets() });
});

/**
 * PUT /api/dev/llm-config —— 写入默认大模型配置（加密落盘到 data/secrets.json）
 * body: { apiKey?, baseUrl?, model? }
 *   - apiKey 传空串 = 清除存储的 Key；不传 = 保持不变
 *   - baseUrl / model 传空串 = 清除；不传 = 保持不变
 * 写入后当前进程立即生效（无需重启），后续请求默认使用新配置。
 */
router.put('/llm-config', (req: Request, res: Response): void => {
  const body = (req.body || {}) as { apiKey?: unknown; baseUrl?: unknown; model?: unknown };
  const asStr = (v: unknown) => (typeof v === 'string' ? v.trim() : undefined);
  const patch: { apiKey?: string; baseUrl?: string; model?: string } = {};
  if (body.apiKey !== undefined) patch.apiKey = asStr(body.apiKey) ?? '';
  if (body.baseUrl !== undefined) patch.baseUrl = asStr(body.baseUrl) ?? '';
  if (body.model !== undefined) patch.model = asStr(body.model) ?? '';

  if (patch.apiKey !== undefined && patch.apiKey && !patch.apiKey.startsWith('sk-')) {
    res.status(400).json({ success: false, error: 'API Key 格式不正确（应以 sk- 开头）' });
    return;
  }
  if (patch.baseUrl !== undefined && patch.baseUrl && !/^https?:\/\//i.test(patch.baseUrl)) {
    res.status(400).json({ success: false, error: 'Base URL 需以 http:// 或 https:// 开头' });
    return;
  }

  const result = saveLlmSecrets(patch);
  if (!result.ok) {
    res.status(500).json({ success: false, error: result.error || '保存失败' });
    return;
  }
  console.log(
    `[dev/llm-config] 默认大模型配置已更新（${describeSecrets().model || '模型未设置'} / Key ${describeSecrets().keyMask || '无'}）`
  );
  res.json({ success: true, data: describeSecrets() });
});

/**
 * POST /api/dev/llm-config/test —— 用当前默认配置向模型发一条最小请求验证连通性
 * 只返回成功/失败原因，不回显 Key。
 */
router.post('/llm-config/test', async (_req: Request, res: Response): Promise<void> => {
  try {
    const sec = getLlmSecrets();
    const apiKey = sec.apiKey || process.env.OPENAI_API_KEY || '';
    const baseURL = sec.baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
    const model = sec.model || process.env.OPENAI_MODEL || '';
    if (!apiKey) { res.status(400).json({ success: false, error: '未配置默认大模型 Key' }); return; }
    if (!model) { res.status(400).json({ success: false, error: '未配置默认模型名' }); return; }
    const r = await fetch(`${baseURL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      // 上游原报错可能回显 Key，统一脱敏后再返回
      const safe = text.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***').slice(0, 300);
      res.status(502).json({ success: false, error: `模型服务返回 ${r.status}：${safe}` });
      return;
    }
    const j = (await r.json().catch(() => ({}))) as { model?: string };
    res.json({ success: true, data: { ok: true, model: j.model || model, baseUrl: baseURL } });
  } catch (e) {
    res.status(502).json({ success: false, error: errorMessage(e, '连通性测试失败') });
  }
});

export default router;
