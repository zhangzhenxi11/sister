/**
 * 人格共享核心逻辑（2026-12-29 立）
 *
 * 语义：
 *   - 「共享人格」= data/personas.json 中 userId 为空的人格 → 所有用户可见（`/thoughts` 过滤 `!p.userId`）
 *   - 「上架 / 推送」= 把一个私有（或任意）人格**复制**成共享人格（userId 留空）
 *       · 用户推送：只允许推自己的人格的副本，id 为 `shared-xxx`，带 sourceUserId 记录来源
 *       · 后台推送：允许指定任意人格（含别人的私有）复制为共享
 *   - 「下架 / 撤回」= 删除共享副本；原私有不受影响（用户自己的那份仍在）
 *
 * 为什么用「复制」而不是把原记录 userId 置空：
 *   - 原人格是用户私有资产（可改名/改树/删除），置空会把它从 owner 手里「抢走」，
 *     用户的 PUT/DELETE 会因 owner 校验失败而失效；
 *   - 复制一份让「私有副本」和「共享副本」各自独立：用户改自己那份不影响已上架的共享版，
 *     下架共享版也不会删用户的私有数据。
 *
 * 归属与权限（路由层判断，本模块只做数据操作）：
 *   - 用户推送：需登录 + 是该人格的 owner（persona.userId === uid）
 *   - 后台推送/下架：admin token，任意人格
 */
import { v4 as uuidv4 } from 'uuid';
import {
  getPersonas,
  getPersonaById,
  addPersona,
  deletePersona,
  type Persona,
} from '../data/store.js';

/** 深拷贝（knowledgeGraph/rules 等嵌套结构互不影响） */
function clonePersona(p: Persona): Persona {
  return JSON.parse(JSON.stringify(p)) as Persona;
}

/**
 * 纯函数：把一个源人格转成「共享副本」对象（不落盘、不碰 store）。
 *
 * 规则：
 *   - userId 留空（= 所有人可见）
 *   - id 用 `shared-<uuid>`
 *   - sourceUserId 记录来源用户（用于展示归属 / 用户撤回权限）
 *   - isActive 恒 false（共享人格不参与「应用人格」激活态）
 *   - 深拷贝源的知识树/规则，副本与源互不影响
 */
export function makeSharedCopy(source: Persona, now: Date = new Date()): Persona {
  return {
    ...clonePersona(source),
    id: `shared-${uuidv4()}`,
    // 共享副本：userId 留空 = 所有人可见
    userId: undefined,
    isActive: false,
    sourceUserId: source.userId,
    publishedAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 检查一个人格是否已存在于共享库（幂等判定）。
 *
 * 判定：共享人格中，`sourceUserId` 相同且 `name` 相同 → 视为已推送过；
 * 否则按 `name` 找同名共享人格（同名共享视为同一个）。
 */
export function findSharedPersona(source: Persona): Persona | undefined {
  const all = getPersonas();
  if (source.sourceUserId) {
    const bySource = all.find(
      p => !p.userId && p.sourceUserId === source.sourceUserId && p.name === source.name,
    );
    if (bySource) return bySource;
  }
  return all.find(p => !p.userId && p.name === source.name);
}

/**
 * 把人格「复制为共享人格」（上架 / 推送）。
 *
 * 返回值：
 *   - 若已存在同源共享副本 → 返回已存在的那份（幂等），不重复创建
 *   - 否则新建一份 id=`shared-<uuid>` 的共享副本并落盘
 */
export function pushPersonaToShared(source: Persona): { persona: Persona; alreadyShared: boolean } {
  const existing = findSharedPersona(source);
  if (existing) return { persona: existing, alreadyShared: true };

  const shared = makeSharedCopy(source);
  addPersona(shared);
  return { persona: shared, alreadyShared: false };
}

/** 下架 / 撤回：只允许删共享副本（userId 为空）；私有数据不动 */
export function unpublishPersona(id: string): { ok: boolean; error?: string; name?: string } {
  const target = getPersonaById(id);
  if (!target) return { ok: false, error: '人格不存在' };
  if (target.userId) return { ok: false, error: '只能下架共享人格（该人格属于用户私有）' };
  const ok = deletePersona(id);
  return { ok, name: target.name };
}

/** 找到用户私有那个人格对应的共享副本（用于前端「已推送」态） */
export function sharedCopyOf(userId: string, name: string, sourceUserId?: string): Persona | undefined {
  const all = getPersonas();
  return all.find(
    p => !p.userId && p.name === name && (p.sourceUserId === sourceUserId || p.sourceUserId === userId),
  );
}
