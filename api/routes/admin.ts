/**
 * /api/admin —— 运营后台接口（管理员专用）
 *
 * 鉴权：与用户端完全分离（adminAuth.ts 的 ADMIN_PASSCODE → admin token）。
 *   - 登录：POST /api/admin/login { passcode } → { token }
 *   - 其余接口：Authorization: Bearer <adminToken>
 *
 * 功能（内测期手动运维，单超管）：
 *   GET  /users              使用者列表（含用量/资料数/状态）
 *   GET  /users/:id          单个使用者详情
 *   POST /users/:id/disable  禁用（对方登录 403，已有 token 立即失效）
 *   POST /users/:id/enable   解禁
 *   GET  /overview           总览（总人数/今日用量/最近登录）
 *
 * 隐私边界：列表只回昵称、账号标识（脱敏）、用量、数量类指标；
 * 不回用户的大模型 Key、不回语料/聊天内容原文。
 */
import express, { type Request, type Response } from 'express';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { v4 as uuidv4 } from 'uuid';
import { requireAdmin, adminLogin, adminEnabled, adminTokenTtlSec } from '../services/adminAuth.js';
import {
  getUsers,
  setUserDisabled,
  setUserMembership,
  setUserRole,
  clearUserPin,
  setUserApproval,
  listPendingUsers,
  isMembershipActive,
  deleteUserCascade,
  findUserById,
  getMaterials,
  getPersonas,
  getPersonaById,
  addPersona,
  deletePersona,
  getConversations,
  getAnalyses,
  getReviews,
  type User,
} from '../data/store.js';
import { usageSnapshot, planningUsed, planningQuota, resetPlanningUsage, dailyLimit } from '../services/usage.js';
import { viewSettings, updateSettings } from '../services/runtimeConfig.js';
import { keyPoolStatus } from '../services/keyPool.js';
import { pushPersonaToShared, unpublishPersona } from '../services/personaShare.js';

const router = express.Router();

/** 账号标识脱敏：手机号显示 138****1234；群口令账号 pc:昵称 原样（本来就是昵称） */
function maskAccount(phone: string): string {
  if (/^1[3-9]\d{9}$/.test(phone)) return phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
  return phone;
}

/** 某个用户名的各类数据计数（用于列表/详情） */
function countsOf(uid: string) {
  return {
    materials: getMaterials().filter(m => m.userId === uid).length,
    personas: getPersonas().filter(p => p.userId === uid).length,
    // 历史共享人格（没有 userId，所有人可见）单独统计，不计入个人名下
    personasShared: getPersonas().filter(p => !p.userId).length,
    conversations: getConversations().filter(c => c.userId === uid).length,
    analyses: getAnalyses().filter(a => a.userId === uid).length,
    reviews: getReviews().filter(r => r.userId === uid).length,
  };
}

