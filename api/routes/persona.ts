import express, { type Request, type Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import {
  createPersonaAgent,
  generatePersonaFromMaterials,
  adjustKnowledgeWeights,
} from '../services/personaAgent.js';
import type { Persona } from '../data/store.js';
import { getMaterials, getPersonas, addPersona, savePersonas, loadMaterials, loadPersonas, getPersonaById, deletePersona } from '../data/store.js';
import { errorMessage } from '../services/errors.js';
import { pushPersonaToShared, dedupeSharedCopies } from '../services/personaShare.js';
import { isOwnerUid } from '../services/ownerRole.js';
import { trialGuard, planningGuard } from '../services/usage.js';
import { distillPersonaMaterials, rebuildChapterMap, countUncoveredRoots, dropChapterMapNodes } from '../services/personaDistill.js';

const router = express.Router();

loadMaterials();
loadPersonas();

/**
 * 当前请求归属的用户（匿名用 anonymous）。
 * 人格按 userId 隔离：只能看到/操作「自己的」+「没有 userId 的历史共享人格」。
 */
function currentUid(req: Request): string {
  return req.user?.uid ?? 'anonymous';
}

/** 归属判断：自己的，或历史遗留的全局共享（无 userId） */
function isOwnorShared(persona: Persona, uid: string): boolean {
  // 本尊（owner）拥有绝对权限：可见/可操作所有人的人格（2026-12-30）
  if (isOwnerUid(uid)) return true;
  return persona.userId === uid || !persona.userId;
}

/** 按用户过滤后的人格列表（本尊=全部）；共享副本与原件去重（原件标注 sharedId） */
function personasFor(uid: string): Persona[] {
  return dedupeSharedCopies(getPersonas().filter(p => isOwnorShared(p, uid)));
}

router.post('/persona', trialGuard(), planningGuard(), async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, description, style, materialIds = [] } = req.body;

    if (!name && materialIds.length === 0) {
      res.status(400).json({ success: false, error: 'Name or materialIds is required' });
      return;
    }

    let personaData: Omit<Persona, 'id' | 'createdAt' | 'updatedAt'>;
    /** 蒸馏统计（分块数/节点数/耗时）：创建人格接口一并返回，便于验证内化是否成功 */
    let distillStats:
      | {
          totalChunks: number;
          processedChunks: number;
          failedChunks: number;
          points: number;
          branches: number;
          leaves: number;
          leavesWithEvidence?: number;
          caseLeaves?: number;
          chapters?: number;
          mapOk?: boolean;
          durationMs: number;
          rawSamples?: string[];
        }
      | undefined;

    if (materialIds.length > 0) {
      const allMaterials = getMaterials();
      console.log('All materials in store:', allMaterials.map(m => ({ id: m.id, title: m.title, status: m.status })));
      
      const selectedMaterials = allMaterials.filter(m => materialIds.includes(m.id) && m.status === 'completed');
      console.log('Selected materials:', selectedMaterials.map(m => ({ id: m.id, title: m.title, contentLength: m.content?.length })));
      
      if (selectedMaterials.length === 0) {
        res.status(400).json({ success: false, error: 'No valid materials found. Please upload and process materials first.' });
        return;
      }

      // ---- ① 分块全文蒸馏：逐块抽观点 → 合并去重 → 层级树（root→branch→leaf）----
      const distill = await distillPersonaMaterials(
        selectedMaterials.map(m => ({
          id: m.id,
          title: m.title,
          content: m.content || m.summary || '',
        })),
        { concurrency: 4 },
      );

      // ---- ② 用人格画像（名称/描述/规则）——用蒸馏出的观点，而不是 summary ----
      const distilledPoints = distill.nodes
        .filter(n => n.type !== 'root' && n.type !== 'branch')
        .map(n => n.content);
      personaData = {
        ...(await generatePersonaFromMaterials(
          selectedMaterials.map(m => ({
            id: m.id,
            content: m.content || m.summary || '',
            summary: m.summary,
            type: m.type,
          })),
          name,
          distilledPoints,
        )),
        // ③ 知识图谱 = 层级树（覆盖之前 generate 里的平铺节点）
        knowledgeGraph: distill.nodes,
        isActive: false,
      };

      // ④ 蒸馏统计（耗时/节点数/覆盖率）——返回给前端，也能在 persona.stats 看
      distillStats = distill.stats;
    } else {
      personaData = {
        name: name || 'AI人格',
        description: description || '',
        style: style || 'gentle',
        systemPrompt: description || '你是一个温暖的AI情感助手。',
        knowledgeGraph: [],
        rules: [
          {
            id: 'rule-1',
            name: '基本规则',
            description: '保持友好和专业',
            priority: 1,
            action: '保持友好和专业',
          },
        ],
        isActive: false,
        stats: {
          totalConversations: 0,
          successfulInteractions: 0,
          failedInteractions: 0,
          feedbackScores: [],
          lastUpdated: new Date(),
        },
      };
    }

    const persona: Persona = {
      ...personaData,
      id: uuidv4(),
      userId: currentUid(req),
      isActive: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      materialIds,
    };
    // 蒸馏统计持久化到 persona.stats（「怎么知道做成了」的可查证据）
    if (distillStats) {
      persona.stats = { ...(persona.stats || { totalConversations: 0, successfulInteractions: 0, failedInteractions: 0, feedbackScores: [], lastUpdated: new Date() }), distill: distillStats as Persona['stats']['distill'] };
    }

    addPersona(persona);

    // 附带蒸馏统计：方便「怎么知道做成了」——前端可展示，接口可核查
    res.json({ success: true, data: persona, distill: distillStats });
  } catch (error) {
    console.error('Create persona error:', error);
    res.status(500).json({ success: false, error: 'Failed to create persona' });
  }
});

