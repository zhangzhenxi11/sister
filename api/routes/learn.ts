import express, { type Request, type Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { processVideo, processAudio, processImage, processText, processPdf, summarizeContent, type MaterialType } from '../services/multimodal.js';
import { detectImportExt, importChatFile } from '../services/parsers/chatImport.js';
import { normalizeText } from '../services/chunking.js';
import { addVectors, deleteVectorsByMaterial, isEmbeddingDegraded } from '../services/vectorStore.js';
import { chunkText } from '../services/chunking.js';
import { getMaterials, addMaterial, saveMaterials, loadMaterials, type Material } from '../data/store.js';
import { errorMessage } from '../services/errors.js';
import { trialGuard } from '../services/usage.js';
import { generateQuiz, gradeQuiz, applyQuizWeights, sanitizeAnswers, type QuizQuestion } from '../services/quiz.js';
import { detectConflicts } from '../services/conflicts.js';

const router = express.Router();

loadMaterials();

const uploadDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueName = `${uuidv4()}${path.extname(file.originalname)}`;
    cb(null, uniqueName);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 100 * 1024 * 1024,
  },
});

function detectFileType(filename: string): MaterialType {
  const ext = filename.toLowerCase().split('.').pop() || '';
  const videoExts = ['mp4', 'avi', 'mov', 'mkv', 'webm'];
  const audioExts = ['mp3', 'wav', 'aac', 'm4a', 'ogg'];
  const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];

  if (videoExts.includes(ext)) return 'video';
  if (audioExts.includes(ext)) return 'audio';
  if (imageExts.includes(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  return 'text';
}

/** 文件内容哈希：用于去重（同一文件重复上传直接复用旧记录） */
function fileHash(filePath: string): string {
  return crypto.createHash('sha1').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * 把底层（可能是英文/带状态码）的错误翻译成用户能看懂的中文提示。
 * 原始错误仍会打到服务端日志，便于排查。
 */
function toFriendlyError(raw: string): string {
  const msg = raw || '';
  const lower = msg.toLowerCase();

  if (lower.includes('openai_api_key') && (lower.includes('missing') || lower.includes('empty'))) {
    return '未配置大模型 API Key：请到「设置 → 大模型配置」填写 Key、Base URL 与模型名后重试';
  }
  if (lower.includes('401') || lower.includes('invalid api key') || lower.includes('incorrect api key')) {
    return 'API Key 无效或已过期：请到「设置 → 大模型配置」检查 Key 是否正确';
  }
  if (lower.includes('403') || lower.includes('not authorized') || lower.includes('permission')) {
    return `当前 API Key 无权访问该模型：请在「设置 → 大模型配置」中把「模型名」改成该 Key 可用的模型后重试（原始信息：${msg}）`;
  }
  if (lower.includes('404') || lower.includes('model_not_found') || lower.includes('does not exist')) {
    return '模型名或 Base URL 不正确：请到「设置 → 大模型配置」检查模型名与 Base URL';
  }
  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('quota')) {
    return '模型调用频率/额度受限：请稍后重试，或检查账户余额/配额';
  }
  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('aborted')) {
    return '模型调用超时：网络较慢或模型响应过慢，请稍后重试';
  }
  if (lower.includes('econnrefused') || lower.includes('fetch failed') || lower.includes('connection error')) {
    return '连接大模型服务失败：请检查网络或「设置 → 大模型配置」中的 Base URL';
  }
  if (msg.includes('图片识别失败')) {
    return `${msg}（请检查设置中的大模型 Key/模型名，或换一张更清晰的图片重试）`;
  }
  if (msg.includes('未提取到文本') || msg.includes('扫描件')) {
    return '该 PDF 未提取到文本（可能是扫描件），请改用图片上传或先转成文字';
  }
  return msg;
}