/** 本地日期（与 usage.ts 的 todayKey 对齐，不能直接用 UTC 的 toISOString） */
function localDay(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function usageOf(snap: Record<string, Record<string, number>>, uid: string): AgentUsage {
  const days = snap[`u:${uid}`] || {};
  return {
    today: days[localDay()] ?? 0,
    limit: dailyLimit(),
    total: Object.values(days).reduce((a, b) => a + b, 0),
  };
}

/** 汇总一个用户的展示信息（不含敏感字段） */
function summarize(user: User, usage: AgentUsage) {
  return {
    id: user.id,
    nickname: user.nickname,
    account: maskAccount(user.phone),
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
    status: user.status === 'disabled' ? 'disabled' : 'active',
    disabledAt: user.disabledAt || null,
    disabledReason: user.disabledReason || '',
    counts: countsOf(user.id),
    usage,
    // ── 会员与特色功能额度（内测期手动开通，不做支付）──
    membership: user.membership || 'free',
    membershipExpiresAt: user.membershipExpiresAt || null,
    membershipActive: isMembershipActive(user),
    planning: {
      used: planningUsed(user.id),
      limit: planningQuota(),
      /** 会员不限次 */
      unlimited: isMembershipActive(user),
    },
    /** 角色（2026-12-30）：owner=本尊超管（绝对权限） */
    role: user.role || 'user',
    /** 个人口令状态（2026-12-30）：是否已自设；未自设的登录时会被要求设置 */
    hasPin: Boolean(user.pinHash),
    /** 口令自设时间（争议仲裁用） */
    pinSetAt: user.pinSetAt || null,
  };
}

type AgentUsage = { today: number; limit: number; total: number };

/* ---------------- 登录（无需 admin token） ---------------- */

router.get('/status', (_req: Request, res: Response): void => {
  res.json({ success: true, data: { enabled: adminEnabled(), ttlHours: adminTokenTtlSec() / 3600 } });
});

router.post('/login', (req: Request, res: Response): void => {
  if (!adminEnabled()) {
    res.status(403).json({ success: false, error: '管理后台未开启（未配置 ADMIN_PASSCODE）' });
    return;
  }
  const { passcode } = req.body || {};
  const token = adminLogin(String(passcode || ''));
  if (!token) {
    res.status(403).json({ success: false, error: '管理员口令不正确' });
    return;
  }
  res.json({ success: true, data: { token, ttlHours: adminTokenTtlSec() / 3600 } });
});

/* ---------------- 以下均需管理员登录 ---------------- */

router.use(requireAdmin);

router.get('/overview', (_req: Request, res: Response): void => {
  const users = getUsers();
  const snap = usageSnapshot();
  const today = localDay();
  const disabled = users.filter(u => u.status === 'disabled').length;
  const totalUsageToday = Object.entries(snap).reduce((sum, [key, days]) => {
    if (!key.startsWith('u:')) return sum;
    return sum + (days?.[today] ?? 0);
  }, 0);
  res.json({
    success: true,
    data: {
      totalUsers: users.length,
      disabledUsers: disabled,
      activeToday: Object.entries(snap).filter(([k, d]) => k.startsWith('u:') && (d?.[today] ?? 0) > 0).length,
      usageToday: totalUsageToday,
      dailyLimit: dailyLimit(),
      // 默认 Key 池状态（多 key 轮换时能看到哪把在冷却）
      keyPool: keyPoolStatus(),
    },
  });
});

router.get('/users', (req: Request, res: Response): void => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const snap = usageSnapshot();
  let users = getUsers();
  if (q) {
    users = users.filter(
      u => u.nickname.toLowerCase().includes(q) || u.phone.toLowerCase().includes(q),
    );
  }
  // 最近登录在前
  users = [...users].sort((a, b) => new Date(b.lastLoginAt).getTime() - new Date(a.lastLoginAt).getTime());
  res.json({
    success: true,
    data: users.map(u => summarize(u, usageOf(snap, u.id))),
  });
});

router.get('/users/:id', (req: Request, res: Response): void => {
  const user = findUserById(req.params.id);
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  res.json({ success: true, data: summarize(user, usageOf(usageSnapshot(), user.id)) });
});

router.post('/users/:id/disable', (req: Request, res: Response): void => {
  const { reason } = req.body || {};
  const user = setUserDisabled(req.params.id, true, typeof reason === 'string' ? reason : '');
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  console.log(`[admin] 禁用用户 ${user.nickname}（${maskAccount(user.phone)}）`);
  res.json({ success: true, data: summarize(user, usageOf(usageSnapshot(), user.id)) });
});

/**
 * DELETE /api/admin/users/:id —— 彻底删除一个使用者（含其名下数据）。
 * 用于清理测试账号；删除后不可恢复，前端需二次确认。
 * 禁止删除不存在的 id（404）；不允许删除管理员自己（admin 不在 users 里，天然不会中）。
 */
router.delete('/users/:id', (req: Request, res: Response): void => {
  const target = findUserById(req.params.id);
  if (!target) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  const removed = deleteUserCascade(req.params.id);
  console.log(
    `[admin] 删除用户 ${target.nickname}（${maskAccount(target.phone)}）` +
    (removed ? `：资料${removed.materials} 人格${removed.personas} 会话${removed.conversations}` : '')
  );
  res.json({ success: true, data: { removed: removed || undefined } });
});

