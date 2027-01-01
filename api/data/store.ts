import path from 'path';
import fs from 'fs';
import type { AnalysisFeedback, AnalysisResult } from '../services/analysis/types.js';
import type { KnowledgeNode, PersonaRule, PersonaStats } from '../services/personaAgent.js';
import { isRecord } from '../services/json.js';
import { writeJsonAtomic } from './jsonFile.js';
import { encryptSecret, decryptSecret } from '../services/crypto.js';

const dataDir = path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const materialsFile = path.join(dataDir, 'materials.json');
const personasFile = path.join(dataDir, 'personas.json');

export interface Material {
  id: string;
  /**
   * 归属用户 id。
   *
   * 可选：历史数据（用户体系建立前产生的材料）没有此字段，
   * 读取时按 undefined 处理，不做批量迁移；
   * 新写入的材料都应带上，以支持多用户隔离与后台按人查看。
   */
  userId?: string;
  title: string;
  description: string;
  type: string;
  filePath: string;
  /** processing | completed | failed */
  status: string;
  summary?: string;
  content?: string;
  /** 语义分块结果（与向量库中的 chunk 一一对应，便于降级检索与溯源） */
  chunks?: string[];
  /** 处理失败时的原因 */
  error?: string;
  /** 内容哈希，用于去重 */
  hash?: string;
  /** 所属学习单元（跨模态 group）id；同一次提交的多份资料归为一组 */
  groupId?: string;
  /** 学习自检权重：答错的 chunk 检索时优先命中（强化复习），见 services/quiz.ts */
  quizWeights?: Array<{ chunkIndex: number; delta: number }>;
  createdAt: Date;
}

let materialsCache: Material[] = [];

/**
 * 安全读取 JSON 数据文件，返回对象数组。
 * 文件缺失/损坏/非数组时返回空数组，避免调用方用 any 强转。
 */
function readJsonArray(file: string): Record<string, unknown>[] {
  if (!fs.existsSync(file)) return [];
  const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
  return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
}

