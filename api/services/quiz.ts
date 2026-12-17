/**
 * P3-5 学习问答自检
 *
 * 为一份资料生成 3~5 道校验题（LLM），用户作答后本地批改；
 * 答错的知识点会返回其 chunkIndex，供调用方进行检索权重「主动学习」加成。
 */
import { chatJSON } from './analysis/llm.js';
import { pickArray, pickNumber, pickString } from './json.js';

export interface QuizQuestion {
  id: string;
  question: string;
  /** 选项列表 */
  options: string[];
  /** 正确答案在 options 中的下标 */
  answerIndex: number;
  /** 知识来源的 chunk 序号（溯源 / 答对加成） */
  chunkIndex?: number;
  /** 答案解析 */
  explanation?: string;
}

export interface Quiz {
  materialId: string;
  questions: QuizQuestion[];
}

export interface QuizGrade {
  correct: number;
  total: number;
  results: Array<{ id: string; correct: boolean; chunkIndex?: number; explanation?: string }>;
  /** 答错题涉及的 chunk（用于提高这些 chunk 的检索优先级） */
  wrongChunkIndexes: number[];
  /** 答对题涉及的 chunk */
  rightChunkIndexes: number[];
}

/** 检索权重增量：正数表示该 chunk 需要更多复习（答错），负数表示已掌握（答对） */
export interface QuizWeight {
  chunkIndex: number;
  delta: number;
}

const MOCK_QUIZ: { questions: Array<{ question: string; options: string[]; answerIndex: number; explanation?: string }> } = {
  questions: [
    {
      question: '这份资料的核心主题是什么？',
      options: ['关系沟通与情绪处理', '编程与算法', '烹饪技巧', '旅行攻略'],
      answerIndex: 0,
      explanation: '示例题目（LLM 未返回时使用）',
    },
  ],
};

/** 为一份资料生成校验题（3~5 题） */
export async function generateQuiz(
  material: { id: string; title: string; content?: string; summary?: string; chunks?: string[] }
): Promise<{ quiz: Quiz; mock: boolean }> {
  const source = material.chunks && material.chunks.length > 0
    ? material.chunks.slice(0, 8).map((c, i) => `[片段${i}] ${c}`).join('\n\n')
    : (material.content || material.summary || '').slice(0, 6000);

  const { data, mock } = await chatJSON<{
    questions: Array<{ question: string; options: string[]; answerIndex: number; chunkIndex?: number; explanation?: string }>;
  }>({
    label: 'learn/quiz',
    system: '你是一位出题老师，请根据资料内容出选择题，只输出 JSON。',
    user: `请根据以下资料出 3~5 道单选题，用于检验学习效果。

## 资料标题
${material.title}

## 资料内容
${source}

输出 JSON：
{ "questions": [ { "question": "题干", "options": ["A","B","C","D"], "answerIndex": 0, "chunkIndex": 0, "explanation": "答案解析（引用资料原文）" } ] }

要求：
1. options 必须 4 个选项，answerIndex 是正确选项下标（0~3）；
2. chunkIndex 填写该题依据的片段编号（[片段N] 的 N）；
3. 题目要基于资料原文，不要编造；只输出 JSON。`,
    temperature: 0.4,
    maxTokens: 2000,
    mock: MOCK_QUIZ,
  });

  // 把未知 JSON 逐题收窄为 QuizQuestion
  const rawQuestions: unknown[] = pickArray(data, 'questions');
  const questions: QuizQuestion[] = [];
  rawQuestions.forEach((raw, i) => {
    const question = pickString(raw, 'question').trim();
    const options = pickArray(raw, 'options')
      .map(o => (typeof o === 'string' ? o : pickString(o, 'text')))
      .filter(Boolean);
    if (!question || options.length < 2) return;
    const answerIndex = Math.min(options.length - 1, Math.max(0, Math.round(pickNumber(raw, 'answerIndex', 0))));
    const chunkIndex = pickNumber(raw, 'chunkIndex', -1);
    questions.push({
      id: `q-${i}`,
      question,
      options,
      answerIndex,
      chunkIndex: chunkIndex >= 0 ? chunkIndex : undefined,
      explanation: pickString(raw, 'explanation') || undefined,
    });
  });

  return {
    quiz: { materialId: material.id, questions: questions.slice(0, 5) },
    mock,
  };
}

/**
 * 批改：answers 为与 questions 等长的选项下标数组（-1 表示未作答）。
 */
export function gradeQuiz(quiz: Quiz, answers: number[]): QuizGrade {
  let correct = 0;
  const results: QuizGrade['results'] = [];
  const wrongSet = new Set<number>();
  const rightSet = new Set<number>();

  quiz.questions.forEach((q, i) => {
    const ok = answers[i] === q.answerIndex;
    if (ok) correct += 1;
    results.push({ id: q.id, correct: ok, chunkIndex: q.chunkIndex, explanation: q.explanation });
    if (q.chunkIndex !== undefined) {
      if (ok) rightSet.add(q.chunkIndex);
      else wrongSet.add(q.chunkIndex);
    }
  });

  return {
    correct,
    total: quiz.questions.length,
    results,
    wrongChunkIndexes: Array.from(wrongSet),
    rightChunkIndexes: Array.from(rightSet),
  };
}

/**
 * 把批改结果折算成检索权重增量：
 * - 答错：+0.1（该知识点以后检索更容易命中，强化复习）
 * - 答对：-0.05（已掌握，略微降权）
 * 结果限制在 [-0.2, 0.5]。
 */
export function applyQuizWeights(existing: QuizWeight[] | undefined, grade: QuizGrade): QuizWeight[] {
  const map = new Map<number, number>();
  for (const w of existing || []) map.set(w.chunkIndex, w.delta);
  for (const idx of grade.wrongChunkIndexes) map.set(idx, Math.min(0.5, (map.get(idx) ?? 0) + 0.1));
  for (const idx of grade.rightChunkIndexes) map.set(idx, Math.max(-0.2, (map.get(idx) ?? 0) - 0.05));
  return Array.from(map.entries()).map(([chunkIndex, delta]) => ({ chunkIndex, delta }));
}

/** 清洗作答数组：非法/越界下标一律记为未作答（-1） */
export function sanitizeAnswers(answers: unknown, total: number): number[] {
  if (!Array.isArray(answers)) return new Array(total).fill(-1);
  return Array.from({ length: total }, (_, i) => {
    const v = answers[i];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 4) return v;
    return -1;
  });
}
