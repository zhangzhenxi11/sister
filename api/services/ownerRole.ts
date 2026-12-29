/**
 * 超管用户（本尊）角色判定（2026-12-30）
 *
 * 需求：用户自己线上账号「本尊」要有**绝对权限**——能管所有人的东西。
 *
 * 设计（与 admin token 的关系）：
 *   - 后台 admin（口令 + role=admin 的 token）是「运营后台」的鉴权，独立一套；不在这里动
 *   - 本尊 = 「用户账号里的超管」：users.json 里该用户带 `role: 'owner'`
 *   - token 里也可以带 role=owner（登录时按用户角色签入），但**判据以用户表为准**：
 *     每次请求查 findUserById(uid)?.role === 'owner' —— 改了 users.json 立即生效，
 *     无需等人重新登录（比 token 里的值更新）
 *   - 环境变量 OWNER_UID 作为兜底（部署时若没写 role 字段，可配置 uid）
 *
 * 用在哪：人格管理（上架/下架/推送/拉取/删除任意用户的人格）。
 * 注意：不要把 owner 当 admin 用——后台 /api/admin/* 仍走 admin token（鉴权分离原则，
 * 运营端的攻击面必须与用户端物理隔离，这条别破坏）。
 */
import { findUserById } from '../data/store.js';

/** 该 uid 是否为超管（本尊） */
export function isOwnerUid(uid: string | undefined | null): boolean {
  if (!uid) return false;
  const user = findUserById(uid);
  if (user?.role === 'owner') return true;
  const envOwner = (process.env.OWNER_UID || '').trim();
  return Boolean(envOwner) && envOwner === uid;
}
