import assert from "node:assert/strict";
import { test } from "node:test";
import { publicLinks } from "../src/shares";
import type { Env } from "../src/types";
import { newMessage } from "../src/protocol";
import { authorName, chatContent, noteContent, shareText } from "../src/shareContent";

test("笔记公开正文隐藏内部批注和双链路径，代码保留原文", () => {
  assert.equal(noteContent("文档", "可见 %%批注含 `代码` 与内容%% 结尾").blocks[0].text, "可见  结尾");
  const body = "计划 %%内部\n评语%% [[资料/方案|摘要]] [[资料/手册]]\n\n`%%字面%%`";
  assert.equal(noteContent("文档", body).blocks[0].text, "计划  摘要 手册\n\n`%%字面%%`");
});

test("分享只保留可见正文，删除隐藏的地址、引用、属性和查询", () => {
  const body = [
    "---", "secret: 1", "---", "[正文](https://secret.example \"secret\")", "![图](secret.png)",
    "[链接][secret]", "", "[secret]: /secret", "", "<!--secret-->", "", "<img src='secret'>", "",
    "- ~~~tasks", "  secret", "  ~~~", "", "> ```calendar", "> secret", "> ```", "", "```pages", "secret",
  ].join("\n");
  const text = noteContent("分享", body).blocks[0].text;
  assert.match(text, /正文/);
  assert.doesNotMatch(text, /secret/);
  assert.equal(text.match(/动态内容已隐藏/g)?.length, 3);
  const code = "```js\nlet example = '[ok](example)';\n```";
  assert.equal(shareText(code), code);
});

test("对话快照忽略工具、错误、思考、系统提示、设备信息和笔记上下文", () => {
  const c = chatContent("对话", [
    newMessage("user", { text: "问题", contextBlock: "secret", deviceId: "secret" }),
    newMessage("assistant", { text: "", reasoning: "secret" }),
    newMessage("tool", { text: "secret" }),
    newMessage("assistant", { isError: true, text: "secret" }),
    newMessage("assistant", { isNote: true, text: "secret" }),
    newMessage("assistant", { text: "答复", reasoning: "secret", anthropicContent: "secret" }),
  ]);
  assert.deepEqual(c.blocks, [{ role: "user", text: "问题" }, { role: "assistant", text: "答复" }]);
});

test("私有化部署和默认组织关闭公开分享，显式开关优先", () => {
  assert.equal(publicLinks({} as Env), true);
  assert.equal(publicLinks({ ALLOW_PUBLIC_LINKS: "0" } as Env), false);
  assert.equal(publicLinks({ SELFHOSTED: "1" } as Env), false);
  assert.equal(publicLinks({ DEFAULT_ORG: "示例" } as Env), false);
  assert.equal(publicLinks({ SELFHOSTED: "1", ALLOW_PUBLIC_LINKS: "1" } as Env), true);
});

test("作者只显示公开名称", () => {
  assert.equal(authorName({ name: "  小林  " }), "小林");
  assert.equal(authorName({ name: "lin@example.org" }), null);
  assert.equal(authorName({ name: "user123", userId: "user123" }), null);
});