/** 把 JSON 中的日期字段字符串恢复为 Date */
function toDate(value: unknown, fallback = new Date()): Date {
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

export function loadMaterials(): Material[] {
  try {
    console.log('loadMaterials called, file exists:', fs.existsSync(materialsFile));
    if (fs.existsSync(materialsFile)) {
      const data = readJsonArray(materialsFile);
      console.log('Loaded materials from file:', data.length);
      materialsCache = data.map(m => ({
        ...(m as unknown as Material),
        createdAt: toDate(m.createdAt),
      }));
    } else {
      console.log('No materials file found, starting fresh');
    }
  } catch (error) {
    console.error('Failed to load materials:', error);
  }
  console.log('loadMaterials returning:', materialsCache.length, 'materials');
  return materialsCache;
}

export function saveMaterials(materials: Material[]): void {
  try {
    console.log('saveMaterials called, materials count:', materials.length);
    console.log('Saving to:', materialsFile);
    console.log('Data dir exists:', fs.existsSync(dataDir));

    // 保留 filePath：删除资料时依赖该字段清理 uploads/ 下的实体文件
    writeJsonAtomic(materialsFile, materials);
    materialsCache = materials;
    console.log('Materials saved successfully');
  } catch (error) {
    console.error('Failed to save materials:', error);
  }
}

export function getMaterials(): Material[] {
  return materialsCache;
}

export function addMaterial(material: Material): void {
  materialsCache.push(material);
  saveMaterials(materialsCache);
}

export interface Persona {
  id: string;
  /**
   * 归属用户（按用户隔离人格库）。
   * 旧数据/全局共享人格没有此字段，读取时视为共享（所有人可见）。
   */
  userId?: string;
  name: string;
  description: string;
  style: string;
  systemPrompt: string;
  /** 知识节点（与 personaAgent 的 KnowledgeNode 对齐，避免 any 泄漏到调用方） */
  knowledgeGraph: KnowledgeNode[];
  rules: PersonaRule[];
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  stats: PersonaStats;
  materialIds?: string[];
  /**
   * 共享人格的来源用户（2026-12-29 共享机制）。
   * 仅当该人格是「用户推送到共享库」产生的副本时存在；用于展示来源与撤回归属。
   */
  sourceUserId?: string;
  /** 推送到共享库的时间 */
  publishedAt?: Date;
  /**
   * 展示标记：该原件已推送共享（2026-12-30 去重机制）。
   * 值 = 对应共享副本的 id。仅由 dedupeSharedCopies 在**克隆对象上**标注，
   * 不落盘——不落数据、只用于前端渲染「共享」徽章与「已共享」按钮状态。
   */
  sharedId?: string;
  /**
   * 阶段流体系（2027-01-01 方案 A · 点线面里的「线」和「面」）。
   * 由 `docs/L4/体系/*.md` 导入（npm run seed:frames）：
   *   - nodes[]      = 阶段（按 order 顺序，不可跳级）
   *   - principles[] = 贯穿原则（「面」）
   * 与 knowledgeGraph（「点」= 叶子观点）互补：检索时按「当前战略 + 当前阶段」端出整条线。
   */
  frames?: PersonaFrame[];
  /**
   * 表达层（2027-01-02 P1 · 点线面之外的第四块：怎么说出口）。
   * 只收「真实聊天往返」原话（不抽象）——节奏/字数/表情/语气词的学问抽象就失真，
   * 只能靠 few-shot 样本让模型模仿。检索时按当前阶段/情境捞 2~3 段注入。
   */
  voiceSamples?: PersonaVoiceSample[];
  /**
   * 教训（2027-01-02 P2 · 反馈回路第二段）：复盘指出的「问题点 + 该怎么回」。
   * 来源 = 复盘产出的 problemPoints（经用户真实聊天复盘得出），不是凭空写的原则。
   * 检索时按场景命中注入（「你在这方面踩过坑」），未命中不注入。
   */
  lessons?: PersonaLesson[];
}

/**
 * 一段「真实往返」表达样本（表达层的原子单位）。
 * 与 knowledgeGraph 叶子的区别：叶子是「观点」，这里是「话怎么说出口」的原话。
 */
export interface PersonaVoiceSample {
  /** 场景/阶段标签（如「冷回消息」「邀约」「破废测」）——检索时按它匹配 */
  scene?: string;
  /** 对方说了什么（原话，可多句用 / 分隔） */
  them: string;
  /** 我们回了什么（原话，多句用 / 分隔） */
  us: string;
  /** 对方反应/后续（可选，用来标明这段是不是「好样本」） */
  reaction?: string;
  /** 备注：这段为什么值得学（节奏/字数/表情/框架） */
  note?: string;
  /**
   * 权重（P2）：正面复盘回流的样本 1.2；普通 1；无效（用户反馈 negative）0.8。
   * 仅参与检索排序与展示，不删样本。
   */
  weight?: number;
  /** 来源：review = 复盘回流，manual = 手动录入 */
  source?: 'review' | 'manual';
}

/**
 * 复盘教训（P2）：一次复盘里「哪里做错了 / 该怎么回」。
 * from = 复盘 id（回溯用）；hitCount = 命中次数（同一问题反复出现权重上升）。
 */
export interface PersonaLesson {
  /** 问题点（一句） */
  point: string;
  /** 依据（来自人格/资料的原话） */
  basis?: string;
  /** 该怎么回（复盘给的 fix） */
  fix?: string;
  /** 场景标签（用于检索命中） */
  scene?: string;
  /** 复盘 id */
  from?: string;
  /** 命中次数（同一 lesson 重复出现则累加） */
  hitCount?: number;
  /** 记录时间 */
  at?: string;
  /** 权重（hitCount 越高越优先注入） */
  weight?: number;
}

/**
 * 阶段流的一条线（长期线 / 短期线）。
 * 结构来自 docs/L4/体系/*.md：每个阶段 做什么/为什么/关键点/原文依据。
 */
export interface PersonaFrame {
  /** 战略：长期线 / 短期线 */
  kind: 'long' | 'short';
  /** 线名，如「魅男导师·长期线（魅惑九术）」 */
  name: string;
  /** 阶段（按 order 升序，不可跳级） */
  nodes: PersonaFrameNode[];
  /** 贯穿原则（跨阶段的底层逻辑 = 「面」） */
  principles: PersonaFramePrinciple[];
}

export interface PersonaFrameNode {
  /** 阶段名，如「女性解码：三个冲突」 */
  stage: string;
  /** 顺序（1 起） */
  order: number;
  /** 做什么 */
  whatToDo: string;
  /** 为什么（这个阶段存在的理由） */
  why: string;
  /** 关键点 */
  keyPoints: string[];
  /** 原文依据（逐字可查） */
  evidence: string;
}

export interface PersonaFramePrinciple {
  name: string;
  why: string;
  evidence: string;
}

let personasCache: Persona[] = [];

export function loadPersonas(): Persona[] {
  try {
    if (fs.existsSync(personasFile)) {
      personasCache = readJsonArray(personasFile).map(p => ({
        ...(p as unknown as Persona),
        createdAt: toDate(p.createdAt),
        updatedAt: toDate(p.updatedAt),
      }));
    }
  } catch (error) {
    console.error('Failed to load personas:', error);
  }
  return personasCache;
}

export function savePersonas(personas: Persona[]): void {
  try {
    writeJsonAtomic(personasFile, personas);
    personasCache = personas;
  } catch (error) {
    console.error('Failed to save personas:', error);
  }
}

export function getPersonas(): Persona[] {
  return personasCache;
}

export function getPersonaById(id: string): Persona | undefined {
  return personasCache.find(p => p.id === id);
}

export function addPersona(persona: Persona): void {
  personasCache.push(persona);
  savePersonas(personasCache);
}

export function updatePersona(id: string, updates: Partial<Persona>): void {
  const index = personasCache.findIndex(p => p.id === id);
  if (index !== -1) {
    personasCache[index] = { ...personasCache[index], ...updates };
    savePersonas(personasCache);
  }
}

export function deletePersona(id: string): boolean {
  // 防御：缓存若为空（进程刚启动/从未 loadPersonas），先尝试从磁盘加载 ——
  // 否则 filter 后 savePersonas([]) 会把磁盘上的人格全部清空（曾真实发生）。
  if (!Array.isArray(personasCache) || personasCache.length === 0) loadPersonas();
  const before = personasCache.length;
  const next = personasCache.filter(p => p.id !== id);
  if (next.length === before) {
    // 该 id 不存在：不要写盘（避免任何写空风险），直接返回 false
    return false;
  }
  personasCache = next;
  savePersonas(personasCache);
  return true;
}

/* ------------------------------------------------------------------ */
/* 分析结果（截图分析）持久化                                           */
/* ------------------------------------------------------------------ */

const analysesFile = path.join(dataDir, 'analyses.json');
let analysesCache: AnalysisResult[] | null = null;

function reviveAnalysis(a: Record<string, unknown>): AnalysisResult {
  return { ...(a as unknown as AnalysisResult), createdAt: toDate(a.createdAt) };
}

export function getAnalyses(): AnalysisResult[] {
  if (analysesCache === null) {
    try {
      analysesCache = fs.existsSync(analysesFile) ? readJsonArray(analysesFile).map(reviveAnalysis) : [];
    } catch (error) {
      console.error('Failed to load analyses:', error);
      analysesCache = [];
    }
  }
  return analysesCache;
}

export function addAnalysis(analysis: AnalysisResult): void {
  getAnalyses().unshift(analysis);
  try {
    writeJsonAtomic(analysesFile, analysesCache);
  } catch (error) {
    console.error('Failed to save analysis:', error);
  }
}

export function getAnalysisById(id: string): AnalysisResult | undefined {
  return getAnalyses().find(a => a.id === id);
}

export function deleteAnalysis(id: string): void {
  analysesCache = getAnalyses().filter(a => a.id !== id);
  try {
    writeJsonAtomic(analysesFile, analysesCache);
  } catch (error) {
    console.error('Failed to delete analysis:', error);
  }
}

/* ------------------------------------------------------------------ */
/* 复盘结果（长聊天记录复盘）持久化                                     */
/* ------------------------------------------------------------------ */

import type { ReviewResult } from '../services/review/types.js';

const reviewsFile = path.join(dataDir, 'reviews.json');
let reviewsCache: ReviewResult[] | null = null;

export function getReviews(): ReviewResult[] {
  if (reviewsCache === null) {
    try {
      reviewsCache = fs.existsSync(reviewsFile)
        ? readJsonArray(reviewsFile).map(r => ({
            ...(r as unknown as ReviewResult),
            createdAt: toDate(r.createdAt),
          }))
        : [];
    } catch (error) {
      console.error('Failed to load reviews:', error);
      reviewsCache = [];
    }
  }
  return reviewsCache;
}

export function addReview(review: ReviewResult): void {
  getReviews().unshift(review);
  try {
    writeJsonAtomic(reviewsFile, reviewsCache);
  } catch (error) {
    console.error('Failed to save review:', error);
  }
}

export function getReviewById(id: string): ReviewResult | undefined {
  return getReviews().find(r => r.id === id);
}

export function deleteReview(id: string): void {
  reviewsCache = getReviews().filter(r => r.id !== id);
  try {
    writeJsonAtomic(reviewsFile, reviewsCache);
  } catch (error) {
    console.error('Failed to delete review:', error);
  }
}

/* ------------------------------------------------------------------ */
/* 分析反馈持久化（回流规则调权）                                       */
/* ------------------------------------------------------------------ */

const feedbackFile = path.join(dataDir, 'feedback.json');
let feedbackCache: AnalysisFeedback[] | null = null;

export function getFeedback(): AnalysisFeedback[] {
  if (feedbackCache === null) {
    try {
      feedbackCache = fs.existsSync(feedbackFile)
        ? readJsonArray(feedbackFile).map(f => ({
            ...(f as unknown as AnalysisFeedback),
            createdAt: toDate(f.createdAt),
          }))
        : [];
    } catch (error) {
      console.error('Failed to load feedback:', error);
      feedbackCache = [];
    }
  }
  return feedbackCache;
}

export function addFeedback(feedback: AnalysisFeedback): void {
  getFeedback().unshift(feedback);
  try {
    writeJsonAtomic(feedbackFile, feedbackCache);
  } catch (error) {
    console.error('Failed to save feedback:', error);
  }
}

/* ------------------------------------------------------------------ */
/* 会话持久化（重启不丢）                                               */
/* ------------------------------------------------------------------ */

/**
 * 会话消息
 *
 * 只存文本。图片一律不落库：仅在当轮请求内存中用于识图，用完即弃。
 * 图片里提取到的信息以文字形式并入 content。
 */
export interface StoredMessage {
  role: string;
  content: string;
  /** 消息时间（ISO 字符串，便于 JSON 往返） */
  createdAt?: string;
  /** 本轮回复所用的人格名（assistant 消息才有；用于历史回看时标注思路来源） */
  personaName?: string;
  /**
   * 本轮用户消息附带的截图（2026-12-30：切页回来历史丢图的修复）。
   * 存 uploads 落盘后的 URL 路径（/uploads/chatimg-xxx.png），不存 base64
   * （避免 conversations.json 膨胀）。仅 user 消息使用。
   */
  images?: string[];
}

export interface StoredConversation {
  id: string;
  /** 归属用户；未登录会话为 'anonymous' */
  userId?: string;
  /** 归属人物档案；为空表示未绑定具体的人（如通用咨询） */
  personId?: string;
  title: string;
  messages: StoredMessage[];
  personaId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const conversationsFile = path.join(dataDir, 'conversations.json');
let conversationsCache: StoredConversation[] | null = null;

export function getConversations(): StoredConversation[] {
  if (conversationsCache === null) {
    try {
      conversationsCache = fs.existsSync(conversationsFile)
        ? readJsonArray(conversationsFile).map(c => ({
            ...(c as unknown as StoredConversation),
            createdAt: toDate(c.createdAt),
            updatedAt: toDate(c.updatedAt),
          }))
        : [];
    } catch (error) {
      console.error('Failed to load conversations:', error);
      conversationsCache = [];
    }
  }
  return conversationsCache;
}

/** 将当前内存会话缓存写盘（chat 路由在变更后调用） */
export function persistConversations(): void {
  try {
    writeJsonAtomic(conversationsFile, conversationsCache);
  } catch (error) {
    console.error('Failed to save conversations:', error);
  }
}

/* ------------------------------------------------------------------ */
/* 用户持久化（手机号账号）                                             */
/* ------------------------------------------------------------------ */

export interface UserPreferences {
  relationshipStatus?: string;
  interests?: string[];
  /**
   * aiStyle 已删除（2026-12-29）：死配置——全链路无任何 prompt 注入消费，
   * 且与「人格」职责重叠（用户定稿"有人格已涵盖需求"）。
   * 旧 users.json 里残留的 aiStyle 字段读取时自然忽略（JSON 方案不严格校验）。
   */
  theme?: 'light' | 'dark';
}

export interface UserLlmConfig {
  /**
   * 服务端存储的自定义大模型 Key。
   * 落盘形态是 AES-256-GCM 密文（`enc:v1:...`）；内存/读取时解密为明文使用。
   * GET /me 只回掩码（hasKey/keyTail），**绝不回传原文**。
   */
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

export interface User {
  id: string;
  phone: string;
  nickname: string;
  createdAt: Date;
  lastLoginAt: Date;
  /** 账号级偏好设置（登录即下发，换设备免配置） */
  preferences?: UserPreferences;
  /** 账号级大模型配置（服务端生效，请求链自动应用） */
  llmConfig?: UserLlmConfig;
  /**
   * 账号状态：active（正常）| disabled（已被管理员禁用）
   * 禁用后：登录返回 403；已签发的 token 也在鉴权中间件被拒（每次请求查 users）。
   */
  status?: 'active' | 'disabled';
  /** 禁用说明（管理员填写，只给后台看，不回给用户） */
  disabledReason?: string;
  /** 禁用时间 */
  disabledAt?: Date;
  /**
   * 会员等级（内测期由运营后台手动开通，不做支付）。
   *   free    —— 免费用户，受试用期与特色功能额度限制
   *   member  —— 会员（一年），特色功能不限次；到期自动按 expiresAt 判定失效
   *   super   —— 超级会员（永久），不受期限与额度限制
   */
  membership?: 'free' | 'member' | 'super';
  /** 会员到期时间；super（永久）时为 undefined */
  membershipExpiresAt?: Date;
  /**
   * 审核状态（口令申请制）。
   *
   *   pending    —— 已提交申请，等管理员批准；**不签发 token、不可使用**
   *   approved   —— 已批准，可正常登录使用
   *   rejected   —— 已拒绝，不可登录
   *   undefined  —— 老账号（审核机制上线前注册）：**视为已批准**，不做迁移
   *
   * 设计理由：口令一旦扩散就不可控。加审核后，即使口令外泄，
   * 陌生人提交的申请也进不来，管理员掌握最终决定权。
   */
  approvalStatus?: 'pending' | 'approved' | 'rejected';
  /** 申请时间（待审核列表排序用） */
  appliedAt?: Date;
  /** 审核时间 */
  reviewedAt?: Date;
  /**
   * 角色（2026-12-30 加）：owner = 「本尊」超管用户，拥有绝对权限。
   *   - 本尊在用户端操作时，可越权管理任意用户的人格（上架/下架/推送/拉取/删除）
   *   - 与 admin token（后台口令）是两套：owner 是「用户账号里的超管」
   * 不设 / 'user' = 普通用户
   */
  role?: 'owner' | 'user';
  /**
   * 个人口令哈希（2026-12-30 方案 A：成员自设口令）。
   * HMAC-SHA256(pin, AUTH_SECRET) 单向存储，明文永不落盘。
   * 未设置（存量老账号）→ 首次登录自设；设置后登录必须校验。
   */
  pinHash?: string;
  /** 口令自设时间（争议仲裁：谁先占坑谁后申告，按时间戳还原真相） */
  pinSetAt?: Date;
}

/**
 * 会员是否有效（用于放开试用期与特色功能额度）。
 *
 * 规则：
 *   - super：永久有效
 *   - member：未设到期时间视为无效；已过期视为无效（自动回落 free）
 *   - free / 未设置：无效
 *
 * 注意：判据集中在函数内，任何"会员能不能用"的判断都应走这里，
 * 不要在调用点各自拼条件（否则"到期仍放行"这类问题会到处漏）。
 */
export function isMembershipActive(user: User | undefined): boolean {
  if (!user || !user.membership || user.membership === 'free') return false;
  if (user.membership === 'super') return true;
  if (user.membership === 'member') {
    const exp = user.membershipExpiresAt;
    if (!exp) return false;
    return new Date(exp).getTime() > Date.now();
  }
  return false;
}

const usersFile = path.join(dataDir, 'users.json');
let usersCache: User[] | null = null;

export function getUsers(): User[] {
  if (usersCache === null) {
    try {
      usersCache = fs.existsSync(usersFile)
        ? readJsonArray(usersFile).map(u => ({
            ...(u as unknown as User),
            createdAt: toDate(u.createdAt),
            lastLoginAt: toDate(u.lastLoginAt),
            // 落盘的 apiKey 是密文，读进内存即解密（历史明文数据原样透传）
            ...(() => {
              const cfg = u.llmConfig as UserLlmConfig | undefined;
              if (!cfg || typeof cfg.apiKey !== 'string' || !cfg.apiKey) return {};
              return { llmConfig: { ...cfg, apiKey: decryptSecret(cfg.apiKey) } };
            })(),
          }))
        : [];
    } catch (error) {
      console.error('Failed to load users:', error);
      usersCache = [];
    }
  }
  return usersCache;
}

/** 序列化时把内存中的明文 Key 加密；其余字段原样 */
function serializeUsers(users: User[] | null): unknown[] {
  return (users || []).map((u) => {
    if (!u.llmConfig?.apiKey) return u;
    return { ...u, llmConfig: { ...u.llmConfig, apiKey: encryptSecret(u.llmConfig.apiKey) } };
  });
}

function saveUsers(): void {
  try {
    writeJsonAtomic(usersFile, serializeUsers(usersCache));
  } catch (error) {
    console.error('Failed to save users:', error);
  }
}

export function findUserByPhone(phone: string): User | undefined {
  return getUsers().find(u => u.phone === phone);
}

export function findUserById(id: string): User | undefined {
  return getUsers().find(u => u.id === id);
}

export function addUser(user: User): void {
  getUsers().push(user);
  saveUsers();
}

/**
 * 彻底删除一个账号（用户记录 + 其名下数据）。
 * 用于后台清理测试账号/注销用户；不可恢复。
 * 返回被删除的数据计数；用户不存在返回 null。
 */
export function deleteUserCascade(id: string): {
  materials: number; personas: number; conversations: number; analyses: number; reviews: number;
} | null {
  const users = getUsers();
  const idx = users.findIndex(u => u.id === id);
  if (idx === -1) return null;
  users.splice(idx, 1);
  saveUsers();

  const m = getMaterials().filter(x => x.userId === id);
  if (m.length) {
    materialsCache = getMaterials().filter(x => x.userId !== id);
    saveMaterials(materialsCache);
  }
  const p = getPersonas().filter(x => x.userId === id);
  if (p.length) {
    personasCache = getPersonas().filter(x => x.userId !== id);
    savePersonas(personasCache);
  }
  const c = getConversations().filter(x => x.userId === id);
  if (c.length) {
    conversationsCache = getConversations().filter(x => x.userId !== id);
    persistConversations();
  }
  const a = getAnalyses().filter(x => x.userId === id);
  if (a.length) {
    analysesCache = getAnalyses().filter(x => x.userId !== id);
    try { writeJsonAtomic(analysesFile, analysesCache); } catch (e) { console.error(e); }
  }
  const r = getReviews().filter(x => x.userId === id);
  if (r.length) {
    reviewsCache = getReviews().filter(x => x.userId !== id);
    try { writeJsonAtomic(reviewsFile, reviewsCache); } catch (e) { console.error(e); }
  }
  return { materials: m.length, personas: p.length, conversations: c.length, analyses: a.length, reviews: r.length };
}

/** 设置账号禁用/启用；返回更新后的用户（不存在返回 undefined） */
export function setUserDisabled(id: string, disabled: boolean, reason?: string): User | undefined {
  const user = findUserById(id);
  if (!user) return undefined;
  if (disabled) {
    user.status = 'disabled';
    user.disabledAt = new Date();
    user.disabledReason = reason || '';
  } else {
    user.status = 'active';
    delete user.disabledAt;
    delete user.disabledReason;
  }
  saveUsers();
  return user;
}

export function touchUserLogin(id: string): void {
  const user = findUserById(id);
  if (user) {
    user.lastLoginAt = new Date();
    saveUsers();
  }
}

/**
 * 账号是否已通过审核。
 *
 * 兼容老数据：`approvalStatus` 未设置（审核机制上线前注册的账号）→ 视为已批准，
 * 避免上线瞬间把所有存量用户锁在门外。
 */
export function isApproved(user: User | undefined): boolean {
  if (!user) return false;
  return user.approvalStatus === undefined || user.approvalStatus === 'approved';
}

/**
 * 设置审核状态（运营后台批准/拒绝）。
 * @returns 更新后的用户；不存在返回 undefined
 */
export function setUserApproval(
  id: string,
  status: 'pending' | 'approved' | 'rejected',
): User | undefined {
  const user = findUserById(id);
  if (!user) return undefined;
  user.approvalStatus = status;
  user.reviewedAt = new Date();
  saveUsers();
  return user;
}

/** 待审核列表（按申请时间正序，先到先审） */
export function listPendingUsers(): User[] {
  return getUsers()
    .filter((u) => u.approvalStatus === 'pending')
    .sort((a, b) => {
      const ta = a.appliedAt ? new Date(a.appliedAt).getTime() : 0;
      const tb = b.appliedAt ? new Date(b.appliedAt).getTime() : 0;
      return ta - tb;
    });
}

/**
 * 设置会员等级（运营后台手动开通）。
 *
 * @param level free / member / super
 * @param expiresAt member 必填到期时间（ISO 或 Date）；super 忽略；free 清除
 * @returns 更新后的用户；用户不存在返回 undefined
 */
export function setUserMembership(
  id: string,
  level: 'free' | 'member' | 'super',
  expiresAt?: string | Date,
): User | undefined {
  const user = findUserById(id);
  if (!user) return undefined;

  user.membership = level;
  if (level === 'member') {
    if (!expiresAt) return undefined; // member 必须有到期时间，避免"永久会员"误配
    user.membershipExpiresAt = new Date(expiresAt);
  } else {
    // super 永久 / free 无期限：都清掉到期时间
    delete user.membershipExpiresAt;
  }
  saveUsers();
  return user;
}

/**
 * 设置/取消用户的超管角色（2026-12-30）。
 *
 * owner = 本尊（绝对权限：可管所有人的人格——上架/下架/推送/拉取/删除）。
 * 判据以 users.json 的 role 字段为准（每次请求查表，改完立即生效，无需重新登录）。
 */
export function setUserRole(id: string, role: 'owner' | 'user'): User | undefined {
  const user = findUserById(id);
  if (!user) return undefined;
  user.role = role;
  saveUsers();
  return user;
}

/** 设置个人口令哈希（自设 / 首次登录建立） */
export function setUserPin(id: string, pinHash: string): User | undefined {
  const user = findUserById(id);
  if (!user) return undefined;
  user.pinHash = pinHash;
  user.pinSetAt = new Date();
  saveUsers();
  return user;
}

/** 清除个人口令（后台「重置口令」：成员下次登录重设） */
export function clearUserPin(id: string): User | undefined {
  const user = findUserById(id);
  if (!user) return undefined;
  user.pinHash = undefined;
  user.pinSetAt = undefined;
  saveUsers();
  return user;
}

/** 更新账号资料（昵称/偏好/大模型配置） */
export function updateUser(
  id: string,
  patch: {
    nickname?: string;
    preferences?: UserPreferences;
    llmConfig?: UserLlmConfig;
  },
): User | undefined {
  const user = findUserById(id);
  if (!user) return undefined;
  if (patch.nickname !== undefined) user.nickname = patch.nickname;
  if (patch.preferences !== undefined) user.preferences = patch.preferences;
  if (patch.llmConfig !== undefined) {
    const next: UserLlmConfig = { ...(user.llmConfig || {}) };
    // apiKey 字段仅在显式传入时变更（传空串表示清除）；其余字段直接覆盖
    if (patch.llmConfig.apiKey !== undefined) next.apiKey = patch.llmConfig.apiKey || undefined;
    if (patch.llmConfig.baseUrl !== undefined) next.baseUrl = patch.llmConfig.baseUrl || undefined;
    if (patch.llmConfig.model !== undefined) next.model = patch.llmConfig.model || undefined;
    user.llmConfig = next;
  }
  saveUsers();
  return user;
}
