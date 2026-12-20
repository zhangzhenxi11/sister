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
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { crawlPage } from '../services/crawler.js';
import { processPdf } from '../services/multimodal.js';
import { addVectors } from '../services/vectorStore.js';
import { chunkText } from '../services/chunking.js';
import { getMaterials, addMaterial, saveMaterials, type Material } from '../data/store.js';
import { errorMessage } from '../services/errors.js';
import { currentOwner, requireOwner } from '../services/ownership.js';

const router = express.Router();

/** 开发者鉴权：DEV_KEY 未配置则拒绝一切请求 */
function requireDevKey(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.DEV_KEY;
  if (!expected) {
    res.status(403).json({ success: false, error: '开发者接口未开启（未配置 DEV_KEY）' });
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

router.use(requireDevKey);
router.use(requireOwner);

/**
 * 抓取网页并入库。
 *
 * body: { url: string, cookie?: string, title?: string }
 * 返回: { material, deduped?, textLength }
 */
/**
 * 下载页面里发现的资源（iframe 的 src，典型是 PDF 电子书）到本地并入库。
 *
 * 这些才是真正的正文——页面本身往往只有导航/目录文字。
 * @param prefixId 用于给本地文件加前缀（传资料 id 前 8 位）
 */
async function downloadResources(
  resources: string[],
  cookie: string | undefined,
  prefixId: string,
  userId: string,
): Promise<Array<{ url: string; file: string; type: string; size: number; materialId?: string }>> {
  const downloaded: Array<{ url: string; file: string; type: string; size: number; materialId?: string }> = [];
  const crawlDir = path.join(process.cwd(), 'uploads', 'crawled');
  if (!fs.existsSync(crawlDir)) fs.mkdirSync(crawlDir, { recursive: true });

  for (const resUrl of resources) {
    try {
      const r = await fetch(resUrl, {
        headers: {
          Cookie: cookie && cookie.trim() ? cookie : '',
          'User-Agent': 'Mozilla/5.0',
        },
      });
      if (!r.ok) {
        console.warn(`[dev/crawl] 资源下载失败 HTTP ${r.status}:`, resUrl);
        continue;
      }
      const buf = Buffer.from(await r.arrayBuffer());
      const ct = r.headers.get('content-type') || '';
      // 文件名从 URL 推（优先 file_url 参数 / 路径末段）
      let name = 'resource';
      try {
        const u = new URL(resUrl);
        const fu = u.searchParams.get('file_url');
        name = fu ? path.basename(fu) : path.basename(u.pathname);
      } catch { /* 忽略 */ }
      if (!path.extname(name)) {
        name += ct.includes('pdf') ? '.pdf' : ct.includes('html') ? '.html' : '.bin';
      }
      const safeName = name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'resource';
      const localFile = path.join(crawlDir, `${prefixId}-${safeName}`);
      fs.writeFileSync(localFile, buf);
      downloaded.push({ url: resUrl, file: localFile, type: ct, size: buf.length });
      console.log(`[dev/crawl] 资源已下载: ${localFile} (${(buf.length / 1024).toFixed(0)}KB)`);

      // PDF → 走已有 processPdf 提取文本 → 单独入库为一份资料
      if (name.toLowerCase().endsWith('.pdf') || ct.includes('pdf')) {
        try {
          const processed = await processPdf(localFile);
          const pdfChunks = chunkText(processed.content || processed.summary || '');
          const pdfMaterial: Material = {
            id: uuidv4(),
            userId,
            title: name.replace(/\.pdf$/i, ''),
            description: `抓取自 ${resUrl}`,
            type: 'pdf',
            filePath: localFile,
            status: 'completed',
            hash: contentHash(processed.content || ''),
            content: processed.content,
            summary: processed.summary,
            chunks: pdfChunks.map(c => c.text),
            createdAt: new Date(),
          };
          addMaterial(pdfMaterial);
          saveMaterials(getMaterials());
          try {
            await addVectors(pdfChunks.map(c => ({
              materialId: pdfMaterial.id, userId, chunkIndex: c.index,
              content: c.text, metadata: { title: pdfMaterial.title, type: 'pdf' },
            })));
          } catch { /* 向量失败不阻断 */ }
          downloaded[downloaded.length - 1].materialId = pdfMaterial.id;
        } catch (pdfErr) {
          console.warn('[dev/crawl] PDF 解析失败:', errorMessage(pdfErr, String(pdfErr)));
        }
      }
    } catch (e) {
      console.warn('[dev/crawl] 资源下载异常:', errorMessage(e, String(e)));
    }
  }
  return downloaded;
}

router.post('/crawl', async (req: Request, res: Response): Promise<void> => {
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

export default router;