router.post('/users/:id/enable', (req: Request, res: Response): void => {
  const user = setUserDisabled(req.params.id, false);
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  console.log(`[admin] 解禁用户 ${user.nickname}（${maskAccount(user.phone)}）`);
  res.json({ success: true, data: summarize(user, usageOf(usageSnapshot(), user.id)) });
});

/**
 * POST /api/admin/users/:id/membership —— 设置会员等级（内测期手动开通，不做支付）。
 *
 * body: { level: 'free'|'member'|'super', expiresAt?: string }
 *   - free   ：降为免费用户（清除到期时间）
 *   - member ：会员（一年），expiresAt 必填（ISO 日期）；不填则默认一年后
 *   - super  ：超级会员（永久），忽略 expiresAt
 *
 * 说明：这是"内测期人工开通"的落地接口——群友微信转账后，管理员在此设为 member/super。
 * 正式运营接入支付后，只需在此处被支付回调调用，无需改判定逻辑（统一走 isMembershipActive）。
 */
router.post('/users/:id/membership', (req: Request, res: Response): void => {
  const rawLevel = String(req.body?.level || '').trim();
  if (rawLevel !== 'free' && rawLevel !== 'member' && rawLevel !== 'super') {
    res.status(400).json({ success: false, error: 'level 必须是 free / member / super' });
    return;
  }

  let expiresAt: string | undefined;
  if (rawLevel === 'member') {
    const input = String(req.body?.expiresAt || '').trim();
    if (input) {
      const d = new Date(input);
      if (Number.isNaN(d.getTime())) {
        res.status(400).json({ success: false, error: 'expiresAt 不是合法日期' });
        return;
      }
      expiresAt = d.toISOString();
    } else {
      // 未填到期日：默认一年后（商业规则：会员=一年）
      const oneYearLater = new Date();
      oneYearLater.setFullYear(oneYearLater.getFullYear() + 1);
      expiresAt = oneYearLater.toISOString();
    }
  }

  const user = setUserMembership(req.params.id, rawLevel, expiresAt);
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在（member 需提供到期时间）' });
    return;
  }
  console.log(
    `[admin] 设置会员 ${user.nickname}（${maskAccount(user.phone)}）→ ${rawLevel}` +
    (expiresAt ? `，到期 ${expiresAt.slice(0, 10)}` : ''),
  );
  res.json({ success: true, data: summarize(user, usageOf(usageSnapshot(), user.id)) });
});

/**
 * POST /api/admin/users/:id/role —— 设置/取消「超管用户」（owner，2026-12-30）。
 *
 * 用途：给「本尊」账号授予绝对权限（用户端即可管所有人的人格：上架/下架/推送/拉取/删除）。
 * body: { role: 'owner' | 'user' }
 * 判据以 users.json 为准，改完立即生效（无需重新登录）。
 */
router.post('/users/:id/role', (req: Request, res: Response): void => {
  const role = String(req.body?.role || '').trim();
  if (role !== 'owner' && role !== 'user') {
    res.status(400).json({ success: false, error: "role 必须是 'owner' 或 'user'" });
    return;
  }
  const user = setUserRole(req.params.id, role);
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  console.log(`[admin] 设置超管角色 ${user.nickname}（${maskAccount(user.phone)}）→ ${role}`);
  res.json({ success: true, data: summarize(user, usageOf(usageSnapshot(), user.id)) });
});

/**
 * POST /api/admin/users/:id/pin/reset —— 重置成员个人口令（2026-12-30 方案 A）。
 *
 * 语义：清除该账号的口令哈希 → 成员下次登录回到「自设口令」状态。
 * 管理员全程不接触口令明文（不生成、不展示）——口令永远只属于成员本人。
 * 场景：成员忘记口令 / 口令疑似泄露 / 占坑争议仲裁后还原给真人。
 */
