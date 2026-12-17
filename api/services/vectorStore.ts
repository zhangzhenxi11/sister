import { v4 as uuidv4 } from 'uuid';
import { QdrantClient } from '@qdrant/js-client-rest';
import { getMaterials } from '../data/store.js';
import { getLlmOverride } from './llmContext.js';
import { errorMessage } from './errors.js';
import { lexicalSearch } from './vectorSearch.js';

const qdrantHost = process.env.QDRANT_HOST || '127.0.0.1';
const qdrantPort = parseInt(process.env.QDRANT_PORT || '6333');

export const qdrantClient = new QdrantClient({
  host: qdrantHost,
  port: qdrantPort,
});

export const COLLECTION_NAME = 'emotion_ai_materials';

/** 向量检索结果的统一形态（兼容旧调用方：id/content/score） */
export interface SearchHit {
  id: string;
  content: string;
  score: number;
  /** 所属资料 id（chunk 级检索时即 payload.materialId） */
  materialId?: string;
  /** 资料标题 */
  title?: string;
  /** chunk 序号 */
  chunkIndex?: number;
}

export interface AddVectorInput {
  id?: string;
  /** 所属资料 id；chunk 级写入必传 */
  materialId?: string;
  content: string;
  /** chunk 序号 */
  chunkIndex?: number;
  metadata?: Record<string, unknown>;
}

/** embedding 降级为哈希向量时置 true，供上层提示「索引已降级」 */
let lastEmbeddingDegraded = false;

export function isEmbeddingDegraded(): boolean {
  return lastEmbeddingDegraded;
}

export async function initVectorStore(): Promise<void> {
  try {
    const collections = await qdrantClient.getCollections();
    const exists = collections.collections.some(c => c.name === COLLECTION_NAME);

    if (!exists) {
      await qdrantClient.createCollection(COLLECTION_NAME, {
        vectors: {
          size: 1536,
          distance: 'Cosine',
        },
      });
      console.log('Collection created:', COLLECTION_NAME);
    }
  } catch (error) {
    console.error('Failed to init vector store:', error);
    throw error;
  }
}

/**
 * 写入向量。
 *
 * - 传 materialId 时按 chunk 粒度写入（每个 chunk 一个点，id 自动生成），并带上 materialId 便于过滤；
 * - 不传 materialId 时保持旧行为（整份资料单点、使用传入或随机 id）。
 */
export async function addVectors(materials: AddVectorInput[]): Promise<void> {
  const vectors = await Promise.all(
    materials.map(async (m) => {
      const embedding = await getEmbedding(m.content);
      return {
        id: m.id || uuidv4(),
        vector: embedding,
        payload: {
          content: m.content,
          ...(m.materialId ? { materialId: m.materialId } : {}),
          ...(m.chunkIndex !== undefined ? { chunkIndex: m.chunkIndex } : {}),
          ...m.metadata,
        },
      };
    })
  );

  await qdrantClient.upsert(COLLECTION_NAME, {
    wait: true,
    points: vectors,
  });
}

export interface SearchOptions {
  /** 只在这些资料内检索（人格过滤 / 溯源） */
  materialIds?: string[];
}

/**
 * 相似度检索。
 * 支持按 materialId 过滤；Qdrant 不可用时降级到分块级词法检索。
 */
export async function searchSimilar(
  query: string,
  limit: number = 5,
  options?: SearchOptions
): Promise<SearchHit[]> {
  const materialIds = options?.materialIds;

  try {
    const queryEmbedding = await getEmbedding(query);
    const filter = materialIds && materialIds.length > 0
      ? { must: [{ key: 'materialId', match: { any: materialIds } }] }
      : undefined;

    const searchResult = await qdrantClient.search(COLLECTION_NAME, {
      vector: queryEmbedding,
      limit,
      with_payload: true,
      ...(filter ? { filter } : {}),
    });

    return searchResult.map((r) => {
      const payload = (r.payload || {}) as {
        content?: string;
        materialId?: string;
        title?: string;
        chunkIndex?: number;
      };
      return {
        id: r.id as string,
        content: payload.content || '',
        score: r.score,
        materialId: payload.materialId,
        title: payload.title,
        chunkIndex: payload.chunkIndex,
      };
    });
  } catch (error) {
    console.warn('[vectorStore] Qdrant 检索失败，降级为词法检索:', errorMessage(error, String(error)));
    return lexicalFallbackSearch(query, limit, materialIds);
  }
}

