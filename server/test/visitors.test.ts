import {test} from "node:test";
import assert from "node:assert/strict";
import {visitor} from "../src/org/visitors";
import {portfolio,teams} from "../src/org/showcase";
import {fakeSql} from "./memory-helpers";

test("访客只接受固定问题、部门与单独的限时会话，不取得登录身份",async()=>{
 const db=fakeSql();
 const start=await visitor(db,{ip:"test",role:2,action:"start"});
 const {token}=await start.json<{token:string}>();
 const ask={ip:"test",action:"ask",team:1,question:0,token};
 assert.equal((await visitor(db,{...ask,token:"unknown"})).status,403);
 assert.equal((await visitor(db,{...ask,team:0})).status,403);
 assert.equal((await visitor(db,{...ask,question:"user prompt"})).status,400);
 db.exec("UPDATE visits SET uses=5 WHERE role=2");
 assert.equal((await visitor(db,ask)).status,429);
 db.exec("UPDATE visits SET expires=0 WHERE role=2");
 assert.equal((await visitor(db,ask)).status,403);
 assert.equal((await visitor(db,{action:"start",role:99})).status,400);
});
test("演示统计来自模拟项目和部门记录",()=>{
 const data=teams.flatMap((_,i)=>portfolio(i));
 assert.equal(data.length,72);
 assert.equal(data.flatMap(d=>d.docs).length,168);
 assert.equal(data.filter(d=>d.meeting).length,36);
 assert.equal(data.flatMap(d=>d.tasks).length,144);
});