/**
 * POST /persona/stream —— 流式创建人格（SSE 进度）。
 *
 * 事件：
 *   event: step  { step, name, status, detail? }  进度（分块抽取按块推进）
 *   event: done  { persona, distill }             完成（含蒸馏统计：节点数/耗时/覆盖率）
 *   event: error { message }
 *
 * 为什么单独开一条：分块全文抽取要逐块调 LLM（一本 10 万字书 ≈ 60 块 ≈ 1-3 分钟），
 * 同步请求看不到进度、不知道卡在哪；SSE 能实时看到「第几块/共几块」和最终耗时。
 */
router.post('/persona/stream', trialGuard(), planningGuard(), async (req: Request, res: Response): Promise<void> => {
  const { name, materialIds = [] } = req.body || {};
  const ids: string[] = Array.isArray(materialIds) ? materialIds.filter((x: unknown): x is string => typeof x === 'string') : [];

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  // 心跳保活（SSE 长时间无数据会被网关/浏览器掐断）
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);
  res.on('close', () => clearInterval(heartbeat));

  try {
    if (ids.length === 0) {
      send('error', { message: 'materialIds 不能为空' });
      res.end();
      return;
    }
    const selectedMaterials = getMaterials().filter(m => ids.includes(m.id) && m.status === 'completed');
    if (selectedMaterials.length === 0) {
      send('error', { message: '没有可用的已完成资料' });
      res.end();
      return;
    }

    // ★内部批处理（2026-12-31）：资料多时按 8 篇/批循环蒸馏再合并成「一个人格」——
    // 对用户零感知（仍是「选 N 篇 → 点创建」），但保证每批时长可控、失败可上报。
    const DISTILL_BATCH_SIZE = 8;
    const batches: Array<typeof selectedMaterials> = [];
    for (let i = 0; i < selectedMaterials.length; i += DISTILL_BATCH_SIZE) {
      batches.push(selectedMaterials.slice(i, i + DISTILL_BATCH_SIZE));
    }
    send('step', { step: 1, name: '开始蒸馏资料', status: 'done', detail: `${selectedMaterials.length} 份资料${batches.length > 1 ? ` · 分 ${batches.length} 批` : ''}` });

    /** 跨批去重集合：已采纳叶子的 pointKey（传给下一批） */
    const seenPoints: string[] = [];
    /** 汇总结果节点（批与批之间合并） */
    let mergedNodes: Persona['knowledgeGraph'] = [];
    /** 失败批记录：{ batch, failedChunks, totalChunks } */
    const failedBatches: Array<{ batch: number; failedChunks: number; totalChunks: number }> = [];
    /** 汇总统计 */
    const totalStats = {
      totalChunks: 0, processedChunks: 0, failedChunks: 0, points: 0, branches: 0, leaves: 0,
      leavesWithEvidence: 0, caseLeaves: 0, durationMs: 0,
    };

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      send('step', {
        step: 2 + bi * 1000,
        name: `蒸馏第 ${bi + 1}/${batches.length} 批（${batch.length} 份）`,
        status: 'running',
        detail: bi === 0 ? '' : `已累计 ${totalStats.leaves} 条观点`,
      });
      const distill = await distillPersonaMaterials(
        batch.map(m => ({ id: m.id, title: m.title, content: m.content || m.summary || '' })),
        {
          concurrency: 4,
          existingPoints: seenPoints,
          onProgress: (info) => {
            if (info.phase === 'extracting') {
              send('step', {
                step: 2 + bi * 1000 + 1,
                name: `第 ${bi + 1}/${batches.length} 批 · 抽取观点 ${info.done}/${info.total} 块`,
                status: info.done >= info.total ? 'done' : 'running',
                detail: `本块 +${info.points ?? 0} 条 · 累计 ${totalStats.leaves + (info.totalPoints ?? 0)} 条`,
              });
            } else if (info.phase === 'merging') {
              send('step', { step: 2 + bi * 1000 + 2, name: `第 ${bi + 1}/${batches.length} 批 · 合并主题与观点树`, status: 'done' });
            }
          },
        },
      );
      // 合并本批节点（去掉本批临时总图的 map/chapter 节点，统一在全部批结束后重建一次总图）
      const batchNodes = distill.nodes.filter(n => String(n.type) !== 'map' && String(n.type) !== 'chapter');
      // 记录本批新采纳的叶子去重键（供下一批跨批去重）
      for (const n of batchNodes) {
        if (['concept', 'strategy', 'example', 'rule'].includes(String(n.type))) {
          const key = (n.content || '').replace(/[\s，。、；：？！,.!?;:]+/g, '').toLowerCase();
          if (key.length >= 4) seenPoints.push(key);
        }
      }
      // 复原资料 root 的 parentId（避免指向被丢弃的临时 chapter）
      const cleaned = batchNodes.map(n => (n.type === 'root' && n.parentId && String(n.parentId).startsWith('chapter-')
        ? { ...n, parentId: undefined }
        : n));
      mergedNodes = [...mergedNodes, ...cleaned];

      const s = distill.stats;
      totalStats.totalChunks += s.totalChunks;
      totalStats.processedChunks += s.processedChunks;
      totalStats.failedChunks += s.failedChunks;
      totalStats.points += s.points;
      totalStats.branches += s.branches;
      totalStats.leaves += s.leaves;
      totalStats.leavesWithEvidence += s.leavesWithEvidence ?? 0;
      totalStats.caseLeaves += s.caseLeaves ?? 0;
      totalStats.durationMs += s.durationMs;
      if (s.failedChunks > 0) {
        failedBatches.push({ batch: bi + 1, failedChunks: s.failedChunks, totalChunks: s.totalChunks });
        send('step', {
          step: 2 + bi * 1000 + 2,
          name: `第 ${bi + 1}/${batches.length} 批 · 有 ${s.failedChunks} 块失败（已跳过）`,
          status: 'done',
        });
      }
      send('step', {
        step: 2 + bi * 1000 + 2,
        name: `第 ${bi + 1}/${batches.length} 批完成`,
        status: 'done',
        detail: `本批 +${s.leaves} 条 · 累计 ${totalStats.leaves} 条`,
      });
    }

    // ★总图重建（全部批结束后，用全部资料重算一次章节）
    let chapters = 0;
    let mapOk = false;
    let uncovered = 0;
    if (batches.length > 0 && selectedMaterials.length >= 2) {
      send('step', { step: 2 + batches.length * 1000, name: '重建总图（章节）', status: 'running' });
      try {
        const rebuilt = await rebuildChapterMap(
          mergedNodes as never,
          selectedMaterials.map(m => ({ id: m.id, title: m.title || '学习资料' })),
        );
        mergedNodes = rebuilt.nodes as never;
        chapters = rebuilt.chapters;
        mapOk = rebuilt.mapOk;
        uncovered = rebuilt.uncovered;
      } catch (e) {
        console.warn('[persona/stream] 总图重建失败（保留各资料树）:', errorMessage(e, String(e)));
      }
      send('step', { step: 2 + batches.length * 1000, name: `总图：${chapters} 章${uncovered > 0 ? `（未挂章 ${uncovered} 篇）` : ''}`, status: 'done' });
    }

    const distillStats = {
      ...totalStats,
      chapters,
      mapOk,
      ...(uncovered > 0 ? { uncovered } : {}),
      ...(failedBatches.length > 0 ? { failedBatches } : {}),
    };

    const distilledPoints = mergedNodes.filter(n => n.type !== 'root' && n.type !== 'branch').map(n => n.content);
    send('step', { step: 0, name: '生成人格画像', status: 'running' });
    const personaData = {
      ...(await generatePersonaFromMaterials(
        selectedMaterials.map(m => ({ id: m.id, content: m.content || m.summary || '', summary: m.summary, type: m.type })),
        name,
        distilledPoints,
      )),
      knowledgeGraph: mergedNodes,
      isActive: false,
    };
    send('step', { step: 0, name: '生成人格画像', status: 'done' });

    const persona: Persona = {
      ...personaData,
      id: uuidv4(),
      userId: currentUid(req),
      isActive: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      materialIds: ids,
    };
    persona.stats = {
      ...(persona.stats || { totalConversations: 0, successfulInteractions: 0, failedInteractions: 0, feedbackScores: [], lastUpdated: new Date() }),
      distill: distillStats as Persona['stats']['distill'],
    };
    addPersona(persona);

    if (distillStats.leaves === 0) {
      console.warn(
        `[persona/stream] 蒸馏完成但抽到 0 条观点（blocks已处理 ${distillStats.processedChunks}）——` +
        `知识树只有 root，人格未内化资料。请检查模型返回格式。`
      );
    }
    send('done', { persona, distill: distillStats });
  } catch (error) {
    console.error('Persona stream error:', error);
    send('error', { message: errorMessage(error, '创建人格失败') });
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});

