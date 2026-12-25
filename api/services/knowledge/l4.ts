/**
 * L4 内化层（L4 Internalization）
 *
 * 定位：把 `docs/L4/` 的静态资料，转成**流水线可直接取用的结构化资产**。
 *
 * 解决的问题（改造前的缺口）：
 *   1. 三症状检测的正则**硬编码**在 selfState.ts 中，改资料不会同步；
 *   2. 六道关卡（SelfGrowthTheme）**只有类型声明、无代码消费**；
 *   3. 第 8 步改写只给抽象原则，**不给 L4 理论原文**，导致"内核校验"名不副实。
 *
 * 本层提供三种取用形态：
 *   - 关卡理论（getChapterTheory）：命中关卡 → 原文关键句，注入改写 prompt
 *   - 症状→关卡映射（symptomTheme）：把症状归到关卡主题，打通成长沉淀链路
 *   - 全部关卡（listAllChapters）：供展示与复盘使用
 *
 * 数据来源：SQLite `l4_chapter` 表（由 scripts/seed-knowledge.mjs 从 docs/L4 抽取）。
 * 本层**不重复**解析文档；文档变更后重跑 seed 即可刷新。
 */
import type { SelfGrowthTheme, SelfSymptom } from '../selfTypes.js';
import { listL4Chapters, getL4ByTheme, type L4ChapterRow } from './db.js';

/**
 * 症状 → 关卡主题映射。
 *
 * 依据 L4 资料的三症状与六关卡的对应关系：
 *   求批准（seeking_approval） → 第1章 approval（求批准 → 我来判断）
 *   怕断联（fear_of_disconnect）→ 第2章 disconnect（怕断联 → 能承受悬）
 *   过解释（over_explaining）  → 第3章 self_proof（急着自证 → 承受误解）
 *
 * 说明：六关卡中剩余三关（rhythm/loss/definition）是更深的阶段，
 * 不直接对应单个症状，由复盘沉淀渐进触及，故此处不映射。
 */
export const SYMPTOM_THEME: Record<SelfSymptom, SelfGrowthTheme> = {
  seeking_approval: 'approval',
  fear_of_disconnect: 'disconnect',
  over_explaining: 'self_proof',
};

/** 关卡主题 → 中文标签（用于展示） */
export const THEME_LABEL: Record<string, string> = {
  approval: '求批准 → 我来判断',
  disconnect: '怕断联 → 能承受悬',
  self_proof: '急着自证 → 承受误解',
  rhythm: '控制女人 → 控制自己',
  loss: '怕失去 → 完成断奶',
  definition: '定义权归还自己',
};

/**
 * 取某关卡的理论依据（原文关键句）。
 *
 * @param theme 关卡主题（approval/disconnect/…）
 * @returns 结构化关卡信息；库中缺失时返回 null
 */
export function getChapterTheory(theme: string): L4ChapterRow | null {
  try {
    return getL4ByTheme(theme) ?? null;
  } catch {
    return null;
  }
}

/** 全部关卡（按章序） */
export function listAllChapters(): L4ChapterRow[] {
  try {
    return listL4Chapters();
  } catch {
    return [];
  }
}

/** 症状 → 关卡理论（便捷入口，供第 8 步直接调用） */
export function theoryForSymptom(symptom: SelfSymptom): L4ChapterRow | null {
  const theme = SYMPTOM_THEME[symptom];
  return theme ? getChapterTheory(theme) : null;
}

/**
 * 为一次状态觉察组装理论块（注入 prompt 用）。
 *
 * 取命中症状对应关卡的关键句，合成一段"L4 依据"文本。
 * 全部未命中（库为空）时返回空串，调用方自行降级。
 */
export function buildTheoryBlock(symptoms: SelfSymptom[]): string {
  if (symptoms.length === 0) return '';

  const seen = new Set<string>();
  const blocks: string[] = [];

  for (const s of symptoms) {
    const chapter = theoryForSymptom(s);
    if (!chapter || seen.has(chapter.theme)) continue;
    seen.add(chapter.theme);
    const label = THEME_LABEL[chapter.theme] || chapter.transformation;
    blocks.push(
      `【第${chapter.seq}关 · ${label}】\n` +
        (chapter.keyPoints || chapter.title)
          .split('\n')
          .map(l => `  · ${l}`)
          .join('\n'),
    );
  }

  return blocks.join('\n');
}
