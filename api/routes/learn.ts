import express, { type Request, type Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { processVideo, processAudio, processImage, processText, processPdf, type MaterialType } from '../services/multimodal.js';
import { addVectors, deleteVectorsByMaterial, isEmbeddingDegraded } from '../services/vectorStore.js';
import { chunkText } from '../services/chunking.js';
import { getMaterials, addMaterial, saveMaterials, loadMaterials, type Material } from '../data/store.js';
import { errorMessage } from '../services/errors.js';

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

/** 按类型做内容提取 */
async function extractByType(materialType: MaterialType, filePath: string) {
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
  async (req: Request, res: Response): Promise<void> => {
    try {
      if (!req.file) {
        res.status(400).json({ success: false, error: 'No file uploaded' });
        return;
      }

      const autoType = detectFileType(req.file.originalname);
      const { type, title = req.file.originalname, description = '' } = req.body;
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
        // 处理失败：落库状态 + 原因，便于前端重试
        material.status = 'failed';
        material.error = errorMessage(processError, '处理失败');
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
router.post('/materials/:id/reprocess', async (req: Request, res: Response): Promise<void> => {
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
    material.status = 'failed';
    material.error = errorMessage(error, '重新处理失败');
    saveMaterials(getMaterials());
    res.status(500).json({ success: false, error: material.error, data: material });
  }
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
