// 团队 IM Durable Object 定位辅助函数
import type { Env } from "../types";

export const imEnabled = (env: Env) => !!env.ORG_HUB && !!env.IM_ROOM && !!env.ORG;

export const orgHubStub = (env: Env, orgId: string) =>
  env.ORG_HUB!.get(env.ORG_HUB!.idFromName(orgId));

export const imRoomStub = (env: Env, orgId: string, channelId: string) =>
  env.IM_ROOM!.get(env.IM_ROOM!.idFromName(`${orgId}:${channelId}`));
