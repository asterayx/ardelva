import { isLoopbackService, localAI, serverEndpoint } from "../src/localModels";
import { localCatalog } from "../src/org/localCatalog";
import { communityDefaults, initialModes, updateModes } from "../src/org/community";
import { teamServices } from "../src/org/teamServices";
import { defaultProvider } from "../src/defaults";
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { checkIdentity, OrgIdentity } from "../src/org/identity";
import { seedKnowledge } from "../src/org/knowledgeOrg";
import { Spaces } from "../src/org/spaces";
import { fakeSql } from "./memory-helpers";
import { Membership } from "../src/org/membership";
import { Forum } from "../src/org/forum";
import type { ForumDetail, ForumPage, ForumSettings, ForumQueue, ForumNotifications } from "../src/org/forumTypes";
import { communityRoles, emptyOrgConfig, KNOWLEDGE_ID, type OrgOverlay } from "../src/org/model";
import { emptyConfig, type Env } from "../src/types";

function fixture() {
  const user = { userId: "member", email: null, name: null, emailVerified: false };
  const summary = { id: "org", role: "member", name: "Team" } as const;
  const entry = { ...summary, configRev: 7, ownProviders: false, secretKeys: ["provider.A"],
    config: { ...emptyOrgConfig(), providers: [{ id: "A" }] } };
  let overlay: OrgOverlay | null = null;
  let writes = 0;
  const source = {
    read: async (): Promise<unknown> => ({ entry }),
    key: async (request: unknown) => {
      assert.deepEqual(request, { userId: "member", key: "provider.A", rev: 7, managedPersonal: true });
      return Response.json({ value: "secret" });
    },
  };
  const stub = {
    idFromName: (id: string) => id,
    get: () => ({
      async fetch(url: string, options: { body: string }) {
        switch (new URL(url).pathname) {
          case "/internal/me": return Response.json({ orgs: [summary], invites: [], canCreate: false });
          case "/internal/overlay":
            assert.deepEqual(JSON.parse(options.body), {userId:"member", managedPersonal:true});
            return Response.json(await source.read());
          case "/internal/secrets": return source.key(JSON.parse(options.body));
          default: throw new Error("Unexpected request");
        }
      },
    }),
  };
  const membership = new Membership({ ORG: stub, DIRECTORY: stub, ORG_SERVICE_MODE: "managed" } as unknown as Env,
    { overlay: () => overlay, setOverlay: o => { overlay = o; }, personalConfig: emptyConfig },
    () => user.userId, () => user, () => { writes++; });
  return { membership, source, entry, overlay: () => overlay, writes: () => writes };
}

test("刷新期间收到政策变化必须重读，只提交最后一次结果", async () => {
  const f = fixture();
  let reads = 0;
  f.source.read = async () => {
    if (++reads === 1) {
      void f.membership.refresh("org");
      return { entry: { ...f.entry, ownProviders: true } };
    }
    return { entry: f.entry };
  };
  await Promise.all([f.membership.ensure(), f.membership.ensure()]);
  assert.equal(reads, 2);
  assert.equal(f.writes(), 1);
  assert.equal(f.overlay()?.orgs[0].ownProviders, false);
});

test("组织返回缺字段时保留原策略并返回 503，显式退组后才清除", async t => {
  t.mock.method(console, "error", () => {});
  const f = fixture();
  await f.membership.ensure();
  f.source.read = async () => ({});
  await assert.rejects(f.membership.refresh("org"), { status: 503 });
  assert.equal(f.overlay()?.orgs[0].ownProviders, false);
  f.source.read = async () => ({ entry: null });
  await f.membership.ensure();
  assert.equal(f.overlay(), null);
});

test("组织密钥按需读取，通知尚未送达也不会复用旧密钥", async () => {
  const f = fixture();
  await f.membership.ensure();
  assert.equal(await f.membership.secret("provider.personal"), null);
  assert.equal(await f.membership.secret("provider.A"), "secret");
  f.source.key = async () => Response.json({ error: "removed" }, { status: 403 });
  await assert.rejects(f.membership.secret("provider.A"), { status: 403 });
  f.source.read = async () => ({ entry: null });
  await f.membership.ensure();
  assert.equal(f.overlay(), null);
});

test("读取密钥期间组织配置已变化，丢弃在途响应", async () => {
  const f = fixture();
  await f.membership.ensure();
  f.source.key = async () => {
    f.source.read = async () => ({ entry: { ...f.entry, configRev: 8 } });
    await f.membership.refresh("org");
    return Response.json({ value: "obsolete" });
  };
  await assert.rejects(f.membership.secret("provider.A"), { status: 409 });
});


test("Workspace requires a signed matching hd and verified email regardless of email suffix", () => {
  const provider = {kind:"google" as const, domain:"example.com", issuer:"https://accounts.google.com",clientId:"id"};
  const claims = {sub:"person", nonce:"n", email:"user@example.com",email_verified:true,hd:"EXAMPLE.COM"};
  assert.equal(checkIdentity(provider,{...claims,aud:["id","other"],azp:"id"},"n"),"user@example.com");
  assert.equal(checkIdentity(provider,claims,"n"),"user@example.com");
  for (const patch of [{hd:undefined},{hd:"elsewhere.org"},{hd:"fake.example.com"},{nonce:"wrong"},{email_verified:false},{azp:"other"},{aud:["id","other"]}])
    assert.throws(()=>checkIdentity(provider,{...claims,...patch},"n"));
});