router.post('/users/:id/pin/reset', (req: Request, res: Response): void => {
  const user = clearUserPin(req.params.id);
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  console.log(`[admin] 重置个人口令 ${user.nickname}（${maskAccount(user.phone)}）`);
  res.json({
    success: true,
    message: `已重置「${user.nickname}」的个人口令。该成员下次登录时将重新自设口令。`,
    data: summarize(user, usageOf(usageSnapshot(), user.id)),
  });
});

/**
 * POST /api/admin/users/:id/pin/reset —— 重置成员个人口令（2026-12-30 方案 A）。
 *
 * 语义：清除该账号的口令哈希 → 成员下次登录回到「自设口令」状态。
 * 管理员全程不接触口令明文（不生成、不展示）——口令永远只属于成员本人。
 * 场景：成员忘记口令 / 口令疑似泄露 / 占坑争议仲裁后还原给真人。
 */
router.post('/users/:id/pin/reset', (req: Request, res: Response): void => {
  const user = clearUserPin(req.params.id);
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  console.log(`[admin] 重置个人口令 ${user.nickname}（${maskAccount(user.phone)}）`);
  res.json({
    success: true,
    message: `已重置「${user.nickname}」的个人口令。该成员下次登录时将重新自设口令。`,
    data: summarize(user, usageOf(usageSnapshot(), user.id)),
  });
});

/** POST /api/admin/users/:id/reset-planning —— 重置该用户特色功能累计次数 */
router.post('/users/:id/reset-planning', (req: Request, res: Response): void => {
  const user = findUserById(req.params.id);
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  resetPlanningUsage(user.id);
  console.log(`[admin] 重置特色功能额度 ${user.nickname}（${maskAccount(user.phone)}）`);
  res.json({ success: true, data: summarize(user, usageOf(usageSnapshot(), user.id)) });
});

/* ---------------- 参数配置（运营可调，即时生效） ---------------- */

/**
 * GET /api/admin/settings —— 读取三个运营参数的生效值。
 *
 * 返回每项的 { value, source, range, label }：
 *   source = 'admin'（后台设置）/ 'env'（.env）/ 'default'（代码默认）
 * 便于管理员知道"现在这个值从哪来"。
 */
router.get('/settings', (_req: Request, res: Response): void => {
  res.json({ success: true, data: viewSettings() });
});

/**
 * PUT /api/admin/settings —— 修改运营参数（即时生效，无需重启）。
 *
 * body: { trialDays?: number|null, dailyLimit?: number|null, planningQuota?: number|null }
 *   - 传数字：校验范围后保存
 *   - 传 null：清除该键，回退到 .env / 默认
 *   - 不传：该项不变
 */
router.put('/settings', (req: Request, res: Response): void => {
  const body = (req.body || {}) as Record<string, unknown>;
  const patch: Partial<Record<'trialDays' | 'dailyLimit' | 'planningQuota', number | null>> = {};

  for (const key of ['trialDays', 'dailyLimit', 'planningQuota'] as const) {
    if (!(key in body)) continue;
    const v = body[key];
    if (v === null) {
      patch[key] = null;
    } else if (typeof v === 'number') {
      patch[key] = v;
    } else {
      res.status(400).json({ success: false, error: `${key} 必须是数字或 null` });
      return;
    }
  }

  const result = updateSettings(patch);
  if (!result.ok) {
    res.status(400).json({ success: false, error: result.error });
    return;
  }

  console.log(`[admin] 参数配置已更新：${JSON.stringify(patch)}`);
  res.json({ success: true, data: viewSettings() });
});

/* ---------------- 人格管理（共享人格导入/导出） ---------------- */

/**
 * 人格数据模型（与 api/services/personaAgent.ts 的 Persona 对齐）。
 * 这里只做**结构校验**，不做内容再加工——导入即原样入库。
 */
interface PersonaLike {
  name?: unknown;
  description?: unknown;
  style?: unknown;
  systemPrompt?: unknown;
  knowledgeGraph?: unknown;
  rules?: unknown;
  stats?: unknown;
  materialIds?: unknown;
}

