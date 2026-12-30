/**
 * /api/auth —— 手机号验证码鉴权
 *
 * POST /api/auth/sms/send  发送短信验证码 { phone }（mock 模式响应携带 devCode）
 * POST /api/auth/verify    校验验证码，签发 token { phone, code }；首登自动注册
 * GET  /api/auth/me        当前登录用户（requireAuth）
 * POST /api/auth/logout    前端弃用本地 token 即可（骨架无服务端会话）
 */
import { Router, type Request, type Response } from 'express';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { sendCode, verifyCode } from '../services/auth/sms.js';
import { signToken } from '../services/auth/token.js';
import { requireAuth } from '../middleware/auth.js';
import { errorMessage } from '../services/errors.js';
import { addUser, findUserByPhone, findUserById, touchUserLogin, updateUser, isApproved, setUserPin, type User } from '../data/store.js';
import { hashPin, verifyPin, pinFormatOk, PIN_FORMAT_HINT } from '../services/pinAuth.js';

const router = Router();

const PHONE_RE = /^1[3-9]\d{9}$/;

/** 认证模式：sms（短信验证码，默认）/ passcode（群口令，内测发布用） */
const AUTH_MODE = process.env.AUTH_MODE || 'sms';
/** passcode 模式的群口令（仅在 AUTH_MODE=passcode 时生效） */
const GROUP_PASSCODE = process.env.GROUP_PASSCODE || '';
/** 开发者一键登录总开关（生产/发布环境应显式关闭） */
const DEV_LOGIN_ENABLED = process.env.ALLOW_DEV_LOGIN === 'true';
function maskPhone(phone: string): string {
  return phone.length >= 7 ? `****${phone.slice(-4)}` : '***';
}

function sanitizeUser(user: User) {
  return {
    id: user.id,
    phone: user.phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2'),
    nickname: user.nickname,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
    preferences: user.preferences || null,
    status: user.status || 'active',
    /** 角色（2026-12-30）：owner = 本尊超管（绝对权限）；前端据此显示超管入口 */
    role: user.role || 'user',
    // llmConfig 只回掩码：Key 永不回传客户端（服务端直接使用）
    llmConfig: user.llmConfig
      ? {
          hasKey: Boolean(user.llmConfig.apiKey),
          keyTail: user.llmConfig.apiKey ? user.llmConfig.apiKey.slice(-4) : '',
          baseUrl: user.llmConfig.baseUrl || '',
          model: user.llmConfig.model || '',
        }
      : null,
  };
}

/** GET /api/auth/mode —— 前端探测当前认证模式与可用的登录方式 */
router.get('/mode', (_req: Request, res: Response): void => {
  res.json({
    success: true,
    data: {
      mode: AUTH_MODE,
      devLogin: DEV_LOGIN_ENABLED && (process.env.SMS_PROVIDER || 'mock') === 'mock',
    },
  });
});

/**
 * POST /api/auth/passcode-login —— 群口令登录 / 申请（内测发布模式）
 * body: { passcode, nickname }
 *
 * 口令 + 昵称 = 一个身份。**但口令正确不等于能进 —— 必须通过管理员审核**。
 *
 * 三种结果：
 *   ① 新昵称 → 创建 pending 账号，返回 { pending: true }，**不发 token**
 *   ② 已有账号但 pending → 返回 { pending: true }
 *   ③ 已有账号且 approved → 发 token，正常进入
 *   ④ 已被拒绝 → 403
 *
 * 为什么要审核（用户 2026-12-28 提出）：
 *   口令一旦被转发就不可控。加一层人工审核后，即使口令外泄，
 *   陌生人提交的申请也进不来 —— 管理员掌握最终准入权。
 */
