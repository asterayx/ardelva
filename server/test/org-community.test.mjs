import assert from "node:assert/strict";
import { test } from "node:test";
import { Org, storage } from "./mrag-scale-secure/runtime.mjs";
import { COMMUNITY_NAME, KNOWLEDGE_ID } from "../src/org/model.ts";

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
