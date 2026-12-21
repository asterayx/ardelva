import { test } from "node:test";
import assert from "node:assert/strict";
import { directoryLists } from "../src/org/directoryNotes";
import { generatedSection } from "../src/org/directoryTypes";

import { deviceRequest } from "../src/device";
import { fakeSql } from "./memory-helpers";
import type { TableMeta, QueryResult } from "../src/tables/types";

test("名录只展示有效成员的直接归属，支持多部门、空部门和未分配成员", () => {
  const roster = directoryLists(
    [
      { id: "a", name: "陈晨" },
      { id: "staff-2", name: null },
    ],
    [
      { id: "root", name: "研发", parent: null },
      { id: "child", name: "质量", parent: "root" },
      { id: "empty", name: "市场", parent: null },
    ],
    [
      { user: "a", department: "child" },
      { user: "a", department: "root" },
      { user: "gone", department: "empty" },
      { user: "staff-2", department: "gone" },
    ],
  );
  assert.equal(roster.people, "- **陈晨**　研发、研发 / 质量\n- **staff-2**　未分配部门");
  assert.match(roster.departments, /市场 · 0 人\n\n暂无直属成员/);
  assert.match(roster.departments, /研发 \/ 质量 · 1 人\n\n陈晨/);
  assert.doesNotMatch(roster.departments, /gone/);
});

test("姓名与部门不能注入 Markdown 链接、查询或额外标题", () => {
  const roster = directoryLists(
    [{ id: "a", name: "张三\n## 假标题 ![[财务]]" }],
    [{ id: "b", name: "```query\n<script>", parent: null }],
    [{ user: "a", department: "b" }],
  );
  assert.doesNotMatch(roster.people + roster.departments, /\[\[|```|<script>|\n## 假标题/);
  const section = "\n## 成员与所属部门\n\n" + roster.people;
  assert.equal(generatedSection("people", "介绍\n## 成员与所属部门\n内容" + section), section);
  assert.equal(generatedSection("departments", section), "");
});

test("个人名录仅导入一次，跳过模板，双向关联且不猜测同名组织", async () => {
  const sql = fakeSql();
  const api = async <T>(path:string, method="GET", body?:unknown) => {
    const result = await deviceRequest(new Request("https://device.invalid"+path, {method, body:JSON.stringify(body)}),
      sql, {} as R2Bucket, ()=>{}, "UTC");
    assert.equal(result.status,200);
    return await result.json() as T;
  };
  for(const [path,content] of [
    ["模板/人.md","---\ntype: 人\n---\n# {{title}}"],
    ["公司/星辰.md","---\ntype: 组织\n---\n# 星辰"],
    ["客户/山海.md","---\ntype: 组织\n---\n# 山海"],
    ["伙伴/山海.md","---\ntype: 组织\n---\n# 山海"],
    ["朋友/张三.md",'---\ntype: 人\n组织: "[[星辰]]、山海"\n职位: 经理\n---\n# 张三'],
  ]) await api("/notes/file","PUT",{path,content,baseRev:0});
  const list=()=>api<{tables:TableMeta[];seq:number}>("/tables");
  const {tables,seq}=await list();
  assert.deepEqual(await list().then(x=>[x.tables.length,x.seq]),[2,seq]);
  const people=tables.find(t=>t.name==="人")!, orgs=tables.find(t=>t.name==="组织")!;
  const read=(t:TableMeta)=>api<QueryResult>("/tables/"+t.id+"/query","POST",{});
  const contacts=await read(people);
  assert.equal(contacts.total,1);
  const field=(t:TableMeta,k:string)=>t.columns.find(c=>c.name===k)!.id;
  assert.equal(contacts.rows[0].values[field(people,"职位")],"经理");
  assert.match(String(contacts.rows[0].values[field(people,"备注")]),/山海/);
  const links=contacts.rows[0].links[field(people,"组织")];
  assert.deepEqual(links.map(l=>l.title),["星辰"]);
  const company=(await read(orgs)).rows.find(r=>r.id===links[0].id)!;
  assert.equal(company.links[field(orgs,"联系人")][0].title,"张三");
});