router.get('/personas', (req: Request, res: Response): void => {
  const personas = personasFor(currentUid(req));
  res.json({ success: true, data: personas });
});

router.get('/persona/:id', (req: Request, res: Response): void => {
  const { id } = req.params;
  const persona = getPersonas().find(p => p.id === id && isOwnorShared(p, currentUid(req)));

  if (!persona) {
    res.status(404).json({ success: false, error: 'Persona not found' });
    return;
  }

  // 内化结果的可验证视图：树形统计 + 主题列表（不新增前端页面，仅供 API 核查）
  const kg = persona.knowledgeGraph || [];
  const summary = {
    totalNodes: kg.length,
    roots: kg.filter(n => n.type === 'root').length,
    branches: kg.filter(n => n.type === 'branch').length,
    leaves: kg.filter(n => n.type !== 'root' && n.type !== 'branch').length,
    themes: kg.filter(n => n.type === 'branch').map(n => n.content).slice(0, 30),
    /** 总图（2026-12-31）：章节列表 map → chapter → root → branch → leaf */
    hasMap: kg.some(n => String(n.type) === 'map'),
    chapters: kg.filter(n => String(n.type) === 'chapter').map(n => n.content),
    distill: persona.stats?.distill ?? null,
  };
  res.json({ success: true, data: persona, treeSummary: summary });
});