test("curated entries are added once and a local withdrawal survives a cold start", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','Admin','active')");
  const start = () => seedKnowledge(db,new Spaces(db,()=>{}),"owner");
  start();
  const entries = () => db.exec("SELECT space,id,title,deleted FROM space_items ORDER BY id").toArray();
  const initial = entries();
  assert.ok(initial.length>0);
  start();
  assert.deepEqual(entries(),initial);
  db.exec("UPDATE space_items SET deleted=1 WHERE id=?",initial[0].id);
  const withdrawn=entries();
  start();
  assert.deepEqual(entries(),withdrawn);
  assert.equal(db.exec("SELECT id FROM spaces").toArray().length,1);
});

test("read-only knowledge caps a former curator without granting access to other rooms", () => {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,name TEXT,status TEXT);
    CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE groups(id TEXT PRIMARY KEY);
    CREATE TABLE group_members(user_id TEXT,group_id TEXT);`);
  db.exec("INSERT INTO members VALUES('owner','Admin','active')");
  const spaces = new Spaces(db,()=>{});
  seedKnowledge(db,spaces,"owner");
  db.exec("INSERT INTO spaces VALUES('private','Other','someone',0,1)");
  const list = spaces.run("owner","GET",["spaces"],{},false,false,true,undefined,false,undefined,undefined,true) as {spaces:{id:string;role:string}[]};
  assert.deepEqual(list.spaces.map(s=>s.role),["reader"]);
  const {id} = list.spaces[0];
  const room = spaces.run("owner","GET",["spaces",id],{},false,false,true,undefined,false,undefined,undefined,true) as {role:string;manager:boolean};
  assert.equal(room.role,"reader");
  assert.equal(room.manager,false);
  assert.throws(()=>spaces.run("owner","POST",["spaces",id,"create"],{title:"no",kind:"note"},false,false,true,undefined,false,undefined,undefined,true));
});

test("Google authorization binds a signed Workspace token to one unexpired invitation", async t => {
  const db = fakeSql();
  db.exec("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT)");
  const identity = new OrgIdentity(db,{ MASTER_KEY:"testing" } as Env,"example");
  const input = {kind:"google" as const, domain:"example.org",clientId:"workspace-client",secret:"test-only-secret",revision:""};
  await assert.rejects(identity.save(input,write=>{
    db.exec("BEGIN");
    try { write(); throw new Error("audit failed"); }
    finally { db.exec("ROLLBACK"); }
  }), /audit failed/);
  assert.deepEqual(identity.settings().providers,[]);
  const settings = await identity.save(input,write=>write());
  assert.ok(!JSON.stringify(settings).includes(input.secret));
  assert.ok(!JSON.stringify(db.exec("SELECT * FROM kv").toArray()).includes(input.secret));
  const {privateKey,publicKey}=generateKeyPairSync("rsa",{modulusLength:2048});
  const jwk = {...publicKey.export({format:"jwk"}),kid:"test-only",alg:"RS256",use:"sig"};
  let nonce = "";
  const encode = (x:unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
  let domain = "other.org";
  let audience: {aud:string | string[]; azp?:string} = {aud:input.clientId};
  t.mock.method(globalThis,"fetch",async (url:string, options:RequestInit)=>{
    if (url==="https://www.googleapis.com/oauth2/v3/certs") return Response.json({keys:[jwk]});
    assert.equal(url,"https://oauth2.googleapis.com/token");
    const form = new URLSearchParams(String(options.body));
    assert.equal(form.get("client_secret"),input.secret);
    assert.equal(form.get("redirect_uri"),"https://app.example.org/auth/org/google/callback");
    assert.ok(form.get("code_verifier"));
    const payload = encode({alg:"RS256",kid:jwk.kid})+"."+encode({
      iss:"https://accounts.google.com",...audience,hd:domain,sub:"google-42",
      email:"test@example.org",email_verified:true,exp:Math.floor(Date.now()/1000)+600,nonce,
    });
    return Response.json({id_token:payload+"."+sign("sha256",Buffer.from(payload),privateKey).toString("base64url")});
  });
  async function start() {
    const flow = await identity.start("user","invite:one","https://app.example.org","google");
    assert.ok(flow.url && flow.state);
    nonce = new URL(flow.url).searchParams.get("nonce")!;
    return {state:flow.state,authorizationCode:"test-code"};
  }
  const expired=await start();
  db.exec("UPDATE org_auth_flows SET expires=0");
  await assert.rejects(identity.verify("user","invite:one",expired));
  await assert.rejects(identity.verify("user","invite:one",await start()),/Workspace/);
  domain="example.org";
  audience = {aud:[input.clientId, "second"]};
  await assert.rejects(identity.verify("user","invite:one",await start()));
  audience.azp = "second";
  await assert.rejects(identity.verify("user","invite:one",await start()));
  audience.azp = input.clientId;
  const active=await start();
  await assert.rejects(identity.verify("other","invite:one",active));
  const proof = await identity.verify("user","invite:one",active);
  identity.bind("user",proof,"test@example.org");
  await assert.rejects(identity.verify("user","invite:one",active));
  assert.equal(db.exec("SELECT subject FROM org_identities").one().subject,"google-42");
});

test("Community scopes all six deployment services, credentials and disabled routes", () => {
  const baseURL="https://internal.example/v1";
  const defaults={
    chat:{baseURL,model:"shared-chat"}, speech:{baseURL,model:"shared-speech"},
    embedding:{baseURL,model:"shared-vector",dimensions:1024},rerank:{baseURL,model:"shared-rank"},
    search:{kind:"exa"}, extract:{kind:"localExtract"}, tts:{kind:"appleTTS"}
  };
  const env={SERVER_DEFAULTS:JSON.stringify(defaults),ORG_INTERNAL_AI_URLS:baseURL,
    SERVER_CHAT_API_KEY:"only-chat",SERVER_SEARCH_API_KEY:"only-search",SERVER_EMBEDDING_API_KEY:"only-vector"} as Env;
  const plan=communityDefaults(env);
  const raw=emptyOrgConfig(),modes=initialModes(raw);
  const active=plan.resolve(raw,modes);
  assert.equal(active.providers.length,1);
  assert.equal(active.services.length,5);
  assert(!JSON.stringify([plan.stamp,active]).includes("only-"));
  const routes=teamServices({config:active});
  assert.equal(routes.llm?.item.model,"shared-chat");
  assert.equal(plan.credential("provider."+routes.llm!.item.id,modes),"only-chat");
  assert.equal(plan.credential("service."+routes.service("embedding")!.item.id,modes),"only-vector");
  assert.equal(plan.credential("service."+routes.service("search")!.item.id,modes),"only-search");
  assert.equal(routes.service("tts"),undefined);
  assert.equal(plan.credential("provider."+routes.llm!.item.id,{...modes,chat:"off"}),undefined);
  assert.equal(plan.credential("provider."+routes.llm!.item.id,{...modes,chat:"custom"}),undefined);
  for (const role of communityRoles) {
    const off=teamServices({config:plan.resolve(raw,{...modes,[role]:"off"})});
    assert.equal(role==="chat"?off.llm:off.service(role),undefined);
    assert.equal(off.llm===undefined,role==="chat");
    assert.equal(off.extract===undefined,role==="extract");
    assert.equal(off.speech===undefined,role==="speech");
    assert.equal(off.rerank===undefined,role==="rerank");
  }
  assert.deepEqual(raw,emptyOrgConfig());
  const rotated=communityDefaults({...env,SERVER_CHAT_API_KEY:"rotated"},plan.stamp);
  assert.equal(rotated.stamp,plan.stamp);
  assert.equal(rotated.credential("provider."+routes.llm!.item.id,modes),"rotated");
  const moved=communityDefaults({...env,SERVER_DEFAULTS:JSON.stringify({...defaults,chat:{...defaults.chat,model:"replacement"}})},plan.stamp);
  assert.equal(moved.credential("provider."+routes.llm!.item.id,modes),undefined);
  assert.equal(moved.resolve(raw,modes).activeServiceIDs.embedding,active.activeServiceIDs.embedding);
  const blocked=communityDefaults({...env,ORG_INTERNAL_AI_URLS:""});
  assert.deepEqual(blocked.blocked.sort(),["chat","embedding","rerank","speech"]);
  assert.equal(blocked.resolve(raw,modes).providers.length,0);
  assert.equal(blocked.credential("provider."+routes.llm!.item.id,modes),undefined);
});

test("Community retains old custom destinations, without falling through from custom/off to free search", () => {
  const stored=emptyOrgConfig();
  stored.providers=[defaultProvider("https://custom.example/v1","custom")];
  const modes=initialModes(stored);
  assert.equal(modes.chat,"custom");
  const plan=communityDefaults({SERVER_DEFAULTS:'{"search":{"kind":"free"}}'} as Env);
  assert.equal(plan.resolve(stored,modes).mcpServers.length,2);
  assert.equal(plan.resolve(stored,modes).providers[0].model,"custom");
  assert.equal(plan.resolve(stored,{...modes,chat:"server"}).providers.length,0);
  assert.equal(plan.resolve(stored,{...modes,chat:"off"}).providers.length,0);
  for (const search of ["custom","off"] as const)
    assert.deepEqual(plan.resolve(stored,{...modes,search}).mcpServers,[]);
  for(const invalid of [{chat:"personal"},{speech:false},{other:"off"},[],null])
    assert.equal(updateModes(modes,invalid),undefined);
  assert.deepEqual(updateModes(modes,{search:"off"}),{...modes,search:"off"});
});

function forumFixture(org = KNOWLEDGE_ID) {
  const db = fakeSql();
  db.exec(`CREATE TABLE members(user_id TEXT PRIMARY KEY,role TEXT,status TEXT,member_epoch INTEGER);
    CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO members VALUES('owner-private','owner','active',1),('admin-private','admin','active',1),
      ('alice@example.org','member','active',1),('bob-private','member','active',1),('sample','member','sample',1);`);
  const audit: string[] = [];
  const as = (actor: string, readOnly = false) => <T = {id:string}>(method: string, path: string, body: unknown = {}) => {
    const [route, qs] = path.split("?");
    db.exec("BEGIN");
    try {
      const out = new Forum(db, org, actor, readOnly, action => audit.push(action))
        .run(method,route.split("/"),new URLSearchParams(qs),body);
      db.exec("COMMIT");
      return out as T;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  return {db,audit,as,owner:as("owner-private"),admin:as("admin-private"),alice:as("alice@example.org"),bob:as("bob-private")};
}
const forumTopic = {board:"qa",title:"测试指南",body:"What is SQLite?",requestId:"first-request"};

test("forum is opt-in except for the reserved Community, and membership, demo and admin gates apply to every request", () => {
  const {db,admin,owner,alice,as,audit} = forumFixture("ordinary");
  assert.deepEqual(alice<ForumSettings>("GET","settings"), {enabled:false,admin:false,readOnly:false,boards:[]});
  assert.equal(db.exec("SELECT name FROM sqlite_master WHERE name LIKE 'forum_%'").toArray().length,0);
  assert.throws(()=>alice("GET","topics"), {status:404});
  assert.throws(()=>alice("PUT","settings",{enabled:true,admin:true}), {status:403});
  assert.throws(()=>admin("PUT","settings",{enabled:"false"}), {status:400});
  assert.throws(()=>as("owner-private",true)("PUT","settings",{enabled:true}), {status:403});
  assert.deepEqual(admin<ForumSettings>("PUT","settings",{enabled:true}).boards.map(b=>b.id),["general","tech","sharing"]);
  assert.throws(()=>as("sample")("GET","settings"),{status:404});
  assert.throws(()=>as("stranger")("GET","topics"),{status:404});
  assert.throws(()=>alice("POST","boards",{name:"new"}), {status:403});
  const board = owner<ForumSettings>("POST","boards",{name:"New"}).boards.at(-1)!;
  assert.throws(()=>owner("POST","boards",{name:" new "}), {status:409});
  assert.throws(()=>alice("POST","topics",forumTopic), {status:404});
  const {id} = alice("POST","topics",{...forumTopic,board:board.id});
  assert.equal(as("owner-private",true)<ForumSettings>("GET","settings").admin,false);
  assert.throws(()=>as("owner-private",true)("POST","topics/"+id+"/replies",{body:"no",requestId:"readonly"}), {status:403});
  owner("PUT","settings",{enabled:false});
  assert.throws(()=>owner("GET","topics/"+id), {status:404});
  assert.throws(()=>alice("POST","topics/"+id+"/replies",{}), {status:404});
  admin("PUT","settings",{enabled:true});
  assert.equal(alice<ForumDetail>("GET","topics/"+id).topic.title,forumTopic.title);
  assert.deepEqual(audit,["forum.enable","forum.board.create","forum.enable","forum.enable"]);
  const community = forumFixture();
  assert.deepEqual(community.alice<ForumSettings>("GET","settings").boards.map(b=>b.id),["qa","corrections","feedback"]);
  assert.throws(()=>community.alice("GET","topics/"+id), {status:404});
  community.owner("PUT","settings",{enabled:false});
  assert.equal(community.alice<ForumSettings>("GET","settings").enabled,false);
});

test("forum uses per-tenure public names and validates reply links, duplicate requests, edits, acceptance and search", () => {
  const {db,admin,alice,bob} = forumFixture();
  const {id} = alice("POST","topics",{...forumTopic,author:"bob-private"});
  assert.deepEqual(alice("POST","topics",forumTopic),{id});
  assert.throws(()=>alice("POST","topics",{...forumTopic,body:"different"}),{status:409});
  const topic = "topics/"+id;
  const other = "topics/"+alice("POST","topics",{...forumTopic,title:"other",board:"feedback",body:"question",requestId:"other-request"}).id;
  const payload = {body:"完整答复 50%_ABC",requestId:"a-unique-request"};
  const reply = bob("POST",topic+"/replies",payload);
  assert.deepEqual(bob("POST",topic+"/replies",payload),reply);
  assert.throws(()=>bob("POST",other+"/replies",payload),{status:409});
  const quote = {body:"thank you",quote:reply.id,requestId:"response"};
  assert.throws(()=>alice("POST",other+"/replies",quote),{status:404});
  alice("POST",topic+"/replies",quote);
  const first = alice<ForumDetail>("GET",topic);
  assert.equal(first.topic.mine,true);
  assert.equal(first.topic.replies,2);
  assert.equal(first.replies[0].mine,false);
  assert.equal(first.replies[1].mine,true);
  assert.equal(first.replies[1].quotePreview,payload.body);
  assert.equal(first.replies[1].author,first.topic.author);
  assert.notEqual(first.replies[0].author,first.topic.author);
  assert.doesNotMatch(JSON.stringify(first),/alice|example|bob-private|request|member_epoch/);
  assert.throws(()=>bob("PUT",topic+"/accept",{reply:reply.id,topicVersion:1,replyVersion:1}),{status:403});
  assert.throws(()=>alice("PUT",other+"/accept",{reply:reply.id}),{status:404});
  alice("PUT",topic+"/accept",{reply:reply.id,topicVersion:1,replyVersion:1});
  const list = (query:string) => alice<ForumPage>("GET","topics?"+query).topics.map(t=>t.id);
  assert.deepEqual(list("filter=solved"),[id]);
  assert.deepEqual(list("filter=open"),[other.slice(7)]);
  assert.deepEqual(list("q=整答"),[id]);
  assert.deepEqual(list("q=sqlitE"),[id]);
  assert.deepEqual(list("q=測"),[]);
  assert.deepEqual(list("q=%25_"),[id]);
  assert.deepEqual(list("board=feedback&q=指南"),[]);
  assert.deepEqual(bob<ForumPage>("GET","topics?filter=mine").topics,[]);
  const edit = topic+"/replies/"+reply.id;
  const change = {version:1,body:"new response"};
  assert.throws(()=>admin("PUT",edit,change),{status:403});
  assert.throws(()=>bob("PUT",other+"/replies/"+reply.id,change),{status:404});
  bob("PUT",edit,change);
  assert.throws(()=>bob("PUT",edit,change),{status:409});
  for (const data of [{reply:reply.id},{reply:reply.id,topicVersion:1},{reply:reply.id,topicVersion:1,replyVersion:1}])
    assert.throws(()=>alice("PUT",topic+"/accept",data),{status:409});
  const changed = alice<ForumDetail>("GET",topic);
  assert.equal(changed.topic.accepted,null);
  assert.equal(changed.replies[0].version,2);
  assert.equal(changed.replies[1].quotePreview,change.body);
  assert.deepEqual(list("q=整答"),[]);
  assert.deepEqual(list("q=response"),[id]);
  assert.throws(()=>bob("PUT",topic,{...change,title:"spoof"}),{status:403});
  alice("PUT",topic,{...change,title:"Another title"});
  assert.throws(()=>alice("PUT",topic+"/accept",{reply:reply.id,topicVersion:1,replyVersion:2}),{status:409});
  alice("PUT",topic+"/accept",{reply:reply.id,topicVersion:2,replyVersion:2});
  assert.throws(()=>alice("PUT",topic+"/accept",{reply:null,topicVersion:1}),{status:409});
  alice("PUT",topic+"/accept",{reply:null,topicVersion:2});
  assert.deepEqual(list("q=测试"),[]);
  assert.deepEqual(list("q=another"),[id]);
  db.exec("UPDATE members SET status='left' WHERE user_id='alice@example.org'");
  assert.throws(()=>alice("GET",topic),{status:404});
  assert.equal(bob<ForumDetail>("GET",topic).topic.author,"");
  db.exec("UPDATE members SET status='active',member_epoch=2 WHERE user_id='alice@example.org'");
  assert.equal(alice<ForumDetail>("GET",topic).topic.mine,false);
  assert.throws(()=>alice("PUT",topic+"/accept",{reply:reply.id,topicVersion:1,replyVersion:1}),{status:403});
  assert.throws(()=>alice("PUT",topic,{...change,version:2,title:"new tenure"}),{status:403});
  const rejoin = alice("POST","topics",forumTopic);
  assert.notEqual(alice<ForumDetail>("GET","topics/"+rejoin.id).topic.author,first.topic.author);
});

test("forum bounds writes and uses stable activity and reply cursors, including same-time posts", t => {
  t.mock.timers.enable({apis:["Date"],now:1700000000000});
  const {alice} = forumFixture();
  assert.throws(()=>alice("POST","topics",{...forumTopic,title:"x".repeat(121)}),{status:400});
  assert.throws(()=>alice("POST","topics",{...forumTopic,body:" "}),{status:400});
  assert.throws(()=>alice("POST","topics",{...forumTopic,requestId:1}),{status:400});
  assert.throws(()=>alice("GET","topics?cursor=bad"),{status:400});
  const ids = [];
  for (let i=0;i<32;i++) {
    const create = () => alice("POST","topics",{...forumTopic,requestId:"request-"+i});
    if (i && i%12===0) {
      assert.throws(create,{status:429});
      t.mock.timers.tick(60_000);
    }
    ids.push(create().id);
  }
  const first = alice<ForumPage>("GET","topics");
  assert.equal(first.topics.length,30);
  const last = alice<ForumPage>("GET","topics?cursor="+first.next);
  assert.equal(last.next,null);
  assert.deepEqual(new Set([...first.topics,...last.topics].map(t=>t.id)),new Set(ids));
  const topic = "topics/"+ids[0];
  assert.throws(()=>alice("GET",topic+"?cursor=-1"),{status:400});
  for (let i=0;i<31;i++) {
    if (i%12===0) t.mock.timers.tick(60_000);
    alice("POST",topic+"/replies",{requestId:"reply-id-"+i,body:String(i)});
  }
  const start = alice<ForumDetail>("GET",topic);
  assert.equal(start.replies.length,30);
  const end = alice<ForumDetail>("GET",topic+"?cursor="+start.next);
  assert.equal(end.next,null);
  assert.deepEqual(end.replies.map(r=>r.body),["30"]);
  assert.equal(alice<ForumPage>("GET","topics").topics[0].id,ids[0]);
});

test("local catalog contains configured model names only at approved local destinations",()=>{
  const baseURL="http://127.0.0.2:8000/v1";
  const env={SELFHOSTED:"1",DEFAULT_LLM_BASE_URL:baseURL,LOCAL_CHAT_MODELS:'[{"name":"Local Chat","id":"m1"}]',
    SERVER_EMBEDDING_API_KEY:"do-not-share",SERVER_DEFAULTS:JSON.stringify({
      embedding:{model:"local-vector",dimensions:1024,baseURL},
      speech:{model:"asr",baseURL:"http://localhost:8001/v1"},rerank:{model:"rank",baseURL:"http://[::1]:8002/v1"},
      tts:{model:"remote",baseURL:"https://127.example.org/v1"}
    })} as Env;
  const catalog=localCatalog(env)!;
  assert.deepEqual(catalog.chat,[{name:"Local Chat",model:"m1",baseURL}]);
  assert.deepEqual(catalog.services.map(s=>s.model).sort(),["asr","local-vector","rank"]);
  assert.equal(catalog.services.find(s=>s.model==="local-vector")?.dimensions,1024);
  assert.ok(catalog.services.every(s=>isLoopbackService(s.baseURL)));
  assert.equal(isLoopbackService("https://127.example.org/v1"),false);
  const differentPort = "http://127.0.0.2:8001/v1";
  assert.equal(isLoopbackService(differentPort),true);
  assert.equal(serverEndpoint(localAI(env),differentPort),false);
  assert.deepEqual(localCatalog({...env,ORG_INTERNAL_AI_URLS:baseURL})?.services.map(s=>s.model),["local-vector"]);
  assert.doesNotMatch(JSON.stringify(catalog),/do-not-share|remote|headers|keys/i);
  assert.deepEqual(localCatalog({...env,ORG_INTERNAL_AI_URLS:""}),{chat:[],services:[]});
  assert.equal(localCatalog({...env,SELFHOSTED:"0"}),undefined);
});

test("forum board moderation is scoped, revocable and tenure-bound; mutes survive rejoining until expiry or release", t => {
  t.mock.timers.enable({apis:["Date"],now:1700000000000});
  const {alice,bob,admin,owner,as,db,audit} = forumFixture();
  const own = alice("POST","topics",forumTopic).id;
  const topic = bob("POST","topics",forumTopic).id, path = "topics/"+topic;
  const other = bob("POST","topics",{...forumTopic,board:"feedback",requestId:"feedback"}).id;
  const moderator = {board:"qa",author:admin<ForumDetail>("GET","topics/"+own).topic.author,enabled:true};
  const mute = {board:"qa",author:admin<ForumDetail>("GET",path).topic.author,minutes:1,reason:"spam"};
  const queue = "moderation?board=qa";
  const board = () => alice<ForumSettings>("GET","settings").boards[0];
  assert.equal(board().moderate,false);
  assert.throws(()=>alice("PUT","moderators",moderator),{status:403});
  assert.throws(()=>owner("PUT","moderators",{...moderator,author:"unknown"}),{status:404});
  admin("PUT","moderators",moderator);
  admin("PUT","moderators",moderator);
  assert.deepEqual(audit,["forum.moderator.add"]);
  assert.equal(board().moderate,true);
  const silence = {...mute,author:moderator.author};
  admin("PUT","mutes",silence);
  assert.equal(board().moderate,false);
  assert.throws(()=>alice("GET",queue),{status:403});
  assert.throws(()=>alice("PUT","mutes",mute),{status:403});
  admin("PUT","mutes",{...silence,minutes:0});
  assert.equal(board().moderate,true);
  assert.deepEqual(alice<ForumQueue>("GET",queue).moderators,[moderator.author]);
  assert.throws(()=>alice("GET","moderation?board=feedback"),{status:403});
  assert.throws(()=>as("owner-private",true)("GET",queue),{status:403});
  assert.throws(()=>alice("PUT","moderation",{topic:other,action:"lock",reason:"off topic"}),{status:403});
  const act = (action:string) => alice("PUT","moderation",{topic,action,version:1,reason:"spam"});
  assert.throws(()=>alice("PUT","moderation",{topic,action:"pin",reason:"missing version"}),{status:400});
  act("pin");
  act("pin");
  assert.equal(audit.filter(a=>a==="forum.pin").length,1);
  assert.equal(bob<ForumPage>("GET","topics").topics[0].id,topic);
  assert.equal(bob<ForumDetail>("GET",path).topic.pinned,true);
  act("unpin");
  act("lock");
  act("lock");
  assert.equal(audit.filter(a=>a==="forum.lock").length,1);
  assert.equal(bob<ForumDetail>("GET",path).topic.locked,true);
  const respond = () => bob("POST",path+"/replies",{body:"new",requestId:"new-post"});
  assert.throws(respond,{status:403});
  assert.throws(()=>bob("PUT",path,{...forumTopic,version:1}),{status:403});
  assert.throws(()=>bob("PUT",path+"/accept",{reply:null,topicVersion:1}),{status:403});
  act("unlock");
  assert.throws(()=>alice("PUT","mutes",{...mute,board:"feedback"}),{status:403});
  assert.throws(()=>alice("PUT","mutes",{...mute,author:moderator.author}),{status:403});
  assert.throws(()=>alice("PUT","mutes",{...mute,minutes:43201}),{status:400});
  alice("PUT","mutes",mute);
  assert.equal(bob<ForumSettings>("GET","settings").boards[0].mutedUntil,Date.now()+60_000);
  assert.deepEqual(alice<ForumQueue>("GET",queue).mutes,[{author:mute.author,until:Date.now()+60_000}]);
  assert.throws(respond,{status:403});
  assert.throws(()=>bob("POST","topics",{...forumTopic,requestId:"muted-test"}),{status:403});
  bob("POST","topics/"+other+"/replies",{body:"allowed",requestId:"other-reply"});
  db.exec("UPDATE members SET member_epoch=2 WHERE user_id='bob-private'");
  assert.throws(respond,{status:403});
  alice("PUT","mutes",{...mute,minutes:0});
  respond();
  const after = bob<ForumDetail>("GET",path).replies[0].author;
  alice("PUT","mutes",{...mute,author:after});
  db.exec("UPDATE members SET member_epoch=3 WHERE user_id='bob-private'");
  const current = bob("POST","topics",{...forumTopic,board:"feedback",requestId:"another-tenure"}).id;
  const latest = bob<ForumDetail>("GET","topics/"+current).topic.author;
  assert.notEqual(latest,after);
  alice("PUT","mutes",{...mute,author:latest,minutes:0});
  assert.equal(bob<ForumSettings>("GET","settings").boards[0].mutedUntil,0);
  const before = audit.length;
  assert.throws(()=>alice("PUT","mutes",{...mute,author:latest,minutes:0}),{status:404});
  assert.equal(audit.length,before);
  alice("PUT","mutes",{...mute,author:latest});
  t.mock.timers.tick(60_000);
  assert.throws(()=>alice("PUT","mutes",{...mute,author:latest,minutes:0}),{status:404});
  assert.equal(audit.length,before+1);
  assert.equal(bob<ForumSettings>("GET","settings").boards[0].mutedUntil,0);
  bob("POST",path+"/replies",{body:"ok",requestId:"expired-test"});
  admin("PUT","moderators",{...moderator,enabled:false});
  admin("PUT","moderators",{...moderator,enabled:false});
  assert.equal(audit.filter(a=>a==="forum.moderator.remove").length,1);
  assert.throws(()=>act("lock"),{status:403});
  admin("PUT","moderators",moderator);
  db.exec("UPDATE members SET member_epoch=2 WHERE user_id='alice@example.org'");
  assert.equal(board().moderate,false);
  assert.deepEqual(owner<ForumQueue>("GET",queue).moderators,[]);
  assert.throws(()=>alice("GET",queue),{status:403});
  assert.throws(()=>admin("PUT","moderators",moderator),{status:404});
  assert.ok(audit.includes("forum.moderator.remove"));
  assert.ok(audit.includes("forum.unmute"));
});

test("forum reports merge, reviewers cannot decide their own reports or content, and hidden posts lose all public references", () => {
  const {alice,bob,owner,admin,db,audit} = forumFixture();
  const topic = alice("POST","topics",forumTopic).id, path = "topics/"+topic;
  const payload = {body:"private-answer",requestId:"test-reply"};
  const reply = bob("POST",path+"/replies",payload).id;
  const quote = {quote:reply,body:"a quote",requestId:"quote-reply"};
  alice("POST",path+"/replies",quote);
  alice("PUT",path+"/accept",{reply,topicVersion:1,replyVersion:1});
  const report = {topic,reply,reason:"review"};
  const queue = "moderation?board=qa";
  const notices = () => bob<ForumNotifications>("GET","notifications");
  assert.equal(notices().items[0].kind,"quote");
  assert.throws(()=>bob("POST","reports",report),{status:403});
  assert.throws(()=>alice("GET",queue),{status:403});
  admin("POST","reports",{...report,reason:"first reason"});
  alice("POST","reports",report);
  alice("POST","reports",report);
  assert.equal(audit.filter(a=>a==="forum.report").length,2);
  assert.equal(admin<ForumQueue>("GET",queue).cases[0].canReview,false);
  const pending = owner<ForumQueue>("GET",queue);
  assert.equal(pending.cases.length,1);
  assert.equal(pending.cases[0].canReview,true);
  assert.equal(pending.cases[0].reportCount,2);
  assert.deepEqual(pending.cases[0].reasons.sort(),["first reason","review"]);
  assert.doesNotMatch(JSON.stringify(pending),/alice|example|private"|member_epoch|reporter/);
  const action = {...report,caseId:pending.cases[0].id,version:1,action:"hide"};
  db.exec("UPDATE members SET member_epoch=2 WHERE user_id='admin-private'");
  assert.throws(()=>admin("PUT","moderation",action),{status:403});
  db.exec("UPDATE members SET role='admin' WHERE user_id='bob-private'");
  assert.equal(bob<ForumQueue>("GET",queue).cases[0].canReview,false);
  assert.throws(()=>bob("PUT","moderation",action),{status:403});
  assert.throws(()=>owner("PUT","moderation",{...action,version:2}),{status:409});
  owner("PUT","moderation",action);
  const detail = alice<ForumDetail>("GET",path);
  assert.equal(detail.topic.accepted,null);
  assert.equal(detail.topic.replies,1);
  assert.equal(detail.replies[0].quote,null);
  assert.equal(detail.replies[0].quotePreview,undefined);
  assert.ok(!JSON.stringify(detail).includes(reply));
  assert.deepEqual(alice("GET",path+"?reply="+reply),detail);
  assert.equal(alice<ForumPage>("GET","topics?q=private-answer").topics.length,0);
  assert.equal(notices().unread,0);
  const result = alice<ForumNotifications>("GET","notifications");
  assert.equal(result.unread,1);
  const note = result.items[0];
  assert.deepEqual(note,{id:note.id,created:note.created,topic:null,reply:null,title:null,kind:"hidden",read:false});
  alice("PUT","notifications",{id:note.id});
  assert.throws(()=>bob("POST",path+"/replies",payload),{status:404});
  assert.throws(()=>bob("PUT",path+"/replies/"+reply,{body:"escape",version:1}),{status:404});
  assert.throws(()=>alice("PUT",path+"/accept",{reply,topicVersion:1,replyVersion:1}),{status:404});
  assert.throws(()=>alice("POST",path+"/replies",quote),{status:404});
  assert.throws(()=>alice("POST","reports",report),{status:404});
  const hidden = owner<ForumQueue>("GET",queue).cases[0];
  assert.equal(hidden.hidden,true);
  assert.deepEqual(hidden.reasons.sort(),["first reason","review"]);
  owner("PUT","moderation",{...action,action:"restore"});
  assert.equal(alice<ForumPage>("GET","topics?q=private-answer").topics.length,1);
  assert.equal(notices().unread,1);
  assert.equal(alice<ForumNotifications>("GET","notifications").unread,2);
  assert.equal(admin<ForumNotifications>("GET","notifications").unread,0);
  const hide = {action:"hide",topic,version:1,reason:"needs review"};
  owner("PUT","moderation",hide);
  assert.throws(()=>bob("GET",path),{status:404});
  assert.throws(()=>bob("GET",path+"?reply="+reply),{status:404});
  assert.throws(()=>alice("POST","topics",forumTopic),{status:404});
  assert.equal(bob<ForumPage>("GET","topics?q=private-answer").topics.length,0);
  assert.deepEqual(notices(),{items:[],unread:0,next:null});
  const caseId = owner<ForumQueue>("GET",queue).cases[0].id;
  owner("PUT","moderation",{...hide,caseId,action:"restore"});
  assert.equal(notices().unread,1);
  bob("POST","reports",{topic,reason:"duplicate"});
  assert.throws(()=>owner("PUT","moderation",{...hide,action:"dismiss",caseId}),{status:409});
  owner("PUT","moderation",{...hide,action:"dismiss",caseId:owner<ForumQueue>("GET",queue).cases[0].id});
  assert.ok(notices().items.some(n=>n.kind==="review"));
  assert.equal(owner<ForumQueue>("GET",queue).cases.length,0);
});

test("forum notifications are personal, deduplicated, paginated and respect follow boundaries and membership changes", t => {
  t.mock.timers.enable({apis:["Date"],now:1700000000000});
  const {alice,bob,admin,owner,db} = forumFixture();
  const topic = alice("POST","topics",forumTopic).id, path = "topics/"+topic;
  const reply = (i:number)=>bob("POST",path+"/replies",{body:"post "+i,requestId:"test-reply-"+i});
  owner("PUT",path+"/follow",{following:false});
  assert.equal(db.exec("SELECT 1 FROM forum_authors WHERE uid='owner-private'").toArray().length,0);
  const notices = () => admin<ForumNotifications>("GET","notifications");
  const following = () => admin<ForumPage>("GET","topics?filter=following").topics;
  reply(0);
  admin("PUT",path+"/follow",{following:true});
  alice("PUT",path+"/follow",{following:true});
  assert.equal(following()[0].following,true);
  assert.equal(notices().unread,0);
  for (let i=1;i<=31;i++) {
    if (i%12===0) t.mock.timers.tick(60_000);
    reply(i);
  }
  const first = notices();
  assert.equal(first.unread,31);
  const target=first.items[0].reply;
  assert.ok(alice<ForumDetail>("GET",path+"?reply="+target).replies.some(r=>r.id===target));
  assert.deepEqual(alice("GET",path+"?reply=unknown"),alice("GET",path));
  const other = bob("POST","topics",{...forumTopic,requestId:"another-topic"}).id;
  assert.deepEqual(alice("GET","topics/"+other+"?reply="+target),alice("GET","topics/"+other));
  assert.equal(first.items.length,30);
  assert.ok(first.items.every(n=>n.kind==="following" && !n.read));
  const last = admin<ForumNotifications>("GET","notifications?cursor="+first.next);
  assert.equal(last.items.length,1);
  assert.equal(last.next,null);
  assert.equal(new Set([...first.items,...last.items].map(n=>n.id)).size,31);
  const direct = alice<ForumNotifications>("GET","notifications");
  assert.equal(direct.unread,32);
  assert.equal(direct.items[0].kind,"reply");
  assert.equal(bob<ForumNotifications>("GET","notifications").unread,0);
  const id = first.items[0].id;
  assert.throws(()=>owner("PUT","notifications",{id}),{status:404});
  assert.throws(()=>admin("GET","notifications?cursor=bad"),{status:400});
  admin("PUT","notifications",{id});
  assert.equal(notices().unread,30);
  assert.equal(notices().items[0].read,true);
  admin("PUT","notifications",{all:true});
  const observer = t.mock.method(db,"exec");
  const archived = notices();
  const query = observer.mock.calls.find(c=>String(c.arguments[0]).includes("recent AS MATERIALIZED"))!;
  observer.mock.restore();
  const [sql,...args] = query.arguments;
  const plan = db.exec<{detail:string}>("EXPLAIN QUERY PLAN "+sql,...args).toArray().map(r=>r.detail);
  assert.ok(!plan.some(line=>/^SCAN r\b/.test(line)),plan.join("\n"));
  assert.ok(plan.filter(line=>line.includes("SEARCH r USING") && line.includes("forum_thread")).length>=2,plan.join("\n"));
  assert.equal(archived.unread,0);
  assert.ok(archived.items.every(n=>n.read));
  const tail = admin<ForumNotifications>("GET","notifications?cursor="+archived.next);
  assert.deepEqual(tail.items.map(n=>n.id),last.items.map(n=>n.id));
  reply(32);
  assert.equal(notices().unread,1);
  const mixed = admin<ForumNotifications>("GET","notifications?cursor="+notices().next);
  assert.equal(mixed.items.length,2);
  assert.equal(mixed.unread,1);
  admin("PUT",path+"/follow",{following:false});
  assert.equal(following().length,0);
  assert.equal(notices().items.length,0);
  admin("PUT",path+"/follow",{following:true});
  reply(33);
  assert.equal(notices().items.length,1);
  db.exec("UPDATE members SET status='left' WHERE user_id='admin-private'");
  assert.throws(notices,{status:404});
  db.exec("UPDATE members SET status='active', member_epoch=2 WHERE user_id='admin-private'");
  assert.equal(notices().items.length,0);
  assert.equal(following().length,0);
  owner("PUT","settings",{enabled:false});
  assert.throws(notices,{status:404});
  assert.throws(()=>admin("GET","moderation?board=qa"),{status:404});
});

test("forum literal search folds non-ASCII title and reply text",()=>{
  const {alice,bob}=forumFixture();
  const {id}=alice("POST","topics",{...forumTopic,title:"ÉTUDE"});
  bob("POST","topics/"+id+"/replies",{body:"Übung БУКВА",requestId:"unicode-answer"});
  for(const word of ["étude","ÜBUNG","буква"]) assert.equal(alice<ForumPage>("GET","topics?q="+word).topics[0]?.id,id);
});
