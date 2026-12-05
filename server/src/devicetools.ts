// 设备工具标准：日历、提醒、定位、通知、剪贴板、打开链接这些只能在用户设备上执行的能力。
// 各平台客户端（iOS、将来的安卓、Mac、桌面）用同样的名字上报，服务器以这里的说明和参数为准，
// 保证同一个工具在不同设备上含义一致；设备只决定「能不能做」（上报哪些名字），不决定「怎么描述给模型」。
// 修改标准时先改这里，再改各平台的实现；说明见 PROTOCOL.md「设备工具」。
import type { ClientToolSpec, DeviceRef } from "./protocol";

type Spec = Omit<ClientToolSpec, "name">;

const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const obj = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", properties, ...(required.length ? { required } : {}) });

export const STANDARD_DEVICE_TOOLS: Record<string, Spec> = {
  // 日历
  calendar_list_events: {
    description: "列出时间范围内的日历事件。默认从现在起 7 天。",
    schema: obj({ start: str("开始时间，ISO8601 或 yyyy-MM-dd HH:mm（本地时间）"), end: str("结束时间，格式同上") }),
    sideEffect: false, requiresApproval: false,
  },
  calendar_create_event: {
    description: "在默认日历中创建事件。",
    schema: obj({
      title: str("标题"), start: str("开始时间（本地时间）"), end: str("结束时间，默认开始后 1 小时"),
      location: str("地点"), notes: str("备注"), all_day: { type: "boolean", description: "是否全天" },
      alert_minutes_before: num("提前多少分钟提醒"),
    }, ["title", "start"]),
    sideEffect: true, requiresApproval: false,
  },
  // 提醒事项（没有系统提醒库的平台可以不上报）
  reminders_list: {
    description: "列出未完成的提醒事项。",
    schema: obj({}), sideEffect: false, requiresApproval: false,
  },
  reminders_create: {
    description: "创建提醒事项，可设置到期时间（会在到期时提醒）。",
    schema: obj({ title: str("标题"), due: str("到期时间（本地时间），可选"), notes: str("备注") }, ["title"]),
    sideEffect: true, requiresApproval: false,
  },
  reminders_complete: {
    description: "把指定 id 的提醒事项标记为完成。",
    schema: obj({ id: str("reminders_list 返回的 id") }, ["id"]),
    sideEffect: true, requiresApproval: false,
  },
  // 通知
  schedule_notification: {
    description: "安排一条本地通知。提供 delay_seconds（多少秒后）或 fire_at（具体时间）其一。",
    schema: obj({ title: str("通知标题"), body: str("通知内容"), delay_seconds: num("多少秒后触发"), fire_at: str("触发时间（本地时间）") }, ["title"]),
    sideEffect: true, requiresApproval: false,
  },
  // 剪贴板
  clipboard_read: {
    description: "读取剪贴板中的文本。",
    schema: obj({}), sideEffect: false, requiresApproval: false,
  },
  clipboard_write: {
    description: "把文本写入剪贴板。",
    schema: obj({ text: str("要复制的文本") }, ["text"]),
    sideEffect: true, requiresApproval: false,
  },
  // 打开链接
  open_url: {
    description: "在用户的设备上打开链接：网页 https://、电话 tel:、短信 sms:、邮件 mailto:、地图链接等。",
    schema: obj({ url: str("要打开的 URL") }, ["url"]),
    sideEffect: true, requiresApproval: true,
  },
  // 定位与地图（设备上的定位；地点搜索只有用设备自带地图时才由设备执行，其他地图服务由服务器直接调用）
  get_current_location: {
    description: "获取用户当前的位置（经纬度和中文地址）。第一次使用会请求定位权限。",
    schema: obj({}), sideEffect: false, requiresApproval: false,
  },
  search_places: {
    description: "搜索地点、商户、POI，例如“附近的咖啡店”“国贸附近的停车场”“上海迪士尼”。返回名称、地址、距离、电话等。",
    schema: obj({
      query: str("搜索什么，例如 咖啡、加油站、某家店名"),
      near: str("在哪里附近：留空或“我的位置”表示当前定位；也可以是地址或地名；“不限”表示不限范围"),
      radius_m: num("搜索半径（米），默认 3000"), count: num("返回数量，默认 8，最多 20"),
    }, ["query"]),
    sideEffect: false, requiresApproval: false,
  },
  geocode: {
    description: "把地址或地名转换成坐标和标准地址。",
    schema: obj({ address: str("地址或地名") }, ["address"]),
    sideEffect: false, requiresApproval: false,
  },
  travel_time: {
    description: "估算路程时间和距离（考虑实时路况），并给出打开导航的链接。适合“到公司要多久”“几点出发”。",
    schema: obj({
      destination: str("目的地：地址或地名"), origin: str("出发地，留空为当前位置"),
      mode: { type: "string", enum: ["driving", "walking", "transit"], description: "出行方式，默认 driving" },
      depart_at: str("出发时间（本地时间，yyyy-MM-dd HH:mm），留空为现在"),
    }, ["destination"]),
    sideEffect: false, requiresApproval: false,
  },
};

/// 定位类工具优先交给手机（随身携带），其他工具没有偏好
export const PREFERS_MOBILE = new Set(["get_current_location", "travel_time", "search_places"]);

/// 设备上报的工具 → 服务器使用的定义：标准工具用标准说明和参数，其他（例如 create_file 的本机生成）原样保留
export function normalizeDeviceTool(t: ClientToolSpec): ClientToolSpec {
  const std = STANDARD_DEVICE_TOOLS[t.name];
  return std ? { name: t.name, ...std } : t;
}

/// 选哪台设备执行：cands 是声明了这个工具的设备（最近活跃的在前）。
/// 先只看在线的；定位类工具优先手机；否则优先发出这条消息的设备，再退到最近活跃的那台。
/// 都不在线时同样按这个顺序挑一台，等它上线（或收到推送）后执行。
export function pickDevice(cands: DeviceRef[], tool: string, origin: string | null, isOnline: (id: string) => boolean): DeviceRef | null {
  if (!cands.length) return null;
  const isMobile = (d: DeviceRef) => d.platform === "ios" || d.platform === "android";
  const pick = (list: DeviceRef[]) =>
    (PREFERS_MOBILE.has(tool) ? list.find(isMobile) : undefined) ?? list.find((d) => d.id === origin) ?? list[0];
  const online = cands.filter((d) => isOnline(d.id));
  return pick(online.length ? online : cands);
}