/** 按类型做内容提取 */
async function extractByType(materialType: MaterialType, filePath: string) {
  // 聊天导出格式（MemoTrace HTML / XLSX / DOCX）：优先走专用解析器
  const importExt = detectImportExt(filePath);
  if (importExt) {
    const result = await importChatFile(filePath, importExt);
    const content = normalizeText(result.text);
    if (!content) {
      throw new Error('未从文件中提取到有效内容（若是 MemoTrace 导出，请确认选择了包含消息的完整文件）');
    }
    let summary: string | undefined;
    try {
      summary = await summarizeContent(
        content,
        '请用简洁的语言总结这段聊天记录的主要内容（涉及人物、话题、关系氛围）',
      );
    } catch (error) {
      console.warn('聊天导入摘要生成失败，保留原文:', errorMessage(error, String(error)));
      summary = content.slice(0, 200);
    }
    console.log(`[learn/upload] 聊天导入解析完成: source=${result.source} messages=${result.messageCount ?? '-'} chars=${content.length}`);
    return {
      id: path.basename(filePath),
      content,
      summary,
      metadata: { type: 'text', importSource: result.source, messageCount: result.messageCount },
    };
  }
  switch (materialType) {
    case 'video':
      return processVideo(filePath);
    case 'audio':
      return processAudio(filePath);
    case 'image':
      return processImage(filePath);
    case 'pdf':
      return processPdf(filePath);
    case 'text':
    default:
      return processText(filePath);
  }
}

/** 把一份资料内容分块并写入向量库（失败不阻断） */
async function indexMaterial(material: Material): Promise<void> {
  const chunks = chunkText(material.content || material.summary || '');
  if (chunks.length === 0) return;

  try {
    await deleteVectorsByMaterial(material.id);
  } catch {
    /* 清理旧向量失败不阻断，后续 upsert 会覆盖同内容点 */
  }

  await addVectors(
    chunks.map((c) => ({
      materialId: material.id,
      chunkIndex: c.index,
      content: c.text,
      metadata: { title: material.title, type: material.type },
    }))
  );
}

router.post(
  '/upload',
  upload.single('file'),
  trialGuard(),
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.file) {
        res.status(400).json({ success: false, error: 'No file uploaded' });
        return;
      }

      const autoType = detectFileType(req.file.originalname);
      const { type, title = req.file.originalname, description = '', groupId } = req.body;
      const materialType = (type || autoType) as MaterialType;

      // 去重：相同内容哈希且已完成的资料直接复用
      const hash = fileHash(req.file.path);
      const existing = getMaterials().find(m => m.hash === hash && m.status === 'completed');
      if (existing) {
        fs.unlinkSync(req.file.path);
        res.json({ success: true, data: existing, deduped: true });
        return;
      }

      const material: Material = {
        id: uuidv4(),
        title,
        description,
        type: materialType,
        filePath: req.file.path,
        status: 'processing',
        hash,
        groupId: typeof groupId === 'string' && groupId.trim() ? groupId.trim() : undefined,
        createdAt: new Date(),
      };

      addMaterial(material);

      try {
        const processed = await extractByType(materialType, req.file.path);
        material.summary = processed.summary;
        material.content = processed.content;
        material.status = 'completed';
        material.chunks = chunkText(processed.content || processed.summary || '').map(c => c.text);

        const materials = getMaterials();
        const index = materials.findIndex(m => m.id === material.id);
        if (index !== -1) {
          materials[index] = material;
          saveMaterials(materials);
        }

        try {
          await indexMaterial(material);
        } catch (vectorError) {
          console.warn('Vector storage failed, continuing without RAG:', errorMessage(vectorError, String(vectorError)));
        }

        res.json({
          success: true,
          data: material,
          ...(isEmbeddingDegraded() ? { degraded: true } : {}),
        });
      } catch (processError) {
        // 处理失败：落库状态 + 中文原因，便于前端展示与重试
        console.error('[learn/upload] 处理失败:', errorMessage(processError, String(processError)));
        material.status = 'failed';
        material.error = toFriendlyError(errorMessage(processError, '处理失败'));
        const materials = getMaterials();
        const index = materials.findIndex(m => m.id === material.id);
        if (index !== -1) {
          materials[index] = material;
          saveMaterials(materials);
        }
        res.status(500).json({ success: false, error: material.error, data: material });
      }
    } catch (error) {
      console.error('Upload error:', error);
      res.status(500).json({ success: false, error: 'Failed to process file' });
    }
  }
);