router.post('/passcode-login', (req: Request, res: Response): void => {
  if (AUTH_MODE !== 'passcode' || !GROUP_PASSCODE) {
    res.status(403).json({ success: false, error: '当前未开放口令登录' });
    return;
  }
  const { passcode, nickname, pin } = req.body || {};
  const name = String(nickname || '').trim();
  if (!name || name.length > 20) {
    res.status(400).json({ success: false, error: '请填写昵称（1-20 个字符）' });
    return;
  }
  const pinText = String(pin ?? '').trim();

  // 口令用户以 pc:昵称 为账号标识（与手机号账号隔离，互不串数据）
  const accountKey = `pc:${name}`;
  let user = findUserByPhone(accountKey);

  // 已被管理员禁用：优先于一切判断（禁用是更强的手段）
  if (user && user.status === 'disabled') {
    res.status(403).json({ success: false, error: '账号已被禁用，请联系管理员' });
    return;
  }

  // 群口令的角色 = 「群准入凭证」，只在创建账号时出示一次（2026-12-30 用户定稿）：
  //   - 已设个人口令的老账号：个人口令即完整凭证，跳过群口令校验
  //   - 新账号 / 未设口令的存量账号：仍需群口令（防外人建号、防抢设占坑）
  const groupPasscodeRequired = !(user && isApproved(user) && user.pinHash);
  if (groupPasscodeRequired && String(passcode || '') !== GROUP_PASSCODE) {
    res.status(403).json({ success: false, error: '口令不正确' });
    return;
  }

  // ① 新昵称 → 建 pending 申请（个人口令从建号第一天就存在，无占坑窗口）
  if (!user) {
    if (!pinFormatOk(pinText)) {
      res.status(400).json({
        success: false,
        error: `新账号需要同时设置个人口令（${PIN_FORMAT_HINT}），用于以后每次登录`,
        needPin: true,
      });
      return;
    }
    user = {
      id: uuidv4(),
      phone: accountKey,
      nickname: name,
      createdAt: new Date(),
      lastLoginAt: new Date(),
      approvalStatus: 'pending',
      appliedAt: new Date(),
      pinHash: hashPin(pinText),
      pinSetAt: new Date(),
    };
    addUser(user);
    console.log(`[auth] 新申请（待审核）: ${name}`);
    res.json({
      success: true,
      data: {
        pending: true,
        isNewUser: true,
        message: '申请已提交，等待管理员审核。通过后用同样的昵称与个人口令即可进入。',
      },
    });
    return;
  }

  // ④ 已拒绝
  if (user.approvalStatus === 'rejected') {
    res.status(403).json({ success: false, error: '申请未通过审核，如有疑问请联系管理员' });
    return;
  }

  // ② 待审核：不重复建号，只提示
  if (!isApproved(user)) {
    console.log(`[auth] 重复申请（仍待审核）: ${name}`);
    res.json({
      success: true,
      data: {
        pending: true,
        isNewUser: false,
        message: '申请正在审核中，请耐心等待管理员批准。',
      },
    });
    return;
  }

  // ③ 已批准 → 个人口令校验（方案 A：昵称即钥匙的洞由此关闭）
  if (!user.pinHash) {
    // 存量账号（个人口令机制上线前建的）：首次登录自设口令，自设即生效。
    // 留下 pinSetAt 时间戳——真出占坑争议时按时间戳还原，管理员可一键重置。
    if (!pinFormatOk(pinText)) {
      res.status(401).json({
        success: false,
        error: `此账号需要设置个人口令（${PIN_FORMAT_HINT}）。请填写口令后再次登录，首次设置即生效。`,
        needPinSetup: true,
      });
      return;
    }
    setUserPin(user.id, hashPin(pinText));
    console.log(`[auth] 存量账号自设口令: ${name}`);
  } else {
    if (!pinText) {
      res.status(401).json({ success: false, error: '请输入个人口令', needPin: true });
      return;
    }
    if (!verifyPin(pinText, user.pinHash)) {
      res.status(401).json({ success: false, error: '个人口令不正确' });
      return;
    }
  }

  touchUserLogin(user.id);
  const token = signToken(user.id, user.phone);
  console.log(`[auth] 口令登录: ${name}`);
  res.json({ success: true, data: { token, isNewUser: false, user: sanitizeUser(user) } });
});

