/**
 * 复盘总结路由：长聊天记录（MemoTrace 导出等）的复盘分析。
 *
 *  POST   /api/review/stream   multipart 上传文件，SSE 推送四步进度
 *  GET    /api/review          历史复盘列表
 *  GET    /api/review/:id      复盘详情
 *  DELETE /api/review/:id      删除
 */
import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { runReview } from '../services/review/index.js';
import { addReview, deleteReview, getReviewById, getReviews } from '../data/store.js';
import { errorMessage } from '../services/errors.js';
import { llmQuota } from '../services/usage.js';

const router = express.Router();

const uploadDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED_EXTS = ['.html', '.htm', '.xlsx', '.xls', '.docx', '.txt', '.md', '.markdown'];
const MAX_UPLOAD_SIZE = 50 * 1024 * 1024; // 50MB：长记录导出可能很大

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => cb(null, `review-${uuidv4()}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: MAX_UPLOAD_SIZE },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXTS.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error(`不支持的文件格式（支持：${ALLOWED_EXTS.join(' ')}）`));
    }
  },
});

/**
 * SSE 流式复盘：multer 落盘 → runReview 逐步推送 → 持久化 → done。
 */
router.post('/stream', llmQuota(), (req: Request, res: Response, next: NextFunction): void => {
  upload.single('file')(req, res, (err?: unknown) => {
    if (err) {
      res.status(400).json({ success: false, error: errorMessage(err, '文件上传失败') });
      return;
    }
    next();
  });
}, (req: Request, res: Response): void => {
  if (!req.file) {
    res.status(400).json({ success: false, error: '缺少文件：请使用 multipart 字段名 "file" 上传聊天记录' });
    return;
  }
  const filePath = req.file.path;
  const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send('step', { step: 0, name: `已接收文件：${originalName}`, status: 'done' });

  void (async () => {
    try {
      const result = await runReview(filePath, originalName, (stepNum, name, status, detail) => {
        send('step', { step: stepNum, name, status, detail });
      });
      result.userId = (req as { user?: { uid: string } }).user?.uid ?? undefined;
      // 归档到人物（可选）：multipart body.personId
      const personId = typeof req.body?.personId === 'string' && req.body.personId.trim()
        ? req.body.personId.trim()
        : undefined;
      result.personId = personId;
      addReview(result);
      send('done', result);
    } catch (error) {
      console.error('[review/stream] 复盘失败:', errorMessage(error, String(error)));
      send('error', { message: errorMessage(error, '复盘失败，请稍后重试') });
    } finally {
      // 复盘结果已持久化转写，原始上传文件不再保留
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch { /* 忽略 */ }
      res.end();
    }
  })();
});

router.get('/', (req: Request, res: Response): void => {
  const personId = typeof req.query.personId === 'string' ? req.query.personId : undefined;
  const list = getReviews()
    .filter(r => !personId || r.personId === personId)
    .map(r => ({
      id: r.id,
      createdAt: r.createdAt,
      fileName: r.source.fileName,
      messageCount: r.source.messageCount,
      stage: r.insight.stage,
      strategyLabel: r.decision.strategyLabel,
      timeStart: r.stats.timeStart,
      timeEnd: r.stats.timeEnd,
      personId: r.personId,
    }));
  res.json({ success: true, data: list });
});

router.get('/:id', (req: Request, res: Response): void => {
  const review = getReviewById(req.params.id);
  if (!review) {
    res.status(404).json({ success: false, error: '复盘记录不存在' });
    return;
  }
  res.json({ success: true, data: review });
});

router.delete('/:id', (req: Request, res: Response): void => {
  const review = getReviewById(req.params.id);
  if (!review) {
    res.status(404).json({ success: false, error: '复盘记录不存在' });
    return;
  }
  deleteReview(req.params.id);
  res.json({ success: true });
});

export default router;