/** 精简人格摘要（列表用，不回传整棵知识树，避免响应过大） */
function personaSummary(p: ReturnType<typeof getPersonas>[number]) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    /** 共享 = 无 userId（所有人可见） */
    shared: !p.userId,
    userId: p.userId || null,
    /** 共享副本的来源用户（用户推送的共享人格才有） */
    sourceUserId: p.sourceUserId || null,
    /** 用户可读名（展示归属；共享人格显示来源人） */
    ownerNickname: (() => {
      const uid = p.userId || p.sourceUserId;
      if (!uid) return null;
      return findUserById(uid)?.nickname || uid.slice(0, 8);
    })(),
    nodeCount: Array.isArray(p.knowledgeGraph) ? p.knowledgeGraph.length : 0,
    ruleCount: Array.isArray(p.rules) ? p.rules.length : 0,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    publishedAt: p.publishedAt || null,
  };
}

/**
 * GET /api/admin/export/users.csv —— 导出用户运营数据（CSV，可用 Excel 打开）。
 *
 * ## 为什么要这个
 * 群友数据在线上沙箱，管理员本地看不到。导出 CSV 后：
 *   - 下载到本地，可用于对账、分析、做账
 *   - 不涉及用户隐私（不含聊天原文/画像/Key）
 *
 * ## 导出字段（仅运营所需，均为非隐私）
 * 昵称、账号（脱敏）、注册时间、最近登录、状态、审核状态、
 * 会员等级、会员到期、今日用量、累计用量、特色功能已用/上限、
 * 资料数、人格数、会话数、分析数、复盘数
 *
 * ## 安全
 * - 账号已脱敏（手机号 138****1234）
 * - 不含任何聊天内容、画像内容、用户 Key
 * - UTF-8 BOM 开头，Excel 打开不乱码
 */
router.get('/export/users.csv', (_req: Request, res: Response): void => {
  const snap = usageSnapshot();
  const users = getUsers();

  const headers = [
    '昵称', '账号', '注册时间', '最近登录', '状态', '审核状态',
    '会员等级', '会员到期', '今日用量', '累计用量',
    '特色功能已用', '特色功能上限',
    '资料数', '人格数', '会话数', '分析数', '复盘数',
  ];

  /** CSV 单元格转义：双引号包裹 + 内部双引号翻倍 */
  const cell = (v: unknown): string => {
    const s = v === null || v === undefined ? '' : String(v);
    return `"${s.replace(/"/g, '""')}"`;
  };

  const fmtDate = (d: unknown): string => {
    if (!d) return '';
    try {
      const dt = new Date(d as string | Date);
      if (Number.isNaN(dt.getTime())) return '';
      const p = (n: number) => String(n).padStart(2, '0');
      return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
    } catch {
      return '';
    }
  };

  const approvalLabel = (u: User): string => {
    if (u.approvalStatus === 'pending') return '待审核';
    if (u.approvalStatus === 'rejected') return '已拒绝';
    return '已通过';
  };

  const memberLabel = (u: User): string => {
    if (!isMembershipActive(u)) return '免费';
    if (u.membership === 'super') return '超级会员';
    if (u.membership === 'member') return '会员';
    return '免费';
  };

  const rows: string[] = [];
  rows.push(headers.map(cell).join(','));

  for (const u of users) {
    const usage = usageOf(snap, u.id);
    const c = countsOf(u.id);
    rows.push([
      u.nickname,
      maskAccount(u.phone),
      fmtDate(u.createdAt),
      fmtDate(u.lastLoginAt),
      u.status === 'disabled' ? '已禁用' : '正常',
      approvalLabel(u),
      memberLabel(u),
      u.membership === 'super' ? '永久' : fmtDate(u.membershipExpiresAt),
      usage.today,
      usage.total,
      planningUsed(u.id),
      planningQuota(),
      c.materials,
      c.personas,
      c.conversations,
      c.analyses,
      c.reviews,
    ].map(cell).join(','));
  }

  // UTF-8 BOM，保证 Excel 打开中文不乱码
  const csv = '\uFEFF' + rows.join('\r\n') + '\r\n';
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `guanlan-users-${stamp}.csv`;

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);

  console.log(`[admin] 导出用户数据 ${users.length} 条 → ${filename}`);
});