router.put('/persona/:id/activate', (req: Request, res: Response): void => {
  const { id } = req.params;
  const uid = currentUid(req);
  const personas = getPersonas();
  const target = personas.find(p => p.id === id && isOwnorShared(p, uid));
  if (!target) {
    res.status(404).json({ success: false, error: 'Persona not found' });
    return;
  }
  // 只改「自己的」人格的激活态，不碰别人的；历史共享人格（无 userId）不改其状态
  personas.forEach((p) => {
    if (p.userId === uid) {
      p.isActive = p.id === id;
    }
  });
  savePersonas(personas);
  const activated = personas.find(p => p.id === id) || target;
  res.json({ success: true, data: activated });
});

router.put('/persona/:id', (req: Request, res: Response): void => {
  const { id } = req.params;
  const { name, description, style, systemPrompt, rules, knowledgeGraph, frames, voiceSamples, lessons } = req.body;

  const uid = currentUid(req);
  const personas = getPersonas();
  const index = personas.findIndex(p => p.id === id && isOwnorShared(p, uid));

  if (index === -1) {
    res.status(404).json({ success: false, error: 'Persona not found' });
    return;
  }

  /**
   * frames（阶段流，2027-01-01 方案 A）：
   * 「线」= nodes（按 order 的阶段），「面」= principles（贯穿原则）。
   * 校验：数组；每项 kind=long|short + nodes 数组（每节点 stage/order 必填）；principles 数组。
   * 只允许 owner 更新（与 knowledgeGraph 同权限口径）。
   */
  let nextFrames = personas[index].frames;
  if (frames !== undefined) {
    if (personas[index].userId !== uid && !isOwnerUid(uid)) {
      res.status(403).json({ success: false, error: '只能更新自己的人格阶段流' });
      return;
    }
    if (!Array.isArray(frames)) {
      res.status(400).json({ success: false, error: 'frames 必须是数组' });
      return;
    }
    for (const f of frames as Array<Record<string, unknown>>) {
      if (!f || (f.kind !== 'long' && f.kind !== 'short')) {
        res.status(400).json({ success: false, error: 'frames 每项 kind 必须是 long 或 short' });
        return;
      }
      if (!Array.isArray(f.nodes) || f.nodes.length === 0) {
        res.status(400).json({ success: false, error: 'frames 每项必须含非空 nodes 数组' });
        return;
      }
      for (const n of f.nodes as Array<Record<string, unknown>>) {
        if (!n || typeof n.stage !== 'string' || !n.stage.trim() || typeof n.order !== 'number') {
          res.status(400).json({ success: false, error: 'frames.nodes 每项需 stage(number) 且 order(number)' });
          return;
        }
      }
      if (f.principles !== undefined && !Array.isArray(f.principles)) {
        res.status(400).json({ success: false, error: 'frames.principles 必须是数组' });
        return;
      }
    }
    nextFrames = frames;
  }

  /**
   * voiceSamples（表达层，2027-01-02 P1）：
   * 「怎么说出口」的真实往返样本（对方原话 / 我们原话 / 反应 / 要点）。
   * 校验：数组；每项 them 与 us 必填（非空字符串）。
   */
  let nextVoiceSamples = personas[index].voiceSamples;
  if (voiceSamples !== undefined) {
    if (personas[index].userId !== uid && !isOwnerUid(uid)) {
      res.status(403).json({ success: false, error: '只能更新自己的人格表达样本' });
      return;
    }
    if (!Array.isArray(voiceSamples)) {
      res.status(400).json({ success: false, error: 'voiceSamples 必须是数组' });
      return;
    }
    for (const s of voiceSamples as Array<Record<string, unknown>>) {
      if (!s || typeof s.them !== 'string' || !s.them.trim() || typeof s.us !== 'string' || !s.us.trim()) {
        res.status(400).json({ success: false, error: 'voiceSamples 每项需含非空 them 与 us' });
        return;
      }
    }
    nextVoiceSamples = voiceSamples;
  }

  /**
   * lessons（复盘教训，2027-01-02 P2）：
   * 复盘指出的「问题点 + 该怎么回」——来自真实复盘，不是凭空写的原则。
   * 校验：数组；每项 point 必填（非空字符串）。
   */
  let nextLessons = personas[index].lessons;
  if (lessons !== undefined) {
    if (personas[index].userId !== uid && !isOwnerUid(uid)) {
      res.status(403).json({ success: false, error: '只能更新自己的人格教训' });
      return;
    }
    if (!Array.isArray(lessons)) {
      res.status(400).json({ success: false, error: 'lessons 必须是数组' });
      return;
    }
    for (const l of lessons as Array<Record<string, unknown>>) {
      if (!l || typeof l.point !== 'string' || !l.point.trim()) {
        res.status(400).json({ success: false, error: 'lessons 每项需含非空 point' });
        return;
      }
    }
    nextLessons = lessons;
  }

  /**
   * knowledgeGraph 更新（2026-12-29）：
   * 合并九术进人格（方案 B）需要把整棵知识树写回，原 PUT 只更新元数据字段。
   * 只允许「自己的」人格更新 knowledgeGraph（共享人格不改，防止串改）；
   * 结构校验：必须是数组，每项有 id + content，parentId 指向存在的节点（防断链）。
   */
  let nextGraph = personas[index].knowledgeGraph;
  if (knowledgeGraph !== undefined) {
    if (personas[index].userId !== uid && !isOwnerUid(uid)) {
      res.status(403).json({ success: false, error: '只能更新自己的人格知识树' });
      return;
    }
    if (!Array.isArray(knowledgeGraph) || knowledgeGraph.length === 0) {
      res.status(400).json({ success: false, error: 'knowledgeGraph 必须是非空数组' });
      return;
    }
    const ids = new Set<string>();
    for (const n of knowledgeGraph as Array<Record<string, unknown>>) {
      if (!n || typeof n.id !== 'string' || typeof n.content !== 'string' || !n.content.trim()) {
        res.status(400).json({ success: false, error: 'knowledgeGraph 节点缺少 id/content' });
        return;
      }
      if (ids.has(n.id)) {
        res.status(400).json({ success: false, error: `knowledgeGraph 存在重复 id：${n.id}` });
        return;
      }
      ids.add(n.id);
    }
    for (const n of knowledgeGraph as Array<Record<string, unknown>>) {
      if (typeof n.parentId === 'string' && n.parentId && !ids.has(n.parentId)) {
        res.status(400).json({ success: false, error: `knowledgeGraph 断链：${String(n.id)} 的 parentId 不存在` });
        return;
      }
    }
    nextGraph = knowledgeGraph;
  }

  personas[index] = {
    ...personas[index],
    name: name || personas[index].name,
    description: description || personas[index].description,
    style: style || personas[index].style,
    systemPrompt: systemPrompt || personas[index].systemPrompt,
    rules: rules || personas[index].rules,
    knowledgeGraph: nextGraph,
    ...(nextFrames !== undefined ? { frames: nextFrames } : {}),
    ...(nextVoiceSamples !== undefined ? { voiceSamples: nextVoiceSamples } : {}),
    ...(nextLessons !== undefined ? { lessons: nextLessons } : {}),
    updatedAt: new Date(),
  };

  savePersonas(personas);
  res.json({ success: true, data: personas[index] });
});

