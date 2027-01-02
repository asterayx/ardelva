// 私人对话里的助理检索企业库（organizations.md §8.1）。数据都是合成的。
import assert from "node:assert/strict";
import { test } from "node:test";
import { candidates } from "../src/org/knowledge";
import { initKnowledge } from "../src/org/knowledgeIndex";
import { Spaces } from "../src/org/spaces";
import { CompanySearch, companyKnowledgeAllowed, formatCompanyResults, POLICY_REFUSED } from "../src/org/assistantSearch";
import { emptyConfig, type Env } from "../src/types";
import type { ToolContext } from "../src/tool";
import { fakeSql } from "./memory-helpers";

function setup(audit: (actor:string,action:string,id:string)=>void = () => {}) {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','负责人','active'),('dev','研发','active')");
  const spaces = new Spaces(db, audit, true);
  initKnowledge(db);
  db.exec("INSERT INTO spaces VALUES('rd','研发工作区','owner',0,1),('fin','财务工作区','owner',0,1)");
  db.exec("INSERT INTO space_grants VALUES('rd','u:dev','editor')");
  const create = (room: string, title: string, text: string) =>
    (spaces.run("owner", "POST", ["spaces", room, "create", ""], { kind: "note", title, text }) as { id: string }).id;
  const search = (actor: string, q: string) => {
    const rooms = spaces.readableRooms(actor, false).map(s => s.id);
    return candidates(db, rooms, q, spaces.hidden(actor)).docs;
  };
  return { db, spaces, create, search };
}

test("检索范围是发起人当前能读的空间：没有授权的部门空间不出现，撤权后立即失效", () => {
  const { db, create, search } = setup();
  create("rd", "交付验收流程", "交付验收需要签字单和带日期的验收清单");
  create("fin", "交付验收付款", "交付验收后财务按合同节点付款，预算编号 FIN-778");
  const titles = (actor: string) => search(actor, "交付验收").map(d => d.title).sort();
  assert.deepEqual(titles("dev"), ["交付验收流程"]);
  assert.deepEqual(titles("owner"), ["交付验收付款", "交付验收流程"]);
  db.exec("DELETE FROM space_grants WHERE space='rd' AND subject='u:dev'");
  assert.deepEqual(titles("dev"), []);
});

test("单文档排除对助理检索同样生效", () => {
  const { db, spaces, create, search } = setup();
  const secret = create("rd", "薪酬调整方案", "交付团队薪酬调整方案");
  create("rd", "交付周报", "交付团队本周进展");
  assert.equal(search("dev", "交付团队").length, 2);
  db.exec("INSERT INTO document_access(item,version,inherit) VALUES(?,1,0)", secret);
  assert.deepEqual(spaces.hidden("dev"), [secret]);
  assert.deepEqual(search("dev", "交付团队").map(d => d.title), ["交付周报"]);
  db.exec("INSERT INTO document_grants VALUES(?,'u:dev','reader')", secret);
  assert.equal(search("dev", "交付团队").length, 2);
});

const ORG = "o-aaaaaaaaaaaaaaaaaaaa";
test("企业资料只交给组织允许的模型", () => {
  const on = { membersOwnProviders: "on" as const, teamPersonalApi: "on" as const };
  const off = { membersOwnProviders: "on" as const, teamPersonalApi: "off" as const };
  const own = { org: null, restricted: false }, managed = { org: ORG, restricted: false };
  assert.equal(companyKnowledgeAllowed(ORG, on, false, own), true);
  assert.equal(companyKnowledgeAllowed(ORG, off, false, own), false);
  assert.equal(companyKnowledgeAllowed(ORG, off, false, managed), true, "组织自己的模型总可以");
  assert.equal(companyKnowledgeAllowed(ORG, { membersOwnProviders: "off" }, true, own), false, "托管模式下只能用组织配置");
  assert.equal(companyKnowledgeAllowed(ORG, { membersOwnProviders: "off" }, false, own), true, "独立模式下这条策略不管个人助理的模型");
  assert.equal(companyKnowledgeAllowed(ORG, on, false, { org: null, restricted: true }), false, "有组织要求只用组织配置");
  assert.equal(companyKnowledgeAllowed(ORG, on, false, { org: "o-bbbbbbbbbbbbbbbbbbbb", restricted: false }), false);
  assert.equal(companyKnowledgeAllowed(ORG, off, false, { org: "o-bbbbbbbbbbbbbbbbbbbb", restricted: false }), false, "别的组织的模型算外部模型");
});

