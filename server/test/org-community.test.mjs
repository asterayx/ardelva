import assert from "node:assert/strict";
import { test } from "node:test";
import { Org, storage } from "./mrag-scale-secure/runtime.mjs";
import { COMMUNITY_NAME, KNOWLEDGE_ID, MAX_MEMBERS } from "../src/org/model.ts";

function defaults(model) {
  const baseURL = "https://models.invalid/v1";
  return JSON.stringify({chat:{model,baseURL},embedding:{model,baseURL,dimensions:2}});
}

test("Community initialization and hot refresh roll back routes, revision and index together", async t => {
  const store = storage();
  t.after(() => store.close());
  const env = { SERVER_DEFAULTS: defaults("first"), SERVER_CHAT_API_KEY:"first-key" };
  const org = new Org({storage:store, waitUntil(){}}, env);
  const init = () => org.internal("/internal/init", {orgId:KNOWLEDGE_ID, name:COMMUNITY_NAME});
  const exec = store.sql.exec;
  const state = () => ({
    kv:exec("SELECT * FROM kv ORDER BY key").toArray(),
    index:exec("SELECT epoch, signature FROM team_index_state").one(),
  });
  // Fail after the callback has initialized the index, just before outer commit.
  const transaction = store.transactionSync;
  const failNextCommit = () => {
    store.transactionSync = fn => transaction(() => {
      store.transactionSync = transaction;
      fn();
      throw Error("commit failed");
    });
  };
  failNextCommit();
  await assert.rejects(init(), /commit failed/);
  assert.equal(org.id,"");
  assert.equal(org.index,undefined);
  assert.equal(org.community,undefined);
  assert.ok((await init()).ok);
  const before = state();
  const key = "provider." + org.config().providers[0].id;
  env.SERVER_DEFAULTS = defaults("second");
  env.SERVER_CHAT_API_KEY = "second-key";
  failNextCommit();
  assert.throws(() => org.refreshDefaults(), /commit failed/);
  assert.deepEqual(state(),before);
  assert.equal(org.config().providers[0].model,"first");
  assert.equal(await org.readSecret(key),"first-key");
  org.refreshDefaults();
  assert.equal(org.config().providers[0].model,"second");
  assert.equal(await org.readSecret("provider."+org.config().providers[0].id),"second-key");
  assert.equal(org.kv("configRev"),"1");
  assert.equal(state().index.epoch,before.index.epoch+1);
});

test("Only a provisioned multi-organization Community supports self-join, with the normal member cap", async t => {
  const user = {userId:"me",name:"Member",email:null,emailVerified:false};
  for (const [id,settings] of [
    ["o-ordinary000000000000",{}],
    [KNOWLEDGE_ID,{DEMO_SSO:"on"}],
    [KNOWLEDGE_ID,{TEAM_SPACES:"off"}],
    [KNOWLEDGE_ID,{ORG_SINGLE:"on"}],
    [KNOWLEDGE_ID,{}],
  ]) {
    const store = storage();
    t.after(() => store.close());
    const org = new Org({storage:store,waitUntil(){}}, settings);
    assert.ok((await org.internal("/internal/init",{orgId:id,name:COMMUNITY_NAME})).ok);
    const join = () => org.internal("/internal/join-community",{user});
    assert.equal((await join()).status,404);
    store.sql.exec("INSERT INTO members (user_id,role,status,joined) VALUES ('founder','owner','active',1)");
    if (id !== KNOWLEDGE_ID || Object.keys(settings).length) {
      assert.equal((await join()).status,404);
      assert.equal((await org.internal("/internal/community-identity",{user})).status,404);
    } else {
      for(let i=1;i<MAX_MEMBERS;i++)
        store.sql.exec("INSERT INTO members (user_id,role,status,joined) VALUES (?,'member','active',1)","user"+i);
      await assert.rejects(org.internal("/internal/community-identity",{user,kind:"logto"}), e => e.status===409);
      await assert.rejects(join(), e => e.status===409);
    }
    assert.equal(org.member(user.userId),null);
  }
});

test("Community membership removed during identity verification stays removed", async t => {
  const store = storage();
  t.after(() => store.close());
  const org = new Org({storage:store,waitUntil(){}}, {});
  assert.ok((await org.internal("/internal/init",{orgId:KNOWLEDGE_ID,name:COMMUNITY_NAME})).ok);
  store.sql.exec("INSERT INTO members (user_id,role,status,joined) VALUES ('founder','owner','active',1)");
  const user = {userId:"me",name:"Member",email:null,emailVerified:false};
  const pending = org.internal("/internal/join-community",{user});
  // Simulate another join followed by removal while the first call awaits verify().
  store.sql.exec("INSERT INTO members (user_id,role,status,joined) VALUES ('me','member','removed',2)");
  await assert.rejects(pending, e => e.status===403 && /恢复成员资格/.test(e.message));
  assert.equal(org.member(user.userId),null);
});
