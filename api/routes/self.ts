/**
 * /api/self —— 用户的「自我档案」（Self）
 *
 * 产品模型的核心前提：TA 是变量，「我」是常量（见 docs/SELF-MODEL.md）。
 * 本路由负责「我自己」这一维的读写，全部需要登录（requireAuth）。
 *
 * 与其他路由的区别：
 *   /api/chat   —— 以对方（Person）为中心
 *   /api/self   —— 以我（Self）为中心  ← 本文件
 *
 * 隐私边界：
 *   - 语料只用于提取语言形式，不评判内容；
 *   - 推断类价值（source != manual）落 pending，需用户确认后才生效；
 *   - 提供 DELETE /style 一键清空风格卡与语料池。
 */
import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { errorMessage } from '../services/errors.js';
import { selfRepo } from '../services/selfRepo.js';
import { extractStyleCard } from '../services/self/styleExtract.js';
import { parseChatFile } from '../services/self/chatFileParser.js';
import { importSelfChatFile } from '../services/self/selfFileImport.js';
import { fuseStyle } from '../services/self/collect.js';
import { parseScreenshots } from '../services/analysis/parser.js';
import { NEUTRAL_SELF_BASELINE, type SelfValueCategory } from '../services/selfTypes.js';
import { requireAuth } from '../middleware/auth.js';

