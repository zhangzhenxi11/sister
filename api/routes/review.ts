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
import { addReview, deleteReview, getReviewById, getReviews, getPersonas, savePersonas } from '../data/store.js';
import { mineVoiceSamples } from '../services/voiceSampleMine.js';
import { extractLessonsFromProblems, mergeLessons } from '../services/personaLesson.js';
import { errorMessage } from '../services/errors.js';
import { llmQuota } from '../services/usage.js';
import type { ReviewResult } from '../services/review/types.js';
import { personRepo } from '../services/personRepo.js';
import { getPersonaById } from '../data/store.js';
import { isOwnerUid } from '../services/ownerRole.js';
import { generatePortraitFromTurns } from '../services/portrait/index.js';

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

  const userId = (req as { user?: { uid: string } }).user?.uid ?? 'anonymous';
  // 所选人格（思路来源）：不传 = 默认九术；传了但无效/无权限 → 400 明确报错，绝不静默回九术
  const personaIdRaw = typeof req.body?.personaId === 'string' ? req.body.personaId.trim() : '';
  let persona: ReturnType<typeof getPersonaById>;
  if (personaIdRaw) {
    const p = getPersonaById(personaIdRaw);
    // 归属校验与 /thoughts、Chat 三处一致：自己的 / 共享的 / owner 可见他人的
    if (p && (p.userId === userId || !p.userId || isOwnerUid(userId))) {
      persona = p;
    } else {
      console.warn(`[review] personaId=${personaIdRaw} 未命中（${p ? '无权限' : '查无此人'}）→ 返回错误`);
      try { fs.unlinkSync(filePath); } catch { /* 忽略清理失败 */ }
      res.status(400).json({
        success: false,
        error: p ? '无法使用该人格（无权限），请重新选择思路' : '所选人格不存在或已被删除，请重新选择思路',
      });
      return;
    }
  }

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
      // 所选人格已在上方（SSE 建立前）完成校验：persona 有值 = 人格模式；无值 = 明确按九术
      const { result, turns } = await runReview(
        filePath,
        originalName,
        (stepNum, name, status, detail) => {
          send('step', { step: stepNum, name, status, detail });
        },
        { persona },
      );
      result.userId = userId === 'anonymous' ? undefined : userId;
      // 归档到人物（可选）：multipart body.personId
      const personId = typeof req.body?.personId === 'string' && req.body.personId.trim()
        ? req.body.personId.trim()
        : undefined;
      result.personId = personId;
      addReview(result);

      /**
       * 复盘 → 同步刻画对方画像（2026-12-28 新增）。
       *
       * 用户诉求：「详情里上传资料复盘，要同步刻画对方画像」。
       * 复盘已经解析出全部发言（turns），有 personId 时直接把「对方」的发言
       * 交给画像流水线（同一套五维度采样 + 证据要求），结果进 portraits.json
       * （候选 = pending，需用户确认后才进聊天上下文——产品边界 #3）。
       *
       * 失败不影响复盘：画像失败只记日志，复盘照常返回。
       */
      let portrait:
        | { items: number; rivalTurnCount: number; mock: boolean; error?: string }
        | undefined;
      if (personId) {
        try {
          const person = await personRepo.get(userId, personId);
          if (person) {
            const p = await generatePortraitFromTurns(personId, userId, person.name, turns);
            portrait = {
              items: p.doc.items.filter(i => i.status === 'pending').length,
              rivalTurnCount: p.rivalTurnCount,
              mock: p.mock,
            };
            console.log(`[review] 画像联动：person=${personId} 候选=${portrait.items} 对方发言=${p.rivalTurnCount}`);
          }
        } catch (e) {
          portrait = { items: 0, rivalTurnCount: 0, mock: false, error: errorMessage(e, '画像刻画失败') };
          console.warn('[review] 画像联动失败（不影响复盘）:', errorMessage(e));
        }
      }

      /**
       * ★P3（2027-01-02）：反馈回路——复盘 → 从真实往返里挖「表达样本」→ 补进人格 voiceSamples。
       *
       * 只在选了人格时做（没选 = 九术路线，没有可回写的人格）。
       * 挖到的样本是「对方一句 → 我们一句 → 对方反应」的原话，教的是怎么说出口（节奏/字数/表情）。
       * 失败不影响复盘：只记日志。
       */
      let voiceMined:
        | { added: number; total: number }
        | undefined;
      if (persona) {
        try {
          const mined = mineVoiceSamples(turns as never, { maxSamples: 6 });
          if (mined.length > 0) {
            const fresh = getPersonaById(persona.id);
            if (fresh) {
              const existing = Array.isArray(fresh.voiceSamples) ? fresh.voiceSamples : [];
              // 去重（them+us 相同视为同一段）
              const seen = new Set(existing.map(s => `${s.them}|||${s.us}`));
              const toAdd = mined.filter(m => !seen.has(`${m.them}|||${m.us}`));
              if (toAdd.length > 0) {
                fresh.voiceSamples = [...existing, ...toAdd];
                fresh.updatedAt = new Date();
                // 通过 store 的保存入口落盘（getPersonas 返回的是内存数组）
                const all = getPersonas();
                const idx = all.findIndex(p => p.id === fresh.id);
                if (idx >= 0) {
                  all[idx] = fresh;
                  savePersonas(all);
                }
                voiceMined = { added: toAdd.length, total: fresh.voiceSamples.length };
                console.log(`[review] 表达样本回流：persona=${fresh.id} 新增=${toAdd.length} 共=${fresh.voiceSamples.length}`);
              } else {
                voiceMined = { added: 0, total: existing.length };
              }
            }
          }
        } catch (e) {
          console.warn('[review] 表达样本回流失败（不影响复盘）:', errorMessage(e));
        }
      }

      /**
       * ★P2（2027-01-02）：反馈回路第二段——复盘指出的「问题点」沉淀为人格 lessons[]。
       *
       * 来源 = result.decision.tacticGuide.problemPoints（point/basis/fix，来自真实聊天复盘）。
       * 下次 Chat 会按场景命中注入（「你在这类局面上踩过坑：…该怎么回」）→ 复盘 → 教训 → 不再犯。
       * 同一问题反复出现 → hitCount+1、weight 上升（mergeLessons 处理）。
       * 失败不影响复盘：只记日志。
       */
      let lessonsMerged:
        | { added: number; merged: number; total: number }
        | undefined;
      if (persona) {
        try {
          const pts = result.decision?.tacticGuide?.problemPoints || [];
          const freshLessons = extractLessonsFromProblems(pts, { from: result.id });
          if (freshLessons.length > 0) {
            const fresh = getPersonaById(persona.id);
            if (fresh) {
              const before = Array.isArray(fresh.lessons) ? fresh.lessons.length : 0;
              const merged = mergeLessons(fresh.lessons, freshLessons);
              fresh.lessons = merged;
              fresh.updatedAt = new Date();
              const all = getPersonas();
              const idx = all.findIndex(p => p.id === fresh.id);
              if (idx >= 0) {
                all[idx] = fresh;
                savePersonas(all);
              }
              const added = Math.max(0, merged.length - before);
              lessonsMerged = { added, merged: freshLessons.length - added, total: merged.length };
              console.log(`[review] 教训回流：persona=${fresh.id} 新增=${added} 合并=${lessonsMerged.merged} 共=${merged.length}`);
            }
          }
        } catch (e) {
          console.warn('[review] 教训回流失败（不影响复盘）:', errorMessage(e));
        }
      }

      send('done', { ...result, portrait, ...(voiceMined ? { voiceMined } : {}), ...(lessonsMerged ? { lessonsMerged } : {}) });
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