/**
 * 账号状态查询（2026-12-30：登录表单按昵称动态显隐群口令框）
 *
 * 前端在昵称输入完成后调用，决定渲染哪些输入框：
 *   - new      → 昵称未注册：显示「群口令 + 个人口令」（注册三件套）
 *   - needsPin → 存量账号未设口令：显示全部框（首登自设，防占坑仍需群口令）
 *   - known    → 已设口令的正式账号：只显示「个人口令」（群口令使命已完成）
 *   - pending / rejected / disabled → 对应提示，禁用登录
 *
 * 安全说明：此接口会暴露「昵称是否已注册」。5 人内测群的威胁模型下可接受
 * （昵称本就互相可见，登录接口的错误差异也天然泄露同样的信息）。
 * 不返回任何账号内容，仅状态枚举。
 */
router.post('/account-state', (req: Request, res: Response): void => {
  if (AUTH_MODE !== 'passcode' || !GROUP_PASSCODE) {
    res.status(403).json({ success: false, error: '当前未开放口令登录' });
    return;
  }
  const name = String((req.body || {}).nickname || '').trim();
  if (!name || name.length > 20) {
    res.status(400).json({ success: false, error: '请填写昵称（1-20 个字符）' });
    return;
  }
  const user = findUserByPhone(`pc:${name}`);
  let state: 'new' | 'needsPin' | 'known' | 'pending' | 'rejected' | 'disabled';
  if (!user) state = 'new';
  else if (user.status === 'disabled') state = 'disabled';
  else if (user.approvalStatus === 'rejected') state = 'rejected';
  else if (!isApproved(user)) state = 'pending';
  else state = user.pinHash ? 'known' : 'needsPin';
  res.json({ success: true, data: { state } });
});

router.post('/sms/send', (req: Request, res: Response): void => {
  // passcode 模式下不开放短信通道（避免 mock 验证码在公网回显）
  if (AUTH_MODE === 'passcode') {
    res.status(403).json({ success: false, error: '当前请使用口令登录' });
    return;
  }
  const { phone } = req.body || {};
  if (!PHONE_RE.test(String(phone || ''))) {
    res.status(400).json({ success: false, error: '手机号格式不正确' });
    return;
  }

  try {
    const result = sendCode(String(phone));
    res.json({
      success: true,
      data: {
        ttlSec: result.ttlSec,
        resent: result.resent,
        ...(result.devCode ? { devCode: result.devCode } : {}),
      },
    });
  } catch (error) {
    res.status(429).json({ success: false, error: errorMessage(error, '发送失败') });
  }
});

router.post('/verify', (req: Request, res: Response): void => {
  const { phone, code } = req.body || {};
  if (!PHONE_RE.test(String(phone || ''))) {
    res.status(400).json({ success: false, error: '手机号格式不正确' });
    return;
  }
  if (!/^\d{6}$/.test(String(code || ''))) {
    res.status(400).json({ success: false, error: '验证码为 6 位数字' });
    return;
  }

  if (!verifyCode(String(phone), String(code))) {
    res.status(400).json({ success: false, error: '验证码错误或已过期' });
    return;
  }

  let user = findUserByPhone(String(phone));
  let isNewUser = false;
  // 已被管理员禁用的账号：直接拒绝登录
  if (user && user.status === 'disabled') {
    res.status(403).json({ success: false, error: '账号已被禁用，请联系管理员' });
    return;
  }
  if (!user) {
    isNewUser = true;
    user = {
      id: uuidv4(),
      phone: String(phone),
      nickname: `用户${String(phone).slice(-4)}`,
      createdAt: new Date(),
      lastLoginAt: new Date(),
    };
    addUser(user);
  } else {
    touchUserLogin(user.id);
  }

  const token = signToken(user.id, user.phone);
  console.log(`[auth] ${isNewUser ? '注册' : '登录'}: ${maskPhone(user.phone)}`);

  res.json({
    success: true,
    data: {
      token,
      isNewUser,
      user: sanitizeUser(user),
    },
  });
});

