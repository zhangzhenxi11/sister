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
import { requireAdmin, adminLogin, adminEnabled, adminTokenTtlSec } from '../services/adminAuth.js';
import {
  getUsers,
  setUserDisabled,
  deleteUserCascade,
  findUserById,
  getMaterials,
  getPersonas,
  getConversations,
  getAnalyses,
  getReviews,
} from '../data/store.js';
import { usageSnapshot } from '../services/usage.js';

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
    limit: Number(process.env.DAILY_LLM_LIMIT || 50),
    total: Object.values(days).reduce((a, b) => a + b, 0),
  };
}

/** 汇总一个用户的展示信息（不含敏感字段） */
function summarize(user: ReturnType<typeof getUsers>[number], usage: AgentUsage) {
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
      dailyLimit: Number(process.env.DAILY_LLM_LIMIT || 50),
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

export default router;