/**
 * POST /persona/:id/remap —— ★总图修复（2026-12-31）：对旧人格重算一次总图，
 * 把「有总图但没挂到任何章上的资料 root」兜底收进「综合」章（mapChapters 已内置兜底）。
 * 仅用于修复历史数据（比如 49 篇只归了 12 章那次），正常新建不需要调。
 */
router.post('/persona/:id/remap', async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const uid = currentUid(req);
    const personas = getPersonas();
    const target = personas.find(p => p.id === id && isOwnorShared(p, uid));
    if (!target) {
      res.status(404).json({ success: false, error: '人格不存在' });
      return;
    }
    const kg = (target.knowledgeGraph || []) as never[];
    const before = countUncoveredRoots(kg as never);
    const titles = (target.materialIds || []).map(mid => {
      const m = getMaterials().find(x => x.id === mid);
      return { id: mid, title: m?.title || mid };
    });
    const rebuilt = await rebuildChapterMap(kg as never, titles);
    target.knowledgeGraph = rebuilt.nodes;
    target.updatedAt = new Date();
    savePersonas(personas);
    res.json({
      success: true,
      data: {
        personaId: id,
        chapters: rebuilt.chapters,
        mapOk: rebuilt.mapOk,
        before,
        after: rebuilt.uncovered,
        totalNodes: target.knowledgeGraph.length,
      },
    });
  } catch (error) {
    console.error('Persona remap error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, '总图修复失败') });
  }
});

