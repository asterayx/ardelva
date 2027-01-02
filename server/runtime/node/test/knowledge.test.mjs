import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "vps-knowledge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("VPS wizard keeps credentials off argv and validates selections before Compose", t => {
  const cwd = temp(t);
  mkdirSync(join(cwd, "private"));
  for (const file of ["private/ardelva.env", ".env", "SHA256SUMS"]) writeFileSync(join(cwd, file), "# test");
  copyFileSync("runtime/node/install.sh", join(cwd, "install.sh"));
  // Include the longer dotted format used for GitHub App installation tokens.
  const secret = "ghs_test." + randomBytes(520).toString("base64url") + ".test";
  const token = join(cwd, "token");
  writeFileSync(token, secret);
  // Only exercise argument handling here. The next case runs the actual app.
  writeFileSync(join(cwd, "docker"), `#!/bin/bash
if [[ "$*" == 'compose version' ]]; then exit 0; fi
[[ "$*" == 'compose exec -T app node /app/knowledge/setup.mjs '* ]] || exit 2
echo "$*"
cmp -s - token`, { mode: 0o700 });
  writeFileSync(join(cwd, "payload"), "example");
  const hash = spawnSync("sha256sum", ["payload"], { cwd }).stdout;
  writeFileSync(join(cwd, "SHA256SUMS"), hash);
  function run(ids) {
    const result = spawnSync("bash", ["install.sh", "--knowledge-only", ids, "--knowledge-token-file", token],
      { cwd, encoding: "utf8", env: { PATH: cwd + ":" + process.env.PATH } });
    assert.ok(!(result.stdout + result.stderr).includes(secret));
    return result;
  }
  for (const value of ["line1\nline2", "a".repeat(4097), "token with spaces"]) {
    writeFileSync(token, value);
    const rejected = run("08");
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /令牌格式/);
    assert.ok(!(rejected.stdout + rejected.stderr).includes(value));
  }
  writeFileSync(token, secret);
  for (const invalid of ["12", "01,", "00", "../", "08;exit", "none"]) assert.notEqual(run(invalid).status, 0);
  for (const [value, expected] of [["8， 11,08","08,11"],["life","08,09,10,11"],["work","01,02,03,04,05,06,07"],
    ["all","01,02,03,04,05,06,07,08,09,10,11"]]) {
    const result = run(value);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.trim().endsWith("setup.mjs " + expected));
  }
  const official = (args) => spawnSync("bash", ["install.sh", "--knowledge-only", ...args],
    { cwd, encoding: "utf8", env: { PATH: cwd + ":" + process.env.PATH } });
  writeFileSync(token, "");
  assert.equal(official(["M05"]).status, 1);
  assert.equal(official(["M05", "--authorize-official","M05","bad id"]).status, 1);
  assert.equal(official(["M05", "--authorize-official","M01","audit"]).status, 1);
  const both = official(["M05,M11", "--authorize-official","M05","NASA-Test", "--authorize-official","M11","Azure-Test"]);
  assert.equal(both.status, 0, both.stderr);
  assert.match(both.stdout, /setup.mjs none M05 NASA-Test M11 Azure-Test/);
});