/**
 * GET /api/admin/personas —— 列出所有人格（含共享与各用户私有）。
 *
 * 只回摘要（不含 knowledgeGraph 全文），避免响应膨胀。
 */
router.get('/personas', (_req: Request, res: Response): void => {
  const all = getPersonas();
  const shared = all.filter(p => !p.userId);
  const priv = all.filter(p => p.userId);
  res.json({
    success: true,
    data: all.map(personaSummary),
    sharedCount: shared.length,
    privateCount: priv.length,
  });
});

/**
 * POST /api/admin/personas/import —— 导入一个人格，默认作为「共享人格」。
 *
 * 用途：管理员在本地训练好人格（如"迷男人格"）后，
 * 把导出的 JSON 粘贴/上传到这里 → 写入线上 → 所有群友立即可见。
 * 这就是"不需要重新发布即可上线人格"的机制。
 *
 * body: { persona: {...}, shared?: boolean, overwriteId?: string }
 *   - persona：人格 JSON（可从 Persona 导出，或直接粘贴对象）
 *   - shared：是否共享给所有用户（默认 true）
 *   - overwriteId：若提供，则覆盖同 id 的人格（用于更新已有共享人格）
 */
router.post('/personas/import', (req: Request, res: Response): void => {
  const body = (req.body || {}) as { persona?: PersonaLike; shared?: boolean; overwriteId?: string };
  const raw = body.persona;

  if (!raw || typeof raw !== 'object') {
    res.status(400).json({ success: false, error: '缺少 persona 字段（应为人格 JSON 对象）' });
    return;
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) {
    res.status(400).json({ success: false, error: '人格缺少 name（名称不能为空）' });
    return;
  }
  const graph = raw.knowledgeGraph;
  if (!Array.isArray(graph) || graph.length === 0) {
    res.status(400).json({ success: false, error: '人格缺少有效 knowledgeGraph（知识节点不能为空）' });
    return;
  }

  // 覆盖模式：先删旧条目（仅允许覆盖"共享人格"，防止误改用户私有数据）
  const overwriteId = typeof body.overwriteId === 'string' ? body.overwriteId.trim() : '';
  if (overwriteId) {
    const target = getPersonaById(overwriteId);
    if (!target) {
      res.status(404).json({ success: false, error: `要覆盖的人格不存在：${overwriteId}` });
      return;
    }
    if (target.userId) {
      res.status(403).json({ success: false, error: '该人格属于某个用户，不可被管理员覆盖' });
      return;
    }
    deletePersona(overwriteId);
  }

  const id = overwriteId || `shared-${uuidv4()}`;
  const now = new Date();
  const shared = body.shared !== false; // 默认共享

  const persona = {
    id,
    // shared=true → 不设 userId（全局可见）；shared=false → 仍不设（保持简单，由 id 前缀标识）
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    style: typeof raw.style === 'string' ? raw.style : '',
    systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : '',
    knowledgeGraph: graph as never[],
    rules: Array.isArray(raw.rules) ? (raw.rules as never[]) : [],
    isActive: false,
    createdAt: now,
    updatedAt: now,
    stats: (raw.stats && typeof raw.stats === 'object')
      ? (raw.stats as never)
      : {
          totalConversations: 0,
          successfulInteractions: 0,
          failedInteractions: 0,
          feedbackScores: [],
          lastUpdated: now,
        },
    materialIds: Array.isArray(raw.materialIds) ? (raw.materialIds as string[]) : undefined,
  };

  addPersona(persona as never);
  console.log(`[admin] 导入${shared ? '共享' : '私有'}人格「${name}」（${(graph as unknown[]).length} 节点，id=${id}）`);

  res.json({
    success: true,
    data: personaSummary(getPersonaById(id) as never),
    message: shared
      ? `已导入共享人格「${name}」，所有群友刷新即可见`
      : `已导入人格「${name}」`,
  });
});