/** 人设导入上传（multipart）：支持 MemoTrace HTML/XLSX/DOCX/TXT/MD/CSV */
const selfUploadDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(selfUploadDir)) {
  fs.mkdirSync(selfUploadDir, { recursive: true });
}
const SELF_IMPORT_EXTS = ['.html', '.htm', '.docx', '.xlsx', '.xls', '.txt', '.md', '.markdown', '.csv'];
const selfUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, selfUploadDir),
    filename: (_req, file, cb) => cb(null, `self-import-${uuidv4()}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (SELF_IMPORT_EXTS.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error(`不支持的格式（支持：${SELF_IMPORT_EXTS.join(' ')}）`));
    }
  },
});

const router = express.Router();

/** 当前请求归属的用户（本路由全部挂 requireAuth，此处必有值） */
function currentUser(req: Request): string {
  return req.user!.uid;
}

const VALID_CATEGORIES: SelfValueCategory[] = [
  'appearance', 'career', 'ability', 'character', 'life', 'boundary', 'ideal',
];

function isCategory(v: unknown): v is SelfValueCategory {
  return typeof v === 'string' && (VALID_CATEGORIES as string[]).includes(v);
}

/* ==================== 档案读 / 写 ==================== */

/**
 * GET /api/self
 *
 * 返回当前用户的自我档案。
 * 未建档时返回空骨架 + 中性基线（供前端展示"未建档"引导），
 * 并通过 `established: false` 明确提示尚未建立。
 */
router.get('/', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = currentUser(req);
    const profile = await selfRepo.getOrEmpty(userId);
    const established = await selfRepo.isEstablished(userId);
    res.json({
      success: true,
      data: {
        profile,
        established,
        // 未建档时下发中性基线，前端可展示"当前使用中性基线"
        baseline: established ? null : NEUTRAL_SELF_BASELINE,
      },
    });
  } catch (error) {
    console.error('Get self error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '获取自我档案失败') });
  }
});

/**
 * PUT /api/self
 * body: { displayName?, positioning?, mbti?, portrait?: {...} }
 */
router.put('/', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const { displayName, positioning, mbti, portrait } = req.body || {};
    if (displayName !== undefined && typeof displayName !== 'string') {
      res.status(400).json({ success: false, error: 'displayName 格式不正确' });
      return;
    }
    if (positioning !== undefined && typeof positioning !== 'string') {
      res.status(400).json({ success: false, error: 'positioning 格式不正确' });
      return;
    }
    if (mbti !== undefined && typeof mbti !== 'string') {
      res.status(400).json({ success: false, error: 'mbti 格式不正确' });
      return;
    }
    // MBTI 允许空串（表示清除），非空时须匹配 16 型
    if (typeof mbti === 'string' && mbti.trim() && !/^(I|E)(N|S)(T|F)(J|P)$/i.test(mbti.trim())) {
      res.status(400).json({ success: false, error: 'MBTI 类型无效（如 INFJ）' });
      return;
    }
    if (portrait !== undefined && (typeof portrait !== 'object' || portrait === null)) {
      res.status(400).json({ success: false, error: 'portrait 格式不正确' });
      return;
    }

    const profile = await selfRepo.update(currentUser(req), {
      displayName,
      positioning,
      mbti,
      portrait,
    });
    res.json({ success: true, data: profile });
  } catch (error) {
    console.error('Update self error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '更新自我档案失败') });
  }
});

/* ==================== 价值体系 ==================== */

/**
 * POST /api/self/values
 * body: { category, content, weight?, source? }
 *
 * source 为 manual（默认）时直接 confirmed；
 * 其他来源（inferred / learned）落 pending，需用户确认。
 */
router.post('/values', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const { category, content, weight, source } = req.body || {};
    if (!isCategory(category)) {
      res.status(400).json({ success: false, error: 'category 必须是合法分类' });
      return;
    }
    if (typeof content !== 'string' || !content.trim()) {
      res.status(400).json({ success: false, error: '请填写内容' });
      return;
    }
    if (weight !== undefined && typeof weight !== 'number') {
      res.status(400).json({ success: false, error: 'weight 必须是数字' });
      return;
    }
    const validSource =
      source === 'inferred' || source === 'learned' || source === 'manual' ? source : 'manual';

    const value = await selfRepo.addValue(currentUser(req), {
      category,
      content,
      weight,
      source: validSource,
    });
    res.json({ success: true, data: value });
  } catch (error) {
    console.error('Add value error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '添加价值失败') });
  }
});

/**
 * PATCH /api/self/values/:id
 * body: { content?, weight?, status? }
 */
router.patch('/values/:id', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const { content, weight, status } = req.body || {};
    if (status !== undefined && status !== 'confirmed' && status !== 'pending') {
      res.status(400).json({ success: false, error: 'status 只能是 confirmed 或 pending' });
      return;
    }
    const value = await selfRepo.updateValue(currentUser(req), req.params.id, {
      content,
      weight,
      status,
    });
    if (!value) {
      res.status(404).json({ success: false, error: '条目不存在' });
      return;
    }
    res.json({ success: true, data: value });
  } catch (error) {
    console.error('Update value error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '更新价值失败') });
  }
});

/** DELETE /api/self/values/:id */
router.delete('/values/:id', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const ok = await selfRepo.removeValue(currentUser(req), req.params.id);
    if (!ok) {
      res.status(404).json({ success: false, error: '条目不存在' });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Delete value error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '删除价值失败') });
  }
});

/* ==================== 说话风格 ==================== */

/**
 * POST /api/self/style/extract
 * body: { texts: string[] }
 *
 * 用户主动贴语料 → 提取/融合风格卡。语料同时入池（source='manual'）。
 * 属于通道 A（主动采集）。
 */
router.post('/style/extract', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const { texts } = req.body || {};
    if (!Array.isArray(texts) || texts.length === 0) {
      res.status(400).json({ success: false, error: '请提供语料' });
      return;
    }
    const clean = texts
      .filter((t): t is string => typeof t === 'string')
      .map(t => t.trim())
      .filter(t => t.length > 0);
    if (clean.length === 0) {
      res.status(400).json({ success: false, error: '语料不能为空' });
      return;
    }

    const userId = currentUser(req);

    // 1. 语料入池（通道 A）
    await selfRepo.appendCorpus(userId, { source: 'manual', texts: clean });

    // 2. 取全量语料 + 旧卡，做增量融合
    const corpus = await selfRepo.listCorpus(userId);
    const profile = await selfRepo.getOrEmpty(userId);
    const { card, degraded } = await extractStyleCard(
      corpus.map(c => c.text),
      profile.styleCard,
      corpus.length,
    );

    // 3. 写回（sampleCount 以累计语料条数为基准）
    //    降级时不覆盖旧卡，保持已有成果
    if (!degraded) {
      await selfRepo.setStyleCard(userId, card);
    }
    await selfRepo.markFused(userId);

    res.json({
      success: true,
      data: { card, sampleCount: corpus.length, degraded },
    });
  } catch (error) {
    console.error('Extract style error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '提取风格失败') });
  }
});

/** DELETE /api/self/style —— 清空风格卡与语料池（隐私要求） */
router.delete('/style', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    await selfRepo.clearStyleAndCorpus(currentUser(req));
    res.json({ success: true });
  } catch (error) {
    console.error('Clear style error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '清空失败') });
  }
});

/* ==================== 聊天记录导入（P0-3c） ==================== */

/**
 * POST /api/self/style/import-file
 * body: { filename: string, content: string, selfNickname?: string }
 *
 * 解析用户**自己导出的**聊天记录文件（CSV / TXT），抽取我方发言入池。
 *
 * ⚠️ 合规边界：只解析纯文本文件，不读取任何聊天软件数据库。
 */
router.post('/style/import-file', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const { filename, content, selfNickname } = req.body || {};
    if (typeof filename !== 'string' || !filename.trim()) {
      res.status(400).json({ success: false, error: '缺少文件名' });
      return;
    }
    if (typeof content !== 'string' || !content.trim()) {
      res.status(400).json({ success: false, error: '文件内容为空' });
      return;
    }
    // 单文件上限 10MB 文本，防止异常大文件拖垮服务
    if (content.length > 10 * 1024 * 1024) {
      res.status(413).json({ success: false, error: '文件过大（上限 10MB）' });
      return;
    }

    const parsed = parseChatFile(
      filename,
      content,
      typeof selfNickname === 'string' ? selfNickname : undefined,
    );

    if (parsed.userTurns.length === 0) {
      res.status(400).json({
        success: false,
        error: parsed.totalCount === 0
          ? '未能从文件中识别到聊天记录，请确认文件格式'
          : `识别到 ${parsed.totalCount} 条消息，但无法判定哪句是你说的。请指定你的昵称后重试。`,
        data: { format: parsed.format, totalCount: parsed.totalCount },
      });
      return;
    }

    const userId = currentUser(req);
    await selfRepo.appendCorpus(userId, { source: 'manual', texts: parsed.userTurns });

    // 导入即融合：用户刚导了文件，期望立刻看到风格结果
    // （与被动采集的阈值策略不同——那是后台顺带的事，这是用户的明确动作）
    const fused = await fuseStyle(userId);

    res.json({
      success: true,
      data: {
        format: parsed.format,
        totalCount: parsed.totalCount,
        userCount: parsed.userTurns.length,
        rivalCount: parsed.rivalCount,
        unknownCount: parsed.unknownCount,
        fused,
      },
    });
  } catch (error) {
    console.error('Import chat file error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '解析文件失败') });
  }
});

/**
 * POST /api/self/style/import-upload（multipart）
 *
 * 人设导入主入口：直接上传文件（MemoTrace HTML/XLSX/DOCX/TXT/MD/CSV）。
 * 与 /style/import-file（JSON 纯文本）的区别：支持二进制与结构化格式，
 * 且各格式带"我方"判定机制（is_send / 表格布局 / 文件名排除法）。
 */
router.post(
  '/style/import-upload',
  requireAuth,
  (req: Request, res: Response, next: NextFunction): void => {
    selfUpload.single('file')(req, res, (err?: unknown) => {
      if (err) {
        res.status(400).json({ success: false, error: errorMessage(err, '文件上传失败') });
        return;
      }
      next();
    });
  },
  async (req: Request, res: Response): Promise<void> => {
    if (!req.file) {
      res.status(400).json({ success: false, error: '缺少文件：请使用 multipart 字段名 "file" 上传' });
      return;
    }
    const filePath = req.file.path;
    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    try {
      const selfNickname = typeof req.body?.selfNickname === 'string' ? req.body.selfNickname : undefined;
      const rivalNickname = typeof req.body?.rivalNickname === 'string' ? req.body.rivalNickname : undefined;
      const parsed = await importSelfChatFile(filePath, originalName, selfNickname, rivalNickname);

      if (parsed.userTurns.length === 0) {
        res.status(400).json({
          success: false,
          error: parsed.totalCount === 0
            ? '未能从文件中识别到聊天文本（MemoTrace 导出请选择 HTML/DOCX/XLSX/TXT 格式）'
            : `识别到 ${parsed.totalCount} 条消息，但无法判定哪句是你说的。请填写你的或对方的昵称后重试。`,
          data: {
            format: parsed.format,
            totalCount: parsed.totalCount,
            needsNickname: parsed.needsNickname ?? true,
          },
        });
        return;
      }

      const userId = currentUser(req);
      await selfRepo.appendCorpus(userId, { source: 'manual', texts: parsed.userTurns });
      const fused = await fuseStyle(userId);

      res.json({
        success: true,
        data: {
          format: parsed.format,
          totalCount: parsed.totalCount,
          userCount: parsed.userTurns.length,
          rivalCount: parsed.rivalCount,
          unknownCount: parsed.unknownCount,
          selfName: parsed.selfName,
          fused,
        },
      });
    } catch (error) {
      console.error('Import chat upload error:', error);
      res.status(500).json({ success: false, error: errorMessage(error, '解析文件失败') });
    } finally {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch { /* 忽略 */ }
    }
  },
);

/**
 * POST /api/self/style/extract-from-images
 * body: { images: string[] }  —— data URI 数组
 *
 * 传聊天截图 → 识别并区分说话人 → 抽取我方发言入池。
 *
 * 复用分析流水线的 parser（视觉优先，OCR 兜底），保证与截图分析一致的质量。
 */
router.post('/style/extract-from-images', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const { images } = req.body || {};
    if (!Array.isArray(images) || images.length === 0) {
      res.status(400).json({ success: false, error: '请提供截图' });
      return;
    }
    const list = images
      .filter((i): i is string => typeof i === 'string' && i.length > 0)
      .map(i => (i.startsWith('data:') ? i : `data:image/jpeg;base64,${i}`));

    if (list.length === 0) {
      res.status(400).json({ success: false, error: '截图数据无效' });
      return;
    }
    // 单次上限 9 张，与分析页保持一致
    if (list.length > 9) {
      res.status(400).json({ success: false, error: '一次最多 9 张截图' });
      return;
    }

    let parsed;
    try {
      parsed = await parseScreenshots(list);
    } catch (e) {
      res.status(400).json({ success: false, error: errorMessage(e, '未能识别截图内容，请换更清晰的截图') });
      return;
    }

    const userTurns = parsed.dialog.turns
      .filter(t => t.speaker === 'user')
      .map(t => t.text.trim())
      .filter(t => t.length > 0);
    const rivalCount = parsed.dialog.turns.filter(t => t.speaker === 'rival').length;
    const unknownCount = parsed.dialog.turns.filter(t => t.speaker === 'unknown').length;

    if (userTurns.length === 0) {
      res.status(400).json({
        success: false,
        error: '识别到对话，但未能判定哪句是你说的。请提供包含双方气泡的清晰截图。',
      });
      return;
    }

    const userId = currentUser(req);
    await selfRepo.appendCorpus(userId, { source: 'manual', texts: userTurns });

    // 导入即融合（同 import-file：这是用户的明确动作，应立即出结果）
    const fused = await fuseStyle(userId);

    res.json({
      success: true,
      data: {
        totalCount: parsed.dialog.turns.length,
        userCount: userTurns.length,
        rivalCount,
        unknownCount,
        fused,
      },
    });
  } catch (error) {
    console.error('Extract from images error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '识别截图失败') });
  }
});

/* ==================== 成长轨迹 ==================== */

/** GET /api/self/growth?limit=50 */
router.get('/growth', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
    const logs = await selfRepo.listGrowthLogs(currentUser(req), Number.isFinite(limit) ? limit : 50);
    res.json({ success: true, data: logs });
  } catch (error) {
    console.error('List growth error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '获取成长记录失败') });
  }
});

export default router;
