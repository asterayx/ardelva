import test from "node:test";
import assert from "node:assert/strict";
import { customTool, fillTemplate } from "../src/tools/custom";
import { toCSV, csvFormulaSafe } from "../src/tables/csv";
import { inline, safeExportHref } from "../src/export/html";
import { buildForwardHeaders } from "../selfhost/proxy-headers.mjs";
import type { CustomToolDef } from "../src/types";

test("#294 customTool URL 校验失败不泄漏明文 SECRET，且 raw 请求头模板过滤换行注入", async () => {
  const def: CustomToolDef = {
    id: "t1",
    name: "my_api",
    description: "test",
    method: "POST",
    urlTemplate: "https://{{tenant}}.api.example.com/v1?key={{SECRET}}",
    headers: "X-User: {{user}}\nAuthorization: Bearer {{SECRET}}",
    bodyTemplate: "{\"q\":\"{{user}}\"}",
    params: [
      { name: "tenant", type: "string", description: "", required: true },
      { name: "user", type: "string", description: "", required: false },
    ],
    requiresApproval: false,
    enabled: true,
  };

  // raw 模式应剥离 \r / \n，防止注入额外请求头
  const filledHeaders = fillTemplate(def, def.headers, { tenant: "ok", user: "alice\r\nX-Admin: true\nEvil: 1" }, "SUPER_SECRET_123", "raw");
  assert.equal(filledHeaders.includes("\nX-Admin"), false);
  assert.equal(filledHeaders.includes("\nEvil"), false);

  // URL 非法时抛出的错误消息绝对不能包含明文 SECRET
  const tool = customTool(def);
  const ctx = {
    secrets: { get: async () => "SUPER_SECRET_123" },
    signal: new AbortController().signal,
  } as any;
  await assert.rejects(
    () => tool.run({ tenant: "bad host name", user: "alice" }, ctx),
    (err: Error) => {
      assert.equal(err.message.includes("SUPER_SECRET_123"), false, "错误消息不得包含明文密钥");
      assert.match(err.message, /URL 无效/);
      return true;
    },
  );
});

test("#296 自托管代理请求头：默认剥离伪造 IP 头，本机反代保留 XFF", () => {
  // 直连公网客户端伪造 cf-connecting-ip / x-real-ip / x-forwarded-for
  const direct = buildForwardHeaders(
    {
      headers: {
        host: "demo.example.com",
        "cf-connecting-ip": "1.2.3.4",
        "x-real-ip": "5.6.7.8",
        "x-forwarded-for": "9.9.9.9",
      },
      socket: { remoteAddress: "203.0.113.10" },
    },
    "127.0.0.1:8788",
    {},
  );
  assert.equal(direct["cf-connecting-ip"], undefined);
  assert.equal(direct["x-real-ip"], undefined);
  assert.equal(direct["x-forwarded-for"], "203.0.113.10");

  // 本机反向代理（Caddy / Nginx @ 127.0.0.1）保留上游 XFF 但仍剥离 cf-connecting-ip
  const proxied = buildForwardHeaders(
    {
      headers: {
        host: "demo.example.com",
        "cf-connecting-ip": "1.2.3.4",
        "x-forwarded-for": "198.51.100.42",
      },
      socket: { remoteAddress: "127.0.0.1" },
    },
    "127.0.0.1:8788",
    {},
  );
  assert.equal(proxied["cf-connecting-ip"], undefined);
  assert.equal(proxied["x-forwarded-for"], "198.51.100.42");

  // TRUST_PROXY=0 时即使来自 127.0.0.1 也不信任入站 XFF
  const denied = buildForwardHeaders(
    {
      headers: { "x-forwarded-for": "198.51.100.42", "x-real-ip": "198.51.100.42" },
      socket: { remoteAddress: "127.0.0.1" },
    },
    "127.0.0.1:8788",
    { TRUST_PROXY: "0" },
  );
  assert.equal(denied["x-real-ip"], undefined);
  assert.equal(denied["x-forwarded-for"], "127.0.0.1");
});

test("#297 CSV 导出中和公式注入，同时保留合法负数", () => {
  assert.equal(csvFormulaSafe("=HYPERLINK(\"https://evil\")"), "'=HYPERLINK(\"https://evil\")");
  assert.equal(csvFormulaSafe("+cmd|' /C calc'!A0"), "'+cmd|' /C calc'!A0");
  assert.equal(csvFormulaSafe("@SUM(1+1)"), "'@SUM(1+1)");
  assert.equal(csvFormulaSafe("-1+1"), "'-1+1");
  assert.equal(csvFormulaSafe("-42.5"), "-42.5");
  assert.equal(csvFormulaSafe("normal"), "normal");

  const csv = toCSV([["name", "val"], ["=1+1", "-12.34"]]);
  assert.ok(csv.includes("'=1+1,-12.34"));
});

test("#298 HTML 导出仅允许安全链接协议，过滤 javascript:/data:/vbscript:", () => {
  assert.equal(safeExportHref("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(safeExportHref("mailto:test@example.com"), "mailto:test@example.com");
  assert.equal(safeExportHref("#section-1"), "#section-1");
  assert.equal(safeExportHref("/notes/123"), "/notes/123");
  assert.equal(safeExportHref("javascript:alert(1)"), null);
  assert.equal(safeExportHref("JaVaScRiPt:alert(1)"), null);
  assert.equal(safeExportHref("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(safeExportHref("vbscript:msgbox(1)"), null);

  assert.equal(inline([{ text: "点我", link: "javascript:alert(1)" }]), "点我");
  assert.equal(inline([{ text: "官网", link: "https://example.com" }]), '<a href="https://example.com">官网</a>');
});