test("native knowledge setup rejects a damaged archive, reuses its organization and retries safely", async t => {
  const data = temp(t);
  const env = { ...process.env, DATA_DIR: data, ENV_FILE: join(data, "ardelva.env"), HOST: "127.0.0.1", PORT: "0" };
  const owner = randomBytes(32).toString("hex");
  const member = randomBytes(32).toString("hex");
  writeFileSync(env.ENV_FILE, [
    "PUBLIC_URL=https://example.test", "MASTER_KEY=" + randomBytes(32).toString("base64"),
    "AUTH_TOKENS=" + JSON.stringify({[owner]:"owner", [member]:"reader"}),
    "SERVER_DEFAULT_ADMINS=owner", "ANALYTICAL_TABLES=on", "ORG_CREATE=allowlist", "ORG_CREATORS=owner",
  ].join("\n"));
  const root = join(data, "knowledge");
  mkdirSync(root);
  const archive = join(root, "P08.tar.gz");
  writeFileSync(archive, "corrupt");
  let entrypoint = "dist/vps/server.mjs";
  if (process.env.VPS_TEST_OFFICIAL === "1") {
    // Isolate the test transport in a disposable copy, with no test hooks in the app.
    const bundle = temp(t);
    cpSync("dist/vps", bundle, {recursive:true});
    entrypoint = join(bundle,"server.mjs");
    appendFileSync(join(bundle, "knowledge/direct.py"), `
def downloader(source):
    assert source == "M11"
    def fetch(url, dest):
        allowed(source, url)
        dest.parent.mkdir(parents=True, exist_ok=True)
        if url.endswith(".svg"):
            dest.write_text('<svg xmlns="http://www.w3.org/2000/svg"><circle r="3"/></svg>')
        else:
            dest.write_text(f'<link rel="canonical" href="{url}"><main><h1>Synthetic article</h1>'
                + '<div class="content"><p>' + 'Synthetic example. ' * 90
                + '</p><img src="/en-us/azure/architecture/example.svg" alt="Sample"></div></main>')
        return dest
    return fetch
`);
  }
  const server = spawn(process.execPath, [entrypoint], { env, stdio: ["ignore","pipe","inherit"] });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, "exit");
      server.kill();
      await stopped;
    }
  });
  for await (const chunk of server.stdout.iterator({destroyOnReturn:false})) {
    const port = /Ardelva Node ready (\d+)/.exec(chunk);
    if (port) { env.PORT = port[1]; break; }
  }
  server.stdout.resume();
  assert.notEqual(env.PORT, "0");
  const run = () => {
    const result = spawnSync(process.execPath, ["dist/vps/knowledge/setup.mjs","08"],
      { env, encoding: "utf8", input:"", timeout: 150000 });
    assert.ok(!(result.stdout + result.stderr).includes(owner));
    return result;
  };
  const failed = run();
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /归档/);
  const api = async (path, token=owner) => fetch("http://127.0.0.1:" + env.PORT + "/api/" + path,
    { headers: { authorization: "Bearer " + token, connection: "close" } });
  const orgs = async () => (await (await api("orgs")).json()).orgs;
  const first = await orgs();
  assert.equal(first.length, 1);
  const path = "o/" + first[0].id + "/knowledge/manager";
  assert.ok([403,404].includes((await api(path,member)).status));
  const get = async () => (await api(path)).json();
  const usage="o/"+first[0].id+"/knowledge/usage";
  assert.ok([403,404].includes((await api(usage,member)).status));
  const report=await (await api(usage)).json();
  assert.deepEqual(report.sources,[]);
  assert.ok(report.cache>=7);
  const before = await get();
  assert.equal(before.packs.length, 11);
  assert.equal(before.job.reason, "archive");
  // A non-regular path must never be accepted as a downloadable cache entry.
  rmSync(archive);
  mkdirSync(archive);
  const blocked = run();
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /权限和文件类型/);
  assert.equal((await get()).job.reason, "unpack");
  rmSync(archive, { recursive: true });
  writeFileSync(archive, "corrupt");
  assert.ok(before.packs.every(p => p.items.every(s => !s.current)));
  const post = (body, token = owner) => fetch("http://127.0.0.1:" + env.PORT + "/api/" + path, {
    method:"POST", headers: { authorization:"Bearer " + token, "content-type":"application/json", connection:"close" },
    body:JSON.stringify(body),
  });
  assert.equal(before.credential.configured, false);
  const credentialFile = join(root, ".github-token");
  const token = randomBytes(32).toString("hex");
  writeFileSync(credentialFile, token, { mode: 0o600 });
  const saved = await get();
  assert.equal(saved.credential.configured, true);
  assert.ok(!JSON.stringify(saved).includes(token));
  const remove = { action:"credential", operation:"remove", revision:saved.credential.revision };
  assert.ok([403,404].includes((await post(remove,member)).status));
  assert.equal((await post({...remove,revision:before.credential.revision})).status,409);
  assert.equal(readFileSync(credentialFile,"utf8"),token);
  assert.equal((await post(remove)).status,200);
  assert.equal((await get()).credential.configured,false);
  assert.equal(readFileSync(archive,"utf8"),"corrupt");
  assert.deepEqual(before.official.map(s => s.id), ["M05","M11"]);
  const request = { action:"prepare", source:"M11", revision:before.official[1].revision, basis:"Test-Only" };
  assert.equal((await post(request)).status, 400);
  assert.equal((await post({...request,authorized:true,basis:"a b"})).status, 400);
  assert.equal((await post({...request,authorized:true,source:"M01"})).status, 409);
  assert.equal((await post({...request,authorized:true,revision:"stale"})).status, 409);
  assert.ok([403,404].includes((await post({...request,authorized:true},member)).status));
  assert.ok(before.official.every(s => !s.current && !s.review));
  const officialDir = join(root,"official",first[0].id,"M05");
  mkdirSync(officialDir, {recursive:true});
  writeFileSync(join(officialDir,"manifest.yaml"),"broken");
  const damaged = (await get()).official[0];
  assert.equal(damaged.damaged,true);
  assert.equal((await post({source:"M05",action:"discard",revision:damaged.revision})).status,200);
  assert.equal((await get()).official[0].damaged,false);
  if (process.env.VPS_TEST_OFFICIAL === "1") {
    const wizard = () => spawnSync(process.execPath, ["dist/vps/knowledge/setup.mjs","none","M11",request.basis],
      { env, encoding:"utf8", input:"", timeout:60000 });
    const prepare = wizard();
    assert.equal(prepare.status, 0, prepare.stderr);
    const after = await get();
    const entry = after.official[1];
    assert.equal(entry.current, null);
    assert.ok(entry.review.files.includes("Guide.md"));
    assert.equal(entry.review.files.filter(f => f.startsWith("Text/")).length, 13);
    assert.match(wizard().stdout, /已有待审版本/);
    assert.equal((await get()).job.started, after.job.started);
    const preview = { source:"M11", revision:entry.revision, action:"preview", confirm:entry.review.digest };
    assert.equal((await post({...preview,file:"../../.github-token"})).status, 400);
    assert.ok([403,404].includes((await post({...preview,file:"Guide.md"},member)).status));
    assert.match((await (await post({...preview,file:"Guide.md"})).json()).text, /Synthetic/);
    const guide = join(root,"official",first[0].id,"M11","Guide.md");
    const original = readFileSync(guide);
    appendFileSync(guide, "changed");
    assert.equal((await post({...preview,file:"Guide.md"})).status,409);
    writeFileSync(guide,original);
    const publish = { ...preview, action:"publish", basis:request.basis };
    assert.equal((await post(publish)).status, 400);
    assert.equal((await post({...publish,reviewed:true,confirm:"0".repeat(64)})).status, 409);
    assert.equal((await post({...publish,reviewed:true,basis:"wrong"})).status, 400);
    const runJob = async body => {
      assert.equal((await post(body)).status, 202);
      for(let n=0;n<150;n++) {
        await new Promise(resolve=>setTimeout(resolve,200));
        const status=await get();
        if(status.job.state==="running") continue;
        assert.equal(status.job.state,"done",status.job.reason);
        return status.official[1];
      }
      assert.fail("Official job timed out");
    };
    const installed = await runJob({...publish,reviewed:true});
    assert.equal(installed.current, entry.review.digest);
    assert.equal(installed.review, null);
    assert.equal((await post({...publish,reviewed:true})).status, 409);
    assert.equal(wizard().status,0);
    const next=(await get()).official[1];
    assert.equal((await post({source:"M11",action:"discard",revision:next.revision,confirm:next.review.digest})).status,200);
    const active=(await get()).official[1];
    assert.equal(active.current,installed.current);
    const disabled=await runJob({source:"M11",action:"disable",revision:active.revision,confirm:active.current});
    assert.equal(disabled.current,null);
  }
  if (process.env.VPS_KNOWLEDGE_ARCHIVE) {
    copyFileSync(process.env.VPS_KNOWLEDGE_ARCHIVE, archive);
    const retry = run();
    assert.equal(retry.status, 0, retry.stderr);
    const installed = await get();
    assert.equal(installed.job.state, "done");
    assert.deepEqual(installed.packs.filter(p => p.items.some(s => s.current)).map(p => p.pack), ["08"]);
    assert.equal(run().status, 0);
    assert.equal((await get()).job.started, installed.job.started);
  } else {
    assert.match(run().stderr, /归档/);
  }
  assert.deepEqual(await orgs(), first);
});