router.delete('/persona/:id', (req: Request, res: Response): void => {
  const { id } = req.params;
  const uid = currentUid(req);
  const personas = getPersonas();
  const target = personas.find(p => p.id === id);
  if (!target) {
    res.status(404).json({ success: false, error: '人格不存在' });
    return;
  }
  // 只能删自己的；别人的人格 / 历史共享人格（无 userId）不可删
  // 例外：本尊（owner）拥有绝对权限，可删任意人格（含别人的私有）
  if (target.userId !== uid && !isOwnerUid(uid)) {
    res.status(404).json({ success: false, error: '人格不存在' });
    return;
  }
  const next = personas.filter(p => p.id !== id);
  savePersonas(next);
  res.json({ success: true });
});

/**
 * POST /persona/:id/publish —— 用户把自己的私有（或已有共享）人格**推送到共享库**。
 *
 * 共享规则（2026-12-29 用户定稿）：
 *   - 公开到所有人可见（共享人格 userId 留空，`/chat/thoughts` 已按 `!p.userId` 过滤）
 *   - 不需要审核
 *   - 权限：必须登录，且只能推自己的（persona.userId === 当前 uid）
 *   - 复制一份 `shared-xxx`（原私有不动）→ 下架不影响原数据，用户仍可改自己的那份
 *
 * 幂等：同一个人的同一个名字重复推送返回已存在的那份共享副本，不重复创建。
 */
router.post('/persona/:id/publish', (req: Request, res: Response): void => {
  const uid = req.user?.uid;
  if (!uid) {
    res.status(401).json({ success: false, error: '请先登录' });
    return;
  }
  const persona = getPersonaById(req.params.id);
  if (!persona) {
    res.status(404).json({ success: false, error: 'Persona not found' });
    return;
  }
  // 只能推自己的私有（或自己已共享的那份）；别人的私有 / 历史共享不可越权推
  // 例外：本尊（owner，2026-12-30）拥有绝对权限，可推任意人格
  if (persona.userId !== uid && !isOwnerUid(uid)) {
    res.status(403).json({ success: false, error: '只能推送自己的人格' });
    return;
  }
  const { persona: shared, alreadyShared } = pushPersonaToShared(persona);
  console.log(
    `[persona] 用户 ${uid} ${alreadyShared ? '再次' : ''}推送人格「${persona.name}」→ 共享 ${shared.id}`,
  );
  res.json({
    success: true,
    data: { ...shared, alreadyShared },
    message: alreadyShared
      ? `人格「${persona.name}」已在共享库中（所有用户可见）`
      : `已推送人格「${persona.name}」，所有用户刷新后可见`,
  });
});

/**
 * DELETE /persona/:id/unpublish —— 用户撤回自己推送的共享人格（下架）。
 *
 * 只能撤自己推送的那份（共享副本的 sourceUserId === 当前 uid）；不影响私有原数据。
 * 后台有更彻底的下架能力（admin /personas/:id/unpublish 可下架任意共享人格）。
 */