/** 对失败或已完成的资料重新处理（重试 / 重建分块索引） */
router.post('/materials/:id/reprocess', trialGuard(), async (req: Request, res: Response): Promise<void> => {
  const material = getMaterials().find(m => m.id === req.params.id);
  if (!material) {
    res.status(404).json({ success: false, error: 'Material not found' });
    return;
  }
  if (!material.filePath || !fs.existsSync(material.filePath)) {
    res.status(400).json({ success: false, error: '原始文件已不存在，无法重新处理' });
    return;
  }

  material.status = 'processing';
  material.error = undefined;
  saveMaterials(getMaterials());

  try {
    const processed = await extractByType(material.type as MaterialType, material.filePath);
    material.summary = processed.summary;
    material.content = processed.content;
    material.status = 'completed';
    material.chunks = chunkText(processed.content || processed.summary || '').map(c => c.text);
    saveMaterials(getMaterials());

    await indexMaterial(material).catch(e => {
      console.warn('Reprocess vector indexing failed:', errorMessage(e, String(e)));
    });

    res.json({ success: true, data: material, ...(isEmbeddingDegraded() ? { degraded: true } : {}) });
  } catch (error) {
    console.error('[learn/reprocess] 处理失败:', errorMessage(error, String(error)));
    material.status = 'failed';
    material.error = toFriendlyError(errorMessage(error, '重新处理失败'));
    saveMaterials(getMaterials());
    res.status(500).json({ success: false, error: material.error, data: material });
  }
});

/**
 * POST /materials/:id/quiz —— 为一份资料生成学习自检题（P3-5）。
 * 答案不直接信任前端：这里把「题目 + 正确选项下标」一起返回，
 * 批改走 POST /quiz/grade 由服务端做（前端无法伪造分数去改权重）。
 */
router.post('/materials/:id/quiz', trialGuard(), async (req: Request, res: Response): Promise<void> => {
  const material = getMaterials().find(m => m.id === req.params.id);
  if (!material) {
    res.status(404).json({ success: false, error: 'Material not found' });
    return;
  }
  if (material.status !== 'completed') {
    res.status(400).json({ success: false, error: '资料尚未处理完成，无法出题' });
    return;
  }
  try {
    const { quiz, mock } = await generateQuiz(material);
    // 暂存到内存（key: materialId），供 /quiz/grade 批改，避免题目被篡改
    quizStore.set(material.id, quiz);
    res.json({ success: true, data: quiz, degraded: mock });
  } catch (error) {
    console.error('Generate quiz error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '出题失败') });
  }
});

/** 生成后暂存的 quiz（materialId → Quiz） */
const quizStore = new Map<string, { materialId: string; questions: QuizQuestion[] }>();

/**
 * POST /quiz/grade —— 提交作答并批改（P3-5）。
 * body: { materialId: string, answers: number[] }
 * 批改后把「答错的 chunk」记为权重增量，下次检索优先命中（强化复习）。
 */
router.post('/quiz/grade', (req: Request, res: Response): void => {
  const materialId = typeof req.body?.materialId === 'string' ? req.body.materialId : '';
  const quiz = quizStore.get(materialId);
  if (!quiz) {
    res.status(404).json({ success: false, error: '该资料的题目已过期，请重新出题' });
    return;
  }
  const answers = sanitizeAnswers(req.body?.answers, quiz.questions.length);
  const grade = gradeQuiz(quiz, answers);

  const material = getMaterials().find(m => m.id === materialId);
  if (material) {
    material.quizWeights = applyQuizWeights(material.quizWeights, grade);
    saveMaterials(getMaterials());
  }

  res.json({
    success: true,
    data: {
      ...grade,
      quiz, // 回传题目（含正确答案）便于前端展示解析
    },
  });
});

/** 重建全部已完成资料的分块与向量索引 */
router.post('/reindex', async (_req: Request, res: Response): Promise<void> => {
  const completed = getMaterials().filter(m => m.status === 'completed');
  const results: Array<{ id: string; ok: boolean; error?: string }> = [];

  for (const m of completed) {
    try {
      m.chunks = chunkText(m.content || m.summary || '').map(c => c.text);
      await indexMaterial(m);
      results.push({ id: m.id, ok: true });
    } catch (error) {
      results.push({ id: m.id, ok: false, error: errorMessage(error, String(error)) });
    }
  }
  saveMaterials(getMaterials());

  res.json({
    success: true,
    data: { total: completed.length, results, degraded: isEmbeddingDegraded() },
  });
});

router.get('/materials', (req: Request, res: Response): void => {
  const materials = getMaterials();
  res.json({ success: true, data: materials });
});

/**
 * PUT /materials/:id/group —— 把资料归入某个学习单元（跨模态 group）。
 * body: { groupId: string | null }，传 null 表示移出单元。
 */
router.put('/materials/:id/group', (req: Request, res: Response): void => {
  const material = getMaterials().find(m => m.id === req.params.id);
  if (!material) {
    res.status(404).json({ success: false, error: 'Material not found' });
    return;
  }
  const raw = req.body?.groupId;
  const groupId = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  material.groupId = groupId;
  saveMaterials(getMaterials());
  res.json({ success: true, data: material });
});

/**
 * GET /groups —— 列出学习单元（跨模态 group）及组内资料。
 * 归属同一个 groupId 的多份资料（如 截图×N + 语音 + 文本）合并为一个单元。
 */
router.get('/groups', (_req: Request, res: Response): void => {
  const byGroup = new Map<string, Material[]>();
  for (const m of getMaterials()) {
    if (!m.groupId) continue;
    const list = byGroup.get(m.groupId) ?? [];
    list.push(m);
    byGroup.set(m.groupId, list);
  }
  const groups = Array.from(byGroup.entries()).map(([groupId, items]) => ({
    groupId,
    title: items[0]?.title || '学习单元',
    materialIds: items.map(i => i.id),
    types: Array.from(new Set(items.map(i => i.type))),
    count: items.length,
    completedCount: items.filter(i => i.status === 'completed').length,
    /** 单元的合并摘要：各资料摘要拼接（供创建人格时展示） */
    summary: items.map(i => i.summary).filter(Boolean).join('\n') || undefined,
    createdAt: items.reduce((min, i) => (i.createdAt < min ? i.createdAt : min), items[0].createdAt),
  }));
  groups.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  res.json({ success: true, data: groups });
});


router.delete('/materials/:id', async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const materials = getMaterials();
  const index = materials.findIndex(m => m.id === id);

  if (index === -1) {
    res.status(404).json({ success: false, error: 'Material not found' });
    return;
  }

  const material = materials[index];
  if (material.filePath && fs.existsSync(material.filePath)) {
    fs.unlinkSync(material.filePath);
  }

  // 清理视频抽帧目录
  if (material.filePath) {
    const baseName = path.basename(material.filePath, path.extname(material.filePath));
    const framesDir = path.join(uploadDir, 'frames', baseName);
    if (fs.existsSync(framesDir)) {
      fs.rmSync(framesDir, { recursive: true, force: true });
    }
  }

  // 清理向量库中的 chunk 点
  await deleteVectorsByMaterial(id).catch(e => {
    console.warn('Delete vectors failed:', errorMessage(e, String(e)));
  });

  materials.splice(index, 1);
  saveMaterials(materials);
  res.json({ success: true });
});

