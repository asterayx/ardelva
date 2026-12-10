// 实体识别：人页按名字、别名、邮箱认；组织页按名字、别名、邮箱域名认；认不准时不给结果
import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityIndex, linkAttendees, parseAddress, domainOf } from "../src/notes/entities";
import type { PageEntry } from "../src/notes/pages";

const page = (path: string, type: string, props: PageEntry["props"] = {}): PageEntry => ({
  id: path, path, title: path.split("/").pop()!.replace(/\.md$/, ""), type, props, tags: [], links: [], date: "2026-12-01", mtime: 0, created: 0, excerpt: "",
});

const pages = [
  page("人/张三.md", "人", { 组织: "[[华东机械]]", 邮箱: "zs@hx-machine.com", aliases: ["张总"] }),
  page("人/李四.md", "人", { 组织: "华东", 邮箱: ["li4@gmail.com"] }),
  page("人/王五.md", "人"),
  page("客户/王五.md", "Person"),
  page("组织/华东机械.md", "组织", { 网站: "https://www.hx-machine.com/about", aliases: ["华东"] }),
  page("组织/云帆科技.md", "Organization", { 邮箱: "info@yunfan.cn" }),
  page("组织/个人邮箱公司.md", "组织", { 网站: "gmail.com" }),
  page("会议/周会.md", "会议", { 组织: "[[华东机械]]" }),
];
const idx = new EntityIndex(pages);

test("地址解析和域名", () => {
  assert.deepEqual(parseAddress("张三 <ZS@hx-machine.com>"), { name: "张三", email: "zs@hx-machine.com" });
  assert.deepEqual(parseAddress("zs@x.com"), { name: null, email: "zs@x.com" });
  assert.deepEqual(parseAddress("张三"), { name: "张三", email: null });
  assert.equal(domainOf("https://www.hx-machine.com/about"), "hx-machine.com");
  assert.equal(domainOf("a@Mail.Yunfan.cn"), "mail.yunfan.cn");
  assert.equal(domainOf("不是网址"), null);
});

test("认人：邮箱优先，名字和别名，同名的不认", () => {
  assert.equal(idx.person({ email: "ZS@hx-machine.com" })?.path, "人/张三.md");
  assert.equal(idx.person({ name: "张总" })?.path, "人/张三.md");
  assert.equal(idx.person({ name: "李四", email: "li4@gmail.com" })?.path, "人/李四.md");
  // 邮箱对不上：写了别的邮箱的同名人不算
  assert.equal(idx.person({ name: "张三", email: "other@x.com" }), null);
  // 两篇「王五」
  assert.equal(idx.person({ name: "王五" }), null);
  assert.equal(idx.person({ name: "赵六" }), null);
});

test("认组织：名字、别名、邮箱域名（含子域名），个人邮箱不算", () => {
  assert.equal(idx.org({ name: "华东" })?.path, "组织/华东机械.md");
  assert.equal(idx.org({ name: "[[华东机械]]" })?.path, "组织/华东机械.md");
  assert.equal(idx.org({ email: "sales@hx-machine.com" })?.path, "组织/华东机械.md");
  assert.equal(idx.org({ email: "a@mail.yunfan.cn" })?.path, "组织/云帆科技.md");
  assert.equal(idx.org({ email: "x@gmail.com" }), null);
  assert.equal(idx.org({ email: "x@other.com" }), null);
});

test("人 → 组织：人页的「组织」属性优先，没有时按邮箱域名", () => {
  assert.deepEqual(idx.resolve({ email: "zs@hx-machine.com" }).orgs.map((o) => o.path), ["组织/华东机械.md"]);
  assert.deepEqual(idx.resolve({ name: "李四" }).orgs.map((o) => o.path), ["组织/华东机械.md"]);
  const r = idx.resolve({ name: "陌生人", email: "chen@yunfan.cn" });
  assert.equal(r.person, null);
  assert.deepEqual(r.orgs.map((o) => o.path), ["组织/云帆科技.md"]);
});

test("链接：文件名唯一写文件名，重名写路径；参会人列表", () => {
  assert.equal(idx.link(idx.person({ name: "张三" })!), "[[张三]]");
  const dup = new EntityIndex([page("人/王五.md", "人", { 邮箱: "w5@a.com" }), page("客户/王五.md", "会议")]);
  assert.equal(dup.link(dup.person({ email: "w5@a.com" })!), "[[人/王五]]");
  assert.deepEqual(linkAttendees(idx, [{ name: "张三", email: "zs@hx-machine.com" }, { name: "陈七", email: "chen@yunfan.cn" }, { name: null, email: "x@gmail.com" }]), {
    attendees: ["[[张三]]", "陈七", "x@gmail.com"],
    orgs: ["[[华东机械]]", "[[云帆科技]]"],
  });
});
