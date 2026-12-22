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
import express, { type Request, type Response } from 'express';
import { errorMessage } from '../services/errors.js';
import { selfRepo } from '../services/selfRepo.js';
import { extractStyleCard } from '../services/self/styleExtract.js';
import { NEUTRAL_SELF_BASELINE, type SelfValueCategory } from '../services/selfTypes.js';
import { requireAuth } from '../middleware/auth.js';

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
 * body: { displayName?, positioning?, portrait?: { appearance?, career?, ability?, character?, life? } }
 */
router.put('/', requireAuth, async (req: Request, res: Response): Promise<void> => {
  try {
    const { displayName, positioning, portrait } = req.body || {};
    if (displayName !== undefined && typeof displayName !== 'string') {
      res.status(400).json({ success: false, error: 'displayName 格式不正确' });
      return;
    }
    if (positioning !== undefined && typeof positioning !== 'string') {
      res.status(400).json({ success: false, error: 'positioning 格式不正确' });
      return;
    }
    if (portrait !== undefined && (typeof portrait !== 'object' || portrait === null)) {
      res.status(400).json({ success: false, error: 'portrait 格式不正确' });
      return;
    }

    const profile = await selfRepo.update(currentUser(req), {
      displayName,
      positioning,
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