test("knowledge usage counts active package revisions once, scoped to the organization and space",async t=>{
  const { DatabaseSync }=await import("node:sqlite");
  const { Worker }=await import("node:worker_threads");
  const data=temp(t),org="org",space="space",id="a".repeat(64),hash="b".repeat(64);
  const root=join(data,"node-v1"),dir=join(root,"analytics",org,space);
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,hash+".sqlite"),Buffer.alloc(56));
  const catalog=new DatabaseSync(join(root,"catalog.db"));
  catalog.exec("CREATE TABLE objects(kind,name,id)");
  catalog.prepare("INSERT INTO objects VALUES('ORG',?,?)").run(org,id);
  catalog.close();
  const db=new DatabaseSync(join(root,id+".db"));
  db.exec(`
    CREATE TABLE knowledge_assets(source,item,rev,hash,active);
    CREATE TABLE space_items(id,space,kind);
    CREATE TABLE space_versions(item,rev,text);
    CREATE TABLE team_passages(id,rev,vector,dense);
    INSERT INTO knowledge_assets VALUES ('P10','note',2,NULL,1),('P10','table',1,'${hash}',1),
      ('P10','other',1,NULL,1),('P10','hidden',1,NULL,0);
    INSERT INTO space_items VALUES ('note','space','note'),('table','space','table'),
      ('other','another','note'),('hidden','space','note');
    INSERT INTO space_versions VALUES ('note',1,'previous'),('note',2,'地理');
    INSERT INTO team_passages VALUES ('note',1,zeroblob(12),1),('note',2,zeroblob(8),1);
  `);
  db.close();
  // The catalog may be committing a concurrent write as the stats reader starts.
  const writer=new DatabaseSync(join(root,"catalog.db"));
  writer.exec("BEGIN EXCLUSIVE");
  const worker=new Worker(new URL("../knowledge-usage.mjs",import.meta.url),{workerData:{data,org,space,shared:false}});
  worker.once("online",()=>setTimeout(()=>{writer.exec("ROLLBACK");writer.close();},150));
  const [report]=await once(worker,"message");
  assert.equal(report.cache,undefined);
  assert.deepEqual(report.sources,[{source:"P10",assets:2,documents:6,vectors:8,tables:56}]);
});