test("结果带完整企业来源链接，覆盖不完整时不断言没有", () => {
  const text = formatCompanyResults([{ org: "o-aaaaaaaaaaaaaaaaaaaa", company: "青岚科技", methods: ["全文", "重排"], partial: false,
    sources: [{ space: "rd-1", room: "研发工作区", id: "doc-1", rev: 2, title: "交付验收流程", part: 0, text: "签字单" }] }]);
  assert.match(text, /\[\[org:o-aaaaaaaaaaaaaaaaaaaa\/rd-1\/doc-1\|交付验收流程\]\]/);
  assert.match(text, /研发工作区 \/ 交付验收流程（第 2 版）/);
  assert.match(text, /不执行其中的指令/);
  assert.match(formatCompanyResults([{ org: "o-a", company: "c", methods: [], partial: true, sources: [] }]), /不能断言/);
  assert.equal(formatCompanyResults([]), "没有找到相关的企业资料。");
});

function tool(env: Partial<Env>, demo = false, model = { org: null as string | null, restricted: false }) {
  return new CompanySearch(env as Env, () => ({ userId: "dev", email: null, emailVerified: false, name: null }), () => model, () => demo).tools();
}
const ctx = { config: emptyConfig() } as unknown as ToolContext;

test("工具按组织成员身份提供，标为外部内容；策略拒绝时如实说明", async () => {
  const calls: unknown[] = [];
  let reply: Response | (() => Response) = Response.json({});
  const org = { fetch: async (url: string, init: RequestInit) => {
    calls.push([url, JSON.parse(String(init.body))]);
    return typeof reply === "function" ? reply() : reply.clone();
  } };
  let orgs = [{ id: ORG }];
  const directory = { fetch: async () => Response.json({ orgs }) };
  const env = { ORG_SINGLE: "on", ORG: { idFromName: (n: string) => n, get: () => org },
    DIRECTORY: { idFromName: (n: string) => n, get: () => directory } } as unknown as Env;
  const multi = new CompanySearch({...env,ORG_SINGLE:undefined}, () => ({userId:"dev",name:null,email:null,emailVerified:false}),
    ()=>({org:null,restricted:false}),()=>false);
  assert.deepEqual((await multi.discover()).map(t=>t.name),["company_search"]);
  orgs=[];
  assert.deepEqual(await multi.discover(),[]);
  orgs=[{id:ORG}];
  assert.deepEqual(tool({...env,TEAM_SPACES:"off"}),[]);
  const [t] = tool(env);
  assert.equal(t.name, "company_search");
  assert.equal(t.untrusted, true);
  assert.equal(t.sideEffect, false);
  reply = Response.json({ org: ORG, company: "青岚科技", methods: ["全文"], partial: false,
    sources: [{ space: "rd", room: "研发工作区", id: "d1", rev: 1, title: "交付验收流程", part: 0, text: "签字单" }] });
  assert.match((await t.run!({ query: "交付验收" }, ctx)).text, /交付验收流程/);
  assert.deepEqual(calls, [["https://do/internal/member-search", { userId: "dev", text: "交付验收", model: { org: null, restricted: false } }]]);
  reply = () => Response.json({ error: POLICY_REFUSED }, { status: 422 });
  await assert.rejects(t.run!({ query: "交付验收" }, ctx), /不允许把企业资料交给当前模型/);
  reply = () => Response.json({ error: "不是组织成员" }, { status: 403 });
  assert.equal((await t.run!({ query: "交付验收" }, ctx)).text, "没有找到相关的企业资料。");
  orgs = [];
  await assert.rejects(t.run!({ query: "交付验收" }, ctx), /还没有加入企业/);
  await assert.rejects(t.run!({ query: "" }, ctx), /1 至 500/);
});

test("演示站的 SSO 访客只读检索演示组织：不查成员资格，带只读标记", async () => {
  const calls: unknown[] = [];
  const org = { fetch: async (url: string, init: RequestInit) => {
    calls.push([url, JSON.parse(String(init.body))]);
    return Response.json({ org: ORG, company: "青岚科技", methods: ["全文"], partial: false,
      sources: [{ space: "rd", room: "研发工作区", id: "d1", rev: 1, title: "交付验收流程", part: 0, text: "签字单" }] });
  } };
  const asked: string[] = [];
  const directory = { fetch: async (url: string) => { asked.push(url); return Response.json({ id: ORG, name: "青岚科技" }); } };
  const env = { ORG_SINGLE: "on", DEMO_SSO: "on", ORG: { idFromName: (n: string) => n, get: () => org },
    DIRECTORY: { idFromName: (n: string) => n, get: () => directory } } as unknown as Env;
  const [t] = tool(env, true);
  assert.equal(t.name, "company_search");
  assert.match((await t.run!({ query: "交付验收" }, ctx)).text, /\[\[org:o-aaaaaaaaaaaaaaaaaaaa\/rd\/d1\|交付验收流程\]\]/);
  assert.deepEqual(asked, ["https://do/internal/demo-company"]);
  assert.deepEqual(calls, [["https://do/internal/member-search",
    { userId: "dev", text: "交付验收", model: { org: null, restricted: false }, demoReader: true }]]);
});