/**
 * GET /api/review/export —— 导出复盘（JSON 文件下载，可用于备份/换机迁移）
 * query: personId（可选，只导某人）；id（可选，只导单条）
 * 返回：JSON 文件（Content-Disposition attachment）
 */
router.get('/export', (req: Request, res: Response): void => {
  const personId = typeof req.query.personId === 'string' && req.query.personId ? req.query.personId : undefined;
  const id = typeof req.query.id === 'string' && req.query.id ? req.query.id : undefined;
  let list = getReviews();
  if (id) list = list.filter(r => r.id === id);
  if (personId) list = list.filter(r => r.personId === personId);

  const payload = {
    kind: 'guanlan-reviews',
    version: 1,
    exportedAt: new Date().toISOString(),
    count: list.length,
    reviews: list,
  };
  const stamp = new Date().toISOString().slice(0, 10);
  const name = id ? `review-${id.slice(0, 8)}-${stamp}.json` : `guanlan-reviews-${stamp}.json`;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(JSON.stringify(payload, null, 2));
});

/**
 * POST /api/review/import —— 导入复盘（支持本系统导出的 JSON，或单条 ReviewResult）
 * body: 导出的 payload { kind:'guanlan-reviews', reviews:[...] } 或数组 [ReviewResult...] 或单条
 * 规则：
 *   - 按 id 去重：已存在则跳过（幂等，重复导入不会变多）
 *   - 导入的记录归属当前用户；personId 保留（若该人物不存在则清空，退为匿名复盘）
 *   - 校验必要字段（id/insight/decision/stats），不合法整批拒绝
 */
router.post('/import', (req: Request, res: Response): void => {
  try {
    const body = req.body;
    const raw: unknown[] = Array.isArray(body)
      ? body
      : Array.isArray((body as { reviews?: unknown[] })?.reviews)
        ? ((body as { reviews: unknown[] }).reviews)
        : body && typeof body === 'object' && (body as { id?: string }).id
          ? [body]
          : [];
    if (raw.length === 0) {
      res.status(400).json({ success: false, error: '没有可导入的复盘（需为导出的 JSON 文件）' });
      return;
    }
    const uid = (req as { user?: { uid: string } }).user?.uid;
    const existing = new Set(getReviews().map(r => r.id));
    let added = 0;
    let skipped = 0;
    const invalid: string[] = [];
    for (const item of raw) {
      const r = item as Partial<ReviewResult>;
      if (!r || typeof r.id !== 'string' || !r.insight || !r.decision || !r.stats || !r.source) {
        invalid.push(typeof r?.id === 'string' ? r.id : '(无 id)');
        continue;
      }
      if (existing.has(r.id)) { skipped++; continue; }
      const next: ReviewResult = {
        ...(r as ReviewResult),
        createdAt: r.createdAt ? new Date(r.createdAt) : new Date(),
        userId: uid,
      };
      addReview(next);
      existing.add(r.id);
      added++;
    }
    res.json({ success: true, data: { added, skipped, invalid } });
  } catch (error) {
    res.status(400).json({ success: false, error: errorMessage(error, '导入失败：文件格式不正确') });
  }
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