/**
 * DELETE /api/admin/personas/:id —— 删除共享人格（下架）。
 *
 * ⚠️ 2026-12-29 起后台拥有**绝对权限**（可上架/下架任意用户的人格），
 * 旧的"只能删共享"限制已解除——见下方 /personas/:id/unpublish 与 /personas/:id/publish。
 * 本接口保留为「删除」语义（共享人格直接删；私有需显式 !force 保护按旧行为）。
 */
router.delete('/personas/:id', (req: Request, res: Response): void => {
  const target = getPersonaById(req.params.id);
  if (!target) {
    res.status(404).json({ success: false, error: '人格不存在' });
    return;
  }
  // 2026-12-29：后台绝对权限——强制可删私有（?force=1）；不带 force 仍保留保护旧行为
  const force = req.query.force === '1' || req.query.force === 'true';
  if (target.userId && !force) {
    res.status(403).json({
      success: false,
      error: '该人格属于某个用户，不可被管理员删除（确需删除请加 ?force=1）',
    });
    return;
  }
  const ok = deletePersona(req.params.id);
  console.log(`[admin] 删除人格「${target.name}」（${target.userId ? '用户私有·强制' : '共享'}）：${ok ? '成功' : '失败'}`);
  res.json({ success: ok, data: { id: req.params.id, name: target.name } });
});

/**
 * POST /api/admin/personas/:id/publish —— 后台「上架 / 推送」：把任意人格复制为共享人格。
 *
 * 绝对权限：可推任意人格（含别人的私有）→ 复制一份 `shared-xxx` 到共享库，
 * 所有用户刷新可见；原私有不动。幂等（同源同名已存在则返回已存在那份）。
 */
router.post('/personas/:id/publish', (req: Request, res: Response): void => {
  const source = getPersonaById(req.params.id);
  if (!source) {
    res.status(404).json({ success: false, error: '人格不存在' });
    return;
  }
  // 若它本身已经是共享人格：直接返回（避免给共享版再复制一份）
  if (!source.userId) {
    res.json({
      success: true,
      data: { ...personaSummary(source), alreadyShared: true },
      message: `「${source.name}」已是共享人格（所有用户可见）`,
    });
    return;
  }
  const { persona: shared, alreadyShared } = pushPersonaToShared(source);
  console.log(`[admin] 上架人格「${source.name}」私有(${source.userId}) → 共享 ${shared.id}${alreadyShared ? '（已存在，幂等）' : ''}`);
  res.json({
    success: true,
    data: { ...personaSummary(shared), alreadyShared },
    message: alreadyShared
      ? `「${source.name}」已在共享库中`
      : `已上架「${source.name}」→ 共享人格，所有用户刷新可见`,
  });
});

/**
 * DELETE /api/admin/personas/:id/unpublish —— 后台「下架」：下架任意共享人格。
 *
 * 绝对权限：任何共享人格都能下架；私有数据不受影响（只删共享副本）。
 * 私有 id 会被拒绝（提示它不是共享人格，无法下架——下架另一路是直接删私有，走 DELETE force）。
 */
router.delete('/personas/:id/unpublish', (req: Request, res: Response): void => {
  const target = getPersonaById(req.params.id);
  if (!target) {
    res.status(404).json({ success: false, error: '人格不存在' });
    return;
  }
  if (target.userId) {
    res.status(400).json({
      success: false,
      error: '该人格是用户私有，不是共享人格，无法下架（如需删除私有请用 DELETE ?force=1）',
    });
    return;
  }
  const r = unpublishPersona(req.params.id);
  console.log(`[admin] 下架共享人格「${target.name}」：${r.ok ? '成功' : r.error}`);
  res.json({ success: r.ok, data: { id: target.id, name: target.name }, error: r.error });
});

/**
 * GET /api/admin/personas/:id —— 后台「拉取」：取单个人格的完整 JSON（含 knowledgeGraph）。
 *
 * 列表接口只回摘要（不含图），要"拉取"到本地/存档就走这个。
 * 绝对权限：任意人格（含用户私有）都可拉。
 */
router.get('/personas/:id', (req: Request, res: Response): void => {
  const p = getPersonaById(req.params.id);
  if (!p) {
    res.status(404).json({ success: false, error: '人格不存在' });
    return;
  }
  res.json({ success: true, data: p, summary: personaSummary(p) });
});