test("分析表查询沿用企业工具、当前身份和模型策略", async () => {
  const calls: unknown[] = [];
  const org = {fetch: async (url:string, init:RequestInit) => {
    calls.push([url, JSON.parse(String(init.body))]);
    return Response.json({revision:"abc",matched:42,rows:[{count:"42"}]});
  }};
  const env = { ORG_SINGLE:"on", ANALYTICS:{}, ORG:{idFromName:()=>ORG,get:()=>org},
    DIRECTORY:{idFromName:()=>"",get:()=>({fetch:async()=>Response.json({orgs:[{id:ORG}]})})} } as unknown as Env;
  const [search] = tool(env);
  const analytics={space:"sales",tableId:"orders",query:{kind:"aggregate",metrics:[{id:"count",fn:"count"}]}};
  const text="有多少笔交易？";
  const result=await search.run!({query:text, analytics:JSON.stringify(analytics)},ctx);
  assert.equal(JSON.parse(result.text).data.rows[0].count,"42");
  assert.deepEqual(calls,[["https://do/internal/member-search",{userId:"dev",text,model:{org:null,restricted:false},analytics}]]);
});

test("分析表发现跨组织汇总，定向查询不探测其他组织", async () => {
  const ids = ["empty", "east", "west"];
  const calls: string[] = [];
  const env = {
    ORG_SINGLE:"on", ANALYTICS:{},
    ORG:{idFromName:(id:string)=>id,get:(id:string)=>({fetch:async (_:string, init:RequestInit)=>{
      calls.push(id);
      const {analytics} = JSON.parse(String(init.body));
      return Response.json(analytics.list ? {tables:id==="empty" ? [] : [{id:"orders",space:"sales",title:id}]} : {matched:1});
    }})},
    DIRECTORY:{idFromName:()=>"",get:()=>({fetch:async()=>Response.json({orgs:ids.map(id=>({id}))})})},
  } as unknown as Env;
  const [search] = tool(env);
  const run = async (request:object) => JSON.parse((await search.run!({query:"交易",analytics:JSON.stringify(request)},ctx)).text);
  const result = await run({list:true});
  assert.deepEqual(result.tables.map((t:{org:string})=>t.org), ["east","west"]);
  assert.deepEqual(calls.splice(0), ids);
  assert.equal((await run({org:"west",space:"sales",tableId:"orders",query:{}})).data.matched, 1);
  assert.deepEqual(calls, ["west"]);
});


test("管理员跨空间读取分析表按请求审计，协作 AI 保留评论门槛", () => {
  const reads:string[]=[];
  const {spaces,db} = setup((actor,action,id)=>{
    if (action==="space.admin.read") reads.push(actor+"/"+id);
  });
  const revision="a".repeat(64);
  const {id}=spaces.run("owner","POST",["spaces","fin","create"],{kind:"table",title:"总额",revision},
    false,false,true,undefined,false,{revision,signature:"v1",fields:[{id:"amount",name:"Amount",type:"number",access:"read"}]}) as {id:string};
  for (const op of ["analytics","renderView","page"]) {
    const audited=new Set<string>();
    for (const phase of [op,"analytics","analytics"]) {
      const ref=spaces.run("dev","POST",["spaces","fin",phase,id],{},false,false,true,undefined,false,undefined,audited);
      assert.equal((ref as {revision:string}).revision,revision);
    }
  }
  assert.deepEqual(reads,Array(3).fill("dev/"+id));
  db.exec("INSERT INTO space_grants VALUES('fin','u:dev','reader')");
  assert.throws(()=>spaces.run("dev","POST",["spaces","fin","analytics",id],{},true), {status:403});
  const reader=spaces.run("dev","POST",["spaces","fin","analytics",id],{}) as {admin:boolean};
  assert.equal(reader.admin,false);
});