router.delete('/persona/:id/unpublish', (req: Request, res: Response): void => {
  const uid = req.user?.uid;
  if (!uid) {
    res.status(401).json({ success: false, error: '请先登录' });
    return;
  }
  const target = getPersonaById(req.params.id);
  if (!target) {
    res.status(404).json({ success: false, error: '人格不存在' });
    return;
  }
  if (target.userId) {
    res.status(400).json({ success: false, error: '该人格不是共享人格，无需撤回' });
    return;
  }
  // 本尊（owner）可撤回任意共享人格；普通用户只能撤自己推送的那份
  if (target.sourceUserId !== uid && !isOwnerUid(uid)) {
    res.status(403).json({ success: false, error: '只能撤回自己推送的共享人格' });
    return;
  }
  const ok = deletePersona(target.id);
  console.log(`[persona] 用户 ${uid} 撤回共享人格「${target.name}」（${target.id}）：${ok ? '成功' : '失败'}`);
  res.json({ success: ok, data: { id: target.id, name: target.name } });
});

/**
 * POST /persona/:id/learn —— 增量学习（P3-2）：把新资料并入已有人格。
 *
 * body: { materialIds: string[] }
 * - 把 materialIds 追加进 persona.materialIds（去重）
 * - 用新资料摘要合并进 knowledgeGraph（同 sourceMaterialId 更新而非重复）
 * - 更新 updatedAt
 */
router.post('/persona/:id/learn', trialGuard(), (req: Request, res: Response): void => {
  const persona = getPersonas().find(p => p.id === req.params.id && isOwnorShared(p, currentUid(req)));
  if (!persona) {
    res.status(404).json({ success: false, error: 'Persona not found' });
    return;
  }

  const rawIds = req.body?.materialIds;
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    res.status(400).json({ success: false, error: 'materialIds 不能为空' });
    return;
  }

  const wanted = new Set(rawIds.filter((x: unknown): x is string => typeof x === 'string'));
  const newMaterials = getMaterials().filter(m => wanted.has(m.id) && m.status === 'completed');
  if (newMaterials.length === 0) {
    res.status(400).json({ success: false, error: '没有可用的已完成资料' });
    return;
  }

  // 增量学习 = 对新资料跑一遍「分块全文蒸馏」（与创建人格同一逻辑），
  // 然后把新树节点合并进现有 knowledgeGraph（同 sourceMaterialId 的旧节点/旧子树先清掉）
  void (async () => {
    try {
      const distill = await distillPersonaMaterials(
        newMaterials.map(m => ({ id: m.id, title: m.title, content: m.content || m.summary || '' })),
        { concurrency: 4 },
      );

      // 新资料的旧节点（若有）先移除：同 sourceMaterialId 的节点由新蒸馏结果替换
      const newIds = new Set(newMaterials.map(m => m.id).filter(Boolean));
      const kept = (persona.knowledgeGraph || []).filter(n => !n.sourceMaterialId || !newIds.has(n.sourceMaterialId));
      // 旧总图节点（map / chapter）由本轮重建统一重来，先摘掉避免残留指向已删资料
      // 注：KnowledgeNode.type 联合里没有 'map'/'chapter'（运行时才有），dropChapterMapNodes 内部用 String 比
      const keptWithoutMap = dropChapterMapNodes(kept);
      let mergedGraph = [...keptWithoutMap, ...distill.nodes];

      const existingIds = new Set(persona.materialIds || []);
      for (const m of newMaterials) existingIds.add(m.id);

      // ★P0（2027-01-02）：增量喂资料后必须重建总图（章节），否则新资料「没归章」、
      //   检索时按章定位不到它。与创建人格的「批后重建总图」同一逻辑。
      let chapters = 0;
      let mapOk = false;
      let uncovered = 0;
      const allTitles = Array.from(existingIds)
        .map(mid => {
          const m = getMaterials().find(x => x.id === mid);
          return { id: mid, title: m?.title || mid };
        })
        .filter(x => x.title);
      if (mergedGraph.length > 0 && allTitles.length >= 2) {
        try {
          const rebuilt = await rebuildChapterMap(mergedGraph as never, allTitles);
          mergedGraph = rebuilt.nodes as never;
          chapters = rebuilt.chapters;
          mapOk = rebuilt.mapOk;
          uncovered = rebuilt.uncovered;
        } catch (e) {
          console.warn('[persona/learn] 总图重建失败（保留各资料树）:', errorMessage(e, String(e)));
        }
      }

      persona.materialIds = Array.from(existingIds);
      persona.knowledgeGraph = mergedGraph;
      persona.updatedAt = new Date();
      if (!persona.stats) {
        persona.stats = { totalConversations: 0, successfulInteractions: 0, failedInteractions: 0, feedbackScores: [], lastUpdated: new Date() };
      }
      persona.stats = {
        ...persona.stats,
        distill: { ...(distill.stats as Persona['stats']['distill']), chapters, mapOk, ...(uncovered > 0 ? { uncovered } : {}) },
      };
      savePersonas(getPersonas());

      res.json({
        success: true,
        data: {
          personaId: persona.id,
          added: distill.stats.leaves,
          updated: 0,
          totalMaterials: persona.materialIds.length,
          totalKnowledgeNodes: persona.knowledgeGraph.length,
          chapters,
          mapOk,
          uncovered,
          distill: distill.stats,
        },
      });
    } catch (error) {
      console.error('Persona learn error:', error);
      res.status(500).json({ success: false, error: errorMessage(error, '增量学习失败') });
    }
  })();
});

