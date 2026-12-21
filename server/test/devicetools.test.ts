// 设备工具标准与按设备路由
// 运行：npx tsx --test test/devicetools.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { STANDARD_DEVICE_TOOLS, normalizeDeviceTool, pickDevice } from "../src/devicetools";

const phone = { id: "s-phone", name: "iPhone", platform: "ios" };
const mac = { id: "s-mac", name: "MacBook", platform: "macos" };
const pad = { id: "s-pad", name: "Android 平板", platform: "android" };

test("标准工具用服务器的说明和参数，其他工具原样保留", () => {
  const t = normalizeDeviceTool({ name: "reminders_create", description: "旧说明", schema: { type: "object", properties: {} } });
  assert.equal(t.description, STANDARD_DEVICE_TOOLS.reminders_create.description);
  assert.deepEqual((t.schema as { required: string[] }).required, ["title"]);
  assert.equal(t.sideEffect, true);
  // 日程只建在 Ardelva 日历里：旧版 App 上报的「在系统日历建事件」不再是标准工具
  assert.equal(STANDARD_DEVICE_TOOLS.calendar_create_event, undefined);
  const custom = { name: "create_file", description: "本机生成文件", schema: { type: "object" } };
  assert.deepEqual(normalizeDeviceTool(custom), custom);
  for (const [name, s] of Object.entries(STANDARD_DEVICE_TOOLS)) {
    assert.match(name, /^[a-z_]+$/);
    assert.equal((s.schema as { type: string }).type, "object", name);
    assert.ok(s.description.length > 0, name);
  }
});

test("没有设备声明这个工具时不路由", () => {
  assert.equal(pickDevice([], "clipboard_read", null, () => true), null);
});

test("优先在线设备，其次发消息的设备，再次最近活跃的", () => {
  const all = [mac, phone]; // 最近活跃的在前
  assert.equal(pickDevice(all, "clipboard_read", "s-phone", () => true)?.id, "s-phone", "发消息的设备");
  assert.equal(pickDevice(all, "clipboard_read", null, () => true)?.id, "s-mac", "最近活跃的");
  assert.equal(pickDevice(all, "clipboard_read", "s-mac", (id) => id === "s-phone")?.id, "s-phone", "发消息的设备不在线时交给在线的");
  assert.equal(pickDevice(all, "clipboard_read", "s-phone", () => false)?.id, "s-phone", "都不在线时仍按原顺序挑");
});

test("定位类工具优先手机，即使消息是从电脑发的", () => {
  assert.equal(pickDevice([mac, phone], "get_current_location", "s-mac", () => true)?.id, "s-phone");
  assert.equal(pickDevice([mac, pad], "travel_time", "s-mac", () => true)?.id, "s-pad");
  assert.equal(pickDevice([mac, phone], "get_current_location", "s-mac", (id) => id === "s-mac")?.id, "s-mac", "手机不在线时用在线的电脑");
  assert.equal(pickDevice([mac], "search_places", "s-mac", () => true)?.id, "s-mac");
});