/** 降级检索：优先使用已存的分块（material.chunks），没有则退回整篇内容 */
function lexicalFallbackSearch(
  query: string,
  limit: number,
  materialIds?: string[]
): SearchHit[] {
  const materials = getMaterials().filter(
    m => m.status === 'completed' && (!materialIds || materialIds.length === 0 || materialIds.includes(m.id))
  );
  if (materials.length === 0) return [];

  const docs: Array<{
    id: string;
    content: string;
    boostText?: string;
    quizBoost?: number;
    material: (typeof materials)[number];
    chunkIndex?: number;
  }> = [];
  for (const m of materials) {
    const boostText = `${m.title}\n${m.summary || ''}`;
    /** 该资料各 chunk 的自检权重（答错为正 → 优先命中） */
    const quizDelta = new Map<number, number>();
    for (const w of m.quizWeights || []) quizDelta.set(w.chunkIndex, w.delta);
    if (m.chunks && m.chunks.length > 0) {
      m.chunks.forEach((chunk, i) => {
        docs.push({
          id: `${m.id}#${i}`,
          content: chunk,
          boostText,
          quizBoost: quizDelta.get(i),
          material: m,
          chunkIndex: i,
        });
      });
    } else {
      docs.push({ id: m.id, content: m.content || m.summary || '', boostText, material: m });
    }
  }

  const results = lexicalSearch(docs, query, limit);
  return results.map(r => {
    const doc = docs.find(d => d.id === r.id);
    return {
      id: doc?.material.id ?? r.id,
      content: r.content,
      score: r.score,
      materialId: doc?.material.id,
      title: doc?.material.title,
      chunkIndex: doc?.chunkIndex,
    };
  });
}

/** 删除某份资料的全部向量点（按 materialId 过滤） */
export async function deleteVectorsByMaterial(materialId: string): Promise<void> {
  await qdrantClient.delete(COLLECTION_NAME, {
    wait: true,
    filter: {
      must: [{ key: 'materialId', match: { value: materialId } }],
    },
  });
}

export async function deleteVector(id: string): Promise<void> {
  await qdrantClient.delete(COLLECTION_NAME, {
    points: [id],
  });
}

async function getEmbedding(text: string): Promise<number[]> {
  const { default: OpenAI } = await import('openai');

  const override = getLlmOverride();
  const baseURL = override.baseURL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';

  const openai = new OpenAI({
    apiKey: override.apiKey || process.env.OPENAI_API_KEY,
    baseURL: baseURL,
  });

  const embeddingModel = override.model && override.model.includes('embed')
    ? override.model
    : (process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small');

  try {
    const response = await openai.embeddings.create({
      model: embeddingModel,
      input: text,
    });

    if (response.data && response.data[0]) {
      lastEmbeddingDegraded = false;
      return response.data[0].embedding;
    }

    throw new Error('Invalid embedding response');
  } catch (error) {
    console.error('Embedding error:', errorMessage(error, String(error)));
    console.warn('Embedding 降级为哈希向量：语义检索不可用，请检查 embedding 模型配置后调用 /api/learn/reindex 重建索引');
    lastEmbeddingDegraded = true;
    return simpleHashEmbedding(text);
  }
}

function simpleHashEmbedding(text: string): number[] {
  const dimension = 1536;
  const embedding = new Array(dimension).fill(0);

  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    embedding[i % dimension] += char;
    embedding[(i * 7) % dimension] += char * 0.5;
    embedding[(i * 13) % dimension] += char * 0.3;
  }

  const magnitude = Math.sqrt(embedding.reduce((sum, val) => sum + val * val, 0));
  return embedding.map(val => val / (magnitude || 1));
}
