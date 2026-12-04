// get_current_datetime：用用户时区（ctx.timeZone）给出本地时间
import { Schema, type AgentToolDef } from "../tool";
import { DateParse, safeTimeZone } from "./util";

export const timeTool: AgentToolDef = {
  name: "get_current_datetime",
  description: "获取设备当前的本地日期、时间、星期和时区。",
  schema: Schema.object({}),
  where: "server",
  async run(_args, ctx) {
    const tz = safeTimeZone(ctx.timeZone);
    const now = new Date();
    return { text: `本地时间：${DateParse.display(now, tz)}\nISO8601：${DateParse.iso(now, tz)}\n时区：${tz}` };
  },
};