router.get('/materials/:id', (req: Request, res: Response): void => {
  const { id } = req.params;
  const materials = getMaterials();
  const material = materials.find(m => m.id === id);

  if (!material) {
    res.status(404).json({ success: false, error: 'Material not found' });
    return;
  }

  res.json({ success: true, data: material });
});

/**
 * POST /conflicts —— 资料冲突检测（P3-6）：创建人格前检查所选资料之间是否存在矛盾观点。
 * body: { materialIds: string[] }
 * 返回 { conflicts: Conflict[] }；无冲突/无法判断时返回空数组。
 */
router.post('/conflicts', trialGuard(), async (req: Request, res: Response): Promise<void> => {
  const ids: unknown = req.body?.materialIds;
  if (!Array.isArray(ids) || ids.length < 2) {
    res.json({ success: true, data: { conflicts: [] } });
    return;
  }
  const wanted = new Set(ids.filter((x): x is string => typeof x === 'string'));
  const selected = getMaterials().filter(m => wanted.has(m.id) && m.status === 'completed');
  if (selected.length < 2) {
    res.json({ success: true, data: { conflicts: [] } });
    return;
  }
  try {
    const { conflicts, mock } = await detectConflicts(
      selected.map(m => ({ id: m.id, title: m.title, summary: m.summary, content: m.content }))
    );
    res.json({ success: true, data: { conflicts }, ...(mock ? { degraded: true } : {}) });
  } catch (error) {
    console.error('Conflict detect error:', error);
    res.json({ success: true, data: { conflicts: [] } });
  }
});

router.get('/local-files', (req: Request, res: Response): void => {
  try {
    if (!fs.existsSync(uploadDir)) {
      res.json({ success: true, data: [] });
      return;
    }

    const files = fs.readdirSync(uploadDir);
    const fileInfos = files
      .filter(f => !f.startsWith('.') && f !== 'frames')
      .map(fileName => {
        const filePath = path.join(uploadDir, fileName);
        const stats = fs.statSync(filePath);
        return {
          name: fileName,
          size: stats.size,
          uploadedAt: stats.birthtime,
        };
      })
      .sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());

    res.json({ success: true, data: fileInfos });
  } catch (error) {
    console.error('Error reading local files:', error);
    res.json({ success: true, data: [] });
  }
});

export default router;