/* ---------------- 审核（口令申请制） ---------------- */

/**
 * GET /api/admin/pending —— 待审核申请列表（按申请时间正序）。
 *
 * 口令一旦被转发就不可控，因此新用户提交申请后处于 pending，
 * 必须在此批准后才能真正进入系统。
 */
router.get('/pending', (_req: Request, res: Response): void => {
  const pending = listPendingUsers();
  res.json({
    success: true,
    data: pending.map((u) => ({
      id: u.id,
      nickname: u.nickname,
      account: maskAccount(u.phone),
      appliedAt: u.appliedAt || u.createdAt,
      createdAt: u.createdAt,
    })),
    total: pending.length,
  });
});

/** POST /api/admin/users/:id/approve —— 批准申请 */
router.post('/users/:id/approve', (req: Request, res: Response): void => {
  const user = setUserApproval(req.params.id, 'approved');
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  console.log(`[admin] 批准申请 ${user.nickname}（${maskAccount(user.phone)}）`);
  res.json({ success: true, data: summarize(user, usageOf(usageSnapshot(), user.id)) });
});

/** POST /api/admin/users/:id/reject —— 拒绝申请 */
router.post('/users/:id/reject', (req: Request, res: Response): void => {
  const user = setUserApproval(req.params.id, 'rejected');
  if (!user) {
    res.status(404).json({ success: false, error: '用户不存在' });
    return;
  }
  console.log(`[admin] 拒绝申请 ${user.nickname}（${maskAccount(user.phone)}）`);
  res.json({ success: true, data: summarize(user, usageOf(usageSnapshot(), user.id)) });
});

/**
 * GET /api/admin/backup —— 一键备份（2026-12-30：沙箱单点风险的对冲）
 *
 * 打包服务器端全部业务数据为 tar.gz 下载：
 *   - data/*.json（对话/画像/人格/复盘/用户等，排除机器状态与密钥）
 *   - uploads/（聊天截图等文件库房）
 *
 * tar 命令在 Linux 沙箱与 Windows 本地均内置（Win10+ 自带 bsdtar）。
 * 沙箱没有的数据不存在的部分（如某目录缺失）自动跳过，不报错。
 */
router.get('/backup', (req: Request, res: Response): void => {
  const root = process.cwd();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filename = `guanlan-backup-${stamp}.tar.gz`;

  // 只打包「随应用走的数据」：排除机器本地状态（usage/trial）、密钥（secrets）、
  // 二进制库（*.db，可由 seed 重建）、备份与 stash 目录
  const args = [
    '-czf', '-',
    '--exclude=data/usage.json',
    '--exclude=data/trial-first-seen.json',
    '--exclude=data/secrets.json',
    '--exclude=data/*.db',
    '--exclude=data/*.db-shm',
    '--exclude=data/*.db-wal',
    '--exclude=data/backups',
    '--exclude=data/.data-stash',
  ];
  if (fs.existsSync(path.join(root, 'data'))) args.push('data');
  if (fs.existsSync(path.join(root, 'uploads'))) args.push('uploads');

  if (args.length <= 8) {
    res.status(500).json({ success: false, error: '服务器上没有可备份的数据目录' });
    return;
  }

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  console.log(`[admin] 一键备份开始: ${filename}`);

  const child = spawn('tar', args, { cwd: root });
  let stderrText = '';
  child.stdout.pipe(res);
  child.stderr.on('data', (chunk: Buffer) => { stderrText += chunk.toString(); });
  child.on('error', (err) => {
    console.error('[admin] 备份失败（tar 不可用）:', err.message);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: '备份失败：服务器缺少 tar 工具' });
    } else {
      res.end();
    }
  });
  child.on('close', (code) => {
    if (code === 0) {
      console.log('[admin] 一键备份完成');
    } else {
      console.error('[admin] 备份 tar 退出码非 0:', code, stderrText.slice(0, 300));
    }
    res.end();
  });
  req.on('close', () => { child.kill(); });
});

export default router;