router.post('/persona/:id/feedback', (req: Request, res: Response): void => {
  const { id } = req.params;
  const { feedback, usedNodeIds } = req.body;

  const personas = getPersonas();
  const persona = personas.find(p => p.id === id && isOwnorShared(p, currentUid(req)));

  if (!persona) {
    res.status(404).json({ success: false, error: 'Persona not found' });
    return;
  }

  if (!persona.stats) {
    persona.stats = {
      totalConversations: 0,
      successfulInteractions: 0,
      failedInteractions: 0,
      feedbackScores: [],
      lastUpdated: new Date(),
    };
  }

  persona.stats.totalConversations++;
  const fb: 'positive' | 'negative' | 'neutral' =
    feedback === 'positive' ? 'positive' : feedback === 'negative' ? 'negative' : 'neutral';
  if (fb === 'positive') {
    persona.stats.successfulInteractions++;
    persona.stats.feedbackScores.push(1);
  } else if (fb === 'negative') {
    persona.stats.failedInteractions++;
    persona.stats.feedbackScores.push(-1);
  } else {
    persona.stats.feedbackScores.push(0);
  }
  persona.stats.lastUpdated = new Date();

  // P3-3：按反馈调整知识节点权重。
  // usedNodeIds 未传时：正反馈奖励「最近被用过」的节点（lastUsedAt），负反馈只衰减未被使用的节点。
  if (Array.isArray(persona.knowledgeGraph) && persona.knowledgeGraph.length > 0) {
    const explicit = Array.isArray(usedNodeIds)
      ? usedNodeIds.filter((x: unknown): x is string => typeof x === 'string')
      : null;
    const targetIds = explicit ?? (fb === 'positive'
      ? persona.knowledgeGraph.filter(n => n.lastUsedAt).map(n => n.id)
      : []);
    persona.knowledgeGraph = adjustKnowledgeWeights(persona.knowledgeGraph, targetIds, fb);
  }

  // P2（2027-01-02）：反馈也要动「表达样本」的权重——
  //   正反馈：样本权重 ×1.1（封顶 2）；负反馈：×0.9（封底 0.5）；neutral 不动。
  //   纯数据（weight 在 voiceSamples 上），不改结构。
  if (Array.isArray(persona.voiceSamples) && persona.voiceSamples.length > 0 && fb !== 'neutral') {
    const factor = fb === 'positive' ? 1.1 : 0.9;
    persona.voiceSamples = persona.voiceSamples.map(s => {
      const w = typeof s.weight === 'number' ? s.weight : 1;
      const next = Math.max(0.5, Math.min(2, w * factor));
      return { ...s, weight: Math.round(next * 100) / 100 };
    });
  }

  savePersonas(personas);
  res.json({ success: true });
});

router.post('/persona/:id/reflect', trialGuard(), async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;

  const personas = getPersonas();
  const persona = personas.find(p => p.id === id && isOwnorShared(p, currentUid(req)));

  if (!persona) {
    res.status(404).json({ success: false, error: 'Persona not found' });
    return;
  }

  try {
    const agent = createPersonaAgent(persona);
    const reflection = await agent.reflect();
    res.json({ success: true, data: reflection });
  } catch (error) {
    console.error('Reflect error:', error);
    res.status(500).json({ success: false, error: 'Reflection failed' });
  }
});

router.post('/persona/:id/chat', trialGuard(), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { message, conversationHistory = [], useRag = true } = req.body;
    
    console.log('=== Incoming Chat Request ===');
    console.log('personaId:', id);
    console.log('message:', message);
    console.log('message length:', message?.length);
    console.log('useRag:', useRag);
    
    if (!message) {
      res.status(400).json({ success: false, error: 'Message is required' });
      return;
    }

    const personas = getPersonas();
    const persona = personas.find(p => p.id === id && isOwnorShared(p, currentUid(req)));

    if (!persona) {
      res.status(404).json({ success: false, error: 'Persona not found' });
      return;
    }

    const agent = createPersonaAgent(persona);

    const response = await agent.process({
      userMessage: message,
      conversationHistory,
      useRag: true,
    });

    res.json({
      success: response.success,
      data: {
        response: response.response,
        metadata: response.metadata,
      },
      error: response.error,
    });
  } catch (error) {
    console.error('Persona chat error:', error);
    res.status(500).json({ success: false, error: errorMessage(error, 'Chat failed') });
  }
});

export default router;
