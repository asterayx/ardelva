import type { Env } from "../types";
/// 默认组织里已有的成员要不要升为所有者。
/// 平时只在组织没有任何所有者时补位（指定了 DEFAULT_ORG_OWNER 就只补给他，没指定时补给第一个来的人）。
/// DEFAULT_ORG_OWNER_RECOVER=1 是部署的人取回组织用的：所有者被别人占了（例如升级前被抢注）时，
/// 把 DEFAULT_ORG_OWNER 指定的账号升为所有者，即使已有其他所有者；之后由他在成员列表里处理不该在的账号
export function shouldPromoteDefaultOwner(env: Pick<Env, "DEFAULT_ORG_OWNER" | "DEFAULT_ORG_OWNER_RECOVER">, userId: string, owners: number): boolean {
  const configured = env.DEFAULT_ORG_OWNER;
  if (configured && configured !== userId) return false;
  if (owners === 0) return true;
  return !!configured && env.DEFAULT_ORG_OWNER_RECOVER === "1";
}