/**
 * POST /api/auth/dev-login —— 开发者一键登录（免验证码）
 * 仅当显式设置 ALLOW_DEV_LOGIN=true 且短信为 mock 环境时开放；
 * 生产/发布环境（默认 false）自动失效。
 */
router.post('/dev-login', (req: Request, res: Response): void => {
  if (!DEV_LOGIN_ENABLED || (process.env.SMS_PROVIDER || 'mock') !== 'mock' || AUTH_MODE === 'passcode') {
    res.status(403).json({ success: false, error: '开发者登录仅在测试环境可用' });
    return;
  }
  // 即使测试环境开启，也必须持开发者凭证（DEV_KEY）——否则任何人可一键登录
  const expected = process.env.DEV_KEY || '';
  const given = req.headers['x-dev-key'];
  if (!expected || typeof given !== 'string' || given.length !== expected.length) {
    res.status(403).json({ success: false, error: '开发者登录需要开发者凭证' });
    return;
  }
  try {
    if (!crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      res.status(403).json({ success: false, error: '开发者凭证不正确' });
      return;
    }
  } catch {
    res.status(403).json({ success: false, error: '开发者凭证不正确' });
    return;
  }
  const DEV_PHONE = '10000000000';
  let user = findUserByPhone(DEV_PHONE);
  let isNewUser = false;
  if (!user) {
    isNewUser = true;
    user = {
      id: uuidv4(),
      phone: DEV_PHONE,
      nickname: '开发者',
      createdAt: new Date(),
      lastLoginAt: new Date(),
    };
    addUser(user);
  } else {
    touchUserLogin(user.id);
  }
  const token = signToken(user.id, user.phone);
  console.log(`[auth] 开发者一键登录: ${maskPhone(user.phone)}`);
  res.json({ success: true, data: { token, isNewUser, user: sanitizeUser(user) } });
});

router.get('/me', requireAuth, (req: Request, res: Response): void => {
  const user = findUserById(req.user!.uid);
  if (!user) {
    res.status(401).json({ success: false, error: '账号不存在' });
    return;
  }
  res.json({ success: true, data: sanitizeUser(user) });
});

/**
 * PUT /api/auth/me —— 更新账号资料
 * { nickname?, preferences?, llmConfig? { apiKey?, baseUrl?, model? } }
 * 偏好设置与大模型配置随账号持久化：登录任何设备自动生效，无需逐设备配置。
 */
router.put('/me', requireAuth, (req: Request, res: Response): void => {
  const { nickname, preferences, llmConfig } = req.body || {};

  if (nickname !== undefined) {
    const n = String(nickname).trim();
    if (!n || n.length > 20) {
      res.status(400).json({ success: false, error: '昵称须为 1-20 个字符' });
      return;
    }
  }
  if (preferences !== undefined && typeof preferences !== 'object') {
    res.status(400).json({ success: false, error: 'preferences 格式不正确' });
    return;
  }
  if (llmConfig !== undefined && typeof llmConfig !== 'object') {
    res.status(400).json({ success: false, error: 'llmConfig 格式不正确' });
    return;
  }

  const user = updateUser(req.user!.uid, {
    nickname: nickname !== undefined ? String(nickname).trim() : undefined,
    preferences: preferences !== undefined ? preferences : undefined,
    llmConfig: llmConfig !== undefined ? llmConfig : undefined,
  });
  if (!user) {
    res.status(401).json({ success: false, error: '账号不存在' });
    return;
  }
  res.json({ success: true, data: sanitizeUser(user) });
});

router.post('/logout', (req: Request, res: Response): void => {
  // 无服务端会话：token 为自包含签名，前端删除即可；此处预留（如未来加 Redis 黑名单）
  res.json({ success: true });
});

export default router;

